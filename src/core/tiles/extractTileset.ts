import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { pixelWords } from "../drawing/pixels";
import { isLayerProtected } from "../layers/tree";
import { material3DChannels } from "../material3d/types";
import { projectPixelCount } from "../projectBudget";
import { MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import type { CelId, PixelDocument, Pixels, TilePixelStore, Tileset } from "../types";
import { resolveAutoTileLayout } from "./autotile";
import type { AutoTileKind } from "./autotile";
import { tryGetTilemapGridSize, packTileCell, transformTilePixels, unpackTileCell } from "./tilemap";
import type { TileGrid } from "./tilemap";
import { tryAddTilesetAsset, tryCreateTilesetAsset, MAX_TILE_ENTRY_INDEX } from "./tilesetOps";

export type ExtractedTileset = { tileset: Tileset; tilePixelStore: TilePixelStore };
export type ExtractedTilemap = ExtractedTileset & { tilemap: TileGrid };

function hash(words: Uint32Array): number {
  let result = 0x811c9dc5;
  for (const word of words) result = Math.imul(result ^ word, 0x01000193);
  return result;
}

function readBlock(
  pixels: Pixels, width: number, height: number, x: number, y: number, tileW: number, tileH: number,
): Pixels {
  const block = new Uint8ClampedArray(tileW * tileH * 4);
  const rowBytes = Math.min(tileW, width - x) * 4;
  for (let dy = 0; dy < Math.min(tileH, height - y); dy++) {
    const offset = ((y + dy) * width + x) * 4;
    block.set(pixels.subarray(offset, offset + rowBytes), dy * tileW * 4);
  }
  return block;
}

function createExtractor(tileset: Tileset, dedupTransforms: boolean, basePixels = 0) {
  const { tileW, tileH } = tileset;
  const tilePixelStore: TilePixelStore = new Map();
  const byHash = new Map<number, number[]>();
  // A quarter turn can crop a rectangular cell. Deduplicate only bijective transforms.
  const variants = dedupTransforms && tileW * tileH > 1 ? tileW === tileH ? 8 : 4 : 1;

  function findOrAdd(block: Pixels): ValidationResult<number> {
    const target = pixelWords(block);
    if (target.every((word) => word === 0)) return valid(0);
    const key = hash(target);
    for (const raw of byHash.get(key) ?? []) {
      const fields = unpackTileCell(raw);
      const pixels = tilePixelStore.get(tileset.tiles[fields.index - 1].celId)!;
      const candidate = pixelWords(transformTilePixels(pixels, tileW, tileH, fields));
      if (candidate.every((word, i) => word === target[i])) return valid(raw);
    }
    const index = tileset.tiles.length + 1;
    if (index > MAX_TILE_ENTRY_INDEX) return invalid("LIMIT_EXCEEDED", "tile.limit", "tiles", { limit: MAX_TILE_ENTRY_INDEX });
    const count = basePixels + index * tileW * tileH;
    if (count > MAX_UNIQUE_CEL_PIXELS) return invalid("LIMIT_EXCEEDED", "project.pixels", "pixels", { count, limit: MAX_UNIQUE_CEL_PIXELS });
    const celId = tileset.id + "_" + index;
    tileset.tiles.push({ index, celId, collision: "none", props: {} });
    tilePixelStore.set(celId, block);
    for (let bits = 0; bits < variants; bits++) {
      const flags = { flipH: Boolean(bits & 1), flipV: Boolean(bits & 2), rot90: Boolean(bits & 4) };
      const transformed = bits === 0 ? key : hash(pixelWords(transformTilePixels(block, tileW, tileH, flags)));
      const raw = packTileCell(index, flags);
      const existing = byHash.get(transformed);
      if (existing) existing.push(raw);
      else byHash.set(transformed, [raw]);
    }
    return valid(index);
  }

  function extract(pixels: Pixels, width: number, height: number): ValidationResult<TileGrid> {
    const grid = tryGetTilemapGridSize(width, height, tileW, tileH);
    if (!grid.ok) return grid;
    if (pixels.length !== width * height * 4) return invalid("INVALID_INPUT", "tile.pixels", "pixels");
    const size = grid.value;
    const cells = new Uint32Array(size.width * size.height);
    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        const tile = findOrAdd(readBlock(pixels, width, height, x * tileW, y * tileH, tileW, tileH));
        if (!tile.ok) return tile;
        cells[y * size.width + x] = tile.value;
      }
    }
    return valid({ ...size, cells });
  }
  return { tileset, tilePixelStore, extract };
}

/** Extract pixel-exact blocks, padding partial edge cells with zero RGBA. */
export function tryExtractTilesetFromRaster(
  pixels: Pixels, width: number, height: number, tileW: number, tileH: number, dedupTransforms = false,
): ValidationResult<ExtractedTilemap> {
  const created = tryCreateTilesetAsset("提取瓦片集", tileW, tileH);
  if (!created.ok) return created;
  const extractor = createExtractor(created.value, dedupTransforms);
  const tilemap = extractor.extract(pixels, width, height);
  return tilemap.ok ? valid({ tileset: extractor.tileset, tilePixelStore: extractor.tilePixelStore, tilemap: tilemap.value }) : tilemap;
}

export function canConvertToTilemap(doc: PixelDocument, index: number) {
  const layer = doc.layers[index];
  const sources = doc.material3d?.layers;
  // Alpha lock can only be toggled while this is still a raster layer.
  return layer?.kind === "raster" && !isLayerProtected(doc.layers, index)
    && !(sources && material3DChannels.some(key => sources[key] === layer.id));
}

/** Convert all cels of one raster layer. Its linked frames remain linked to the same map cel. */
export function tryConvertRasterLayerToTilemap(
  doc: PixelDocument, layerId: string, tileW: number, tileH: number, dedupTransforms = true,
): ValidationResult<PixelDocument> {
  const layerIndex = doc.layers.findIndex(({ id }) => id === layerId);
  const layer = doc.layers[layerIndex];
  if (!canConvertToTilemap(doc, layerIndex)) return valid(doc);
  const grid = tryGetTilemapGridSize(doc.width, doc.height, tileW, tileH);
  if (!grid.ok) return grid;
  const created = tryCreateTilesetAsset(layer.name + " · 瓦片集", tileW, tileH);
  if (!created.ok) return created;
  const tileset = created.value;
  const fromRaster = new Map<CelId, CelId>();
  const tilemapStore = new Map(doc.tilemapStore);
  const frames = doc.frames.map((frame) => {
    if (!Object.hasOwn(frame.cels, layerId)) return frame;
    const originalId = frame.cels[layerId];
    let id = fromRaster.get(originalId);
    if (!id) {
      id = "tmap_" + crypto.randomUUID();
      fromRaster.set(originalId, id);
    }
    return { ...frame, cels: { ...frame.cels, [layerId]: id } };
  });
  const layers = doc.layers.map((item) => item === layer
    ? { ...item, kind: "tilemap" as const, tilesetId: tileset.id } : item);
  // Charge the new grids up front. Release only raster IDs whose last reference
  // disappears and charge padded tiles as each distinct block is discovered.
  const basePixels = projectPixelCount({ ...doc, layers, frames, tilesets: [...doc.tilesets ?? [], tileset] });
  if (basePixels > MAX_UNIQUE_CEL_PIXELS) return invalid("LIMIT_EXCEEDED", "project.pixels", "pixels", { count: basePixels, limit: MAX_UNIQUE_CEL_PIXELS });
  const extractor = createExtractor(tileset, dedupTransforms, basePixels);
  for (const [originalId, id] of fromRaster) {
    const pixels = doc.celStore.get(originalId);
    if (!pixels || pixels.length !== doc.width * doc.height * 4) return invalid("CORRUPT_PROJECT", "project.layerData", "celStore");
    const extracted = extractor.extract(pixels, doc.width, doc.height);
    if (!extracted.ok) return extracted;
    tilemapStore.set(id, extracted.value.cells);
  }
  const result = tryAddTilesetAsset({ ...doc, layers, frames, tilemapStore }, tileset, extractor.tilePixelStore);
  if (!result.ok) return result;
  const next = result.value;
  const referenced = new Set([...referencedCelIds(next), ...next.customBrushes?.map((brush) => brush.celId) ?? []]);
  const celStore = new Map(doc.celStore);
  for (const id of fromRaster.keys()) if (!referenced.has(id)) celStore.delete(id);
  return valid({ ...next, celStore });
}

/** Import a canonical Blob atlas without deduplicating separately authored terrain masks. */
export function tryExtractTerrainTilesetFromAtlas(
  pixels: Pixels, width: number, height: number, tileW: number, tileH: number, mode: AutoTileKind,
): ValidationResult<ExtractedTileset> {
  if (pixels.length !== width * height * 4) return invalid("INVALID_INPUT", "tile.pixels", "pixels");
  const layout = resolveAutoTileLayout(mode, width, height, tileW, tileH);
  if (!layout) return invalid("INVALID_INPUT", "tile.layout", "dimensions");
  const created = tryCreateTilesetAsset(mode === "blob16" ? "16 格地形块" : "47 格地形块", tileW, tileH, mode);
  if (!created.ok) return created;
  const tileset = created.value;
  const tilePixelStore: TilePixelStore = new Map();
  for (const slot of layout.slots) {
    const index = slot.index + 1;
    const celId = tileset.id + "_" + index;
    tileset.tiles.push({ index, celId, collision: "none", terrainMask: slot.mask, props: {} });
    tilePixelStore.set(celId, readBlock(pixels, width, height, slot.x * tileW, slot.y * tileH, tileW, tileH));
  }
  return valid({ tileset, tilePixelStore });
}

export const extractTilesetFromRaster = asserting(tryExtractTilesetFromRaster);
export const convertRasterLayerToTilemap = asserting(tryConvertRasterLayerToTilemap);
export const extractTerrainTilesetFromAtlas = asserting(tryExtractTerrainTilesetFromAtlas);
