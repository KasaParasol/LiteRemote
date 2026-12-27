// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import QRCode from 'qrcode';
import { ClientRegistry } from './clients.js';
import { ClipboardSync } from './clipboard.js';
import { Helpers } from './helpers.js';
import { InputInjector, LoggedInput } from './input.js';
import { MockMonitors, MockVirtualDisplays } from './mock-monitors.js';
import { Monitors } from './monitors.js';
import { HttpServer } from './server.js';
import { SessionManager } from './sessions.js';
import { Settings } from './settings.js';
import { createStreamOpener } from './stream-window.js';
import { DriverDisplays, MissingDisplays } from './virtual-displays.js';
import { MockWindows, Windows } from './windows.js';

const TITLE = 'LiteRemote';
const { values: options } = parseArgs({
  args: process.argv.slice(app.isPackaged ? 1 : 2),
  strict: false,
  options: {
    port: { type: 'string', default: '8080' },
    host: { type: 'string' },                             // address to listen on; default: all
    'mock-display': { type: 'boolean', default: false },  // development: stream test pictures, log input instead of injecting it
    'auto-approve': { type: 'boolean', default: false },  // development: approve with control, no dialog
    'mock-no-driver': { type: 'boolean', default: false }, // development, with --mock-display: as if the virtual display driver were not installed
    'data-dir': { type: 'string' },
    'cert-dir': { type: 'string' },                       // server.crt and server.key; default: <app>/certs
    http: { type: 'boolean', default: false },            // plain http even with a certificate
    hidden: { type: 'boolean', default: false },          // start in the notification area only
    'helper-pipe': { type: 'string' },                    // given by the service, which starts helpers as SYSTEM: see helpers.js
  },
});
const root = app.getAppPath();

if (options['data-dir']) app.setPath('userData', path.resolve(options['data-dir']));

// Real LAN addresses instead of mDNS names that phones often cannot resolve, and
// no throttling of windows that are never visible. The last feature would force
// screen sharing onto the CPU encoder.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion,WebRtcScreenshareSwEncoding');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// Screen capture otherwise lowers its frame rate to stay below 50 % CPU.
app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '100');

let window;
let tray;
let quitting = false;

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(main).catch((error) => {
  console.error(error);
  dialog.showErrorBox(TITLE, error.message);
  app.exit(1);
});

async function main() {
  Menu.setApplicationMenu(null);
  const mock = options['mock-display'];
  const monitors = mock ? new MockMonitors(root) : new Monitors();
  const windows = mock ? new MockWindows(monitors) : seamlessWindows();
  const displays = mock ? new MockVirtualDisplays(monitors, { installed: !options['mock-no-driver'] }) : virtualDisplays();
  const helpers = new Helpers({ root, pipe: options['helper-pipe'] });
  // Mock windows move when told to, so that the seamless mode can be tried out.
  const input = mock ? new LoggedInput({ onPlace: (id, frame) => windows.place(id, frame) }) : new InputInjector(...helpers.command('inputctl'));
  const secureDesktop = !mock && helpers.privileged ? input : null;
  secureDesktop?.watch();
  const clipboardSync = new ClipboardSync(mock ? memoryClipboard() : clipboard);
  const registry = new ClientRegistry(path.join(app.getPath('userData'), 'clients.json'));
  const settings = new Settings(path.join(app.getPath('userData'), 'settings.json'));
  const toWindow = (channel, data) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel, data);
  };
  const { openStream, applySettings } = createStreamOpener({
    root,
    helpers,
    settings,
    monitors,
    windows,
    onStats: (client, stats) => toWindow('stats', { id: client.id, stats }),
  });
  const sessions = new SessionManager({ registry, monitors, windows, displays, openStream, approve, input, clipboard: clipboardSync, secureDesktop });

  const tls = loadCertificate();
  const server = new HttpServer(path.join(root, 'src', 'client'), { tls });
  server.on('connection', (socket) => sessions.attach(socket, socket._socket.remoteAddress));
  const port = await server.listen(Number(options.port), options.host);

  const state = async () => ({
    urls: await Promise.all(lanAddresses().map(async (address) => {
      const url = `${server.protocol}://${address}:${port}/`;
      return { url, qr: await QRCode.toDataURL(url, { margin: 1, width: 180 }) };
    })),
    clients: sessions.list(),
    displays: sessions.displayStatus(),
    settings: settings.values,
    certificate: tls ? { fingerprint: tls.fingerprint, validTo: tls.validTo } : null,
  });
  const publish = async () => {
    toWindow('state', await state());
    const controlled = sessions.list().filter(({ connected, control }) => connected && control).length;
    tray?.setToolTip(controlled > 0 ? `${TITLE}（${controlled} 台が操作可能な状態で接続中）` : TITLE);
  };
  sessions.on('change', publish);
  displays.probe().then(publish); // asked again whenever a client wants a virtual display
  ipcMain.handle('ui:state', state);
  ipcMain.handle('ui:forget', (_event, id) => sessions.forget(id));
  ipcMain.handle('ui:control', (_event, id, allowed) => sessions.setControl(id, allowed === true));
  ipcMain.handle('ui:settings', (_event, changes) => {
    settings.update(changes);
    applySettings();
  });

  createWindow(!options.hidden);
  createTray();
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => {}); // stream windows come and go; quitting is explicit
  app.on('before-quit', () => {
    quitting = true;
    server.close();
    sessions.stop(); // before the input: it puts windows back
    input.stop();
    clipboardSync.stop();
  });
  console.log(`listening on ${server.protocol} port ${port}`);
}

/** The host's windows for the seamless mode, if winwatch.exe has been built. */
function seamlessWindows() {
  const exe = path.join(root, 'build', 'winwatch.exe');
  if (fs.existsSync(exe)) return new Windows(exe);
  console.warn(`${exe} is missing; run npm run build:native to offer the seamless mode`);
  return null;
}

/** The virtual display driver (see native/driver). Without it, choosing a virtual display tells the client what is missing. */
function virtualDisplays() {
  const exe = path.join(root, 'build', 'displayctl.exe');
  if (fs.existsSync(exe)) return new DriverDisplays(exe);
  console.warn(`${exe} is missing; run npm run build:native for virtual displays`);
  return new MissingDisplays();
}

/** The certificate from scripts/generate-cert.ps1, if there is one and --http is not given. */
function loadCertificate() {
  if (options.http) return null;
  const directory = path.resolve(options['cert-dir'] ?? path.join(root, 'certs'));
  let cert;
  let key;
  try {
    cert = fs.readFileSync(path.join(directory, 'server.crt'));
    key = fs.readFileSync(path.join(directory, 'server.key'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`証明書を読み込めませんでした（${directory}）: ${error.message}`);
  }
  const x509 = new X509Certificate(cert);
  if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error(`${directory} の server.crt と server.key が対応していません`);
  if (new Date(x509.validTo) < new Date()) console.warn(`the certificate expired on ${x509.validTo}; run scripts/generate-cert.ps1 -Force`);
  return { cert, key, fingerprint: x509.fingerprint256, validTo: x509.validTo };
}

/** Asks the user at the PC; resolves to null (rejected) or { control }. */
async function approve(name, { known }) {
  if (options['auto-approve']) {
    console.log(`approved ${name} automatically`);
    return { control: true };
  }
  const { response } = await dialog.showMessageBox({
    type: known ? 'warning' : 'question',
    title: TITLE,
    message: `${name} の接続を許可しますか？`,
    detail: [
      known
        ? 'この端末は登録済みですが、認証に失敗しました。端末のブラウザのデータが消えた可能性があります。心当たりがなければ拒否してください。'
        : '許可すると、この端末からこの PC の画面を見られるようになります。',
      '「操作も許可」では、キーボード・マウス・クリップボードも使えます。設定は後からこのアプリの画面で変更できます。',
    ].join('\n\n'),
    buttons: ['操作も許可', '表示のみ許可', '拒否'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  });
  return response === 2 ? null : { control: response === 0 };
}

/** For --mock-display: the real clipboard is left alone. */
function memoryClipboard() {
  let text = 'mock clipboard';
  return {
    readText: () => text,
    writeText: (value) => {
      text = value;
      console.log(`[clipboard] ${JSON.stringify(value)}`);
    },
  };
}

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(({ family, internal, address }) => family === 'IPv4' && !internal && !address.startsWith('169.254.'))
    .map(({ address }) => address);
}

function createWindow(show) {
  window = new BrowserWindow({
    show,
    width: 560,
    height: 760,
    title: TITLE,
    webPreferences: { preload: path.join(root, 'src', 'ui', 'preload.cjs') },
  });
  window.loadFile(path.join(root, 'src', 'ui', 'index.html'));
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
}

function showWindow() {
  window.show();
  window.focus();
}

function createTray() {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const isScreen = y >= 2 && y <= 11 && x >= 1 && x <= 14;
      const isStand = y >= 12 && y <= 13 && x >= 5 && x <= 10;
      if (isScreen || isStand) pixels.set([235, 140, 60, 255], (y * size + x) * 4); // BGRA
    }
  }
  tray = new Tray(nativeImage.createFromBitmap(pixels, { width: size, height: size }));
  tray.setToolTip(TITLE);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '開く', click: showWindow },
    { type: 'separator' },
    { label: '終了', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}
