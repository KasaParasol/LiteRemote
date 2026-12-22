// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNonce, proof, verify } from '../src/main/auth.js';
import { ClientRegistry, MAX_CLIENTS } from '../src/main/clients.js';

const about = { name: 'x', control: true };
function temporaryFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  return path.join(directory, 'clients.json');
}

test('a client keeps its key and permission across host restarts', (t) => {
  const file = temporaryFile(t);
  const created = new ClientRegistry(file).add('a', about);
  new ClientRegistry(file).setControl('a', false);
  assert.deepEqual(new ClientRegistry(file).get('a'), { ...created, control: false });
});

test('approving again replaces the key', (t) => {
  const registry = new ClientRegistry(temporaryFile(t));
  const first = registry.add('a', about);
  const second = registry.add('a', about);
  assert.notEqual(first.key, second.key);
  assert.equal(registry.list().length, 1);
});

test('entries without a key (older versions) are not trusted', (t) => {
  const file = temporaryFile(t);
  fs.writeFileSync(file, JSON.stringify([{ id: 'old', name: 'x', serial: 1 }]));
  assert.equal(new ClientRegistry(file).get('old'), undefined);
});

test('a full registry evicts the longest unused idle client', (t) => {
  const registry = new ClientRegistry(temporaryFile(t));
  for (let i = 0; i < MAX_CLIENTS; i++) registry.add(`c${i}`, about).lastSeen = i;
  registry.add('new', about, (id) => id === 'c0');
  assert.ok(registry.get('c0') && registry.get('new'));
  assert.equal(registry.get('c1'), undefined);
  assert.throws(() => registry.add('more', about, () => true), /too-many-clients/);
});

test('only the right key answers a challenge', () => {
  const key = 'ab'.repeat(32);
  const nonce = createNonce();
  assert.ok(verify(key, nonce, proof(key, nonce)));
  assert.ok(!verify(key, createNonce(), proof(key, nonce)));
  assert.ok(!verify('cd'.repeat(32), nonce, proof(key, nonce)));
  for (const bad of [undefined, null, 5, '', 'zz'.repeat(32), proof(key, nonce).slice(2)]) assert.ok(!verify(key, nonce, bad));
});
