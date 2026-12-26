// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/keymap.js': ['keymap.js', 'text/javascript; charset=utf-8'],
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
  '/screen.js': ['screen.js', 'text/javascript; charset=utf-8'],
  '/seamless.js': ['seamless.js', 'text/javascript; charset=utf-8'],
  '/window.html': ['window.html', 'text/html; charset=utf-8'],
  '/window.js': ['window.js', 'text/javascript; charset=utf-8'],
  '/tiles.js': ['tiles.js', 'text/javascript; charset=utf-8'],
  '/viewport.js': ['viewport.js', 'text/javascript; charset=utf-8'],
  '/input.js': ['input.js', 'text/javascript; charset=utf-8'],
  '/sha256.js': ['sha256.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const PING_INTERVAL_MS = 5000;

/**
 * Serves the client page and the signaling WebSocket. Emits 'connection' (socket).
 * With `tls` ({ cert, key } in PEM) everything goes over https and wss.
 */
export class HttpServer extends EventEmitter {
  #server;
  #sockets;
  #heartbeat;

  constructor(root, { tls } = {}) {
    super();
    this.protocol = tls ? 'https' : 'http';
    const handler = async (request, response) => {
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
    };
    this.#server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
    this.#sockets = new WebSocketServer({
      server: this.#server,
      path: '/ws',
      maxPayload: 256 * 1024,
      // Only the page served from here may connect, not other sites open in the browser.
      verifyClient: ({ origin, req }) => origin === `${this.protocol}://${req.headers.host}`,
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
