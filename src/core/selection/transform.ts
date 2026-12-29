import type { Color, Pixels, Point, Rect, SelectionMask } from "../types";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { checkPixelPoint, intersectRects } from "../drawing/geometry";
import { checkPixels, PixelEditor, readColor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { normalTransform } from "../normal/encoding";
import { createSelectionMask, isSelected } from "./mask";
import type { ActiveSelection } from "./mask";
import { flipRaster, resizeNearest, rotateNearest, rotateRasterQuarter, rotateRotSprite, tryCheckRotation, tryCheckTransformBudget, trySkewRaster } from "./rotsprite";
import type { FlipAxis, PixelRaster } from "./rotsprite";

export type FloatingSelection = {
  bounds: Rect;
  pixels: Pixels;
  mask: Uint8Array;
  /** Canvas edge coordinates; stable across rotations with different parity. */
  pivot: Point;
  /** Repeated size edits sample the original planes until the next flip, skew or rotation. */
  scaleSource?: PixelRaster;
  /** Keep a single raster across rotation gestures, never a chain of previous previews. */
  rotationSource?: { raster: PixelRaster; degrees: number };
};
export type RotationMethod = "nearest" | "rotsprite";
export type FloatingCommit = PixelEdit & { selection: ActiveSelection };
export type CommitFloatingOptions = { cut?: SelectionMask };

const transparent: Color = [0, 0, 0, 0];

const center = (bounds: Rect): Point => ({ x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 });

export function createFloatingSelection(pixels: Pixels, width: number, height: number, origin: Point): FloatingSelection {
  checkPixelPoint(origin);
  checkPixels(pixels, width, height);
  const bounds = { ...origin, w: width, h: height };
  return { bounds, pixels, mask: new Uint8Array(width * height).fill(1), pivot: center(bounds) };
}

/** Copy active selection bytes without touching the canvas, including partially transparent pixels. */
export function extractFloating(
  pixels: Pixels, width: number, height: number, selection: SelectionMask,
): FloatingSelection | null {
  checkPixels(pixels, width, height);
  if (!selection?.mask.length) return null;
  const bounds = intersectRects(selection.bounds, { x: 0, y: 0, w: width, h: height });
  if (bounds.w === 0 || bounds.h === 0) return null;

  const output = new Uint8ClampedArray(bounds.w * bounds.h * 4);
  const mask = new Uint8Array(bounds.w * bounds.h);
  let occupied = false;
  for (let row = 0; row < bounds.h; row++) {
    const y = bounds.y + row;
    for (let column = 0; column < bounds.w; column++) {
      const x = bounds.x + column;
      if (!isSelected(selection, x, y)) continue;
      const index = row * bounds.w + column;
      mask[index] = 1;
      const from = (y * width + x) * 4;
      output.set(pixels.subarray(from, from + 4), index * 4);
      occupied = true;
    }
  }
  return occupied ? { bounds, pixels: output, mask, pivot: center(bounds) } : null;
}

export function translateFloating(floating: FloatingSelection, dx: number, dy: number): FloatingSelection {
  checkPixelPoint({ x: dx, y: dy });
  return {
    ...floating,
    bounds: { ...floating.bounds, x: floating.bounds.x + dx, y: floating.bounds.y + dy },
    pivot: { x: floating.pivot.x + dx, y: floating.pivot.y + dy },
  };
}

function raster(floating: FloatingSelection): PixelRaster {
  return {
    pixels: floating.pixels,
    mask: floating.mask,
    width: floating.bounds.w,
    height: floating.bounds.h,
  };
}

function replaceRaster(result: PixelRaster, origin: Point, pivot: Point): FloatingSelection {
  if (!result.mask) throw new Error("A floating result requires its coverage plane.");
  return {
    bounds: { ...origin, w: result.width, h: result.height },
    pivot,
    mask: result.mask,
    pixels: result.pixels,
  };
}

function placeRotation(floating: FloatingSelection, result: PixelRaster): FloatingSelection {
  if (floating.pixels === result.pixels) return floating;
  const { pivot } = floating;
  return replaceRaster(result, {
    x: Math.floor(pivot.x - result.width / 2),
    y: Math.floor(pivot.y - result.height / 2),
  }, pivot);
}

export function tryRotateFloatingQuarter(floating: FloatingSelection, turns: number, normalInvertY?: boolean): Result<FloatingSelection> {
  if (!Number.isSafeInteger(turns)) return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
    ? "Use a whole number of quarter turns." : "旋转次数必须是整数。") };
  const budget = tryCheckRotation(raster(floating), (turns % 4) * 90, "nearest");
  return budget.ok ? { ok: true, value: rotateFloatingQuarter(floating, turns, normalInvertY) } : budget;
}

export function rotateFloatingQuarter(floating: FloatingSelection, clockwiseTurns: number, normalInvertY?: boolean): FloatingSelection {
  const result = rotateRasterQuarter(raster(floating), clockwiseTurns);
  if (normalInvertY !== undefined && result.pixels !== floating.pixels) {
    normalTransform((clockwiseTurns % 4) * 90, normalInvertY).apply(result.pixels);
  }
  const next = placeRotation(floating, result);
  const source = floating.rotationSource;
  return !source || next === floating ? next : {
    ...next, rotationSource: { raster: source.raster, degrees: (source.degrees + (clockwiseTurns % 4) * 90) % 360 },
  };
}

export function tryRotateFloating(
  floating: FloatingSelection, angleDeg: number, method: RotationMethod = "rotsprite", normalInvertY?: boolean,
): Result<FloatingSelection> {
  if (angleDeg % 360 === 0) return { ok: true, value: floating };
  const source = floating.rotationSource;
  const budget = tryCheckRotation(source?.raster ?? raster(floating), ((source?.degrees ?? 0) + angleDeg) % 360, method);
  return budget.ok ? { ok: true, value: rotateFloating(floating, angleDeg, method, normalInvertY) } : budget;
}

export function rotateFloating(
  floating: FloatingSelection, angleDeg: number, method: RotationMethod = "rotsprite", normalInvertY?: boolean,
): FloatingSelection {
  if (angleDeg % 360 === 0) return floating;
  const image = floating.rotationSource?.raster ?? raster(floating);
  const degrees = ((floating.rotationSource?.degrees ?? 0) + angleDeg) % 360;
  const result = method === "nearest" ? rotateNearest(image, degrees) : rotateRotSprite(image, degrees);
  if (normalInvertY !== undefined && degrees !== 0) {
    // A 1x1 raster can stay in place while its normal still turns. Keep the
    // original bytes available for the next drag and for an exact round trip.
    if (result.pixels === image.pixels) result.pixels = image.pixels.slice();
    normalTransform(degrees, normalInvertY).apply(result.pixels);
  }
  const next = placeRotation(floating, result);
  return degrees % 90 === 0 || next === floating ? next : { ...next, rotationSource: { raster: image, degrees } };
}

export function tryFlipFloating(floating: FloatingSelection, axis: FlipAxis, normalInvertY?: boolean): Result<FloatingSelection> {
  const source = raster(floating);
  const budget = tryCheckTransformBudget(source, source.width, source.height, false);
  return budget.ok ? { ok: true, value: flipFloating(floating, axis, normalInvertY) } : budget;
}

export function flipFloating(floating: FloatingSelection, axis: FlipAxis, normalInvertY?: boolean): FloatingSelection {
  const { x, y } = floating.bounds;
  const result = flipRaster(raster(floating), axis);
  if (normalInvertY !== undefined) normalTransform(axis === "horizontal" ? "x" : "y", normalInvertY).apply(result.pixels);
  return replaceRaster(result, { x, y }, floating.pivot);
}

export function tryScaleFloating(floating: FloatingSelection, target: Rect): Result<FloatingSelection> {
  const { x, y, w, h } = target;
  if (![x, y, x - floating.bounds.x, y - floating.bounds.y].every(Number.isSafeInteger)) {
    return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
      ? "Selection coordinates must be integers." : "选区坐标必须是整数。") };
  }
  if (w !== floating.bounds.w || h !== floating.bounds.h) {
    const budget = tryCheckTransformBudget(floating.scaleSource ?? raster(floating), w, h, false);
    if (!budget.ok) return budget;
  }
  return { ok: true, value: scaleFloating(floating, target) };
}

export function scaleFloating(floating: FloatingSelection, target: Rect): FloatingSelection {
  const { x, y, w, h } = target;
  checkPixelPoint({ x, y });
  if (w === floating.bounds.w && h === floating.bounds.h) {
    return translateFloating(floating, x - floating.bounds.x, y - floating.bounds.y);
  }
  const source = floating.scaleSource ?? raster(floating);
  return { ...replaceRaster(resizeNearest(source, w, h), { x, y }, center(target)), scaleSource: source };
}

/** Factors are pixels of displacement per perpendicular pixel, applied X then Y about the pivot. */
export function trySkewFloating(
  floating: FloatingSelection, skewX: number, skewY: number, method: RotationMethod = "rotsprite",
): Result<FloatingSelection> {
  const { bounds, pivot } = floating;
  const skew = trySkewRaster(raster(floating), bounds, pivot, skewX, skewY, method);
  if (!skew.ok) return skew;
  const result = skew.value;
  const origin = { x: bounds.x + result.offset.x, y: bounds.y + result.offset.y };
  return { ok: true, value: result.pixels === floating.pixels ? floating : replaceRaster(result, origin, pivot) };
}

export function skewFloating(...args: Parameters<typeof trySkewFloating>): FloatingSelection {
  const result = trySkewFloating(...args);
  if (!result.ok) throw new RangeError(result.error.message);
  return result.value;
}

function sourceOver(source: Color, destination: Color): Color {
  const alpha = source[3];
  if (alpha === 255 || destination[3] === 0) return source;
  const foreground = alpha * 255;
  const background = destination[3] * (255 - alpha);
  const sum = foreground + background;
  const mix = (i: number) => Math.round((source[i] * foreground + destination[i] * background) / sum);
  return [mix(0), mix(1), mix(2), Math.round(sum / 255)];
}

/** Clear original visible coverage for a move, then source-over the clipped floating raster. */
function paintFloating(
  pixels: Pixels, width: number, height: number, floating: FloatingSelection, options: CommitFloatingOptions,
) {
  const edit = new PixelEditor(pixels, width, height);
  const canvas = { x: 0, y: 0, w: width, h: height };
  checkPixels(floating.pixels, floating.bounds.w, floating.bounds.h);
  if (floating.mask.length !== floating.bounds.w * floating.bounds.h) {
    throw new RangeError("Floating coverage length must match its bounds.");
  }
  if (options.cut) {
    const rect = intersectRects(canvas, options.cut.bounds);
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        const i = y * width + x;
        if (pixels[i * 4 + 3] && isSelected(options.cut, x, y)) edit.write(i, transparent);
      }
    }
  }

  const bounds = intersectRects(canvas, floating.bounds);
  for (let row = 0; row < bounds.h; row++) {
    const y = bounds.y + row;
    for (let column = 0; column < bounds.w; column++) {
      const x = bounds.x + column;
      const from = (y - floating.bounds.y) * floating.bounds.w + x - floating.bounds.x;
      if (!floating.mask[from]) continue;
      const color = readColor(floating.pixels, from);
      if (!color[3]) continue;
      const i = y * width + x;
      edit.write(i, sourceOver(color, readColor(edit.pixels, i)));
    }
  }
  return { edit, bounds };
}

/** Pointer previews need neither a new selection mask nor a dirty-region comparison. */
export function previewFloating(
  pixels: Pixels, width: number, height: number, floating: FloatingSelection, options: CommitFloatingOptions = {},
): Pixels {
  return paintFloating(pixels, width, height, floating, options).edit.pixels;
}

export function commitFloating(
  pixels: Pixels, width: number, height: number, floating: FloatingSelection, options: CommitFloatingOptions = {},
): FloatingCommit {
  const { edit, bounds } = paintFloating(pixels, width, height, floating, options);
  const b = floating.bounds;
  if (bounds.w === b.w && bounds.h === b.h) {
    return { ...edit.finish(), selection: createSelectionMask(bounds, floating.mask) };
  }
  const mask = new Uint8Array(bounds.w * bounds.h);
  for (let row = 0; row < bounds.h; row++) {
    const offset = (bounds.y + row - b.y) * b.w + bounds.x - b.x;
    mask.set(floating.mask.subarray(offset, offset + bounds.w), row * bounds.w);
  }
  return { ...edit.finish(), selection: createSelectionMask(bounds, mask) };
}
