// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
  signal: (message) => ipcRenderer.send('stream:signal', message),
  ended: () => ipcRenderer.send('stream:ended'),
  stats: (stats) => ipcRenderer.send('stream:stats', stats),
  tilesOpen: (index) => ipcRenderer.send('stream:tiles-open', index),
  acknowledge: (index, batch) => ipcRenderer.send('stream:ack', index, batch),
  input: (data) => ipcRenderer.send('stream:input', String(data)),
  onTiles: (listener) => ipcRenderer.on('stream:tiles', (_event, index, messages) => listener(index, messages)),
  onSettings: (listener) => ipcRenderer.on('stream:settings', (_event, limits) => listener(limits)),
  onSignal: (listener) => ipcRenderer.on('stream:signal', (_event, message) => listener(message)),
  onClipboard: (listener) => ipcRenderer.on('stream:clipboard', (_event, text) => listener(text)),
});
