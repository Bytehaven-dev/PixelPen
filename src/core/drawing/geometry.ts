import type { Point, Rect } from "../types";

export function mod(value: number, period: number): number {
  const remainder = value % period;
  return remainder < 0 ? remainder + period : remainder + 0;
}

export function intersectRects(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x, y,
    w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x),
    h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y),
  };
}

export function rectBetween(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x) + 1,
    h: Math.abs(a.y - b.y) + 1,
  };
}

export class BoundsAccumulator {
  private left = Infinity;
  private top = Infinity;
  private right = -Infinity;
  private bottom = -Infinity;

  add(x: number, y: number) {
    this.left = Math.min(this.left, x);
    this.top = Math.min(this.top, y);
    this.right = Math.max(this.right, x);
    this.bottom = Math.max(this.bottom, y);
  }

  get rect(): Rect | null {
    if (this.left === Infinity) return null;
    return {
      x: this.left,
      y: this.top,
      w: this.right - this.left + 1,
      h: this.bottom - this.top + 1,
    };
  }
}

export function checkPixelPoint({ x, y }: Point) {
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    throw new RangeError("A pixel point requires integer coordinates.");
  }
}

/** Inclusive endpoints, with one result per Bresenham step. */
export function* rasterLine(start: Point, end: Point): IterableIterator<Point> {
  checkPixelPoint(start);
  checkPixelPoint(end);
  let { x, y } = start;
  const dx = Math.abs(end.x - x);
  const dy = -Math.abs(end.y - y);
  const sx = x < end.x ? 1 : -1;
  const sy = y < end.y ? 1 : -1;
  let error = dx + dy;
  while (true) {
    yield { x, y };
    if (x === end.x && y === end.y) return;
    const twice = 2 * error;
    if (twice >= dy) {
      error += dy;
      x += sx;
    }
    if (twice <= dx) {
      error += dx;
      y += sy;
    }
  }
}

/** The centered horizontal span on a row of a symmetric hard-edge ellipse. */
export function ellipseSpan(rect: Rect, y: number): { left: number; right: number } {
  const centerLeft = Math.floor((rect.w - 1) / 2);
  const centerRight = Math.floor(rect.w / 2);
  const centerTop = Math.floor((rect.h - 1) / 2);
  const centerBottom = Math.floor(rect.h / 2);
  const row = y - rect.y;
  // Even diameters have two central rows/columns. A quarter-pixel allowance
  // includes the nearest side pixels of shallow diagonals on small ellipses.
  const dy = Math.max(centerTop - row, row - centerBottom, 0) / (centerTop + 0.25);
  const extent = Math.floor((centerLeft + 0.25) * Math.sqrt(1 - dy * dy));
  return { left: rect.x + centerLeft - extent, right: rect.x + centerRight + extent + 1 };
}
