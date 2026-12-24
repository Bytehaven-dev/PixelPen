import type { Color, Pixels, Rect } from "../types";
import { BoundsAccumulator, intersectRects } from "./geometry";

export type PixelEdit = { pixels: Pixels; dirty: Rect | null };

export function checkSize(width: number, height: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || !Number.isSafeInteger(width * height * 4)) {
    throw new RangeError("Raster dimensions must be positive integers.");
  }
}

export function checkPixels(pixels: Pixels, width: number, height: number) {
  checkSize(width, height);
  if (pixels.length !== width * height * 4) {
    throw new RangeError("The RGBA buffer length does not match the raster dimensions.");
  }
}

export function readColor(pixels: Pixels, index: number): Color {
  const offset = index * 4;
  return [pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]];
}

export function pixelWords(pixels: Pixels): Uint32Array<ArrayBuffer> {
  const aligned = pixels.byteOffset % 4 === 0 ? pixels : pixels.slice();
  return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.length / 4);
}

/** Tight canvas-space rectangle of final byte changes, optionally limited to known candidates. */
export function changedBounds(
  before: Pixels, after: Pixels, width: number, height: number, candidates?: Rect,
): Rect | null {
  checkPixels(before, width, height);
  checkPixels(after, width, height);
  if (before === after) return null;
  const canvas = { x: 0, y: 0, w: width, h: height };
  const range = candidates ? intersectRects(canvas, candidates) : canvas;
  const oldWords = pixelWords(before);
  const newWords = pixelWords(after);
  const changed = new BoundsAccumulator();
  for (let y = range.y; y < range.y + range.h; y++) {
    const row = y * width;
    for (let x = range.x; x < range.x + range.w; x++) {
      if (oldWords[row + x] !== newWords[row + x]) changed.add(x, y);
    }
  }
  return changed.rect;
}

/** A private working copy per operation, allocated upon the first write. */
export class PixelEditor {
  private output?: Pixels;
  private readonly touched = new BoundsAccumulator();

  private readonly source: Pixels;
  private readonly width: number;
  private readonly height: number;

  constructor(source: Pixels, width: number, height: number) {
    checkPixels(source, width, height);
    this.source = source;
    this.width = width;
    this.height = height;
  }

  get pixels(): Pixels {
    return this.output ?? this.source;
  }

  write(index: number, [r, g, b, a]: Color, alphaLock = false) {
    const offset = index * 4;
    const current = this.pixels;
    if (alphaLock) {
      a = current[offset + 3];
      if (a === 0) return;
    }
    if (r === current[offset] && g === current[offset + 1] &&
      b === current[offset + 2] && a === current[offset + 3]) return;
    this.output ??= this.source.slice();
    this.output[offset] = r;
    this.output[offset + 1] = g;
    this.output[offset + 2] = b;
    this.output[offset + 3] = a;
    this.touched.add(index % this.width, Math.floor(index / this.width));
    return true;
  }

  finish(): PixelEdit {
    const touched = this.touched.rect;
    if (!this.output || !touched) return { pixels: this.source, dirty: null };
    const dirty = changedBounds(this.source, this.output, this.width, this.height, touched);
    return { pixels: dirty ? this.output : this.source, dirty };
  }
}
