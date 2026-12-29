import type { Color, Pixels, SelectionMask } from "../types";
import { hsvToRgb, rgbToHsv, shiftHueToward } from "../drawing/color";
import { PixelEditor, readColor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { isSelected } from "../selection/mask";

export type OutlineOptions = {
  neighbors?: 4 | 8;
  placement?: "outer" | "inner";
  selection?: SelectionMask;
} & (
  { mode: "solid"; color: Color } | { mode: "selective"; valueStep?: number; hueStep?: number }
);

const cardinal = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const surrounding = [...cardinal, [1, -1], [1, 1], [-1, 1], [-1, -1]];

function outlineColor(options: OutlineOptions): (reference: Color) => Color {
  if (options.mode === "solid") {
    const [r, g, b, a] = options.color;
    if (options.placement !== "inner" || a === 255) return () => options.color;
    // Inner outlines preserve coverage. The chosen alpha controls the tint.
    const mix = (source: number, tint: number) => Math.round((source * (255 - a) + tint * a) / 255);
    return ([red, green, blue, alpha]) => [mix(red, r), mix(green, g), mix(blue, b), alpha];
  }
  const valueStep = options.valueStep ?? 0.22;
  const hueStep = options.hueStep ?? 18;
  if (!Number.isFinite(valueStep) || valueStep < 0 || valueStep > 1 ||
    !Number.isFinite(hueStep) || hueStep < 0 || hueStep > 180) {
    throw new RangeError("Outline steps require a value in 0..1 and a hue in 0..180 degrees.");
  }
  return ([r, g, b, a]) => {
    const { h, s, v } = rgbToHsv([r, g, b]);
    return [...hsvToRgb({ h: shiftHueToward(h, 240, hueStep), s, v: v - valueStep }), a];
  };
}

export function applyOutline(
  pixels: Pixels, width: number, height: number, options: OutlineOptions,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  if (options.mode === "solid" && !options.color[3]) return edit.finish();
  const color = outlineColor(options);
  const neighbors = options.neighbors === 8 ? surrounding : cardinal;
  const inner = options.placement === "inner";

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const alpha = pixels[index * 4 + 3];
      if (inner !== (alpha !== 0) || !isSelected(options.selection, x, y)) continue;

      let reference = -1;
      let strength = 0;
      for (const [dx, dy] of neighbors) {
        const nx = x + dx;
        const ny = y + dy;
        const inside = nx >= 0 && nx < width && ny >= 0 && ny < height;
        const neighbor = ny * width + nx;
        const adjacentAlpha = inside ? pixels[neighbor * 4 + 3] : 0;
        if (inner && adjacentAlpha === 0) {
          reference = index;
          break;
        }
        if (!inner && adjacentAlpha > strength) {
          strength = adjacentAlpha;
          reference = neighbor;
        }
      }
      if (reference >= 0) edit.write(index, color(readColor(pixels, reference)), inner);
    }
  }
  return edit.finish();
}
