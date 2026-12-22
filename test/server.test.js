// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { HttpServer } from '../src/main/server.js';

test('serves only the client files and refuses foreign origins', async (t) => {
  const server = new HttpServer(new URL('../src/client', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''));
  const port = await server.listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${port}`;

  for (const file of ['/', '/client.js', '/tiles.js', '/viewport.js', '/input.js', '/sha256.js', '/keymap.js', '/style.css']) assert.equal((await fetch(base + file)).status, 200);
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

test('https and wss with a certificate', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  execFileSync('pwsh', ['-NoProfile', '-File', new URL('../scripts/generate-cert.ps1', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''), '-OutDir', directory]);
  const tls = { cert: fs.readFileSync(path.join(directory, 'server.crt')), key: fs.readFileSync(path.join(directory, 'server.key')) };
  const server = new HttpServer(new URL('../src/client', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''), { tls });
  const port = await server.listen(0);
  t.after(() => server.close());
  const base = `https://localhost:${port}`;
  const page = await new Promise((resolve, reject) => https.get(`${base}/`, { ca: tls.cert }, resolve).on('error', reject));
  assert.equal(page.statusCode, 200);
  page.resume();
  const own = new WebSocket(`wss://localhost:${port}/ws`, { origin: base, ca: tls.cert });
  await once(own, 'open');
  own.close();
  const plain = new WebSocket(`wss://localhost:${port}/ws`, { origin: `http://localhost:${port}`, ca: tls.cert });
  const [error] = await once(plain, 'error');
  assert.match(error.message, /401/, 'the http origin is another site');
});
