import { checkPixels, checkSize } from "../drawing/pixels";
import { assertPixelCapacity } from "../projectBudget";
import { parseProjectJson } from "../projectJson";
import { MAX_LAYERS, MAX_SIDE, TILE_INDEX_MASK } from "../types";
import type { AutoTileMode, CelId, Layer, PixelDocument, Pixels, TileEntry, Tileset } from "../types";
import { normalizeAutoTileMask } from "./autotile";
import { lockedTileError, tileProtection } from "./tileProtection";
import { getTilemapGridSize, replaceTilesetTilemapCells } from "./tilemap";
import type { TileGrid } from "./tilemap";

export const MAX_TILE_ENTRY_INDEX = 65535;

export function createTilesetAsset(name: string, tileW: number, tileH: number, autoTileMode: AutoTileMode = "none"): Tileset {
  checkSize(tileW, tileH);
  if (tileW > MAX_SIDE || tileH > MAX_SIDE) throw new RangeError("瓦片宽高最多为 1024 像素。");
  return { id: "ts_" + crypto.randomUUID(), name, tileW, tileH, autoTileMode, tiles: [] };
}

export function addTilesetAsset(doc: PixelDocument, tileset: Tileset, pixels: ReadonlyMap<CelId, Pixels>): PixelDocument {
  if (doc.tilesets?.some(({ id }) => id === tileset.id)) throw new RangeError("工程中已有此瓦片集 ID。");
  const tilePixelStore = new Map(doc.tilePixelStore);
  for (const [id, image] of pixels) {
    if (tilePixelStore.has(id) && tilePixelStore.get(id) !== image) throw new RangeError("工程中已存在不同内容的同 ID 瓦片。");
    tilePixelStore.set(id, image);
  }
  const next = { ...doc, tilesets: [...doc.tilesets ?? [], tileset], tilePixelStore };
  assertPixelCapacity(next);
  return next;
}

export function addTilemapLayer(doc: PixelDocument, tilesetId: string, name?: string): PixelDocument {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) throw new RangeError("请选择工程中的瓦片集。");
  if (doc.layers.length >= MAX_LAYERS) throw new RangeError("工程最多包含 64 个图层。");
  getTilemapGridSize(doc.width, doc.height, tileset.tileW, tileset.tileH);
  const layer: Layer = {
    id: "layer_" + crypto.randomUUID(), name: name ?? tileset.name, kind: "tilemap", tilesetId, parentId: null,
    visible: true, opacity: 100, locked: false, alphaLock: false, blendMode: "normal",
  };
  return { ...doc, layers: [...doc.layers, layer], activeLayer: doc.layers.length };
}

function requireTileset(doc: PixelDocument, tilesetId: string): Tileset {
  const tileset = doc.tilesets?.find(({ id }) => id === tilesetId);
  if (!tileset) throw new RangeError("瓦片集不存在。");
  return tileset;
}

function replaceTiles(doc: PixelDocument, tileset: Tileset, tiles: TileEntry[]): PixelDocument {
  return { ...doc, tilesets: doc.tilesets?.map((item) => item === tileset ? { ...item, tiles } : item) };
}

function insertTile(doc: PixelDocument, tileset: Tileset, pixels?: Pixels, source?: TileEntry): PixelDocument {
  const taken = new Set(tileset.tiles.map(({ index }) => index));
  let index = 1;
  while (taken.has(index)) index++;
  if (index > MAX_TILE_ENTRY_INDEX) throw new RangeError("瓦片集已达到 65,535 格上限。");
  const celId = "tile_" + crypto.randomUUID();
  const { tileW, tileH } = tileset;
  if (pixels) checkPixels(pixels, tileW, tileH);
  assertPixelCapacity(doc, tileW * tileH);
  const image = pixels?.slice() ?? new Uint8ClampedArray(tileW * tileH * 4);
  const tile: TileEntry = source ? {
    ...source, index, celId, collisionRect: source.collisionRect && { ...source.collisionRect },
    props: parseProjectJson<TileEntry["props"]>(JSON.stringify(source.props)),
  } : { index, celId, collision: "none", props: {} };
  const next = replaceTiles(doc, tileset, [...tileset.tiles, tile]);
  return { ...next, tilePixelStore: new Map(doc.tilePixelStore).set(celId, image) };
}

export function addTile(doc: PixelDocument, tilesetId: string, pixels?: Pixels): PixelDocument {
  return insertTile(doc, requireTileset(doc, tilesetId), pixels);
}

export function duplicateTile(doc: PixelDocument, tilesetId: string, index: number): PixelDocument {
  const tileset = requireTileset(doc, tilesetId);
  const source = tileset.tiles.find((tile) => tile.index === index);
  if (!source) return doc;
  const pixels = doc.tilePixelStore?.get(source.celId);
  if (!pixels) throw new RangeError("工程缺少瓦片像素缓冲。");
  return insertTile(doc, tileset, pixels, source);
}

/** Remove every indexed instance of the deleted tile(s), preserving other tilesets' linked cels. */
export function deleteTiles(doc: PixelDocument, tilesetId: string, indices: Iterable<number>): PixelDocument {
  const tileset = requireTileset(doc, tilesetId);
  const requested = new Set(indices);
  const removed = tileset.tiles.filter((tile) => requested.has(tile.index));
  if (!removed.length) return doc;
  // Removing an asset cannot detach a locked reference without orphaning it.
  // Reject the entire selection before clearing any cells or dropping pixels.
  const locked = tileProtection(doc).locked.get(tilesetId);
  for (const tile of removed) if (locked?.has(tile.index)) throw lockedTileError(tile.index);
  const deleted = new Set(removed.map(({ index }) => index));
  const tiles = tileset.tiles.filter((tile) => !deleted.has(tile.index));
  const layerIds = new Set(doc.layers.filter((layer) => layer.kind === "tilemap" && layer.tilesetId === tilesetId)
    .map(({ id }) => id));
  const celIds = new Set<CelId>();
  for (const frame of doc.frames) {
    for (const [layerId, id] of Object.entries(frame.cels)) if (layerIds.has(layerId)) celIds.add(id);
  }
  const edits = new Map<CelId, TileGrid["cells"]>();
  for (const id of celIds) {
    const cells = doc.tilemapStore?.get(id);
    if (!cells) continue;
    let next = cells;
    for (let i = 0; i < cells.length; i++) {
      if (!deleted.has(cells[i] & TILE_INDEX_MASK)) continue;
      if (next === cells) next = cells.slice();
      next[i] = 0;
    }
    if (next !== cells) edits.set(id, next);
  }
  const next = replaceTiles(replaceTilesetTilemapCells(doc, tilesetId, edits), tileset, tiles);
  if (next.frames !== doc.frames) assertPixelCapacity(next);
  const remaining = new Set(next.tilesets?.flatMap((item) => item.tiles.map(({ celId }) => celId)));
  const tilePixelStore = new Map(doc.tilePixelStore);
  for (const { celId } of removed) if (!remaining.has(celId)) tilePixelStore.delete(celId);
  return { ...next, tilePixelStore };
}

export type TileMetadataEdit = Partial<Pick<TileEntry, "collision" | "collisionRect" | "terrainMask" | "props">>;

export function updateTileMetadata(
  doc: PixelDocument, tilesetId: string, index: number, edit: TileMetadataEdit,
): PixelDocument {
  const tileset = requireTileset(doc, tilesetId);
  const source = tileset.tiles.find((tile) => tile.index === index);
  if (!source) return doc;
  if (tileProtection(doc).locked.get(tilesetId)?.has(index)) throw lockedTileError(index);
  const next = { ...source, ...edit };
  if (next.collision === "customRect") {
    const rect = next.collisionRect ?? { x: 0, y: 0, w: tileset.tileW, h: tileset.tileH };
    if (edit.collisionRect && (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w <= 0 || rect.h <= 0)) {
      throw new RangeError("碰撞矩形的宽高须大于零，坐标须为有限数值。");
    }
    next.collisionRect = { ...rect };
  } else {
    delete next.collisionRect;
  }
  if (edit.terrainMask !== undefined && (tileset.autoTileMode === "none" || !Number.isInteger(edit.terrainMask)
    || normalizeAutoTileMask(tileset.autoTileMode, edit.terrainMask) !== edit.terrainMask)) {
    throw new RangeError("地形掩码与瓦片集模式不符。");
  }
  return replaceTiles(doc, tileset, tileset.tiles.map((tile) => tile === source ? next : tile));
}
