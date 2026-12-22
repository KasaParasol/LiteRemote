// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { desktopCapturer, screen } from 'electron';
import { EventEmitter } from 'node:events';

/**
 * The host's own displays. Positions and sizes are in physical pixels on the
 * Windows desktop, which is what Desktop Duplication and SendInput work with.
 * Emits 'change' when a display is added, removed or changes its mode.
 *
 * A monitor: { id, name, x, y, width, height, primary }
 */
export class Monitors extends EventEmitter {
  constructor() {
    super();
    let timer;
    const changed = () => {
      // Windows reports a mode change in several steps.
      clearTimeout(timer);
      timer = setTimeout(() => this.emit('change'), 300);
    };
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, changed);
  }

  list() {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((display, index) => {
      const { x, y, width, height } = screen.dipToScreenRect(null, display.bounds);
      return {
        id: String(display.id),
        name: display.label || `ディスプレイ ${index + 1}`,
        x, y, width, height,
        primary: display.id === primary,
      };
    });
  }

  /** The monitor with this id, or the primary one. */
  find(id) {
    const all = this.list();
    return all.find((monitor) => monitor.id === id) ?? all.find(({ primary }) => primary) ?? all[0];
  }

  /** What Chromium captures for video and sound. */
  async source(monitor) {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find(({ display_id }) => display_id === monitor.id);
    if (!source) throw new Error('capture-source-not-found');
    return { video: source, audio: 'loopback' };
  }

  /** Command line that makes tilecast.exe capture the monitor. */
  tileArguments(monitor) {
    return ['--rect', monitor.x, monitor.y, monitor.x + monitor.width, monitor.y + monitor.height].map(String);
  }
}
