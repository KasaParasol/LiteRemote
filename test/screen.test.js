// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { screenSize } from '../src/client/screen.js';

const size = (width, height, type, orientation) => {
  const { cssWidth, cssHeight } = screenSize({
    screen: { width, height, orientation: type && { type } },
    orientation,
    // A window of the other shape than the screen must not matter.
    matchMedia: () => ({ matches: width < height }),
  });
  return [cssWidth, cssHeight];
};

test('a screen keeps its shape', () => {
  assert.deepEqual(size(1366, 768, 'landscape-primary'), [1366, 768]);
  assert.deepEqual(size(1080, 1920, 'portrait-primary'), [1080, 1920]);
  assert.deepEqual(size(1366, 768), [1366, 768]);
  assert.deepEqual(size(1080, 1920), [1080, 1920]);
});

test('an iPhone held sideways, which reports the portrait size', () => {
  assert.deepEqual(size(390, 844, 'landscape-secondary', -90), [844, 390]);
  assert.deepEqual(size(390, 844, undefined, 90), [844, 390]); // before iOS 16.4
  assert.deepEqual(size(390, 844, 'portrait-primary', 0), [390, 844]);
  assert.deepEqual(size(390, 844, undefined, 0), [390, 844]);
});
