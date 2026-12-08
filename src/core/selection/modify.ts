import type { Color, Pixels, Rect, SelectionMask } from "../types";
import { intersectRects } from "../drawing/geometry";
import { PixelEditor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { combineSelections, createSelectionMask, emptySelection, isSelected } from "./mask";
import type { ActiveSelection } from "./mask";

export type SelectionExpansionShape = "square" | "circle" | "diamond";
export type SelectionStrokePlacement = "inside" | "center" | "outside";

function checkDistance(distance: number, maximum: number) {
  if (!Number.isInteger(distance) || distance < 0 || distance > maximum) {
    throw new RangeError(`Selection distance must be an integer from 0 to ${maximum}.`);
  }
}

/** Count selection pixels in a half-open rectangle in mask-local coordinates. */
function selectedArea({ bounds: { w, h }, mask }: ActiveSelection) {
  const stride = w + 1;
  const sums = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += Number(Boolean(mask[y * w + x]));
      sums[(y + 1) * stride + x + 1] = row + sums[y * stride + x + 1];
    }
  }
  return (left: number, top: number, right: number, bottom: number): number => {
    const x0 = Math.max(0, left);
    const x1 = Math.min(w, right);
    const y0 = Math.max(0, top);
    const y1 = Math.min(h, bottom);
    if (x1 <= x0 || y1 <= y0) return 0;
    return sums[y1 * stride + x1] - sums[y1 * stride + x0] -
      sums[y0 * stride + x1] + sums[y0 * stride + x0];
  };
}

function changeExtent(bounds: Rect, radius: number): Rect {
  return { x: bounds.x - radius, y: bounds.y - radius, w: bounds.w + 2 * radius, h: bounds.h + 2 * radius };
}

/** Widen the mask in canvas coordinates. The result can extend beyond the current canvas. */
export function expandSelection(
  selection: SelectionMask, radius: number, shape: SelectionExpansionShape = "square",
): SelectionMask {
  checkDistance(radius, 16);
  if (!selection?.mask.length || !radius) return selection;

  const bounds = changeExtent(selection.bounds, radius);
  const area = selectedArea(selection);
  const spans = Array.from({ length: radius * 2 + 1 }, (_, i) => {
    const dy = i - radius;
    return shape === "circle" ? Math.floor(Math.sqrt(radius * radius - dy * dy)) : radius - Math.abs(dy);
  });
  const touches = (x: number, y: number): boolean => {
    if (shape === "square") return area(x - radius, y - radius, x + radius + 1, y + radius + 1) > 0;
    for (let i = 0; i < spans.length; i++) {
      const sy = y - radius + i;
      if (area(x - spans[i], sy, x + spans[i] + 1, sy + 1)) return true;
    }
    return false;
  };
  const mask = new Uint8Array(bounds.w * bounds.h);
  for (let y = 0; y < bounds.h; y++) {
    for (let x = 0; x < bounds.w; x++) mask[y * bounds.w + x] = Number(touches(x - radius, y - radius));
  }
  return createSelectionMask(bounds, mask);
}

/** Erode around the outer edge and holes using a square neighborhood. */
export function contractSelection(selection: SelectionMask, radius: number): SelectionMask {
  checkDistance(radius, 16);
  if (!selection?.mask.length || !radius) return selection;
  const bounds = changeExtent(selection.bounds, -radius);
  if (bounds.w <= 0 || bounds.h <= 0) return emptySelection();
  const area = selectedArea(selection);
  const side = 2 * radius + 1;
  const mask = new Uint8Array(bounds.w * bounds.h);
  for (let y = 0; y < bounds.h; y++) {
    for (let x = 0; x < bounds.w; x++) mask[y * bounds.w + x] = Number(area(x, y, x + side, y + side) === side ** 2);
  }
  return createSelectionMask(bounds, mask);
}

/** Select the inner band of the boundary, including boundaries around holes. */
export function borderSelection(selection: SelectionMask, thickness: number): SelectionMask {
  checkDistance(thickness, 8);
  return selection ? combineSelections(selection, contractSelection(selection, thickness), "subtract") : null;
}

/** Paint the requested band, clipped to the raster. On odd centered strokes, the extra pixel is inside. */
export function strokeSelection(
  pixels: Pixels, canvasW: number, canvasH: number, selection: SelectionMask, color: Color,
  thickness: number, placement: SelectionStrokePlacement,
): PixelEdit {
  checkDistance(thickness, 16);
  const edit = new PixelEditor(pixels, canvasW, canvasH);
  if (!selection?.mask.length || !thickness) return edit.finish();
  const outside = placement === "outside" ? thickness : placement === "center" ? Math.floor(thickness / 2) : 0;
  const outer = expandSelection(selection, outside)!;
  const inner = contractSelection(selection, thickness - outside)!;
  const bounds = intersectRects(outer.bounds, { x: 0, y: 0, w: canvasW, h: canvasH });
  for (let y = bounds.y; y < bounds.y + bounds.h; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.w; x++) {
      if (isSelected(outer, x, y) && !isSelected(inner, x, y)) edit.write(y * canvasW + x, color);
    }
  }
  return edit.finish();
}
