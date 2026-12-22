// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ClipboardSync } from '../src/main/clipboard.js';

// Electron answers with promises in the main process; plain values must work as well.
for (const kind of ['promises', 'plain values']) {
  test(`copies on the host are announced; text from clients is not echoed (${kind})`, async (t) => {
    const wrap = (value) => (kind === 'promises' ? Promise.resolve(value) : value);
    const system = { text: 'start', readText() { return wrap(this.text); }, writeText(text) { this.text = text; return wrap(undefined); } };
    const sync = new ClipboardSync(system);
    t.after(() => sync.stop());
    const seen = [];
    sync.on('change', (text) => seen.push(text));
    await sleep(50);
    assert.equal(sync.read(), 'start');
    system.text = 'copied on the host';
    await sleep(400);
    await sync.write('from a client');
    await sleep(400);
    assert.deepEqual(seen, ['copied on the host']);
    assert.equal(system.text, 'from a client');
    assert.equal(sync.read(), 'from a client');
    assert.equal(typeof sync.read(), 'string');
  });
}

test('a clipboard that cannot be read changes nothing', async (t) => {
  const system = { readText: () => Promise.reject(new Error('busy')), writeText() {} };
  const sync = new ClipboardSync(system);
  t.after(() => sync.stop());
  const seen = [];
  sync.on('change', (text) => seen.push(text));
  await sleep(400);
  assert.deepEqual(seen, []);
  assert.equal(sync.read(), '');
});
