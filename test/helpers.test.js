// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { Helpers } from '../src/main/helpers.js';

const exe = (name) => path.join('app', 'build', `${name}.exe`);
const RECT = ['--rect', '0', '0', '1920', '1080'];

test('without the service, helpers run directly', () => {
  const helpers = new Helpers({ root: 'app' });
  assert.equal(helpers.privileged, false);
  assert.deepEqual(helpers.command('inputctl'), [exe('inputctl'), []]);
  assert.deepEqual(helpers.command('tilecast', RECT), [exe('tilecast'), RECT]);
});

test('the service starts what has to reach the secure desktop, and nothing else', () => {
  const helpers = new Helpers({ root: 'app', pipe: 'P' });
  assert.equal(helpers.privileged, true);
  assert.deepEqual(helpers.command('inputctl'), [exe('literemote-service'), ['--run', 'P', 'inputctl']]);
  assert.deepEqual(helpers.command('tilecast', RECT), [exe('literemote-service'), ['--run', 'P', 'tilecast', ...RECT]]);
  assert.deepEqual(helpers.command('tilecast', ['--window', '1']), [exe('tilecast'), ['--window', '1']]);
});
