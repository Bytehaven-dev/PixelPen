import type { Pixels, Rect, SelectionMask } from "../types";
import { BoundsAccumulator, intersectRects, mod } from "../drawing/geometry";
import { changedBounds, checkPixels, checkSize } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { flipRaster, resizeNearest, rotateRasterQuarter, scale2x } from "../selection/rotsprite";
import type { FlipAxis, PixelRaster } from "../selection/rotsprite";

export type CanvasCrop = { width: number; height: number; dx: number; dy: number; cels: Pixels[] };

function checkCels(cels: readonly Pixels[], width: number, height: number) {
  checkSize(width, height);
  for (const pixels of cels) checkPixels(pixels, width, height);
}

function crop(cels: readonly Pixels[], width: number, height: number, bounds: Rect): CanvasCrop {
  const { x, y, w, h } = bounds;
  if (!w || !h || (w === width && h === height)) {
    return { width, height, dx: 0, dy: 0, cels: [...cels] };
  }

  const trimmed = new Map<Pixels, Pixels>();
  const rowBytes = w * 4;
  const result = cels.map((pixels) => {
    const cached = trimmed.get(pixels);
    if (cached) return cached;
    const out = new Uint8ClampedArray(rowBytes * h);
    for (let row = 0; row < h; row++) {
      const from = ((y + row) * width + x) * 4;
      out.set(pixels.subarray(from, from + rowBytes), row * rowBytes);
    }
    trimmed.set(pixels, out);
    return out;
  });
  return { width: w, height: h, dx: 0 - x, dy: 0 - y, cels: result };
}

/** Crop every supplied Cel. Add dx/dy to pixel-space metadata coordinates. */
export function cropCanvas(cels: readonly Pixels[], width: number, height: number, rect: Rect): CanvasCrop {
  checkCels(cels, width, height);
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger) || rect.w < 0 || rect.h < 0) {
    throw new RangeError("Crop requires integer bounds with nonnegative dimensions.");
  }
  return crop(cels, width, height, intersectRects(rect, { x: 0, y: 0, w: width, h: height }));
}

export function cropToSelection(
  cels: readonly Pixels[], width: number, height: number, selection: SelectionMask,
): CanvasCrop {
  const bounds = selection?.bounds ?? { x: 0, y: 0, w: width, h: height };
  return cropCanvas(cels, width, height, bounds);
}

export function autoTrim(cels: readonly Pixels[], width: number, height: number, padding = 0): CanvasCrop {
  checkCels(cels, width, height);
  if (!Number.isSafeInteger(padding) || padding < 0) {
    throw new RangeError("Auto-trim padding must be a nonnegative integer.");
  }
  const content = new BoundsAccumulator();
  for (const pixels of new Set(cels)) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (pixels[(y * width + x) * 4 + 3]) content.add(x, y);
      }
    }
  }
  const occupied = content.rect;
  const canvas = { x: 0, y: 0, w: width, h: height };
  if (!occupied) return crop(cels, width, height, canvas);
  const x = Math.max(0, occupied.x - padding);
  const y = Math.max(0, occupied.y - padding);
  const right = Math.min(width, occupied.x + occupied.w + padding);
  const bottom = Math.min(height, occupied.y + occupied.h + padding);
  return crop(cels, width, height, { x, y, w: right - x, h: bottom - y });
}

export function rotateCanvas(pixels: Pixels, width: number, height: number, clockwiseTurns: number): PixelRaster {
  return rotateRasterQuarter({ pixels, width, height }, clockwiseTurns);
}

export function flipCanvas(pixels: Pixels, width: number, height: number, axis: FlipAxis): PixelRaster {
  return flipRaster({ pixels, width, height }, axis);
}

export function offsetCanvas(pixels: Pixels, width: number, height: number, dx: number, dy: number): PixelEdit {
  checkPixels(pixels, width, height);
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) {
    throw new RangeError("Canvas offsets must be integers.");
  }
  const x = mod(dx, width);
  const y = mod(dy, height);
  if (!x && !y) return { pixels, dirty: null };

  const out = new Uint8ClampedArray(pixels.length);
  const rowBytes = width * 4;
  const shiftBytes = x * 4;
  const cut = rowBytes - shiftBytes;
  for (let row = 0; row < height; row++) {
    const from = row * rowBytes;
    const to = ((row + y) % height) * rowBytes;
    out.set(pixels.subarray(from, from + cut), to + shiftBytes);
    out.set(pixels.subarray(from + cut, from + rowBytes), to);
  }
  const dirty = changedBounds(pixels, out, width, height);
  return { pixels: dirty ? out : pixels, dirty };
}

export function scaleCanvasNearest(
  pixels: Pixels, width: number, height: number, newWidth: number, newHeight: number,
): PixelRaster {
  return resizeNearest({ pixels, width, height }, newWidth, newHeight);
}

export function scaleCanvas2x(pixels: Pixels, width: number, height: number): PixelRaster {
  return scale2x({ pixels, width, height });
}
