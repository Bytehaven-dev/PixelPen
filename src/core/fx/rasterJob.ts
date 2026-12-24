import { rasterizeIsoCube } from "../drawing/isoGrid";
import { generateHueShiftRamp } from "../palette/hueShift";
import { shearPixels } from "../selection/shear";
import { adjustBrightnessContrast, adjustHsv, grayscale, invertColors, replaceColor } from "./colorAdjust";
import { applyDropShadow } from "./dropShadow";
import { applyOutline } from "./outline";
import { quantizeToPalette } from "./quantize";
import type { QuantizeDither } from "./quantize";
import { parseColor, unpackRgba } from "../palette/color";
import { offsetCanvas } from "./canvasOps";
import { removeIsolatedPixels } from "./cleanup";
import { pixelate } from "./pixelate";
import type { PixelateOptions } from "./pixelate";
import type { Pixels, SelectionMask } from "../types";

export type OperationKind = "outline" | "dropShadow" | "quantize" | "shear" | "isoCube" | "hsv" | "contrast" | "replace" | "offset" | "trim" | "scale" | "template" | "slice";
export type OperationValues = { a: number; b: number; c: number; mode: string; scope: string; source: string; color: string };

export type FilterKind = Exclude<OperationKind, "trim" | "scale" | "template" | "slice"> | "gray" | "invert" | "stray";
export type RasterJob = { width: number; height: number } & (
  | { kind: FilterKind; values?: OperationValues; palette: readonly string[]; mask: SelectionMask }
  | { kind: "pixelate"; w: number; h: number; options: PixelateOptions }
);

export function applyRasterFilter(job: RasterJob, pixels: Pixels): Pixels {
  const { kind, width, height } = job;
  if (kind === "pixelate") return pixelate(pixels, width, height, job.w, job.h, job.options);
  const { mask } = job;
  if (kind === "gray") return grayscale(pixels, width, height, mask).pixels;
  if (kind === "invert") return invertColors(pixels, width, height, mask).pixels;
  if (kind === "stray") return removeIsolatedPixels(pixels, width, height, mask).pixels;
  if (!job.values) throw new Error("Missing filter parameters");
  const { a, b, c, mode, source, color } = job.values;
  switch (kind) {
    case "outline":
      return applyOutline(pixels, width, height, {
        selection: mask, neighbors: a === 8 ? 8 : 4, placement: mode.endsWith("inner") ? "inner" : "outer",
        ...(mode.startsWith("selective") ? { mode: "selective" } : { mode: "solid", color: unpackRgba(parseColor(color)) }),
      }).pixels;
    case "dropShadow":
      return applyDropShadow(pixels, width, height, {
        offsetX: a, offsetY: b, color: unpackRgba(parseColor(color)), opacity: c, selection: mask,
      }).pixels;
    case "quantize": {
      const paletteColors = job.palette.map((hex) => unpackRgba(parseColor(hex)));
      const dither: QuantizeDither = mode === "bayer2" || mode === "bayer4" || mode === "floydSteinberg" ? mode : "none";
      return quantizeToPalette(pixels, width, height, paletteColors, dither, a, mask).pixels;
    }
    case "shear":
      return shearPixels(
        pixels,
        width,
        height,
        { skewX: a, skewY: b, anchor: mode === "top" || mode === "center" ? mode : "bottom" },
        mask?.bounds,
      ).pixels;
    case "isoCube": {
      const ramp = generateHueShiftRamp(source, {
        steps: 5,
        shadowShiftDeg: 28,
        highlightShiftDeg: 22,
        contrast: 0.30,
        saturationBoost: 0.14,
        autoWarmCool: true,
      });
      const outlineRgba = c !== 0 ? unpackRgba(parseColor(ramp[0])) : null;
      return rasterizeIsoCube(width, height, a, b, {
        top: unpackRgba(parseColor(ramp[3])),
        left: unpackRgba(parseColor(ramp[2])),
        right: unpackRgba(parseColor(ramp[1])),
        outline: outlineRgba,
      }, pixels);
    }
    case "hsv": return adjustHsv(pixels, width, height, { hue: a, saturation: b / 100, value: c / 100 }, mask).pixels;
    case "contrast": return adjustBrightnessContrast(pixels, width, height, { brightness: a, contrast: b }, mask).pixels;
    case "replace": return replaceColor(pixels, width, height, unpackRgba(parseColor(source)), unpackRgba(parseColor(color)), a, mask).pixels;
    case "offset": return offsetCanvas(pixels, width, height, a, b).pixels;
  }
}
