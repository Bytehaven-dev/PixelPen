import type { Pixels, Point } from "../types";
import type { BrushOptions } from "./brushes";
import { visitBrushPixels } from "./brushes";
import { hsvToRgb, rgbToHsv, shiftHueToward } from "./color";
import type { RGB } from "./color";
import { PixelEditor } from "./pixels";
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

const rgbKey = (r: number, g: number, b: number): number => (r << 16) | (g << 8) | b;

const parsedRampCache = new WeakMap<readonly string[], { ramp: RGB[]; positions: Map<number, number> }>();

function resolveRamp(source: readonly string[]) {
  const cached = parsedRampCache.get(source);
  if (cached) return cached;
  const ramp = source.map(rampColor);
  const positions = new Map<number, number>();
  for (let i = 0; i < ramp.length; i++) {
    const [r, g, b] = ramp[i];
    const key = rgbKey(r, g, b);
    if (!positions.has(key)) positions.set(key, i);
  }
  const entry = { ramp, positions };
  parsedRampCache.set(source, entry);
  return entry;
}

function shadeColor(options: ShadingOptions): (r: number, g: number, b: number, out: [number, number, number, number]) => void {
  const sign = options.direction === "lighten" ? 1 : -1;
  if (options.mode === "ramp") {
    const { ramp, positions } = resolveRamp(options.ramp);
    return (r, g, b, out) => {
      const position = positions.get(rgbKey(r, g, b));
      const next = position === undefined ? undefined : ramp[position + sign];
      if (next) {
        out[0] = next[0]; out[1] = next[1]; out[2] = next[2];
      } else {
        out[0] = r; out[1] = g; out[2] = b;
      }
    };
  }
  const valueStep = options.valueStep ?? 0.12;
  const hueStep = options.hueStep ?? 12;
  if (!Number.isFinite(valueStep) || valueStep < 0 || valueStep > 1 ||
    !Number.isFinite(hueStep) || hueStep < 0 || hueStep > 180) {
    throw new RangeError("Shading steps require a value in 0..1 and a hue in 0..180 degrees.");
  }
  const targetHue = sign === 1 ? 60 : 240;
  return (r, g, b, out) => {
    const { h, s, v } = rgbToHsv([r, g, b]);
    const [nr, ng, nb] = hsvToRgb({ h: shiftHueToward(h, targetHue, hueStep), s, v: v + sign * valueStep });
    out[0] = nr; out[1] = ng; out[2] = nb;
  };
}

/** Buffered interactive shading stroke: parses the ramp once, owns its visit mask mutably,
 * and accumulates pixel writes into a single PixelEditor flushed at frame boundaries. */
export function createShadingStroke(pixels: Pixels, width: number, height: number, options: ShadingOptions) {
  const shade = shadeColor(options);
  const visited = new Uint8Array(width * height);
  const scratch: [number, number, number, number] = [0, 0, 0, 0];
  let edit: PixelEditor | undefined;
  return {
    append(points: Iterable<Point>) {
      edit ??= new PixelEditor(pixels, width, height);
      const source = edit.pixels;
      visitBrushPixels(width, height, points, options, (index) => {
        if (visited[index]) return;
        const offset = index * 4;
        const a = source[offset + 3];
        if (a === 0) return;
        visited[index] = 1;
        shade(source[offset], source[offset + 1], source[offset + 2], scratch);
        scratch[3] = a;
        edit!.write(index, scratch);
      });
    },
    flush(): PixelEdit | undefined {
      if (!edit) return;
      const result = edit.finish();
      edit = undefined;
      pixels = result.pixels;
      return result;
    },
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
  const scratch: [number, number, number, number] = [0, 0, 0, 0];

  visitBrushPixels(width, height, points, options, (index) => {
    const offset = index * 4;
    const a = pixels[offset + 3];
    if (visited[index] || a === 0) return;
    if (visited === previous) visited = previous.slice();
    visited[index] = 1;
    shade(pixels[offset], pixels[offset + 1], pixels[offset + 2], scratch);
    scratch[3] = a;
    edit.write(index, scratch);
  });
  return { ...edit.finish(), visited };
}
