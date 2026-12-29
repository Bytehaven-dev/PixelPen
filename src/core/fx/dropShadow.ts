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
  const opacity = Math.max(0, Math.min(100, Math.round(options.opacity)));
  const selection = options.selection ?? null;
  const output = source.slice();
  if (opacity <= 0) {
    return { pixels: output, dirty: null };
  }

  const [sr, sg, sb, saRaw] = options.color;
  if (saRaw <= 0) return { pixels: output, dirty: null };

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
      const fgA = source[di + 3];
      if (fgA === 255) continue;

      // Live FX first rounds the shadow plane to RGBA8, then composites
      // the foreground over it. Even a centered shadow shows through partial alpha.
      const shadow = Math.round(srcA * saRaw * opacity / 25500) * (255 - fgA);
      if (!shadow) continue;
      const foreground = fgA * 255;
      const total = foreground + shadow;
      const r = Math.round((source[di] * foreground + sr * shadow) / total);
      const g = Math.round((source[di + 1] * foreground + sg * shadow) / total);
      const b = Math.round((source[di + 2] * foreground + sb * shadow) / total);
      const a = Math.round(total / 255);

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
