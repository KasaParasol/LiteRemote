// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { HttpServer } from '../src/main/server.js';

test('serves only the client files and refuses foreign origins', async (t) => {
  const server = new HttpServer(new URL('../src/client', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''));
  const port = await server.listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${port}`;

  for (const file of ['/', '/client.js', '/tiles.js', '/viewport.js', '/input.js', '/sha256.js', '/style.css']) assert.equal((await fetch(base + file)).status, 200);
  for (const file of ['/package.json', '/..%2f..%2fpackage.json', '/nope']) assert.equal((await fetch(base + file)).status, 404);

  const own = new WebSocket(`ws://localhost:${port}/ws`, { origin: base });
  await once(own, 'open');
  for (const origin of ['http://evil.example', undefined]) {
    const foreign = new WebSocket(`ws://localhost:${port}/ws`, { origin });
    const [error] = await once(foreign, 'error');
    assert.match(error.message, /401/);
  }
});

test('reports a port that is already in use', async (t) => {
  const first = new HttpServer('.');
  const second = new HttpServer('.');
  t.after(() => { first.close(); second.close(); });
  const port = await first.listen(0);
  await assert.rejects(second.listen(port), /EADDRINUSE/);
});
