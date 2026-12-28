import type { Point } from "../types";
import { polygonSelection } from "./mask";
import type { ActiveSelection } from "./mask";

/** Polygon filling tests pixel centers against half-open edges. Allow vertices
 * to reach either outside edge, including both sides of a one-pixel canvas. */
export function lassoVertex(source: Point, width: number, height: number): Point {
  function axis(value: number, size: number) {
    if (size === 1) return value < 0.5 ? 0 : 1;
    if (value <= 0.5) return 0;
    if (value >= size - 0.5) return size;
    return Math.round(value * 2) / 2;
  }
  return { x: axis(source.x, width), y: axis(source.y, height) };
}

function distanceToSegmentSquared(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const projection = length === 0 ? 0
    : Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length));
  return (point.x - a.x - projection * dx) ** 2 + (point.y - a.y - projection * dy) ** 2;
}

/** Iterative Ramer-Douglas-Peucker; preserve endpoints and remove adjacent duplicate samples. */
export function simplifyLasso(points: readonly Point[], tolerance = 0.25): Point[] {
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError("Lasso simplification tolerance must be finite and nonnegative.");
  }
  const path: Point[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new RangeError("Lasso samples must have finite coordinates.");
    }
    const previous = path.at(-1);
    if (!previous || point.x !== previous.x || point.y !== previous.y) path.push({ ...point });
  }
  if (path.length <= 2) return path;

  const kept = new Uint8Array(path.length);
  kept[0] = kept[path.length - 1] = 1;
  const ranges: [number, number][] = [[0, path.length - 1]];
  const limit = tolerance ** 2;
  while (ranges.length) {
    const [start, end] = ranges.pop()!;
    let farthest = -1;
    let distance = limit;
    for (let i = start + 1; i < end; i++) {
      const candidate = distanceToSegmentSquared(path[i], path[start], path[end]);
      if (candidate > distance) {
        farthest = i;
        distance = candidate;
      }
    }
    if (farthest >= 0) {
      kept[farthest] = 1;
      ranges.push([start, farthest], [farthest, end]);
    }
  }
  return path.filter((_, i) => kept[i]);
}

export function lassoSelection(
  points: readonly Point[], width: number, height: number, tolerance = 0.25,
): ActiveSelection {
  return polygonSelection(simplifyLasso(points, tolerance), width, height);
}
