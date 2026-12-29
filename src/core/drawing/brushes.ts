import type { Color, Pixels, Point, SelectionMask } from "../types";
import { isSelected } from "../selection/mask";
import { checkPixelPoint, ellipseSpan, mod } from "./geometry";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { createSymmetryProjector, resolveAxis } from "./symmetry";
import type { OrientColor, SymmetryOptions, TileWrapOptions } from "./symmetry";

export type BrushShape = "square" | "circle";
export type BrushMask = { size: number; anchor: Point; mask: Uint8Array };
export type PaintOptions = TileWrapOptions & {
  selection?: SelectionMask;
  /** Per stroke. A projected dab can reach the selection without changing its color. */
  selectionContact?: { hit: boolean };
  symmetry?: SymmetryOptions;
  /** Undefined for color/scalar paint, false for +Y, true for -Y. */
  normalInvertY?: boolean;
  alphaLock?: boolean;
};
export type BrushOptions = PaintOptions & { brush?: BrushMask };

export function createBrushMask(size: number, shape: BrushShape): BrushMask {
  if (!Number.isInteger(size) || size < 1 || size > 32) {
    throw new RangeError("Brush size must be an integer between 1 and 32.");
  }
  const mask = new Uint8Array(size * size);
  const offset = Math.floor((size - 1) / 2);
  if (shape === "square") {
    mask.fill(1);
  } else {
    const bounds = { x: 0, y: 0, w: size, h: size };
    for (let y = 0; y < size; y++) {
      const { left, right } = ellipseSpan(bounds, y);
      mask.fill(1, y * size + left, y * size + right);
    }
  }
  return { size, anchor: { x: offset, y: offset }, mask };
}

const singlePixel = createBrushMask(1, "square");

/** Project symmetry, then resolve wrapping and apply the canvas selection. */
export function createPaintProjector<T>(
  width: number, height: number, options: PaintOptions,
  visit: (index: number, x: number, y: number, sample: T, orient?: OrientColor) => void,
): (x: number, y: number, sample: T) => void {
  return createSymmetryProjector<T>(width, height, options.symmetry, (rawX, rawY, sample, orient) => {
    const x = resolveAxis(rawX, width, options.wrapX);
    const y = resolveAxis(rawY, height, options.wrapY);
    if (x < 0 || y < 0 || !isSelected(options.selection, x, y)) return;
    if (options.selectionContact) options.selectionContact.hit = true;
    visit(y * width + x, x, y, sample, orient);
  }, options.normalInvertY, options);
}

export function createColorProjector(edit: PixelEditor, width: number, height: number, options: PaintOptions) {
  return createPaintProjector<Color>(width, height, options, (index, _x, _y, color, orient) =>
    edit.write(index, orient ? orient(color) : color, options.alphaLock));
}

/** Interpolate across seams in the original plane, then rotate each dab about
 * the same tile-local pivot as the cursor. Keep the mask intact across edges. */
export function brushCenter(point: Point, width: number, height: number, options: PaintOptions): Point {
  if (options.symmetry?.mode !== "radial") return point;
  const x = options.wrapX ? mod(point.x, width) : point.x;
  const y = options.wrapY ? mod(point.y, height) : point.y;
  return x === point.x && y === point.y ? point : { x, y };
}

/** The final argument indexes the original mask, before symmetry and wrapping. */
export function visitBrushPixels(
  width: number, height: number, points: Iterable<Point>, options: BrushOptions,
  visit: (index: number, x: number, y: number, orient: OrientColor | undefined, maskIndex: number) => void,
) {
  const { size, anchor, mask } = options.brush ?? singlePixel;
  const project = createPaintProjector<number>(width, height, options,
    (index, x, y, maskIndex, orient) => visit(index, x, y, orient, maskIndex));

  for (const sample of points) {
    checkPixelPoint(sample);
    const point = brushCenter(sample, width, height, options);
    for (let row = 0; row < size; row++) {
      const y = point.y + row - anchor.y;
      for (let column = 0; column < size; column++) {
        const maskIndex = row * size + column;
        if (mask[maskIndex]) project(point.x + column - anchor.x, y, maskIndex);
      }
    }
  }
}

export function paintBrush(
  edit: PixelEditor, width: number, height: number, points: Iterable<Point>, color: Color, options: BrushOptions,
) {
  visitBrushPixels(width, height, points, options, (index, _x, _y, orient) =>
    edit.write(index, orient ? orient(color) : color, options.alphaLock));
}

export function stampBrush(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, color: Color,
  options: BrushOptions = {},
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  paintBrush(edit, width, height, points, color, options);
  return edit.finish();
}
