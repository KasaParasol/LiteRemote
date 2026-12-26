// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Changed-rectangle method, input and clipboard, end to end. See run.js for how to start it.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { inputLog, openChrome, resize, runScenario, tap, until } from './harness.js';

const STATE = `(() => {
  const canvas = document.getElementById('tiles');
  const peer = peers.at(-1);
  return { size: canvas.width + 'x' + canvas.height, state: peer?.connectionState, classes: document.body.className,
    pointer: !document.getElementById('pointer').hidden, status: document.getElementById('status').textContent };
})()`;

/** Neighbouring pixels in the red/blue stripes, and where the white box is. */
const PIXELS = `(() => {
  const canvas = document.getElementById('tiles');
  const row = (x, y, width) => canvas.getContext('2d').getImageData(x, y, width, 1).data;
  const stripes = row(100, 100, 2);
  const line = row(0, 332, canvas.width);
  let box = -1;
  for (let x = 0; x < canvas.width && box < 0; x++) if (line[x * 4] > 240 && line[x * 4 + 1] > 240 && line[x * 4 + 2] > 240) box = x;
  return { contrast: Math.abs(stripes[0] - stripes[4]) + Math.abs(stripes[2] - stripes[6]), box };
})()`;

/**
 * The scrolling bands (8 rows each, from y = 400) as the client shows them: rows
 * where the brightness flips. Moves applied wrongly would leave bands of other heights.
 */
const BANDS = `(() => {
  const canvas = document.getElementById('tiles');
  const column = canvas.getContext('2d').getImageData(1500, 400, 1, canvas.height - 400).data;
  const flips = [];
  for (let y = 1; y < canvas.height - 400; y++) if ((column[y * 4] > 128) !== (column[(y - 1) * 4] > 128)) flips.push(y);
  return { flips, light: column[0] > 128 };
})()`;

/** The audio that has arrived so far. */
const AUDIO = `(async () => [...(await peers.at(-1).getStats()).values()].find((r) => r.type === 'inbound-rtp' && r.kind === 'audio')?.bytesReceived ?? 0)()`;

const choose = (page, id, value) =>
  page.evaluate(`(() => { const s = document.getElementById('${id}') ?? document.querySelector('[name=${id}]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);

await runScenario(async ({ host, url, ui, dataDirectory }) => {
  const client = await openChrome('client', url, ['--headless=new', '--window-size=1200,800', '--ignore-certificate-errors']);
  assert.deepEqual(await client.evaluate('[location.protocol, isSecureContext]'), ['https:', true]);
  assert.match(await ui.evaluate('document.getElementById("certificate").textContent'), /https 配信中.*([0-9A-F]{2}:){31}[0-9A-F]{2}/);
  await resize(client, 1000, 600, 2);
  await choose(client, 'method', 'tiles');
  await choose(client, 'chroma', '444');
  await client.evaluate('document.getElementById("audio").click()');
  await tap(client);
  const drawn = (size) => until(`rectangles ${size}`, async () => {
    const state = await client.evaluate(STATE);
    if (state.size === size && state.state === 'connected' && state.classes.includes('streaming') && state.classes.includes('tiles')) return state;
    throw new Error(JSON.stringify(state));
  });
  console.log('connected', await drawn('2000x1200'));
  const clientLine = () => ui.evaluate('document.querySelector("#clients li").innerText');

  // Test picture: stripes that only 4:4:4 can carry, sharp once they rest; a moving box; a pointer.
  await until('sharp 4:4:4 stripes', async () => {
    const { contrast } = await client.evaluate(PIXELS);
    if (contrast < 380) throw new Error(`contrast ${contrast}`);
    return true;
  });
  const positions = new Set();
  for (let i = 0; i < 8; i++) {
    positions.add((await client.evaluate(PIXELS)).box);
    await sleep(100);
  }
  assert.ok(positions.size >= 6, `the box must keep moving: ${[...positions]}`);
  assert.ok((await client.evaluate(STATE)).pointer, 'the pointer must be visible');

  // Scrolling arrives as moves, and the client's copy stays exact.
  const scrolled = [];
  for (let i = 0; i < 8; i++) {
    const { flips, light } = await client.evaluate(BANDS);
    assert.ok(flips.length > 80, `bands must be visible: ${flips.length}`);
    assert.ok(flips.every((y) => (y - flips[0]) % 8 === 0), `bands must stay 8 rows high: ${flips.slice(0, 20)}`);
    // The pattern repeats every 16 rows, i.e. every 4 frames: uneven waits keep it from looking still.
    scrolled.push(`${flips[0]}${light ? 'L' : 'D'}`);
    await sleep(100 + 17 * i);
  }
  assert.ok(new Set(scrolled).size > 1, `the bands must scroll: ${scrolled}`);

  const heard = await client.evaluate(AUDIO);
  await sleep(2500);
  assert.ok(await client.evaluate(AUDIO) > heard, 'the test tone must arrive');
  const full = await clientLine();
  console.log(full);
  assert.match(full, /テスト画面 1 \(2000×1200\)/);
  const mbps = Number(/([\d.]+) Mbps/.exec(full)[1]);
  assert.match(full, /2000×1200・(3\d|4\d|5\d|6\d) fps・.*差分・表示まで \d+ ms/);
  assert.ok(mbps < 15, `scrolling must not resend the scrolled area: ${mbps} Mbps`);

  // Input: the window is 1000x600 CSS pixels and shows 2000x1200, so one CSS pixel is two.
  await until('control allowed', () => client.evaluate('document.body.classList.contains("control")'));
  const before = inputLog(host).length;
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await client.send('Input.dispatchMouseEvent', { type, x: 500, y: 300, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
  await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 300, deltaX: 0, deltaY: 100 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyA', key: 'a', windowsVirtualKeyCode: 65 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyA', key: 'a', windowsVirtualKeyCode: 65 });
  assert.ok(await client.evaluate('document.getElementById("pointer").hidden'), 'with a mouse the remote pointer becomes the local cursor');
  for (const type of ['touchStart', 'touchEnd']) {
    await client.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 100, y: 50 }] });
  }
  const expected = ['move 1000 600', 'button 0 1', 'button 0 0', 'wheel -120 0', 'key 1e 0 1', 'key 1e 0 0', 'move 200 100', 'button 0 1', 'button 0 0'];
  await until('input injected', () => {
    const lines = inputLog(host).slice(before).filter((line, i, all) => line !== all[i - 1]); // repeated moves
    if (expected.every((line) => lines.includes(line))) return true;
    throw new Error(JSON.stringify(lines));
  });
  assert.ok(!(await client.evaluate('document.getElementById("pointer").hidden')), 'with touch the remote pointer is drawn again');

  // Soft keyboard: typed text arrives as characters, Backspace as a key.
  await client.evaluate(`(() => {
    const ime = document.getElementById('ime');
    ime.focus();
    ime.value = '  日本語';
    ime.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '日本語' }));
    ime.value = ' ';
    ime.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }));
    document.getElementById('surface').focus();
  })()`);
  await until('soft keyboard', () => inputLog(host).includes(`text ${Buffer.from('日本語').toString('hex')}`) && inputLog(host).includes('key e 0 1'));

  // Key assignments: Ctrl+Alt+W here is Ctrl+W on the host, without a stray Alt.
  await client.evaluate('document.querySelector("[data-action=keymap]").click()');
  assert.equal(await client.evaluate('document.getElementById("keymap").hidden'), false);
  await choose(client, 'preset', '0');
  assert.match(await client.evaluate('document.querySelector("#keymap .rules").innerText'), /Ctrl\+Alt\+W → Ctrl\+W/);
  await client.evaluate('document.querySelector("#keymap [data-close]").click()');
  const mapped = inputLog(host).length;
  const keys = [['ControlLeft', 'Control', 17, 2], ['AltLeft', 'Alt', 18, 3], ['KeyW', 'w', 87, 3]];
  for (const [code, key, windowsVirtualKeyCode, modifiers] of keys) await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key, windowsVirtualKeyCode, modifiers });
  for (const [code, key, windowsVirtualKeyCode, modifiers] of keys.reverse()) await client.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode, modifiers });
  await until('shortcut mapped', () => {
    const lines = inputLog(host).slice(mapped);
    if (lines.join() === 'key 1d 0 1,key 38 0 1,mask,key 38 0 0,key 11 0 1,key 11 0 0,key 1d 0 0') return true;
    throw new Error(JSON.stringify(lines));
  });
  assert.match(await client.evaluate('localStorage.getItem("keymap")'), /KeyW/);

  // Clipboard: the host's text arrives at once; text from here reaches the host.
  assert.equal(await client.evaluate('document.getElementById("clipboard-text").value'), 'mock clipboard');
  await client.evaluate(`(() => {
    document.getElementById('clipboard-text').value = 'こんにちは from the client';
    document.getElementById('clipboard-send').click();
  })()`);
  await until('clipboard sent to the host', () => host.log.includes('[clipboard] "こんにちは from the client"'));

  // Revoking control in the host window takes effect immediately.
  await ui.evaluate('document.querySelector("#clients input[type=checkbox]").click()');
  await until('view only', async () => !(await client.evaluate('document.body.classList.contains("control")')));
  const revoked = inputLog(host).length;
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyB', key: 'b' });
  await sleep(500);
  assert.deepEqual(inputLog(host).slice(revoked).filter((line) => line !== 'release'), [], 'no input may pass without permission');
  await ui.evaluate('document.querySelector("#clients input[type=checkbox]").click()');

  // The frame rate limit applies without reconnecting.
  await choose(ui, 'fps', '15');
  await sleep(4500);
  const limited = await clientLine();
  console.log(limited);
  assert.match(limited, /・1[0-7] fps/);
  assert.equal(await client.evaluate('peers.length'), 1);
  await choose(ui, 'fps', '60');

  // 4:2:0 and 4:2:2 average neighbouring colours, which proves that the choice has an effect.
  for (const chroma of ['420', '422']) {
    const count = await client.evaluate('peers.length');
    await choose(client, 'chroma', chroma);
    await until(`chroma ${chroma}`, async () => (await client.evaluate('peers.length')) > count && drawn('2000x1200'));
    await until(`blended ${chroma} stripes`, async () => {
      const { contrast } = await client.evaluate(PIXELS);
      if (contrast > 150) throw new Error(`contrast ${contrast}`);
      return true;
    });
  }

  // Another monitor, chosen from the toolbar.
  await choose(client, 'monitor-switch', 'mock-2');
  await drawn('1200x1600');
  await until('host shows the monitor', async () => /テスト画面 2/.test(await clientLine()));

  // Switching to video and back on a live connection.
  await choose(client, 'method', 'video');
  await until('video method', () => client.evaluate('!document.body.classList.contains("tiles") && document.getElementById("screen").videoWidth === 1200'));
  await choose(client, 'method', 'tiles');
  await drawn('1200x1600');

  // A virtual display of this screen's size (1000×600 CSS pixels at 2× here), shown like a monitor.
  const screen = await client.evaluate('[screen.width * devicePixelRatio, screen.height * devicePixelRatio]');
  assert.ok([...(await client.evaluate(`[...document.getElementById('monitor-switch').options].map((o) => o.value)`))].includes('virtual'));
  await choose(client, 'monitor-switch', 'virtual');
  await until('virtual display added', () => host.log.includes(`[displays] add 0 ${screen[0]}x${screen[1]}`));
  await drawn(`${screen[0]}x${screen[1]}`);
  await until('host shows the virtual display', async () => /仮想ディスプレイ（この端末）.*仮想ディスプレイあり/.test(await clientLine()));
  await choose(client, 'monitor-switch', 'mock-2');
  await drawn('1200x1600');
  await until('virtual display removed', () => host.log.includes('[displays] remove 0'));

  // Coming back later: the key proves the client, so there is no new approval.
  const approvals = () => host.log.split('\n').filter((line) => line.startsWith('approved ')).length;
  assert.equal(approvals(), 1);
  assert.match(await client.evaluate('localStorage.getItem("key")'), /^[0-9a-f]{64}$/);
  await client.send('Page.navigate', { url });
  await until('page reloaded', () => client.evaluate('Boolean(document.getElementById("start")) && document.readyState === "complete"'));
  await tap(client);
  await drawn('1200x1600');
  assert.equal(approvals(), 1, 'a returning client must not be approved again');

  // All monitors, placed as on the desktop: 2000x1200 and 1200x1600 side by side.
  await choose(client, 'chroma', '444'); // left at 4:2:2 above
  await choose(client, 'monitor-switch', 'all');
  await drawn('3200x1600');
  await until('both monitors sharp', async () => {
    const contrast = await client.evaluate(`[100, 2100].map((x) => { const d = document.getElementById('tiles').getContext('2d').getImageData(x, 100, 2, 1).data; return Math.abs(d[0] - d[4]) + Math.abs(d[2] - d[6]); })`);
    if (contrast.some((value) => value < 380)) throw new Error(`contrast ${contrast}`);
    return true;
  });
  // 3200x1600 in 1000x600 CSS pixels: scale 0.3125, 50 pixels of border above and below.
  await until('control allowed', () => client.evaluate('document.body.classList.contains("control")'));
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 750, y: 50 + 100 * 0.3125 });
  await until('pointer on the second monitor', () => inputLog(host).includes('move 2400 100'));
  void dataDirectory;
}, { https: true });
