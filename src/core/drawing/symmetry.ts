import type { Color, Point } from "../types";
import { normalTransform } from "../normal/encoding";
import { checkPixelPoint, mod } from "./geometry";

export type SymmetryMode = "none" | "horizontal" | "vertical" | "both" | "radial";
export type RadialSegments = 4 | 6 | 8 | 12;
export type SymmetryOptions = {
  mode: SymmetryMode;
  axisX?: number;
  axisY?: number;
  /** Radial origin in pixel-index coordinates. The center of pixel (0, 0) is (0, 0). */
  center?: Point;
  segments?: RadialSegments;
  kaleidoscope?: boolean;
};
export type TileWrapOptions = { wrapX?: boolean; wrapY?: boolean };

export function centeredSymmetry(options: SymmetryOptions): SymmetryOptions {
  const { axisX, axisY, center, ...mode } = options;
  return mode;
}

export const radialSegments = (options: SymmetryOptions) => options.segments ?? 4;

export function symmetryAxes(width: number, height: number, options?: SymmetryOptions) {
  const mode = options?.mode;
  const x = mode === "horizontal" || mode === "both" ? (options?.axisX ?? width / 2) * 2 - 1 : null;
  const y = mode === "vertical" || mode === "both" ? (options?.axisY ?? height / 2) * 2 - 1 : null;
  if ((x !== null && !Number.isSafeInteger(x)) || (y !== null && !Number.isSafeInteger(y))) {
    throw new RangeError("Symmetry axes require integer edges or half-integer pixel centers.");
  }
  return { x, y };
}

export type OrientColor = (value: Color) => Color;

/** Keep each direction coupled to its projection, before rounding, wrapping or clipping. */
export function radialCopies(width: number, height: number, options: SymmetryOptions, normalInvertY?: boolean) {
  const center = options.center ?? { x: (width - 1) / 2, y: (height - 1) / 2 };
  const segments = radialSegments(options);
  if (![4, 6, 8, 12].includes(segments) || !Number.isFinite(center.x) || !Number.isFinite(center.y)) {
    throw new RangeError("Radial symmetry requires 4, 6, 8 or 12 segments and a finite center.");
  }
  const transforms: { project: (point: Point) => Point; orient?: OrientColor }[] = [];
  for (const reflection of options.kaleidoscope ? [1, -1] : [1]) {
    for (let i = 0; i < segments; i++) {
      const angle = i * 2 * Math.PI / segments;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const orient = normalInvertY === undefined || (!i && reflection === 1) ? undefined
        : normalTransform(i * 360 / segments, normalInvertY, reflection < 0).color;
      transforms.push({ orient, project: ({ x, y }) => {
        const dx = x - center.x;
        const dy = (y - center.y) * reflection;
        return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos };
      } });
    }
  }
  return transforms;
}

/** Continuous projections let curves be rasterized after rotation. */
export function radialSymmetryTransforms(width: number, height: number, options: SymmetryOptions) {
  return radialCopies(width, height, options).map(copy => copy.project);
}

/** A point on an axis or at the center is visited once, in its original orientation. */
export function createSymmetryProjector<T>(
  width: number, height: number, options: SymmetryOptions | undefined,
  visit: (x: number, y: number, sample: T, orient?: OrientColor) => void, normalInvertY?: boolean,
  wrap?: TileWrapOptions,
): (x: number, y: number, sample: T) => void {
  // Wrapped copies of a normal sample share the first orientation at each destination.
  // Keep raw coordinates for the visitor and ordinary paint's original visit order.
  const wrapX = normalInvertY !== undefined && wrap?.wrapX;
  const wrapY = normalInvertY !== undefined && wrap?.wrapY;
  if (options?.mode === "radial") {
    const transforms = radialCopies(width, height, options, normalInvertY);
    // Give mathematical half-pixel ties a consistent direction across quadrants.
    const roundPixel = (coordinate: number) => Math.round(coordinate + 1e-9) + 0;
    const seen = new Set<number>();
    const scratchPoint = { x: 0, y: 0 };
    return (x, y, sample) => {
      scratchPoint.x = x;
      scratchPoint.y = y;
      seen.clear();
      for (const { project, orient } of transforms) {
        const projected = project(scratchPoint);
        const px = roundPixel(projected.x);
        const py = roundPixel(projected.y);
        const kx = wrapX ? mod(px, width) : px;
        const ky = wrapY ? mod(py, height) : py;
        const key = (ky + 65536) * 131072 + (kx + 65536);
        if (seen.has(key)) continue;
        seen.add(key);
        visit(px, py, sample, orient);
      }
    };
  }

  const axes = symmetryAxes(width, height, options);
  const flipX = normalInvertY !== undefined && axes.x !== null ? normalTransform("x", normalInvertY).color : undefined;
  const flipY = normalInvertY !== undefined && axes.y !== null ? normalTransform("y", normalInvertY).color : undefined;
  const both = normalInvertY !== undefined && flipX && flipY ? normalTransform(180, normalInvertY).color : undefined;
  return (x, y, sample) => {
    const mirrorX = axes.x === null ? x : axes.x - x;
    const mirrorY = axes.y === null ? y : axes.y - y;
    const distinctX = mirrorX !== x && (!wrapX || (mirrorX - x) % width !== 0);
    const distinctY = mirrorY !== y && (!wrapY || (mirrorY - y) % height !== 0);
    visit(x, y, sample);
    if (distinctX) visit(mirrorX, y, sample, flipX);
    if (distinctY) visit(x, mirrorY, sample, flipY);
    if (distinctX && distinctY) visit(mirrorX, mirrorY, sample, both);
  };
}

/** H reflects X and V reflects Y. Radial copies are clockwise in screen coordinates. */
export function symmetryPoints(point: Point, width: number, height: number, options?: SymmetryOptions): Point[] {
  checkPixelPoint(point);
  const points: Point[] = [];
  const project = createSymmetryProjector<void>(width, height, options, (x, y) => points.push({ x, y }));
  project(point.x, point.y, undefined);
  return points;
}

/** Return -1 for coordinates outside an unwrapped axis. */
export function resolveAxis(value: number, size: number, wrap?: boolean): number {
  if (value >= 0 && value < size) return value;
  return wrap ? mod(value, size) : -1;
}
