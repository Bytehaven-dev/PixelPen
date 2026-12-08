import type { Color, Pixels } from "../types";
import { mod } from "./geometry";

export type RGB = readonly [number, number, number];
export type HSV = { h: number; s: number; v: number };

export const clampUnit = (value: number): number => Math.min(1, Math.max(0, value));
export const byte = (value: number): number => Math.round(Math.min(255, Math.max(0, value)));

export function rgbToHsv([r, g, b]: RGB): HSV {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  const v = max / 255;
  if (delta === 0) return { h: 0, s: 0, v };
  const sector = max === r ? (g - b) / delta
    : max === g ? (b - r) / delta + 2
      : (r - g) / delta + 4;
  return { h: mod(sector * 60, 360), s: delta / max, v };
}

export function hsvToRgb({ h, s, v }: HSV): RGB {
  s = clampUnit(s);
  v = clampUnit(v);
  const hue = mod(h, 360) / 60;
  const channel = (phase: number) => {
    const k = mod(hue + phase, 6);
    return byte(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [channel(5), channel(3), channel(1)];
}

export function shiftHueToward(hue: number, target: number, step: number): number {
  const distance = mod(target - hue + 180, 360) - 180;
  return mod(hue + Math.sign(distance) * Math.min(Math.abs(distance), Math.max(0, step)), 360);
}

/** A 0..255 tolerance is the mean absolute difference across RGBA channels. */
export function rgbaMatches(
  pixels: Pixels, index: number, [r, g, b, a]: Color, tolerance: number,
): boolean {
  const i = index * 4;
  return Math.abs(pixels[i] - r) + Math.abs(pixels[i + 1] - g) +
    Math.abs(pixels[i + 2] - b) + Math.abs(pixels[i + 3] - a) <= tolerance * 4;
}

export function checkTolerance(tolerance: number) {
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new RangeError("Color tolerance must be between 0 and 255.");
  }
}
