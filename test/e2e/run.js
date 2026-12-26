// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// End-to-end checks: start the host, open the client page in a real Chrome, tap the
// button and verify what arrives. Takes about two minutes.
//
//   node test/e2e/run.js   test pictures instead of the desktop; input is logged, not injected
import { spawn } from 'node:child_process';
import path from 'node:path';

const options = process.argv.slice(2);

function run(name) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, `${name}.js`), ...options], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
    child.on('exit', (code) => {
      console.log(`===== ${name}: ${code === 0 ? 'passed' : 'FAILED'}\n${output}`);
      resolve(code === 0);
    });
  });
}

// One after the other: software encoding in one would starve the frame rate of the other.
const results = [await run('video'), await run('tiles'), await run('seamless'), await run('no-driver')];
const passed = results.every(Boolean);
console.log(passed ? 'E2E OK' : 'E2E FAILED');
process.exit(passed ? 0 : 1);
