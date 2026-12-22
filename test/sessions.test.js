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

function setup(t, { approve = async () => ({ control: true }), openFails = () => false, windowList = null } = {}) {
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
  };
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
  const manager = new SessionManager({
    registry, monitors, input, clipboard, windows,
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
  return { monitors, monitorList, windows, input, injected, clipboard, streams, approvals, registry, manager, connect };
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
