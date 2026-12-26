// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Converts what a browser reports about its screen into a mode for a virtual
// display (from VirtualMonitor).
//
// A screen, as the client sends it: { width, height, cssWidth, cssHeight }, the
// first two in device pixels.

const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const MAX_LONG_SIDE = 3840;
const MAX_PIXELS = 3840 * 2160;
const REFRESH_HZ = 60;

const even = (value) => Math.max(2, Math.floor(value / 2) * 2); // H.264 needs even sizes

export function isValidScreen(screen) {
  return ['width', 'height', 'cssWidth', 'cssHeight'].every(
    (key) => Number.isFinite(screen?.[key]) && screen[key] >= 100 && screen[key] <= 16384,
  );
}

/** Pixel size of the display: the client's own size, scaled uniformly into the supported range. */
export function displayMode({ width, height }) {
  let scale = Math.min(1, MAX_LONG_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  scale = Math.max(scale, MIN_WIDTH / width, MIN_HEIGHT / height);
  return { width: even(width * scale), height: even(height * scale), hz: REFRESH_HZ };
}

/**
 * Physical size to advertise in the EDID. Windows derives the default scaling
 * from it, so one CSS pixel is declared as 1/96 inch: a phone with a device
 * pixel ratio of 3 then starts out at about 300 % instead of unreadably small.
 */
export function physicalSize({ cssWidth, cssHeight }) {
  const mm = (css) => Math.min(4095, Math.max(10, Math.round((css * 25.4) / 96)));
  return { widthMm: mm(cssWidth), heightMm: mm(cssHeight) };
}

export const sameMode = (a, b) => Boolean(a && b) && a.width === b.width && a.height === b.height && a.hz === b.hz;
