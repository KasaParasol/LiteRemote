// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';

/** Runs tilecast.exe, which sends the changed rectangles of a display. See native/tilecast. */
export class TileCapture {
  #child;
  #closed = false;

  /**
   * @param {string} exe
   * @param {string[]} args which display to capture
   * @param {{ onMessages(messages: Uint8Array[]): void, onExit(): void }} handlers
   */
  constructor(exe, args, { onMessages, onExit }) {
    const parse = createParser();
    this.#child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.#child.stdin.on('error', () => {}); // reported through 'exit'
    this.#child.stdout.on('data', (chunk) => {
      const messages = parse(chunk);
      if (!this.#closed && messages.length > 0) onMessages(messages);
    });
    this.#child.stderr.on('data', (text) => console.error(`[tilecast] ${String(text).trim()}`));
    const exited = () => {
      if (this.#closed) return;
      this.#closed = true;
      onExit();
    };
    this.#child.on('error', (error) => {
      console.error('[tilecast]', error);
      exited();
    });
    this.#child.on('exit', exited);
  }

  configure({ fps, video }, chroma) {
    this.#write(`set ${fps} ${video.sharp} ${video.rough} ${chroma}`);
  }

  /** Tells the capture that the client has drawn a batch. */
  acknowledge(batch) {
    this.#write(`ack ${batch}`);
  }

  close() {
    this.#closed = true;
    this.#child.stdin.end();
  }

  #write(line) {
    if (!this.#closed) this.#child.stdin.write(`${line}\n`);
  }
}

/** Splits a byte stream into messages that are prefixed with their length (u32, little endian). */
export function createParser() {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
    const messages = [];
    while (rest.length >= 4) {
      const end = 4 + rest.readUInt32LE(0);
      if (rest.length < end) break;
      messages.push(rest.subarray(4, end));
      rest = rest.subarray(end);
    }
    return messages;
  };
}
