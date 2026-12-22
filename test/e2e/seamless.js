// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Seamless mode, end to end: host windows in browser windows of their own. The
// mock host has two windows and a third that comes and goes every 20 seconds.
// See run.js for how to start it.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { attach, inputLog, openChrome, runScenario, tap, until } from './harness.js';

const choose = (page, id, value) =>
  page.evaluate(`(() => { const s = document.getElementById('${id}'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);

/** The browser windows that show host windows, by title. */
async function popups(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  return targets.filter(({ type, url }) => type === 'page' && url.endsWith('/window.html')).map(({ title }) => title).sort();
}

/** Whether the picture in a browser window has been drawn: its size, and enough lit pixels. */
const DRAWN = `(() => {
  const canvas = document.querySelector('.picture canvas');
  if (!canvas) return null;
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let lit = 0;
  for (let i = 0; i < data.length; i += 4 * 97) if (data[i] + data[i + 1] + data[i + 2] > 60) lit++;
  return { size: canvas.width + 'x' + canvas.height, lit, title: document.title };
})()`;

await runScenario(async ({ host, url }) => {
  const client = await openChrome('client', url, ['--headless=new', '--window-size=1600,1000', '--disable-popup-blocking']);
  await client.evaluate(`localStorage.setItem('monitor', 'windows'); localStorage.setItem('method', 'tiles'); location.reload()`);
  await until('reloaded', () => client.evaluate('document.readyState === "complete" && document.getElementById("method").value === "tiles"'));
  await tap(client);
  await until('list of windows', () => client.evaluate(`document.body.classList.contains('streaming') && document.body.classList.contains('seamless') && document.querySelectorAll('#windows-list li').length === 2`));
  await sleep(1000);
  assert.deepEqual(await popups(client.port), [], 'windows open before connecting are only listed');

  // Opening one: a browser window that shows its picture.
  await client.evaluate(`[...document.querySelectorAll('#windows-list li')][1].querySelector('button').click()`);
  const popup = await attach('popup', client.port, ({ type, url: address }) => type === 'page' && address.endsWith('/window.html'));
  console.log('drawn', await until('picture in the browser window', async () => {
    const state = await popup.evaluate(DRAWN);
    if (state?.size === '640x480' && state.lit > 100 && state.title === 'テスト ウィンドウ 2') return state;
    throw new Error(JSON.stringify(state));
  }));

  // A click in it: the host window comes to the front, then the click lands in its middle.
  const middle = await popup.evaluate('({ x: innerWidth / 2, y: innerHeight / 2 })');
  for (const type of ['mousePressed', 'mouseReleased']) await popup.send('Input.dispatchMouseEvent', { type, ...middle, button: 'left', clickCount: 1 });
  await until('click injected', () => {
    const log = inputLog(host);
    const activated = log.indexOf('activate 1002');
    const pressed = log.indexOf('button 0 1');
    const moved = log.findIndex((line) => /^move 10(19|20|21) (599|600|601)$/.test(line));
    if (activated >= 0 && moved > activated && pressed > moved) return true;
    throw new Error(log.join(' | '));
  });

  // Positions are independent; sizes follow. The mock host window stays at 700, 360.
  await popup.evaluate('moveTo(screenX + 300, screenY + 100)');
  await sleep(1500);
  assert.ok(!inputLog(host).some((line) => line.startsWith('place ')), 'moving here must not move the host window');
  await popup.evaluate('resizeTo(outerWidth + 100, outerHeight)');
  await until('host window sized', () => inputLog(host).find((line) => /^place 1002 700 360 \d+ 480$/.test(line)) ?? (() => { throw new Error(inputLog(host).join(' | ')); })());

  // A window that opens on the host opens here by itself, and closes with it.
  await until('new window opened', async () => (await popups(client.port)).includes('時々出るウィンドウ'), 30_000);
  await until('new window closed', async () => !(await popups(client.port)).includes('時々出るウィンドウ'), 30_000);

  // The video method in the same browser window.
  await choose(client, 'method', 'video');
  console.log('video', await until('video in the browser window', async () => {
    const size = await popup.evaluate(`(() => { const v = document.querySelector('.picture video'); return v ? v.videoWidth + 'x' + v.videoHeight : null; })()`);
    if (size === '640x480') return size;
    throw new Error(size);
  }, 30_000));

  // Closing the browser window stops showing the host window.
  await popup.evaluate('window.close()');
  await until('closed', async () => (await popups(client.port)).length === 0 && client.evaluate(`!document.querySelector('#windows-list .state')?.textContent`));
});
