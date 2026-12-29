import type { Color, Pixels, Point } from "../types";

export const FLAT_NORMAL_COLOR = "#8080FF";
export type NormalRgb = readonly [r: number, g: number, b: number];

/** Encode a unit normal component into one normal-map channel. */
export function encodeNormalChannel(component: number): number {
  return Math.round((component * 0.5 + 0.5) * 255);
}

export function normalRgbToHex(rgb: NormalRgb): string {
  return "#" + rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase();
}

const tilt = (byte: number) => byte === 128 ? 0 : (2 * byte - 255) / 255;
const negate = (byte: number) => byte === 128 ? 128 : 255 - byte;

/** Map one row of a tangent-space transform. Keep axis-aligned edits byte-exact. */
function component(a: number, b: number) {
  if (a === 1) return (r: number, _g: number) => r;
  if (a === -1) return (r: number, _g: number) => negate(r);
  if (b === 1) return (_r: number, g: number) => g;
  if (b === -1) return (_r: number, g: number) => negate(g);
  return (r: number, g: number) => {
    const value = a * tilt(r) + b * tilt(g);
    return Math.abs(value) < 1e-12 ? 128 : encodeNormalChannel(Math.max(-1, Math.min(1, value)));
  };
}

/** Positive turns are clockwise on screen. Kaleidoscope copies reflect Y before turning. */
export function normalTransform(op: "x" | "y" | number, invertY: boolean, reflectY = false) {
  const angle = typeof op === "number" ? op * Math.PI / 180 : 0;
  const cos = Math.cos(angle), sin = Math.sin(angle) * (invertY ? 1 : -1);
  const sx = op === "x" ? -1 : 1, sy = op === "y" || reflectY ? -1 : 1;
  const red = component(cos * sx, -sin * sy);
  const green = component(sin * sx, cos * sy);
  // Solid brushes reuse one color for the entire footprint of each projection.
  let previous: Color | undefined, mapped: Color;
  return {
    color(value: Color): Color {
      if (!value[3]) return value;
      if (value !== previous) {
        const [r, g, b, a] = value;
        previous = value;
        mapped = [red(r, g), green(r, g), b, a];
      }
      return mapped;
    },
    /** Only apply to a freshly transformed buffer, never the source raster. */
    apply(pixels: Pixels) {
      for (let i = 0; i < pixels.length; i += 4) {
        if (!pixels[i + 3]) continue;
        const r = pixels[i], g = pixels[i + 1];
        pixels[i] = red(r, g);
        pixels[i + 1] = green(r, g);
      }
    },
  };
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
  const x = tilt(red);
  const y = green === 128 ? 0 : tilt(green) * (invertY ? 1 : -1);
  const radius = Math.max(1, Math.hypot(x, y));
  return { x: x / radius, y: y / radius };
}
