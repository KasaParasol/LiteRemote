// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const MAX_ZOOM = 8;

/**
 * Places the remote picture on the page: fitted into the window, optionally
 * zoomed and panned, and converts between page and picture coordinates.
 */
export class Viewport {
  #elements;
  #window;
  #listeners = new Set();
  #width = 0;
  #height = 0;
  #zoom = 1;
  scale = 1;
  left = 0;
  top = 0;

  /**
   * @param {HTMLElement[]} elements shown at the picture's size and moved together
   * @param {Window} win the window they are in (seamless mode: a browser window per host window)
   */
  constructor(elements, win = window) {
    this.#elements = elements;
    this.#window = win;
    win.addEventListener('resize', () => this.layout());
  }

  get width() { return this.#width; }
  get height() { return this.#height; }
  get zoomed() { return this.#zoom > 1.01; }

  onChange(listener) {
    this.#listeners.add(listener);
  }

  /** The picture's size in its own pixels. A new size starts unzoomed. */
  setContent(width, height) {
    if (width === this.#width && height === this.#height) return;
    this.#width = width;
    this.#height = height;
    this.#zoom = 1;
    this.layout();
  }

  reset() {
    this.#zoom = 1;
    this.layout();
  }

  /** Zooms by `factor` around the page point (x, y) and moves the picture by (dx, dy). */
  pinch(x, y, factor, dx = 0, dy = 0) {
    if (!this.#width) return;
    const point = this.toContent(x, y, false);
    this.#zoom = Math.min(MAX_ZOOM, Math.max(1, this.#zoom * factor));
    this.#place();
    this.left = x + dx - point.x * this.scale;
    this.top = y + dy - point.y * this.scale;
    this.#apply();
  }

  layout() {
    if (!this.#width) return;
    const { innerWidth, innerHeight } = this.#window;
    const centerX = (innerWidth / 2 - this.left) / this.scale;
    const centerY = (innerHeight / 2 - this.top) / this.scale;
    this.#place();
    // Keep the middle of what was visible in the middle.
    this.left = innerWidth / 2 - centerX * this.scale;
    this.top = innerHeight / 2 - centerY * this.scale;
    this.#apply();
  }

  /** Picture coordinates of a page point; clamped into the picture unless told otherwise. */
  toContent(x, y, clamp = true) {
    const point = { x: (x - this.left) / this.scale, y: (y - this.top) / this.scale };
    if (!clamp) return point;
    return { x: Math.min(this.#width, Math.max(0, point.x)), y: Math.min(this.#height, Math.max(0, point.y)) };
  }

  toPage(x, y) {
    return { x: this.left + x * this.scale, y: this.top + y * this.scale };
  }

  #place() {
    this.scale = Math.min(this.#window.innerWidth / this.#width, this.#window.innerHeight / this.#height) * this.#zoom;
  }

  /** Centers what is smaller than the window; never leaves a gap where the picture is larger. */
  #apply() {
    const { innerWidth, innerHeight } = this.#window;
    const width = this.#width * this.scale;
    const height = this.#height * this.scale;
    this.left = width <= innerWidth ? (innerWidth - width) / 2 : Math.min(0, Math.max(innerWidth - width, this.left));
    this.top = height <= innerHeight ? (innerHeight - height) / 2 : Math.min(0, Math.max(innerHeight - height, this.top));
    for (const element of this.#elements) {
      element.style.width = `${this.#width}px`;
      element.style.height = `${this.#height}px`;
      element.style.transform = `translate(${this.left}px, ${this.top}px) scale(${this.scale})`;
    }
    for (const listener of this.#listeners) listener();
  }
}
