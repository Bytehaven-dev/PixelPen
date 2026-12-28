import type { Color, Pixels, Point, Rect } from "../types";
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

/** Compare packed RGBA or tile words, including hidden RGB on transparent pixels. */
export function samePixelBuffer(a: Pixels | Uint32Array<ArrayBuffer>, b: Pixels | Uint32Array<ArrayBuffer>) {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  const x = a instanceof Uint32Array ? a : pixelWords(a);
  const y = b instanceof Uint32Array ? b : pixelWords(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

export function visibleBounds(pixels: Pixels, width: number, height: number): Rect | null {
  checkPixels(pixels, width, height);
  const bounds = new BoundsAccumulator();
  for (let i = 0; i < width * height; i++) {
    if (pixels[i * 4 + 3]) bounds.add(i % width, Math.floor(i / width));
  }
  return bounds.rect;
}

/** Clip the shifted image on all four sides and retain the source bytes inside the canvas. */
export function translateRaster(pixels: Pixels, width: number, height: number, offset: Point): Pixels {
  checkPixels(pixels, width, height);
  const x = Math.round(offset.x), y = Math.round(offset.y);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) throw new RangeError("位移必须是有限像素坐标。");
  if (!x && !y) return pixels;
  const moved = new Uint8ClampedArray(pixels.length);
  const clip = intersectRects({ x: 0, y: 0, w: width, h: height }, { x, y, w: width, h: height });
  if (!clip.w || !clip.h) return moved;
  const source = pixelWords(pixels), target = pixelWords(moved);
  for (let row = clip.y; row < clip.y + clip.h; row++) {
    const from = (row - y) * width + clip.x - x;
    target.set(source.subarray(from, from + clip.w), row * width + clip.x);
  }
  return moved;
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

/** Alpha-locked edits can recolor existing ink, but cannot write into invisible pixels. */
export function preservesLockedAlpha(before: Pixels, after: Pixels, width: number, area: Rect): boolean {
  for (let y = area.y; y < area.y + area.h; y++) {
    const start = (y * width + area.x) * 4;
    for (let i = start; i < start + area.w * 4; i += 4) {
      if (before[i + 3] !== after[i + 3]) return false;
      if (!before[i + 3] && (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2])) return false;
    }
  }
  return true;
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

  /** Replace an already clipped, contiguous row of RGBA pixels. finish()
   * still computes exact changed bounds against the original pixels. */
  writeRun(x: number, y: number, source: Pixels, start: number, length: number) {
    if (!length) return;
    this.output ??= this.source.slice();
    this.output.set(source.subarray(start * 4, (start + length) * 4), (y * this.width + x) * 4);
    this.touched.add(x, y);
    this.touched.add(x + length - 1, y);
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
