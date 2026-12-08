import type { Color, Pixels } from "../types";
import { clampUnit } from "../drawing/color";
import { bayerThreshold } from "../drawing/dither";
import type { BayerMode } from "../drawing/dither";
import { checkSize } from "../drawing/pixels";
import { packRgba, parseColor, readColor, unpackRgba, writeColor } from "../palette/color";
import type { PackedRGBA32 } from "../palette/color";
import { extractPaletteFromPixels } from "../palette/ops";

export type PixelateOptions = {
  sampling?: "center" | "dominant";
  palette?: readonly (Color | string)[];
  /** Automatic palette size, with up to 64 visible swatches. */
  colorCount?: number;
  dither?: BayerMode;
  ditherStrength?: number;
};

type RgbaBytes = Uint8Array | Uint8ClampedArray;

function readSample(source: RgbaBytes, width: number, x: number, y: number): PackedRGBA32 {
  const offset = (y * width + x) * 4;
  return source[offset + 3] === 0 ? 0 : readColor(source, offset);
}

function downsample(
  source: RgbaBytes, width: number, height: number, targetW: number, targetH: number,
  sampling: NonNullable<PixelateOptions["sampling"]>,
): Pixels {
  const output = new Uint8ClampedArray(targetW * targetH * 4);
  const counts = new Map<PackedRGBA32, number>();
  for (let y = 0; y < targetH; y++) {
    const top = y * height;
    const bottom = top + height;
    const firstY = Math.floor(top / targetH);
    const lastY = Math.ceil(bottom / targetH) - 1;
    const centerY = Math.floor((top + height / 2) / targetH);
    for (let x = 0; x < targetW; x++) {
      const left = x * width;
      const right = left + width;
      const firstX = Math.floor(left / targetW);
      const lastX = Math.ceil(right / targetW) - 1;
      const centerX = Math.floor((left + width / 2) / targetW);
      const center = readSample(source, width, centerX, centerY);
      let chosen = center;
      if (sampling === "dominant" && (firstX !== lastX || firstY !== lastY)) {
        // Count overlap in integer units so partial source pixels get their exact area weight.
        counts.clear();
        let bestWeight = 0;
        for (let sy = firstY; sy <= lastY; sy++) {
          const wy = Math.min(bottom, (sy + 1) * targetH) - Math.max(top, sy * targetH);
          for (let sx = firstX; sx <= lastX; sx++) {
            const wx = Math.min(right, (sx + 1) * targetW) - Math.max(left, sx * targetW);
            const color = readSample(source, width, sx, sy);
            const weight = (counts.get(color) ?? 0) + wx * wy;
            counts.set(color, weight);
            if (weight > bestWeight || (weight === bestWeight && color === center)) {
              chosen = color;
              bestWeight = weight;
            }
          }
        }
      }
      writeColor(output, (y * targetW + x) * 4, chosen);
    }
  }
  return output;
}

type Swatch = { word: PackedRGBA32; channels: Color };
type Match = { first: PackedRGBA32; second: PackedRGBA32; fraction: number };

function swatch(word: PackedRGBA32): Swatch {
  const [r, g, b, a] = unpackRgba(word);
  const opacity = a / 255;
  return { word, channels: [r * opacity, g * opacity, b * opacity, a] };
}

function findMatch(source: Swatch, palette: readonly Swatch[], dither: boolean): Match {
  const [r, g, b, a] = source.channels;
  let nearest = palette[0];
  let second = nearest;
  let best = Infinity;
  let nextBest = Infinity;
  for (const color of palette) {
    const [cr, cg, cb, ca] = color.channels;
    const distance = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2 + (a - ca) ** 2;
    if (distance < best) {
      second = nearest;
      nextBest = best;
      nearest = color;
      best = distance;
    } else if (distance < nextBest) {
      second = color;
      nextBest = distance;
    }
  }

  let fraction = 0;
  if (dither && best > 0 && nearest !== second) {
    // Project onto the segment connecting the nearest two swatches. Bayer mixes their coverage.
    const [nr, ng, nb, na] = nearest.channels;
    const dr = second.channels[0] - nr;
    const dg = second.channels[1] - ng;
    const db = second.channels[2] - nb;
    const da = second.channels[3] - na;
    const length = dr * dr + dg * dg + db * db + da * da;
    if (length > 0) fraction = clampUnit(((r - nr) * dr + (g - ng) * dg + (b - nb) * db + (a - na) * da) / length);
  }
  return { first: nearest.word, second: second.word, fraction };
}

function packedSwatch(color: Color | string): PackedRGBA32 {
  if (typeof color === "string") return parseColor(color);
  if (color.length !== 4 || color.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) {
    throw new RangeError("Palette colors must contain four byte channels.");
  }
  return packRgba(...color);
}

/** Produce hard RGBA pixels using palette swatches and explicit transparent coverage. */
export function pixelate(
  source: RgbaBytes, width: number, height: number, targetW: number, targetH: number,
  options: PixelateOptions = {},
): Pixels {
  checkSize(width, height);
  checkSize(targetW, targetH);
  if (source.length !== width * height * 4) throw new RangeError("The source RGBA dimensions do not match.");
  const { colorCount = 16, sampling = "dominant", dither = "bayer4", ditherStrength = 0 } = options;
  const supplied = options.palette?.length ? options.palette : undefined;
  if ((!supplied && (!Number.isInteger(colorCount) || colorCount < 1 || colorCount > 64)) ||
    !Number.isFinite(ditherStrength) || ditherStrength < 0 || ditherStrength > 1) {
    throw new RangeError("Pixelation requires 1–64 automated colors and a dither strength between 0 and 1.");
  }

  const output = downsample(source, width, height, targetW, targetH, sampling);
  const palette = supplied ?? extractPaletteFromPixels([output], colorCount);
  const packed = [...new Set(palette.map(packedSwatch))];
  const clear = packed.find((word) => (word & 255) === 0) ?? 0;
  const visible = packed.filter((word) => (word & 255) !== 0).map(swatch);
  const cache = new Map<PackedRGBA32, Match>();
  for (let y = 0; y < targetH; y++) {
    for (let x = 0; x < targetW; x++) {
      const offset = (y * targetW + x) * 4;
      const word = readColor(output, offset);
      if (word === 0 || visible.length === 0) {
        writeColor(output, offset, clear);
        continue;
      }
      let match = cache.get(word);
      if (!match) {
        match = findMatch(swatch(word), visible, ditherStrength > 0);
        if (cache.size < 4096) cache.set(word, match);
      }
      const chosen = match.fraction > 0 && match.fraction * ditherStrength >= bayerThreshold(dither, x, y)
        ? match.second : match.first;
      writeColor(output, offset, chosen);
    }
  }
  return output;
}
