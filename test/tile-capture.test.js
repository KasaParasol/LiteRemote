// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { createParser } from '../src/main/tile-capture.js';

test('messages are reassembled however the pipe splits them', () => {
  const bodies = ['a', '', 'hello', 'x'.repeat(70_000)];
  const stream = Buffer.concat(bodies.flatMap((body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(body.length);
    return [length, Buffer.from(body)];
  }));
  for (const size of [1, 3, 4096, stream.length]) {
    const parse = createParser();
    const received = [];
    for (let i = 0; i < stream.length; i += size) received.push(...parse(stream.subarray(i, i + size)));
    assert.deepEqual(received.map(String), bodies);
  }
});
