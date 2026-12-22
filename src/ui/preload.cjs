// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
  state: () => ipcRenderer.invoke('ui:state'),
  onState: (listener) => ipcRenderer.on('state', (_event, state) => listener(state)),
  onStats: (listener) => ipcRenderer.on('stats', (_event, message) => listener(message)),
  changeSettings: (changes) => ipcRenderer.invoke('ui:settings', changes),
  forget: (id) => ipcRenderer.invoke('ui:forget', id),
  setControl: (id, allowed) => ipcRenderer.invoke('ui:control', id, allowed),
});
