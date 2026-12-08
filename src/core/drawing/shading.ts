import type { Pixels, Point } from "../types";
import type { BrushOptions } from "./brushes";
import { visitBrushPixels } from "./brushes";
import { hsvToRgb, rgbToHsv, shiftHueToward } from "./color";
import type { RGB } from "./color";
import { PixelEditor, readColor } from "./pixels";
import type { PixelEdit } from "./pixels";

export type ShadeDirection = "lighten" | "darken";
export type ShadingOptions = BrushOptions & { direction: ShadeDirection; visited?: Uint8Array } & (
  | { mode: "ramp"; ramp: readonly string[] }
  | { mode: "auto"; valueStep?: number; hueStep?: number }
);
export type ShadingEdit = PixelEdit & { visited: Uint8Array };

function rampColor(hex: string): RGB {
  const value = hex.trim().replace(/^#/, "");
  if (!/^(?:[a-f\d]{6}|[a-f\d]{8})$/i.test(value)) {
    throw new RangeError("Ramp colors require RGB or RGBA hex values.");
  }
  const rgb = Number.parseInt(value.slice(0, 6), 16);
  return [rgb >>> 16, (rgb >>> 8) & 255, rgb & 255];
}

const rgbKey = ([r, g, b]: RGB): number => (r << 16) | (g << 8) | b;

function shadeColor(options: ShadingOptions): (rgb: RGB) => RGB {
  const sign = options.direction === "lighten" ? 1 : -1;
  if (options.mode === "ramp") {
    const ramp = options.ramp.map(rampColor);
    const positions = new Map<number, number>();
    ramp.forEach((rgb, i) => {
      const key = rgbKey(rgb);
      if (!positions.has(key)) positions.set(key, i);
    });
    return (rgb) => {
      const position = positions.get(rgbKey(rgb));
      if (position === undefined) return rgb;
      return ramp[position + sign] ?? rgb;
    };
  }
  const valueStep = options.valueStep ?? 0.12;
  const hueStep = options.hueStep ?? 12;
  if (!Number.isFinite(valueStep) || valueStep < 0 || valueStep > 1 ||
    !Number.isFinite(hueStep) || hueStep < 0 || hueStep > 180) {
    throw new RangeError("Shading steps require a value in 0..1 and a hue in 0..180 degrees.");
  }
  const targetHue = sign === 1 ? 60 : 240;
  return (rgb) => {
    const { h, s, v } = rgbToHsv(rgb);
    return hsvToRgb({ h: shiftHueToward(h, targetHue, hueStep), s, v: v + sign * valueStep });
  };
}

/** Pass the returned visited buffer to the next event of the same stroke. */
export function stampShading(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, options: ShadingOptions,
): ShadingEdit {
  const edit = new PixelEditor(pixels, width, height);
  const shade = shadeColor(options);
  const previous = options.visited;
  if (previous && previous.length !== width * height) {
    throw new RangeError("The shading visit buffer length does not match the canvas dimensions.");
  }
  let visited = previous ?? new Uint8Array(width * height);

  visitBrushPixels(width, height, points, options, (index) => {
    if (visited[index] || pixels[index * 4 + 3] === 0) return;
    if (visited === previous) visited = previous.slice();
    visited[index] = 1;
    const [r, g, b, a] = readColor(pixels, index);
    edit.write(index, [...shade([r, g, b]), a]);
  });
  return { ...edit.finish(), visited };
}
