import type { PixelDocument, Pixels, Point } from "../types";
import { frameViewportReader } from "../compositor";
import type { CompositeFrameOptions } from "../compositor";
import { resolveAxis } from "../drawing/symmetry";
import { getTilemapContext, locateTilePixel } from "../tiles/tilemap";
import { formatColor, parseColor, readColor, writeColor } from "./color";
import { buildPaletteSwap, findPaletteVariant } from "./swap";

export type PickerOptions = {
  source: "visible" | "layer"; skin?: "source" | "display"; loupe: boolean; keepAlpha: boolean;
};
export const defaultPicker: PickerOptions = { source: "visible", loupe: true, keepAlpha: false };
export const LOUPE_SIDE = 7;
export type SampleSource = {
  kind: PickerOptions["source"] | "material";
  skin?: PickerOptions["skin"];
  pixels?: Pixels;
  colorAt?: (x: number, y: number) => number;
};

/** Raw layer data is readable even if locked. Missing cels and empty map cells are transparent. */
function layerSource(doc: PixelDocument, frame: number, layer: number): SampleSource | undefined {
  const active = doc.layers[layer];
  if (active?.kind === "raster") {
    const id = doc.frames[frame].cels[active.id];
    return { kind: "layer", pixels: id ? doc.celStore.get(id) : undefined };
  }
  if (active?.kind === "tilemap") {
    if (!doc.frames[frame]?.cels[active.id]) return { kind: "layer" };
    const grid = getTilemapContext(doc, active.id, frame);
    if (!grid) return { kind: "layer" };
    return { kind: "layer", colorAt(x, y) {
      const hit = locateTilePixel(grid, doc.width, doc.height, x, y);
      if (!hit) return 0;
      const pixels = doc.tilePixelStore?.get(hit.tile.celId);
      return pixels ? readColor(pixels, (hit.y * grid.tileset.tileW + hit.x) * 4) : 0;
    } };
  }
}

function sampleAt(source: SampleSource, width: number, x: number, y: number) {
  if (source.colorAt) return source.colorAt(x, y);
  return source.pixels ? readColor(source.pixels, (y * width + x) * 4) : 0;
}

/** Read the unskinned composite at the actual coordinates. A display color can
 * represent several sources, an off-palette pixel, or a blend of layers. */
function visibleSource(doc: PixelDocument, frame: number, referenceImages: CompositeFrameOptions["referenceImages"]) {
  let read: ReturnType<typeof frameViewportReader> | undefined;
  const blocks = new Map<number, Pixels>();
  return (x: number, y: number) => {
    const left = x - x % LOUPE_SIDE, top = y - y % LOUPE_SIDE;
    const w = Math.min(LOUPE_SIDE, doc.width - left);
    const key = top * doc.width + left;
    let pixels = blocks.get(key);
    if (!pixels) {
      read ??= frameViewportReader(doc, frame, { referenceImages });
      pixels = read({ x: left, y: top, w, h: LOUPE_SIDE });
      // A wrapped 7×7 loupe can span three blocks per axis. Bound the cache while dragging.
      if (blocks.size >= 9) blocks.clear();
      blocks.set(key, pixels);
    }
    return readColor(pixels, ((y - top) * w + x - left) * 4);
  };
}

export function sampleSource(doc: PixelDocument, frame: number, layer: number, options: PickerOptions,
  visible: Pixels, material: Pixels | null, variantId?: string | null,
  referenceImages?: CompositeFrameOptions["referenceImages"]): SampleSource {
  if (material) return { kind: "material", pixels: material };
  const raw = options.source === "layer" ? layerSource(doc, frame, layer) : undefined;
  const variant = findPaletteVariant(doc, variantId);
  if (!variant) return raw ?? { kind: "visible", pixels: visible };
  const skin = options.skin ?? "source";
  if (!raw) return skin === "display" ? { kind: "visible", skin, pixels: visible }
    : { kind: "visible", skin, colorAt: visibleSource(doc, frame, referenceImages) };
  if (skin === "source") return { ...raw, skin };
  const swap = buildPaletteSwap(doc.palette, variant);
  return { kind: "layer", skin, colorAt(x, y) {
    const color = sampleAt(raw, doc.width, x, y);
    return color & 255 ? swap.get(color) ?? color : color;
  } };
}

export function sampleHex(source: SampleSource, width: number, point: Point, keepAlphaFrom?: string) {
  const raw = sampleAt(source, width, point.x, point.y);
  return formatColor(keepAlphaFrom ? ((raw & 0xffffff00) | (parseColor(keepAlphaFrom) & 255)) >>> 0 : raw);
}

/** Read only the small neighborhood under the pointer, including any wrapped tile copies. */
export function sampleNeighborhood(source: SampleSource, doc: Pick<PixelDocument, "width" | "height" | "tileConfig">, point: Point): Pixels {
  const { width, height, tileConfig } = doc;
  const radius = LOUPE_SIDE >> 1;
  const pixels = new Uint8ClampedArray(LOUPE_SIDE * LOUPE_SIDE * 4);
  if (source.pixels || source.colorAt) {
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
