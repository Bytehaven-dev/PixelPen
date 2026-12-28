import type { PixelDocument, Pixels, Point } from "../types";
import { resolveAxis } from "../drawing/symmetry";
import { getTilemapContext, locateTilePixel } from "../tiles/tilemap";
import { formatColor, parseColor, readColor, writeColor } from "./color";

export type PickerOptions = { source: "visible" | "layer"; loupe: boolean; keepAlpha: boolean };
export const defaultPicker: PickerOptions = { source: "visible", loupe: true, keepAlpha: false };
export type SampleSource = {
  kind: PickerOptions["source"] | "material";
  pixels?: Pixels;
  tileColor?: (x: number, y: number) => number;
};

/** Raw layer data is readable even if locked. Missing cels and empty map cells are transparent. */
export function sampleSource(doc: PixelDocument, frame: number, layer: number, options: PickerOptions,
  visible: Pixels, material: Pixels | null): SampleSource {
  if (material) return { kind: "material", pixels: material };
  const active = doc.layers[layer];
  if (options.source === "layer" && active?.kind === "raster") {
    const id = doc.frames[frame].cels[active.id];
    return { kind: "layer", pixels: id ? doc.celStore.get(id) : undefined };
  }
  if (options.source === "layer" && active?.kind === "tilemap") {
    if (!doc.frames[frame]?.cels[active.id]) return { kind: "layer" };
    const grid = getTilemapContext(doc, active.id, frame);
    if (!grid) return { kind: "layer" };
    return { kind: "layer", tileColor(x, y) {
      const hit = locateTilePixel(grid, doc.width, doc.height, x, y);
      if (!hit) return 0;
      const pixels = doc.tilePixelStore?.get(hit.tile.celId);
      return pixels ? readColor(pixels, (hit.y * grid.tileset.tileW + hit.x) * 4) : 0;
    } };
  }
  return { kind: "visible", pixels: visible };
}

function sampleAt(source: SampleSource, width: number, x: number, y: number) {
  if (source.tileColor) return source.tileColor(x, y);
  return source.pixels ? readColor(source.pixels, (y * width + x) * 4) : 0;
}

export function sampleHex(source: SampleSource, width: number, point: Point, keepAlphaFrom?: string) {
  const raw = sampleAt(source, width, point.x, point.y);
  return formatColor(keepAlphaFrom ? ((raw & 0xffffff00) | (parseColor(keepAlphaFrom) & 255)) >>> 0 : raw);
}

export const LOUPE_SIDE = 7;

/** Read only the small neighborhood under the pointer, including any wrapped tile copies. */
export function sampleNeighborhood(source: SampleSource, doc: Pick<PixelDocument, "width" | "height" | "tileConfig">, point: Point): Pixels {
  const { width, height, tileConfig } = doc;
  const radius = LOUPE_SIDE >> 1;
  const pixels = new Uint8ClampedArray(LOUPE_SIDE * LOUPE_SIDE * 4);
  if (source.pixels || source.tileColor) {
    for (let y = 0; y < LOUPE_SIDE; y++) {
      const sy = resolveAxis(point.y + y - radius, height, tileConfig.wrapY);
      if (sy < 0) continue;
      for (let x = 0; x < LOUPE_SIDE; x++) {
        const sx = resolveAxis(point.x + x - radius, width, tileConfig.wrapX);
        if (sx >= 0) writeColor(pixels, (y * LOUPE_SIDE + x) * 4, sampleAt(source, width, sx, sy));
      }
    }
  }
  return pixels;
}
