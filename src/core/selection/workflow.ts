import { MAX_SIDE } from "../types";
import type { Point, Rect } from "../types";
import type { GuidesState } from "../guides";
import { canvasGuides } from "../guides";
import type { ActiveSelection, SelectionMode } from "./mask";
import { ellipseSelection, rectangleSelection } from "./mask";
import { moveDelta } from "../layers/move";

export type SelectionOptions = {
  shape: "rect" | "ellipse"; mode: SelectionMode; outline: boolean; snap: boolean;
};
export const defaultSelectionOptions: SelectionOptions = { shape: "rect", mode: "replace", outline: false, snap: true };

export type Alignment = "left" | "centerX" | "right" | "top" | "centerY" | "bottom" | "center";
export type TransformAction = "start" | "copy" | "cw" | "ccw" | "x" | "y" | "apply" | "cancel" | "link"
  | { align: Alignment } | { field: keyof Rect; value: number };

export function selectionMode(mode: SelectionMode, event: { altKey: boolean; shiftKey: boolean }): SelectionMode {
  if (event.altKey) return event.shiftKey ? "intersect" : "subtract";
  return event.shiftKey ? "add" : mode;
}

export function marquee(shape: SelectionOptions["shape"], bounds: Rect, width: number, height: number) {
  return (shape === "ellipse" ? ellipseSelection : rectangleSelection)(bounds, width, height);
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** The selection plane is bounds-local. Moving it only changes its origin. */
export function moveOutline(mask: ActiveSelection, delta: Point, width: number, height: number): ActiveSelection {
  const b = mask.bounds;
  const x = clamp(b.x + delta.x, 0, width - b.w);
  const y = clamp(b.y + delta.y, 0, height - b.h);
  return x === b.x && y === b.y ? mask : { bounds: { ...b, x, y }, mask: mask.mask };
}

/** Center on the upper/left pixel when the exact center is between pixels. */
export function alignmentDelta(b: Rect, align: Alignment, width: number, height: number): Point {
  const right = width - b.w, bottom = height - b.h;
  const x = align === "left" ? 0 : align === "right" ? right
    : align === "centerX" || align === "center" ? Math.floor(right / 2) : b.x;
  const y = align === "top" ? 0 : align === "bottom" ? bottom
    : align === "centerY" || align === "center" ? Math.floor(bottom / 2) : b.y;
  return { x: x - b.x, y: y - b.y };
}

export function selectionDelta(bounds: Rect, raw: Point, width: number, height: number, guides: GuidesState | undefined,
  snap: boolean, zoom: number, shift: boolean, alt: boolean) {
  const x = snap ? [0, width / 2, width] : [];
  const y = snap ? [0, height / 2, height] : [];
  if (guides?.snap) {
    for (const guide of canvasGuides(guides, width, height)) (guide.axis === "x" ? x : y).push(guide.pos);
  }
  return moveDelta({ bounds, x, y }, raw, alt ? 0 : Math.min(4, 5 / zoom), shift);
}

/** Resize from the opposite handle. A linked single edge stays centered on the other axis. */
export function resizeBounds(b: Rect, handle: string, delta: Point, aspect?: number): Rect {
  const left = handle.includes("w"), top = handle.includes("n");
  const across = left || handle.includes("e"), down = top || handle.includes("s");
  const dw = across ? (left ? -delta.x : delta.x) : 0;
  const dh = down ? (top ? -delta.y : delta.y) : 0;
  const maxW = Math.max(MAX_SIDE, b.w), maxH = Math.max(MAX_SIDE, b.h);
  let w = clamp(b.w + dw, 1, maxW), h = clamp(b.h + dh, 1, maxH);
  if (aspect && (dw || dh)) {
    const horizontal = !down || (across && Math.abs(dw / b.w) >= Math.abs(dh / b.h));
    const scale = Math.min(horizontal ? w / aspect : h, maxH, maxW / aspect);
    w = Math.max(1, Math.round(scale * aspect));
    h = Math.max(1, Math.round(scale));
  }
  const x = b.x + (left ? b.w - w : across ? 0 : Math.floor((b.w - w) / 2));
  const y = b.y + (top ? b.h - h : down ? 0 : Math.floor((b.h - h) / 2));
  return { x, y, w, h };
}
