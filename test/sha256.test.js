// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { proof } from '../src/main/auth.js';
import { hmacSha256, sha256 } from '../src/client/sha256.js';

test('the page computes the same hashes as the host', () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 1000]) {
    const data = crypto.randomBytes(length);
    assert.equal(Buffer.from(sha256(data)).toString('hex'), crypto.createHash('sha256').update(data).digest('hex'), `length ${length}`);
  }
  const key = crypto.randomBytes(32).toString('hex');
  assert.equal(hmacSha256(key, 'nonce-ü'), proof(key, 'nonce-ü'));
});
