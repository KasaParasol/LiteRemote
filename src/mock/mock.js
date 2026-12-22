// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d');
let frame = 0;

function draw() {
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  context.fillStyle = `hsl(${frame % 360} 60% 30%)`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = 'white';
  context.font = '64px sans-serif';
  context.fillText(`${canvas.width}×${canvas.height}  #${frame}`, 40, 100);
  context.fillRect((frame * 8) % canvas.width, 160, 80, canvas.height - 200);
  frame++;
  requestAnimationFrame(draw);
}
draw();

const audio = new AudioContext();
const tone = new OscillatorNode(audio, { frequency: 440 });
tone.connect(new GainNode(audio, { gain: 0.1 })).connect(audio.destination);
tone.start();
