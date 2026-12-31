import { validSide } from "../canvasSize";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { normalTransform } from "../normal/encoding";
import { MAX_SIDE } from "../types";
import type { BrushTintMode, Color, CustomBrush, Pixels, Point, SelectionMask } from "../types";
import { rotateRasterQuarter, flipRaster } from "../selection/rotsprite";
import type { PixelRaster } from "../selection/rotsprite";
import { createSelectionMask, isSelected } from "../selection/mask";
import { createColorProjector, createPaintProjector } from "./brushes";
import type { PaintOptions } from "./brushes";
import { BoundsAccumulator, checkPixelPoint, intersectRects, mod } from "./geometry";
import { checkPixels, PixelEditor, readColor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { randomSource } from "./random";
import type { RandomOptions } from "./random";

export type CapturedCustomBrush = Pick<CustomBrush, "w" | "h"> & { pixels: Pixels };
export type StampDab = PixelRaster & { left: number; top: number };
export type CustomBrushSpacing = number | { percent: number };
export type CustomBrushOptions = PaintOptions & RandomOptions & {
  tintMode?: BrushTintMode;
  foreground?: Color;
  /** Integer canvas pixels (1–64), or a percentage of the captured width. */
  spacing?: CustomBrushSpacing;
  randomFlipX?: boolean;
  randomFlipY?: boolean;
  randomRotate?: boolean;
  /** Map sampled centers after spacing so the pointer can cross a tile seam. */
  mapCenter?: (point: Point) => Point;
  onDab?: (dab: StampDab) => void;
};

function validateStampSize(w: number, h: number): Result<void> {
  if (validSide(w) && validSide(h)) return { ok: true, value: undefined };
  return { ok: false, error: projectError("LIMIT_EXCEEDED",
    `印章尺寸为 ${w} × ${h} 像素，请缩小选区，每边最多 ${MAX_SIDE} 像素。`,
    `Stamp is ${w} × ${h} px. Select a smaller area, up to ${MAX_SIDE} px per side.`) };
}

/** Legacy assertion. Interactive operations validate the full stamp before changing the document. */
export function assertStampSize(w: number, h: number): void {
  const size = validateStampSize(w, h);
  if (!size.ok) throw asRangeError(size.error);
}

function validateStampSource(brush: CapturedCustomBrush, tintMode: BrushTintMode): Result<void> {
  const size = validateStampSize(brush.w, brush.h);
  if (!size.ok) return size;
  if (!(brush.pixels instanceof Uint8ClampedArray) || brush.pixels.length !== brush.w * brush.h * 4) {
    return { ok: false, error: projectError("INVALID_INPUT", "印章像素与尺寸不符，请重新捕获。",
      "The stamp pixels do not match its dimensions. Capture the stamp again.") };
  }
  if (tintMode !== "original" && tintMode !== "fgTint") return { ok: false, error: projectError("INVALID_INPUT",
    "请为印章选择原色或前景着色。", "Choose original colors or foreground tint for the stamp.") };
  return { ok: true, value: undefined };
}

/** Saved stamps use whole pixels. A scripted stroke may also specify a percentage. */
export function validateStamp(brush: CapturedCustomBrush, spacing: number, tintMode: BrushTintMode): Result<void> {
  const source = validateStampSource(brush, tintMode);
  if (!source.ok) return source;
  const gap = pixelSpacing(spacing);
  return gap.ok ? source : gap;
}

/** A null clip uses the full source. Only selected, nontransparent pixels are captured. */
export function tryCaptureCustomBrush(
  pixels: Pixels, width: number, height: number, selection: SelectionMask,
): Result<CapturedCustomBrush | null> {
  checkPixels(pixels, width, height);
  const canvas = { x: 0, y: 0, w: width, h: height };
  const region = selection ? intersectRects(selection.bounds, canvas) : canvas;
  const occupied = new BoundsAccumulator();
  for (let y = region.y; y < region.y + region.h; y++) {
    for (let x = region.x; x < region.x + region.w; x++) {
      if (pixels[(y * width + x) * 4 + 3] && isSelected(selection, x, y)) occupied.add(x, y);
    }
  }

  const box = occupied.rect;
  if (!box) return { ok: true, value: null };
  const size = validateStampSize(box.w, box.h);
  if (!size.ok) return size;
  const cropped = new Uint8ClampedArray(box.w * box.h * 4);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const sx = box.x + x;
      const sy = box.y + y;
      const at = (sy * width + sx) * 4;
      if (pixels[at + 3] && isSelected(selection, sx, sy)) {
        cropped.set(pixels.subarray(at, at + 4), (y * box.w + x) * 4);
      }
    }
  }
  return { ok: true, value: { pixels: cropped, w: box.w, h: box.h } };
}

export function captureCustomBrush(
  pixels: Pixels, width: number, height: number, selection: SelectionMask,
): CapturedCustomBrush | null {
  const result = tryCaptureCustomBrush(pixels, width, height, selection);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

type BrushCursor = { previous?: Point; lastDab?: Point; remaining: number };

/** Sample successive points by Euclidean path length, carrying spacing across segment boundaries. */
export function* sampleCustomBrushStroke(
  points: Iterable<Point>, spacingPixels: number, cursor: BrushCursor = { remaining: spacingPixels },
): IterableIterator<Point> {
  if (!Number.isFinite(spacingPixels) || spacingPixels < 1) {
    throw new RangeError("Brush spacing must be at least one pixel.");
  }
  for (const point of points) {
    checkPixelPoint(point);
    const { previous } = cursor;
    if (!previous) {
      cursor.lastDab = { ...point };
      yield cursor.lastDab;
    } else {
      const dx = point.x - previous.x;
      const dy = point.y - previous.y;
      const length = Math.hypot(dx, dy);
      let distance = cursor.remaining;
      for (; distance <= length + 1e-9; distance += spacingPixels) {
        const t = Math.min(1, distance / length);
        const x = Math.round(previous.x + t * dx) + 0;
        const y = Math.round(previous.y + t * dy) + 0;
        if (x !== cursor.lastDab?.x || y !== cursor.lastDab?.y) {
          cursor.lastDab = { x, y };
          yield cursor.lastDab;
        }
      }
      cursor.remaining = distance - length;
    }
    cursor.previous = point;
  }
}

function pixelSpacing(spacing: number): Result<number> {
  if (Number.isInteger(spacing) && spacing >= 1 && spacing <= 64) return { ok: true, value: spacing };
  return { ok: false, error: projectError("INVALID_INPUT",
    "印章间距须为 1 到 64 之间的整数。", "Use a whole number from 1 to 64 for stamp spacing.") };
}

function resolveSpacing(spacing: CustomBrushSpacing, width: number): Result<number> {
  if (typeof spacing === "number") return pixelSpacing(spacing);
  if (Number.isFinite(spacing?.percent) && spacing.percent > 0) {
    const pixels = Math.max(1, width * (spacing.percent / 100));
    if (Number.isFinite(pixels)) return { ok: true, value: pixels };
  }
  return { ok: false, error: projectError("INVALID_INPUT", "印章间距百分比须为正数，且换算后的像素间距不能过大。",
    "Use a positive stamp spacing percentage that yields a finite pixel distance.") };
}

export function stampCustomBrush(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, brush: CapturedCustomBrush,
  options: CustomBrushOptions = {},
): PixelEdit {
  return createCustomBrushStroke(width, height, brush, options)(pixels, points);
}

// Retain at most eight orientations per stamp. Switching between RGBA and
// either normal encoding invalidates the raster cache, never the captured ink.
const variants = new WeakMap<CapturedCustomBrush, { normalInvertY?: boolean; rasters: Map<number, PixelRaster> }>();
const coverage = new WeakMap<Pixels, { width: number; spans: Int32Array }>();

function orientation(brush: CapturedCustomBrush, flip: boolean, turns: number, normalInvertY?: boolean): PixelRaster {
  let cache = variants.get(brush);
  if (!cache || cache.normalInvertY !== normalInvertY) {
    cache = { normalInvertY, rasters: new Map() };
    variants.set(brush, cache);
  }
  const key = turns + (flip ? 4 : 0);
  const prior = cache.rasters.get(key);
  if (prior) return prior;
  let raster: PixelRaster = { pixels: brush.pixels, width: brush.w, height: brush.h };
  if (flip) {
    raster = turns ? orientation(brush, true, 0, normalInvertY) : flipRaster(raster, "horizontal");
    if (!turns && normalInvertY !== undefined) normalTransform("x", normalInvertY).apply(raster.pixels);
  }
  if (turns) {
    raster = rotateRasterQuarter(raster, turns);
    if (normalInvertY !== undefined) normalTransform(turns * 90, normalInvertY).apply(raster.pixels);
  }
  cache.rasters.set(key, raster);
  return raster;
}

/** Preview uses a fresh seeded generator. A live stroke passes its own continuing sequence. */
export function placeStampDab(brush: CapturedCustomBrush, point: Point, options: CustomBrushOptions, random = randomSource(options)): StampDab {
  const flipX = !!options.randomFlipX && random() < 0.5;
  const flipY = !!options.randomFlipY && random() < 0.5;
  const turns = options.randomRotate ? Math.floor(random() * 4) : 0;
  const stamp = orientation(brush, flipX !== flipY, (turns + (flipY ? 2 : 0)) % 4,
    options.tintMode === "fgTint" ? undefined : options.normalInvertY);
  return { ...stamp, left: point.x - Math.floor((stamp.width - 1) / 2), top: point.y - Math.floor((stamp.height - 1) / 2) };
}

function directStamp(options: PaintOptions) {
  return !options.wrapX && !options.wrapY && (!options.symmetry || options.symmetry.mode === "none");
}

/** Store the two edges and a gap flag per row, even for a noisy sparse stamp. */
function visitStampRows(dab: StampDab, width: number, height: number, options: PaintOptions,
  visit: (row: number, start: number, end: number, solid: boolean) => void) {
  let x0 = 0, y0 = 0, x1 = dab.width, y1 = dab.height;
  if (directStamp(options)) {
    const canvas = { x: 0, y: 0, w: width, h: height };
    const clip = options.selection ? intersectRects(canvas, options.selection.bounds) : canvas;
    x0 = Math.max(0, clip.x - dab.left);
    y0 = Math.max(0, clip.y - dab.top);
    x1 = Math.min(x1, clip.x + clip.w - dab.left);
    y1 = Math.min(y1, clip.y + clip.h - dab.top);
    if (x0 >= x1 || y0 >= y1) return;
  }
  let rows = coverage.get(dab.pixels);
  if (!rows || rows.width !== dab.width) {
    const spans = new Int32Array(dab.height * 3);
    for (let row = 0; row < dab.height; row++) {
      let left = dab.width, right = 0, count = 0;
      for (let x = 0, a = row * dab.width * 4 + 3; x < dab.width; x++, a += 4) {
        if (!dab.pixels[a]) continue;
        if (!count) left = x;
        right = x + 1;
        count++;
      }
      spans[row * 3] = left;
      spans[row * 3 + 1] = right;
      spans[row * 3 + 2] = right - left - count;
    }
    coverage.set(dab.pixels, rows = { width: dab.width, spans });
  }
  const { spans } = rows;
  for (let row = y0; row < y1; row++) {
    const start = Math.max(x0, spans[row * 3]), end = Math.min(x1, spans[row * 3 + 1]);
    if (end > start) visit(row, start, end, !spans[row * 3 + 2]);
  }
}

/** Trace occupied cells through the same projection as painting, without changing the target. */
export function stampFootprint(width: number, height: number, dab: StampDab, options: PaintOptions, lockedPixels?: Pixels) {
  const canvas = { x: 0, y: 0, w: width, h: height };
  // Inside a repeated tile the mask is still only as large as the stamp.
  // Expand just the axis whose footprint straddles the seam.
  const x = options.wrapX ? mod(dab.left, width) : dab.left;
  const y = options.wrapY ? mod(dab.top, height) : dab.top;
  const splitX = options.wrapX && x + dab.width > width;
  const splitY = options.wrapY && y + dab.height > height;
  let bounds = options.symmetry && options.symmetry.mode !== "none" ? canvas : intersectRects(canvas, {
    x: splitX ? 0 : x, y: splitY ? 0 : y, w: splitX ? width : dab.width, h: splitY ? height : dab.height,
  });
  if (options.selection) bounds = intersectRects(bounds, options.selection.bounds);
  const mask = new Uint8Array(bounds.w * bounds.h);
  const project = createPaintProjector<null>(width, height, options, (index, x, y) => {
    if (!lockedPixels || lockedPixels[index * 4 + 3]) mask[(y - bounds.y) * bounds.w + x - bounds.x] = 1;
  });
  const canFill = directStamp(options) && !options.selection && !lockedPixels;
  visitStampRows(dab, width, height, options, (row, start, end, solid) => {
    if (canFill && solid) {
      const offset = (dab.top + row - bounds.y) * bounds.w + dab.left - bounds.x;
      mask.fill(1, offset + start, offset + end);
      return;
    }
    for (let x = start; x < end; x++) {
      if (dab.pixels[(row * dab.width + x) * 4 + 3]) project(dab.left + x, dab.top + row, null);
    }
  });
  return createSelectionMask(bounds, mask);
}

export type CustomBrushStroke = (pixels: Pixels, points: Iterable<Point>) => PixelEdit;
export type BufferedCustomBrushStroke = { append: (points: Iterable<Point>) => void; flush: () => PixelEdit | undefined };

/** Existing callers construct a stroke directly. Interactive callers check the result before capture. */
export function createCustomBrushStroke(
  width: number, height: number, brush: CapturedCustomBrush, options: CustomBrushOptions = {},
): CustomBrushStroke {
  const result = tryCreateCustomBrushStroke(width, height, brush, options);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

function prepareCustomBrushStroke(
  width: number, height: number, brush: CapturedCustomBrush, options: CustomBrushOptions,
): Result<(edit: PixelEditor, points: Iterable<Point>) => void> {
  const source = validateStampSource(brush, options.tintMode ?? "original");
  if (!source.ok) return source;
  const gap = resolveSpacing(options.spacing ?? 1, brush.w);
  if (!gap.ok) return gap;
  const spacing = gap.value;
  const tint = options.tintMode === "fgTint" ? options.foreground : undefined;
  if (options.tintMode === "fgTint" && (!Array.isArray(tint) || tint.length !== 4
    || ![...tint].every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255))) {
    return { ok: false, error: projectError("INVALID_INPUT", "请先为着色笔刷选择有效的前景色。",
      "Choose a valid foreground color for the tinted brush.") };
  }
  if (!options.random && options.seed !== undefined && !Number.isSafeInteger(options.seed)) {
    return { ok: false, error: projectError("INVALID_INPUT", "随机种子须为整数。", "Use an integer as the random seed.") };
  }
  const random = randomSource(options);
  const cursor: BrushCursor = { remaining: spacing };
  const canCopy = directStamp(options) && !options.selection && !options.alphaLock && !tint;
  const paintInto = (edit: PixelEditor, points: Iterable<Point>) => {
    const project = createColorProjector(edit, width, height, options);
    for (const point of sampleCustomBrushStroke(points, spacing, cursor)) {
      const stamp = placeStampDab(brush, options.mapCenter?.(point) ?? point, options, random);
      options.onDab?.(stamp);
      visitStampRows(stamp, width, height, options, (row, start, end, solid) => {
        if (canCopy && solid && end - start >= 8) {
          edit.writeRun(stamp.left + start, stamp.top + row, stamp.pixels, row * stamp.width + start, end - start);
          return;
        }
        for (let col = start; col < end; col++) {
          const at = row * stamp.width + col;
          const a = stamp.pixels[at * 4 + 3];
          if (!a) continue;
          const color: Color = tint ? [tint[0], tint[1], tint[2], a] : readColor(stamp.pixels, at);
          project(stamp.left + col, stamp.top + row, color);
        }
      });
    }
  };
  return { ok: true, value: paintInto };
}

/** A gesture owns a single sampler and random sequence. Pass only new points. */
export function tryCreateCustomBrushStroke(
  width: number, height: number, brush: CapturedCustomBrush, options: CustomBrushOptions = {},
): Result<CustomBrushStroke> {
  const ready = prepareCustomBrushStroke(width, height, brush, options);
  if (!ready.ok) return ready;
  const paintInto = ready.value;
  return {
    ok: true,
    value: (pixels, points) => {
      const edit = new PixelEditor(pixels, width, height);
      paintInto(edit, points);
      return edit.finish();
    },
  };
}

/** Buffered interactive stamp stroke: coalesces dabs into one working buffer per frame. */
export function tryCreateBufferedCustomBrushStroke(
  pixels: Pixels, width: number, height: number, brush: CapturedCustomBrush, options: CustomBrushOptions = {},
): Result<BufferedCustomBrushStroke> {
  const ready = prepareCustomBrushStroke(width, height, brush, options);
  if (!ready.ok) return ready;
  const paintInto = ready.value;
  let edit: PixelEditor | undefined;
  return {
    ok: true,
    value: {
      append(points) {
        edit ??= new PixelEditor(pixels, width, height);
        paintInto(edit, points);
      },
      flush() {
        if (!edit) return;
        const result = edit.finish();
        edit = undefined;
        pixels = result.pixels;
        return result;
      },
    },
  };
}
