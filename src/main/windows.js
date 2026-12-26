// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

const ID = /^\d{1,20}$/;
const RESTART_DELAY_MS = 2000;

/**
 * The host's top-level windows, for the seamless mode (see seamless.js), as
 * native/winwatch reports them. winwatch runs only while someone watches.
 * Emits 'change' whenever the list or the foreground window changes.
 */
export class Windows extends EventEmitter {
  #exe;
  #child = null;
  #users = 0;
  #list = [];
  foreground = null;
  ready = false; // winwatch has reported since it started

  constructor(exe) {
    super();
    this.#exe = exe;
  }

  list() {
    return this.#list;
  }

  /** Starts watching; returns a function that stops it again. */
  watch() {
    if (this.#users++ === 0) this.#start();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      if (--this.#users === 0) this.#stop();
    };
  }

  /** What Chromium captures for the video method. */
  async source(window) {
    return { video: { id: `window:${window.id}:0`, name: window.title || 'window' } };
  }

  tileArguments(window) {
    return ['--window', window.id];
  }

  #start() {
    const child = spawn(this.#exe, ['--exclude-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.#child = child;
    child.stdin.on('error', () => {});
    child.on('error', (error) => console.error('[winwatch]', error.message));
    child.on('exit', () => {
      if (this.#child !== child) return;
      this.#child = null;
      // Crashed while still needed: look again after a moment.
      setTimeout(() => this.#users > 0 && !this.#child && this.#start(), RESTART_DELAY_MS);
    });
    readline.createInterface({ input: child.stderr }).on('line', (text) => console.error(`[winwatch] ${text}`));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.#child !== child) return;
      const parsed = parseSnapshot(line);
      if (!parsed) return;
      this.#list = parsed.windows;
      this.foreground = parsed.foreground;
      this.ready = true;
      this.emit('change');
    });
  }

  #stop() {
    const child = this.#child;
    this.#child = null;
    child?.stdin.end();
    this.#list = [];
    this.foreground = null;
    this.ready = false;
  }
}

/** One line of winwatch output, checked, or null. */
export function parseSnapshot(line) {
  let data;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  if (!Array.isArray(data?.windows)) return null;
  const integer = (value) => (Number.isInteger(value) ? value : 0);
  const windows = data.windows
    .filter((w) => ID.test(w?.id) && ['app', 'overlay'].includes(w.kind))
    .map((w) => ({
      id: w.id,
      pid: integer(w.pid),
      kind: w.kind,
      owner: ID.test(w.owner) ? w.owner : null,
      title: String(w.title ?? ''),
      x: integer(w.x),
      y: integer(w.y),
      width: Math.max(0, integer(w.width)),
      height: Math.max(0, integer(w.height)),
      minimized: w.minimized === true,
      maximized: w.maximized === true,
    }));
  return { foreground: ID.test(data.foreground) ? data.foreground : null, windows };
}

const MOCK_WINDOWS = [
  { id: '1001', pid: 1, kind: 'app', owner: null, title: 'テスト ウィンドウ 1', x: 120, y: 80, width: 900, height: 640, minimized: false, maximized: false },
  { id: '1002', pid: 2, kind: 'app', owner: null, title: 'テスト ウィンドウ 2', x: 700, y: 360, width: 640, height: 480, minimized: false, maximized: false },
];
const MOCK_POPUP = { id: '1003', pid: 3, kind: 'app', owner: null, title: '時々出るウィンドウ', x: 1300, y: 200, width: 400, height: 420, minimized: false, maximized: false };

/**
 * Development stand-in (--mock-display): two fixed windows and one that comes and
 * goes every 20 seconds. Their pictures are tilecast's test picture and the mock
 * monitors' test page.
 */
export class MockWindows extends EventEmitter {
  #monitors;
  #timer = null;
  #users = 0;
  #popup = false;
  #frames = new Map(); // id -> where place/relocate put it
  foreground = MOCK_WINDOWS[0].id;
  ready = true;

  constructor(monitors) {
    super();
    this.#monitors = monitors;
  }

  list() {
    return [...MOCK_WINDOWS, ...(this.#popup ? [MOCK_POPUP] : [])].map((window) => ({ ...window, ...this.#frames.get(window.id) }));
  }

  /** What inputctl's place and relocate do to a real window. */
  place(id, { x, y, width, height, maximized }) {
    if (!this.list().some((window) => window.id === id)) return;
    this.#frames.set(id, { x, y, width, height, maximized: Boolean(maximized) });
    setTimeout(() => this.emit('change'), 50); // winwatch reports a moment later
  }

  watch() {
    if (this.#users++ === 0) {
      this.#timer = setInterval(() => {
        this.#popup = !this.#popup;
        this.emit('change');
      }, 20_000);
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      if (--this.#users === 0) clearInterval(this.#timer);
    };
  }

  async source(window) {
    const { video } = await this.#monitors.source({ id: `window-${window.id}`, width: window.width, height: window.height });
    return { video };
  }

  tileArguments(window) {
    return ['--test', `${Math.max(300, window.width)}x${Math.max(400, window.height)}`];
  }
}
