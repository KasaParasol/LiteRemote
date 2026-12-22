// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';

const POLL_MS = 500;

/**
 * The host's clipboard, text only. Windows has no change notification that
 * Electron exposes, so it is polled. Emits 'change' (text) when something
 * on the host copies text; text written by a client does not echo back.
 *
 * @param {{ readText(): string, writeText(text: string): void }} system Electron's clipboard
 */
export class ClipboardSync extends EventEmitter {
  #system;
  #last;
  #timer;

  constructor(system) {
    super();
    this.#system = system;
    this.#last = system.readText();
    this.#timer = setInterval(() => {
      const text = this.#system.readText();
      if (text === this.#last) return;
      this.#last = text;
      if (text) this.emit('change', text);
    }, POLL_MS);
  }

  read() {
    return this.#last;
  }

  write(text) {
    this.#last = text;
    this.#system.writeText(text);
  }

  stop() {
    clearInterval(this.#timer);
  }
}
