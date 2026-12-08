import type { Pixels, Point } from "../types";
import { colorSample, findColorRegion } from "../drawing/colorRegion";
import type { ColorRegionOptions } from "../drawing/colorRegion";
import { createSelectionMask } from "./mask";
import type { ActiveSelection } from "./mask";

export type WandOptions = ColorRegionOptions;

export function wandSelection(
  pixels: Pixels, width: number, height: number, seed: Point, options: WandOptions = {},
): ActiveSelection {
  const sample = colorSample(pixels, width, height, options);
  const matched = findColorRegion(sample, width, height, seed, options);
  return createSelectionMask({ x: 0, y: 0, w: width, h: height }, matched);
}
