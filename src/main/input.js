// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

const MAX_TEXT = 1000;
const MAX_WHEEL = 120 * 20;
const RESTART_MS = 2000;

// KeyboardEvent.code -> PC/AT scancode (set 1); 0x100 marks the E0 prefix.
// Scancodes describe key positions, so the host's keyboard layout decides the characters.
const E0 = 0x100;
export const SCANCODES = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08,
  Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b, Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19,
  BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
  Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32,
  Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  NumLock: 0x45, ScrollLock: 0x46, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e, Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51,
  Numpad0: 0x52, NumpadDecimal: 0x53, IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
  F13: 0x64, F14: 0x65, F15: 0x66, F16: 0x67, F17: 0x68, F18: 0x69, F19: 0x6a, F20: 0x6b, F21: 0x6c, F22: 0x6d, F23: 0x6e, F24: 0x76,
  // Japanese keyboards: かな, 変換, 無変換, ろ, ￥ (半角/全角 is Backquote).
  KanaMode: 0x70, IntlRo: 0x73, Convert: 0x79, NonConvert: 0x7b, IntlYen: 0x7d, NumpadComma: 0x7e,
  NumpadEnter: E0 | 0x1c, ControlRight: E0 | 0x1d, NumpadDivide: E0 | 0x35, PrintScreen: E0 | 0x37, AltRight: E0 | 0x38,
  Home: E0 | 0x47, ArrowUp: E0 | 0x48, PageUp: E0 | 0x49, ArrowLeft: E0 | 0x4b, ArrowRight: E0 | 0x4d,
  End: E0 | 0x4f, ArrowDown: E0 | 0x50, PageDown: E0 | 0x51, Insert: E0 | 0x52, Delete: E0 | 0x53,
  MetaLeft: E0 | 0x5b, MetaRight: E0 | 0x5c, ContextMenu: E0 | 0x5d,
  AudioVolumeMute: E0 | 0x20, AudioVolumeDown: E0 | 0x2e, AudioVolumeUp: E0 | 0x30,
  MediaPlayPause: E0 | 0x22, MediaStop: E0 | 0x24, MediaTrackNext: E0 | 0x19, MediaTrackPrevious: E0 | 0x10,
};

const isUnit = (value) => typeof value === 'number' && value >= 0 && value <= 1;
const isWheel = (value) => Number.isInteger(value) && Math.abs(value) <= MAX_WHEEL;

/**
 * Turns a message from the client into a command line for inputctl.exe, or null
 * if it is not valid. Positions arrive as fractions of the picture, so that they
 * do not depend on how the client scales it.
 */
export function toCommand(monitor, message) {
  if (!Array.isArray(message)) return null;
  const [type, a, b] = message;
  switch (type) {
    case 'move': {
      if (!isUnit(a) || !isUnit(b)) return null;
      const x = monitor.x + Math.min(monitor.width - 1, Math.floor(a * monitor.width));
      const y = monitor.y + Math.min(monitor.height - 1, Math.floor(b * monitor.height));
      return `move ${x} ${y}`;
    }
    case 'button':
      return Number.isInteger(a) && a >= 0 && a <= 4 && typeof b === 'boolean' ? `button ${a} ${b ? 1 : 0}` : null;
    case 'wheel':
      return isWheel(a) && isWheel(b) && (a || b) ? `wheel ${a} ${b}` : null;
    case 'key': {
      if (typeof a !== 'string' || !Object.hasOwn(SCANCODES, a) || typeof b !== 'boolean') return null;
      const code = SCANCODES[a];
      return `key ${(code & 0xff).toString(16)} ${code & E0 ? 1 : 0} ${b ? 1 : 0}`;
    }
    case 'text':
      return typeof a === 'string' && a.length > 0 && a.length <= MAX_TEXT ? `text ${Buffer.from(a, 'utf8').toString('hex')}` : null;
    case 'mask':
      return 'mask';
    case 'release':
      return 'release';
    default:
      return null;
  }
}

/**
 * Runs inputctl.exe, started on first use and again if it exits.
 *
 * With watch(), it runs all the time and tells whether Windows shows its secure
 * desktop (a UAC prompt or the lock screen): `secure`, and the 'secure' (boolean)
 * event. Only an inputctl running as SYSTEM can tell (see helpers.js).
 */
export class InputInjector extends EventEmitter {
  #exe;
  #args;
  #child = null;
  #watching = false;
  secure = false;

  constructor(exe, args = []) {
    super();
    this.#exe = exe;
    this.#args = args;
  }

  watch() {
    this.#watching = true;
    this.#start();
  }

  apply(monitor, message) {
    const command = toCommand(monitor, message);
    if (command) this.#write(command);
    return Boolean(command);
  }

  release() {
    if (this.#child) this.#write('release');
  }

  /** Brings a window to the front (seamless mode). In line with the input, so that a click lands on it. */
  activate(windowId) {
    this.#write(`activate ${windowId}`);
  }

  /** Moves and sizes a window's visible frame (seamless mode). */
  place(windowId, x, y, width, height) {
    this.#write(`place ${windowId} ${x} ${y} ${width} ${height}`);
  }

  /** Moves a window to another display (seamless mode), maximized there or not; also a maximized one. */
  relocate(windowId, { x, y, width, height, maximized }) {
    this.#write(`relocate ${windowId} ${x} ${y} ${width} ${height} ${maximized ? 1 : 0}`);
  }

  stop() {
    this.#watching = false;
    this.#child?.stdin.end();
    this.#child = null;
  }

  #start() {
    if (this.#child) return;
    const child = spawn(this.#exe, this.#args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdin.on('error', () => {}); // reported through 'exit'
    child.on('error', (error) => console.error('[inputctl]', error.message));
    child.on('exit', () => {
      if (this.#child !== child) return;
      this.#child = null;
      if (!this.#watching) return;
      this.#setSecure(false); // unknown until it runs again
      setTimeout(() => this.#watching && this.#start(), RESTART_MS);
    });
    readline.createInterface({ input: child.stderr }).on('line', (text) => console.error(`[inputctl] ${text}`));
    readline.createInterface({ input: child.stdout }).on('line', (text) => {
      const [, desktop] = /^desktop (secure|default)$/.exec(text) ?? [];
      if (desktop && this.#watching && this.#child === child) this.#setSecure(desktop === 'secure');
    });
    this.#child = child;
  }

  #setSecure(secure) {
    if (secure === this.secure) return;
    this.secure = secure;
    this.emit('secure', secure);
  }

  #write(line) {
    this.#start();
    this.#child.stdin.write(`${line}\n`);
  }
}

/** Development stand-in (--mock-display): logs what would have been injected. `onPlace` moves mock windows. */
export class LoggedInput {
  #onPlace;

  constructor({ onPlace = () => {} } = {}) {
    this.#onPlace = onPlace;
  }

  apply(monitor, message) {
    const command = toCommand(monitor, message);
    if (command) console.log(`[input] ${command}`);
    return Boolean(command);
  }

  release() {
    console.log('[input] release');
  }

  activate(windowId) {
    console.log(`[input] activate ${windowId}`);
  }

  place(windowId, x, y, width, height) {
    console.log(`[input] place ${windowId} ${x} ${y} ${width} ${height}`);
    this.#onPlace(windowId, { x, y, width, height, maximized: false });
  }

  relocate(windowId, { x, y, width, height, maximized }) {
    console.log(`[input] relocate ${windowId} ${x} ${y} ${width} ${height} ${maximized ? 1 : 0}`);
    this.#onPlace(windowId, { x, y, width, height, maximized });
  }

  stop() {}
}
