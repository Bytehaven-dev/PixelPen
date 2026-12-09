import type { Color, Pixels, SelectionMask } from "../types";
import { checkPixels } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { isSelected } from "../selection/mask";

export type DropShadowOptions = {
  offsetX: number;
  offsetY: number;
  color: Color;
  opacity: number; // 0..100
  selection?: SelectionMask;
};

/**
 * Applies a crisp pixel-art drop shadow behind opaque pixels in the active cel/selection.
 * Source artwork is preserved intact on top; shadow blends cleanly over existing background pixels.
 */
export function applyDropShadow(
  source: Pixels,
  width: number,
  height: number,
  options: DropShadowOptions,
): PixelEdit {
  checkPixels(source, width, height);
  const ox = Math.round(options.offsetX);
  const oy = Math.round(options.offsetY);
  const opacity = Math.max(0, Math.min(100, options.opacity)) / 100;
  const selection = options.selection ?? null;
  const output = source.slice();
  if (opacity <= 0 || (ox === 0 && oy === 0)) {
    return { pixels: output, dirty: null };
  }

  const [sr, sg, sb, saRaw] = options.color;
  const shadowAlphaScale = (saRaw / 255) * opacity;
  if (shadowAlphaScale <= 0) return { pixels: output, dirty: null };

  let minX = width, minY = height, maxX = -1, maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isSelected(selection, x, y)) continue;
      const srcX = x - ox;
      const srcY = y - oy;
      if (srcX < 0 || srcX >= width || srcY < 0 || srcY >= height) continue;
      if (!isSelected(selection, srcX, srcY)) continue;

      const srcA = source[(srcY * width + srcX) * 4 + 3];
      if (srcA === 0) continue;

      const di = (y * width + x) * 4;
      const fgA = source[di + 3] / 255;
      if (fgA >= 1) continue; // Completely covered by opaque artwork above

      const shA = (srcA / 255) * shadowAlphaScale;
      // Composite shadow BEHIND existing pixel (Porter-Duff destination-over for shadow, then fg over shadow)
      const outA = fgA + shA * (1 - fgA);
      if (outA <= 0) continue;
      const r = Math.round((source[di] * fgA + sr * shA * (1 - fgA)) / outA);
      const g = Math.round((source[di + 1] * fgA + sg * shA * (1 - fgA)) / outA);
      const b = Math.round((source[di + 2] * fgA + sb * shA * (1 - fgA)) / outA);
      const a = Math.round(outA * 255);

      if (r !== output[di] || g !== output[di + 1] || b !== output[di + 2] || a !== output[di + 3]) {
        output[di] = r;
        output[di + 1] = g;
        output[di + 2] = b;
        output[di + 3] = a;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  return {
    pixels: output,
    dirty: maxX >= minX ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
  };
}
