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

function setup(t, { approve = async () => ({ control: true }), openFails = () => false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const monitorList = MONITORS.map((monitor) => ({ ...monitor }));
  const monitors = Object.assign(new EventEmitter(), { list: () => monitorList.map((monitor) => ({ ...monitor })) });
  const injected = [];
  const input = {
    apply: (view, message) => (injected.push([view.id, ...message]), true),
    release: () => injected.push(['release']),
  };
  const clipboard = Object.assign(new EventEmitter(), { text: 'host text', read() { return this.text; }, write(text) { this.text = text; } });
  const streams = [];
  const approvals = [];
  const registry = new ClientRegistry(path.join(directory, 'clients.json'));
  const manager = new SessionManager({
    registry, monitors, input, clipboard,
    approve: (name, info) => (approvals.push(info), approve(name, info)),
    openStream: async (options) => {
      if (openFails()) throw new Error('boom');
      const stream = { ...options, open: true, received: [], clipboards: [], signal: (m) => stream.received.push(m), clipboard: (text) => stream.clipboards.push(text), close: () => (stream.open = false) };
      streams.push(stream);
      return stream;
    },
  });
  const connect = () => {
    const socket = new FakeSocket();
    manager.attach(socket, '::ffff:10.0.0.2');
    return socket;
  };
  return { monitors, monitorList, input, injected, clipboard, streams, approvals, registry, manager, connect };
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
