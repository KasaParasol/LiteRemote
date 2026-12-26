// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// The seamless mode: instead of whole displays, a client sees single windows,
// each in a browser window of its own.
//
// A window, as winwatch reports it (front to back):
//   { id, pid, kind: 'app' | 'overlay', owner, title, x, y, width, height, minimized, maximized }
// "app" windows are the ones to choose from; dialogs owned by a chosen window come
// along. "overlay" windows (menus, drop-down lists, tooltips) are drawn inside the
// browser window of an app window of the same process.

export const MAX_WINDOWS = 16; // each is a capture and an encoder on the host

/**
 * The windows to capture for a client that chose `chosen` (a Set of ids), front
 * to back, with `parent` set for overlays.
 */
export function captured(windows, chosen) {
  const shown = windows.filter(({ kind, id, owner, minimized }) => kind === 'app' && (chosen.has(id) || (owner && chosen.has(owner))) && !minimized);
  const minimized = windows.filter(({ kind, id, minimized }) => kind === 'app' && minimized && chosen.has(id));
  const result = [];
  for (const window of windows) {
    if (window.kind === 'app') {
      if (shown.includes(window) || minimized.includes(window)) result.push(window);
      continue;
    }
    const parent = parentOf(window, shown);
    if (parent) result.push({ ...window, parent: parent.id });
  }
  // Too many: the app windows first, front to back.
  return result.length <= MAX_WINDOWS ? result : [...result.filter((w) => w.kind === 'app'), ...result.filter((w) => w.kind !== 'app')].slice(0, MAX_WINDOWS);
}

/** The app window an overlay is drawn in: the one of its process it covers most, else the frontmost one of its process. */
export function parentOf(overlay, apps) {
  if (overlay.minimized) return null;
  const candidates = apps.filter(({ pid }) => pid === overlay.pid);
  let best = null;
  let bestArea = 0;
  for (const app of candidates) {
    const area = overlap(app, overlay);
    if (area > bestArea) [best, bestArea] = [app, area];
  }
  return best ?? candidates[0] ?? null;
}

/** Whether two rectangles share any area. */
export const overlaps = (a, b) => overlap(a, b) > 0;

function overlap(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Whether a change of the window means a new capture size. */
export const resized = (a, b) => a.width !== b.width || a.height !== b.height;

/**
 * Turns a position within a window (fractions of its frame, which may lie outside
 * it for overlays drawn beyond its edges) into fractions of the desktop.
 */
export function toDesktop(window, desktop, fx, fy) {
  const finite = (value) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 16;
  if (!finite(fx) || !finite(fy) || !desktop.width || !desktop.height) return null;
  const clamp = (value) => Math.min(1, Math.max(0, value));
  return [
    clamp((window.x + fx * window.width - desktop.x) / desktop.width),
    clamp((window.y + fy * window.height - desktop.y) / desktop.height),
  ];
}

/** What a client is told: every app window to choose from, and the overlays it sees. */
export function describe(windows, capturedList, chosen) {
  const capturedIds = new Set(capturedList.map(({ id }) => id));
  const parents = new Map(capturedList.filter(({ parent }) => parent).map(({ id, parent }) => [id, parent]));
  return windows
    .filter(({ kind, id }) => kind === 'app' || capturedIds.has(id))
    .map(({ id, kind, owner, title, x, y, width, height, minimized }) => ({
      id, kind, title, x, y, width, height, minimized,
      owner: owner || null,
      parent: parents.get(id) ?? null,
      chosen: chosen.has(id),
      captured: capturedIds.has(id),
    }));
}

/** Whether a rectangle lies entirely within another. */
export const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

/**
 * Where to put a window on the client's virtual display `display`, or null if it
 * is there already. It keeps its place relative to the monitor it is on and its
 * size, as far as it fits; a maximized window is maximized there.
 * Returns { x, y, width, height, maximized }.
 */
export function relocation(window, monitors, display) {
  if (window.minimized || inside(window, display)) return null;
  if (window.maximized) return { ...rect(display), maximized: true };
  const home = monitors.reduce((best, monitor) => (overlap(monitor, window) > overlap(best, window) ? monitor : best), monitors[0] ?? display);
  const width = Math.min(window.width, display.width);
  const height = Math.min(window.height, display.height);
  const clamp = (value, max) => Math.min(Math.max(0, value), max);
  return {
    x: display.x + clamp(window.x - home.x, display.width - width),
    y: display.y + clamp(window.y - home.y, display.height - height),
    width,
    height,
    maximized: false,
  };
}

const rect = ({ x, y, width, height }) => ({ x, y, width, height });
