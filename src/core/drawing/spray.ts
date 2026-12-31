import type { Color, Pixels, Point } from "../types";
import { isSelected } from "../selection/mask";
import { brushCenter, createColorProjector } from "./brushes";
import type { BrushMask, PaintOptions } from "./brushes";
import { checkPixelPoint } from "./geometry";
import { PixelEditor, readColor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { randomSource } from "./random";
import type { RandomOptions } from "./random";
import { resolveAxis } from "./symmetry";

export type SprayOptions = PaintOptions & RandomOptions & {
  radius: number;
  /** Probability per pixel, from 0.05 through 1. */
  density: number;
  foreground: Color;
  ramp?: readonly Color[];
};

export type JumbleOptions = Omit<PaintOptions, "symmetry"> & RandomOptions & {
  radius: number;
  /** Probability of attempting a swap at each pixel. */
  density?: number;
};

const circleOffsetCache = new Map<number, readonly Point[]>();

function circleOffsets(radius: number): readonly Point[] {
  if (!Number.isInteger(radius) || radius < 2 || radius > 32) {
    throw new RangeError("Spray and Jumble radius must be an integer from 2 to 32.");
  }
  const cached = circleOffsetCache.get(radius);
  if (cached) return cached;
  const offsets: Point[] = [];
  for (let y = -radius; y <= radius; y++) {
    const extent = Math.floor(Math.sqrt(radius * radius - y * y));
    for (let x = -extent; x <= extent; x++) offsets.push({ x, y });
  }
  circleOffsetCache.set(radius, offsets);
  return offsets;
}

export function sprayMask(radius: number): BrushMask {
  const offsets = circleOffsets(radius);
  const size = radius * 2 + 1;
  const mask = new Uint8Array(size * size);
  for (const { x, y } of offsets) mask[(y + radius) * size + x + radius] = 1;
  return { size, anchor: { x: radius, y: radius }, mask };
}

export function stampSpray(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, options: SprayOptions,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  paintSpray(edit, width, height, points, options);
  return edit.finish();
}

export function paintSpray(
  edit: PixelEditor, width: number, height: number, points: Iterable<Point>, options: SprayOptions,
) {
  const { radius, density, foreground, ramp } = options;
  if (!Number.isFinite(density) || density < 0.05 || density > 1) {
    throw new RangeError("Spray density must be between 0.05 and 1.");
  }
  const offsets = circleOffsets(radius);
  const random = randomSource(options);
  const project = createColorProjector(edit, width, height, options);
  for (const sample of points) {
    checkPixelPoint(sample);
    const point = brushCenter(sample, width, height, options);
    for (const { x, y } of offsets) {
      if (density < 1 && random() >= density) continue;
      const color = ramp?.length ? ramp[Math.floor(random() * ramp.length)] : foreground;
      project(point.x + x, point.y + y, color);
    }
  }
}

const neighbors: readonly Point[] = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }];

/** Swap full RGBA tuples between orthogonal neighbors inside each circular dab. */
export function stampJumble(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, options: JumbleOptions,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  paintJumble(edit, width, height, points, options);
  return edit.finish();
}

export function paintJumble(
  edit: PixelEditor, width: number, height: number, points: Iterable<Point>, options: JumbleOptions,
) {
  const { radius, density = 0.5, selection, wrapX, wrapY, alphaLock } = options;
  if (!Number.isFinite(density) || density < 0 || density > 1) {
    throw new RangeError("Jumble density must be between 0 and 1.");
  }
  const offsets = circleOffsets(radius);
  const random = randomSource(options);
  const indexAt = (x: number, y: number): number => {
    x = resolveAxis(x, width, wrapX);
    y = resolveAxis(y, height, wrapY);
    if (x < 0 || y < 0 || !isSelected(selection, x, y)) return -1;
    if (options.selectionContact) options.selectionContact.hit = true;
    return y * width + x;
  };

  for (const point of points) {
    checkPixelPoint(point);
    const swapped = new Set<number>();
    for (const { x, y } of offsets) {
      const a = indexAt(point.x + x, point.y + y);
      if (a < 0 || swapped.has(a) || random() >= density) continue;
      const neighbor = neighbors[Math.floor(random() * neighbors.length)];
      const nx = x + neighbor.x;
      const ny = y + neighbor.y;
      if (nx * nx + ny * ny > radius * radius) continue;
      const b = indexAt(point.x + nx, point.y + ny);
      if (b < 0 || a === b || swapped.has(b)) continue;
      const first = readColor(edit.pixels, a);
      const second = readColor(edit.pixels, b);
      // Equal nonzero alpha lets both locked pixels keep their alpha and preserves every RGBA tuple.
      if (alphaLock && (!first[3] || first[3] !== second[3])) continue;
      edit.write(a, second);
      edit.write(b, first);
      swapped.add(a);
      swapped.add(b);
    }
  }
}
