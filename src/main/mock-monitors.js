// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { BrowserWindow } from 'electron';
import { EventEmitter } from 'node:events';
import path from 'node:path';

const MONITORS = [
  { id: 'mock-1', name: 'テスト画面 1', x: 0, y: 0, width: 2000, height: 1200, primary: true },
  { id: 'mock-2', name: 'テスト画面 2', x: 2000, y: 0, width: 1200, height: 1600, primary: false },
];

/**
 * Development stand-in for the real displays (--mock-display): every monitor is
 * a hidden window that shows a moving test pattern and plays a tone, and the
 * changed-rectangle method uses tilecast's test picture. The desktop is not involved.
 */
export class MockMonitors extends EventEmitter {
  #page;
  #windows = new Map();

  constructor(root) {
    super();
    this.#page = path.join(root, 'src', 'mock', 'index.html');
  }

  list() {
    return MONITORS.map((monitor) => ({ ...monitor }));
  }

  find(id) {
    return this.list().find((monitor) => monitor.id === id) ?? this.list()[0];
  }

  async source(monitor) {
    let window = this.#windows.get(monitor.id);
    if (!window || window.isDestroyed()) {
      window = new BrowserWindow({
        show: false,
        frame: false,
        enableLargerThanScreen: true,
        webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
      });
      window.setContentSize(monitor.width, monitor.height);
      this.#windows.set(monitor.id, window);
      await window.loadFile(this.#page);
    }
    const frame = window.webContents.mainFrame;
    return { video: frame, audio: frame };
  }

  tileArguments(monitor) {
    return ['--test', `${monitor.width}x${monitor.height}`];
  }
}
