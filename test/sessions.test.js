// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { proof } from '../src/main/auth.js';
import { ClientRegistry } from '../src/main/clients.js';
import { SessionManager } from '../src/main/sessions.js';

const ID = 'a'.repeat(32);
const MONITORS = [
  { id: 'm1', name: 'Main', x: 0, y: 0, width: 1920, height: 1080, primary: true },
  { id: 'm2', name: 'Side', x: 1920, y: 0, width: 1080, height: 1920, primary: false },
];

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  sent = [];
  send(data) { this.sent.push(JSON.parse(data)); }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
  receive(message) { this.emit('message', JSON.stringify(message)); }
  get nonce() { return this.sent.find(({ type }) => type === 'challenge').nonce; }
  hello(extra = {}, key = null) {
    this.receive({ type: 'hello', clientId: ID, ...(key && { proof: proof(key, this.nonce) }), ...extra });
  }
}

function setup(t, { approve = async () => ({ control: true }), openFails = () => false, windowList = null, virtual = false, unnamed = false, addFails = false, installed = true, secure = null, graceMs = 10_000, reclaimMs = 0 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const monitorList = MONITORS.map((monitor) => ({ ...monitor }));
  const monitors = Object.assign(new EventEmitter(), { list: () => monitorList.map((monitor) => ({ ...monitor })) });
  const injected = [];
  const input = {
    apply: (view, message) => (injected.push([view.id, ...message]), true),
    release: () => injected.push(['release']),
    activate: (id) => injected.push(['activate', id]),
    place: (...place) => injected.push(['place', ...place]),
    relocate: (id, { x, y, width, height, maximized }) => injected.push(['relocate', id, x, y, width, height, maximized]),
  };
  // The virtual display driver: a display appears right of the others, named as native/driver/Edid.h does.
  // `installed: false`: the driver is missing until `displays.install()`.
  const displays = virtual && Object.assign(new EventEmitter(), {
    available: installed, reason: installed ? null : 'driver-not-installed', log: [],
    async probe() {
      displays.log.push(['probe']);
      return displays.available;
    },
    install() {
      Object.assign(displays, { available: true, reason: null });
    },
    async add(identity, { width, height }) {
      displays.log.push(['add', identity.connector, width, height]);
      if (addFails) throw new Error('Windows keeps mirroring the virtual monitor');
      const x = Math.max(...monitorList.map((m) => m.x + m.width));
      // `unnamed`: as if the display's label did not come through; it is then found by its rectangle.
      monitorList.push({ id: `v${identity.connector}`, name: 'LiteRemote 00', x, y: 0, width, height, primary: false, virtual: unnamed ? null : identity.connector, serial: identity.serial });
      setTimeout(() => monitors.emit('change'), 1);
      return { x, y: 0, width, height };
    },
    async remove(identity) {
      displays.log.push(['remove', identity.connector]);
      const index = monitorList.findIndex((m) => m.serial === identity.serial);
      if (index >= 0) monitorList.splice(index, 1);
      monitors.emit('change');
    },
    async locate(identity) {
      const monitor = monitorList.find((m) => m.serial === identity.serial);
      return monitor ? { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height } : null;
    },
    stop() {},
  });
  const windows = windowList && Object.assign(new EventEmitter(), {
    foreground: null, ready: true, watching: 0,
    list: () => windowList.map((window) => ({ ...window })),
    watch() {
      this.watching++;
      return () => this.watching--;
    },
  });
  const clipboard = Object.assign(new EventEmitter(), { text: 'host text', read() { return this.text; }, write(text) { this.text = text; } });
  const streams = [];
  const approvals = [];
  const registry = new ClientRegistry(path.join(directory, 'clients.json'));
  // Whether a UAC prompt or the lock screen is shown; null: cannot be told or captured.
  const secureDesktop = secure === null ? null : Object.assign(new EventEmitter(), {
    secure,
    show(value) {
      this.secure = value;
      this.emit('secure', value);
    },
  });
  const manager = new SessionManager({
    registry, monitors, input, clipboard, windows, displays, secureDesktop, graceMs, reclaimMs,
    approve: (name, info) => (approvals.push(info), approve(name, info)),
    openStream: async (options) => {
      if (openFails()) throw new Error('boom');
      const stream = {
        ...options, open: true, received: [], clipboards: [], windows: [],
        signal: (m) => stream.received.push(m), clipboard: (text) => stream.clipboards.push(text), close: () => (stream.open = false),
        addWindow: (window) => stream.windows.push(['add', window.id]),
        removeWindow: (id) => stream.windows.push(['remove', id]),
        updateWindow: (window) => stream.windows.push(['resize', window.id, window.width, window.height]),
      };
      streams.push(stream);
      return stream;
    },
  });
  const connect = () => {
    const socket = new FakeSocket();
    manager.attach(socket, '::ffff:10.0.0.2');
    return socket;
  };
  return { monitors, monitorList, windows, displays, secureDesktop, input, injected, clipboard, streams, approvals, registry, manager, connect };
}
const types = (socket) => socket.sent.map(({ type, state }) => state ?? type);
const open = (streams) => streams.filter((stream) => stream.open);

test('a new client is approved, gets a key and streams the primary monitor', async (t) => {
  const { streams, registry, connect } = setup(t);
  const socket = connect();
  socket.hello({ audio: true });
  await sleep(10);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].view.id, 'm1');
  assert.equal(streams[0].audio, true);
  assert.equal(streams[0].key, registry.get(ID).key);
  assert.match(registry.get(ID).key, /^[0-9a-f]{64}$/);
  assert.deepEqual(types(socket), ['challenge', 'approval', 'control', 'starting', 'monitors']);
  assert.deepEqual(socket.sent.find(({ type }) => type === 'monitors').monitors.map(({ id }) => id), ['all', 'm1', 'm2']);
});

test('a returning client proves its key and is not asked again', async (t) => {
  const { approvals, registry, connect, streams } = setup(t);
  const first = connect();
  first.hello();
  await sleep(10);
  first.close();
  const second = connect();
  second.hello({}, registry.get(ID).key);
  await sleep(10);
  assert.equal(approvals.length, 1);
  assert.ok(!types(second).includes('approval'));
  assert.equal(open(streams).length, 1);
});

test('an overheard client id without the key needs a new approval', async (t) => {
  const { approvals, registry, connect } = setup(t, { approve: async (_name, { known }) => (known ? null : { control: true }) });
  connect().hello();
  await sleep(10);
  const key = registry.get(ID).key;
  const thief = connect();
  thief.hello({}, 'b'.repeat(64)); // wrong key
  await sleep(10);
  assert.deepEqual(approvals, [{ known: false }, { known: true }]);
  assert.ok(types(thief).includes('rejected'));
  assert.equal(registry.get(ID).key, key, 'a rejected attempt must not change the key');
});

test('choosing another monitor restarts the stream on it', async (t) => {
  const { streams, connect } = setup(t);
  const socket = connect();
  socket.hello();
  await sleep(10);
  socket.hello({ monitor: 'm2' });
  await sleep(10);
  assert.deepEqual(open(streams).map(({ view }) => view.id), ['m2']);
  assert.equal(socket.sent.filter(({ type }) => type === 'monitors').at(-1).current, 'm2');
});

test('all monitors at once, with input across the whole desktop', async (t) => {
  const { streams, injected, connect } = setup(t);
  connect().hello({ monitor: 'all' });
  await sleep(10);
  const [stream] = open(streams);
  assert.deepEqual([stream.view.width, stream.view.height, stream.view.parts.map(({ id, left, top }) => [id, left, top])], [3000, 1920, [['m1', 0, 0], ['m2', 1920, 0]]]);
  stream.onInput(JSON.stringify(['move', 0.9, 0.9]));
  assert.deepEqual(injected, [['all', 'move', 0.9, 0.9]]);
});

test('a monitor that changes its mode is captured again', async (t) => {
  const { monitors, monitorList, streams, connect } = setup(t);
  connect().hello();
  await sleep(10);
  monitorList[0].width = 2560;
  monitors.emit('change');
  await sleep(10);
  assert.equal(streams.length, 2);
  assert.equal(open(streams)[0].view.width, 2560);
});

test('input reaches the injector only while control is allowed', async (t) => {
  const { streams, injected, manager, clipboard, connect } = setup(t);
  connect().hello();
  await sleep(10);
  streams[0].onInput(JSON.stringify(['move', 0.5, 0.5]));
  streams[0].onInput(JSON.stringify(['clipboard', 'from ', true]));
  streams[0].onInput(JSON.stringify(['clipboard', 'client', false]));
  streams[0].onInput('not json');
  assert.deepEqual(injected, [['m1', 'move', 0.5, 0.5]]);
  assert.equal(clipboard.text, 'from client');

  manager.setControl(ID, false);
  streams[0].onInput(JSON.stringify(['button', 0, true]));
  streams[0].onInput(JSON.stringify(['clipboard', 'x', false]));
  assert.deepEqual(injected.at(-1), ['release'], 'revoking control lets go of held keys');
  assert.equal(clipboard.text, 'from client');
});

test('the host clipboard goes only to clients allowed to control', async (t) => {
  const { streams, manager, clipboard, connect } = setup(t);
  connect().hello();
  await sleep(10);
  assert.deepEqual(streams[0].clipboards, ['host text'], 'the current text is sent at the start');
  clipboard.emit('change', 'copied');
  manager.setControl(ID, false);
  clipboard.emit('change', 'secret');
  assert.deepEqual(streams[0].clipboards, ['host text', 'copied']);
});

test('a view-only approval sends no clipboard and injects nothing', async (t) => {
  const { streams, injected, connect } = setup(t, { approve: async () => ({ control: false }) });
  const socket = connect();
  socket.hello();
  await sleep(10);
  streams[0].onInput(JSON.stringify(['key', 'KeyA', true]));
  assert.deepEqual(injected, []);
  assert.deepEqual(streams[0].clipboards, []);
  assert.equal(socket.sent.find(({ type }) => type === 'control').allowed, false);
});

test('closing the connection stops the stream and releases input', async (t) => {
  const { streams, injected, connect } = setup(t);
  const socket = connect();
  socket.hello();
  await sleep(10);
  streams[0].onInput(JSON.stringify(['key', 'ShiftLeft', true]));
  socket.close();
  await sleep(10);
  assert.equal(streams[0].open, false);
  assert.deepEqual(injected.at(-1), ['release']);
});

test('a second tab replaces the first', async (t) => {
  const { streams, registry, connect } = setup(t);
  const first = connect();
  first.hello();
  await sleep(10);
  connect().hello({}, registry.get(ID).key);
  await sleep(10);
  assert.ok(types(first).includes('replaced'));
  assert.equal(first.readyState, 3);
  assert.equal(open(streams).length, 1);
});

test('nothing is created for a rejected or malformed client', async (t) => {
  const { streams, registry, connect } = setup(t, { approve: async () => null });
  const rejected = connect();
  rejected.hello();
  const malformed = [connect(), connect()];
  malformed[0].emit('message', 'not json');
  malformed[1].receive({ type: 'hello', clientId: '../x' });
  await sleep(10);
  assert.ok(types(rejected).includes('rejected'));
  assert.ok(malformed.every(({ readyState }) => readyState === 3));
  assert.deepEqual([streams, registry.list()], [[], []]);
});

test('answers to an outdated offer are ignored', async (t) => {
  const { streams, connect } = setup(t);
  const socket = connect();
  socket.hello();
  await sleep(10);
  streams[0].onSignal({ type: 'offer', sdp: 'x' });
  const { epoch } = socket.sent.at(-1);
  socket.receive({ type: 'answer', epoch: epoch - 1, sdp: 'old' });
  socket.receive({ type: 'answer', epoch, sdp: 'new' });
  assert.deepEqual(streams[0].received.map(({ sdp }) => sdp), ['new']);
});

test('a failure is reported and the next attempt works', async (t) => {
  let fail = true;
  const { streams, connect } = setup(t, { openFails: () => fail });
  const socket = connect();
  socket.hello();
  await sleep(10);
  assert.deepEqual(socket.sent.at(-1), { type: 'error', message: 'boom' });
  fail = false;
  socket.hello({ audio: true });
  await sleep(10);
  assert.equal(open(streams).length, 1);
});

test('forgetting a client disconnects it and revokes the approval', async (t) => {
  const { manager, registry, streams, connect } = setup(t);
  const socket = connect();
  socket.hello();
  await sleep(10);
  await manager.forget(ID);
  assert.equal(registry.get(ID), undefined);
  assert.equal(socket.readyState, 3);
  assert.equal(streams[0].open, false);
  assert.ok(types(socket).includes('forgotten'));
});

// ------------------------------------------------------------ seamless mode

const editor = { id: '11', pid: 1, kind: 'app', owner: null, title: 'Editor', x: 100, y: 100, width: 800, height: 600, minimized: false };
const browser = { id: '22', pid: 2, kind: 'app', owner: null, title: 'Browser', x: 0, y: 0, width: 1920, height: 1040, minimized: false };
const lastWindows = (socket) => socket.sent.filter(({ type }) => type === 'windows').at(-1);

async function seamless(t, options = {}) {
  const windowList = [editor, browser].map((window) => ({ ...window }));
  const context = setup(t, { ...options, windowList });
  const socket = context.connect();
  socket.hello({ monitor: 'windows' });
  await sleep(10);
  return { ...context, windowList, socket, stream: open(context.streams)[0] };
}

test('the seamless mode lists the windows and captures only the chosen ones', async (t) => {
  const { socket, stream, windows } = await seamless(t);
  assert.equal(stream.view.seamless, true);
  assert.equal(windows.watching, 1);
  assert.deepEqual(socket.sent.find(({ type }) => type === 'monitors').monitors.map(({ id }) => id), ['all', 'm1', 'm2', 'windows']);
  assert.deepEqual(lastWindows(socket).windows.map(({ id, captured: c }) => [id, c]), [['11', false], ['22', false]]);
  assert.deepEqual(lastWindows(socket).desktop, { x: 0, y: 0, width: 3000, height: 1920 });

  socket.receive({ type: 'share', id: '11', on: true });
  socket.receive({ type: 'share', id: '../x', on: true });
  socket.receive({ type: 'share', id: '99', on: true }); // no such window
  assert.deepEqual(stream.windows, [['add', '11']]);
  assert.equal(lastWindows(socket).windows[0].captured, true);
  socket.receive({ type: 'share', id: '11', on: false });
  assert.deepEqual(stream.windows, [['add', '11'], ['remove', '11']]);
});

test('new windows open by themselves only when the client asks for it', async (t) => {
  const { socket, stream, windows, windowList } = await seamless(t);
  windowList.unshift({ ...editor, id: '33', title: 'New' });
  windows.emit('change');
  assert.deepEqual(stream.windows, [], 'existing and new windows stay closed by default');
  socket.receive({ type: 'auto', on: true });
  windowList.unshift({ ...editor, id: '44', title: 'Newer' });
  windowList.unshift({ ...editor, id: '55', owner: '22', title: 'A dialog of a window that is not shown' });
  windows.emit('change');
  assert.deepEqual(stream.windows, [['add', '44']]);
});

test('a window that moves is followed; one that is resized is captured at its new size; one that closes is dropped', async (t) => {
  const { socket, stream, windows, windowList } = await seamless(t);
  socket.receive({ type: 'share', id: '11', on: true });
  windowList[0].x = 300;
  windows.emit('change');
  assert.equal(lastWindows(socket).windows[0].x, 300);
  windowList[0].width = 1024;
  windows.emit('change');
  windowList.shift();
  windows.emit('change');
  assert.deepEqual(stream.windows, [['add', '11'], ['resize', '11', 1024, 600], ['remove', '11']]);
});

test('seamless input is placed relative to the window and brings it to the front first', async (t) => {
  const { socket, stream, injected, windows } = await seamless(t);
  socket.receive({ type: 'share', id: '11', on: true });
  windows.foreground = '22';
  stream.onInput(JSON.stringify(['focus', '11']));
  stream.onInput(JSON.stringify(['move', 0.5, 0.5, '11']));
  stream.onInput(JSON.stringify(['move', 0.5, 0.5, '22'])); // not shown: dropped
  stream.onInput(JSON.stringify(['button', 0, true]));
  stream.onInput(JSON.stringify(['place', '11', 10, 20, 640, 480]));
  stream.onInput(JSON.stringify(['place', '11', 10, 20, 0, 480]));
  stream.onInput(JSON.stringify(['focus', '22']));
  assert.deepEqual(injected, [
    ['activate', '11'],
    ['windows', 'move', (100 + 400) / 3000, (100 + 300) / 1920],
    ['windows', 'button', 0, true],
    ['place', '11', 10, 20, 640, 480],
  ]);
  windows.foreground = '11';
  stream.onInput(JSON.stringify(['focus', '11']));
  assert.equal(injected.length, 4, 'a window already in front is left alone');
});

test('a view-only client may choose windows but not bring them to the front', async (t) => {
  const { socket, stream, injected } = await seamless(t, { approve: async () => ({ control: false }) });
  socket.receive({ type: 'share', id: '11', on: true });
  stream.onInput(JSON.stringify(['focus', '11']));
  assert.deepEqual(stream.windows, [['add', '11']]);
  assert.deepEqual(injected, []);
});

test('a lost picture is captured anew, and leaving the mode stops watching', async (t) => {
  const { socket, stream, windows } = await seamless(t);
  socket.receive({ type: 'share', id: '11', on: true });
  socket.receive({ type: 'refresh', id: '11' });
  socket.receive({ type: 'refresh', id: '22' }); // not captured
  assert.deepEqual(stream.windows, [['add', '11'], ['remove', '11'], ['add', '11']]);
  socket.hello({ monitor: 'm1' });
  await sleep(10);
  assert.equal(windows.watching, 0);
  assert.equal(stream.open, false);
});

// ------------------------------------------------------------ virtual displays

const SCREEN = { width: 2560, height: 1600, cssWidth: 1280, cssHeight: 800 };

test('a client may add a virtual display of its screen\'s size, which is unplugged a while after it leaves', async (t) => {
  const { connect, streams, displays, registry } = setup(t, { virtual: true, graceMs: 30 });
  const socket = connect();
  socket.hello({ screen: SCREEN });
  await sleep(10);
  const offered = socket.sent.findLast(({ type }) => type === 'monitors').monitors;
  assert.deepEqual(offered.map(({ id }) => id), ['all', 'm1', 'm2', 'virtual']);
  assert.deepEqual([offered[3].width, offered[3].height], [2560, 1600]);
  assert.deepEqual(displays.log, [], 'nothing is plugged in before it is chosen');

  socket.hello({ screen: SCREEN, monitor: 'virtual' });
  await sleep(20);
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600]]);
  const view = open(streams)[0].view;
  assert.deepEqual([view.id, view.x, view.width, view.height, view.parts[0].id], ['virtual', 3000, 2560, 1600, 'v0']);
  assert.deepEqual([registry.get(ID).widthMm, registry.get(ID).heightMm], [339, 212]);
  const current = socket.sent.findLast(({ type }) => type === 'monitors');
  assert.equal(current.current, 'virtual');
  assert.ok(!current.monitors.some(({ id }) => id === 'v0'), 'its own display is not offered twice');

  socket.close();
  await sleep(10);
  assert.equal(displays.log.length, 1, 'kept for a moment');
  await sleep(40);
  assert.deepEqual(displays.log.at(-1), ['remove', 0]);
});

test('reconnecting in time keeps the virtual display; choosing another monitor unplugs it at once', async (t) => {
  const { connect, streams, displays, registry } = setup(t, { virtual: true, graceMs: 50 });
  const first = connect();
  first.hello({ screen: SCREEN, monitor: 'virtual' });
  await sleep(20);
  first.close();
  await sleep(10);
  const second = connect();
  second.hello({ screen: SCREEN, monitor: 'virtual' }, registry.get(ID).key);
  await sleep(80);
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600]]);
  assert.equal(open(streams)[0].view.id, 'virtual');

  second.hello({ screen: SCREEN, monitor: 'm1' });
  await sleep(20);
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600], ['remove', 0]]);
  assert.equal(open(streams)[0].view.id, 'm1');
});

test('another client sees a virtual display under its owner\'s name', async (t) => {
  const { connect, monitorList, registry, manager } = setup(t, { virtual: true });
  const socket = connect();
  socket.hello({ screen: SCREEN });
  await sleep(10);
  registry.displayIdentity(ID, { widthMm: 1, heightMm: 1 });
  monitorList.push({ id: 'v0', name: 'LiteRemote 00', x: 3000, y: 0, width: 800, height: 600, primary: false, virtual: 0 });
  manager.setControl(ID, true); // anything that makes the list go out again would do
  socket.hello({ screen: SCREEN, monitor: 'm2' });
  await sleep(10);
  const offered = socket.sent.findLast(({ type }) => type === 'monitors').monitors;
  assert.equal(offered.find(({ id }) => id === 'v0').name, '仮想ディスプレイ（Browser (10.0.0.2)）');
});

async function seamlessVirtual(t, options = {}) {
  const windowList = [editor, browser].map((window) => ({ ...window, maximized: window === browser }));
  const context = setup(t, { virtual: true, graceMs: 30, ...options, windowList });
  const socket = context.connect();
  socket.hello({ monitor: 'windows', screen: SCREEN });
  await sleep(20);
  return { ...context, windowList, socket, stream: open(context.streams)[0] };
}

test('in the seamless mode the windows shown are moved onto a virtual display of the client\'s size, and back', async (t) => {
  const { socket, stream, displays, injected, windows, windowList } = await seamlessVirtual(t);
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600]]);
  assert.deepEqual(stream.view.display, { x: 3000, y: 0, width: 2560, height: 1600 });
  assert.deepEqual([lastWindows(socket).desktop, lastWindows(socket).sync], [{ x: 3000, y: 0, width: 2560, height: 1600 }, true]);

  socket.receive({ type: 'share', id: '11', on: true });
  socket.receive({ type: 'share', id: '22', on: true });
  assert.deepEqual(injected.filter(([type]) => type === 'relocate'), [
    ['relocate', '11', 3100, 100, 800, 600, false],   // same place relative to its monitor
    ['relocate', '22', 3000, 0, 2560, 1600, true],    // maximized there
  ]);
  // The host reports the new places; nothing is moved again.
  Object.assign(windowList[0], { x: 3100, y: 100 });
  Object.assign(windowList[1], { x: 3000, y: 0, width: 2560, height: 1560 });
  windows.emit('change');
  assert.equal(injected.filter(([type]) => type === 'relocate').length, 2);

  // No longer shown: back where it was.
  socket.receive({ type: 'share', id: '11', on: false });
  assert.deepEqual(injected.at(-1), ['relocate', '11', 100, 100, 800, 600, false]);

  // Leaving: the rest goes back too, and the display is unplugged.
  socket.close();
  await sleep(50);
  assert.deepEqual(injected.findLast(([type]) => type === 'relocate'), ['relocate', '22', 0, 0, 1920, 1040, true]);
  assert.deepEqual(displays.log.at(-1), ['remove', 0]);
});

test('positions sent by the client in the synchronized seamless mode go to the host as they are', async (t) => {
  const { socket, stream, injected } = await seamlessVirtual(t);
  socket.receive({ type: 'share', id: '11', on: true });
  stream.onInput(JSON.stringify(['place', '11', 3200, 300, 800, 600]));
  assert.deepEqual(injected.at(-1), ['place', '11', 3200, 300, 800, 600]);
});

test('a view-only client gets no virtual display in the seamless mode, until it may control', async (t) => {
  const { socket, displays, injected, manager } = await seamlessVirtual(t, { approve: async () => ({ control: false }) });
  socket.receive({ type: 'share', id: '11', on: true });
  assert.deepEqual(displays.log, []);
  assert.equal(lastWindows(socket).sync, false);
  assert.ok(!injected.some(([type]) => type === 'relocate'));
  manager.setControl(ID, true);
  await sleep(20);
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600]]);
  assert.equal(lastWindows(socket).sync, true);
});

test('without a valid screen size or without the driver, there is no virtual display to choose', async (t) => {
  const { connect, displays } = setup(t, { virtual: true });
  const socket = connect();
  socket.hello({ monitor: 'virtual' });
  await sleep(10);
  assert.deepEqual(displays.log, []);
  assert.ok(!socket.sent.findLast(({ type }) => type === 'monitors').monitors.some(({ id }) => id === 'virtual'));
  const plain = setup(t).connect();
  plain.hello({ screen: SCREEN, monitor: 'virtual' });
  await sleep(10);
  assert.deepEqual(plain.sent.findLast(({ type }) => type === 'monitors').current, 'm1');
});

test('a virtual display not recognized by its name is found by where the driver says it is, also after it moved', async (t) => {
  const { connect, streams, monitorList, monitors } = setup(t, { virtual: true, unnamed: true });
  const socket = connect();
  socket.hello({ screen: SCREEN, monitor: 'virtual' });
  await sleep(20);
  assert.deepEqual([open(streams)[0].view.id, open(streams)[0].view.x], ['virtual', 3000]);
  // The user puts it left of the others.
  Object.assign(monitorList.find(({ id }) => id === 'v0'), { x: -2560 });
  monitors.emit('change');
  await sleep(20);
  assert.deepEqual([open(streams)[0].view.id, open(streams)[0].view.x], ['virtual', -2560]);
  assert.equal(streams.length, 2, 'captured anew at its new place');
});

test('after reconnecting in time, the windows stay on the virtual display while the client asks for them again', async (t) => {
  const { socket, injected, connect, registry, streams, displays, windows, windowList } = await seamlessVirtual(t, { graceMs: 200, reclaimMs: 60 });
  socket.receive({ type: 'share', id: '11', on: true });
  windowList[0].x = 3100; // where it was moved
  windows.emit('change');
  socket.close();
  await sleep(20);
  const again = connect();
  again.hello({ monitor: 'windows', screen: SCREEN }, registry.get(ID).key);
  await sleep(20);
  assert.equal(open(streams).length, 1);
  assert.ok(!injected.some(([type, id, x]) => type === 'relocate' && id === '11' && x === 100), 'not moved back at once');
  again.receive({ type: 'share', id: '11', on: true }); // the client's window is still open
  await sleep(80);
  assert.ok(!injected.some(([type, id, x]) => type === 'relocate' && id === '11' && x === 100), 'claimed again in time');
  assert.deepEqual(displays.log, [['add', 0, 2560, 1600]]);
});

test('a window the client does not ask for again goes back once the time is up', async (t) => {
  const { socket, injected, connect, registry, windows, windowList } = await seamlessVirtual(t, { graceMs: 200, reclaimMs: 60 });
  socket.receive({ type: 'share', id: '11', on: true });
  windowList[0].x = 3100; // where it was moved
  windows.emit('change');
  socket.close();
  await sleep(20);
  connect().hello({ monitor: 'windows', screen: SCREEN }, registry.get(ID).key);
  await sleep(150);
  assert.deepEqual(injected.findLast(([type]) => type === 'relocate'), ['relocate', '11', 100, 100, 800, 600, false]);
});

test('if the virtual display fails, the seamless mode goes on without keeping places in step', async (t) => {
  const { socket, stream, injected } = await seamlessVirtual(t, { addFails: true });
  assert.ok(stream, 'the stream started anyway');
  assert.equal(lastWindows(socket).sync, false);
  socket.receive({ type: 'share', id: '11', on: true });
  assert.ok(!injected.some(([type]) => type === 'relocate'));
  assert.ok(!socket.sent.some(({ type }) => type === 'error'));
});

test('without the driver the virtual display is offered all the same, and choosing it tells why it cannot be had', async (t) => {
  const { connect, streams, displays } = setup(t, { virtual: true, installed: false });
  const socket = connect();
  socket.hello({ screen: SCREEN });
  await sleep(10);
  const offered = socket.sent.findLast(({ type }) => type === 'monitors').monitors.find(({ id }) => id === 'virtual');
  assert.equal(offered.name, 'この端末用の仮想ディスプレイを追加（要ドライバー）');

  socket.hello({ screen: SCREEN, monitor: 'virtual' });
  await sleep(20);
  assert.deepEqual(socket.sent.findLast(({ type }) => type === 'notice'), { type: 'notice', reason: 'driver-not-installed', feature: 'virtual' });
  assert.ok(!socket.sent.some(({ type }) => type === 'error'), 'the connection goes on');
  assert.equal(open(streams)[0].view.id, 'm1', 'with the primary monitor');
  assert.deepEqual(displays.log, [['probe']], 'the driver was asked again');

  // Installed meanwhile: choosing it again works, without restarting the host.
  displays.install();
  socket.hello({ screen: SCREEN, monitor: 'virtual', audio: true });
  await sleep(20);
  assert.equal(open(streams)[0].view.id, 'virtual');
  assert.equal(socket.sent.findLast(({ type }) => type === 'monitors').monitors.find(({ id }) => id === 'virtual').name, 'この端末用の仮想ディスプレイを追加');
});

test('without the driver the seamless mode tells why places are not kept in step, and goes on', async (t) => {
  const { socket, stream } = await seamlessVirtual(t, { installed: false });
  assert.ok(stream);
  assert.deepEqual(socket.sent.findLast(({ type }) => type === 'notice'), { type: 'notice', reason: 'driver-not-installed', feature: 'seamless' });
  assert.equal(lastWindows(socket).sync, false);
});

test('a view-only client is not told about the driver in the seamless mode: it would not get a virtual display anyway', async (t) => {
  const { socket } = await seamlessVirtual(t, { installed: false, approve: async () => ({ control: false }) });
  assert.ok(!socket.sent.some(({ type }) => type === 'notice'));
});

test('video becomes rectangles without sound while the secure desktop is shown', async (t) => {
  const { streams, secureDesktop, connect } = setup(t, { secure: false });
  connect().hello({ method: 'video', audio: true });
  await sleep(10);
  const current = () => open(streams).map(({ method, audio }) => [method, audio]);
  assert.deepEqual(current(), [['video', true]]);
  secureDesktop.show(true);
  await sleep(10);
  assert.deepEqual(current(), [['tiles', false]]);
  secureDesktop.show(false);
  await sleep(10);
  assert.deepEqual(current(), [['video', true]]);
  assert.equal(streams.length, 3);
});

test('rectangles go on while the secure desktop is shown, and can be operated', async (t) => {
  const { streams, secureDesktop, injected, connect } = setup(t, { secure: false });
  connect().hello({ method: 'tiles', audio: true });
  await sleep(10);
  secureDesktop.show(true);
  streams[0].onInput(JSON.stringify(['button', 0, true]));
  secureDesktop.show(false);
  await sleep(10);
  assert.equal(streams.length, 1);
  assert.ok(streams[0].open);
  assert.deepEqual(injected, [['m1', 'button', 0, true]]);
});

test('connecting while the secure desktop is shown gets the sound once it is gone', async (t) => {
  const { streams, secureDesktop, connect } = setup(t, { secure: true });
  connect().hello({ method: 'tiles', audio: true });
  await sleep(10);
  assert.equal(streams[0].audio, false);
  secureDesktop.show(false);
  await sleep(10);
  assert.deepEqual(open(streams).map(({ method, audio }) => [method, audio]), [['tiles', true]]);
});

test('the seamless mode does not operate the secure desktop, which it does not show', async (t) => {
  const { streams, secureDesktop, injected, connect } = setup(t, { secure: false, windowList: [] });
  connect().hello({ monitor: 'windows', method: 'video' });
  await sleep(10);
  streams[0].onInput(JSON.stringify(['key', 'Enter', true]));
  secureDesktop.show(true);
  streams[0].onInput(JSON.stringify(['key', 'KeyA', true]));
  assert.deepEqual(injected.map((entry) => entry.at(-2) ?? entry[0]), ['Enter', 'release']);
  secureDesktop.show(false);
  streams[0].onInput(JSON.stringify(['key', 'KeyB', true]));
  assert.equal(injected.at(-1).at(-2), 'KeyB');
  assert.equal(streams.length, 1);
});
