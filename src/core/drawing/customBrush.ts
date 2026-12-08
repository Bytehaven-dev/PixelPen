import type { BrushTintMode, Color, CustomBrush, Pixels, Point, SelectionMask } from "../types";
import { rotateRasterQuarter, flipRaster } from "../selection/rotsprite";
import type { PixelRaster } from "../selection/rotsprite";
import { isSelected } from "../selection/mask";
import { createPaintProjector } from "./brushes";
import type { PaintOptions } from "./brushes";
import { BoundsAccumulator, checkPixelPoint, intersectRects } from "./geometry";
import { checkPixels, PixelEditor, readColor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { randomSource } from "./random";
import type { RandomOptions } from "./random";

export type CapturedCustomBrush = Pick<CustomBrush, "w" | "h"> & { pixels: Pixels };
export type CustomBrushSpacing = number | { percent: number };
export type CustomBrushOptions = PaintOptions & RandomOptions & {
  tintMode?: BrushTintMode;
  foreground?: Color;
  /** Integer canvas pixels (1–64), or a percentage of the captured width. */
  spacing?: CustomBrushSpacing;
  randomFlipX?: boolean;
  randomFlipY?: boolean;
  randomRotate?: boolean;
};

/** A null clip uses the full source. Only selected, nontransparent pixels are captured. */
export function captureCustomBrush(
  pixels: Pixels, width: number, height: number, selection: SelectionMask,
): CapturedCustomBrush | null {
  checkPixels(pixels, width, height);
  const canvas = { x: 0, y: 0, w: width, h: height };
  const region = selection ? intersectRects(selection.bounds, canvas) : canvas;
  const occupied = new BoundsAccumulator();
  for (let y = region.y; y < region.y + region.h; y++) {
    for (let x = region.x; x < region.x + region.w; x++) {
      if (pixels[(y * width + x) * 4 + 3] && isSelected(selection, x, y)) occupied.add(x, y);
    }
  }

  const box = occupied.rect;
  if (!box) return null;
  const cropped = new Uint8ClampedArray(box.w * box.h * 4);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const sx = box.x + x;
      const sy = box.y + y;
      const at = (sy * width + sx) * 4;
      if (pixels[at + 3] && isSelected(selection, sx, sy)) {
        cropped.set(pixels.subarray(at, at + 4), (y * box.w + x) * 4);
      }
    }
  }
  return { pixels: cropped, w: box.w, h: box.h };
}

/** Sample successive points by Euclidean path length, carrying spacing across segment boundaries. */
export function* sampleCustomBrushStroke(
  points: Iterable<Point>, spacingPixels: number,
): IterableIterator<Point> {
  if (!Number.isFinite(spacingPixels) || spacingPixels < 1) {
    throw new RangeError("Brush spacing must be at least one pixel.");
  }
  let previous: Point | undefined;
  let lastDab: Point | undefined;
  let remaining = spacingPixels;
  for (const point of points) {
    checkPixelPoint(point);
    if (!previous) {
      lastDab = { ...point };
      yield lastDab;
    } else {
      const dx = point.x - previous.x;
      const dy = point.y - previous.y;
      const length = Math.hypot(dx, dy);
      let distance = remaining;
      for (; distance <= length + 1e-9; distance += spacingPixels) {
        const t = Math.min(1, distance / length);
        const x = Math.round(previous.x + t * dx) + 0;
        const y = Math.round(previous.y + t * dy) + 0;
        if (x !== lastDab?.x || y !== lastDab?.y) {
          lastDab = { x, y };
          yield lastDab;
        }
      }
      remaining = distance - length;
    }
    previous = point;
  }
}

function resolveSpacing(spacing: CustomBrushSpacing, width: number): number {
  if (typeof spacing === "number") {
    if (!Number.isInteger(spacing) || spacing < 1 || spacing > 64) {
      throw new RangeError("Brush spacing requires 1–64 pixels.");
    }
    return spacing;
  }
  if (!Number.isFinite(spacing.percent) || spacing.percent <= 0) {
    throw new RangeError("Brush spacing percent must be positive.");
  }
  return Math.max(1, width * (spacing.percent / 100));
}

export function stampCustomBrush(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, brush: CapturedCustomBrush,
  options: CustomBrushOptions = {},
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  const raster: PixelRaster = { pixels: brush.pixels, width: brush.w, height: brush.h };
  checkPixels(raster.pixels, raster.width, raster.height);
  const spacing = resolveSpacing(options.spacing ?? 1, brush.w);
  const tint = options.tintMode === "fgTint" ? options.foreground : undefined;
  if (options.tintMode === "fgTint" && !tint) throw new RangeError("A tinted brush needs a foreground color.");
  const random = randomSource(options);
  const project = createPaintProjector<Color>(width, height, options,
    (index, _x, _y, color) => edit.write(index, color, options.alphaLock));

  for (const { x, y } of sampleCustomBrushStroke(points, spacing)) {
    const flipX = options.randomFlipX && random() < 0.5;
    const flipY = options.randomFlipY && random() < 0.5;
    const turns = options.randomRotate ? Math.floor(random() * 4) : 0;
    const stampW = turns % 2 ? brush.h : brush.w;
    const stampH = turns % 2 ? brush.w : brush.h;
    const left = x - Math.floor((stampW - 1) / 2);
    const top = y - Math.floor((stampH - 1) / 2);
    let stamp = raster;
    if (flipX) stamp = flipRaster(stamp, "horizontal");
    if (flipY) stamp = flipRaster(stamp, "vertical");
    if (turns) stamp = rotateRasterQuarter(stamp, turns);

    for (let row = 0; row < stampH; row++) {
      for (let col = 0; col < stampW; col++) {
        const at = row * stampW + col;
        const a = stamp.pixels[at * 4 + 3];
        if (!a) continue;
        const color: Color = tint ? [tint[0], tint[1], tint[2], a] : readColor(stamp.pixels, at);
        project(left + col, top + row, color);
      }
    }
  }
  return edit.finish();
}
