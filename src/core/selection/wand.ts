import type { Pixels, Point, SelectionMask } from "../types";
import { colorSample, findColorRegion } from "../drawing/colorRegion";
import type { ColorRegionOptions } from "../drawing/colorRegion";
import { createSelectionMask } from "./mask";
import type { ActiveSelection } from "./mask";

export type WandOptions = ColorRegionOptions;

/** A small raster overlay avoids tracing thousands of edges on each drag update. */
export function selectionTint(selection: SelectionMask) {
  const mask = selection?.mask;
  if (!mask?.length) return { pixels: null, count: 0 };
  const pixels = new Uint8ClampedArray(mask.length * 4);
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    count++;
    pixels[i * 4] = 40;
    pixels[i * 4 + 1] = 183;
    pixels[i * 4 + 2] = 255;
    pixels[i * 4 + 3] = 112;
  }
  return { pixels, count };
}

export function wandSelection(
  pixels: Pixels, width: number, height: number, seed: Point, options: WandOptions = {},
): ActiveSelection {
  const sample = colorSample(pixels, width, height, options);
  const matched = findColorRegion(sample, width, height, seed, options);
  return createSelectionMask({ x: 0, y: 0, w: width, h: height }, matched);
}
