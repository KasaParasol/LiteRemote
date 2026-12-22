// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const TILE = 1;
const END = 2;
const POINTER_SHAPE = 3;
const POINTER = 4;
const MOVE = 5;
const SIZE = 6;
const TILE_HEADER = 14;
const SHAPE_HEADER = 10;
const MAX_CURSOR = 128; // browsers ignore larger cursor images

/**
 * Draws what arrives over the data channels. Message format: native/tilecast.
 * Each monitor of the view has its own channels and its own place on the canvas.
 * In the seamless mode each window has a view of its own; for menus and the like,
 * drawn over another window, there is no pointer and no surface.
 */
export class TileView {
  #canvas;
  #context;
  #pointer;
  #viewport;
  #surface;
  #parts = [];
  #channels = new Map(); // monitor index -> { pending, drawing, sequence }
  #positions = new Map(); // monitor index -> { x, y, visible, at }: the remote pointer as each monitor reports it
  #position = null; // the one shown: top left of its shape, on the canvas
  #shape = null;    // { width, height, hotX, hotY }
  #cursorScale = 0;
  #active = false;
  #onSize;
  localPointer = false; // a mouse on this device moves the pointer: show it as the local cursor instead

  /**
   * @param {HTMLCanvasElement} canvas the picture
   * @param {HTMLCanvasElement?} pointer the remote mouse pointer, drawn over the picture
   * @param {import('./viewport.js').Viewport?} viewport
   * @param {HTMLElement?} surface takes the local cursor
   * @param {{ onSize?(width: number, height: number): void }} hooks onSize: the capture has a new size
   */
  constructor(canvas, pointer, viewport, surface, { onSize } = {}) {
    this.#canvas = canvas;
    this.#context = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.#pointer = pointer;
    this.#viewport = viewport;
    this.#surface = surface;
    this.#onSize = onSize;
    viewport?.onChange(() => this.#placePointer());
  }

  /** Prepares for a new connection. An unchanged size keeps the last picture on screen. */
  reset({ width, height, parts }) {
    if (this.#canvas.width !== width || this.#canvas.height !== height) Object.assign(this.#canvas, { width, height });
    this.#parts = parts ?? [{ left: 0, top: 0, width, height }];
    this.#active = true;
    if (this.#pointer) this.#pointer.hidden = true;
    this.#channels.clear();
    this.#positions.clear();
    this.#position = null;
  }

  stop() {
    this.#active = false;
    if (this.#pointer) this.#pointer.hidden = true;
    if (this.#surface) this.#surface.style.cursor = '';
  }

  /** The channels of the monitor at this index of the view; `backlog` holds messages that arrived before. */
  attach(channel, index = 0, backlog = []) {
    channel.binaryType = 'arraybuffer';
    if (!this.#channels.has(index)) this.#channels.set(index, { pending: [], drawing: Promise.resolve(), sequence: 0 });
    for (const data of backlog) this.#receive(new DataView(data), channel, index);
    channel.onmessage = ({ data }) => this.#receive(new DataView(data), channel, index);
  }

  setLocalPointer(local) {
    if (local === this.localPointer) return;
    this.localPointer = local;
    this.#updateCursor();
    this.#placePointer();
  }

  #receive(view, channel, index) {
    const state = this.#channels.get(index);
    const { left = 0, top = 0 } = this.#parts[index] ?? {};
    switch (view.getUint8(0)) {
      case TILE: {
        const image = new Blob([new Uint8Array(view.buffer, TILE_HEADER)], { type: 'image/jpeg' });
        state.pending.push({ x: left + view.getUint16(6, true), y: top + view.getUint16(8, true), bitmap: createImageBitmap(image) });
        break;
      }
      case MOVE: {
        const [sx, sy, width, height, x, y] = [6, 8, 10, 12, 14, 16].map((offset) => view.getUint16(offset, true));
        state.pending.push({ move: { sx: left + sx, sy: top + sy, width, height, x: left + x, y: top + y } });
        break;
      }
      case SIZE: {
        // Only a window's capture changes its size; a monitor's view keeps the size of the offer.
        if (!this.#onSize) break;
        state.pending.push({ size: { width: view.getUint16(2, true), height: view.getUint16(4, true) } });
        break;
      }
      case END: {
        const steps = state.pending;
        state.pending = [];
        const acknowledgement = view.buffer.slice(2, 6);
        state.drawing = state.drawing.then(() => this.#draw(steps)).then(() => {
          // The host sends the next large change only after this.
          if (channel.readyState === 'open') channel.send(acknowledgement);
        });
        break;
      }
      case POINTER_SHAPE: {
        const width = view.getUint16(2, true);
        const height = view.getUint16(4, true);
        this.#shape = { width, height, hotX: view.getUint16(6, true), hotY: view.getUint16(8, true) };
        if (!this.#pointer) break;
        Object.assign(this.#pointer, { width, height });
        if (width && height) this.#pointer.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(view.buffer, SHAPE_HEADER), width, height), 0, 0);
        this.#cursorScale = 0;
        this.#updateCursor();
        break;
      }
      case POINTER: {
        const sequence = view.getUint32(2, true);
        if (sequence <= state.sequence) break; // overtaken on the way
        state.sequence = sequence;
        const visible = view.getUint8(1) !== 0;
        const previous = this.#positions.get(index);
        // A pointer that keeps resting must not take over from the monitor it has moved to.
        const at = visible && !(previous?.visible && previous.x === left + view.getInt16(6, true) && previous.y === top + view.getInt16(8, true)) ? performance.now() : previous?.at ?? 0;
        this.#positions.set(index, { visible, x: left + view.getInt16(6, true), y: top + view.getInt16(8, true), at });
        // Only one monitor has the pointer; the others report it as hidden.
        this.#position = [...this.#positions.values()].filter((p) => p.visible).sort((a, b) => b.at - a.at)[0] ?? { visible: false };
        this.#placePointer();
        break;
      }
    }
  }

  /** Draws a whole batch at once, so that no half-updated picture is visible. Moves come first, in order. */
  async #draw(steps) {
    const bitmaps = await Promise.allSettled(steps.map(({ bitmap }) => bitmap));
    steps.forEach((step, index) => {
      if (step.size) {
        const { width, height } = step.size;
        if (this.#canvas.width !== width || this.#canvas.height !== height) Object.assign(this.#canvas, { width, height });
        this.#onSize(width, height);
        return;
      }
      if (step.move) {
        const { sx, sy, width, height, x, y } = step.move;
        this.#context.drawImage(this.#canvas, sx, sy, width, height, x, y, width, height);
        return;
      }
      const bitmap = bitmaps[index].value;
      if (!bitmap) return;
      this.#context.drawImage(bitmap, step.x, step.y);
      bitmap.close();
    });
  }

  #placePointer() {
    if (!this.#pointer || !this.#viewport) return;
    if (this.localPointer && Math.abs(this.#cursorScale - this.#viewport.scale) > 0.05) this.#updateCursor();
    const position = this.#position;
    this.#pointer.hidden = !this.#active || !position?.visible || this.localPointer;
    if (this.#pointer.hidden) return;
    const { x, y } = this.#viewport.toPage(position.x, position.y);
    this.#pointer.style.transform = `translate(${x}px, ${y}px) scale(${this.#viewport.scale})`;
  }

  /** The remote shape as the local cursor, at the picture's scale, so that a mouse here feels immediate. */
  #updateCursor() {
    if (!this.#surface || !this.#pointer || !this.#viewport) return;
    const shape = this.#shape;
    if (!this.#active || !this.localPointer || !shape?.width) {
      this.#surface.style.cursor = this.#active && this.localPointer ? 'default' : '';
      return;
    }
    const scale = Math.min(this.#viewport.scale, MAX_CURSOR / shape.width, MAX_CURSOR / shape.height);
    this.#cursorScale = this.#viewport.scale;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(shape.width * scale));
    canvas.height = Math.max(1, Math.round(shape.height * scale));
    canvas.getContext('2d').drawImage(this.#pointer, 0, 0, canvas.width, canvas.height);
    const hotX = Math.min(canvas.width - 1, Math.round(shape.hotX * scale));
    const hotY = Math.min(canvas.height - 1, Math.round(shape.hotY * scale));
    this.#surface.style.cursor = `url(${canvas.toDataURL()}) ${hotX} ${hotY}, default`;
  }
}
