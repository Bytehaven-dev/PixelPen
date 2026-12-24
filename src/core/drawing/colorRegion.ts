import type { Pixels, Point, SelectionMask } from "../types";
import { checkTolerance, rgbaMatches } from "./color";
import { checkPixelPoint } from "./geometry";
import { checkPixels, readColor } from "./pixels";
import { resolveAxis } from "./symmetry";
import type { TileWrapOptions } from "./symmetry";
import { isSelected } from "../selection/mask";
import { offsetRegion, sealGaps } from "./regionEdges";

export type ColorRegionOptions = TileWrapOptions & {
  diagonal?: boolean;
  closeGap?: number;
  regionOffset?: number;
  tolerance?: number;
  contiguous?: boolean;
  sampleMerged?: boolean;
  mergedPixels?: Pixels;
};

type RegionClip = { selection?: SelectionMask };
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

/** Scan contiguous spans (with optional corner neighbours), or scan every pixel for global search. */
export function findColorRegion(
  sample: Pixels, width: number, height: number, seed: Point, options: ColorRegionOptions & RegionClip,
): Uint8Array {
  checkPixelPoint(seed);
  const tolerance = options.tolerance ?? 0;
  checkTolerance(tolerance);
  const { selection, wrapX, wrapY, diagonal, closeGap = 0, regionOffset = 0 } = options;
  if (!Number.isInteger(closeGap) || closeGap < 0 || closeGap > 3) throw new RangeError("Gap must be 0–3 pixels.");
  if (!Number.isInteger(regionOffset) || Math.abs(regionOffset) > 4) throw new RangeError("Offset must be −4 to 4 pixels.");
  const matched = new Uint8Array(width * height);
  const sx = resolveAxis(seed.x, width, wrapX);
  const sy = resolveAxis(seed.y, height, wrapY);
  if (sx < 0 || sy < 0 || !isSelected(selection, sx, sy)) return matched;
  const reference = readColor(sample, sy * width + sx);
  if (options.contiguous === false) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (isSelected(selection, x, y) && rgbaMatches(sample, i, reference, tolerance)) matched[i] = 1;
      }
    }
    return offsetRegion(matched, width, height, regionOffset, options);
  }

  // The common local case only visits pixels reached from the seed.
  let open: Uint8Array | undefined;
  if (closeGap) {
    open = new Uint8Array(matched.length);
    for (let i = 0; i < open.length; i++) open[i] = Number(rgbaMatches(sample, i, reference, tolerance));
    sealGaps(open, sample, width, height, closeGap, options);
    if (open[sy * width + sx] !== 1) return matched;
  }
  const queue: Span[] = [];
  const eligible = (x: number, y: number) => {
    const index = y * width + x;
    return !matched[index] && isSelected(selection, x, y)
      && (open ? open[index] === 1 : rgbaMatches(sample, index, reference, tolerance));
  };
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
  let head = 0;
  while (head < queue.length) {
    const { y, start, length } = queue[head++];
    // A diagonal checkerboard has one span per selected pixel. Release consumed batches.
    if (head === 4096) {
      queue.splice(0, head);
      head = 0;
    }
    for (const dy of [-1, 1]) {
      const nextY = resolveAxis(y + dy, height, wrapY);
      if (nextY < 0 || nextY === y) continue;
      const extendLeft = diagonal && (wrapX || start > 0);
      const extendRight = diagonal && (wrapX || start + length < width);
      let x = extendLeft ? (start || width) - 1 : start;
      const count = Math.min(width, length + Number(!!extendLeft) + Number(!!extendRight));
      for (let i = 0; i < count; i++) {
        if (eligible(x, nextY)) discover(x, nextY);
        x++;
        if (x === width) x = 0;
      }
    }
  }
  return offsetRegion(matched, width, height, regionOffset, options);
}
