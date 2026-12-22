// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { BrowserWindow, ipcMain, session } from 'electron';
import path from 'node:path';
import { TileCapture } from './tile-capture.js';

/**
 * Each stream runs in its own hidden window, where Chromium captures the
 * monitors (or relays tilecast's rectangles) and does the encoding, congestion
 * control, encryption and transport. Input from the client comes back the same way.
 *
 * A view may consist of several monitors (see layout.js): each is captured on its
 * own, as one video track or one tilecast process, and the client puts them together.
 * In the seamless mode (see seamless.js) the parts are windows that come and go
 * while the stream runs: addWindow, removeWindow and updateWindow.
 *
 * Captures are named by a key: the index of a monitor in the view, or 'w' and the
 * id of a window.
 */
export function createStreamOpener({ root, settings, monitors, windows, onStats }) {
  const streams = new Map(); // webContents id -> stream
  const electronSession = session.fromPartition('stream');

  // Each getDisplayMedia call takes the next source in line.
  electronSession.setDisplayMediaRequestHandler((request, callback) => {
    const stream = [...streams.values()].find(({ window }) => !window.isDestroyed() && window.webContents.mainFrame === request.frame);
    const source = stream?.pending.shift();
    if (!source) return callback({});
    callback({ video: source.video, ...(source.audio && { audio: source.audio }) });
  });
  ipcMain.on('stream:signal', (event, message) => streams.get(event.sender.id)?.onSignal(message));
  ipcMain.on('stream:stats', (event, stats) => {
    const stream = streams.get(event.sender.id);
    if (stream) onStats(stream.client, stats);
  });
  ipcMain.on('stream:tiles-open', (event, key) => {
    const stream = streams.get(event.sender.id);
    if (!stream || stream.captures.has(key)) return;
    const window = typeof key === 'string' ? stream.windows.get(key.slice(1)) : null;
    const part = typeof key === 'number' ? stream.view.parts[key] : null;
    if (!window && !part) return;
    const capture = new TileCapture(path.join(root, 'build', 'tilecast.exe'), window ? windows.tileArguments(window) : monitors.tileArguments(part), {
      onMessages: (messages) => {
        if (!stream.window.isDestroyed()) stream.window.webContents.send('stream:tiles', key, messages);
      },
      onExit: () => {
        if (!window) return stream.onEnded();
        // A window that closes ends only its own capture.
        if (stream.captures.get(key) === capture) stream.captures.delete(key);
        stream.removeWindow(window.id);
        stream.onWindowEnded(window.id);
      },
    });
    capture.configure(settings.limits, stream.chroma);
    stream.captures.set(key, capture);
  });
  ipcMain.on('stream:ack', (event, key, batch) => streams.get(event.sender.id)?.captures.get(key)?.acknowledge(batch));
  ipcMain.on('stream:input', (event, data) => streams.get(event.sender.id)?.onInput(data));
  ipcMain.on('stream:ended', (event) => streams.get(event.sender.id)?.onEnded());
  ipcMain.on('stream:window-ended', (event, id) => {
    const stream = streams.get(event.sender.id);
    if (stream?.windows.has(id)) {
      stream.removeWindow(id);
      stream.onWindowEnded(id);
    }
  });

  /** Changes running streams in place, without reconnecting. */
  function applySettings() {
    for (const { window, captures, chroma } of streams.values()) {
      if (!window.isDestroyed()) window.webContents.send('stream:settings', settings.limits);
      for (const capture of captures.values()) capture.configure(settings.limits, chroma);
    }
  }

  async function openStream({ client, view, audio, method, chroma, key, onSignal, onEnded, onInput, onWindowEnded = () => {} }) {
    const pending = [];
    if (view.seamless) {
      // The sound of the whole PC comes from a monitor's capture, whose picture is not used.
      const primary = monitors.list().find((monitor) => monitor.primary) ?? monitors.list()[0];
      if (audio && primary) pending.push(await monitors.source(primary));
    } else {
      // Sound is captured through a monitor as well, even if its picture is not used.
      const pictures = method === 'video' ? view.parts : audio ? view.parts.slice(0, 1) : [];
      const sources = await Promise.all(pictures.map((part) => monitors.source(part)));
      // getDisplayMedia is called once per monitor, in the order of the view's parts; the sound comes with the first.
      pending.push(...sources.map(({ video, audio: sound }, i) => ({ video, audio: audio && i === 0 ? sound : undefined })));
    }
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(root, 'src', 'stream', 'preload.cjs'),
        session: electronSession,
        backgroundThrottling: false,
      },
    });
    const contents = window.webContents;
    const { id } = contents;
    const alive = () => !window.isDestroyed() && streams.has(id);
    const close = () => {
      for (const capture of streams.get(id)?.captures.values() ?? []) capture.close();
      streams.delete(id);
      if (!window.isDestroyed()) window.destroy();
    };

    // Seamless mode: windows are added one after the other, since each video
    // capture takes the next source in line.
    let windowQueue = Promise.resolve();
    const addWindow = (target) => {
      const stream = streams.get(id);
      if (!stream || stream.windows.has(target.id)) return;
      stream.windows.set(target.id, target);
      const size = { id: target.id, width: target.width, height: target.height };
      windowQueue = windowQueue.then(async () => {
        if (!alive() || stream.windows.get(target.id) !== target) return;
        if (method === 'video') {
          pending.push(await windows.source(target));
          await contents.executeJavaScript(`addWindow(${JSON.stringify(size)})`, true); // getDisplayMedia needs a user gesture
        } else {
          contents.send('stream:window-add', size);
        }
      }).catch((error) => {
        console.error(`[stream ${client.name}] window ${target.id}:`, error.message);
        if (stream.windows.get(target.id) === target) {
          stream.removeWindow(target.id);
          onWindowEnded(target.id);
        }
      });
    };
    const removeWindow = (windowId) => {
      const stream = streams.get(id);
      if (!stream?.windows.delete(windowId)) return;
      const capture = stream.captures.get(`w${windowId}`);
      stream.captures.delete(`w${windowId}`);
      capture?.close();
      if (!window.isDestroyed()) contents.send('stream:window-remove', windowId);
    };
    const updateWindow = (target) => {
      const stream = streams.get(id);
      if (!stream?.windows.has(target.id)) return;
      stream.windows.set(target.id, target);
      if (!window.isDestroyed()) contents.send('stream:window-resize', { id: target.id, width: target.width, height: target.height });
    };

    streams.set(id, {
      client, view, window, pending, captures: new Map(), windows: new Map(), chroma,
      onSignal, onEnded, onInput, onWindowEnded, removeWindow,
    });
    contents.on('render-process-gone', () => streams.get(id)?.onEnded());
    contents.on('console-message', ({ message }) => console.log(`[stream ${client.name}] ${message}`));

    try {
      await window.loadFile(path.join(root, 'src', 'stream', 'index.html'));
      const options = {
        width: view.width,
        height: view.height,
        parts: view.parts.map(({ left, top, width, height }) => ({ left, top, width, height })),
        seamless: Boolean(view.seamless),
        hz: 60,
        audio,
        method,
        key,
        limits: settings.limits,
      };
      // getDisplayMedia needs a user gesture, hence the second argument.
      await contents.executeJavaScript(`start(${JSON.stringify(options)})`, true);
    } catch (error) {
      close();
      throw error;
    }
    return {
      signal: (message) => {
        if (!window.isDestroyed()) contents.send('stream:signal', message);
      },
      clipboard: (text) => {
        if (!window.isDestroyed() && text) contents.send('stream:clipboard', text);
      },
      addWindow,
      removeWindow,
      updateWindow,
      close,
    };
  }

  return { openStream, applySettings };
}
