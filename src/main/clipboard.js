// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';

const POLL_MS = 250;

/**
 * The host's clipboard, text only. Windows has no change notification that
 * Electron exposes, so it is polled. Emits 'change' (text) when something
 * on the host copies text; text written by a client does not echo back.
 *
 * @param {{ readText(): string | Promise<string>, writeText(text: string): void | Promise<void> }} system
 *   Electron's clipboard, which answers with promises in the main process since Electron 45
 */
export class ClipboardSync extends EventEmitter {
  #system;
  #last = '';
  #timer;
  #polling = false;
  #writes = 0; // a write in progress makes the clipboard's own answer unreliable

  constructor(system) {
    super();
    this.#system = system;
    this.#read().then((text) => {
      if (text !== null && !this.#writes) this.#last = text;
      this.#timer = setInterval(() => this.#poll(), POLL_MS);
    });
  }

  /** The newest text known; always a string. */
  read() {
    return this.#last;
  }

  async write(text) {
    this.#last = text;
    this.#writes++;
    try {
      await this.#system.writeText(text);
    } catch (error) {
      console.error('[clipboard]', error.message);
    } finally {
      this.#writes--;
    }
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  async #poll() {
    if (this.#polling || this.#writes) return;
    this.#polling = true;
    try {
      const text = await this.#read();
      if (text === null || this.#writes || text === this.#last) return;
      this.#last = text;
      if (text) this.emit('change', text);
    } finally {
      this.#polling = false;
    }
  }

  /** Text on the clipboard, or null if it could not be read (e.g. another program holds it open). */
  async #read() {
    try {
      const text = await this.#system.readText();
      return typeof text === 'string' ? text : null;
    } catch {
      return null;
    }
  }
}
