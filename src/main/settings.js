// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';

// maxKbps: upper limit; WebRTC lowers the actual rate when the network is slower.
// scale: video is sent at this fraction of the display's resolution.
// sharp, rough: JPEG quality of changed rectangles, at rest and during large changes.
const VIDEO = {
  high: { maxKbps: 40_000, scale: 1, sharp: 95, rough: 75 },
  standard: { maxKbps: 12_000, scale: 1, sharp: 90, rough: 60 },
  low: { maxKbps: 4_000, scale: 0.75, sharp: 80, rough: 45 },
  minimum: { maxKbps: 1_500, scale: 0.5, sharp: 65, rough: 30 },
};
const AUDIO = {
  high: { maxKbps: 192 },
  standard: { maxKbps: 96 },
  low: { maxKbps: 32 },
};
const FPS = { 60: 60, 30: 30, 15: 15 };
const CHOICES = { video: VIDEO, audio: AUDIO, fps: FPS };
const DEFAULTS = { video: 'standard', audio: 'standard', fps: '60' };

/** The stream settings chosen in the host window, shared by all clients. */
export class Settings {
  #file;
  #values = { ...DEFAULTS };

  constructor(file) {
    this.#file = file;
    if (fs.existsSync(file)) this.#merge(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  get values() {
    return { ...this.#values };
  }

  update(changes) {
    this.#merge(changes);
    fs.writeFileSync(this.#file, JSON.stringify(this.#values, null, 2));
  }

  /** The numbers the stream page works with. */
  get limits() {
    return { video: VIDEO[this.#values.video], audio: AUDIO[this.#values.audio], fps: FPS[this.#values.fps] };
  }

  #merge(changes) {
    for (const [key, choices] of Object.entries(CHOICES)) {
      if (Object.hasOwn(choices, changes[key])) this.#values[key] = String(changes[key]);
    }
  }
}
