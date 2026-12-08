import type { Point } from "../types";

export const FLAT_NORMAL_COLOR = "#8080FF";
export type NormalRgb = readonly [r: number, g: number, b: number];

/** Encode a unit normal component into one normal-map channel. */
export function encodeNormalChannel(component: number): number {
  return Math.round((component * 0.5 + 0.5) * 255);
}

export function normalRgbToHex(rgb: NormalRgb): string {
  return "#" + rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** Coordinates are in sphere radii relative to its center, with y down in the UI. */
export function normalBallRgb(x: number, y: number, invertY = false): NormalRgb {
  const radiusSquared = x * x + y * y;
  const scale = radiusSquared > 1 ? 1 / Math.sqrt(radiusSquared) : 1;
  return [
    encodeNormalChannel(x * scale),
    encodeNormalChannel(y * scale * (invertY ? 1 : -1)),
    encodeNormalChannel(Math.sqrt(Math.max(0, 1 - radiusSquared))),
  ];
}

/** The editor treats the conventional byte 128 as an exactly flat component. */
export function normalBallPoint(hex: string, invertY = false): Point {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return { x: 0, y: 0 };
  const red = parseInt(hex.slice(1, 3), 16);
  const green = parseInt(hex.slice(3, 5), 16);
  const x = red === 128 ? 0 : (2 * red - 255) / 255;
  const y = green === 128 ? 0 : (2 * green - 255) / 255 * (invertY ? 1 : -1);
  const radius = Math.max(1, Math.hypot(x, y));
  return { x: x / radius, y: y / radius };
}
