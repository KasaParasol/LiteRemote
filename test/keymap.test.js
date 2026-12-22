// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

// Just enough of a browser for keymap.js and input.js.
const listeners = {};
const storage = new Map();
globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) };
globalThis.addEventListener = (type, listener) => (listeners[type] ??= []).push(listener);
globalThis.document = { addEventListener() {}, body: { classList: { contains: () => true } } };
globalThis.window = globalThis; // the controller listens to a window, this one by default

const { Keymap, PRESETS, describe, isRemap } = await import('../src/client/keymap.js');
const { InputController } = await import('../src/client/input.js');
const { toCommand } = await import('../src/main/input.js');

const combo = (code, ...m) => ({ code, ctrl: m.includes('ctrl'), alt: m.includes('alt'), shift: m.includes('shift'), meta: m.includes('meta') });

function controller(rules) {
  for (const type of Object.keys(listeners)) delete listeners[type];
  storage.set('keymap', JSON.stringify(rules));
  const sent = [];
  const element = { addEventListener() {} };
  const input = new InputController({ keymap: new Keymap(), surface: element, viewport: {}, ime: element, send: (m) => sent.push(m), onSticky() {} });
  input.setEnabled(true);
  const held = new Set();
  const key = (code, down) => {
    if (down) held.add(code); else held.delete(code);
    const has = (...codes) => codes.some((c) => held.has(c));
    const event = {
      code, target: {}, repeat: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
      ctrlKey: has('ControlLeft', 'ControlRight'), altKey: has('AltLeft', 'AltRight'),
      shiftKey: has('ShiftLeft', 'ShiftRight'), metaKey: has('MetaLeft', 'MetaRight'),
    };
    for (const listener of listeners[down ? 'keydown' : 'keyup']) listener(event);
    return event;
  };
  return { sent, key };
}

beforeEach(() => storage.clear());

test('rules are saved per device and replaced per key press', () => {
  const keymap = new Keymap();
  keymap.add({ from: combo('KeyW', 'ctrl', 'alt'), to: combo('KeyW', 'ctrl') });
  keymap.add({ from: combo('KeyW', 'ctrl', 'alt'), to: combo('F4', 'alt') });
  assert.equal(new Keymap().rules.length, 1);
  assert.equal(describe(new Keymap().rules[0].to), 'Alt+F4');
  keymap.remove(0);
  assert.deepEqual(new Keymap().rules, []);
});

test('broken or unknown saved rules are dropped', () => {
  storage.set('keymap', '{');
  assert.deepEqual(new Keymap().rules, []);
  storage.set('keymap', JSON.stringify([{ from: combo('Nope'), to: combo('KeyA') }, null]));
  assert.deepEqual(new Keymap().rules, []);
});

test('every preset uses keys the host knows', () => {
  for (const [, from, to] of PRESETS) {
    assert.ok(toCommand({ x: 0, y: 0, width: 1, height: 1 }, ['key', from.code, true]), from.code);
    assert.ok(toCommand({ x: 0, y: 0, width: 1, height: 1 }, ['key', to.code, true]), to.code);
  }
  assert.equal(toCommand({}, ['mask']), 'mask');
});

test('a shortcut taps its combination on the host and hides the held modifiers', () => {
  const { sent, key } = controller([{ from: combo('KeyW', 'ctrl', 'alt'), to: combo('KeyW', 'ctrl') }]);
  key('ControlLeft', true);
  key('AltLeft', true);
  sent.length = 0;
  assert.ok(key('KeyW', true).defaultPrevented);
  assert.deepEqual(sent, [['mask'], ['key', 'AltLeft', false], ['key', 'KeyW', true], ['key', 'KeyW', false]]);
  sent.length = 0;
  key('KeyW', false);
  key('AltLeft', false);
  key('ControlLeft', false);
  assert.deepEqual(sent, [['key', 'ControlLeft', false]], 'Alt was already let go of');
});

test('a shortcut adds the modifiers that are not held', () => {
  const { sent, key } = controller([{ from: combo('Backquote', 'ctrl', 'alt'), to: combo('Tab', 'alt') }]);
  key('ControlLeft', true);
  key('AltRight', true);
  sent.length = 0;
  key('Backquote', true);
  assert.deepEqual(sent, [['mask'], ['key', 'ControlLeft', false], ['key', 'Tab', true], ['key', 'Tab', false]]);

  const other = controller([{ from: combo('Home', 'ctrl', 'alt'), to: combo('Escape', 'ctrl', 'shift') }]);
  other.key('ControlLeft', true);
  other.key('AltLeft', true);
  other.sent.length = 0;
  other.key('Home', true);
  assert.deepEqual(other.sent, [
    ['mask'], ['key', 'AltLeft', false], ['key', 'ShiftLeft', true],
    ['key', 'Escape', true], ['key', 'Escape', false], ['key', 'ShiftLeft', false],
  ]);
});

test('a replaced key is held as the other key, also with modifiers', () => {
  const rule = { from: combo('CapsLock'), to: combo('MetaLeft') };
  assert.ok(isRemap(rule));
  const { sent, key } = controller([rule]);
  key('CapsLock', true);
  key('KeyE', true);
  key('KeyE', false);
  key('CapsLock', false);
  assert.deepEqual(sent, [['key', 'MetaLeft', true], ['key', 'KeyE', true], ['key', 'KeyE', false], ['key', 'MetaLeft', false]]);
  sent.length = 0;
  key('ShiftLeft', true);
  key('CapsLock', true);
  key('CapsLock', false);
  assert.deepEqual(sent, [['key', 'ShiftLeft', true], ['key', 'MetaLeft', true], ['key', 'MetaLeft', false]]);
});

test('keys without a rule pass through unchanged', () => {
  const { sent, key } = controller([{ from: combo('KeyW', 'ctrl', 'alt'), to: combo('KeyW', 'ctrl') }]);
  key('ControlLeft', true);
  key('KeyW', true);
  key('KeyW', false);
  key('ControlLeft', false);
  assert.deepEqual(sent, [['key', 'ControlLeft', true], ['key', 'KeyW', true], ['key', 'KeyW', false], ['key', 'ControlLeft', false]]);
});
