import type { Color, Pixels, SelectionMask } from "../types";
import { byte } from "../drawing/color";
import { checkPixels } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { isSelected } from "../selection/mask";

export type QuantizeDither = "none" | "bayer2" | "bayer4" | "floydSteinberg";

const BAYER2 = [
  [0, 2],
  [3, 1],
];
const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

function nearestPaletteColor(r: number, g: number, b: number, palette: readonly Color[]): Color {
  let best = palette[0];
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const c = palette[i];
    // Perceptually weighted RGB distance
    const dr = r - c[0];
    const dg = g - c[1];
    const db = b - c[2];
    const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
      if (dist === 0) break;
    }
  }
  return best;
}

/**
 * Quantizes opaque pixels inside a cel/selection to the active palette using
 * nearest color, ordered Bayer dithering, or Floyd-Steinberg error diffusion.
 */
export function quantizeToPalette(
  source: Pixels,
  width: number,
  height: number,
  palette: readonly Color[],
  dither: QuantizeDither = "none",
  strength = 64,
  selection: SelectionMask = null,
): PixelEdit {
  checkPixels(source, width, height);
  const output = source.slice();
  const opaquePalette = palette.filter((c) => c[3] > 0);
  if (!opaquePalette.length) return { pixels: output, dirty: null };

  let minX = width, minY = height, maxX = -1, maxY = -1;
  const spread = Math.max(0, Math.min(128, strength));

  if (dither === "floydSteinberg") {
    const buf = new Float32Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      buf[i * 3] = source[i * 4];
      buf[i * 3 + 1] = source[i * 4 + 1];
      buf[i * 3 + 2] = source[i * 4 + 2];
    }
    const factor = spread / 64;
    const diffuse = (nx: number, ny: number, er: number, eg: number, eb: number, weight: number) => {
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) return;
      if (source[(ny * width + nx) * 4 + 3] === 0 || !isSelected(selection, nx, ny)) return;
      const idx = (ny * width + nx) * 3;
      buf[idx] += er * weight * factor;
      buf[idx + 1] += eg * weight * factor;
      buf[idx + 2] += eb * weight * factor;
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pi = y * width + x;
        const a = source[pi * 4 + 3];
        if (a === 0 || !isSelected(selection, x, y)) continue;
        const r = byte(buf[pi * 3]);
        const g = byte(buf[pi * 3 + 1]);
        const b = byte(buf[pi * 3 + 2]);
        const [nr, ng, nb] = nearestPaletteColor(r, g, b, opaquePalette);
        const er = r - nr;
        const eg = g - ng;
        const eb = b - nb;
        diffuse(x + 1, y, er, eg, eb, 7 / 16);
        diffuse(x - 1, y + 1, er, eg, eb, 3 / 16);
        diffuse(x, y + 1, er, eg, eb, 5 / 16);
        diffuse(x + 1, y + 1, er, eg, eb, 1 / 16);
        const o = pi * 4;
        if (nr !== output[o] || ng !== output[o + 1] || nb !== output[o + 2]) {
          output[o] = nr;
          output[o + 1] = ng;
          output[o + 2] = nb;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pi = y * width + x;
        const o = pi * 4;
        if (source[o + 3] === 0 || !isSelected(selection, x, y)) continue;
        let bias = 0;
        if (dither === "bayer2") {
          bias = (BAYER2[y & 1][x & 1] / 4 - 0.375) * spread;
        } else if (dither === "bayer4") {
          bias = (BAYER4[y & 3][x & 3] / 16 - 0.46875) * spread;
        }
        const [nr, ng, nb] = nearestPaletteColor(
          byte(source[o] + bias),
          byte(source[o + 1] + bias),
          byte(source[o + 2] + bias),
          opaquePalette,
        );
        if (nr !== output[o] || ng !== output[o + 1] || nb !== output[o + 2]) {
          output[o] = nr;
          output[o + 1] = ng;
          output[o + 2] = nb;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  return {
    pixels: output,
    dirty: maxX >= minX ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
  };
}
