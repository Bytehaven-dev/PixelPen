import type { Pixels } from "../types";

/** The last frame precedes frame zero in a looping animation. */
export function previousFrameIndex(index: number, count: number) {
  return count > 1 ? (index + count - 1) % count : -1;
}

export type FrameDiffResult = {
  overlay: Pixels;
  changedCount: number;
};

/**
 * Computes a high-contrast pixel-diff overlay comparing `current` against `previous`:
 * - Newly added or modified opaque pixels glow bright cyan (`#38bdf8`)
 * - Removed pixels (opaque in previous, transparent in current) show soft magenta (`#f43f5e`)
 * - Unchanged pixels are gently dimmed so unintended 1px boiling stands out immediately.
 */
export function computeFrameDiff(
  current: Pixels,
  previous: Pixels,
  width: number,
  height: number,
): FrameDiffResult {
  const total = width * height;
  const overlay = new Uint8ClampedArray(total * 4);
  let changedCount = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const same = current[o] === previous[o]
      && current[o + 1] === previous[o + 1]
      && current[o + 2] === previous[o + 2]
      && current[o + 3] === previous[o + 3];
    if (same) {
      if (current[o + 3] > 0) {
        // Soft dim veil over unchanged artwork so changed pixels pop
        overlay[o] = 10;
        overlay[o + 1] = 14;
        overlay[o + 2] = 22;
        overlay[o + 3] = 128;
      }
      continue;
    }
    changedCount++;
    if (current[o + 3] > 0) {
      // Added / modified pixel -> crisp luminous cyan
      overlay[o] = 56;
      overlay[o + 1] = 189;
      overlay[o + 2] = 248;
      overlay[o + 3] = 165;
    } else {
      // Erased / moved-away pixel -> crisp coral-magenta
      overlay[o] = 244;
      overlay[o + 1] = 63;
      overlay[o + 2] = 94;
      overlay[o + 3] = 145;
    }
  }
  return { overlay, changedCount };
}
