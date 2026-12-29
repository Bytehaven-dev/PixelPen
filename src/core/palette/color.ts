import type { Color, Pixels } from "../types";

/** Unsigned 0xRRGGBBAA, independent of native byte order. */
export type PackedRGBA32 = number;

export function packRgba(r: number, g: number, b: number, a: number): PackedRGBA32 {
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

export function unpackRgba(color: PackedRGBA32): Color {
  return [color >>> 24, (color >>> 16) & 255, (color >>> 8) & 255, color & 255];
}

export function tryParseColor(text: string): PackedRGBA32 | undefined {
  if (typeof text !== "string") return;
  const hex = text.trim().replace(/^#/, "");
  if (!/^(?:[\da-f]{6}|[\da-f]{8})$/i.test(hex)) return;
  return Number.parseInt(hex.length === 6 ? hex + "FF" : hex, 16);
}

export function parseColor(text: string): PackedRGBA32 {
  const value = tryParseColor(text);
  if (value === undefined) throw new RangeError("无效的 RGBA 色值。");
  return value;
}

export function formatColor(color: PackedRGBA32): string {
  const hex = color.toString(16).toUpperCase().padStart(8, "0");
  return "#" + ((color & 255) === 255 ? hex.slice(0, 6) : hex);
}

export function readColor(pixels: ArrayLike<number>, offset: number): PackedRGBA32 {
  return packRgba(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]);
}

export function writeColor(pixels: Uint8ClampedArray, offset: number, color: PackedRGBA32): void {
  pixels[offset] = color >>> 24;
  pixels[offset + 1] = (color >>> 16) & 255;
  pixels[offset + 2] = (color >>> 8) & 255;
  pixels[offset + 3] = color & 255;
}

export type RgbaImage = { width: number; height: number; pixels: Pixels };
