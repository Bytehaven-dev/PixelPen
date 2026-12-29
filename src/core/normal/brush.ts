import type { Color, Pixels, Point } from "../types";
import { createBrushMask, visitBrushPixels } from "../drawing/brushes";
import type { BrushMask, BrushOptions } from "../drawing/brushes";
import type { BrushSettings } from "../drawing/brushPresets";
import { extendPixelPerfectStroke, startPixelPerfectStroke } from "../drawing/pixelPerfect";
import { PixelEditor, readColor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { strokeBatches } from "../drawing/strokeInput";
import type { StrokeSample } from "../drawing/strokeInput";
import { resolveAxis } from "../drawing/symmetry";
import { parseColor, unpackRgba } from "../palette/color";
import { encodeNormalChannel, FLAT_NORMAL_COLOR } from "./encoding";

export type NormalBrushMode = "direction" | "flat" | "raise" | "dent" | "smooth";
export type NormalBrushOptions = BrushOptions & {
  mode: NormalBrushMode;
  /** Wheel or sampled normal RGB, already encoded for the target's Y convention. */
  direction?: string;
  /** Smooth only within the destination's logical atlas tile. */
  atlasTileSize?: number;
  /** Row-major texel indices. Constrains both projected writes and smooth samples. */
  allowedTexels?: ReadonlySet<number>;
};

const flat = unpackRgba(parseColor(FLAT_NORMAL_COLOR));
const component = (byte: number) => byte === 128 ? 0 : 2 * byte - 255;

/** A hand-authored normal can be off the unit sphere. Preserve its sampled RGB verbatim. */
export function normalDirectionColor(direction?: string): Color {
  return direction && /^#[0-9a-f]{6}$/i.test(direction) ? unpackRgba(parseColor(direction)) : flat;
}

// Round the magnitude once so half-byte ties agree with normalTransform's reflections.
function encodeTilt(value: number) {
  const magnitude = encodeNormalChannel(Math.abs(value));
  return value < 0 && magnitude !== 128 ? 255 - magnitude : magnitude;
}

function unitColor(x: number, y: number, z: number, alpha = 255): Color {
  const length = Math.sqrt(x * x + y * y + z * z);
  if (length < 1e-9) return [128, 128, 255, alpha];
  return [encodeTilt(x / length), encodeTilt(y / length), encodeNormalChannel(z / length), alpha];
}

function reliefTip(size: number, raise: boolean, invertY: boolean) {
  const sign = raise ? 1 : -1;
  return Array.from({ length: size * size }, (_, i) => {
    // Parabolic height profile. Even tips straddle the two central texels.
    // A single texel represents the upper-left bevel, without expanding the footprint.
    const u = size === 1 ? -0.5 : (2 * (i % size) + 1 - size) / size;
    const v = size === 1 ? -0.5 : (2 * Math.floor(i / size) + 1 - size) / size;
    return { color: unitColor(sign * u, sign * v * (invertY ? 1 : -1), 1),
      distance: Math.fround(1 + u * u + v * v) };
  });
}

/** Choose the nearest centerline across input batches. Equal distances occur along
 * even-width ridges and diagonal seams. Bisect the extreme slopes so reversing or
 * retracing a stroke cannot bias its lighting. Equal radii share the same Z. */
function reliefField(count: number) {
  const nearest = new Float32Array(count);
  const range = new Uint8Array(count * 4);
  return (index: number, distance: number, color: Color): Color | undefined => {
    if (nearest[index] && nearest[index] < distance) return;
    const i = index * 4, [r, g, b] = color;
    if (nearest[index] !== distance) {
      nearest[index] = distance;
      range[i] = range[i + 1] = r;
      range[i + 2] = range[i + 3] = g;
      return color;
    }
    range[i] = Math.min(range[i], r);
    range[i + 1] = Math.max(range[i + 1], r);
    range[i + 2] = Math.min(range[i + 2], g);
    range[i + 3] = Math.max(range[i + 3], g);
    if (range[i] === range[i + 1] && range[i + 2] === range[i + 3]) return;
    return unitColor(component(range[i]) + component(range[i + 1]),
      component(range[i + 2]) + component(range[i + 3]), 2 * component(b));
  };
}

/** Filter the destination's original vectors in their stored basis. Mirrored destinations
 * have their own neighbours, so applying another symmetry or Y transform would be wrong. */
function smoothAt(
  source: Pixels, width: number, height: number, x: number, y: number, options: NormalBrushOptions,
): Color | undefined {
  const center = (y * width + x) * 4;
  const alpha = source[center + 3];
  if (!alpha) return;
  const tile = options.atlasTileSize;
  const tileX = tile && Math.floor(x / tile), tileY = tile && Math.floor(y / tile);
  let nx = 0, ny = 0, nz = 0, different = false;
  for (let dy = -1; dy <= 1; dy++) {
    const row = resolveAxis(y + dy, height, options.wrapY);
    if (row < 0 || (tile && Math.floor(row / tile) !== tileY)) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const column = resolveAxis(x + dx, width, options.wrapX);
      if (column < 0 || (tile && Math.floor(column / tile) !== tileX)) continue;
      const index = row * width + column;
      if (options.allowedTexels && !options.allowedTexels.has(index)) continue;
      const i = index * 4, a = source[i + 3];
      if (!a) continue;
      different ||= source[i] !== source[center] || source[i + 1] !== source[center + 1] || source[i + 2] !== source[center + 2];
      const r = component(source[i]), g = component(source[i + 1]), b = Math.max(0, component(source[i + 2]));
      const length = Math.sqrt(r * r + g * g + b * b);
      if (!length) continue;
      const weight = a * (dx ? 1 : 2) * (dy ? 1 : 2) / length;
      nx += r * weight;
      ny += g * weight;
      nz += b * weight;
    }
  }
  if (different) return unitColor(nx, ny, nz, alpha);
}

type TipBackup = Map<number, Color>;

function normalPainter(
  source: Pixels, width: number, height: number, options: NormalBrushOptions, maxSize = options.brush?.size ?? 1,
) {
  const { mode, normalInvertY = false, allowedTexels, selectionContact } = options;
  const solid = mode === "direction" ? normalDirectionColor(options.direction) : flat;
  const relief = mode === "raise" || mode === "dent";
  // A pressure stroke may begin at 1px. Track its bevel from that first dab,
  // while fixed 1px strokes keep their reversible tip and skip the distance field.
  const trackRelief = relief && maxSize > 1;
  const tips = new Map<number, ReturnType<typeof reliefTip>>();
  let field: ReturnType<typeof reliefField> | undefined, smoothed: Uint8Array | undefined;

  return (edit: PixelEditor, points: Iterable<Point>, brush?: BrushMask, backup?: TipBackup) => {
    const size = brush?.size ?? 1;
    if (relief && !tips.has(size)) tips.set(size, reliefTip(size, mode === "raise", normalInvertY));
    const tip = tips.get(size);
    const projection = { ...options, brush, normalInvertY, selectionContact: undefined };
    visitBrushPixels(width, height, points, projection, (index, x, y, orient, offset) => {
      if (allowedTexels && !allowedTexels.has(index)) return;
      if (selectionContact) selectionContact.hit = true;
      if (options.alphaLock && !source[index * 4 + 3]) return;
      let color: Color | undefined;
      if (mode === "smooth") {
        if (smoothed?.[index]) return;
        if (!backup) (smoothed ??= new Uint8Array(width * height))[index] = 1;
        color = smoothAt(source, width, height, x, y, options);
      } else {
        const slope = tip?.[offset];
        color = slope?.color ?? solid;
        if (orient) color = orient(color);
        if (slope && trackRelief) {
          field ??= reliefField(width * height);
          color = field(index, slope.distance, color);
        }
      }
      if (!color) return;
      if (backup && !backup.has(index)) backup.set(index, readColor(edit.pixels, index));
      edit.write(index, color, options.alphaLock);
    });
  };
}

/** Stamp already rasterized centers, including the output of pixelPerfectPoints. */
export function stampNormalBrush(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, options: NormalBrushOptions,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  normalPainter(pixels, width, height, options)(edit, points, options.brush);
  return edit.finish();
}

/** Accept modelStroke.finish() hits verbatim. No UV interpolation, symmetry, wrapping or footprint expansion.
 * A single surface can provide an explicit mask to sample neighbours outside the stroke. */
export function stampNormalSurface(
  pixels: Pixels, width: number, height: number, hits: readonly Point[],
  options: Pick<NormalBrushOptions, "mode" | "direction" | "selection" | "selectionContact" | "alphaLock" |
    "allowedTexels" | "atlasTileSize"> & { breaks?: readonly number[] },
): PixelEdit {
  const { mode, direction, selection, selectionContact, alphaLock, atlasTileSize, breaks, allowedTexels } = options;
  const brush = { mode, direction, selection, selectionContact, alphaLock, atlasTileSize };
  if (mode !== "smooth" || !breaks?.length) {
    const mask = allowedTexels ?? (mode === "smooth" ? new Set(hits.map(p => p.y * width + p.x)) : undefined);
    return stampNormalBrush(pixels, width, height, hits, { ...brush, allowedTexels: mask });
  }

  // Adjacent UVs can belong to disconnected surfaces. Each continuous run samples
  // only its own texels, sharing the original vectors and one edit for the stroke.
  const mask = new Set<number>();
  const edit = new PixelEditor(pixels, width, height);
  const paint = normalPainter(pixels, width, height, { ...brush, allowedTexels: mask });
  let start = 0;
  for (let i = 0; i <= breaks.length; i++) {
    const end = breaks[i] ?? hits.length;
    const run = hits.slice(start, end);
    mask.clear();
    for (const { x, y } of run) {
      const index = y * width + x;
      if (!allowedTexels || allowedTexels.has(index)) mask.add(index);
    }
    paint(edit, run);
    start = end;
  }
  return edit.finish();
}

/** Same append/flush contract as createPencilStroke. Each flush is relative to the last preview.
 * Commit only the final pixels against the stroke's original target for a single undo step. */
export function createNormalStroke(
  pixels: Pixels, width: number, height: number, brush: BrushSettings, options: NormalBrushOptions,
) {
  const paint = normalPainter(pixels, width, height, options, brush.width);
  const masks = new Map<number, BrushMask>();
  if (options.brush) masks.set(options.brush.size, options.brush);
  let perfect = brush.width === 1 && (brush.perfect || brush.cleanup) ? startPixelPerfectStroke() : undefined;
  const tail: TipBackup = new Map();
  let edit: PixelEditor | undefined;
  return {
    append(from: StrokeSample, samples: StrokeSample[]) {
      edit ??= new PixelEditor(pixels, width, height);
      if (perfect) {
        // Only the projected tip can be withdrawn on the next input.
        for (const [index, color] of tail) edit.write(index, color);
        tail.clear();
        const fixed: Point[] = [];
        for (const sample of samples) {
          const step = extendPixelPerfectStroke(perfect, sample.point, brush);
          perfect = step.stroke;
          fixed.push(...step.fixed);
        }
        paint(edit, fixed);
      } else {
        for (const { size, points } of strokeBatches(from, samples, brush, false)) {
          if (!masks.has(size)) masks.set(size, createBrushMask(size, brush.shape));
          paint(edit, points, masks.get(size));
        }
      }
    },
    flush(): PixelEdit | undefined {
      if (!edit) return;
      if (perfect?.pending) paint(edit, [perfect.pending], undefined, tail);
      const result = edit.finish();
      edit = undefined;
      pixels = result.pixels;
      return result;
    },
  };
}
