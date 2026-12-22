// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
  signal: (message) => ipcRenderer.send('stream:signal', message),
  ended: () => ipcRenderer.send('stream:ended'),
  stats: (stats) => ipcRenderer.send('stream:stats', stats),
  tilesOpen: (key) => ipcRenderer.send('stream:tiles-open', key),
  acknowledge: (key, batch) => ipcRenderer.send('stream:ack', key, batch),
  windowEnded: (id) => ipcRenderer.send('stream:window-ended', id),
  input: (data) => ipcRenderer.send('stream:input', String(data)),
  onTiles: (listener) => ipcRenderer.on('stream:tiles', (_event, key, messages) => listener(key, messages)),
  onWindowAdd: (listener) => ipcRenderer.on('stream:window-add', (_event, window) => listener(window)),
  onWindowRemove: (listener) => ipcRenderer.on('stream:window-remove', (_event, id) => listener(id)),
  onWindowResize: (listener) => ipcRenderer.on('stream:window-resize', (_event, window) => listener(window)),
  onSettings: (listener) => ipcRenderer.on('stream:settings', (_event, limits) => listener(limits)),
  onSignal: (listener) => ipcRenderer.on('stream:signal', (_event, message) => listener(message)),
  onClipboard: (listener) => ipcRenderer.on('stream:clipboard', (_event, text) => listener(text)),
});
