// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Without the virtual display driver (--mock-no-driver): the virtual display is
// still offered, and choosing it, or the seamless mode, tells what is missing
// without ending the connection. See run.js for how to start it.
import assert from 'node:assert/strict';
import { openChrome, runScenario, tap, until } from './harness.js';

const choose = (page, id, value) =>
  page.evaluate(`(() => { const s = document.getElementById('${id}'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);

await runScenario(async ({ host, ui, url }) => {
  await until('host window says why', async () => /ドライバーがインストールされていません.*npm run driver:install/.test(await ui.evaluate('document.getElementById("displays").textContent')));

  const client = await openChrome('client', url, ['--headless=new', '--window-size=1200,800', '--disable-popup-blocking']);
  await choose(client, 'method', 'tiles');
  await tap(client);
  await until('streaming', () => client.evaluate('document.body.classList.contains("streaming")'));
  const label = await client.evaluate(`[...document.getElementById('monitor-switch').options].find((o) => o.value === 'virtual')?.textContent`);
  assert.match(label, /この端末用の仮想ディスプレイを追加（要ドライバー）/);

  await choose(client, 'monitor-switch', 'virtual');
  const notice = await until('notice shown', async () => {
    const state = await client.evaluate(`[document.getElementById('notice').hidden, document.getElementById('notice-text').textContent]`);
    if (!state[0]) return state[1];
    throw new Error(JSON.stringify(state));
  });
  console.log('notice:', notice);
  assert.match(notice, /ドライバーがインストールされていません.*npm run driver:install.*メインのディスプレイを表示しています/);
  assert.ok(await client.evaluate('document.body.classList.contains("streaming")'), 'still connected');
  assert.equal(await client.evaluate(`document.getElementById('monitor-switch').value`), 'mock-1', 'showing the primary monitor');

  // The seamless mode goes on, with the reason in its list of windows.
  await choose(client, 'monitor-switch', 'windows');
  const windowsNotice = await until('seamless notice shown', async () => {
    const state = await client.evaluate(`[document.body.classList.contains('seamless'), document.getElementById('windows-notice').hidden, document.getElementById('windows-notice').textContent]`);
    if (state[0] && !state[1]) return state[2];
    throw new Error(JSON.stringify(state));
  });
  console.log('seamless notice:', windowsNotice);
  assert.match(windowsNotice, /位置を合わせるには.*npm run driver:install.*別々/);
  assert.equal(await client.evaluate(`document.getElementById('notice').hidden`), true, 'the earlier notice is gone');
  assert.ok(!host.log.includes('[displays] add'));
}, { hostArgs: ['--mock-no-driver'] });
