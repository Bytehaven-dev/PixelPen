import type { Color, Pixels, Point, Rect } from "../types";
import type { BrushOptions } from "./brushes";
import { visitBrushPixels } from "./brushes";
import { checkPixelPoint, ellipseSpan, rasterLine, rectBetween } from "./geometry";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";

export type ShapeKind = "line" | "rect" | "ellipse";
export type ShapeOptions = BrushOptions & { foreground: Color; snap?: boolean } & (
  { mode?: "stroke" | "fill" } | { mode: "strokeAndFill"; background: Color }
);

const slopes = [[1, 0], [2, 1], [1, 1], [1, 2], [0, 1]] as const;

export function snapLineEndpoint(start: Point, end: Point): Point {
  checkPixelPoint(start);
  checkPixelPoint(end);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const angle = Math.atan2(Math.abs(dy), Math.abs(dx));
  let slope: (typeof slopes)[number] = slopes[0];
  let distance = Infinity;
  for (const candidate of slopes) {
    const difference = Math.abs(angle - Math.atan2(candidate[1], candidate[0]));
    if (difference < distance) {
      slope = candidate;
      distance = difference;
    }
  }
  const [x, y] = slope;
  const steps = Math.round((Math.abs(dx) * x + Math.abs(dy) * y) / (x * x + y * y));
  return { x: start.x + steps * x * Math.sign(dx), y: start.y + steps * y * Math.sign(dy) };
}

type Span = { left: number; right: number };

function* shapePoints(bounds: Rect, kind: "rect" | "ellipse", part: "all" | "edge" | "interior") {
  const first = bounds.y;
  const last = bounds.y + bounds.h - 1;
  const span = (y: number): Span => kind === "ellipse" ? ellipseSpan(bounds, y)
    : { left: bounds.x, right: bounds.x + bounds.w };
  for (let y = first; y <= last; y++) {
    const { left, right } = span(y);
    if (part === "all" || y === first || y === last) {
      if (part !== "interior") {
        for (let x = left; x < right; x++) yield { x, y };
      }
      continue;
    }
    // An interior pixel has opaque shape pixels in all four cardinal directions.
    const up = span(y - 1);
    const down = span(y + 1);
    const start = Math.max(left + 1, up.left, down.left);
    const end = Math.max(start, Math.min(right - 1, up.right, down.right));
    if (part === "interior") {
      for (let x = start; x < end; x++) yield { x, y };
    } else {
      for (let x = left; x < start; x++) yield { x, y };
      for (let x = end; x < right; x++) yield { x, y };
    }
  }
}

export function drawShape(
  pixels: Pixels, width: number, height: number, kind: ShapeKind, start: Point, end: Point,
  options: ShapeOptions,
): PixelEdit {
  checkPixelPoint(start);
  checkPixelPoint(end);
  const edit = new PixelEditor(pixels, width, height);
  const paint = (points: Iterable<Point>, color: Color, brush?: BrushOptions["brush"]) => {
    visitBrushPixels(width, height, points, { ...options, brush }, (index) => {
      edit.write(index, color, options.alphaLock);
    });
  };

  if (kind === "line") {
    const endpoint = options.snap ? snapLineEndpoint(start, end) : end;
    paint(rasterLine(start, endpoint), options.foreground, options.brush);
  } else {
    const bounds = rectBetween(start, end);
    if (options.mode === "fill") {
      paint(shapePoints(bounds, kind, "all"), options.foreground);
    } else {
      if (options.mode === "strokeAndFill") paint(shapePoints(bounds, kind, "interior"), options.background);
      paint(shapePoints(bounds, kind, "edge"), options.foreground, options.brush);
    }
  }
  return edit.finish();
}
