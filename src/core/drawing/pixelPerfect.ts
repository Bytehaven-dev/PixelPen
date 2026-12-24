import type { Point } from "../types";
import { rasterLine } from "./geometry";

export type PixelPerfectStroke = {
  previous: Point | null; pending: Point | null;
  before?: Point; corner?: Point;
};
export type PixelPerfectStep = { stroke: PixelPerfectStroke; fixed: Point[] };
type Correction = { perfect: boolean; cleanup: boolean };
const standard = { perfect: true, cleanup: false };

export function startPixelPerfectStroke(): PixelPerfectStroke {
  return { previous: null, pending: null };
}

function straight(a: Point, b: Point, c: Point) {
  return b.x - a.x === c.x - b.x && b.y - a.y === c.y - b.y;
}

/** Only the tail can change. Never remove ink already committed to the image. */
export function extendPixelPerfectStroke(
  stroke: PixelPerfectStroke, point: Point, options: Correction = standard,
): PixelPerfectStep {
  let { before, previous, pending, corner } = stroke;
  const fixed: Point[] = [];
  for (const next of rasterLine(pending ?? point, point)) {
    if (pending && next.x === pending.x && next.y === pending.y) continue;
    if (pending && previous) {
      // Two sustained perpendicular runs indicate a deliberate right angle.
      // A single step followed by another turn is a staircase instead.
      if (corner && straight(corner, pending, next)) {
        fixed.push(corner);
        previous = corner;
      }
      corner = undefined;
      if (options.cleanup) {
        if (next.x === previous.x && next.y === previous.y) {
          pending = previous;
          continue;
        }
        if (previous === pending) {
          pending = next;
          continue;
        }
        // A one-pixel spike along an established horizontal or vertical run.
        if (before && (before.x === previous.x || before.y === previous.y)
          && next.x - previous.x === 2 * (previous.x - before.x)
          && next.y - previous.y === 2 * (previous.y - before.y)) {
          pending = { x: (previous.x + next.x) / 2, y: (previous.y + next.y) / 2 };
        }
      }
      if (options.perfect && Math.abs(next.x - previous.x) === 1 && Math.abs(next.y - previous.y) === 1) {
        if (before && straight(before, previous, pending)) corner = pending;
        pending = next;
        continue;
      }
    }
    if (pending) fixed.push(pending);
    before = previous ?? undefined;
    previous = pending;
    pending = next;
  }
  return { stroke: { previous, pending, ...(before && { before }), ...(corner && { corner }) }, fixed };
}

export function* pixelPerfectPoints(samples: Iterable<Point>, options: Correction = standard): IterableIterator<Point> {
  let stroke = startPixelPerfectStroke();
  for (const sample of samples) {
    const step = extendPixelPerfectStroke(stroke, sample, options);
    yield* step.fixed;
    stroke = step.stroke;
  }
  if (stroke.pending && stroke.pending !== stroke.previous) yield stroke.pending;
}
