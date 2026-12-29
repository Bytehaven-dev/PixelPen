import { validSide } from "../canvasSize";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { MAX_SIDE } from "../types";
import type { Color, Pixels } from "../types";
import { pixelFonts } from "./pixelFonts";
import type { PixelFontId } from "./pixelFonts";

export type PixelTextOptions = {
  font?: PixelFontId;
  color?: Color;
  scale?: number;
  /** Output pixels, with no trailing space after the last glyph. Defaults to the scale. */
  letterSpacing?: number;
  lineSpacing?: number;
  align?: "left" | "center" | "right";
  outline?: Color;
  shadow?: Color;
};

const white: Color = [255, 255, 255, 255];

export type PixelTextRaster = { pixels: Pixels; w: number; h: number; fill: Uint8Array };

/** Validate the final scaled raster, including effects, before allocating any image buffers. */
export function validatePixelTextSize(w: number, h: number): Result<void> {
  if (validSide(w) && validSide(h)) return { ok: true, value: undefined };
  return { ok: false, error: projectError("LIMIT_EXCEEDED",
    `文字尺寸为 ${w} × ${h} 像素，请减少文字、倍率或字距，每边最多 ${MAX_SIDE} 像素。`,
    `Text is ${w} × ${h} px. Reduce the text, scale or spacing to fit ${MAX_SIDE} px per side.`) };
}

/** Compatibility for callers that assert the dimensions of a known raster. */
export function assertPixelTextSize(w: number, h: number): void {
  const size = validatePixelTextSize(w, h);
  if (!size.ok) throw asRangeError(size.error);
}

/** Rasterize monochrome bitmaps with a one-pixel outline and a hard (+1, +1) shadow. */
export function rasterizePixelTextResult(
  text: string, options: PixelTextOptions = {},
): Result<PixelTextRaster> {
  const { font = "mini5x7", color = white, scale = 1, letterSpacing = scale,
    lineSpacing = scale, align = "left", outline, shadow } = options;
  if (!Object.hasOwn(pixelFonts, font) || !Number.isInteger(scale) || scale < 1 || scale > 4 ||
    ![letterSpacing, lineSpacing].every((spacing) => Number.isSafeInteger(spacing) && spacing >= 0)) {
    return { ok: false, error: projectError("INVALID_INPUT", "请选择内置字体、1 至 4 倍缩放和非负整数字距。",
      "Choose a built-in font, a scale of 1–4 and nonnegative integer spacing.") };
  }
  if (!text.length) return { ok: true, value: { pixels: new Uint8ClampedArray(4), w: 1, h: 1, fill: new Uint8Array(1) } };

  const bitmap = pixelFonts[font];
  const lines = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n").map((line) => Array.from(line));
  const cellW = bitmap.w * scale;
  const cellH = bitmap.h * scale;
  const rowWidths = lines.map((line) => line.length * cellW + Math.max(0, line.length - 1) * letterSpacing);
  const bodyW = rowWidths.reduce((a, b) => Math.max(a, b), 1);
  const border = outline?.[3] ? 1 : 0;
  const drop = shadow?.[3] ? 1 : 0;
  const w = bodyW + border * 2 + drop;
  const h = lines.length * cellH + (lines.length - 1) * lineSpacing + border * 2 + drop;
  const size = validatePixelTextSize(w, h);
  if (!size.ok) return size;
  const fill = new Uint8Array(w * h);

  for (let line = 0; line < lines.length; line++) {
    const gap = bodyW - rowWidths[line];
    const alignX = align === "right" ? gap : align === "center" ? Math.floor(gap / 2) : 0;
    const top = border + line * (cellH + lineSpacing);
    for (let index = 0; index < lines[line].length; index++) {
      const glyph = bitmap.glyphs[lines[line][index]] ?? bitmap.glyphs["?"];
      const left = border + alignX + index * (cellW + letterSpacing);
      for (let row = 0; row < bitmap.h; row++) {
        for (let col = 0; col < bitmap.w; col++) {
          if (!(glyph[row] & (1 << (bitmap.w - 1 - col)))) continue;
          const start = (top + row * scale) * w + left + col * scale;
          for (let yy = 0; yy < scale; yy++) fill.fill(1, start + yy * w, start + yy * w + scale);
        }
      }
    }
  }

  return { ok: true, value: renderPixelTextMask(fill, w, h, { color, outline, shadow }) };
}

/** Fixed built-in font strips and existing consumers expect a raster or RangeError. */
export function rasterizePixelText(text: string, options?: PixelTextOptions): PixelTextRaster {
  const raster = rasterizePixelTextResult(text, options);
  if (!raster.ok) throw asRangeError(raster.error);
  return raster.value;
}

/** Both fonts supply a padded glyph mask. The shadow follows the outlined silhouette. */
export function renderPixelTextMask(fill: Uint8Array, w: number, h: number, options: PixelTextOptions) {
  const { color = white, outline, shadow } = options;
  const border = outline?.[3], drop = shadow?.[3];
  const silhouette = border ? new Uint8Array(fill.length) : fill;
  if (border) {
    for (let i = 0; i < fill.length; i++) {
      if (!fill[i]) continue;
      for (let dy = -1; dy <= 1; dy++) silhouette.fill(1, i + dy * w - 1, i + dy * w + 2);
    }
  }
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < silhouette.length; i++) {
    // Self and outline are in front of the displaced silhouette.
    if (fill[i]) pixels.set(color, i * 4);
    else if (border && silhouette[i]) pixels.set(outline!, i * 4);
    else if (drop && i % w && i > w && silhouette[i - w - 1]) pixels.set(shadow!, i * 4);
  }
  return { pixels, w, h, fill };
}
