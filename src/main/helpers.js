// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';

/**
 * How to start the native helpers that capture displays and inject input.
 *
 * UAC prompts and the lock screen are on Windows' secure desktop, which only SYSTEM
 * can capture and operate. When the service has started the app for an administrator
 * (--helper-pipe), it starts these helpers as SYSTEM on request; its --run command
 * stands in for the helper itself (see native/service). Everything else, such as
 * capturing single windows, runs with the user's own rights.
 */
export class Helpers {
  #build;
  #pipe;

  /** @param {{ root: string, pipe?: string }} options pipe: the name given by the service */
  constructor({ root, pipe }) {
    this.#build = path.join(root, 'build');
    this.#pipe = pipe || null;
  }

  /** Whether UAC prompts and the lock screen can be shown and operated. */
  get privileged() {
    return this.#pipe !== null;
  }

  /** @returns {[exe: string, args: string[]]} */
  command(name, args = []) {
    const privileged = this.#pipe && (name === 'inputctl' || (name === 'tilecast' && args[0] === '--rect'));
    if (!privileged) return [path.join(this.#build, `${name}.exe`), args];
    return [path.join(this.#build, 'literemote-service.exe'), ['--run', this.#pipe, name, ...args]];
  }
}
