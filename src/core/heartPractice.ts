import { findColorRegion } from "./drawing/colorRegion";
import type { Pixels } from "./types";

// This is a reference in the practice strip, never a layer or a canvas stamp.
export const HEART_ROWS = [
  "...........",
  "..##...##..",
  ".#++#.#++#.",
  ".#+++#+++#.",
  ".#+++++++#.",
  ".#+++++++#.",
  "..#+++++#..",
  "...#+++#...",
  "....#+#....",
  ".....#.....",
  "...........",
] as const;
export const HEART_SIDE = HEART_ROWS.length;
export const HEART_INK = { pencil: "#712443", fill: "#F25372" } as const;

export type HeartProgress = { state: "blank" | "open" | "spill" | "filled" | "custom" } | { state: "closed"; inside: number };

// A transparent rim lets us start the same four-way flood as the bucket
// even when the drawing touches a canvas edge. Any enclosed shape works.
export function heartProgress(pixels: Pixels, width: number, height: number, fillSeed?: number): HeartProgress {
  if (width !== HEART_SIDE || height !== HEART_SIDE || pixels.length !== width * height * 4) return { state: "custom" };
  const stride = width + 2;
  const mask = new Uint8ClampedArray(stride * stride * 4);
  let painted = 0;
  let corners = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!pixels[(y * width + x) * 4 + 3]) continue;
    mask[((y + 1) * stride + x + 1) * 4 + 3] = 255;
    painted++;
    if ((!x || x === width - 1) && (!y || y === height - 1)) corners++;
  }
  if (!painted) return { state: "blank" };
  if (corners === 4) return { state: "spill" };
  if (fillSeed !== undefined && pixels[fillSeed * 4 + 3]) return { state: "filled" };
  const outside = findColorRegion(mask, stride, stride, { x: 0, y: 0 }, {});
  const index = outside.findIndex((value, i) => !value && !mask[i * 4 + 3]);
  if (index === -1) return { state: "open" };
  return { state: "closed", inside: (Math.floor(index / stride) - 1) * width + (index % stride - 1) };
}
