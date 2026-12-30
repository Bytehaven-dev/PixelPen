import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { pixelLimitIssue } from "../validationBudget";
import { tryProjectPixelCount } from "../projectBudget";
import { MAX_LAYERS, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, TILE_INDEX_MASK } from "../types";
import type { AutoTileMode, CelId, Color, JsonValue, Layer, PixelDocument, Pixels, TileEntry, Tileset } from "../types";
import { normalizeAutoTileMask } from "./autotile";
import { PixelEditor } from "../drawing/pixels";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../layers/tree";
import { lockedTileIssue, tryTileProtection } from "./tileProtection";
import { locateTilePixel, tryGetTilemapContext, tryGetTilemapGridSize, replaceTilesetTilemapCells } from "./tilemap";
import type { TileGrid } from "./tilemap";

export const MAX_TILE_ENTRY_INDEX = 65535;

export function tryCreateTilesetAsset(name: string, tileW: number, tileH: number, autoTileMode: AutoTileMode = "none"): ValidationResult<Tileset> {
  if (![tileW, tileH].every(side => Number.isSafeInteger(side) && side > 0)) {
    return invalid("INVALID_INPUT", "tile.dimensions", "tileSize");
  }
  if (tileW > MAX_SIDE || tileH > MAX_SIDE) return invalid("LIMIT_EXCEEDED", "tile.side", "tileSize", { limit: MAX_SIDE });
  return valid({ id: "ts_" + crypto.randomUUID(), name, tileW, tileH, autoTileMode, tiles: [] });
}

export function tryAddTilesetAsset(doc: PixelDocument, tileset: Tileset, pixels: ReadonlyMap<CelId, Pixels>): ValidationResult<PixelDocument> {
  if (doc.tilesets?.some(({ id }) => id === tileset.id)) return invalid("CONFLICT", "tile.duplicateSet", "tilesetId");
  const tilePixelStore = new Map(doc.tilePixelStore);
  for (const [id, image] of pixels) {
    if (tilePixelStore.has(id) && tilePixelStore.get(id) !== image) return invalid("CONFLICT", "tile.duplicateImage", "tilePixelStore");
    tilePixelStore.set(id, image);
  }
  const bytes = tileset.tileW * tileset.tileH * 4;
  for (const { celId } of tileset.tiles) {
    if (tilePixelStore.get(celId)?.length !== bytes) return invalid("INVALID_INPUT", "tile.pixels", "tilePixelStore");
  }
  const next = { ...doc, tilesets: [...doc.tilesets ?? [], tileset], tilePixelStore };
  // Preflight also checks shared image dimensions, even when the byte counts match.
  const count = tryProjectPixelCount(next);
  if (!count.ok) {
    const indices = new Set<number>();
    for (const { index } of tileset.tiles) {
      if (!Number.isInteger(index) || index < 1 || index > MAX_TILE_ENTRY_INDEX || indices.has(index)) {
        return invalid("INVALID_INPUT", "tile.cells", "tiles", { index });
      }
      indices.add(index);
    }
    return invalid("INVALID_INPUT", "tile.pixels", "tilePixelStore", {}, undefined, { cause: count.error });
  }
  if (count.value > MAX_UNIQUE_CEL_PIXELS) {
    return invalid("LIMIT_EXCEEDED", "project.pixels", "pixels", { count: count.value, limit: MAX_UNIQUE_CEL_PIXELS });
  }
  return valid(next);
}

export function tryAddTilemapLayer(doc: PixelDocument, tilesetId: string, name?: string): ValidationResult<PixelDocument> {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) return invalid("EDIT_REJECTED", "tile.missing", "tilesetId");
  if (doc.layers.length >= MAX_LAYERS) return invalid("LIMIT_EXCEEDED", "layer.limit", "layers", { limit: MAX_LAYERS });
  const size = tryGetTilemapGridSize(doc.width, doc.height, tileset.tileW, tileset.tileH);
  if (!size.ok) return size;
  const layer: Layer = {
    id: "layer_" + crypto.randomUUID(), name: name ?? tileset.name, kind: "tilemap", tilesetId, parentId: null,
    visible: true, opacity: 100, locked: false, alphaLock: false, blendMode: "normal",
  };
  return valid({ ...doc, layers: [...doc.layers, layer], activeLayer: doc.layers.length });
}

function replaceTiles(doc: PixelDocument, tileset: Tileset, tiles: TileEntry[]): PixelDocument {
  return { ...doc, tilesets: doc.tilesets?.map((item) => item === tileset ? { ...item, tiles } : item) };
}

// Keep floating-point values as numbers and immutable JSON.rawJSON integers
// intact. Stringifying first can turn 1e20 into an out-of-range integer token.
const isRawJSON = (JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;
function copyProperty(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object" || isRawJSON?.(value)) return value;
  if (Array.isArray(value)) return value.map(copyProperty);
  return copyProperties(value);
}

function copyProperties(props: TileEntry["props"]): TileEntry["props"] {
  return Object.fromEntries(Object.entries(props).map(([key, value]) => [key, copyProperty(value)]));
}

function insertTile(doc: PixelDocument, tileset: Tileset, pixels?: Pixels, source?: TileEntry,
  minIndex = 1): ValidationResult<PixelDocument> {
  const taken = new Set(tileset.tiles.map(({ index }) => index));
  let index = minIndex;
  while (taken.has(index)) index++;
  if (index > MAX_TILE_ENTRY_INDEX && minIndex > 1) return invalid("LIMIT_EXCEEDED", "tile.variantLimit", "tiles");
  if (index > MAX_TILE_ENTRY_INDEX) return invalid("LIMIT_EXCEEDED", "tile.limit", "tiles", { limit: MAX_TILE_ENTRY_INDEX });
  const celId = "tile_" + crypto.randomUUID();
  const { tileW, tileH } = tileset;
  if (pixels && pixels.length !== tileW * tileH * 4) return invalid("INVALID_INPUT", "tile.pixels", "pixels");
  const limit = pixelLimitIssue(doc, tileW * tileH);
  if (limit) return limit;
  const image = pixels?.slice() ?? new Uint8ClampedArray(tileW * tileH * 4);
  const tile: TileEntry = source ? {
    ...source, index, celId, collisionRect: source.collisionRect && { ...source.collisionRect },
    props: copyProperties(source.props),
  } : { index, celId, collision: "none", props: {} };
  const next = replaceTiles(doc, tileset, [...tileset.tiles, tile]);
  return valid({ ...next, tilePixelStore: new Map(doc.tilePixelStore).set(celId, image) });
}

export function tryAddTile(doc: PixelDocument, tilesetId: string, pixels?: Pixels): ValidationResult<PixelDocument> {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) return invalid("EDIT_REJECTED", "tile.missing", "tilesetId");
  return insertTile(doc, tileset, pixels);
}

export function tryDuplicateTile(doc: PixelDocument, tilesetId: string, index: number): ValidationResult<PixelDocument> {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) return invalid("EDIT_REJECTED", "tile.missing", "tilesetId");
  const source = tileset.tiles.find((tile) => tile.index === index);
  if (!source) return valid(doc);
  const pixels = doc.tilePixelStore?.get(source.celId);
  if (!pixels || pixels.length !== tileset.tileW * tileset.tileH * 4) return invalid("CORRUPT_PROJECT", "project.tilePixels", "tilePixelStore");
  return insertTile(doc, tileset, pixels, source);
}

// A later stroke can continue an independent copy while it still belongs to one placement.
// Always recheck ownership: stamping it elsewhere or linking a frame makes it shared again.
const localCopies = new WeakSet<TileEntry>();

function isExclusiveCopy(doc: PixelDocument, set: Tileset, tile: TileEntry) {
  if (!localCopies.has(tile) || doc.tilesets?.some(s => s.tiles.some(t =>
    (s !== set || t !== tile) && t.celId === tile.celId))) return false;
  const checked = new Set<CelId>();
  let owner: CelId | undefined;
  for (const layer of doc.layers) {
    if (layer.kind !== "tilemap" || layer.tilesetId !== set.id) continue;
    for (const frame of doc.frames) {
      if (!Object.hasOwn(frame.cels, layer.id)) continue;
      const id = frame.cels[layer.id];
      if (id === owner) return false;
      if (checked.has(id)) continue;
      checked.add(id);
      const cells = doc.tilemapStore?.get(id);
      if (!cells) return false;
      for (const cell of cells) {
        if ((cell & TILE_INDEX_MASK) !== tile.index) continue;
        if (owner !== undefined) return false;
        owner = id;
      }
    }
  }
  return owner !== undefined;
}

/** Fork at the first changed pixel only. An alias to this map cel (including a
 * linked frame) keeps both the old cells and the original source image. */
export function tryStartLocalTileEdit(doc: PixelDocument, x: number, y: number, color: Color,
  layerId = doc.layers[doc.activeLayer]?.id, frameIndex = doc.activeFrame): ValidationResult<PixelDocument> {
  const resolved = tryGetTilemapContext(doc, layerId, frameIndex);
  if (!resolved.ok) return resolved;
  const grid = resolved.value;
  if (!grid?.celId) return valid(doc);
  const layer = doc.layers.indexOf(grid.layer);
  if (isLayerEffectivelyLocked(doc.layers, layer) || !isLayerEffectivelyVisible(doc.layers, layer)) return valid(doc);
  const hit = locateTilePixel(grid, doc.width, doc.height, x, y);
  if (!hit) return valid(doc);
  const { tileset: set, celId } = grid;
  const source = doc.tilePixelStore?.get(hit.tile.celId);
  if (source?.length !== set.tileW * set.tileH * 4) return invalid("CORRUPT_PROJECT", "project.tilePixels", "tilePixelStore");
  const editor = new PixelEditor(source, set.tileW, set.tileH);
  editor.write(hit.y * set.tileW + hit.x, color, grid.layer.alphaLock);
  const { pixels } = editor.finish();
  if (pixels === source) return valid(doc);

  // The brush uses the lowest ID for a mask. Filling a hole below it would
  // quietly turn the local detail into the default on future terrain strokes.
  const mask = hit.tile.terrainMask;
  const primary = mask === undefined ? 0 : set.tiles.reduce((id, tile) =>
    tile.terrainMask === mask ? Math.min(id, tile.index) : id, hit.tile.index);
  if (primary !== hit.tile.index && isExclusiveCopy(doc, set, hit.tile)) {
    return valid({ ...doc, tilePixelStore: new Map(doc.tilePixelStore).set(hit.tile.celId, pixels) });
  }
  const inserted = insertTile(doc, set, pixels, hit.tile, primary + 1);
  if (!inserted.ok) return inserted;
  const next = inserted.value;
  const variant = next.tilesets!.find(s => s.id === set.id)!.tiles.at(-1)!;
  const cells = grid.cells.slice();
  const offset = hit.cell.y * grid.width + hit.cell.x;
  cells[offset] = (cells[offset] & ~TILE_INDEX_MASK) | variant.index;
  const linked = doc.frames.some((frame, i) => Object.entries(frame.cels).some(([id, cel]) =>
    cel === celId && (i !== frameIndex || id !== layerId)));
  const key = linked ? "tmap_" + crypto.randomUUID() : celId;
  const frames = linked ? doc.frames.map((frame, i) => i === frameIndex
    ? { ...frame, cels: { ...frame.cels, [layerId]: key } } : frame) : doc.frames;
  const result = { ...next, frames, tilemapStore: new Map(doc.tilemapStore).set(key, cells) };
  const limit = linked && pixelLimitIssue(result);
  if (limit) return limit;
  localCopies.add(variant);
  return valid(result);
}

/** Remove every indexed instance of the deleted tile(s), preserving other tilesets' linked cels. */
export function tryDeleteTiles(doc: PixelDocument, tilesetId: string, indices: Iterable<number>): ValidationResult<PixelDocument> {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) return invalid("EDIT_REJECTED", "tile.missing", "tilesetId");
  const requested = new Set(indices);
  const removed = tileset.tiles.filter((tile) => requested.has(tile.index));
  if (!removed.length) return valid(doc);
  // Removing an asset cannot detach a locked reference without orphaning it.
  // Reject the entire selection before clearing any cells or dropping pixels.
  const protection = tryTileProtection(doc);
  if (!protection.ok) return protection;
  const locked = protection.value.locked.get(tilesetId);
  for (const tile of removed) if (locked?.has(tile.index)) return lockedTileIssue(tile.index);
  const deleted = new Set(removed.map(({ index }) => index));
  const tiles = tileset.tiles.filter((tile) => !deleted.has(tile.index));
  const layerIds = new Set(doc.layers.filter((layer) => layer.kind === "tilemap" && layer.tilesetId === tilesetId)
    .map(({ id }) => id));
  const celIds = new Set<CelId>();
  // A standalone tileset need not fit the canvas as a map.
  let cellCount = 0;
  if (layerIds.size) {
    const size = tryGetTilemapGridSize(doc.width, doc.height, tileset.tileW, tileset.tileH);
    if (!size.ok) return size;
    cellCount = size.value.width * size.value.height;
    for (const frame of doc.frames) {
      for (const [layerId, id] of Object.entries(frame.cels)) if (layerIds.has(layerId)) celIds.add(id);
    }
  }
  const edits = new Map<CelId, TileGrid["cells"]>();
  for (const id of celIds) {
    const cells = doc.tilemapStore?.get(id);
    if (!cells || cells.length !== cellCount) {
      return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
    }
    let next = cells;
    for (let i = 0; i < cells.length; i++) {
      if (!deleted.has(cells[i] & TILE_INDEX_MASK)) continue;
      if (next === cells) next = cells.slice();
      next[i] = 0;
    }
    if (next !== cells) edits.set(id, next);
  }
  const next = replaceTiles(replaceTilesetTilemapCells(doc, tilesetId, edits), tileset, tiles);
  if (next.frames !== doc.frames) {
    const limit = pixelLimitIssue(next);
    if (limit) return limit;
  }
  const remaining = new Set(next.tilesets?.flatMap((item) => item.tiles.map(({ celId }) => celId)));
  const tilePixelStore = new Map(doc.tilePixelStore);
  for (const { celId } of removed) if (!remaining.has(celId)) tilePixelStore.delete(celId);
  return valid({ ...next, tilePixelStore });
}

export type TileMetadataEdit = Partial<Pick<TileEntry, "collision" | "collisionRect" | "terrainMask" | "props">>;

export function tryUpdateTileMetadata(
  doc: PixelDocument, tilesetId: string, index: number, edit: TileMetadataEdit,
): ValidationResult<PixelDocument> {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) return invalid("EDIT_REJECTED", "tile.missing", "tilesetId");
  const source = tileset.tiles.find((tile) => tile.index === index);
  if (!source) return valid(doc);
  const protection = tryTileProtection(doc);
  if (!protection.ok) return protection;
  if (protection.value.locked.get(tilesetId)?.has(index)) return lockedTileIssue(index);
  // A full TileEntry also satisfies TileMetadataEdit. Preserve the target identity.
  const next = { ...source, ...edit, index: source.index, celId: source.celId };
  if (next.collision === "customRect") {
    const rect = next.collisionRect ?? { x: 0, y: 0, w: tileset.tileW, h: tileset.tileH };
    if (edit.collisionRect && (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w <= 0 || rect.h <= 0)) {
      return invalid("INVALID_INPUT", "tile.collision", "collisionRect");
    }
    next.collisionRect = { ...rect };
  } else {
    delete next.collisionRect;
  }
  if (edit.terrainMask !== undefined && (tileset.autoTileMode === "none" || !Number.isInteger(edit.terrainMask)
    || normalizeAutoTileMask(tileset.autoTileMode, edit.terrainMask) !== edit.terrainMask)) {
    return invalid("INVALID_INPUT", "tile.mask", "terrainMask");
  }
  return valid(replaceTiles(doc, tileset, tileset.tiles.map((tile) => tile === source ? next : tile)));
}

export const createTilesetAsset = asserting(tryCreateTilesetAsset);
export const addTilesetAsset = asserting(tryAddTilesetAsset);
export const addTilemapLayer = asserting(tryAddTilemapLayer);
export const addTile = asserting(tryAddTile);
export const duplicateTile = asserting(tryDuplicateTile);
export const deleteTiles = asserting(tryDeleteTiles);
export const updateTileMetadata = asserting(tryUpdateTileMetadata);
