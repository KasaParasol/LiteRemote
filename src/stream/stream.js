// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const MAX_START_KBPS = 8_000;
const STATS_INTERVAL_MS = 2000;
const VIDEO_CODECS = ['video/H264', 'video/VP9', 'video/VP8']; // H.264 first: hardware on both ends
const MAX_ENCODED_PIXELS = 3840 * 2160; // what hardware encoders reliably take
const CLIPBOARD_CHUNK = 32_000; // characters; keeps every message well below the data channel limit

let connection;
let remoteReady;
let captures; // [{ track, size, share, sender }] per monitor, only for video
let tiles;    // { size, parts, sentAt: [Map(batch -> time)], delays: [[ms]] }, only for changed rectangles
let audioSender;
let viewSize;
let limits;   // see src/main/settings.js
let control;  // data channel for input from the client, and the key and clipboard for it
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
  if (connection) enqueue(applyLimits);
});

// Called by the main process. `parts` are the monitors of the view, placed within width x height.
async function start({ width, height, parts, hz, audio, method, key, limits: initial }) {
  limits ??= initial; // a change may already have arrived
  viewSize = { width, height };
  const isVideo = method === 'video';
  // One capture per monitor; the main process hands out the sources in this order.
  const streams = [];
  for (let i = 0; i < (isVideo ? parts.length : audio ? 1 : 0); i++) {
    streams.push(await navigator.mediaDevices.getDisplayMedia({
      video: { ...sizeOf(parts[i]), frameRate: { ideal: hz, max: hz } },
      audio: audio && i === 0 && { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
    }));
  }
  const sound = streams[0]?.getAudioTracks()[0];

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
  const total = parts.reduce((sum, part) => sum + part.width * part.height, 0);
  let transceivers = [];
  if (isVideo) {
    captures = streams.map((stream, i) => {
      const [track] = stream.getVideoTracks();
      track.contentHint = 'motion'; // full frame rate; "detail" would cap it
      track.onended = () => host.ended();
      const transceiver = connection.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      preferCodecs(transceiver);
      transceivers.push(transceiver);
      // Bigger monitors get a bigger part of the bit rate.
      return { track, size: sizeOf(parts[i]), hz, share: (parts[i].width * parts[i].height) / total, sender: transceiver.sender };
    });
  } else {
    for (const stream of streams) for (const track of stream.getVideoTracks()) track.stop(); // only the sound was wanted
    tiles = { size: { width, height }, parts, sentAt: parts.map(() => new Map()), delays: parts.map(() => []) };
    parts.forEach((_part, index) => openTileChannels(index));
  }
  if (sound) audioSender = connection.addTransceiver(sound, { direction: 'sendonly', streams: [streams[0]] }).sender;

  await connection.setLocalDescription();
  await enqueue(applyLimits);
  host.signal({
    type: 'offer',
    sdp: connection.localDescription.sdp,
    tiles: tiles && { width, height, parts },
    // Which video track shows which monitor.
    video: isVideo ? { width, height, parts: parts.map((part, i) => ({ ...part, mid: transceivers[i].mid })) } : undefined,
  });
  setInterval(reportStats, STATS_INTERVAL_MS);
}

// Without a size Chromium scales the capture down to the size of the host's own screen.
const sizeOf = ({ width, height }) => ({ width: { ideal: width, max: width }, height: { ideal: height, max: height } });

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

/** Passes one monitor's tilecast messages on to the client, and the client's acknowledgements back. */
const tileChannels = [];
function openTileChannels(index) {
  const reliable = connection.createDataChannel(`tiles-${index}`);
  const lossy = connection.createDataChannel(`pointer-${index}`, { ordered: false, maxRetransmits: 0 });
  tileChannels[index] = { reliable, lossy };
  reliable.binaryType = 'arraybuffer';
  reliable.onopen = () => host.tilesOpen(index);
  reliable.onclose = () => host.ended();
  reliable.onmessage = ({ data }) => {
    const batch = new DataView(data).getUint32(0, true);
    host.acknowledge(index, batch);
    tiles.delays[index].push(performance.now() - tiles.sentAt[index].get(batch));
    tiles.sentAt[index].delete(batch);
  };
}

host.onTiles((index, messages) => {
  const { reliable, lossy } = tileChannels[index] ?? {};
  if (!reliable) return;
  for (const message of messages) {
    const channel = message[0] === 4 ? lossy : reliable; // 4: pointer position
    if (channel.readyState === 'open') channel.send(message);
    if (message[0] === 2) tiles.sentAt[index].set(new DataView(message.buffer, message.byteOffset).getUint32(2, true), performance.now());
  }
});

async function applyLimits() {
  for (const capture of captures ?? []) await applyVideoLimits(capture);
  if (audioSender) {
    const audio = audioSender.getParameters();
    audio.encodings[0].maxBitrate = limits.audio.maxKbps * 1000;
    await audioSender.setParameters(audio);
  }
}

async function applyVideoLimits({ track, size, hz, share, sender }) {
  const fps = Math.min(limits.fps, hz);
  await track.applyConstraints({ ...size, frameRate: { ideal: fps, max: fps } });

  const fit = Math.sqrt((size.width.max * size.height.max) / MAX_ENCODED_PIXELS);
  const video = sender.getParameters();
  video.degradationPreference = 'maintain-resolution'; // text has to stay readable
  Object.assign(video.encodings[0], {
    maxBitrate: Math.round(limits.video.maxKbps * 1000 * share),
    scaleResolutionDownBy: Math.max(1, fit, 1 / limits.video.scale),
    maxFramerate: fps,
    networkPriority: 'high',
    priority: 'high',
  });
  await sender.setParameters(video);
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
  const videos = reports.filter(({ type, kind }) => type === 'outbound-rtp' && kind === 'video');
  const route = reports.find(({ type, nominated, state }) => type === 'candidate-pair' && nominated && state === 'succeeded');
  if (!route || (captures && videos.length === 0)) return;

  const now = { bytes: route.bytesSent, time: performance.now() };
  const elapsed = now.time - previous.time;
  const common = {
    mbps: ((now.bytes - previous.bytes) * 8) / elapsed / 1000,
    rttMs: Math.round(route.currentRoundTripTime * 1000),
  };
  previous = now;
  if (tiles) {
    const delays = tiles.delays.flat();
    const busiest = Math.max(...tiles.delays.map((list) => list.length));
    tiles.delays = tiles.delays.map(() => []);
    return host.stats({
      ...common,
      ...tiles.size,
      method: 'tiles',
      fps: Math.round((1000 * busiest) / elapsed),
      delayMs: delays.length > 0 ? Math.round(delays.reduce((sum, delay) => sum + delay) / delays.length) : undefined,
    });
  }
  const [first] = videos;
  // Several monitors: the size of the whole view as sent, at the first monitor's scale.
  const scale = first.frameWidth / captures[0].size.width.max || 1;
  host.stats({
    ...common,
    method: 'video',
    encoder: first.encoderImplementation,
    gpu: videos.every((video) => video.powerEfficientEncoder === true),
    waitMs: clientWaitMs,
    width: videos.length === 1 ? first.frameWidth : Math.round(viewSize.width * scale),
    height: videos.length === 1 ? first.frameHeight : Math.round(viewSize.height * scale),
    fps: Math.round(Math.max(...videos.map((video) => video.framesPerSecond ?? 0))),
    limitedBy: videos.map((video) => video.qualityLimitationReason).find((reason) => reason !== 'none') ?? 'none',
  });
}
