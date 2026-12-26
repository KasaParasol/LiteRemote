// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import electron from 'electron';

const root = path.resolve(import.meta.dirname, '../..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-e2e-'));
const PORT = 18080 + ({ 'tiles.js': 10, 'seamless.js': 20, 'no-driver.js': 30 }[path.basename(process.argv[1])] ?? 0); // each scenario on its own port
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
const children = [];

function launch(command, args) {
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env; // set inside VS Code terminals
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (child.log += data));
  children.push(child);
  return child;
}

export async function until(what, check, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out: ${what} (last: ${last?.message ?? JSON.stringify(last)})`);
}

/** A Chrome with its own profile, driven over the DevTools protocol. */
export async function openChrome(name, url, args) {
  const profile = path.join(work, name);
  launch(CHROME, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--mute-audio', ...args, 'about:blank']);
  const port = await until(`${name} started`, () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const { send, evaluate, dialogs } = await attach(name, port, ({ type }) => type === 'page');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.peers = []; const Peer = RTCPeerConnection; window.RTCPeerConnection = function (...a) { const p = new Peer(...a); peers.push(p); return p; };',
  });
  await send('Page.navigate', { url });
  await until(`${name} loaded`, () => evaluate('document.readyState === "complete" && location.href !== "about:blank"'));
  return { send, evaluate, dialogs, port };
}

export async function attach(name, port, pick) {
  const target = await until(`${name} page`, async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(pick));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => Object.assign(socket, { onopen: resolve, onerror: reject }));
  const pending = new Map();
  let nextId = 1;
  const dialogs = [];
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method === 'Page.javascriptDialogOpening') {
      // "Leave this site?" while connected: recorded, then confirmed.
      dialogs.push(params.type);
      socket.send(JSON.stringify({ id: nextId++, method: 'Page.handleJavaScriptDialog', params: { accept: true } }));
      return;
    }
    if (!pending.has(id)) return;
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    if (error) reject(new Error(error.message));
    else resolve(result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId++, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, evaluate, dialogs };
}

export async function tap(client) {
  const { x, y } = await client.evaluate('(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.getElementById("start").getBoundingClientRect())');
  for (const type of ['mousePressed', 'mouseReleased']) await client.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}

export const resize = (client, width, height, deviceScaleFactor) =>
  client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });

/** Lines the host logged for injected input (--mock-display logs instead of injecting). */
export const inputLog = (host) => host.log.split(/\r?\n/).filter((line) => line.startsWith('[input] ')).map((line) => line.slice(8));

/**
 * Starts the host, runs the scenario and cleans up. Sets the exit code.
 * With `https`, the host gets a fresh self-signed certificate (Chrome is then
 * started with --ignore-certificate-errors by the scenario). `hostArgs` go to the host as well.
 */
export async function runScenario(scenario, { https = false, hostArgs = [] } = {}) {
  let host;
  try {
    let tls = ['--http'];
    if (https) {
      const certs = path.join(work, 'certs');
      execFileSync('pwsh', ['-NoProfile', '-File', path.join(root, 'scripts', 'generate-cert.ps1'), '-OutDir', certs]);
      tls = [`--cert-dir=${certs}`];
    }
    host = launch(electron, ['.', `--port=${PORT}`, '--host=127.0.0.1', `--remote-debugging-port=${PORT + 1}`, '--auto-approve', `--data-dir=${path.join(work, 'host')}`, '--mock-display', ...tls, ...hostArgs]);
    await until('host listening', () => host.log.includes(`listening on ${https ? 'https' : 'http'} port`));
    const ui = await attach('host window', PORT + 1, (page) => page.url.includes('/src/ui/'));
    await scenario({ host, ui, url: `${https ? 'https' : 'http'}://127.0.0.1:${PORT}/`, dataDirectory: path.join(work, 'host') });
    console.log('OK');
    if (process.env.SHOW_HOST_LOG) console.log('--- host log ---\n' + host.log);
  } catch (error) {
    console.error(error);
    console.error('--- host log ---\n' + (host?.log ?? ''));
    process.exitCode = 1;
  } finally {
    for (const child of children) child.kill();
    await sleep(1500);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  process.exit();
}
