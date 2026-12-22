// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Signaling runs over plain HTTP, so the client id can be overheard. Approval is
// therefore tied to a key as well, which the host hands over once, through the
// encrypted WebRTC connection. Afterwards the client proves that it knows the key
// by answering a random challenge: HMAC-SHA256(key, nonce).

import crypto from 'node:crypto';

export const createKey = () => crypto.randomBytes(32).toString('hex');
export const createNonce = () => crypto.randomBytes(16).toString('hex');

export function proof(key, nonce) {
  return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(nonce, 'utf8').digest('hex');
}

export function verify(key, nonce, answer) {
  if (typeof key !== 'string' || typeof answer !== 'string' || !/^[0-9a-f]{64}$/.test(answer)) return false;
  return crypto.timingSafeEqual(Buffer.from(proof(key, nonce), 'hex'), Buffer.from(answer, 'hex'));
}
