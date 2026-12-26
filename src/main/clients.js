// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createKey } from './auth.js';

export const MAX_CLIENTS = 16; // LRD_MAX_MONITORS in native/shared/protocol.h

const DISPLAY_FIELDS = ['connector', 'serial', 'containerId', 'widthMm', 'heightMm'];

/**
 * The approved clients: { id, name, key, control, lastSeen }. `key` proves the
 * client's identity (see auth.js); `control` allows keyboard, mouse and clipboard.
 *
 * A client that has had a virtual display also has the identity of that display:
 * { connector, serial, containerId, widthMm, heightMm }. It never changes, which
 * is what makes Windows recognize the same display when the client returns.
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
    const previous = this.#clients.get(id);
    this.#clients.delete(id);
    if (this.#clients.size >= MAX_CLIENTS) {
      const idle = this.list().filter((client) => !isActive(client.id));
      if (idle.length === 0) throw new Error('too-many-clients');
      idle.sort((a, b) => a.lastSeen - b.lastSeen);
      this.#clients.delete(idle[0].id);
    }
    const client = { id, name, key: createKey(), control: Boolean(control), lastSeen: Date.now() };
    // Approved again (its browser lost the key): the same device keeps its display.
    if (previous?.serial) for (const field of DISPLAY_FIELDS) client[field] = previous[field];
    this.#clients.set(id, client);
    this.#save();
    return client;
  }

  /**
   * The client with the identity of its virtual display, given on first use. The
   * physical size comes from the screen it had then (see geometry.js).
   */
  displayIdentity(id, { widthMm, heightMm }) {
    const client = this.#clients.get(id);
    if (!client) return null;
    if (client.serial) return client;
    const others = this.list().filter((other) => other !== client && other.serial);
    const connectors = new Set(others.map((other) => other.connector));
    const serials = new Set(others.map((other) => other.serial));
    let connector = 0;
    while (connectors.has(connector)) connector++;
    let serial;
    do serial = crypto.randomInt(1, 2 ** 32); while (serials.has(serial));
    Object.assign(client, { connector, serial, containerId: crypto.randomUUID(), widthMm, heightMm });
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
