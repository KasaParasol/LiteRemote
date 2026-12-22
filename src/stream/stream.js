// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const MAX_START_KBPS = 8_000;
const STATS_INTERVAL_MS = 2000;
const VIDEO_CODECS = ['video/H264', 'video/VP9', 'video/VP8']; // H.264 first: hardware on both ends
const MAX_ENCODED_PIXELS = 3840 * 2160; // what hardware encoders reliably take
const CLIPBOARD_CHUNK = 32_000; // characters; keeps every message well below the data channel limit
const WINDOW_SLOTS = 16; // video senders prepared for the seamless mode; MAX_WINDOWS in src/main/seamless.js

let connection;
let remoteReady;
let captures; // [{ track, size, share, sender, windowId }] per monitor or window, only for video
let tiles;    // { size, sentAt: Map(key -> Map(batch -> time)), delays: Map(key -> [ms]) }, only for changed rectangles
let seamless = null; // { hz, slots: [{ transceiver, windowId }] }: windows instead of monitors
let audioSender;
let viewSize;
let limits;   // see src/main/settings.js
let control;  // data channel for input from the client, and the key and clipboard for it
let clipboard = null; // newest host clipboard text not yet delivered

// Sender parameters and descriptions must not be changed concurrently.
let queue = Promise.resolve();
function enqueue(task) {
  queue = queue.then(task).catch((error) => console.error(error));
  return queue;
}

host.onClipboard((text) => {
  clipboard = text;
  sendClipboard();
});

host.onSettings((next) => {
  limits = next;
  if (connection) enqueue(applyLimits);
});

// Called by the main process. `parts` are the monitors of the view, placed within width x height.
// In the seamless mode there are no parts yet: windows are added later (addWindow, onWindowAdd).
async function start({ width, height, parts, seamless: isSeamless, hz, audio, method, key, limits: initial }) {
  limits ??= initial; // a change may already have arrived
  viewSize = { width, height };
  if (isSeamless) return startSeamless({ width, height, hz, audio, method, key });
  const isVideo = method === 'video';
  // One capture per monitor; the main process hands out the sources in this order.
  const streams = [];
  for (let i = 0; i < (isVideo ? parts.length : audio ? 1 : 0); i++) {
    streams.push(await navigator.mediaDevices.getDisplayMedia({
      video: { ...sizeOf(parts[i]), frameRate: { ideal: hz, max: hz } },
      audio: audio && i === 0 && SOUND,
    }));
  }
  const sound = streams[0]?.getAudioTracks()[0];

  createConnection();
  openControlChannel(key);
  const total = parts.reduce((sum, part) => sum + part.width * part.height, 0);
  let transceivers = [];
  if (isVideo) {
    captures = streams.map((stream, i) => {
      const [track] = stream.getVideoTracks();
      track.contentHint = 'motion'; // full frame rate; "detail" would cap it
      track.onended = () => host.ended();
      const transceiver = connection.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      preferCodecs(transceiver);
      transceivers.push(transceiver);
      // Bigger monitors get a bigger part of the bit rate.
      return { track, size: sizeOf(parts[i]), hz, share: (parts[i].width * parts[i].height) / total, sender: transceiver.sender };
    });
  } else {
    for (const stream of streams) for (const track of stream.getVideoTracks()) track.stop(); // only the sound was wanted
    tiles = { size: { width, height }, sentAt: new Map(), delays: new Map() };
    parts.forEach((_part, index) => openTileChannels(index));
  }
  if (sound) audioSender = connection.addTransceiver(sound, { direction: 'sendonly', streams: [streams[0]] }).sender;

  await sendOffer(() => ({
    tiles: tiles && { width, height, parts },
    // Which video track shows which monitor.
    video: isVideo ? { width, height, parts: parts.map((part, i) => ({ ...part, mid: transceivers[i].mid })) } : undefined,
  }));
}

const SOUND = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 };

/**
 * The seamless mode. For video, senders without a track are prepared up front, so
 * that windows can come and go without a new offer: each new window's track takes
 * a free sender, and the client is told which window each sender shows.
 */
async function startSeamless({ width, height, hz, audio, method, key }) {
  let sound = null;
  if (audio) {
    // The main process hands out a monitor; only its sound is wanted.
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: SOUND });
    for (const track of stream.getVideoTracks()) track.stop();
    sound = { track: stream.getAudioTracks()[0], stream };
  }
  createConnection();
  openControlChannel(key);
  seamless = { hz, slots: [] };
  if (method === 'video') {
    captures = [];
    for (let i = 0; i < WINDOW_SLOTS; i++) {
      const transceiver = connection.addTransceiver('video', { direction: 'sendonly' });
      preferCodecs(transceiver);
      seamless.slots.push({ transceiver, windowId: null });
    }
  } else {
    tiles = { size: { width, height }, sentAt: new Map(), delays: new Map() };
  }
  if (sound?.track) audioSender = connection.addTransceiver(sound.track, { direction: 'sendonly', streams: [sound.stream] }).sender;
  await sendOffer(() => ({ seamless: { method } }));
}

/** Video, seamless mode: captures a window (the main process has the source ready) and sends it on a free sender. */
async function addWindow({ id, width, height }) {
  const slot = seamless.slots.find(({ windowId }) => windowId === null);
  if (!slot) throw new Error('no free video sender');
  slot.windowId = id; // taken before waiting, so that the next window gets another one
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { ...sizeOf({ width, height }), frameRate: { ideal: seamless.hz, max: seamless.hz } } });
  } catch (error) {
    if (slot.windowId === id) slot.windowId = null;
    throw error;
  }
  const [track] = stream.getVideoTracks();
  if (slot.windowId !== id) return track.stop(); // removed in the meantime
  track.contentHint = 'motion';
  track.onended = () => slot.windowId === id && host.windowEnded(id);
  const capture = { track, size: sizeOf({ width, height }), area: width * height, hz: seamless.hz, share: 1, sender: slot.transceiver.sender, windowId: id };
  captures.push(capture);
  await enqueue(() => slot.transceiver.sender.replaceTrack(track));
  rebalance();
  sendTracks();
}

host.onWindowAdd(({ id }) => {
  if (tiles) openTileChannels(`w${id}`);
});

host.onWindowRemove((id) => {
  if (!seamless) return;
  if (tiles) return closeTileChannels(`w${id}`);
  const slot = seamless.slots.find(({ windowId }) => windowId === id);
  if (slot) slot.windowId = null;
  const capture = captures.find(({ windowId }) => windowId === id);
  if (!capture) return;
  captures.splice(captures.indexOf(capture), 1);
  capture.track.onended = null;
  capture.track.stop();
  enqueue(() => capture.sender.replaceTrack(null));
  rebalance();
  sendTracks();
});

host.onWindowResize(({ id, width, height }) => {
  const capture = captures?.find(({ windowId }) => windowId === id);
  if (!capture) return;
  capture.size = sizeOf({ width, height });
  capture.area = width * height;
  rebalance();
});

/** Bigger windows get a bigger part of the bit rate. */
function rebalance() {
  const total = captures.reduce((sum, { area }) => sum + area, 0) || 1;
  for (const capture of captures) capture.share = capture.area / total;
  enqueue(applyLimits);
}

/** Tells the client which sender shows which window. */
function sendTracks() {
  if (!seamless || !captures || control?.readyState !== 'open') return;
  const list = seamless.slots.filter(({ windowId }) => windowId !== null).map(({ windowId, transceiver }) => ({ id: windowId, mid: transceiver.mid }));
  control.send(JSON.stringify({ type: 'tracks', tracks: list }));
}

function createConnection() {
  connection = new RTCPeerConnection();
  const answered = new Promise((resolve) => (remoteReady = resolve));
  host.onSignal((message) => onSignal(message, answered));
  connection.onicecandidate = ({ candidate }) => {
    if (candidate) host.signal({ type: 'ice', candidate: candidate.toJSON() });
  };
  connection.onconnectionstatechange = () => {
    if (connection.connectionState === 'failed') host.ended();
  };
}

/** `describe` adds to the offer; it runs once the transceivers have their mids. */
async function sendOffer(describe) {
  await connection.setLocalDescription();
  await enqueue(applyLimits);
  host.signal({ type: 'offer', sdp: connection.localDescription.sdp, ...describe() });
  setInterval(reportStats, STATS_INTERVAL_MS);
}

// Without a size Chromium scales the capture down to the size of the host's own screen.
const sizeOf = ({ width, height }) => ({ width: { ideal: width, max: width }, height: { ideal: height, max: height } });

/** Input from the client goes to the main process, which checks and injects it. */
function openControlChannel(key) {
  control = connection.createDataChannel('input');
  control.onopen = () => {
    // Only this encrypted connection carries the key, never the signaling.
    control.send(JSON.stringify({ type: 'key', key }));
    sendClipboard();
    sendTracks();
  };
  control.onmessage = ({ data }) => host.input(data);
}

function sendClipboard() {
  if (clipboard === null || control?.readyState !== 'open') return;
  const text = clipboard;
  clipboard = null;
  for (let i = 0; i === 0 || i < text.length; i += CLIPBOARD_CHUNK) {
    control.send(JSON.stringify({ type: 'clipboard', text: text.slice(i, i + CLIPBOARD_CHUNK), more: i + CLIPBOARD_CHUNK < text.length }));
  }
}

/**
 * Passes one capture's tilecast messages on to the client, and the client's
 * acknowledgements back. `key` is a monitor's index or 'w' and a window's id.
 */
const tileChannels = new Map();
function openTileChannels(key) {
  closeTileChannels(key);
  const reliable = connection.createDataChannel(`tiles-${key}`);
  const lossy = connection.createDataChannel(`pointer-${key}`, { ordered: false, maxRetransmits: 0 });
  const channels = { reliable, lossy };
  tileChannels.set(key, channels);
  tiles.sentAt.set(key, new Map());
  tiles.delays.set(key, []);
  reliable.binaryType = 'arraybuffer';
  reliable.onopen = () => host.tilesOpen(key);
  reliable.onclose = () => {
    // Windows come and go; a monitor's channel closes only when the connection breaks.
    if (!seamless) host.ended();
  };
  reliable.onmessage = ({ data }) => {
    if (tileChannels.get(key) !== channels) return;
    const batch = new DataView(data).getUint32(0, true);
    host.acknowledge(key, batch);
    const sentAt = tiles.sentAt.get(key);
    tiles.delays.get(key).push(performance.now() - sentAt.get(batch));
    sentAt.delete(batch);
  };
}

function closeTileChannels(key) {
  const channels = tileChannels.get(key);
  if (!channels) return;
  tileChannels.delete(key);
  tiles.sentAt.delete(key);
  tiles.delays.delete(key);
  channels.reliable.onclose = null;
  channels.reliable.close();
  channels.lossy.close();
}

host.onTiles((key, messages) => {
  const { reliable, lossy } = tileChannels.get(key) ?? {};
  if (!reliable) return;
  for (const message of messages) {
    const channel = message[0] === 4 ? lossy : reliable; // 4: pointer position
    if (channel.readyState === 'open') channel.send(message);
    if (message[0] === 2) tiles.sentAt.get(key).set(new DataView(message.buffer, message.byteOffset).getUint32(2, true), performance.now());
  }
});

async function applyLimits() {
  for (const capture of captures ?? []) await applyVideoLimits(capture);
  if (audioSender) {
    const audio = audioSender.getParameters();
    audio.encodings[0].maxBitrate = limits.audio.maxKbps * 1000;
    await audioSender.setParameters(audio);
  }
}

async function applyVideoLimits({ track, size, hz, share, sender }) {
  if (track.readyState !== 'live') return;
  const fps = Math.min(limits.fps, hz);
  await track.applyConstraints({ ...size, frameRate: { ideal: fps, max: fps } });

  const fit = Math.sqrt((size.width.max * size.height.max) / MAX_ENCODED_PIXELS);
  const video = sender.getParameters();
  if (!video.encodings?.length) return; // not sending yet
  video.degradationPreference = 'maintain-resolution'; // text has to stay readable
  Object.assign(video.encodings[0], {
    maxBitrate: Math.max(100_000, Math.round(limits.video.maxKbps * 1000 * share)),
    scaleResolutionDownBy: Math.max(1, fit, 1 / limits.video.scale),
    maxFramerate: fps,
    networkPriority: 'high',
    priority: 'high',
  });
  await sender.setParameters(video);
}

async function onSignal(message, answered) {
  if (message.type === 'answer') {
    await enqueue(() => connection.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(message.sdp) }));
    remoteReady();
  } else if (message.type === 'ice') {
    // Browsers hide their LAN address behind an mDNS name, which the host cannot resolve.
    // The connection does not need it: the client reaches the host's address, and the
    // host learns the client's from that.
    if (/ [0-9a-f-]+\.local /i.test(message.candidate?.candidate ?? '')) return;
    await answered;
    await connection.addIceCandidate(message.candidate);
  } else if (message.type === 'stats' && Number.isFinite(message.waitMs)) {
    clientWaitMs = message.waitMs;
  }
}

function preferCodecs(transceiver) {
  const rank = ({ mimeType }) => {
    const index = VIDEO_CODECS.indexOf(mimeType);
    return index < 0 ? VIDEO_CODECS.length : index;
  };
  const { codecs } = RTCRtpSender.getCapabilities('video');
  transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
}

// Without this Chromium starts at 300 kbit/s and the desktop is a blur for seconds.
// Starting too high instead fills the queues of a slow network and causes lag.
function withStartBitrate(sdp) {
  const startKbps = Math.min(MAX_START_KBPS, Math.round(limits.video.maxKbps / 4));
  const [head, ...media] = sdp.split(/(?=^m=)/m);
  return [head, ...media.map((section) => {
    if (!section.startsWith('m=video')) return section;
    const payload = section.split(/\s+/, 4)[3];
    const fmtp = new RegExp(`^(a=fmtp:${payload} .*?)\\r?$`, 'm');
    const setting = `x-google-start-bitrate=${startKbps}`;
    return fmtp.test(section) ? section.replace(fmtp, `$1;${setting}\r`) : `${section}a=fmtp:${payload} ${setting}\r\n`;
  })].join('');
}

let clientWaitMs;
let previous = { bytes: 0, time: performance.now() };

async function reportStats() {
  if (connection.connectionState !== 'connected') return;
  const reports = [...(await connection.getStats()).values()];
  const videos = reports.filter(({ type, kind, frameWidth }) => type === 'outbound-rtp' && kind === 'video' && frameWidth);
  const route = reports.find(({ type, nominated, state }) => type === 'candidate-pair' && nominated && state === 'succeeded');
  if (!route || (captures && videos.length === 0 && !seamless)) return;

  const now = { bytes: route.bytesSent, time: performance.now() };
  const elapsed = now.time - previous.time;
  const common = {
    mbps: ((now.bytes - previous.bytes) * 8) / elapsed / 1000,
    rttMs: Math.round(route.currentRoundTripTime * 1000),
  };
  previous = now;
  if (tiles) {
    const lists = [...tiles.delays.values()];
    const delays = lists.flat();
    const busiest = Math.max(0, ...lists.map((list) => list.length));
    for (const key of tiles.delays.keys()) tiles.delays.set(key, []);
    return host.stats({
      ...common,
      ...tiles.size,
      method: 'tiles',
      fps: Math.round((1000 * busiest) / elapsed),
      delayMs: delays.length > 0 ? Math.round(delays.reduce((sum, delay) => sum + delay) / delays.length) : undefined,
    });
  }
  if (videos.length === 0) return host.stats({ ...common, method: 'video', ...viewSize, fps: 0, limitedBy: 'none' });
  const [first] = videos;
  // Several monitors: the size of the whole view as sent, at the first monitor's scale.
  const scale = first.frameWidth / (captures[0]?.size.width.max ?? first.frameWidth) || 1;
  host.stats({
    ...common,
    method: 'video',
    encoder: first.encoderImplementation,
    gpu: videos.every((video) => video.powerEfficientEncoder === true),
    waitMs: clientWaitMs,
    width: videos.length === 1 || seamless ? first.frameWidth : Math.round(viewSize.width * scale),
    height: videos.length === 1 || seamless ? first.frameHeight : Math.round(viewSize.height * scale),
    fps: Math.round(Math.max(...videos.map((video) => video.framesPerSecond ?? 0))),
    limitedBy: videos.map((video) => video.qualityLimitationReason).find((reason) => reason !== 'none') ?? 'none',
  });
}
