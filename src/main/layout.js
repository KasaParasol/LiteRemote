// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// What a client can look at: one of the host's monitors, or all of them as they
// are arranged on the desktop. Either way it is a "view":
//   { id, name, x, y, width, height, parts: [{ ...monitor, left, top }] }
// x, y, width and height enclose the parts on the desktop (physical pixels);
// left and top place each part within that rectangle. Input positions are
// fractions of the whole rectangle.
//
// A client may also get a virtual display of its own screen's size (see
// virtual-displays.js): the VIRTUAL choice is a view of that one display, once it
// has been plugged in. The display is not among the monitors given here.
//
// The seamless mode (see seamless.js) is a view as well, without parts: its
// rectangle is the whole desktop, and the windows to show come and go. With a
// virtual display, `display` is its rectangle: the windows are moved onto it and
// placed on the client's screen as they are on it.

export const ALL = 'all';
export const SEAMLESS = 'windows';
export const VIRTUAL = 'virtual';
const SEAMLESS_NAME = '[実験段階] ウィンドウごと（シームレス）';
const VIRTUAL_NAME = 'この端末用の仮想ディスプレイを追加';
const VIRTUAL_UNAVAILABLE_NAME = 'この端末用の仮想ディスプレイを追加（要ドライバー）';

/**
 * The choices to offer, with "all" first when there is more than one monitor, then
 * the virtual display of `virtual` size ({ width, height, available }), and the
 * seamless mode last. A virtual display that is not available (no driver) is
 * offered all the same, so that choosing it can tell what is missing.
 */
export function choices(monitors, { seamless = false, virtual = null } = {}) {
  const list = monitors.map(({ id, name, width, height, primary }) => ({ id, name, width, height, primary }));
  const extra = [
    ...(virtual ? [{ id: VIRTUAL, name: virtual.available === false ? VIRTUAL_UNAVAILABLE_NAME : VIRTUAL_NAME, width: virtual.width, height: virtual.height, primary: false }] : []),
    ...(seamless && monitors.length > 0 ? [{ id: SEAMLESS, name: SEAMLESS_NAME, ...size(bounds(monitors)), primary: false }] : []),
  ];
  if (monitors.length < 2) return [...list, ...extra];
  const { width, height } = bounds(monitors);
  return [{ id: ALL, name: 'すべてのディスプレイ', width, height, primary: false }, ...list, ...extra];
}

const size = ({ width, height }) => ({ width, height });

/**
 * The view for a choice; an unknown or missing choice means the primary monitor.
 * `own` is the client's virtual display, if it has one.
 */
export function resolve(monitors, id, { seamless = false, own = null } = {}) {
  if (id === VIRTUAL && own) {
    return { ...resolve([own], own.id), id: VIRTUAL, name: '仮想ディスプレイ（この端末）' };
  }
  if (monitors.length === 0) return null;
  if (id === SEAMLESS && seamless) {
    const display = own ? { x: own.x, y: own.y, width: own.width, height: own.height } : null;
    // The pointer may go anywhere on the desktop, the virtual display included.
    return { id: SEAMLESS, name: SEAMLESS_NAME, seamless: true, ...bounds(own ? [...monitors, own] : monitors), parts: [], display };
  }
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
