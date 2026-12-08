import type { Color, Pixels, Point, SelectionMask } from "../types";
import { isSelected } from "../selection/mask";
import { checkPixelPoint, ellipseSpan } from "./geometry";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { createSymmetryProjector, resolveAxis } from "./symmetry";
import type { SymmetryOptions, TileWrapOptions } from "./symmetry";

export type BrushShape = "square" | "circle";
export type BrushMask = { size: number; anchor: Point; mask: Uint8Array };
export type PaintOptions = TileWrapOptions & {
  selection?: SelectionMask;
  symmetry?: SymmetryOptions;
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
  visit: (index: number, x: number, y: number, sample: T) => void,
): (x: number, y: number, sample: T) => void {
  return createSymmetryProjector<T>(width, height, options.symmetry, (rawX, rawY, sample) => {
    const x = resolveAxis(rawX, width, options.wrapX);
    const y = resolveAxis(rawY, height, options.wrapY);
    if (x >= 0 && y >= 0 && isSelected(options.selection, x, y)) visit(y * width + x, x, y, sample);
  });
}

/** Visit the projected canvas pixels of all stamps. Overlapping stamps may visit a pixel again. */
export function visitBrushPixels(
  width: number, height: number, points: Iterable<Point>, options: BrushOptions,
  visit: (index: number, x: number, y: number) => void,
) {
  const { size, anchor, mask } = options.brush ?? singlePixel;
  const project = createPaintProjector<void>(width, height, options, visit);

  for (const point of points) {
    checkPixelPoint(point);
    for (let row = 0; row < size; row++) {
      const y = point.y + row - anchor.y;
      for (let column = 0; column < size; column++) {
        if (!mask[row * size + column]) continue;
        project(point.x + column - anchor.x, y, undefined);
      }
    }
  }
}

export function stampBrush(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, color: Color,
  options: BrushOptions = {},
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  visitBrushPixels(width, height, points, options, (index) => edit.write(index, color, options.alphaLock));
  return edit.finish();
}
