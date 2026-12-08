import type { Point } from "../types";
import { rasterLine } from "./geometry";

export type PixelPerfectStroke = { previous: Point | null; pending: Point | null };
export type PixelPerfectStep = { stroke: PixelPerfectStroke; fixed: Point[] };

export function startPixelPerfectStroke(): PixelPerfectStroke {
  return { previous: null, pending: null };
}

/** Each step fixes zero or more points and supplies the one provisional point for preview. */
export function extendPixelPerfectStroke(stroke: PixelPerfectStroke, point: Point): PixelPerfectStep {
  let { previous, pending } = stroke;
  const fixed: Point[] = [];
  for (const next of rasterLine(pending ?? point, point)) {
    if (pending && next.x === pending.x && next.y === pending.y) continue;
    // Consecutive samples are distinct 8-connected pixels after interpolation.
    // With a diagonal two-step displacement, the middle sample is an L corner.
    if (previous && Math.abs(next.x - previous.x) === 1 && Math.abs(next.y - previous.y) === 1) {
      pending = next;
      continue;
    }
    if (pending) fixed.push(pending);
    previous = pending;
    pending = next;
  }
  return { stroke: { previous, pending }, fixed };
}

export function* pixelPerfectPoints(samples: Iterable<Point>): IterableIterator<Point> {
  let stroke = startPixelPerfectStroke();
  for (const sample of samples) {
    const step = extendPixelPerfectStroke(stroke, sample);
    yield* step.fixed;
    stroke = step.stroke;
  }
  if (stroke.pending) yield stroke.pending;
}
