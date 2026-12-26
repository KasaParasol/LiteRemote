// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { sameMode } from './geometry.js';

const START_TIMEOUT_MS = 5000;

/** The connector in the name native/driver/Edid.h gives a virtual display ("LiteRemote 03"), or null. */
export function virtualConnector(label) {
  const match = /^LiteRemote (\d{2})$/.exec(String(label ?? '').trim());
  return match ? Number(match[1]) : null;
}

/**
 * Drives displayctl.exe, which owns the handle of the virtual display driver
 * (native/driver, from VirtualMonitor). If this process dies, the helper's stdin
 * closes, it exits, and the driver unplugs every display it added.
 * Emits 'lost' when the helper exits unexpectedly (all its displays are gone then).
 *
 * A client's display is identified by { connector, serial, containerId, widthMm, heightMm }
 * (see clients.js), which stay the same so that Windows remembers its place and scaling.
 */
export class DriverDisplays extends EventEmitter {
  #exe;
  #child = null;
  #starting = null;
  #pending = new Map();
  #nextId = 1;
  available = false; // the driver is installed and answered
  reason = null;     // why not, e.g. 'driver-not-installed' or 'no-interactive-session'

  constructor(exe) {
    super();
    this.#exe = exe;
  }

  /** Starts displayctl, also again after a failure; resolves to whether the driver can be used. */
  async probe() {
    try {
      await this.start();
      this.reason = null;
      return true;
    } catch (error) {
      if (error.message !== this.reason) console.warn(`virtual displays are unavailable: ${error.message}`);
      this.reason = error.message;
      return false;
    }
  }

  start() {
    this.#starting ??= this.#spawn().then(
      () => (this.available = true),
      (error) => {
        this.#starting = null;
        throw error;
      },
    );
    return this.#starting;
  }

  #spawn() {
    return new Promise((resolve, reject) => {
      const child = spawn(this.#exe, [], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('displayctl did not start'));
      }, START_TIMEOUT_MS);
      let ready = false;

      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stdin.on('error', () => {}); // reported through 'exit'
      child.on('exit', () => {
        clearTimeout(timer);
        reject(new Error('displayctl exited'));
        if (this.#child !== child) return;
        this.#child = null;
        this.#starting = null;
        for (const { reject: fail } of this.#pending.values()) fail(new Error('displayctl exited'));
        this.#pending.clear();
        this.emit('lost');
      });
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        if (!ready) {
          clearTimeout(timer);
          if (line !== 'ready') return reject(new Error(line.replace(/^error /, '')));
          ready = true;
          this.#child = child;
          return resolve();
        }
        const [, id, status, rest] = /^(\d+) (ok|error) ?(.*)$/.exec(line) ?? [];
        const request = this.#pending.get(Number(id));
        if (!request) return;
        this.#pending.delete(Number(id));
        if (status === 'ok') request.resolve(rest);
        else request.reject(new Error(rest));
      });
    });
  }

  async #command(text) {
    await this.start();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdin.write(`${id} ${text}\n`);
    });
  }

  /** Plugs the client's display in; resolves to its rectangle on the desktop once Windows shows a desktop on it. */
  async add(identity, { width, height, hz }) {
    const { connector, serial, containerId, widthMm, heightMm } = identity;
    return parseRect(await this.#command(`add ${connector} ${serial} {${containerId}} ${widthMm} ${heightMm} ${width} ${height} ${hz}`));
  }

  /** Where the client's display is now (the user may have rearranged the displays), or null. */
  async locate(identity) {
    if (!this.#child) return null;
    return parseRect(await this.#command(`locate ${identity.serial}`).catch(() => ''));
  }

  async remove(identity) {
    if (this.#child) await this.#command(`remove ${identity.serial}`);
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    child?.stdin.end();
  }
}

/** Stands in for DriverDisplays when displayctl.exe has not been built: never available, and says why. */
export class MissingDisplays extends EventEmitter {
  available = false;
  reason = 'displayctl-not-built';

  async probe() {
    return false;
  }

  async add() {
    throw new Error(this.reason);
  }

  async remove() {}

  stop() {}
}

/** "<device> <x> <y> <width> <height>" from displayctl, or null. */
function parseRect(reply) {
  const [, x, y, width, height] = String(reply).split(' ').map(Number);
  return [x, y, width, height].every(Number.isInteger) && width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Which client has a virtual display, of which mode. A session acquires its
 * client's display when it needs one and releases it when not, after a delay
 * when the client merely disconnected: a reload or a short network drop must not
 * make windows jump around.
 *
 * A lease: { id, connector, serial, mode, rect, moved }, where `moved` remembers where the
 * windows that the seamless mode put onto the display were before (window id ->
 * { x, y, width, height, maximized }). `restore(lease)` is called before a display
 * goes away, to put them back.
 */
export class DisplayLeases extends EventEmitter {
  #driver;
  #restore;
  #leases = new Map(); // client id -> lease
  #timers = new Map(); // client id -> pending release

  constructor(driver, { restore = () => {} } = {}) {
    super();
    this.#driver = driver;
    this.#restore = restore;
    driver.on('lost', () => {
      // The displays are gone already; Windows has moved their windows elsewhere.
      for (const timer of this.#timers.values()) clearTimeout(timer);
      this.#timers.clear();
      this.#leases.clear();
      this.emit('lost');
    });
  }

  get available() {
    return this.#driver.available;
  }

  /** Why the displays cannot be used, if they cannot. */
  get reason() {
    return this.#driver.available ? null : this.#driver.reason ?? 'driver-not-installed';
  }

  /** Asks the driver again, e.g. when someone wants a display; it may have been installed meanwhile. */
  async probe() {
    return this.#driver.available || Boolean(await this.#driver.probe?.());
  }

  /** The client's display, once it is plugged in. */
  get(id) {
    const lease = this.#leases.get(id);
    return lease?.rect ? lease : null;
  }

  /** Plugs in the client's display in this mode, unless it is there already. Resolves to the lease. */
  async acquire(client, mode) {
    clearTimeout(this.#timers.get(client.id));
    this.#timers.delete(client.id);
    let lease = this.#leases.get(client.id);
    if (lease?.rect && sameMode(lease.mode, mode)) return lease;
    if (lease) await this.#remove(lease, client);

    lease = { id: client.id, connector: client.connector, serial: client.serial, mode, rect: null, moved: new Map() };
    this.#leases.set(client.id, lease);
    try {
      lease.rect = await this.#driver.add(client, mode);
      if (!lease.rect) throw new Error('virtual-display-not-found');
    } catch (error) {
      if (this.#leases.get(client.id) === lease) this.#leases.delete(client.id);
      await this.#driver.remove(client).catch(() => {});
      throw error;
    }
    if (this.#leases.get(client.id) !== lease) throw new Error('virtual-display-lost');
    this.emit('change');
    return lease;
  }

  /** Asks where the displays are now, after the displays have changed. */
  async refresh() {
    await Promise.all([...this.#leases.values()].map(async (lease) => {
      if (!lease.rect || !this.#driver.locate) return;
      const rect = await this.#driver.locate(lease).catch(() => null);
      if (rect && this.#leases.get(lease.id) === lease) lease.rect = rect;
    }));
  }

  /** Unplugs the client's display, now or after `delayMs` unless it is acquired again meanwhile. */
  release(client, delayMs = 0) {
    const lease = this.#leases.get(client.id);
    if (!lease || this.#timers.has(client.id)) return Promise.resolve();
    if (delayMs > 0) {
      this.#timers.set(client.id, setTimeout(() => {
        this.#timers.delete(client.id);
        if (this.#leases.get(client.id) === lease) this.#remove(lease, client).catch((error) => console.error('[displays]', error.message));
      }, delayMs));
      return Promise.resolve();
    }
    return this.#remove(lease, client);
  }

  async #remove(lease, client) {
    this.#leases.delete(lease.id);
    if (lease.rect) {
      try {
        this.#restore(lease);
      } catch (error) {
        console.error('[displays]', error.message);
      }
    }
    await this.#driver.remove(client);
    this.emit('change');
  }

  /** Unplugs every display at once, e.g. when quitting. */
  stop() {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const lease of this.#leases.values()) if (lease.rect) this.#restore(lease);
    this.#leases.clear();
    this.#driver.stop();
  }
}
