// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ClientRegistry } from '../src/main/clients.js';
import { displayMode, isValidScreen, physicalSize } from '../src/main/geometry.js';
import { choices, resolve, SEAMLESS, VIRTUAL } from '../src/main/layout.js';
import { relocation } from '../src/main/seamless.js';
import { DisplayLeases, MissingDisplays, virtualConnector } from '../src/main/virtual-displays.js';

const MAIN = { id: 'main', name: 'Main', x: 0, y: 0, width: 2560, height: 1440, primary: true, virtual: null };
const OWN = { id: 'v', name: 'LiteRemote 03', x: 2560, y: 0, width: 1920, height: 1200, primary: false, virtual: 3 };

test('a screen becomes a display mode within the supported range, and a physical size for the scaling', () => {
  assert.deepEqual(displayMode({ width: 1920, height: 1200 }), { width: 1920, height: 1200, hz: 60 });
  assert.deepEqual(displayMode({ width: 5120, height: 2880 }), { width: 3840, height: 2160, hz: 60 });
  assert.deepEqual(displayMode({ width: 1179, height: 2556 }), { width: 1178, height: 2556, hz: 60 }, 'even sizes');
  // One CSS pixel is 1/96 inch: 1280 CSS pixels are 13.3 inches.
  assert.deepEqual(physicalSize({ cssWidth: 1280, cssHeight: 800 }), { widthMm: 339, heightMm: 212 });
  assert.ok(isValidScreen({ width: 1920, height: 1080, cssWidth: 1920, cssHeight: 1080 }));
  assert.ok(!isValidScreen({ width: 1920, height: 1080 }));
  assert.ok(!isValidScreen({ width: 1e9, height: 1080, cssWidth: 1, cssHeight: 1 }));
});

test('virtual displays are recognized by the name in their EDID', () => {
  assert.equal(virtualConnector('LiteRemote 03'), 3);
  assert.equal(virtualConnector('LiteRemote 15 '), 15);
  assert.equal(virtualConnector('VMon 0000ABCD'), null);
  assert.equal(virtualConnector(undefined), null);
});

test('the virtual display is offered before the seamless mode, and is a view of its own once plugged in', () => {
  assert.deepEqual(choices([MAIN], { seamless: true, virtual: { width: 1920, height: 1200 } }).map(({ id }) => id), ['main', VIRTUAL, SEAMLESS]);
  assert.deepEqual(choices([MAIN], { seamless: true }).map(({ id }) => id), ['main', SEAMLESS]);
  assert.match(choices([MAIN], { virtual: { width: 1, height: 1, available: false } })[1].name, /（要ドライバー）$/, 'offered without the driver too');

  const view = resolve([MAIN], VIRTUAL, { own: OWN });
  assert.deepEqual([view.id, view.x, view.y, view.width, view.height, view.parts.length, view.parts[0].id], [VIRTUAL, 2560, 0, 1920, 1200, 1, 'v']);
  assert.equal(resolve([MAIN], VIRTUAL).id, 'main', 'not plugged in: like an unknown choice');
});

test('with a virtual display, the seamless view covers it and names it as the client\'s screen', () => {
  const view = resolve([MAIN], SEAMLESS, { seamless: true, own: OWN });
  assert.deepEqual([view.x, view.y, view.width, view.height], [0, 0, 4480, 1440]);
  assert.deepEqual(view.display, { x: 2560, y: 0, width: 1920, height: 1200 });
  assert.equal(resolve([MAIN], SEAMLESS, { seamless: true }).display, null);
});

test('a window keeps its place relative to its monitor on the virtual display, as far as it fits', () => {
  const display = { x: 2560, y: 0, width: 1920, height: 1200 };
  const window = (x, y, width, height, extra = {}) => ({ x, y, width, height, minimized: false, maximized: false, ...extra });
  assert.deepEqual(relocation(window(100, 50, 800, 600), [MAIN], display), { x: 2660, y: 50, width: 800, height: 600, maximized: false });
  assert.deepEqual(relocation(window(2000, 1000, 800, 600), [MAIN], display), { x: 3680, y: 600, width: 800, height: 600, maximized: false }, 'pushed inside');
  assert.deepEqual(relocation(window(0, 0, 2560, 1400), [MAIN], display), { x: 2560, y: 0, width: 1920, height: 1200, maximized: false }, 'shrunk to fit');
  assert.deepEqual(relocation(window(0, 0, 2560, 1400, { maximized: true }), [MAIN], display), { ...display, maximized: true });
  assert.equal(relocation(window(2600, 10, 800, 600), [MAIN], display), null, 'already there');
  assert.equal(relocation(window(100, 50, 800, 600, { minimized: true }), [MAIN], display), null);
});

test('a client gets a display identity once, and keeps it when approved again', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'clients.json');
  const registry = new ClientRegistry(file);
  registry.add('a'.repeat(32), { name: 'A', control: true });
  registry.add('b'.repeat(32), { name: 'B', control: true });
  const a = registry.displayIdentity('a'.repeat(32), { widthMm: 300, heightMm: 200 });
  const b = registry.displayIdentity('b'.repeat(32), { widthMm: 100, heightMm: 200 });
  assert.deepEqual([a.connector, b.connector], [0, 1]);
  assert.notEqual(a.serial, b.serial);
  assert.match(a.containerId, /^[0-9a-f-]{36}$/);
  const again = registry.displayIdentity('a'.repeat(32), { widthMm: 999, heightMm: 999 });
  assert.deepEqual([again.serial, again.widthMm], [a.serial, 300], 'the identity never changes');

  const reapproved = new ClientRegistry(file).add('a'.repeat(32), { name: 'A', control: false });
  assert.deepEqual([reapproved.connector, reapproved.serial, reapproved.containerId], [a.connector, a.serial, a.containerId]);
  assert.equal(registry.displayIdentity('c'.repeat(32), { widthMm: 1, heightMm: 1 }), null, 'unknown clients get none');
});

test('without displayctl, virtual displays are unavailable and say why', async () => {
  const leases = new DisplayLeases(new MissingDisplays());
  assert.equal(await leases.probe(), false);
  assert.deepEqual([leases.available, leases.reason], [false, 'displayctl-not-built']);
});

function fakeDriver() {
  const driver = Object.assign(new EventEmitter(), {
    available: true, log: [],
    add: async (identity, mode) => (driver.log.push(['add', identity.connector, mode.width]), { x: 2560, y: 0, width: mode.width, height: mode.height }),
    remove: async (identity) => driver.log.push(['remove', identity.connector]),
    stop: () => driver.log.push(['stop']),
  });
  return driver;
}

test('a display is plugged in once per mode, and unplugged after a delay unless acquired again', async () => {
  const driver = fakeDriver();
  const restored = [];
  const leases = new DisplayLeases(driver, { restore: (lease) => restored.push([...lease.moved.keys()]) });
  const client = { id: 'a', connector: 2, serial: 7 };
  const mode = { width: 1920, height: 1080, hz: 60 };
  const lease = await leases.acquire(client, mode);
  assert.deepEqual(lease.rect, { x: 2560, y: 0, width: 1920, height: 1080 });
  await leases.acquire(client, { ...mode });
  assert.deepEqual(driver.log, [['add', 2, 1920]]);

  lease.moved.set('42', { x: 0, y: 0, width: 10, height: 10, maximized: false });
  leases.release(client, 30);
  await sleep(5);
  await leases.acquire(client, mode); // back in time
  await sleep(40);
  assert.deepEqual(driver.log, [['add', 2, 1920]]);
  assert.equal(leases.get('a'), lease);

  await leases.acquire(client, { ...mode, width: 1280 }); // another mode: unplugged and plugged in anew
  assert.deepEqual(driver.log, [['add', 2, 1920], ['remove', 2], ['add', 2, 1280]]);
  assert.deepEqual(restored, [['42']], 'the windows went back first');

  leases.release(client, 10);
  await sleep(30);
  assert.deepEqual(driver.log.at(-1), ['remove', 2]);
  assert.equal(leases.get('a'), null);
});

test('when displayctl dies, every lease is gone', async () => {
  const driver = fakeDriver();
  const leases = new DisplayLeases(driver);
  let lost = 0;
  leases.on('lost', () => lost++);
  await leases.acquire({ id: 'a', connector: 0, serial: 1 }, { width: 800, height: 600, hz: 60 });
  driver.emit('lost');
  assert.equal(leases.get('a'), null);
  assert.equal(lost, 1);
});
