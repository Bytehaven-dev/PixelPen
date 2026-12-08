import type { Color, Pixels, Point } from "../types";
import { stampBrush } from "./brushes";
import type { BrushOptions } from "./brushes";
import { clampUnit } from "./color";
import { rasterLine } from "./geometry";
import { pixelPerfectPoints } from "./pixelPerfect";
import type { PixelEdit } from "./pixels";
import { radialSymmetryTransforms } from "./symmetry";

export type BezierControls = readonly [Point, Point, Point] | readonly [Point, Point, Point, Point];
export type BezierOptions = BrushOptions & { pixelPerfect?: boolean };

const alignPixel = ({ x, y }: Point): Point => ({ x: Math.round(x) + 0, y: Math.round(y) + 0 });

function nearChord(controls: readonly Point[]): boolean {
  const start = controls[0];
  const end = controls[controls.length - 1];
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  for (let i = 1; i < controls.length - 1; i++) {
    const x = controls[i].x - start.x;
    const y = controls[i].y - start.y;
    const t = lengthSquared ? clampUnit((x * dx + y * dy) / lengthSquared) : 0;
    if ((x - t * dx) ** 2 + (y - t * dy) ** 2 > 0.25 ** 2) return false;
  }
  return true;
}

function* subdivideCurve(controls: readonly Point[], depth: number): IterableIterator<Point> {
  if (depth === 24 || nearChord(controls)) {
    yield alignPixel(controls[controls.length - 1]);
    return;
  }
  // De Casteljau at t = 1/2 gives two curves sharing exactly one endpoint.
  let row = controls;
  const left = [row[0]];
  const right = [row[row.length - 1]];
  while (row.length > 1) {
    row = row.slice(1).map((point, i) => ({ x: (row[i].x + point.x) / 2, y: (row[i].y + point.y) / 2 }));
    left.push(row[0]);
    right.push(row[row.length - 1]);
  }
  yield* subdivideCurve(left, depth + 1);
  yield* subdivideCurve(right.reverse(), depth + 1);
}

function* connectAnchors(start: Point, anchors: Iterable<Point>): IterableIterator<Point> {
  yield { ...start };
  for (const point of anchors) {
    for (const pixel of rasterLine(start, point)) {
      if (pixel.x !== start.x || pixel.y !== start.y) yield pixel;
    }
    start = point;
  }
}

/** Three or four points in Bézier order, including the start and end pixels. */
export function rasterizeBezier(controls: readonly Point[], pixelPerfect = true): Point[] {
  if (controls.length !== 3 && controls.length !== 4) throw new RangeError("A Bézier curve needs 3 or 4 points.");
  for (const { x, y } of controls) {
    if (!Number.isSafeInteger(Math.round(x)) || !Number.isSafeInteger(Math.round(y))) {
      throw new RangeError("Bézier controls exceed the supported pixel coordinates.");
    }
  }
  const start = alignPixel(controls[0]);
  const anchors = subdivideCurve(controls, 0);
  return pixelPerfect
    ? [...pixelPerfectPoints(anchorsWithStart(start, anchors))]
    : [...connectAnchors(start, anchors)];
}

function* anchorsWithStart(start: Point, anchors: Iterable<Point>): IterableIterator<Point> {
  yield start;
  yield* anchors;
}

export function drawBezier(
  pixels: Pixels, width: number, height: number, controls: BezierControls, color: Color,
  options: BezierOptions = {},
): PixelEdit {
  const perfect = options.pixelPerfect !== false && (options.brush?.size ?? 1) === 1;
  if (options.symmetry?.mode === "radial") {
    // Keep each centerline connected and give every copy a full brush footprint.
    const transforms = radialSymmetryTransforms(width, height, options.symmetry);
    const points = transforms.flatMap((transform) => rasterizeBezier(controls.map(transform), perfect));
    return stampBrush(pixels, width, height, points, color, { ...options, symmetry: undefined });
  }
  return stampBrush(pixels, width, height, rasterizeBezier(controls, perfect), color, options);
}
