// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Settings } from '../src/main/settings.js';

test('settings persist and ignore unknown values', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vmon-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'settings.json');

  const settings = new Settings(file);
  assert.deepEqual(settings.values, { video: 'standard', audio: 'standard', fps: '60' });
  settings.update({ video: 'low', fps: 30, audio: 'constructor', other: 1 });
  assert.deepEqual(new Settings(file).values, { video: 'low', audio: 'standard', fps: '30' });
  assert.deepEqual(new Settings(file).limits, { video: { maxKbps: 4000, scale: 0.75, sharp: 80, rough: 45 }, audio: { maxKbps: 96 }, fps: 30 });
});
