// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// What a client can look at: one of the host's monitors, or all of them as they
// are arranged on the desktop. Either way it is a "view":
//   { id, name, x, y, width, height, parts: [{ ...monitor, left, top }] }
// x, y, width and height enclose the parts on the desktop (physical pixels);
// left and top place each part within that rectangle. Input positions are
// fractions of the whole rectangle.
//
// The seamless mode (see seamless.js) is a view as well, without parts: its
// rectangle is the whole desktop, and the windows to show come and go.

export const ALL = 'all';
export const SEAMLESS = 'windows';
const SEAMLESS_NAME = '[実験段階] ウィンドウごと（シームレス）';

/** The choices to offer, with "all" first when there is more than one monitor, and the seamless mode last. */
export function choices(monitors, { seamless = false } = {}) {
  const list = monitors.map(({ id, name, width, height, primary }) => ({ id, name, width, height, primary }));
  const extra = seamless && monitors.length > 0 ? [{ id: SEAMLESS, name: SEAMLESS_NAME, ...size(bounds(monitors)), primary: false }] : [];
  if (monitors.length < 2) return [...list, ...extra];
  const { width, height } = bounds(monitors);
  return [{ id: ALL, name: 'すべてのディスプレイ', width, height, primary: false }, ...list, ...extra];
}

const size = ({ width, height }) => ({ width, height });

/** The view for a choice; an unknown or missing choice means the primary monitor. */
export function resolve(monitors, id, { seamless = false } = {}) {
  if (monitors.length === 0) return null;
  if (id === SEAMLESS && seamless) return { id: SEAMLESS, name: SEAMLESS_NAME, seamless: true, ...bounds(monitors), parts: [] };
  const chosen = id === ALL && monitors.length > 1
    ? monitors
    : [monitors.find((monitor) => monitor.id === id) ?? monitors.find(({ primary }) => primary) ?? monitors[0]];
  const box = bounds(chosen);
  return {
    id: chosen.length > 1 ? ALL : chosen[0].id,
    name: chosen.length > 1 ? 'すべてのディスプレイ' : chosen[0].name,
    ...box,
    // Left to right, then top to bottom, so that the order stays stable.
    parts: [...chosen].sort((a, b) => a.x - b.x || a.y - b.y).map((monitor) => ({ ...monitor, left: monitor.x - box.x, top: monitor.y - box.y })),
  };
}

/** Whether two views show the same pixels at the same places. */
export const sameView = (a, b) => Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);

function bounds(monitors) {
  const x = Math.min(...monitors.map((m) => m.x));
  const y = Math.min(...monitors.map((m) => m.y));
  const width = Math.max(...monitors.map((m) => m.x + m.width)) - x;
  const height = Math.max(...monitors.map((m) => m.y + m.height)) - y;
  return { x, y, width, height };
}
