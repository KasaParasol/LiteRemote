// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Turns what happens on this device into input for the host:
//   ['move', x, y]          x, y as fractions of the picture
//   ['button', 0-4, down]   left, middle, right, back, forward
//   ['wheel', v, h]         120 per notch; positive scrolls up / right
//   ['key', code, down]     KeyboardEvent.code; the host's layout decides the character
//   ['text', text]          typed characters, e.g. from a soft keyboard or an IME on this device
//   ['mask']                keeps a released Alt or Win from opening the menu bar or Start
//   ['release']             let go of everything
//
// A mouse moves the host's pointer directly. A touch screen works like one too:
// tap to click, drag to drag, hold for a right click, two fingers to scroll, and
// pinch to zoom the picture here.
//
// In the seamless mode each browser window that shows a host window has its own
// controller; its moves carry the window's id: ['move', x, y, id], with x and y
// relative to that window and possibly outside it (menus that reach beyond it).

const LONG_PRESS_MS = 500;
const TAP_SLOP = 10;          // CSS pixels a finger may wander and still tap
const DOUBLE_TAP_MS = 400;
const DOUBLE_TAP_SLOP = 24;   // a second tap this close lands exactly on the first
const PINCH_SLOP = 24;
const SCROLL_SLOP = 12;
const SENTINEL = '  ';        // keeps something in the soft keyboard's field for backspace to delete
const MODIFIERS = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
const BUTTON_BITS = [[1, 0], [4, 1], [2, 2], [8, 3], [16, 4]]; // PointerEvent.buttons bit -> button
const SIDES = { ctrl: ['ControlLeft', 'ControlRight'], alt: ['AltLeft', 'AltRight'], shift: ['ShiftLeft', 'ShiftRight'], meta: ['MetaLeft', 'MetaRight'] };

export class InputController {
  #surface;
  #viewport;
  #ime;
  #send;
  #hooks;
  #window;
  #clamp;
  enabled = false;

  #buttons = 0;           // mouse buttons the host believes are down, as PointerEvent.buttons
  #pendingMove = null;
  #moveFrame = 0;
  #wheel = { v: 0, h: 0 };
  #touches = new Map();   // pointerId -> { x, y }
  #gesture = null;
  #lastTap = null;        // { time, x, y, content }
  #held = new Set();      // key codes the host believes are down
  #sticky = new Set();    // modifiers latched from the toolbar
  #pasteTimer = 0;
  #keymap;
  #remapped = new Map();  // key code here -> key code held on the host instead
  #swallowed = new Set(); // keys here whose release means nothing to the host

  /**
   * @param {{ surface: HTMLElement, viewport: import('./viewport.js').Viewport, ime: HTMLTextAreaElement,
   *           send(message: any[]): void, onPointerKind(mouse: boolean): void, onSticky(codes: Set<string>): void,
   *           onPaste(text: string): void, keymap?: import('./keymap.js').Keymap,
   *           win?: Window, clamp?: boolean, active?(): boolean }} options
   *   win: the window to listen to; clamp: keep positions within the picture;
   *   active: whether keys go to the host now
   */
  constructor({ surface, viewport, ime, send, keymap, win = window, clamp = true, ...hooks }) {
    this.#keymap = keymap ?? { match: () => null };
    this.#window = win;
    this.#clamp = clamp;
    this.#surface = surface;
    this.#viewport = viewport;
    this.#ime = ime;
    this.#send = send;
    this.#hooks = hooks;

    surface.addEventListener('pointerdown', (event) => this.#pointer(event));
    surface.addEventListener('pointermove', (event) => this.#pointer(event));
    surface.addEventListener('pointerup', (event) => this.#pointer(event));
    surface.addEventListener('pointercancel', (event) => this.#pointer(event));
    surface.addEventListener('wheel', (event) => this.#onWheel(event), { passive: false });
    surface.addEventListener('contextmenu', (event) => event.preventDefault());
    // The back and forward buttons would otherwise navigate this page.
    surface.addEventListener('mouseup', (event) => event.button > 2 && event.preventDefault());
    win.addEventListener('keydown', (event) => this.#onKey(event, true));
    win.addEventListener('keyup', (event) => this.#onKey(event, false));
    win.addEventListener('paste', (event) => this.#onPaste(event));
    win.addEventListener('blur', () => this.releaseAll());
    win.document.addEventListener('visibilitychange', () => win.document.hidden && this.releaseAll());
    ime.value = SENTINEL;
    ime.addEventListener('input', (event) => !event.isComposing && this.#readIme());
    ime.addEventListener('compositionend', () => this.#readIme());
  }

  setEnabled(enabled) {
    if (!enabled && this.enabled) this.releaseAll();
    this.enabled = enabled;
  }

  /** Lets go of everything on the host, e.g. when this page loses the focus. */
  releaseAll() {
    this.#window.clearTimeout(this.#gesture?.timer);
    this.#gesture = null;
    this.#touches.clear();
    if (!this.enabled) return;
    if (this.#held.size || this.#sticky.size || this.#buttons) this.#send(['release']);
    this.#held.clear();
    this.#remapped.clear();
    this.#swallowed.clear();
    this.#buttons = 0;
    if (this.#sticky.size) {
      this.#sticky.clear();
      this.#hooks.onSticky(this.#sticky);
    }
  }

  // ------------------------------------------------------------- keys

  /** A key from the toolbar: pressed and released, with any latched modifiers. */
  press(code) {
    if (!this.enabled) return;
    this.#send(['key', code, true]);
    this.#send(['key', code, false]);
    this.#releaseSticky();
  }

  /** Latches a modifier for the next key, or lets go of it. Two taps without a key in between press it alone. */
  toggleModifier(code) {
    if (!this.enabled) return;
    const down = !this.#sticky.has(code);
    if (down) this.#sticky.add(code);
    else this.#sticky.delete(code);
    this.#send(['key', code, down]);
    this.#hooks.onSticky(this.#sticky);
  }

  showKeyboard() {
    this.#ime.value = SENTINEL;
    this.#ime.focus({ preventScroll: true });
    this.#ime.setSelectionRange(SENTINEL.length, SENTINEL.length);
  }

  #releaseSticky() {
    if (!this.#sticky.size) return;
    for (const code of this.#sticky) this.#send(['key', code, false]);
    this.#sticky.clear();
    this.#hooks.onSticky(this.#sticky);
  }

  #onKey(event, down) {
    if (!this.enabled || !(this.#hooks.active?.() ?? true)) return;
    if (event.target !== this.#ime && event.target.closest?.('input, textarea, select, #toolbar, #clipboard, #keymap')) return;
    // Characters being composed or typed on a soft keyboard arrive as text instead.
    if (!event.code || event.isComposing || event.key === 'Process' || event.keyCode === 229) return;
    if (this.#mapped(event, down)) return;
    if (down && event.code === 'KeyV' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.repeat) {
      // Let the browser produce a paste event first, so that the host gets this device's clipboard before Ctrl+V.
      this.#window.clearTimeout(this.#pasteTimer);
      this.#pasteTimer = this.#window.setTimeout(() => this.#keyDown('KeyV'), 150);
      return;
    }
    event.preventDefault();
    if (down) this.#keyDown(event.code);
    else {
      if (event.code === 'KeyV' && this.#pasteTimer) this.#flushPaste();
      if (!this.#held.delete(event.code)) return;
      this.#send(['key', event.code, false]);
    }
  }

  /** Applies this device's key assignments; true if the key was dealt with. */
  #mapped(event, down) {
    if (!down) {
      if (this.#swallowed.delete(event.code)) {
        event.preventDefault();
        return true;
      }
      const code = this.#remapped.get(event.code);
      if (!code) return false;
      event.preventDefault();
      this.#remapped.delete(event.code);
      if (this.#held.delete(code)) this.#send(['key', code, false]);
      return true;
    }
    const held = this.#remapped.get(event.code);
    if (held) { // a repeat
      event.preventDefault();
      this.#keyDown(held);
      return true;
    }
    const rule = this.#keymap.match(event);
    if (!rule) return false;
    event.preventDefault();
    const remap = !['ctrl', 'alt', 'shift', 'meta'].some((flag) => rule.from[flag] || rule.to[flag]);
    if (remap) {
      this.#remapped.set(event.code, rule.to.code);
      this.#keyDown(rule.to.code);
    } else {
      this.#swallowed.add(event.code);
      this.#shortcut(rule.to);
    }
    return true;
  }

  /** Taps a key combination on the host, whatever modifiers are held here. */
  #shortcut(to) {
    const extra = [];
    const missing = [];
    for (const [flag, codes] of Object.entries(SIDES)) {
      const held = codes.filter((code) => this.#held.has(code) || this.#sticky.has(code));
      if (to[flag] && !held.length) missing.push(codes[0]);
      if (!to[flag]) extra.push(...held);
    }
    // Before letting go of Alt or Win: alone, their release would open the menu bar or Start.
    if (extra.length) this.#send(['mask']);
    for (const code of extra) {
      this.#held.delete(code);
      this.#sticky.delete(code);
      this.#send(['key', code, false]);
    }
    for (const code of missing) this.#send(['key', code, true]);
    this.#send(['key', to.code, true]);
    this.#send(['key', to.code, false]);
    if (missing.length) {
      if (missing.some((code) => code.startsWith('Alt') || code.startsWith('Meta'))) this.#send(['mask']);
      for (const code of missing.reverse()) this.#send(['key', code, false]);
    }
    this.#releaseSticky();
  }

  #keyDown(code) {
    this.#pasteTimer = 0;
    this.#held.add(code);
    this.#send(['key', code, true]); // repeats too: Windows repeats by repeated presses
    if (!MODIFIERS.has(code)) this.#releaseSticky();
  }

  #flushPaste() {
    this.#window.clearTimeout(this.#pasteTimer);
    this.#keyDown('KeyV');
  }

  #onPaste(event) {
    if (!this.#pasteTimer) return;
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain');
    if (text) this.#hooks.onPaste(text);
    this.#flushPaste();
  }

  #readIme() {
    if (!this.enabled) return;
    const value = this.#ime.value;
    if (value.length < SENTINEL.length && SENTINEL.startsWith(value)) {
      for (let i = value.length; i < SENTINEL.length; i++) this.press('Backspace');
    } else {
      const text = value.startsWith(SENTINEL) ? value.slice(SENTINEL.length) : value.trimStart();
      if (text) this.#typeText(text);
    }
    this.#ime.value = SENTINEL;
    this.#ime.setSelectionRange(SENTINEL.length, SENTINEL.length);
  }

  #typeText(text) {
    // With a latched modifier, a letter is meant as a shortcut such as Ctrl+C, which needs the key itself.
    if (this.#sticky.size && /^[a-z0-9]$/i.test(text)) return this.press(/\d/.test(text) ? `Digit${text}` : `Key${text.toUpperCase()}`);
    this.#send(['text', text]);
    this.#releaseSticky();
  }

  // ------------------------------------------------------------- mouse and touch

  #pointer(event) {
    if (!this.enabled) return;
    event.preventDefault();
    if (event.pointerType === 'touch') return this.#touch(event);
    this.#hooks.onPointerKind(true);
    if (event.type === 'pointerdown') this.#surface.setPointerCapture?.(event.pointerId);
    this.#queueMove(event.clientX, event.clientY);
    if (event.buttons !== this.#buttons || event.type !== 'pointermove') {
      this.#flushMove();
      this.#setButtons(event.type === 'pointercancel' ? 0 : event.buttons);
    }
  }

  #setButtons(buttons) {
    for (const [bit, button] of BUTTON_BITS) {
      if ((buttons & bit) !== (this.#buttons & bit)) this.#send(['button', button, (buttons & bit) !== 0]);
    }
    this.#buttons = buttons;
  }

  #queueMove(x, y) {
    const { width, height } = this.#viewport;
    if (!width) return;
    const point = this.#viewport.toContent(x, y, this.#clamp);
    this.#pendingMove = this.#clamp ? [Math.min(1, point.x / width), Math.min(1, point.y / height)] : [point.x / width, point.y / height];
    // At most one move per frame; buttons flush it at once.
    this.#moveFrame ||= this.#window.requestAnimationFrame(() => this.#flushMove());
  }

  #flushMove() {
    this.#window.cancelAnimationFrame(this.#moveFrame);
    this.#moveFrame = 0;
    if (!this.#pendingMove) return;
    this.#send(['move', ...this.#pendingMove]);
    this.#pendingMove = null;
  }

  #onWheel(event) {
    if (!this.enabled) return;
    event.preventDefault();
    // Chromium reports a notch as 100 device pixels, converted to CSS pixels; Windows wants 120.
    const factor = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1.2 * this.#window.devicePixelRatio;
    this.#queueMove(event.clientX, event.clientY);
    this.#flushMove();
    this.#scroll(-event.deltaY * factor, event.deltaX * factor);
  }

  /** Sends whole wheel units and keeps the remainder for later. */
  #scroll(v, h) {
    this.#wheel.v += v;
    this.#wheel.h += h;
    const send = { v: Math.trunc(this.#wheel.v), h: Math.trunc(this.#wheel.h) };
    if (!send.v && !send.h) return;
    this.#wheel.v -= send.v;
    this.#wheel.h -= send.h;
    const limit = (value) => Math.max(-2400, Math.min(2400, value));
    this.#send(['wheel', limit(send.v), limit(send.h)]);
  }

  #touch(event) {
    this.#hooks.onPointerKind(false);
    const point = { x: event.clientX, y: event.clientY };
    if (event.type === 'pointerdown') {
      this.#surface.setPointerCapture?.(event.pointerId);
      this.#touches.set(event.pointerId, point);
      if (this.#touches.size === 1) {
        this.#gesture = { kind: 'pending', start: point, timer: this.#window.setTimeout(() => this.#longPress(), LONG_PRESS_MS) };
      } else if (this.#touches.size === 2) {
        this.#window.clearTimeout(this.#gesture?.timer);
        if (this.#gesture?.kind === 'drag') this.#tapButton(0, false);
        const { middle, distance } = this.#twoFingers();
        this.#gesture = { kind: 'two', start: middle, distance, middle, lastDistance: distance };
      }
      return;
    }
    if (!this.#touches.has(event.pointerId)) return;
    if (event.type === 'pointermove') {
      this.#touches.set(event.pointerId, point);
      this.#touchMove(point);
      return;
    }
    // pointerup or pointercancel
    this.#touches.delete(event.pointerId);
    const gesture = this.#gesture;
    if (gesture?.kind === 'pending' && event.type === 'pointerup') {
      this.#window.clearTimeout(gesture.timer);
      this.#tap(gesture.start);
    } else if (gesture?.kind === 'drag') {
      this.#moveTo(point);
      this.#tapButton(0, false);
    } else this.#window.clearTimeout(gesture?.timer);
    // The remaining finger of a two-finger gesture does nothing until it is lifted.
    if (this.#gesture) this.#gesture.kind = 'done';
    if (this.#touches.size === 0) this.#gesture = null;
  }

  #touchMove(point) {
    const gesture = this.#gesture;
    if (!gesture) return;
    if (gesture.kind === 'pending' && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) > TAP_SLOP) {
      this.#window.clearTimeout(gesture.timer);
      gesture.kind = 'drag';
      this.#moveTo(gesture.start);
      this.#tapButton(0, true);
    }
    if (gesture.kind === 'drag') this.#moveTo(point);
    if (!['two', 'pinch', 'scroll'].includes(gesture.kind) || this.#touches.size !== 2) return;

    const { middle, distance } = this.#twoFingers();
    if (gesture.kind === 'two') {
      if (Math.abs(distance - gesture.distance) > PINCH_SLOP) gesture.kind = 'pinch';
      else if (Math.hypot(middle.x - gesture.start.x, middle.y - gesture.start.y) > SCROLL_SLOP) {
        gesture.kind = 'scroll';
        this.#moveTo(gesture.start); // scroll what is under the fingers
      } else return;
    }
    const dx = middle.x - gesture.middle.x;
    const dy = middle.y - gesture.middle.y;
    if (gesture.kind === 'pinch') this.#viewport.pinch(gesture.middle.x, gesture.middle.y, distance / gesture.lastDistance, dx, dy);
    else {
      // The content follows the fingers. 120 units scroll about three lines.
      const units = 2 / this.#viewport.scale;
      this.#scroll(dy * units, -dx * units);
    }
    gesture.middle = middle;
    gesture.lastDistance = distance;
  }

  #twoFingers() {
    const [a, b] = [...this.#touches.values()];
    return { middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  #longPress() {
    const gesture = this.#gesture;
    if (gesture?.kind !== 'pending') return;
    gesture.kind = 'done';
    this.#window.navigator.vibrate?.(20);
    this.#moveTo(gesture.start);
    this.#tapButton(2, true);
    this.#tapButton(2, false);
  }

  #tap(point) {
    // Fingers never land twice on the same pixel, but a double click needs that.
    const now = performance.now();
    const last = this.#lastTap;
    const again = last && now - last.time < DOUBLE_TAP_MS && Math.hypot(point.x - last.x, point.y - last.y) < DOUBLE_TAP_SLOP;
    if (again) this.#send(['move', ...last.content]);
    else this.#moveTo(point);
    this.#tapButton(0, true);
    this.#tapButton(0, false);
    this.#lastTap = again ? null : { time: now, ...point, content: this.#lastMove };
  }

  #moveTo(point) {
    this.#queueMove(point.x, point.y);
    this.#lastMove = this.#pendingMove;
    this.#flushMove();
  }

  #lastMove = null;

  #tapButton(button, down) {
    const bit = BUTTON_BITS.find(([, b]) => b === button)[0];
    this.#buttons = down ? this.#buttons | bit : this.#buttons & ~bit;
    this.#send(['button', button, down]);
  }
}
