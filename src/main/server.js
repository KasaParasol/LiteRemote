// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
  '/tiles.js': ['tiles.js', 'text/javascript; charset=utf-8'],
  '/viewport.js': ['viewport.js', 'text/javascript; charset=utf-8'],
  '/input.js': ['input.js', 'text/javascript; charset=utf-8'],
  '/sha256.js': ['sha256.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const PING_INTERVAL_MS = 5000;

/** Serves the client page and the signaling WebSocket. Emits 'connection' (socket). */
export class HttpServer extends EventEmitter {
  #server;
  #sockets;
  #heartbeat;

  constructor(root) {
    super();
    this.#server = http.createServer(async (request, response) => {
      const file = FILES[new URL(request.url, 'http://host').pathname];
      if (!file || !['GET', 'HEAD'].includes(request.method)) return response.writeHead(404).end();
      try {
        const body = await fs.readFile(path.join(root, file[0]));
        response.writeHead(200, {
          'Content-Type': file[1],
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        response.end(body);
      } catch {
        response.writeHead(500).end();
      }
    });
    this.#sockets = new WebSocketServer({
      server: this.#server,
      path: '/ws',
      maxPayload: 256 * 1024,
      // Only the page served from here may connect, not other sites open in the browser.
      verifyClient: ({ origin, req }) => origin === `http://${req.headers.host}`,
    });
    this.#sockets.on('error', () => {}); // surfaced by listen()
    this.#sockets.on('connection', (socket) => {
      socket.alive = true;
      socket.on('pong', () => (socket.alive = true));
      socket.on('error', () => socket.terminate());
      this.emit('connection', socket);
    });
    // A phone that sleeps or leaves the Wi-Fi never closes its socket.
    this.#heartbeat = setInterval(() => {
      for (const socket of this.#sockets.clients) {
        if (!socket.alive) socket.terminate();
        else {
          socket.alive = false;
          socket.ping();
        }
      }
    }, PING_INTERVAL_MS);
  }

  listen(port, host) {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen({ port, host }, () => resolve(this.#server.address().port));
    });
  }

  close() {
    clearInterval(this.#heartbeat);
    for (const socket of this.#sockets.clients) socket.terminate();
    this.#server.close();
  }
}
