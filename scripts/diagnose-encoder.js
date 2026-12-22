// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Shows whether Chromium encodes H.264 on the GPU, and under which conditions.
// Streams a test page to itself; the desktop is not captured.
// Run on the Windows desktop:  npm run diagnose:encoder
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VARIANTS = {
  'Chromium default': [],
  'as in the app': ['--disable-features=WebRtcScreenshareSwEncoding'],
};
const CASES = [
  { width: 1280, height: 720, hint: 'motion' },
  { width: 2000, height: 1200, hint: 'motion' },
  { width: 2000, height: 1200, hint: '' },
];

if (process.versions.electron) runInElectron();
else runVariants();

async function runVariants() {
  const { default: electron } = await import('electron');
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-diagnose-'));
  // One after the other, so that they do not compete for the encoder.
  for (const [name, switches] of Object.entries(VARIANTS)) {
    console.log(`== ${name}`);
    await new Promise((resolve) => {
      const child = spawn(electron, [...switches, import.meta.filename, `--work=${work}`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.on('data', (data) => process.stdout.write(data));
      child.on('exit', resolve);
    });
  }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

async function runInElectron() {
  const { app, BrowserWindow, session } = await import('electron');
  const work = process.argv.find((argument) => argument.startsWith('--work=')).slice(7);
  app.setPath('userData', path.join(work, String(process.pid)));
  app.on('child-process-gone', (_event, { type, reason }) => console.log(`process gone: ${type} ${reason}`));
  setTimeout(() => app.exit(1), 40_000);
  app.whenReady().then(async () => {
    const page = path.resolve(import.meta.dirname, '../src/mock/index.html');
    const open = async (options) => {
      const window = new BrowserWindow({ show: false, enableLargerThanScreen: true, ...options });
      await window.loadFile(page);
      return window;
    };
    const picture = await open({ frame: false, width: 2000, height: 1200, webPreferences: { backgroundThrottling: false } });
    picture.setContentSize(2000, 1200); // the constructor clips to the screen
    const capture = session.fromPartition('capture');
    capture.setDisplayMediaRequestHandler((_request, callback) => callback({ video: picture.webContents.mainFrame }));
    const streamer = await open({ webPreferences: { session: capture, backgroundThrottling: false } });
    for (const options of CASES) {
      const result = await streamer.webContents.executeJavaScript(`(${measure})(${JSON.stringify(options)})`, true).catch(String);
      console.log(`${options.width}x${options.height} hint=${options.hint || 'none'}:`, JSON.stringify(result));
    }
    const { gpu_compositing, video_encode } = app.getGPUFeatureStatus();
    console.log('gpu:', JSON.stringify({ gpu_compositing, video_encode }));
    app.exit(0);
  });
}

async function measure({ width, height, hint }) {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: width, max: width }, height: { ideal: height, max: height }, frameRate: 60 } });
  const [track] = stream.getVideoTracks();
  track.contentHint = hint;
  const [from, to] = [new RTCPeerConnection(), new RTCPeerConnection()];
  from.onicecandidate = ({ candidate }) => candidate && to.addIceCandidate(candidate);
  to.onicecandidate = ({ candidate }) => candidate && from.addIceCandidate(candidate);
  const transceiver = from.addTransceiver(track, { direction: 'sendonly' });
  const codecs = RTCRtpSender.getCapabilities('video').codecs.filter(({ mimeType }) => mimeType === 'video/H264');
  transceiver.setCodecPreferences(codecs);
  await from.setLocalDescription();
  await to.setRemoteDescription(from.localDescription);
  await to.setLocalDescription();
  await from.setRemoteDescription(to.localDescription);
  const parameters = transceiver.sender.getParameters();
  parameters.encodings[0].maxBitrate = 12e6;
  parameters.degradationPreference = 'maintain-resolution';
  await transceiver.sender.setParameters(parameters);
  await new Promise((resolve) => setTimeout(resolve, 4000));

  const stats = await from.getStats();
  const sent = [...stats.values()].find(({ type }) => type === 'outbound-rtp');
  from.close();
  to.close();
  track.stop();
  return {
    encoder: sent.encoderImplementation,
    gpu: sent.powerEfficientEncoder,
    size: `${sent.frameWidth}x${sent.frameHeight}`,
    fps: sent.framesPerSecond,
    encodeMs: Math.round((10_000 * sent.totalEncodeTime) / sent.framesEncoded) / 10,
    profile: stats.get(sent.codecId)?.sdpFmtpLine?.match(/profile-level-id=(\w+)/)?.[1],
    available: codecs.map(({ sdpFmtpLine }) => sdpFmtpLine.match(/profile-level-id=(\w+)/)[1]).join(' '),
  };
}
