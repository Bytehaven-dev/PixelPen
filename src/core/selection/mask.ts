import type { Point, Rect, SelectionMask } from "../types";
import { BoundsAccumulator, ellipseSpan, intersectRects } from "../drawing/geometry";
import { checkSize } from "../drawing/pixels";

export type ActiveSelection = NonNullable<SelectionMask>;
export type SelectionMode = "replace" | "add" | "subtract" | "intersect";

export function emptySelection(): ActiveSelection {
  return { bounds: { x: 0, y: 0, w: 0, h: 0 }, mask: new Uint8Array(0) };
}

/** Tighten and normalize a row-major, bounds-local mask to 0/1 bytes. */
export function createSelectionMask(bounds: Rect, mask: Uint8Array): ActiveSelection {
  const { x, y, w, h } = bounds;
  if (![x, y, w, h].every(Number.isSafeInteger) || w < 0 || h < 0 || mask.length !== w * h) {
    throw new RangeError("The selection buffer length does not match its integer bounds.");
  }

  const occupied = new BoundsAccumulator();
  for (let row = 0; row < h; row++) {
    for (let column = 0; column < w; column++) {
      if (mask[row * w + column]) occupied.add(column, row);
    }
  }
  const tight = occupied.rect;
  if (!tight) return emptySelection();

  const output = new Uint8Array(tight.w * tight.h);
  for (let row = 0; row < tight.h; row++) {
    const start = (row + tight.y) * w + tight.x;
    const target = row * tight.w;
    for (let column = 0; column < tight.w; column++) {
      output[target + column] = Number(Boolean(mask[start + column]));
    }
  }
  return { bounds: { ...tight, x: x + tight.x, y: y + tight.y }, mask: output };
}

/** A null/omitted clip permits every canvas pixel. An active empty mask permits none. */
export function isSelected(selection: SelectionMask | undefined, x: number, y: number): boolean {
  if (!selection) return true;
  const { bounds, mask } = selection;
  const column = x - bounds.x;
  const row = y - bounds.y;
  return column >= 0 && column < bounds.w && row >= 0 && row < bounds.h &&
    Boolean(mask[row * bounds.w + column]);
}

export function combineSelections(
  current: SelectionMask, incoming: SelectionMask, mode: SelectionMode,
): SelectionMask {
  if (mode === "replace") return incoming;
  if (mode === "add") {
    if (!current?.mask.length) return incoming ?? current;
    if (!incoming?.mask.length) return current;
  }
  if (!current?.mask.length) return emptySelection();
  if (!incoming?.mask.length) return mode === "subtract" ? current : emptySelection();

  const a = current.bounds;
  const b = incoming.bounds;
  let bounds = a;
  if (mode === "add") {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    bounds = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  } else if (mode === "intersect") {
    bounds = intersectRects(a, b);
  }

  const mask = new Uint8Array(bounds.w * bounds.h);
  for (let row = 0; row < bounds.h; row++) {
    for (let column = 0; column < bounds.w; column++) {
      const x = bounds.x + column;
      const y = bounds.y + row;
      const first = isSelected(current, x, y);
      const second = isSelected(incoming, x, y);
      mask[row * bounds.w + column] = Number(
        mode === "add" ? first || second : first && (mode === "subtract" ? !second : second),
      );
    }
  }
  return createSelectionMask(bounds, mask);
}

export function invertSelection(selection: SelectionMask, width: number, height: number): ActiveSelection {
  checkSize(width, height);
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) mask[y * width + x] = Number(!selection || !isSelected(selection, x, y));
  }
  return createSelectionMask({ x: 0, y: 0, w: width, h: height }, mask);
}

function checkRect(rect: Rect, width: number, height: number) {
  checkSize(width, height);
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger) || rect.w < 0 || rect.h < 0) {
    throw new RangeError("A selection rectangle requires integer bounds and nonnegative dimensions.");
  }
}

export function rectangleSelection(rect: Rect, width: number, height: number): ActiveSelection {
  checkRect(rect, width, height);
  const bounds = intersectRects(rect, { x: 0, y: 0, w: width, h: height });
  if (!bounds.w || !bounds.h) return emptySelection();
  return { bounds, mask: new Uint8Array(bounds.w * bounds.h).fill(1) };
}

export function ellipseSelection(rect: Rect, width: number, height: number): ActiveSelection {
  checkRect(rect, width, height);
  const bounds = intersectRects(rect, { x: 0, y: 0, w: width, h: height });
  if (!bounds.w || !bounds.h) return emptySelection();
  const mask = new Uint8Array(bounds.w * bounds.h);
  for (let row = 0; row < bounds.h; row++) {
    const { left, right } = ellipseSpan(rect, bounds.y + row);
    const start = Math.max(left, bounds.x) - bounds.x;
    const end = Math.min(right, bounds.x + bounds.w) - bounds.x;
    if (start < end) mask.fill(1, row * bounds.w + start, row * bounds.w + end);
  }
  return createSelectionMask(bounds, mask);
}

type ScanEdge = { x: number; y: number; slope: number; end: number };
const centerCutoff = (coordinate: number) => Math.ceil(coordinate - 0.5);

/** Evaluate even-odd crossings through pixel centers. Polygon vertices use canvas edge coordinates. */
export function polygonSelection(points: readonly Point[], width: number, height: number): ActiveSelection {
  checkSize(width, height);
  if (points.length < 3) return emptySelection();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError("Polygon vertices must be finite.");
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const x = Math.max(0, centerCutoff(minX));
  const y = Math.max(0, centerCutoff(minY));
  const w = Math.min(width, centerCutoff(maxX)) - x;
  const h = Math.min(height, centerCutoff(maxY)) - y;
  if (w <= 0 || h <= 0) return emptySelection();

  const starts: ScanEdge[][] = Array.from({ length: h }, () => []);
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const [top, bottom] = a.y <= b.y ? [a, b] : [b, a];
    const first = Math.max(y, centerCutoff(top.y));
    const end = Math.min(y + h, centerCutoff(bottom.y));
    if (first < end) {
      starts[first - y].push({ ...top, slope: (bottom.x - top.x) / (bottom.y - top.y), end });
    }
  }

  const mask = new Uint8Array(w * h);
  let active: ScanEdge[] = [];
  for (let row = 0; row < h; row++) {
    const scan = y + row;
    active = active.filter((edge) => scan < edge.end);
    for (const edge of starts[row]) active.push(edge);
    const crossings = active.map((edge) => edge.x + (scan + 0.5 - edge.y) * edge.slope);
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const left = Math.max(x, centerCutoff(crossings[i]));
      const right = Math.min(x + w, centerCutoff(crossings[i + 1]));
      if (left < right) mask.fill(1, row * w + left - x, row * w + right - x);
    }
  }
  return createSelectionMask({ x, y, w, h }, mask);
}
