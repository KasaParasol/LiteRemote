// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Video method, end to end: size, frame rate, settings, switching monitors and
// reconnecting. See run.js for how to start it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { inputLog, openChrome, resize, runScenario, tap, until } from './harness.js';

const STATS = `(async () => {
  const peer = peers.at(-1);
  const out = { state: peer?.connectionState, video: null, audio: null };
  for (const r of (await peer?.getStats())?.values() ?? []) {
    if (r.type !== 'inbound-rtp') continue;
    out[r.kind] = { bytes: r.bytesReceived, frames: r.framesDecoded, width: r.frameWidth, height: r.frameHeight, dropped: r.framesDropped,
      jitterMs: 1000 * r.jitterBufferDelay / r.jitterBufferEmittedCount, decoder: r.decoderImplementation };
  }
  out.shown = document.body.classList.contains('streaming');
  out.status = document.getElementById('status').textContent;
  return out;
})()`;

const streaming = (client, size) => until(`stream ${size ?? ''}`, async () => {
  const stats = await client.evaluate(STATS);
  if (size && `${stats.video?.width}x${stats.video?.height}` !== size) throw new Error(JSON.stringify(stats));
  if (!(stats.state === 'connected' && stats.shown && stats.video?.frames > 0)) throw new Error(JSON.stringify(stats));
  return stats;
}, 12_000);

await runScenario(async ({ host, ui, url, dataDirectory }) => {
  const client = await openChrome('client', url, ['--headless=new', '--window-size=1200,800']);
  await resize(client, 1000, 500, 2);
  assert.equal(await client.evaluate('peers.length'), 0, 'must wait for the tap');
  await client.evaluate('document.getElementById("method").value = "video"; document.getElementById("method").onchange()');
  await client.evaluate('document.getElementById("audio").click()');
  await tap(client);
  const first = await streaming(client, '2000x1200');
  console.log('first stream', first);
  assert.ok(first.audio, 'audio was requested, so an audio track must be negotiated');
  const id = await client.evaluate('localStorage.getItem("clientId")');

  await sleep(4000); // let the bitrate ramp up
  const a = await client.evaluate(STATS);
  await sleep(5000);
  const b = await client.evaluate(STATS);
  const fps = (b.video.frames - a.video.frames) / 5;
  console.log('animated', { fps, mbps: ((b.video.bytes - a.video.bytes) * 8) / 5e6, ...b.video, audioBytes: b.audio.bytes - a.audio.bytes });
  // The mock usually renders and encodes in software, so only its order of magnitude counts.
  assert.ok(fps > 5, `frame rate too low: ${fps}`);
  assert.ok(b.audio.bytes > a.audio.bytes, 'the test tone must arrive');

  // Input works the same with video: the picture is letterboxed into 1000x500 at 0.4167 CSS pixels per pixel.
  await until('control allowed', () => client.evaluate('document.body.classList.contains("control")'));
  const offset = (1000 - 2000 * (500 / 1200)) / 2;
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: offset + 250, y: 125 });
  await until('pointer moved', () => inputLog(host).includes('move 600 300'));

  // Settings chosen in the host window reach the running stream.
  const choose = (name, value) => ui.evaluate(`(() => { const s = document.querySelector('[name=${name}]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await choose('video', 'minimum');
  await choose('audio', 'low');
  await choose('fps', '15');
  await streaming(client, '1000x600');
  await sleep(2500);
  const c = await client.evaluate(STATS);
  await sleep(4000);
  const d = await client.evaluate(STATS);
  const reduced = {
    fps: (d.video.frames - c.video.frames) / 4,
    mbps: ((d.video.bytes - c.video.bytes) * 8) / 4e6,
    audioKbps: ((d.audio.bytes - c.audio.bytes) * 8) / 4e3,
    shown: await ui.evaluate('document.querySelector("#clients li").innerText'),
  };
  console.log('reduced', reduced);
  assert.ok(reduced.fps > 3 && reduced.fps < 18, 'the frame rate limit must apply');
  assert.ok(reduced.mbps < 2, 'the video bitrate limit must apply');
  assert.ok(reduced.audioKbps < 50, 'the audio bitrate limit must apply');
  assert.match(reduced.shown, /1000×600・.*往復遅延/, 'the host window must show live statistics');
  assert.equal(await client.evaluate('peers.length'), 1, 'changing settings must not reconnect');
  for (const [name, value] of [['video', 'standard'], ['audio', 'standard'], ['fps', '60']]) await choose(name, value);

  // The other monitor.
  await client.evaluate(`(() => { const s = document.getElementById('monitor-switch'); s.value = 'mock-2'; s.dispatchEvent(new Event('change')); })()`);
  await streaming(client, '1200x1600');

  // Leave and return: same id, same registration.
  await client.send('Page.navigate', { url: 'about:blank' });
  await sleep(1000);
  assert.deepEqual(client.dialogs, ['beforeunload'], 'leaving while connected must ask first');
  await client.send('Page.navigate', { url });
  await until('page reloaded', () => client.evaluate('Boolean(document.getElementById("start")) && document.readyState === "complete"'));
  assert.equal(await client.evaluate('localStorage.getItem("clientId")'), id);
  await tap(client);
  await streaming(client, '1200x1600');
  const registered = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'clients.json'), 'utf8'));
  assert.deepEqual(registered.map((entry) => entry.id), [id], 'a returning client must not be registered twice');

  // All monitors: one video per monitor, each at its place.
  await client.evaluate(`(() => { const s = document.getElementById('monitor-switch'); s.value = 'all'; s.dispatchEvent(new Event('change')); })()`);
  const all = await until('two videos', async () => {
    const shown = await client.evaluate(`[...document.querySelectorAll('#stage video')].map((v) => [v.videoWidth, v.videoHeight, v.style.left])`);
    if (shown.length === 2 && shown[0][0] === 2000 && shown[1][0] === 1200 && shown[1][2] === '2000px') return shown;
    throw new Error(JSON.stringify(shown));
  }, 15_000);
  console.log('all monitors', all);
});
