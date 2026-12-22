// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { toCommand } from '../src/main/input.js';

const side = { x: -1080, y: 200, width: 1080, height: 1920 };

test('positions are fractions of the monitor, mapped onto the desktop', () => {
  assert.equal(toCommand(side, ['move', 0, 0]), 'move -1080 200');
  assert.equal(toCommand(side, ['move', 0.5, 0.25]), 'move -540 680');
  assert.equal(toCommand(side, ['move', 1, 1]), 'move -1 2119', 'the far edge stays on the monitor');
});

test('keys become scancodes, with the extended flag where needed', () => {
  assert.equal(toCommand(side, ['key', 'KeyA', true]), 'key 1e 0 1');
  assert.equal(toCommand(side, ['key', 'ArrowLeft', false]), 'key 4b 1 0');
  assert.equal(toCommand(side, ['key', 'MetaLeft', true]), 'key 5b 1 1');
  assert.equal(toCommand(side, ['key', 'IntlYen', true]), 'key 7d 0 1');
});

test('buttons, wheel, text and release', () => {
  assert.equal(toCommand(side, ['button', 2, true]), 'button 2 1');
  assert.equal(toCommand(side, ['wheel', -120, 0]), 'wheel -120 0');
  assert.equal(toCommand(side, ['text', 'あa\n']), `text ${Buffer.from('あa\n').toString('hex')}`);
  assert.equal(toCommand(side, ['release']), 'release');
});

test('anything else from the network is refused', () => {
  for (const bad of [
    null, 'move', [], ['move', 2, 0], ['move', '0', 0], ['move', NaN, 0], ['button', 5, true], ['button', 0, 1],
    ['wheel', 0.5, 0], ['wheel', 99999, 0], ['wheel', 0, 0], ['key', 'constructor', true], ['key', 'toString', true],
    ['key', 'KeyA', 'yes'], ['text', ''], ['text', 'x'.repeat(1001)], ['text', 5], ['exec', 'calc'],
  ]) assert.equal(toCommand(side, bad), null, JSON.stringify(bad));
});
