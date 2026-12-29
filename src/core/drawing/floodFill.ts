import type { Color, Pixels, Point } from "../types";
import type { PaintOptions } from "./brushes";
import { colorSample, findColorRegion } from "./colorRegion";
import type { ColorRegionOptions } from "./colorRegion";
import { checkTolerance } from "./color";
import { checkPixelPoint } from "./geometry";
import { PixelEditor, pixelWords } from "./pixels";
import type { PixelEdit } from "./pixels";
import { createSymmetryProjector, resolveAxis } from "./symmetry";

export type FloodFillOptions = ColorRegionOptions & PaintOptions;

export function floodFill(
  pixels: Pixels, width: number, height: number, seed: Point, color: Color, options: FloodFillOptions = {},
): PixelEdit & { changed: number } {
  const sample = colorSample(pixels, width, height, options);
  const edit = new PixelEditor(pixels, width, height);
  checkTolerance(options.tolerance ?? 0);
  let changed = 0;
  const seeds = new Set<number>();
  checkPixelPoint(seed);
  const points: (Point & { ink: Color })[] = [];
  const project = createSymmetryProjector<Color>(width, height, options.symmetry, (x, y, ink, orient) => {
    points.push({ x, y, ink: orient ? orient(ink) : ink });
  }, options.normalInvertY);
  project(seed.x, seed.y, color);
  // A connected region can be hit by several oriented seeds. The first one owns the overlap.
  const filled = options.normalInvertY !== undefined && points.length > 1 ? new Uint8Array(width * height) : undefined;
  const colors = points.length > 1 && !options.regionOffset ? pixelWords(sample) : null;
  let previous: { color: number; region: Uint8Array } | undefined;
  for (const point of points) {
    const x = resolveAxis(point.x, width, options.wrapX);
    const y = resolveAxis(point.y, height, options.wrapY);
    const index = y * width + x;
    if (x < 0 || y < 0 || seeds.has(index)) continue;
    seeds.add(index);
    // Symmetry often maps many seeds into the same connected background.
    if (colors && previous?.color === colors[index] && previous.region[index]) continue;
    const region = findColorRegion(sample, width, height, { x, y }, options);
    if (colors) previous = { color: colors[index], region };
    for (let i = 0; i < region.length; i++) {
      if (!region[i] || filled?.[i]) continue;
      if (filled) filled[i] = 1;
      if (edit.write(i, point.ink, options.alphaLock)) changed++;
    }
  }
  return { ...edit.finish(), changed };
}
