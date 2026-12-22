// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { toCommand } from '../src/main/input.js';
import { choices, resolve, sameView } from '../src/main/layout.js';

// A portrait monitor left of the primary one, lower down: the desktop has negative coordinates and a gap.
const MONITORS = [
  { id: 'main', name: 'Main', x: 0, y: 0, width: 2560, height: 1440, primary: true },
  { id: 'side', name: 'Side', x: -1080, y: 200, width: 1080, height: 1920, primary: false },
];

test('all monitors form one picture placed as on the desktop', () => {
  const view = resolve(MONITORS, 'all');
  assert.deepEqual({ ...view, parts: view.parts.map(({ id, left, top }) => ({ id, left, top })) }, {
    id: 'all', name: 'すべてのディスプレイ', x: -1080, y: 0, width: 3640, height: 2120,
    parts: [{ id: 'side', left: 0, top: 200 }, { id: 'main', left: 1080, top: 0 }],
  });
  // Input positions are fractions of the whole picture.
  assert.equal(toCommand(view, ['move', 0, 200 / 2120]), 'move -1080 200');
  assert.equal(toCommand(view, ['move', 1080 / 3640, 0]), 'move 0 0');
});

test('one monitor, or the primary one for anything unknown', () => {
  assert.deepEqual(resolve(MONITORS, 'side').parts.map(({ id, left, top }) => [id, left, top]), [['side', 0, 0]]);
  assert.equal(resolve(MONITORS, 'gone').id, 'main');
  assert.equal(resolve(MONITORS, null).id, 'main');
  assert.equal(resolve(MONITORS.slice(0, 1), 'all').id, 'main', '"all" of one monitor is that monitor');
  assert.equal(resolve([], 'all'), null);
});

test('"all" is offered only with more than one monitor', () => {
  assert.deepEqual(choices(MONITORS).map(({ id, width, height }) => [id, width, height]), [['all', 3640, 2120], ['main', 2560, 1440], ['side', 1080, 1920]]);
  assert.deepEqual(choices(MONITORS.slice(0, 1)).map(({ id }) => id), ['main']);
});

test('a changed arrangement is a different view', () => {
  const moved = MONITORS.map((m) => (m.id === 'side' ? { ...m, y: 0 } : m));
  assert.ok(sameView(resolve(MONITORS, 'all'), resolve([...MONITORS], 'all')));
  assert.ok(!sameView(resolve(MONITORS, 'all'), resolve(moved, 'all')));
  assert.ok(sameView(resolve(MONITORS, 'main'), resolve(moved, 'main')), 'moving another monitor does not matter');
});
