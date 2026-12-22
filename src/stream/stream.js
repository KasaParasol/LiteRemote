// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const MAX_START_KBPS = 8_000;
const STATS_INTERVAL_MS = 2000;
const VIDEO_CODECS = ['video/H264', 'video/VP9', 'video/VP8']; // H.264 first: hardware on both ends
const MAX_ENCODED_PIXELS = 3840 * 2160; // what hardware encoders reliably take
const CLIPBOARD_CHUNK = 32_000; // characters; keeps every message well below the data channel limit

let connection;
let remoteReady;
let capture; // { track, size, hz }, only for video
let tiles;   // { size, sentAt: Map(batch -> time), delays }, only for changed rectangles
let senders; // { video, audio }
let limits;  // see src/main/settings.js
let control; // data channel for input from the client, and the key and clipboard for it
let clipboard = null; // newest host clipboard text not yet delivered

// Sender parameters and descriptions must not be changed concurrently.
let queue = Promise.resolve();
function enqueue(task) {
  queue = queue.then(task).catch((error) => console.error(error));
  return queue;
}

host.onClipboard((text) => {
  clipboard = text;
  sendClipboard();
});

host.onSettings((next) => {
  limits = next;
  if (senders) enqueue(applyLimits);
});

// Called by the main process.
async function start({ width, height, hz, audio, method, key, limits: initial }) {
  limits ??= initial; // a change may already have arrived
  // Without a size Chromium scales the capture down to the size of the host's own screen.
  const size = { width: { ideal: width, max: width }, height: { ideal: height, max: height } };
  const isVideo = method === 'video';
  const stream = (isVideo || audio) && await navigator.mediaDevices.getDisplayMedia({
    video: { ...size, frameRate: { ideal: hz, max: hz } },
    audio: audio && { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
  });
  const [video] = stream ? stream.getVideoTracks() : [];
  const [sound] = stream ? stream.getAudioTracks() : [];

  connection = new RTCPeerConnection();
  const answered = new Promise((resolve) => (remoteReady = resolve));
  host.onSignal((message) => onSignal(message, answered));
  connection.onicecandidate = ({ candidate }) => {
    if (candidate) host.signal({ type: 'ice', candidate: candidate.toJSON() });
  };
  connection.onconnectionstatechange = () => {
    if (connection.connectionState === 'failed') host.ended();
  };

  openControlChannel(key);
  senders = {};
  if (isVideo) {
    video.contentHint = 'motion'; // full frame rate; "detail" would cap it
    video.onended = () => host.ended();
    const transceiver = connection.addTransceiver(video, { direction: 'sendonly', streams: [stream] });
    preferCodecs(transceiver);
    capture = { track: video, size, hz };
    senders.video = transceiver.sender;
  } else {
    video?.stop(); // only the sound was wanted
    tiles = { size: { width, height }, sentAt: new Map(), delays: [] };
    openTileChannels();
  }
  if (sound) senders.audio = connection.addTransceiver(sound, { direction: 'sendonly', streams: [stream] }).sender;

  await connection.setLocalDescription();
  await enqueue(applyLimits);
  host.signal({ type: 'offer', sdp: connection.localDescription.sdp, tiles: tiles?.size });
  setInterval(reportStats, STATS_INTERVAL_MS);
}

/** Input from the client goes to the main process, which checks and injects it. */
function openControlChannel(key) {
  control = connection.createDataChannel('input');
  control.onopen = () => {
    // Only this encrypted connection carries the key, never the signaling.
    control.send(JSON.stringify({ type: 'key', key }));
    sendClipboard();
  };
  control.onmessage = ({ data }) => host.input(data);
}

function sendClipboard() {
  if (clipboard === null || control?.readyState !== 'open') return;
  const text = clipboard;
  clipboard = null;
  for (let i = 0; i === 0 || i < text.length; i += CLIPBOARD_CHUNK) {
    control.send(JSON.stringify({ type: 'clipboard', text: text.slice(i, i + CLIPBOARD_CHUNK), more: i + CLIPBOARD_CHUNK < text.length }));
  }
}

/** Passes tilecast's messages on to the client, and the client's acknowledgements back. */
function openTileChannels() {
  const reliable = connection.createDataChannel('tiles');
  const lossy = connection.createDataChannel('pointer', { ordered: false, maxRetransmits: 0 });
  reliable.binaryType = 'arraybuffer';
  reliable.onopen = () => host.tilesOpen();
  reliable.onclose = () => host.ended();
  reliable.onmessage = ({ data }) => {
    const batch = new DataView(data).getUint32(0, true);
    host.acknowledge(batch);
    tiles.delays.push(performance.now() - tiles.sentAt.get(batch));
    tiles.sentAt.delete(batch);
  };
  host.onTiles((messages) => {
    for (const message of messages) {
      const channel = message[0] === 4 ? lossy : reliable; // 4: pointer position
      if (channel.readyState === 'open') channel.send(message);
      if (message[0] === 2) tiles.sentAt.set(new DataView(message.buffer, message.byteOffset).getUint32(2, true), performance.now());
    }
  });
}

async function applyLimits() {
  if (senders.video) await applyVideoLimits();
  if (senders.audio) {
    const audio = senders.audio.getParameters();
    audio.encodings[0].maxBitrate = limits.audio.maxKbps * 1000;
    await senders.audio.setParameters(audio);
  }
}

async function applyVideoLimits() {
  const fps = Math.min(limits.fps, capture.hz);
  await capture.track.applyConstraints({ ...capture.size, frameRate: { ideal: fps, max: fps } });

  const { width, height } = capture.size;
  const fit = Math.sqrt((width.max * height.max) / MAX_ENCODED_PIXELS);
  const video = senders.video.getParameters();
  video.degradationPreference = 'maintain-resolution'; // text has to stay readable
  Object.assign(video.encodings[0], {
    maxBitrate: limits.video.maxKbps * 1000,
    scaleResolutionDownBy: Math.max(1, fit, 1 / limits.video.scale),
    maxFramerate: fps,
    networkPriority: 'high',
    priority: 'high',
  });
  await senders.video.setParameters(video);
}

async function onSignal(message, answered) {
  if (message.type === 'answer') {
    await enqueue(() => connection.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(message.sdp) }));
    remoteReady();
  } else if (message.type === 'ice') {
    // Browsers hide their LAN address behind an mDNS name, which the host cannot resolve.
    // The connection does not need it: the client reaches the host's address, and the
    // host learns the client's from that.
    if (/ [0-9a-f-]+\.local /i.test(message.candidate?.candidate ?? '')) return;
    await answered;
    await connection.addIceCandidate(message.candidate);
  } else if (message.type === 'stats' && Number.isFinite(message.waitMs)) {
    clientWaitMs = message.waitMs;
  }
}

function preferCodecs(transceiver) {
  const rank = ({ mimeType }) => {
    const index = VIDEO_CODECS.indexOf(mimeType);
    return index < 0 ? VIDEO_CODECS.length : index;
  };
  const { codecs } = RTCRtpSender.getCapabilities('video');
  transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
}

// Without this Chromium starts at 300 kbit/s and the desktop is a blur for seconds.
// Starting too high instead fills the queues of a slow network and causes lag.
function withStartBitrate(sdp) {
  const startKbps = Math.min(MAX_START_KBPS, Math.round(limits.video.maxKbps / 4));
  const [head, ...media] = sdp.split(/(?=^m=)/m);
  return [head, ...media.map((section) => {
    if (!section.startsWith('m=video')) return section;
    const payload = section.split(/\s+/, 4)[3];
    const fmtp = new RegExp(`^(a=fmtp:${payload} .*?)\\r?$`, 'm');
    const setting = `x-google-start-bitrate=${startKbps}`;
    return fmtp.test(section) ? section.replace(fmtp, `$1;${setting}\r`) : `${section}a=fmtp:${payload} ${setting}\r\n`;
  })].join('');
}

let clientWaitMs;
let previous = { bytes: 0, time: performance.now() };

async function reportStats() {
  if (connection.connectionState !== 'connected') return;
  const reports = [...(await connection.getStats()).values()];
  const video = reports.find(({ type, kind }) => type === 'outbound-rtp' && kind === 'video');
  const route = reports.find(({ type, nominated, state }) => type === 'candidate-pair' && nominated && state === 'succeeded');
  if (!route || (capture && !video)) return;

  const now = { bytes: route.bytesSent, time: performance.now() };
  const elapsed = now.time - previous.time;
  const common = {
    mbps: ((now.bytes - previous.bytes) * 8) / elapsed / 1000,
    rttMs: Math.round(route.currentRoundTripTime * 1000),
  };
  previous = now;
  if (tiles) {
    const { delays } = tiles;
    tiles.delays = [];
    return host.stats({
      ...common,
      ...tiles.size,
      method: 'tiles',
      fps: Math.round((1000 * delays.length) / elapsed),
      delayMs: delays.length > 0 ? Math.round(delays.reduce((sum, delay) => sum + delay) / delays.length) : undefined,
    });
  }
  host.stats({
    ...common,
    method: 'video',
    encoder: video.encoderImplementation,
    gpu: video.powerEfficientEncoder === true,
    waitMs: clientWaitMs,
    width: video.frameWidth,
    height: video.frameHeight,
    fps: Math.round(video.framesPerSecond ?? 0),
    limitedBy: video.qualityLimitationReason, // none, bandwidth, cpu or other
  });
}
