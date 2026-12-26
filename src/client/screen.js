// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

/**
 * The size of this device's screen in CSS pixels, as it is held now.
 *
 * iPhone and iPad report the portrait size whatever the orientation, so the sides
 * are put in the order of the screen's orientation. The CSS media query
 * "orientation" is no use for that: it is about the browser window, which may be
 * narrow on a wide screen, or flat above a phone's on-screen keyboard.
 */
export function screenSize(win = window) {
  const { width, height, orientation } = win.screen;
  let landscape = width > height;
  if (orientation?.type) landscape = orientation.type.startsWith('landscape');
  else if (typeof win.orientation === 'number') landscape = Math.abs(win.orientation) === 90; // iOS before 16.4
  const [short, long] = [Math.min(width, height), Math.max(width, height)];
  return landscape ? { cssWidth: long, cssHeight: short } : { cssWidth: short, cssHeight: long };
}
