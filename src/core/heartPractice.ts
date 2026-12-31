import { findColorRegion } from "./drawing/colorRegion";
import type { Pixels } from "./types";

// The welcome animation and the floating reference use the same 11×11 pattern.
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
export const HEART_TRACE = [
  [5, 3], [4, 2], [3, 1], [2, 1], [1, 2], [1, 3], [1, 4], [1, 5],
  [2, 6], [3, 7], [4, 8], [5, 9], [6, 8], [7, 7], [8, 6], [9, 5],
  [9, 4], [9, 3], [9, 2], [8, 1], [7, 1], [6, 2],
] as const;

/** Suggest a neighboring cell only while the user follows the example. Freehand shapes still work. */
export function nextHeartCell(pixels: Pixels, mirrored = false) {
  if (pixels.length !== HEART_SIDE * HEART_SIDE * 4) return;
  // Look up canvas ink in template coordinates. The board mirrors both the
  // template and its cue together, so the returned cell stays in this space.
  const hasInk = (x: number, y: number) =>
    pixels[(y * HEART_SIDE + (mirrored ? HEART_SIDE - 1 - x : x)) * 4 + 3] !== 0;
  let painted = 0;
  for (let y = 0; y < HEART_SIDE; y++) for (let x = 0; x < HEART_SIDE; x++) {
    if (!hasInk(x, y)) continue;
    if (HEART_ROWS[y][x] !== "#") return;
    painted++;
  }
  const at = HEART_TRACE.findIndex(([x, y], i) => {
    const [prevX, prevY] = HEART_TRACE[(i + HEART_TRACE.length - 1) % HEART_TRACE.length];
    return !hasInk(x, y) && (!painted || hasInk(prevX, prevY));
  });
  if (at >= 0) {
    const [x, y] = HEART_TRACE[at];
    return { x, y };
  }
}

const PAPER_RGB: readonly [number, number, number] = [255, 245, 240];
const OUTLINE_RGB: readonly [number, number, number] = [113, 36, 67];
const FILL_RGB: readonly [number, number, number] = [242, 83, 114];
const GRID_PAPER_RGB: readonly [number, number, number] = [232, 211, 212];
const GRID_OUTLINE_RGB: readonly [number, number, number] = [139, 64, 94];
const GRID_FILL_RGB: readonly [number, number, number] = [221, 71, 102];

/** Render the 11×11 heart practice template into a crisp RGBA bitmap with subtle 1px cell gridlines for ReferenceBoard. */
export function heartReferenceImage(filled: boolean, name: string, cellSize = 16) {
  const size = HEART_SIDE * cellSize;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let cy = 0; cy < HEART_SIDE; cy++) {
    const row = HEART_ROWS[cy];
    for (let cx = 0; cx < HEART_SIDE; cx++) {
      const cell = row[cx];
      const base = cell === "#" ? OUTLINE_RGB : cell === "+" && filled ? FILL_RGB : PAPER_RGB;
      const grid = cell === "#" ? GRID_OUTLINE_RGB : cell === "+" && filled ? GRID_FILL_RGB : GRID_PAPER_RGB;
      for (let py = 0; py < cellSize; py++) {
        const y = cy * cellSize + py;
        const onHGrid = py === 0 && cy > 0;
        for (let px = 0; px < cellSize; px++) {
          const x = cx * cellSize + px;
          const rgb = onHGrid || (px === 0 && cx > 0) ? grid : base;
          const idx = (y * size + x) * 4;
          pixels[idx] = rgb[0];
          pixels[idx + 1] = rgb[1];
          pixels[idx + 2] = rgb[2];
          pixels[idx + 3] = 255;
        }
      }
    }
  }
  return { id: filled ? "heart-filled" : "heart-outline", name, width: size, height: size, pixels, cellSize };
}

export type HeartProgress = { state: "blank" | "open" | "spill" | "filled" | "custom" } | { state: "closed"; inside: number };

// A transparent rim lets us start the same four-way flood as the bucket
// even when the drawing touches a canvas edge. Any enclosed shape works.
export function heartProgress(pixels: Pixels, width: number, height: number, fill?: readonly number[]): HeartProgress {
  if (width !== HEART_SIDE || height !== HEART_SIDE || pixels.length !== width * height * 4) return { state: "custom" };
  const stride = width + 2;
  const mask = new Uint8ClampedArray(stride * stride * 4);
  let painted = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!pixels[(y * width + x) * 4 + 3]) continue;
    mask[((y + 1) * stride + x + 1) * 4 + 3] = 255;
    painted++;
  }
  if (!painted) return { state: "blank" };
  const ink = (i: number) => !!pixels[i * 4 + 3];
  const edge = (i: number) => i < width || i >= width * (height - 1) || i % width === 0 || i % width === width - 1;
  // Only fresh bucket ink reaching the outside rim can be a spill. Erasing
  // either the fill or its boundary returns the lesson to the current outline.
  const covered = fill?.length && fill.every(ink) ? fill : undefined;
  if (covered?.some(edge)) return { state: "spill" };
  const outside = findColorRegion(mask, stride, stride, { x: 0, y: 0 }, {});
  const index = outside.findIndex((value, i) => !value && !mask[i * 4 + 3]);
  if (index !== -1) return { state: "closed", inside: (Math.floor(index / stride) - 1) * width + (index % stride - 1) };
  if (covered?.every(i => ink(i - 1) && ink(i + 1) && ink(i - width) && ink(i + width))) return { state: "filled" };
  return { state: "open" };
}
