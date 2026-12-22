// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import { createKey } from './auth.js';

export const MAX_CLIENTS = 16;

/**
 * The approved clients: { id, name, key, control, lastSeen }. `key` proves the
 * client's identity (see auth.js); `control` allows keyboard, mouse and clipboard.
 */
export class ClientRegistry {
  #file;
  #clients;

  constructor(file) {
    this.#file = file;
    this.#clients = new Map();
    if (fs.existsSync(file)) {
      for (const client of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        if (typeof client.key === 'string') this.#clients.set(client.id, client);
      }
    }
  }

  get(id) {
    return this.#clients.get(id);
  }

  list() {
    return [...this.#clients.values()];
  }

  /**
   * Registers an approved client with a new key; an existing entry for the id is
   * replaced. `isActive(id)` protects connected clients from eviction.
   */
  add(id, { name, control }, isActive = () => false) {
    this.#clients.delete(id);
    if (this.#clients.size >= MAX_CLIENTS) {
      const idle = this.list().filter((client) => !isActive(client.id));
      if (idle.length === 0) throw new Error('too-many-clients');
      idle.sort((a, b) => a.lastSeen - b.lastSeen);
      this.#clients.delete(idle[0].id);
    }
    const client = { id, name, key: createKey(), control: Boolean(control), lastSeen: Date.now() };
    this.#clients.set(id, client);
    this.#save();
    return client;
  }

  setControl(id, control) {
    const client = this.#clients.get(id);
    if (!client) return;
    client.control = Boolean(control);
    this.#save();
  }

  touch(id) {
    this.#clients.get(id).lastSeen = Date.now();
    this.#save();
  }

  remove(id) {
    if (this.#clients.delete(id)) this.#save();
  }

  #save() {
    const temporary = `${this.#file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.list(), null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.#file);
  }
}
