import type { Pixels, Rect, SelectionMask } from "../types";
import { isSelected } from "./mask";

export type ShearAnchor = "bottom" | "center" | "top";

export type ShearOptions = {
  /** Horizontal pixel shear across the full bounding height (positive leans top rightward). */
  skewX: number;
  /** Vertical pixel shear across the full bounding width (positive lifts right edge upward). */
  skewY: number;
  /** Anchor row/column that remains stationary (default "bottom" keeps character feet planted). */
  anchor?: ShearAnchor;
};

export type ShearResult = {
  pixels: Pixels;
  dirty: Rect | null;
  changedPixels: number;
};

/**
 * Nearest-neighbor integer pixel shear (skew) with zero blurry anti-aliasing.
 * Anchor "bottom" keeps character feet planted while leaning the upper body forward/backward;
 * "center" shears symmetrically around the sprite center.
 */
export function shearPixels(
  source: Pixels,
  width: number,
  height: number,
  options: ShearOptions,
  clip?: Rect | SelectionMask,
): ShearResult {
  const selection = clip && "mask" in clip ? clip : null;
  const region = clip && "bounds" in clip ? clip.bounds : clip;
  const sx = Math.round(options.skewX);
  const sy = Math.round(options.skewY);
  const anchor = options.anchor ?? "bottom";
  if (sx === 0 && sy === 0) {
    return { pixels: source.slice(), dirty: null, changedPixels: 0 };
  }

  // Compute active non-transparent bounding box inside region (or full canvas)
  const rx0 = region ? Math.max(0, region.x) : 0;
  const ry0 = region ? Math.max(0, region.y) : 0;
  const rx1 = region ? Math.min(width, region.x + region.w) : width;
  const ry1 = region ? Math.min(height, region.y + region.h) : height;

  let minX = rx1;
  let minY = ry1;
  let maxX = rx0 - 1;
  let maxY = ry0 - 1;
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      if (source[(y * width + x) * 4 + 3] > 0 && isSelected(selection, x, y)) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { pixels: source.slice(), dirty: null, changedPixels: 0 };
  }

  const boxW = Math.max(1, maxX - minX);
  const boxH = Math.max(1, maxY - minY);
  const anchorY = anchor === "bottom" ? maxY : anchor === "top" ? minY : (minY + maxY) / 2;
  const anchorX = anchor === "top" ? minX : anchor === "bottom" ? (minX + maxX) / 2 : (minX + maxX) / 2;

  const out = source.slice();
  // Clear source pixels inside the active region first so sheared pixels move cleanly
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      if (!isSelected(selection, x, y)) continue;
      const o = (y * width + x) * 4;
      out[o] = 0;
      out[o + 1] = 0;
      out[o + 2] = 0;
      out[o + 3] = 0;
    }
  }

  // Inverse mapping prevents gaps/holes during integer nearest-neighbor shear
  const shearSlopeX = sx / boxH;
  const shearSlopeY = sy / boxW;
  let dMinX = width;
  let dMinY = height;
  let dMaxX = -1;
  let dMaxY = -1;
  let changed = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isSelected(selection, x, y)) continue;
      // Undo Y shear then X shear cleanly around anchor
      const srcY = Math.round(y + (x - anchorX) * shearSlopeY);
      const srcX = Math.round(x - (anchorY - srcY) * shearSlopeX);
      if (srcX >= rx0 && srcX < rx1 && srcY >= ry0 && srcY < ry1 && isSelected(selection, srcX, srcY)) {
        const s = (srcY * width + srcX) * 4;
        if (source[s + 3] > 0) {
          const d = (y * width + x) * 4;
          out[d] = source[s];
          out[d + 1] = source[s + 1];
          out[d + 2] = source[s + 2];
          out[d + 3] = source[s + 3];
        }
      }
      const d = (y * width + x) * 4;
      if (
        out[d] !== source[d]
        || out[d + 1] !== source[d + 1]
        || out[d + 2] !== source[d + 2]
        || out[d + 3] !== source[d + 3]
      ) {
        changed++;
        if (x < dMinX) dMinX = x;
        if (y < dMinY) dMinY = y;
        if (x > dMaxX) dMaxX = x;
        if (y > dMaxY) dMaxY = y;
      }
    }
  }

  return {
    pixels: out,
    dirty: dMaxX >= dMinX ? { x: dMinX, y: dMinY, w: dMaxX - dMinX + 1, h: dMaxY - dMinY + 1 } : null,
    changedPixels: changed,
  };
}
