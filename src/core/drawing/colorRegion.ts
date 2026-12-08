import type { Pixels, Point, SelectionMask } from "../types";
import { checkTolerance, rgbaMatches } from "./color";
import { checkPixelPoint } from "./geometry";
import { checkPixels, readColor } from "./pixels";
import { resolveAxis } from "./symmetry";
import type { TileWrapOptions } from "./symmetry";
import { isSelected } from "../selection/mask";

export type ColorRegionOptions = {
  tolerance?: number;
  contiguous?: boolean;
  sampleMerged?: boolean;
  mergedPixels?: Pixels;
};

type RegionClip = TileWrapOptions & { selection?: SelectionMask };
type Span = { y: number; start: number; length: number };

export function colorSample(
  pixels: Pixels, width: number, height: number, options: ColorRegionOptions,
): Pixels {
  checkPixels(pixels, width, height);
  const sample = options.sampleMerged ? options.mergedPixels : pixels;
  if (!sample) throw new TypeError("Merged sampling requires a composited RGBA buffer.");
  if (sample !== pixels) checkPixels(sample, width, height);
  return sample;
}

/** Four-connected span BFS for local search, or an independent scan for global search. */
export function findColorRegion(
  sample: Pixels, width: number, height: number, seed: Point, options: ColorRegionOptions & RegionClip,
): Uint8Array {
  checkPixelPoint(seed);
  const tolerance = options.tolerance ?? 0;
  checkTolerance(tolerance);
  const { selection, wrapX, wrapY } = options;
  const matched = new Uint8Array(width * height);
  const sx = resolveAxis(seed.x, width, wrapX);
  const sy = resolveAxis(seed.y, height, wrapY);
  if (sx < 0 || sy < 0 || !isSelected(selection, sx, sy)) return matched;
  const reference = readColor(sample, sy * width + sx);
  const matches = (x: number, y: number) => isSelected(selection, x, y) &&
    rgbaMatches(sample, y * width + x, reference, tolerance);

  if (options.contiguous === false) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) matched[y * width + x] = Number(matches(x, y));
    }
    return matched;
  }

  const queue: Span[] = [];
  const eligible = (x: number, y: number) => !matched[y * width + x] && matches(x, y);
  const discover = (x: number, y: number) => {
    const row = y * width;
    let start = x;
    let length = 1;
    matched[row + x] = 1;
    for (let left = resolveAxis(x - 1, width, wrapX); left >= 0 && eligible(left, y);
      left = resolveAxis(left - 1, width, wrapX)) {
      matched[row + left] = 1;
      start = left;
      length++;
    }
    for (let right = resolveAxis(x + 1, width, wrapX); right >= 0 && eligible(right, y);
      right = resolveAxis(right + 1, width, wrapX)) {
      matched[row + right] = 1;
      length++;
    }
    queue.push({ y, start, length });
  };

  discover(sx, sy);
  for (let head = 0; head < queue.length; head++) {
    const { y, start, length } = queue[head];
    for (const dy of [-1, 1]) {
      const nextY = resolveAxis(y + dy, height, wrapY);
      if (nextY < 0 || nextY === y) continue;
      let x = start;
      for (let i = 0; i < length; i++) {
        if (eligible(x, nextY)) discover(x, nextY);
        x++;
        if (x === width) x = 0;
      }
    }
  }
  return matched;
}
