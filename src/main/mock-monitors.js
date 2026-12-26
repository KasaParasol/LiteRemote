// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { BrowserWindow } from 'electron';
import { EventEmitter } from 'node:events';
import path from 'node:path';

const MONITORS = [
  { id: 'mock-1', name: 'テスト画面 1', x: 0, y: 0, width: 2000, height: 1200, primary: true, virtual: null },
  { id: 'mock-2', name: 'テスト画面 2', x: 2000, y: 0, width: 1200, height: 1600, primary: false, virtual: null },
];

/**
 * Development stand-in for the real displays (--mock-display): every monitor is
 * a hidden window that shows a moving test pattern and plays a tone, and the
 * changed-rectangle method uses tilecast's test picture. The desktop is not involved.
 */
export class MockMonitors extends EventEmitter {
  #page;
  #windows = new Map();
  #virtual = new Map(); // connector -> monitor, see MockVirtualDisplays

  constructor(root) {
    super();
    this.#page = path.join(root, 'src', 'mock', 'index.html');
  }

  list() {
    return [...MONITORS, ...this.#virtual.values()].map((monitor) => ({ ...monitor }));
  }

  /** A virtual display appears to the right of the others, as Windows does it. */
  plug(connector, { width, height }) {
    const x = Math.max(...this.list().filter((monitor) => monitor.virtual !== connector).map((monitor) => monitor.x + monitor.width));
    const monitor = { id: `mock-virtual-${connector}`, name: `LiteRemote ${String(connector).padStart(2, '0')}`, x, y: 0, width, height, primary: false, virtual: connector };
    this.#virtual.set(connector, monitor);
    this.emit('change');
    return { x, y: 0, width, height };
  }

  unplug(connector) {
    const monitor = this.#virtual.get(connector);
    if (!monitor) return;
    this.#virtual.delete(connector);
    this.#windows.get(monitor.id)?.destroy();
    this.#windows.delete(monitor.id);
    this.emit('change');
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

/**
 * Development stand-in for the virtual display driver (--mock-display): its
 * displays are mock monitors. Not `installed` (--mock-no-driver), it answers as
 * displayctl does without the driver.
 */
export class MockVirtualDisplays extends EventEmitter {
  #monitors;
  available;
  reason;

  constructor(monitors, { installed = true } = {}) {
    super();
    this.#monitors = monitors;
    this.available = installed;
    this.reason = installed ? null : 'driver-not-installed';
  }

  async probe() {
    return this.available;
  }

  async add(identity, mode) {
    console.log(`[displays] add ${identity.connector} ${mode.width}x${mode.height}`);
    return this.#monitors.plug(identity.connector, mode);
  }

  async remove(identity) {
    console.log(`[displays] remove ${identity.connector}`);
    this.#monitors.unplug(identity.connector);
  }

  async locate(identity) {
    const monitor = this.#monitors.list().find(({ virtual }) => virtual === identity.connector);
    return monitor ? { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height } : null;
  }

  stop() {}
}
