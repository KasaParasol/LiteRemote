// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ClipboardSync } from '../src/main/clipboard.js';

test('copies on the host are announced; text from clients is not echoed', async (t) => {
  const system = { text: 'start', readText() { return this.text; }, writeText(text) { this.text = text; } };
  const sync = new ClipboardSync(system);
  t.after(() => sync.stop());
  const seen = [];
  sync.on('change', (text) => seen.push(text));
  system.text = 'copied on the host';
  await sleep(700);
  sync.write('from a client');
  await sleep(700);
  assert.deepEqual(seen, ['copied on the host']);
  assert.equal(system.text, 'from a client');
  assert.equal(sync.read(), 'from a client');
});
