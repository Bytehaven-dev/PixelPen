import type { Color, Pixels, SelectionMask } from "../types";
import { byte, checkTolerance, hsvToRgb, rgbaMatches, rgbToHsv } from "../drawing/color";
import type { RGB } from "../drawing/color";
import { PixelEditor, readColor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { isSelected } from "../selection/mask";

export type HsvAdjustment = { hue?: number; saturation?: number; value?: number };
export type BrightnessContrast = { brightness?: number; contrast?: number };

function adjustVisible(
  pixels: Pixels, width: number, height: number, selection: SelectionMask,
  change: (color: RGB) => RGB,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (pixels[i * 4 + 3] === 0 || !isSelected(selection, x, y)) continue;
      const [r, g, b, a] = readColor(pixels, i);
      edit.write(i, [...change([r, g, b]), a]);
    }
  }
  return edit.finish();
}

export function adjustHsv(
  pixels: Pixels, width: number, height: number, adjustment: HsvAdjustment, selection: SelectionMask = null,
): PixelEdit {
  const { hue = 0, saturation = 0, value = 0 } = adjustment;
  if (![hue, saturation, value].every(Number.isFinite) || Math.abs(saturation) > 1 || Math.abs(value) > 1) {
    throw new RangeError("HSV adjustment requires a finite hue and saturation/value deltas in -1..1.");
  }
  return adjustVisible(pixels, width, height, selection, (rgb) => {
    const { h, s, v } = rgbToHsv(rgb);
    return hsvToRgb({ h: h + hue, s: s + saturation, v: v + value });
  });
}

export function adjustBrightnessContrast(
  pixels: Pixels, width: number, height: number, adjustment: BrightnessContrast, selection: SelectionMask = null,
): PixelEdit {
  const { brightness = 0, contrast = 0 } = adjustment;
  if (!Number.isFinite(brightness) || Math.abs(brightness) > 255 ||
    !Number.isFinite(contrast) || Math.abs(contrast) > 1) {
    throw new RangeError("Brightness must be in -255..255 and contrast in -1..1.");
  }
  const channel = (v: number) => byte((v - 127.5) * (1 + contrast) + 127.5 + brightness);
  return adjustVisible(pixels, width, height, selection, ([r, g, b]) => [channel(r), channel(g), channel(b)]);
}

export function replaceColor(
  pixels: Pixels, width: number, height: number, source: Color, replacement: Color,
  tolerance = 0, selection: SelectionMask = null,
): PixelEdit {
  checkTolerance(tolerance);
  const edit = new PixelEditor(pixels, width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (isSelected(selection, x, y) && rgbaMatches(pixels, i, source, tolerance)) edit.write(i, replacement);
    }
  }
  return edit.finish();
}

export function grayscale(
  pixels: Pixels, width: number, height: number, selection: SelectionMask = null,
): PixelEdit {
  return adjustVisible(pixels, width, height, selection, ([r, g, b]) => {
    const light = byte(0.2126 * r + 0.7152 * g + 0.0722 * b);
    return [light, light, light];
  });
}

export function invertColors(
  pixels: Pixels, width: number, height: number, selection: SelectionMask = null,
): PixelEdit {
  return adjustVisible(pixels, width, height, selection, ([r, g, b]) => [255 - r, 255 - g, 255 - b]);
}
