import type { Color, Pixels, Point, SelectionMask } from "../types";
import { isSelected } from "../selection/mask";
import { clampUnit } from "./color";
import { bayerThreshold } from "./dither";
import type { BayerMode } from "./dither";
import { intersectRects } from "./geometry";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";
import type { TileWrapOptions } from "./symmetry";

export type GradientOptions = TileWrapOptions & {
  kind: "linear" | "radial";
  /** Use unwrapped pointer coordinates for a drag across a tile seam. */
  start: Point;
  end: Point;
  colors: readonly Color[];
  midpoint?: number;
  dither?: "none" | BayerMode;
  selection?: SelectionMask;
  alphaLock?: boolean;
};

function unwrap(value: number, anchor: number, period: number, wrap?: boolean): number {
  return wrap ? value + period * Math.floor((anchor - value) / period + 0.5) : value;
}

/** Paint only ramp swatches. With Alpha Lock, the destination alpha is retained. */
export function applyGradient(
  pixels: Pixels, width: number, height: number, options: GradientOptions,
): PixelEdit {
  const { start, end, colors, midpoint = 0.5, dither = "none", selection } = options;
  if (![start.x, start.y, end.x, end.y].every((coordinate) => Number.isSafeInteger(Math.round(coordinate)))) {
    throw new RangeError("Gradient handles exceed the supported pixel coordinates.");
  }
  if (colors.length === 0 || !Number.isFinite(midpoint) || midpoint < 0.01 || midpoint > 0.99) {
    throw new RangeError("A gradient requires a color ramp and a midpoint between 0.01 and 0.99.");
  }

  const edit = new PixelEditor(pixels, width, height);
  const canvas = { x: 0, y: 0, w: width, h: height };
  const bounds = selection ? intersectRects(canvas, selection.bounds) : canvas;
  const radial = options.kind === "radial";
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const spanSquared = dx * dx + dy * dy;
  const radius = Math.sqrt(spanSquared);
  // For copies in the tile preview, choose the copy nearest the radial center or drag midpoint.
  const anchorX = start.x + (radial ? 0 : dx / 2);
  const anchorY = start.y + (radial ? 0 : dy / 2);
  const last = colors.length - 1;
  for (let y = bounds.y; y < bounds.y + bounds.h; y++) {
    const offsetY = unwrap(y, anchorY, height, options.wrapY) - start.y;
    for (let x = bounds.x; x < bounds.x + bounds.w; x++) {
      if (!isSelected(selection, x, y)) continue;
      const offsetX = unwrap(x, anchorX, width, options.wrapX) - start.x;
      const t = !spanSquared ? 0 : clampUnit(radial
        ? Math.sqrt(offsetX * offsetX + offsetY * offsetY) / radius
        : (offsetX * dx + offsetY * dy) / spanSquared);
      const mapped = t <= midpoint ? t / (2 * midpoint) : 0.5 + (t - midpoint) / (2 * (1 - midpoint));
      const ramp = mapped * last;
      const lower = Math.floor(ramp);
      const threshold = dither === "none" ? 0.5 : bayerThreshold(dither, x, y);
      const chosen = lower < last && ramp - lower >= threshold ? lower + 1 : lower;
      edit.write(y * width + x, colors[chosen], options.alphaLock);
    }
  }
  return edit.finish();
}
