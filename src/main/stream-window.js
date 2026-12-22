// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { BrowserWindow, ipcMain, session } from 'electron';
import path from 'node:path';
import { TileCapture } from './tile-capture.js';

/**
 * Each stream runs in its own hidden window, where Chromium captures the display
 * (or relays tilecast's rectangles) and does the encoding, congestion control,
 * encryption and transport. Input from the client comes back the same way.
 */
export function createStreamOpener({ root, settings, monitors, onStats }) {
  const streams = new Map(); // webContents id -> stream
  const electronSession = session.fromPartition('stream');

  electronSession.setDisplayMediaRequestHandler((request, callback) => {
    const stream = [...streams.values()].find(({ window }) => !window.isDestroyed() && window.webContents.mainFrame === request.frame);
    if (!stream?.source) return callback({});
    callback({ video: stream.source.video, ...(stream.audio && { audio: stream.source.audio }) });
  });
  ipcMain.on('stream:signal', (event, message) => streams.get(event.sender.id)?.onSignal(message));
  ipcMain.on('stream:stats', (event, stats) => {
    const stream = streams.get(event.sender.id);
    if (stream) onStats(stream.client, stats);
  });
  ipcMain.on('stream:tiles-open', (event) => {
    const stream = streams.get(event.sender.id);
    if (!stream || stream.capture) return;
    stream.capture = new TileCapture(path.join(root, 'build', 'tilecast.exe'), monitors.tileArguments(stream.monitor), {
      onMessages: (messages) => {
        if (!stream.window.isDestroyed()) stream.window.webContents.send('stream:tiles', messages);
      },
      onExit: () => stream.onEnded(),
    });
    stream.capture.configure(settings.limits, stream.chroma);
  });
  ipcMain.on('stream:ack', (event, batch) => streams.get(event.sender.id)?.capture?.acknowledge(batch));
  ipcMain.on('stream:input', (event, data) => streams.get(event.sender.id)?.onInput(data));
  ipcMain.on('stream:ended', (event) => streams.get(event.sender.id)?.onEnded());

  /** Changes running streams in place, without reconnecting. */
  function applySettings() {
    for (const { window, capture, chroma } of streams.values()) {
      if (!window.isDestroyed()) window.webContents.send('stream:settings', settings.limits);
      capture?.configure(settings.limits, chroma);
    }
  }

  async function openStream({ client, monitor, audio, method, chroma, key, onSignal, onEnded, onInput }) {
    // Sound is captured through a display as well, even if its picture is not used.
    const source = method === 'video' || audio ? await monitors.source(monitor) : null;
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
    const close = () => {
      streams.get(id)?.capture?.close();
      streams.delete(id);
      if (!window.isDestroyed()) window.destroy();
    };
    streams.set(id, { client, monitor, window, source, audio, chroma, onSignal, onEnded, onInput });
    contents.on('render-process-gone', () => streams.get(id)?.onEnded());
    contents.on('console-message', ({ message }) => console.log(`[stream ${client.name}] ${message}`));

    try {
      await window.loadFile(path.join(root, 'src', 'stream', 'index.html'));
      const options = { width: monitor.width, height: monitor.height, hz: 60, audio, method, key, limits: settings.limits };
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
      close,
    };
  }

  return { openStream, applySettings };
}
