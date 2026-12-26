// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { InputController } from './input.js';
import { TileView } from './tiles.js';
import { Viewport } from './viewport.js';

const POLL_MS = 250;
const USER_RESIZE_GRACE_MS = 1000; // while the user moves or sizes a browser window, the host's frame does not change it back
const RESIZE_SETTLE_MS = 300;
const MOVE_SETTLE_MS = 500;       // a moveTo may take effect late; until then the position is not the user's doing
const PENDING_MS = 5000;          // how long a window opened here waits for the host to capture it
const NAME_PREFIX = 'literemote-';

/**
 * The seamless mode, on the client. Every host window that is shown gets a
 * browser window of its own (window.html), placed and sized as on the host,
 * scaled so that the host's desktop fits this screen. This page keeps the
 * connection, draws into those windows and takes their input.
 *
 * Usually the host has added a virtual display of this screen's size and moved
 * the windows onto it ("sync"): the desktop is then that display, this screen
 * shows it 1:1, and positions are kept in step both ways. Without one (no driver
 * on the host, or no permission to control it), the desktop is the host's whole
 * desktop, a window is placed only when it opens, and only sizes are kept in step.
 *
 * Menus, drop-down lists and tooltips ("overlays") are drawn into the browser
 * window of the app window they belong to, at their place relative to it.
 *
 * Messages from the host (see src/main/seamless.js):
 *   update({ desktop, sync, foreground, auto, windows: [{ id, kind, title, x, y, width, height, minimized, owner, parent, chosen, captured }] })
 *   attachChannel(channel)     tiles-w<id> and pointer-w<id>, for the changed-rectangle method
 *   setTracks([{ id, mid }])   which video receiver shows which window, for the video method
 */
export class Seamless {
  #hooks;
  #method = 'tiles';
  #desktop = null;
  #sync = false;         // the desktop is a virtual display of this screen: positions are kept in step
  #windows = new Map();  // id -> what the host says about it
  #pictures = new Map(); // id -> Picture, for every captured window
  #popups = new Map();   // id -> Popup, for app windows
  #receivers = new Map(); // mid -> MediaStreamTrack
  #pending = new Map();  // id -> time: opened or kept here, not yet confirmed by the host
  #dismissed = new Set(); // dialogs closed here, which the host shows because of their owner
  #blocked = new Set();   // the browser refused to open them without a tap
  #auto = null;           // what the user wants; sent once the host is listening
  #timer = 0;
  control = false;

  /**
   * @param {{ keymap: import('./keymap.js').Keymap, send(message: object): void, sendInput(message: any[]): void,
   *           onPaste(text: string): void, onChange(): void }} hooks
   *   send: over the signaling connection; sendInput: over the input channel; onChange: the list changed
   */
  constructor(hooks) {
    this.#hooks = hooks;
    // window.js in each browser window looks for this.
    window.liteRemoteSeamless = this;
    addEventListener('pagehide', () => this.stop());
  }

  get active() {
    return this.#desktop !== null;
  }

  /** A new connection: the windows stay open and get their pictures anew. */
  reset(method) {
    this.#method = method === 'video' ? 'video' : 'tiles';
    for (const picture of this.#pictures.values()) picture.unmount();
    this.#pictures.clear();
    this.#receivers.clear();
    // Ask the host for the windows still open here.
    const now = performance.now();
    for (const id of this.#popups.keys()) this.#pending.set(id, now);
    this.#desktop ??= { x: 0, y: 0, width: 1, height: 1 };
  }

  /** Leaves the seamless mode: closes every window. */
  stop() {
    clearInterval(this.#timer);
    this.#timer = 0;
    for (const id of [...this.#popups.keys()]) this.#closePopup(id);
    for (const picture of this.#pictures.values()) picture.unmount();
    this.#pictures.clear();
    this.#receivers.clear();
    this.#windows.clear();
    this.#pending.clear();
    this.#dismissed.clear();
    this.#blocked.clear();
    this.#desktop = null;
    this.#hooks.onChange();
  }

  setControl(control) {
    this.control = control;
    for (const popup of this.#popups.values()) popup.input?.setEnabled(control);
  }

  setAuto(on) {
    this.#auto = on;
    this.#hooks.send({ type: 'auto', on });
  }

  // ---------------------------------------------------------- from the host

  update({ desktop, windows, auto, sync }) {
    this.#desktop = desktop;
    this.#sync = sync === true;
    this.#windows = new Map(windows.map((window) => [window.id, window]));
    if (this.#auto !== null && auto !== this.#auto) this.#hooks.send({ type: 'auto', on: this.#auto });

    const now = performance.now();
    for (const [id, since] of this.#pending) {
      const window = this.#windows.get(id);
      if (!window || window.captured || now - since > PENDING_MS) this.#pending.delete(id);
      // Opened here or still open from before a reconnect: the host has to capture it.
      else if (!window.chosen) this.#hooks.send({ type: 'share', id, on: true });
    }
    for (const id of [...this.#dismissed, ...this.#blocked]) {
      if (!this.#windows.get(id)?.captured) {
        this.#dismissed.delete(id);
        this.#blocked.delete(id);
      }
    }

    for (const window of windows) if (window.captured && !this.#pictures.has(window.id)) this.#pictures.set(window.id, new Picture(window.id));
    for (const [id, picture] of this.#pictures) {
      if (this.#windows.get(id)?.captured) continue;
      picture.unmount();
      this.#pictures.delete(id);
    }
    for (const id of [...this.#popups.keys()]) if (!this.#windows.get(id)?.captured && !this.#pending.has(id)) this.#closePopup(id);
    for (const window of windows) {
      if (window.kind === 'app' && window.captured && !this.#popups.has(window.id) && !this.#dismissed.has(window.id) && !this.#blocked.has(window.id)) {
        this.#open(window);
      }
    }
    for (const popup of this.#popups.values()) this.#layout(popup);
    this.#mountPictures();
    this.#hooks.onChange();
  }

  attachChannel(channel) {
    const [, kind, id] = channel.label.match(/^(tiles|pointer)-w(\d+)$/) ?? [];
    if (!id) return;
    let picture = this.#pictures.get(id);
    if (!picture) this.#pictures.set(id, (picture = new Picture(id)));
    picture.addChannel(kind, channel);
    this.#mountPictures(); // the list of windows may have come before the offer
  }

  /** The video receivers, as they appear; which window each shows comes with setTracks. */
  attachReceiver(mid, track) {
    this.#receivers.set(mid, track);
  }

  setTracks(list) {
    const tracks = new Map(list.map(({ id, mid }) => [String(id), this.#receivers.get(mid) ?? null]));
    for (const picture of this.#pictures.values()) picture.setTrack(tracks.get(picture.id) ?? null);
    for (const [id, track] of tracks) {
      if (!track || this.#pictures.has(id)) continue;
      const picture = new Picture(id);
      picture.setTrack(track);
      this.#pictures.set(id, picture);
    }
    this.#mountPictures();
  }

  // -------------------------------------------------------- from this page

  /** The app windows to choose from, for the list on this page. */
  entries() {
    return [...this.#windows.values()].filter(({ kind }) => kind === 'app').map((window) => ({
      ...window,
      open: this.#popups.has(window.id),
      blocked: this.#blocked.has(window.id),
    }));
  }

  get blocked() {
    return this.#blocked.size > 0;
  }

  /** Opens a host window here, or brings its browser window to the front. Call it from a tap or click. */
  open(id) {
    const window = this.#windows.get(id);
    if (!window || window.kind !== 'app') return;
    const popup = this.#popups.get(id);
    if (popup?.win && !popup.win.closed) {
      popup.win.focus();
      this.#focus(id);
      return;
    }
    this.#dismissed.delete(id);
    this.#blocked.delete(id);
    if (!window.captured) {
      this.#pending.set(id, performance.now());
      this.#hooks.send({ type: 'share', id, on: true });
    }
    this.#open(window);
    this.#hooks.onChange();
  }

  /** Stops showing a host window here; the window itself stays open on the host. */
  close(id) {
    this.#pending.delete(id);
    if (this.#windows.get(id)?.chosen) this.#hooks.send({ type: 'share', id, on: false });
    else this.#dismissed.add(id);
    this.#closePopup(id);
    this.#hooks.onChange();
  }

  /** The browser window that has the focus, if it is one of ours. */
  focusedWindow() {
    for (const { win } of this.#popups.values()) {
      try {
        if (win && !win.closed && win.document.hasFocus()) return win;
      } catch {}
    }
    return null;
  }

  /** Called by window.js once a browser window has loaded, also after a reload. */
  adopt(win) {
    const id = win.name.startsWith(NAME_PREFIX) ? win.name.slice(NAME_PREFIX.length) : '';
    const popup = this.#popups.get(id);
    if (!popup || (!this.#windows.get(id)?.captured && !this.#pending.has(id))) return win.close();
    popup.win = win;
    this.#mount(popup);
  }

  // ------------------------------------------------------------ the windows

  /**
   * Host pixels per CSS pixel here. In step, the host's virtual display is this
   * whole screen. Otherwise the host's desktop fits the usable part of this
   * screen, and is not shown larger than its pixels.
   */
  #scale() {
    const { width, height } = this.#desktop;
    if (this.#sync) {
      const { cssWidth, cssHeight } = screenSize();
      return Math.max(width / cssWidth, height / cssHeight);
    }
    return Math.max(width / screen.availWidth, height / screen.availHeight, 1 / devicePixelRatio);
  }

  /** Where the desktop's top left corner is on this screen, in CSS pixels. */
  #origin() {
    // Only one screen here is considered: the one this page is on.
    return this.#sync ? { left: screen.left ?? 0, top: screen.top ?? 0 } : { left: screen.availLeft ?? 0, top: screen.availTop ?? 0 };
  }

  /** Where a host window's content goes on this screen, in CSS pixels. */
  #placement({ x, y, width, height }) {
    const scale = this.#scale();
    const origin = this.#origin();
    return {
      left: Math.round(origin.left + (x - this.#desktop.x) / scale),
      top: Math.round(origin.top + (y - this.#desktop.y) / scale),
      width: Math.max(80, Math.round(width / scale)),
      height: Math.max(40, Math.round(height / scale)),
    };
  }

  #open(window) {
    const place = this.#placement(window);
    let win = null;
    try {
      win = globalThis.open('/window.html', `${NAME_PREFIX}${window.id}`, `popup,width=${place.width},height=${place.height},left=${place.left},top=${place.top}`);
    } catch {}
    if (!win) {
      // Popups need a tap, unless the user has allowed them for this site.
      this.#blocked.add(window.id);
      return;
    }
    const popup = new Popup(window.id);
    popup.win = win;
    this.#popups.set(window.id, popup);
    this.#timer ||= setInterval(() => this.#poll(), POLL_MS);
  }

  #closePopup(id) {
    const popup = this.#popups.get(id);
    if (!popup) return;
    this.#popups.delete(id);
    this.#unmount(popup);
    try {
      popup.win?.close();
    } catch {}
  }

  /** Sets up a loaded browser window: the stage, the input, and the pictures that belong in it. */
  #mount(popup) {
    const { win } = popup;
    const document = win.document;
    const $ = (id) => document.getElementById(id);
    popup.stage = $('stage');
    popup.surface = $('surface');
    popup.pointer = $('pointer');
    popup.notice = $('notice');
    document.body.classList.toggle('tiles', this.#method === 'tiles');
    popup.viewport = new Viewport([popup.stage], win);
    // Before the input controller's own handler: the window has to be in front on the host before a click arrives.
    popup.surface.addEventListener('pointerdown', () => this.#focus(popup.id));
    win.addEventListener('focus', () => this.#focus(popup.id));
    win.addEventListener('resize', () => this.#onResize(popup));
    win.addEventListener('pagehide', () => {
      if (popup.win === win) this.#unmount(popup);
    });
    popup.notice.onclick = () => this.#focus(popup.id);
    popup.input = new InputController({
      win,
      clamp: false, // menus may reach beyond the window
      keymap: this.#hooks.keymap,
      surface: popup.surface,
      viewport: popup.viewport,
      ime: $('ime'),
      send: (message) => this.#hooks.sendInput(message[0] === 'move' ? [...message, popup.id] : message),
      onPointerKind: (mouse) => this.#pictures.get(popup.id)?.tiles?.setLocalPointer(mouse),
      onSticky: () => {},
      onPaste: (text) => this.#hooks.onPaste(text),
      active: () => true,
    });
    popup.input.setEnabled(this.control);
    popup.hostFrame = null;
    this.#layout(popup);
    this.#mountPictures();
    popup.surface.focus({ preventScroll: true });
  }

  #unmount(popup) {
    popup.input?.setEnabled(false);
    popup.input = null;
    for (const picture of this.#pictures.values()) if (picture.popup === popup) picture.unmount();
    popup.stage = null;
  }

  /** Puts every picture into the browser window it belongs in: its own, or for overlays their app window's. */
  #mountPictures() {
    for (const picture of this.#pictures.values()) {
      const info = this.#windows.get(picture.id);
      if (!info) continue;
      const home = this.#popups.get(info.kind === 'app' ? info.id : info.parent);
      const target = home?.stage ? home : null;
      if (picture.popup !== target) {
        picture.unmount();
        if (target) picture.mount(target, info, this.#method);
        if (target && picture.stale) {
          // What was drawn before is gone with its canvas (a reload, or an overlay that changed windows).
          picture.stale = false;
          this.#hooks.send({ type: 'refresh', id: picture.id });
        }
      }
      if (picture.popup) picture.place(info, this.#windows.get(info.parent));
    }
  }

  /**
   * Sizes a browser window as its host window, whenever that changes size. In
   * step, it is also moved whenever the host window moves. Otherwise it is placed
   * where the host window is only once, when it opens: afterwards the positions
   * here and on the host are independent, since this screen may be larger than the
   * host's and a position here may lie off the host's desktop.
   */
  #layout(popup) {
    const window = this.#windows.get(popup.id);
    const { win } = popup;
    if (!window || !win || win.closed || !popup.stage) return;
    win.document.title = window.title || 'LiteRemote';
    popup.notice.hidden = !window.minimized;
    popup.notice.textContent = 'このウィンドウはホスト PC で最小化されています。クリックで元に戻します';
    // A minimized window is reported tiny and far away: keep the last picture where it is.
    if (window.minimized) return;
    popup.viewport.setContent(window.width || 1, window.height || 1);
    const frame = { x: window.x, y: window.y, width: window.width, height: window.height };
    const previous = popup.hostFrame;
    const resized = !previous || previous.width !== frame.width || previous.height !== frame.height;
    const moved = !previous || previous.x !== frame.x || previous.y !== frame.y;
    if (popup.placed && !resized && !(this.#sync && moved)) return;
    popup.hostFrame = frame;
    if (performance.now() - popup.userChangedAt < USER_RESIZE_GRACE_MS) return;

    const target = this.#placement(window);
    const chrome = chromeOf(win);
    if (Math.abs(win.innerWidth - target.width) > 2 || Math.abs(win.innerHeight - target.height) > 2) {
      win.resizeTo(target.width + chrome.width, target.height + chrome.height);
    }
    popup.expected = { ...popup.expected, width: target.width, height: target.height };
    if (popup.placed && !this.#sync) return;
    // The first time (now that the size of the browser's frame is known), and in step every time: where the host window is.
    popup.placed = true;
    const left = target.left - chrome.left;
    const top = target.top - chrome.top;
    if (Math.abs(win.screenX - left) > 2 || Math.abs(win.screenY - top) > 2) {
      win.moveTo(left, top);
      popup.movedAt = performance.now();
      popup.settled = false;
    }
    Object.assign(popup.expected, { x: left, y: top });
  }

  /** Notices browser windows that were closed here, and, in step, those moved here. */
  #poll() {
    const now = performance.now();
    for (const popup of [...this.#popups.values()]) {
      const { win, expected } = popup;
      if (!win || win.closed) {
        this.close(popup.id);
        continue;
      }
      if (!this.#sync || !expected || expected.x === undefined || !popup.stage || now - popup.movedAt < MOVE_SETTLE_MS) continue;
      if (!popup.settled) {
        // Where the browser actually put it after moveTo, which may differ a little
        // (its frame is estimated, and it keeps windows on the screen). Taking that
        // for the user's doing would move the host window, and then this one again.
        popup.settled = true;
        expected.x = win.screenX;
        expected.y = win.screenY;
        continue;
      }
      if (Math.abs(win.screenX - expected.x) > 2 || Math.abs(win.screenY - expected.y) > 2) {
        expected.x = win.screenX;
        expected.y = win.screenY;
        popup.userChangedAt = now;
        this.#placeHost(popup);
      }
    }
    if (this.#popups.size === 0) {
      clearInterval(this.#timer);
      this.#timer = 0;
    }
  }

  #onResize(popup) {
    const { win, expected } = popup;
    if (!expected || (Math.abs(win.innerWidth - expected.width) <= 2 && Math.abs(win.innerHeight - expected.height) <= 2)) return;
    expected.width = win.innerWidth;
    expected.height = win.innerHeight;
    popup.userChangedAt = performance.now();
    win.clearTimeout(popup.resizeTimer);
    popup.resizeTimer = win.setTimeout(() => this.#placeHost(popup), RESIZE_SETTLE_MS);
  }

  /**
   * The user moved or sized a browser window here. The host window gets the same
   * size; in step it also moves to the same place, otherwise it stays where it is.
   */
  #placeHost(popup) {
    const window = this.#windows.get(popup.id);
    const { win } = popup;
    if (!this.control || !window || window.minimized || !win || win.closed) return;
    const scale = this.#scale();
    let { x, y } = window;
    if (this.#sync) {
      const chrome = chromeOf(win);
      const origin = this.#origin();
      x = Math.round(this.#desktop.x + (win.screenX + chrome.left - origin.left) * scale);
      y = Math.round(this.#desktop.y + (win.screenY + chrome.top - origin.top) * scale);
    }
    this.#hooks.sendInput(['place', popup.id, x, y, Math.round(win.innerWidth * scale), Math.round(win.innerHeight * scale)]);
  }

  #focus(id) {
    if (this.control) this.#hooks.sendInput(['focus', id]);
  }
}

/** A browser window that shows one host app window. */
class Popup {
  win = null;
  stage = null;
  surface = null;
  pointer = null;
  notice = null;
  viewport = null;
  input = null;
  hostFrame = null;  // the host window's frame as last applied
  placed = false;    // moved to the host window's position, at least once after opening
  expected = null;   // the content size (and in step the screen position) this window should have, to tell the user's changes
  userChangedAt = -Infinity;
  movedAt = -Infinity;
  settled = true;    // the last moveTo here has taken effect, and its result is in expected
  resizeTimer = 0;

  constructor(id) {
    this.id = id;
  }
}

/**
 * One captured window: its data channels (changed rectangles) or its video
 * track, and the elements it is drawn in. Messages that arrive before there is
 * a place to draw them are kept.
 */
class Picture {
  popup = null;
  element = null;
  tiles = null;
  video = null;
  track = null;
  stale = false; // changed rectangles were drawn and then lost: the capture has to start over
  #channels = new Map(); // 'tiles' | 'pointer' -> { channel, backlog }

  constructor(id) {
    this.id = id;
  }

  addChannel(kind, channel) {
    const entry = { channel, backlog: [] };
    this.#channels.set(kind, entry);
    channel.binaryType = 'arraybuffer';
    if (this.tiles && kind === 'pointer') {
      this.tiles.attach(channel, 0);
    } else if (this.tiles) {
      // A new capture (after a refresh) starts from scratch.
      const { popup, info, method } = this.#mounted;
      this.unmount();
      this.mount(popup, info, method);
    } else {
      // Of the pointer positions only the newest matters.
      channel.onmessage = ({ data }) => (kind === 'pointer' ? (entry.backlog = [data]) : entry.backlog.push(data));
    }
    if (kind === 'tiles') this.stale = false;
  }

  setTrack(track) {
    if (track === this.track) return;
    this.track = track;
    if (this.video) this.#play();
  }

  #mounted = null;

  mount(popup, info, method) {
    const document = popup.win.document;
    const element = document.createElement('div');
    element.className = info.kind === 'app' ? 'picture' : 'picture overlay';
    this.popup = popup;
    this.element = element;
    this.#mounted = { popup, info, method };
    if (method === 'video') {
      this.video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true });
      element.append(this.video);
      this.#play();
    } else {
      const canvas = document.createElement('canvas');
      element.append(canvas);
      const app = info.kind === 'app';
      this.tiles = new TileView(canvas, app ? popup.pointer : null, app ? popup.viewport : null, app ? popup.surface : null, { onSize: () => {} });
      this.tiles.reset({ width: Math.max(1, info.width), height: Math.max(1, info.height) });
      for (const entry of this.#channels.values()) {
        this.tiles.attach(entry.channel, 0, entry.backlog);
        entry.backlog = [];
      }
    }
    // The app window at the bottom, overlays above it.
    if (info.kind === 'app') popup.stage.prepend(element);
    else popup.stage.append(element);
  }

  unmount() {
    if (this.tiles) this.stale = true;
    this.tiles?.stop();
    this.element?.remove();
    for (const entry of this.#channels.values()) {
      // Keep acknowledging, so that the host does not wait for a picture nobody draws.
      entry.channel.onmessage = ({ data }) => {
        const view = new DataView(data);
        if (view.getUint8(0) === 2 && entry.channel.readyState === 'open') entry.channel.send(data.slice(2, 6));
      };
    }
    this.tiles = null;
    this.video = null;
    this.element = null;
    this.popup = null;
    this.#mounted = null;
  }

  /** Overlays sit where they are on the host, relative to their app window. */
  place(info, parent) {
    if (info.kind === 'app' || !parent) return;
    Object.assign(this.element.style, {
      left: `${info.x - parent.x}px`,
      top: `${info.y - parent.y}px`,
      width: `${info.width}px`,
      height: `${info.height}px`,
    });
  }

  #play() {
    this.video.srcObject = this.track ? new MediaStream([this.track]) : null;
    if (this.track) this.video.play().catch(() => {});
  }
}

/** This screen in CSS pixels, the same way the page reports it to the host (see measureScreen in client.js). */
function screenSize() {
  let { width, height } = screen;
  const landscape = matchMedia('(orientation: landscape)').matches;
  if (landscape ? width < height : width > height) [width, height] = [height, width];
  return { cssWidth: width, cssHeight: height };
}

function chromeOf(win) {
  // The browser's frame and title bar; assumed to be at the top, with equal borders elsewhere.
  const width = Math.max(0, win.outerWidth - win.innerWidth);
  const height = Math.max(0, win.outerHeight - win.innerHeight);
  const left = Math.round(width / 2);
  return { width, height, left, top: Math.max(0, height - left) };
}

