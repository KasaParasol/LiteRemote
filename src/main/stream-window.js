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
 */
export function createStreamOpener({ root, settings, monitors, onStats }) {
  const streams = new Map(); // webContents id -> stream
  const electronSession = session.fromPartition('stream');

  // getDisplayMedia is called once per monitor, in the order of the view's parts.
  electronSession.setDisplayMediaRequestHandler((request, callback) => {
    const stream = [...streams.values()].find(({ window }) => !window.isDestroyed() && window.webContents.mainFrame === request.frame);
    const index = stream ? stream.requests++ : -1;
    const source = stream?.sources[index];
    if (!source) return callback({});
    // The sound of the whole PC, once.
    callback({ video: source.video, ...(stream.audio && index === 0 && { audio: source.audio }) });
  });
  ipcMain.on('stream:signal', (event, message) => streams.get(event.sender.id)?.onSignal(message));
  ipcMain.on('stream:stats', (event, stats) => {
    const stream = streams.get(event.sender.id);
    if (stream) onStats(stream.client, stats);
  });
  ipcMain.on('stream:tiles-open', (event, index) => {
    const stream = streams.get(event.sender.id);
    const part = stream?.view.parts[index];
    if (!part || stream.captures[index]) return;
    const capture = new TileCapture(path.join(root, 'build', 'tilecast.exe'), monitors.tileArguments(part), {
      onMessages: (messages) => {
        if (!stream.window.isDestroyed()) stream.window.webContents.send('stream:tiles', index, messages);
      },
      onExit: () => stream.onEnded(),
    });
    capture.configure(settings.limits, stream.chroma);
    stream.captures[index] = capture;
  });
  ipcMain.on('stream:ack', (event, index, batch) => streams.get(event.sender.id)?.captures[index]?.acknowledge(batch));
  ipcMain.on('stream:input', (event, data) => streams.get(event.sender.id)?.onInput(data));
  ipcMain.on('stream:ended', (event) => streams.get(event.sender.id)?.onEnded());

  /** Changes running streams in place, without reconnecting. */
  function applySettings() {
    for (const { window, captures, chroma } of streams.values()) {
      if (!window.isDestroyed()) window.webContents.send('stream:settings', settings.limits);
      for (const capture of captures) capture?.configure(settings.limits, chroma);
    }
  }

  async function openStream({ client, view, audio, method, chroma, key, onSignal, onEnded, onInput }) {
    // Sound is captured through a monitor as well, even if its picture is not used.
    const pictures = method === 'video' ? view.parts : audio ? view.parts.slice(0, 1) : [];
    const sources = await Promise.all(pictures.map((part) => monitors.source(part)));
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
      for (const capture of streams.get(id)?.captures ?? []) capture?.close();
      streams.delete(id);
      if (!window.isDestroyed()) window.destroy();
    };
    streams.set(id, { client, view, window, sources, requests: 0, captures: [], audio, chroma, onSignal, onEnded, onInput });
    contents.on('render-process-gone', () => streams.get(id)?.onEnded());
    contents.on('console-message', ({ message }) => console.log(`[stream ${client.name}] ${message}`));

    try {
      await window.loadFile(path.join(root, 'src', 'stream', 'index.html'));
      const options = {
        width: view.width,
        height: view.height,
        parts: view.parts.map(({ left, top, width, height }) => ({ left, top, width, height })),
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
      close,
    };
  }

  return { openStream, applySettings };
}
