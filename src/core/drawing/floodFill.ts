import type { Color, Pixels, Point } from "../types";
import type { PaintOptions } from "./brushes";
import { colorSample, findColorRegion } from "./colorRegion";
import type { ColorRegionOptions } from "./colorRegion";
import { checkTolerance } from "./color";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";
import { resolveAxis, symmetryPoints } from "./symmetry";

export type FloodFillOptions = ColorRegionOptions & PaintOptions;

export function floodFill(
  pixels: Pixels, width: number, height: number, seed: Point, color: Color, options: FloodFillOptions = {},
): PixelEdit {
  const sample = colorSample(pixels, width, height, options);
  const edit = new PixelEditor(pixels, width, height);
  checkTolerance(options.tolerance ?? 0);
  const seeds = new Set<number>();
  for (const point of symmetryPoints(seed, width, height, options.symmetry)) {
    const x = resolveAxis(point.x, width, options.wrapX);
    const y = resolveAxis(point.y, height, options.wrapY);
    if (x < 0 || y < 0 || seeds.has(y * width + x)) continue;
    seeds.add(y * width + x);
    const region = findColorRegion(sample, width, height, { x, y }, options);
    for (let i = 0; i < region.length; i++) {
      if (region[i]) edit.write(i, color, options.alphaLock);
    }
  }
  return edit.finish();
}
