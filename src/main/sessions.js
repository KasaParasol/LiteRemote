// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import { createNonce, verify } from './auth.js';
import { choices, resolve, sameView } from './layout.js';
import { captured, describe, resized, toDesktop } from './seamless.js';

const CLIENT_ID = /^[0-9a-f]{32}$/;
const MAX_PENDING_APPROVALS = 3; // the LAN must not be able to flood the host with dialogs
const MAX_CLIPBOARD = 1_000_000;
const WINDOW_ID = /^\d{1,20}$/;
const MAX_COORDINATE = 32767;

/**
 * One session per client id: the WebSocket, the chosen view (one monitor, all, or
 * single windows in the seamless mode; see layout.js and seamless.js) and the stream.
 *
 * Every message that needs a (re)start just updates `wanted`; a per-session loop
 * then brings the actual state in line. Switching monitors, reconnecting and
 * toggling audio are therefore all the same operation.
 *
 * Collaborators are injected so that this logic can be tested without Electron:
 *   monitors: { list() } + 'change' event
 *   openStream({ client, view, audio, method, chroma, key, onSignal, onEnded, onInput, onWindowEnded }):
 *     Promise<{ signal(message), clipboard(text), close(), addWindow(window), removeWindow(id), updateWindow(window) }>
 *   approve(name, { known }): Promise<null | { control }>
 *   input: { apply(view, message), release(), activate(windowId), place(windowId, x, y, width, height) }
 *   clipboard: { read(), write(text) } + 'change' (text) event
 *   windows (optional; offers the seamless mode): { list(), foreground, ready, watch(): stop } + 'change' event
 */
export class SessionManager extends EventEmitter {
  #registry;
  #monitors;
  #openStream;
  #approve;
  #input;
  #clipboard;
  #windows;
  #sessions = new Map();
  #approvals = new Map();

  constructor({ registry, monitors, openStream, approve, input, clipboard, windows = null }) {
    super();
    this.#registry = registry;
    this.#monitors = monitors;
    this.#openStream = openStream;
    this.#approve = approve;
    this.#input = input;
    this.#clipboard = clipboard;
    this.#windows = windows;
    monitors.on('change', () => this.#monitorsChanged());
    windows?.on('change', () => {
      for (const session of this.#sessions.values()) this.#syncWindows(session);
    });
    clipboard.on('change', (text) => {
      for (const session of this.#sessions.values()) if (session.client.control) session.stream?.clipboard(text);
    });
  }

  attach(socket, address) {
    let session = null;
    const nonce = createNonce();
    send(socket, { type: 'challenge', nonce });
    socket.on('message', async (data) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return socket.close(1007);
      }
      if (message?.type === 'hello') {
        if (!CLIENT_ID.test(message.clientId)) return socket.close(1008);
        if (session && session.id !== message.clientId) return socket.close(1008);
        // Once admitted, this connection needs no further proof.
        const client = session?.socket === socket ? session.client : await this.#admit(socket, message, nonce, address);
        if (!client || socket.readyState !== socket.OPEN) return;
        session = this.#claim(client, socket);
        session.wanted = wanted(message);
        send(socket, { type: 'control', allowed: client.control });
        this.#restart(session);
      } else if (['answer', 'ice', 'stats'].includes(message?.type) && session?.socket === socket) {
        // Late replies to an earlier offer must not reach the current connection.
        if (message.epoch === session.epoch) session.stream?.signal(message);
      } else if (['share', 'auto', 'refresh'].includes(message?.type) && session?.socket === socket) {
        this.#onWindowChoice(session, message);
      }
    });
    socket.on('close', () => {
      if (session?.socket === socket) this.#detach(session);
    });
  }

  list() {
    return this.#registry.list().map((client) => {
      const session = this.#sessions.get(client.id);
      return {
        id: client.id,
        name: client.name,
        control: client.control,
        connected: Boolean(session?.socket),
        view: session?.stream ? { name: session.view.name, width: session.view.width, height: session.view.height } : null,
        method: session?.wanted?.method ?? null,
        audio: session?.stream ? session.wanted.audio : false,
      };
    });
  }

  /** Allows or forbids keyboard, mouse and clipboard for a client, immediately. */
  setControl(id, allowed) {
    this.#registry.setControl(id, allowed);
    const session = this.#sessions.get(id);
    if (session) {
      if (!allowed && session.controlled) this.#input.release();
      session.controlled = false;
      send(session.socket, { type: 'control', allowed: Boolean(allowed) });
      if (allowed) session.stream?.clipboard(this.#clipboard.read());
    }
    this.emit('change');
  }

  /** Disconnects the client and forgets its approval. */
  async forget(id) {
    const session = this.#sessions.get(id);
    this.#registry.remove(id);
    if (session) {
      send(session.socket, { type: 'forgotten' });
      session.socket?.close();
      this.#detach(session);
      await session.running;
    }
    this.emit('change');
  }

  async #admit(socket, message, nonce, address) {
    const known = this.#registry.get(message.clientId);
    if (known && verify(known.key, nonce, message.proof)) return known;

    send(socket, { type: 'status', state: 'approval' });
    let approval = this.#approvals.get(message.clientId);
    if (!approval) {
      if (this.#approvals.size >= MAX_PENDING_APPROVALS) {
        send(socket, { type: 'rejected' });
        return null;
      }
      const name = deviceName(message.userAgent, address);
      approval = this.#approve(name, { known: Boolean(known) })
        .then((answer) => {
          if (!answer) return null;
          const client = this.#registry.add(message.clientId, { name, control: answer.control }, (id) => this.#sessions.has(id));
          // A connection still using the old key must not stay.
          const old = this.#sessions.get(message.clientId);
          if (old) old.client = client;
          return client;
        })
        .finally(() => this.#approvals.delete(message.clientId));
      this.#approvals.set(message.clientId, approval);
    }
    try {
      const client = await approval;
      if (!client) send(socket, { type: 'rejected' });
      return client;
    } catch (error) {
      send(socket, { type: 'error', message: error.message });
      return null;
    }
  }

  #claim(client, socket) {
    let session = this.#sessions.get(client.id);
    if (!session) {
      session = {
        id: client.id, client, socket: null, wanted: null, view: null, stream: null, epoch: 0, dirty: false, running: null, controlled: false,
        // Seamless mode: the app windows the client chose, whether new ones are added by themselves,
        // the windows known so far (to tell new ones), and what is being captured.
        chosen: new Set(), auto: false, known: null, captured: new Map(), unwatch: null, windowsSent: null,
      };
      this.#sessions.set(client.id, session);
    }
    session.client = client;
    const previous = session.socket;
    session.socket = socket; // before closing the old one, whose close handler must not detach us
    if (previous && previous !== socket) {
      send(previous, { type: 'replaced' });
      previous.close();
    }
    this.#registry.touch(client.id);
    return session;
  }

  #detach(session) {
    session.socket = null;
    session.wanted = null;
    this.#restart(session);
  }

  #monitorsChanged() {
    for (const session of this.#sessions.values()) {
      if (!session.socket) continue;
      this.#sendMonitors(session);
      if (session.view?.seamless) {
        // The desktop's rectangle may have changed; the windows stay.
        session.view = this.#resolve(session.wanted?.monitor) ?? session.view;
        this.#syncWindows(session);
        continue;
      }
      // Another size or position needs a new capture; a vanished monitor falls back to the primary one.
      if (session.view && !sameView(this.#resolve(session.wanted?.monitor), session.view)) this.#restart(session);
    }
    this.emit('change');
  }

  #resolve(id) {
    return resolve(this.#monitors.list(), id, { seamless: Boolean(this.#windows) });
  }

  #sendMonitors(session) {
    send(session.socket, { type: 'monitors', monitors: choices(this.#monitors.list(), { seamless: Boolean(this.#windows) }), current: session.view?.id ?? null });
  }

  /** The client opens or closes a window, or asks for a window's picture to be sent again. */
  #onWindowChoice(session, message) {
    if (message.type === 'auto') session.auto = message.on === true;
    else if (!WINDOW_ID.test(message.id)) return;
    else if (message.type === 'share') {
      if (message.on !== true) session.chosen.delete(message.id);
      else if (this.#windows?.list().some(({ id, kind }) => id === message.id && kind === 'app')) session.chosen.add(message.id);
    } else if (message.type === 'refresh' && session.captured.has(message.id)) {
      // The client lost the picture (its browser window was reloaded): capture the window anew.
      session.captured.delete(message.id);
      session.stream?.removeWindow(message.id);
    }
    this.#syncWindows(session);
  }

  /** Brings what a seamless session captures in line with the host's windows, and tells the client. */
  #syncWindows(session) {
    if (!session.view?.seamless || !session.stream || !session.socket) return;
    const list = this.#windows.list();
    const apps = list.filter(({ kind }) => kind === 'app');
    if (!session.known) {
      if (!this.#windows.ready) return; // winwatch has not reported yet: everything would look new
      session.known = new Set(apps.map(({ id }) => id));
    }
    const present = new Set(list.map(({ id }) => id));
    for (const id of session.known) if (!present.has(id)) session.known.delete(id);
    for (const id of session.chosen) if (!present.has(id)) session.chosen.delete(id);
    for (const { id, owner } of apps) {
      if (session.known.has(id)) continue;
      session.known.add(id);
      // Dialogs come with the window that owns them, if that is chosen.
      if (session.auto && !owner) session.chosen.add(id);
    }

    const next = new Map(captured(list, session.chosen).map((window) => [window.id, window]));
    for (const id of session.captured.keys()) if (!next.has(id)) session.stream.removeWindow(id);
    for (const window of next.values()) {
      const previous = session.captured.get(window.id);
      if (!previous) session.stream.addWindow(window);
      else if (resized(previous, window)) session.stream.updateWindow(window);
    }
    session.captured = next;

    const { x, y, width, height } = session.view;
    const text = JSON.stringify({
      type: 'windows',
      desktop: { x, y, width, height },
      foreground: this.#windows.foreground,
      auto: session.auto,
      windows: describe(list, [...next.values()], session.chosen),
    });
    if (text === session.windowsSent) return;
    session.windowsSent = text;
    if (session.socket.readyState === 1) session.socket.send(text);
  }

  /** Input in the seamless mode: positions are relative to a window, which may have to come to the front first. */
  #seamlessInput(session, message) {
    const [type, id] = message;
    if (type === 'move') {
      const window = session.captured.get(message[3]);
      const point = window && !window.minimized && toDesktop(window, session.view, message[1], message[2]);
      if (point && this.#input.apply(session.view, ['move', ...point])) session.controlled = true;
    } else if (type === 'focus') {
      const window = session.captured.get(id);
      if (window?.kind === 'app' && (window.minimized || this.#windows.foreground !== id)) this.#input.activate(id);
    } else if (type === 'place') {
      const [, , ...place] = message;
      const window = session.captured.get(id);
      const valid = place.length === 4 && place.every((value) => Number.isInteger(value) && Math.abs(value) <= MAX_COORDINATE) && place[2] > 0 && place[3] > 0;
      if (window?.kind === 'app' && !window.minimized && valid) this.#input.place(id, ...place);
    } else if (this.#input.apply(session.view, message)) {
      session.controlled = true;
    }
  }

  #onInput(session, data) {
    if (!session.client.control || typeof data !== 'string' || data.length > MAX_CLIPBOARD * 2) return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message?.[0] === 'clipboard') {
      // Long text arrives in parts: ['clipboard', part, more].
      const [, part, more] = message;
      if (typeof part !== 'string') return;
      session.clipboard = (session.clipboard ?? '') + part;
      if (session.clipboard.length > MAX_CLIPBOARD) session.clipboard = null;
      else if (more !== true) {
        this.#clipboard.write(session.clipboard);
        session.clipboard = null;
      }
    } else if (session.view?.seamless) {
      if (Array.isArray(message)) this.#seamlessInput(session, message);
    } else if (session.view && this.#input.apply(session.view, message)) {
      session.controlled = true;
    }
  }

  #restart(session) {
    session.dirty = true;
    session.running ??= this.#run(session);
    return session.running;
  }

  async #run(session) {
    await null; // let the caller store the promise in session.running first
    while (session.dirty) {
      session.dirty = false;
      session.stream?.close();
      session.stream = null;
      session.unwatch?.();
      session.unwatch = null;
      session.captured = new Map();
      session.known = null;
      session.windowsSent = null;
      if (session.controlled) this.#input.release(); // nothing may stay pressed
      session.controlled = false;
      const { wanted, socket, client } = session;
      if (!wanted || !socket) {
        if (!session.socket && this.#sessions.get(session.id) === session) this.#sessions.delete(session.id);
        continue;
      }

      try {
        send(socket, { type: 'status', state: 'starting' });
        session.view = this.#resolve(wanted.monitor);
        if (!session.view) throw new Error('no-monitor');
        if (session.view.seamless) session.unwatch = this.#windows.watch();
        this.#sendMonitors(session);
        const epoch = ++session.epoch;
        const stream = await this.#openStream({
          client,
          view: session.view,
          audio: wanted.audio,
          method: wanted.method,
          chroma: wanted.chroma,
          key: client.key,
          onSignal: (message) => {
            if (session.epoch === epoch) send(session.socket, { ...message, epoch });
          },
          onEnded: () => {
            // Delayed so that a permanently failing capture cannot spin.
            setTimeout(() => {
              if (session.epoch === epoch && session.stream) this.#restart(session);
            }, 1000);
          },
          onInput: (data) => {
            if (session.epoch === epoch) this.#onInput(session, data);
          },
          onWindowEnded: (id) => {
            // The window has closed, or its capture failed: look again in a moment.
            if (session.epoch !== epoch) return;
            session.captured.delete(id);
            setTimeout(() => session.epoch === epoch && this.#syncWindows(session), 1000);
          },
        });
        if (session.dirty) {
          stream.close();
          continue;
        }
        session.stream = stream;
        if (client.control) stream.clipboard(this.#clipboard.read());
        this.#syncWindows(session);
        this.emit('change');
      } catch (error) {
        console.error(`[${client.name}]`, error);
        if (!session.dirty) send(session.socket, { type: 'error', message: error.message });
      }
    }
    // Same tick as the last check of `dirty`, so no restart request can get lost.
    session.running = null;
    this.emit('change');
  }
}

/** What the client asks for: which monitor, as video or as changed rectangles, and with sound or not. */
function wanted({ monitor, method, chroma, audio }) {
  return {
    monitor: typeof monitor === 'string' ? monitor : null,
    method: method === 'video' ? 'video' : 'tiles',
    chroma: [420, 422, 444].includes(chroma) ? chroma : 444,
    audio: audio === true,
  };
}

function send(socket, message) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(message));
}

export function deviceName(userAgent, address) {
  const text = String(userAgent ?? '');
  const kinds = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/CrOS/, 'ChromeOS'], [/Mac OS/, 'Mac / iPad'], [/Linux/, 'Linux']];
  const kind = kinds.find(([pattern]) => pattern.test(text))?.[1] ?? 'Browser';
  return `${kind} (${String(address).replace(/^::ffff:/, '')})`;
}
