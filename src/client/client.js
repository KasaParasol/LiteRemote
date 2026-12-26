// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { InputController } from './input.js';
import { Keymap, KeymapDialog } from './keymap.js';
import { Seamless } from './seamless.js';
import { hmacSha256 } from './sha256.js';
import { TileView } from './tiles.js';
import { Viewport } from './viewport.js';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const body = document.body;
const video = $('screen');
const viewport = new Viewport([$('stage')]);
const tiles = new TileView($('tiles'), $('pointer'), viewport, $('surface'));
const CLIPBOARD_CHUNK = 32_000;
const SEAMLESS = 'windows'; // the choice for single windows instead of a display; see src/main/layout.js

const ERRORS = {
  'no-monitor': 'ホスト PC にディスプレイが見つかりません',
  'capture-source-not-found': 'ホスト PC の画面を取り込めませんでした',
  'too-many-clients': '登録できる端末の上限に達しています',
};

// Why the host could not add a virtual display (see the 'notice' message).
const DISPLAY_PROBLEMS = {
  'driver-not-installed': 'ホスト PC に仮想ディスプレイのドライバーがインストールされていません。ホスト PC の管理者の PowerShell で npm run driver:install を実行してください（LiteRemote の再起動は不要です）。',
  'displayctl-not-built': 'ホスト PC で仮想ディスプレイの補助プログラムがビルドされていません。ホスト PC で npm run build:native を実行し、LiteRemote を起動し直してください。',
  'no-interactive-session': 'ホスト PC の LiteRemote がデスクトップ上で動いていないため、仮想ディスプレイを追加できません。',
  'virtual-display-not-found': '追加した仮想ディスプレイを Windows が表示しませんでした。',
};
const displayProblem = (reason) => DISPLAY_PROBLEMS[reason] ?? `仮想ディスプレイを追加できませんでした（${reason}）。`;

/** A message from the host that does not end the connection; it stays until closed or the next change of options. */
let noticeTimer;
function showNotice(text) {
  $('notice-text').textContent = text;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideNotices, 20_000);
}
function hideNotices() {
  clearTimeout(noticeTimer);
  $('notice').hidden = true;
  $('windows-notice').hidden = true;
}
$('notice-close').onclick = hideNotices;

// The host ties the approval to this id and to the key it hands out, so both
// have to survive reloads. (crypto.randomUUID is unavailable on plain http.)
function clientId() {
  let id = localStorage.getItem('clientId');
  if (!id) {
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('clientId', id);
  }
  return id;
}

let socket = null;
let peer = null;
let inputChannel = null;
let epoch = 0;
let nonce = null;    // the host's challenge for this connection
let active = false;  // the user started and the host has not turned us away
let control = false; // the host allows keyboard, mouse and clipboard
let retryTimer;
let sentHello = '';
let incomingClipboard = '';

const keymap = new Keymap();
const keymapDialog = new KeymapDialog($('keymap'), keymap);
$('keymap').querySelector('[data-close]').addEventListener('click', () => $('surface').focus({ preventScroll: true }));
$('keymap-open').onclick = () => keymapDialog.open();

const input = new InputController({
  keymap,
  surface: $('surface'),
  viewport,
  ime: $('ime'),
  send: (message) => {
    if (inputChannel?.readyState === 'open') inputChannel.send(JSON.stringify(message));
  },
  active: () => body.classList.contains('streaming') && !body.classList.contains('seamless'),
  onPointerKind: (mouse) => tiles.setLocalPointer(mouse),
  onSticky: (codes) => {
    for (const button of document.querySelectorAll('[data-modifier]')) button.classList.toggle('active', codes.has(button.dataset.modifier));
  },
  onPaste: (text) => sendClipboard(text),
});

// Seamless mode: each host window in a browser window of its own; this page lists them.
const seamless = new Seamless({
  keymap,
  send: (message) => send(message),
  sendInput: (message) => {
    if (control && inputChannel?.readyState === 'open') inputChannel.send(JSON.stringify(message));
  },
  onPaste: (text) => sendClipboard(text),
  onChange: () => renderWindows(),
});

const requestFullscreen = root.requestFullscreen ?? root.webkitRequestFullscreen;
const exitFullscreen = document.exitFullscreen ?? document.webkitExitFullscreen;
const fullscreenElement = () => document.fullscreenElement ?? document.webkitFullscreenElement;
// Keyboard Lock hands keys such as Ctrl+W, Ctrl+T and Alt+Tab to the page instead of the
// browser, but only in fullscreen and only in a secure context (https, or an origin the
// browser has been told to treat as secure).
const keyboardLock = navigator.keyboard?.lock ? navigator.keyboard : null;

function setStatus(text) {
  $('status').textContent = text;
}

function showPanel(text) {
  body.classList.remove('streaming');
  input.setEnabled(false);
  tiles.stop();
  setStatus(text);
}

async function begin() {
  if ($('fullscreen').checked) await enterFullscreen();
  active = true;
  connect();
}

async function enterFullscreen() {
  if (!requestFullscreen) return;
  if (!fullscreenElement()) await requestFullscreen.call(root, { navigationUI: 'hide' }).catch(() => {});
  await lockKeys();
}

async function lockKeys() {
  if (keyboardLock && fullscreenElement()) await keyboardLock.lock().catch(() => {});
}

function onFullscreenChange() {
  if (fullscreenElement()) lockKeys();
  else keyboardLock?.unlock();
  document.querySelector('[data-action=fullscreen]').classList.toggle('active', Boolean(fullscreenElement()));
}
document.addEventListener('fullscreenchange', onFullscreenChange);
document.addEventListener('webkitfullscreenchange', onFullscreenChange);

// Without Keyboard Lock, Ctrl+W and the like still reach the browser. Asking before
// the page goes away at least keeps the connection from closing by accident.
addEventListener('beforeunload', (event) => {
  if (!active || !body.classList.contains('streaming')) return;
  event.preventDefault();
  event.returnValue = '';
});

// ------------------------------------------------------------- signaling

function connect() {
  clearTimeout(retryTimer);
  socket?.close();
  setStatus('接続しています…');
  const current = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket = current;
  nonce = null;
  sentHello = '';
  current.onmessage = ({ data }) => {
    if (socket === current) onMessage(JSON.parse(data));
  };
  current.onclose = () => {
    if (socket !== current) return;
    closePeer();
    if (!active) return;
    showPanel('ホストとの接続が切れました。再接続しています…');
    retryTimer = setTimeout(connect, 2000);
  };
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

/**
 * This device's screen, for a virtual display of the same size on the host (and
 * the seamless mode, whose windows are placed on it as on this screen).
 */
function measureScreen() {
  let { width, height } = screen;
  // iPhone and iPad report the portrait size whatever the orientation.
  const landscape = matchMedia('(orientation: landscape)').matches;
  if (landscape ? width < height : width > height) [width, height] = [height, width];
  return { width: Math.round(width * devicePixelRatio), height: Math.round(height * devicePixelRatio), cssWidth: width, cssHeight: height };
}

function options() {
  return {
    monitor: localStorage.getItem('monitor') || undefined,
    audio: $('audio').checked,
    method: $('method').value,
    chroma: Number($('chroma').value),
    screen: measureScreen(),
  };
}

// A rotated phone, or a window moved to another screen: the host's virtual display follows.
let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => sendHello(), 500);
});

function sendHello({ force = false } = {}) {
  const state = JSON.stringify(options());
  if (!active || !nonce || (state === sentHello && !force)) return;
  sentHello = state;
  hideNotices(); // any notice was about the options before
  const key = localStorage.getItem('key');
  send({ type: 'hello', clientId: clientId(), proof: key ? hmacSha256(key, nonce) : undefined, ...options(), userAgent: navigator.userAgent });
}

function stop(text) {
  active = false;
  seamless.stop();
  closePeer();
  socket?.close();
  showPanel(text);
}

async function onMessage(message) {
  switch (message.type) {
    case 'challenge':
      nonce = String(message.nonce);
      sendHello({ force: true });
      break;
    case 'status':
      setStatus(message.state === 'approval' ? 'ホスト PC で接続を許可してください' : '画面を準備しています…');
      break;
    case 'monitors':
      showMonitors(message.monitors, message.current);
      break;
    case 'windows':
      if (options().monitor === SEAMLESS && Array.isArray(message.windows)) seamless.update(message);
      break;
    case 'notice':
      if (message.feature === 'seamless') {
        // Shown in the list of windows, for as long as the seamless mode lasts.
        $('windows-notice').textContent = `PC とウィンドウの位置を合わせるには、PC に仮想ディスプレイを追加する必要があります。${displayProblem(message.reason)}今は位置を PC と別々にして表示します。`;
        $('windows-notice').hidden = false;
      } else {
        showNotice(`この端末用の仮想ディスプレイは使えません。${displayProblem(message.reason)}代わりにメインのディスプレイを表示しています。`);
      }
      break;
    case 'control':
      control = message.allowed === true;
      body.classList.toggle('control', control);
      input.setEnabled(control && body.classList.contains('streaming') && !body.classList.contains('seamless'));
      seamless.setControl(control);
      if (!control) $('clipboard').hidden = true;
      break;
    case 'offer':
      await answer(message);
      break;
    case 'ice':
      if (message.epoch === epoch) await peer?.addIceCandidate(message.candidate);
      break;
    case 'rejected':
      stop('ホストで接続が拒否されました');
      break;
    case 'forgotten':
      localStorage.removeItem('key');
      stop('ホストで登録が解除されました');
      break;
    case 'replaced':
      stop('同じブラウザの別のタブで接続されました');
      break;
    case 'error':
      stop(ERRORS[message.message] ?? `エラー: ${message.message}`);
      break;
  }
}

function showMonitors(monitors, current) {
  const entries = monitors.map(({ id, name, width, height, primary }) =>
    new Option(`${name}（${width}×${height}${primary ? '・メイン' : ''}）`, id));
  for (const select of [$('monitor'), $('monitor-switch')]) {
    select.replaceChildren(...entries.map((option) => option.cloneNode(true)));
    select.value = current ?? '';
  }
}

// ---------------------------------------------------------------- WebRTC

function closePeer() {
  if (peer) peer.onconnectionstatechange = null;
  peer?.close();
  peer = null;
  inputChannel = null;
}

function play() {
  video.play().catch(() => {
    video.muted = true; // autoplay with sound was refused; keep the picture at least
    video.play().catch(() => {});
  });
}

// Phones dim the screen unless a video plays, and the wake lock API needs https.
// So while rectangles are drawn, an empty video plays behind them.
function keepAwakeStream() {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const stream = canvas.captureStream();
  const timer = setInterval(() => {
    if (video.srcObject === stream) context.fillRect(0, 0, 1, 1);
    else clearInterval(timer);
  }, 1000);
  context.fillRect(0, 0, 1, 1);
  return stream;
}

/** Tells the host how long pictures wait here before they are shown. */
let waited = { delay: 0, count: 0 };
setInterval(async () => {
  if (peer?.connectionState !== 'connected') return;
  for (const report of (await peer.getStats()).values()) {
    if (report.type !== 'inbound-rtp' || report.kind !== 'video') continue;
    const now = { delay: report.jitterBufferDelay + report.totalDecodeTime, count: report.jitterBufferEmittedCount };
    if (now.count > waited.count) {
      send({ type: 'stats', epoch, waitMs: Math.round((1000 * (now.delay - waited.delay)) / (now.count - waited.count)) });
    }
    waited = now;
  }
}, 2000);

/**
 * One video element per monitor of the view, each at its place. The first is
 * #screen, which also plays the sound (and keeps phones awake while rectangles are drawn).
 */
let videos = [video];
function layoutVideos(parts) {
  for (const extra of videos.slice(1)) extra.remove();
  videos = parts.map((part, i) => {
    const element = i === 0 ? video : Object.assign(document.createElement('video'), { playsInline: true, autoplay: true, muted: true });
    Object.assign(element.style, { left: `${part.left}px`, top: `${part.top}px`, width: `${part.width}px`, height: `${part.height}px` });
    if (i > 0) $('stage').append(element);
    return element;
  });
}

async function answer(offer) {
  closePeer();
  const current = new RTCPeerConnection();
  peer = current;
  epoch = offer.epoch;

  const isSeamless = Boolean(offer.seamless);
  const drawn = Boolean(offer.tiles) || offer.seamless?.method === 'tiles'; // changed rectangles rather than video
  body.classList.toggle('seamless', isSeamless);
  body.classList.toggle('tiles', drawn);
  if (isSeamless) seamless.reset(offer.seamless.method);
  else if (seamless.active) seamless.stop();
  const view = offer.tiles ?? offer.video ?? { width: 1, height: 1 };
  viewport.setContent(view.width, view.height);
  layoutVideos(offer.video?.parts ?? [{ left: 0, top: 0, width: 1, height: 1 }]);
  if (offer.tiles) tiles.reset(offer.tiles);
  current.ondatachannel = ({ channel }) => {
    if (channel.label === 'input') attachInput(channel);
    else if (isSeamless) seamless.attachChannel(channel);
    else if (offer.tiles) tiles.attach(channel, Number(channel.label.split('-')[1]) || 0);
  };
  video.srcObject = drawn ? keepAwakeStream() : new MediaStream();
  for (const extra of videos.slice(1)) extra.srcObject = new MediaStream();

  current.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: 'ice', epoch: offer.epoch, candidate });
  };
  current.ontrack = ({ track, receiver, transceiver }) => {
    receiver.jitterBufferTarget = 0; // a remote desktop needs low latency more than smoothness
    if (isSeamless && track.kind === 'video') return seamless.attachReceiver(transceiver.mid, track);
    // Sound goes with the first video element; each picture to the element of its monitor.
    const index = track.kind === 'video' ? offer.video?.parts.findIndex(({ mid }) => mid === transceiver.mid) ?? 0 : 0;
    const element = videos[Math.max(0, index)];
    element.srcObject.addTrack(track);
    element.play().catch(() => {});
    play();
  };
  if (drawn) play();
  current.onconnectionstatechange = () => {
    if (current.connectionState === 'connected') {
      setStatus('');
      body.classList.add('streaming');
      input.setEnabled(control && !isSeamless);
      $('surface').focus({ preventScroll: true });
    } else if (current.connectionState === 'failed') {
      sendHello({ force: true });
    }
  };

  // Must be the first await: ICE candidates arriving meanwhile then queue behind it.
  await current.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
  const description = await current.createAnswer();
  // Opus defaults to mono speech; ask the host for stereo music quality.
  description.sdp = description.sdp.replace(/(a=fmtp:\d+ .*minptime=.*)/g, '$1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000');
  await current.setLocalDescription(description);
  if (peer === current) send({ type: 'answer', epoch: offer.epoch, sdp: current.localDescription.sdp });
}

/** The encrypted channel for input; the host sends the key and its clipboard through it. */
function attachInput(channel) {
  inputChannel = channel;
  channel.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'key' && /^[0-9a-f]{64}$/.test(message.key)) localStorage.setItem('key', message.key);
    else if (message.type === 'tracks' && Array.isArray(message.tracks)) seamless.setTracks(message.tracks);
    else if (message.type === 'clipboard' && typeof message.text === 'string') {
      incomingClipboard += message.text;
      if (message.more) return;
      onHostClipboard(incomingClipboard);
      incomingClipboard = '';
    }
  };
}

// ------------------------------------------------------------- clipboard

/**
 * Text copied on the host. Pages on plain http may only write to this device's
 * clipboard right after a tap or key press, e.g. the Ctrl+C that caused this;
 * otherwise the clipboard panel offers it.
 */
function onHostClipboard(text) {
  $('clipboard-text').value = text;
  if (copyHere(text, { quiet: true })) return;
  $('clipboard-badge').hidden = false;
}

function copyHere(text, { quiet = false } = {}) {
  // In the seamless mode the key press that copied happened in one of the windows of the host's windows.
  const target = seamless.focusedWindow() ?? window;
  if (target.navigator.clipboard && target.isSecureContext) {
    target.navigator.clipboard.writeText(text).catch(() => !quiet && setStatus('コピーできませんでした'));
    return true;
  }
  if (quiet && target.navigator.userActivation && !target.navigator.userActivation.isActive) return false;
  const page = target.document;
  const buffer = target === window ? $('copy-buffer') : page.body.appendChild(page.createElement('textarea'));
  const focused = page.activeElement;
  buffer.value = text;
  buffer.select();
  let copied = false;
  try {
    copied = page.execCommand('copy');
  } catch {}
  buffer.value = '';
  if (target !== window) buffer.remove();
  focused?.focus?.({ preventScroll: true });
  return copied;
}

function sendClipboard(text) {
  if (!control || inputChannel?.readyState !== 'open') return;
  for (let i = 0; i === 0 || i < text.length; i += CLIPBOARD_CHUNK) {
    inputChannel.send(JSON.stringify(['clipboard', text.slice(i, i + CLIPBOARD_CHUNK), i + CLIPBOARD_CHUNK < text.length]));
  }
}

$('clipboard-copy').onclick = () => {
  if (copyHere($('clipboard-text').value)) $('clipboard-badge').hidden = true;
};
$('clipboard-send').onclick = () => {
  sendClipboard($('clipboard-text').value);
  $('clipboard').hidden = true;
};
$('clipboard-close').onclick = () => {
  $('clipboard').hidden = true;
  $('surface').focus({ preventScroll: true });
};

// -------------------------------------------------------- seamless mode

/** The host's windows, to open here one by one. Redrawn only when something visible changed, so that taps are not lost. */
let windowsShown = '';
function renderWindows() {
  const entries = seamless.entries();
  const state = JSON.stringify([seamless.blocked, entries.map(({ id, title, minimized, open, blocked, chosen }) => [id, title, minimized, open, blocked, chosen])]);
  if (state === windowsShown) return;
  windowsShown = state;
  const button = (text, action) => Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick: action });
  $('windows-list').replaceChildren(...entries.map((entry) => {
    const item = document.createElement('li');
    const title = Object.assign(document.createElement('span'), { className: 'title', textContent: entry.title || '（無題のウィンドウ）', title: entry.title });
    const note = Object.assign(document.createElement('span'), {
      className: 'state',
      textContent: entry.blocked ? 'ブロックされました' : entry.minimized ? '最小化中' : entry.open ? '表示中' : '',
    });
    item.append(title, note, button(entry.open ? '前面へ' : '開く', () => seamless.open(entry.id)));
    if (entry.open || entry.chosen) item.append(button('閉じる', () => seamless.close(entry.id)));
    return item;
  }));
  $('windows-empty').hidden = entries.length > 0;
  $('windows-blocked').hidden = !seamless.blocked;
}

$('windows-auto').checked = localStorage.getItem('windows-auto') !== 'false';
$('windows-auto').onchange = () => {
  localStorage.setItem('windows-auto', $('windows-auto').checked);
  seamless.setAuto($('windows-auto').checked);
};
seamless.setAuto($('windows-auto').checked);

// ---------------------------------------------------------------- toolbar

$('handle').hidden = false;
$('handle').onclick = () => ($('toolbar').hidden = !$('toolbar').hidden);
// Tapping a tool must not take the focus from the soft keyboard.
$('toolbar').addEventListener('pointerdown', (event) => event.target.closest('button') && event.preventDefault());
$('toolbar').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.key) input.press(button.dataset.key);
  else if (button.dataset.modifier) input.toggleModifier(button.dataset.modifier);
  else ACTIONS[button.dataset.action]?.();
});
const ACTIONS = {
  keyboard: () => input.showKeyboard(),
  clipboard: () => {
    $('clipboard').hidden = !$('clipboard').hidden;
    $('clipboard-badge').hidden = true;
  },
  keymap: () => {
    $('toolbar').hidden = true;
    keymapDialog.open();
  },
  zoom: () => viewport.reset(),
  fullscreen: () => (fullscreenElement() ? exitFullscreen?.call(document) : enterFullscreen()),
  disconnect: () => {
    $('toolbar').hidden = true;
    stop('切断しました');
  },
};

// ---------------------------------------------------------------- options

$('audio').checked = localStorage.getItem('audio') === 'true';
// Phones need fullscreen to get rid of the browser bars; with Keyboard Lock it also keeps browser shortcuts away.
$('fullscreen').checked = (localStorage.getItem('fullscreen') ?? String(matchMedia('(pointer: coarse)').matches || Boolean(keyboardLock))) === 'true';
$('fullscreen').disabled = !requestFullscreen;
$('keyboard-lock-note').hidden = !keyboardLock;
$('method').value = localStorage.getItem('method') ?? 'tiles';
$('chroma').value = localStorage.getItem('chroma') ?? '444';
$('monitor').append(new Option('メインのディスプレイ', ''));

function onOptionChange({ target } = {}) {
  if (target?.id === 'monitor' || target?.id === 'monitor-switch') {
    localStorage.setItem('monitor', target.value);
    for (const select of [$('monitor'), $('monitor-switch')]) select.value = target.value;
  }
  $('chroma-option').hidden = $('method').value !== 'tiles';
  localStorage.setItem('audio', $('audio').checked);
  localStorage.setItem('fullscreen', $('fullscreen').checked);
  localStorage.setItem('method', $('method').value);
  localStorage.setItem('chroma', $('chroma').value);
  if (active) sendHello();
}
for (const id of ['audio', 'fullscreen', 'method', 'chroma', 'monitor', 'monitor-switch']) $(id).onchange = onOptionChange;
onOptionChange();
$('start').onclick = () => {
  video.muted = false;
  begin();
};
