import type { Point } from "../types";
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

/** Continuous projections let curves be rasterized after rotation. */
export function radialSymmetryTransforms(
  width: number, height: number, options: SymmetryOptions,
): ((point: Point) => Point)[] {
  const center = options.center ?? { x: (width - 1) / 2, y: (height - 1) / 2 };
  const segments = radialSegments(options);
  if (![4, 6, 8, 12].includes(segments) || !Number.isFinite(center.x) || !Number.isFinite(center.y)) {
    throw new RangeError("Radial symmetry requires 4, 6, 8 or 12 segments and a finite center.");
  }
  const transforms: ((point: Point) => Point)[] = [];
  for (const reflection of options.kaleidoscope ? [1, -1] : [1]) {
    for (let i = 0; i < segments; i++) {
      const angle = i * 2 * Math.PI / segments;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      transforms.push(({ x, y }) => {
        const dx = x - center.x;
        const dy = (y - center.y) * reflection;
        return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos };
      });
    }
  }
  return transforms;
}

/** Project one raw pixel at a time, keeping the same sample on all symmetry copies. */
export function createSymmetryProjector<T>(
  width: number, height: number, options: SymmetryOptions | undefined,
  visit: (x: number, y: number, sample: T) => void,
): (x: number, y: number, sample: T) => void {
  if (options?.mode === "radial") {
    const transforms = radialSymmetryTransforms(width, height, options);
    // Give mathematical half-pixel ties a consistent direction across quadrants.
    const roundPixel = (coordinate: number) => Math.round(coordinate + 1e-9) + 0;
    return (x, y, sample) => {
      const point = { x, y };
      const seen = new Set<string>();
      for (const transform of transforms) {
        const projected = transform(point);
        const px = roundPixel(projected.x);
        const py = roundPixel(projected.y);
        const key = `${px},${py}`;
        if (seen.has(key)) continue;
        seen.add(key);
        visit(px, py, sample);
      }
    };
  }

  const axes = symmetryAxes(width, height, options);
  return (x, y, sample) => {
    const mirrorX = axes.x === null ? x : axes.x - x;
    const mirrorY = axes.y === null ? y : axes.y - y;
    visit(x, y, sample);
    if (mirrorX !== x) visit(mirrorX, y, sample);
    if (mirrorY !== y) visit(x, mirrorY, sample);
    if (mirrorX !== x && mirrorY !== y) visit(mirrorX, mirrorY, sample);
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
