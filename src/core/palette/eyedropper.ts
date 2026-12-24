import type { PixelDocument, Pixels, Point } from "../types";
import { resolveAxis } from "../drawing/symmetry";
import { formatColor, parseColor, readColor, writeColor } from "./color";

export type PickerOptions = { source: "visible" | "layer"; loupe: boolean; keepAlpha: boolean };
export const defaultPicker: PickerOptions = { source: "visible", loupe: true, keepAlpha: false };
export type SampleSource = { kind: PickerOptions["source"] | "material"; pixels?: Pixels };

/** Raw layer data is readable even if locked. An empty raster layer is fully transparent. */
export function sampleSource(doc: PixelDocument, frame: number, layer: number, options: PickerOptions,
  visible: Pixels, material: Pixels | null): SampleSource {
  if (material) return { kind: "material", pixels: material };
  const active = doc.layers[layer];
  if (options.source === "layer" && active?.kind === "raster") {
    const id = doc.frames[frame].cels[active.id];
    return { kind: "layer", pixels: id ? doc.celStore.get(id) : undefined };
  }
  return { kind: "visible", pixels: visible };
}

export function sampleHex(source: SampleSource, width: number, point: Point, keepAlphaFrom?: string) {
  const raw = source.pixels ? readColor(source.pixels, (point.y * width + point.x) * 4) : 0;
  return formatColor(keepAlphaFrom ? ((raw & 0xffffff00) | (parseColor(keepAlphaFrom) & 255)) >>> 0 : raw);
}

export const LOUPE_SIDE = 7;

/** Read only the small neighborhood under the pointer, including any wrapped tile copies. */
export function sampleNeighborhood(source: SampleSource, doc: Pick<PixelDocument, "width" | "height" | "tileConfig">, point: Point): Pixels {
  const { width, height, tileConfig } = doc;
  const radius = LOUPE_SIDE >> 1;
  const pixels = new Uint8ClampedArray(LOUPE_SIDE * LOUPE_SIDE * 4);
  if (source.pixels) {
    for (let y = 0; y < LOUPE_SIDE; y++) {
      const sy = resolveAxis(point.y + y - radius, height, tileConfig.wrapY);
      if (sy < 0) continue;
      for (let x = 0; x < LOUPE_SIDE; x++) {
        const sx = resolveAxis(point.x + x - radius, width, tileConfig.wrapX);
        if (sx >= 0) writeColor(pixels, (y * LOUPE_SIDE + x) * 4, readColor(source.pixels, (sy * width + sx) * 4));
      }
    }
  }
  return pixels;
}
