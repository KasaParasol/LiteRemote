// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { choices, resolve, SEAMLESS } from '../src/main/layout.js';
import { captured, describe, MAX_WINDOWS, parentOf, toDesktop } from '../src/main/seamless.js';
import { parseSnapshot } from '../src/main/windows.js';

const app = (id, pid, x, y, width, height, extra = {}) => ({ id, pid, kind: 'app', owner: null, title: `w${id}`, x, y, width, height, minimized: false, ...extra });
const overlay = (id, pid, x, y, width, height) => ({ ...app(id, pid, x, y, width, height), kind: 'overlay' });

// Front to back, as winwatch reports them.
const WINDOWS = [
  overlay('9', 1, 150, 120, 200, 300),          // a menu of the editor, inside it
  app('5', 1, 600, 100, 400, 300, { owner: '1' }), // the editor's dialog
  app('1', 1, 100, 100, 800, 600),               // the editor
  app('2', 2, 0, 0, 1920, 1040),                 // a browser
  overlay('8', 2, 10, 10, 50, 20),               // the browser's tooltip
];

test('chosen windows come with their dialogs and the menus of their process', () => {
  assert.deepEqual(captured(WINDOWS, new Set(['1'])).map(({ id, parent }) => [id, parent ?? null]), [['9', '1'], ['5', null], ['1', null]]);
  assert.deepEqual(captured(WINDOWS, new Set(['2'])).map(({ id, parent }) => [id, parent ?? null]), [['2', null], ['8', '2']]);
  assert.deepEqual(captured(WINDOWS, new Set()), []);
  assert.deepEqual(captured(WINDOWS, new Set(['9'])), [], 'overlays cannot be chosen by themselves');
});

test('an overlay is drawn in the window of its process it covers most', () => {
  const editor = app('1', 1, 0, 0, 500, 500);
  const other = app('3', 1, 400, 0, 500, 500);
  assert.equal(parentOf(overlay('9', 1, 420, 10, 100, 100), [editor, other]).id, '3');
  assert.equal(parentOf(overlay('9', 1, 2000, 2000, 10, 10), [editor, other]).id, '1', 'outside all of them: the frontmost');
  assert.equal(parentOf(overlay('9', 2, 10, 10, 10, 10), [editor, other]), null, 'only windows of its own process');
});

test('minimized windows stay captured while chosen, without dialogs or menus', () => {
  const windows = [overlay('9', 1, 150, 120, 20, 30), app('1', 1, 100, 100, 800, 600, { minimized: true })];
  assert.deepEqual(captured(windows, new Set(['1'])).map(({ id }) => id), ['1']);
});

test('no more than MAX_WINDOWS are captured, app windows first', () => {
  const many = [];
  for (let i = 0; i < MAX_WINDOWS + 4; i++) many.push(overlay(`${100 + i}`, 1, 0, 0, 10, 10));
  many.push(app('1', 1, 0, 0, 100, 100));
  const list = captured(many, new Set(['1']));
  assert.equal(list.length, MAX_WINDOWS);
  assert.equal(list[0].id, '1');
});

test('positions within a window become positions on the desktop, also outside the window', () => {
  const desktop = { x: -1080, y: 0, width: 3000, height: 1440 };
  const window = { x: 0, y: 100, width: 1000, height: 500 };
  assert.deepEqual(toDesktop(window, desktop, 0, 0), [1080 / 3000, 100 / 1440]);
  assert.deepEqual(toDesktop(window, desktop, 1.5, -0.1), [(1080 + 1500) / 3000, 50 / 1440], 'a menu beyond the right edge');
  assert.deepEqual(toDesktop(window, desktop, 99, 0)?.[0], undefined, 'absurd values are refused');
  assert.deepEqual(toDesktop(window, desktop, 15, 0)[0], 1, 'clamped to the desktop');
  for (const bad of [NaN, '0.5', null, Infinity]) assert.equal(toDesktop(window, desktop, bad, 0), null);
});

test('the client gets every app window and the overlays it sees', () => {
  const list = captured(WINDOWS, new Set(['1']));
  const described = describe(WINDOWS, list, new Set(['1']));
  assert.deepEqual(described.map(({ id, kind, chosen, captured: c, parent, owner }) => [id, kind, chosen, c, parent, owner]), [
    ['9', 'overlay', false, true, '1', null],
    ['5', 'app', false, true, null, '1'],
    ['1', 'app', true, true, null, null],
    ['2', 'app', false, false, null, null],
  ]);
});

test('the seamless mode is the last choice and covers the whole desktop', () => {
  const monitors = [
    { id: 'main', name: 'Main', x: 0, y: 0, width: 2560, height: 1440, primary: true },
    { id: 'side', name: 'Side', x: -1080, y: 200, width: 1080, height: 1920, primary: false },
  ];
  assert.deepEqual(choices(monitors, { seamless: true }).map(({ id }) => id), ['all', 'main', 'side', SEAMLESS]);
  assert.deepEqual(choices(monitors.slice(0, 1), { seamless: true }).map(({ id }) => id), ['main', SEAMLESS]);
  assert.deepEqual(choices(monitors).map(({ id }) => id), ['all', 'main', 'side'], 'not without the window watcher');
  const view = resolve(monitors, SEAMLESS, { seamless: true });
  assert.deepEqual([view.id, view.seamless, view.x, view.y, view.width, view.height, view.parts], [SEAMLESS, true, -1080, 0, 3640, 2120, []]);
  assert.equal(resolve(monitors, SEAMLESS).id, 'main', 'without the window watcher it is an unknown choice');
});

test('winwatch output is checked before use', () => {
  const line = JSON.stringify({
    foreground: '42',
    windows: [
      { id: '42', pid: 7, kind: 'app', owner: '', title: 'メモ帳', x: -5, y: 10, width: 800, height: 600, minimized: false, maximized: true },
      { id: '../x', kind: 'app' },
      { id: '43', kind: 'evil' },
      { id: '44', pid: 'x', kind: 'overlay', owner: '42', x: 1.5, width: -3 },
    ],
  });
  assert.deepEqual(parseSnapshot(line), {
    foreground: '42',
    windows: [
      { id: '42', pid: 7, kind: 'app', owner: null, title: 'メモ帳', x: -5, y: 10, width: 800, height: 600, minimized: false, maximized: true },
      { id: '44', pid: 0, kind: 'overlay', owner: '42', title: '', x: 0, y: 0, width: 0, height: 0, minimized: false, maximized: false },
    ],
  });
  assert.equal(parseSnapshot('{'), null);
  assert.equal(parseSnapshot('{"windows":5}'), null);
});
