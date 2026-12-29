import { PixelEditor, checkPixels, pixelWords } from "../drawing/pixels";
import { isLayerEffectivelyLocked } from "../layers/tree";
import { asserting, invalid, valid, type ValidationFailure, type ValidationResult } from "../validation";
import { pixelLimitIssue } from "../validationBudget";
import {
  MAX_SIDE, MAX_TILEMAP_SIDE, TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK, TILE_ROT_90,
} from "../types";
import type { CelId, Color, Frame, Layer, Pixels, PixelDocument, Point, Rect, TileEntry, Tileset } from "../types";
import { lockedTileIssue, tryTileProtection } from "./tileProtection";
import { tileCellAtPixel } from "./wrap";

export type TileTransform = { flipH?: boolean; flipV?: boolean; rot90?: boolean };
export type TileCell = Required<TileTransform> & { index: number };
export type TileGrid = { width: number; height: number; cells: Uint32Array<ArrayBuffer> };
export type TileStamp = TileGrid;
export type TilemapContext = TileGrid & { celId?: CelId; frame: Frame; layer: Layer; tileset: Tileset };

export function tryPackTileCell(index: number, { flipH, flipV, rot90 }: TileTransform = {}): ValidationResult<number> {
  if (!Number.isInteger(index) || index < 0 || index > TILE_INDEX_MASK) {
    return invalid("INVALID_INPUT", "tile.index", "index", { limit: TILE_INDEX_MASK });
  }
  return valid((index | (flipH ? TILE_FLIP_H : 0) | (flipV ? TILE_FLIP_V : 0) | (rot90 ? TILE_ROT_90 : 0)) >>> 0);
}

export function unpackTileCell(raw: number): TileCell {
  return {
    index: raw & TILE_INDEX_MASK,
    flipH: (raw & TILE_FLIP_H) !== 0,
    flipV: (raw & TILE_FLIP_V) !== 0,
    rot90: (raw & TILE_ROT_90) !== 0,
  };
}

function validSize(width: number, height: number) {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    && Number.isSafeInteger(width * height * 4);
}

export function tryGetTilemapGridSize(
  pixelWidth: number, pixelHeight: number, tileW: number, tileH: number,
): ValidationResult<Pick<TileGrid, "width" | "height">> {
  if (!validSize(pixelWidth, pixelHeight) || !validSize(tileW, tileH)) {
    return invalid("INVALID_INPUT", "tile.dimensions", "dimensions");
  }
  if (tileW > MAX_SIDE || tileH > MAX_SIDE) return invalid("LIMIT_EXCEEDED", "tile.side", "tileSize", { limit: MAX_SIDE });
  const width = Math.ceil(pixelWidth / tileW);
  const height = Math.ceil(pixelHeight / tileH);
  if (width > MAX_TILEMAP_SIDE || height > MAX_TILEMAP_SIDE) {
    return invalid("LIMIT_EXCEEDED", "tile.grid", "gridSize", { width, height, limit: MAX_TILEMAP_SIDE });
  }
  return valid({ width, height });
}

export function tryCheckTileGrid({ width, height, cells }: TileGrid): ValidationResult<void> {
  if (!validSize(width, height) || cells.length !== width * height) {
    return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore", { width, height, count: cells.length });
  }
  return valid(undefined);
}

function contains(grid: Pick<TileGrid, "width" | "height">, x: number, y: number): boolean {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < grid.width && y < grid.height;
}

function emptyToZero(raw: number): number {
  return (raw & TILE_INDEX_MASK) !== 0 ? raw : 0;
}

/** Apply H/V flips in source axes, then rotate clockwise. Compose with each cell's own transform. */
export function transformTileStamp(stamp: TileStamp, { flipH, flipV, rot90 }: TileTransform): TileStamp {
  checkTileGrid(stamp);
  if (!flipH && !flipV && !rot90) return stamp;
  const width = rot90 ? stamp.height : stamp.width;
  const height = rot90 ? stamp.width : stamp.height;
  const cells = new Uint32Array(width * height);
  for (let y = 0; y < stamp.height; y++) {
    for (let x = 0; x < stamp.width; x++) {
      const tile = unpackTileCell(stamp.cells[y * stamp.width + x]);
      if (!tile.index) continue;
      const fx = flipH ? stamp.width - 1 - x : x;
      const fy = flipV ? stamp.height - 1 - y : y;
      const target = rot90 ? fx * width + width - 1 - fy : fy * width + fx;
      // Move outer flips past the inner rotation. Two quarter-turns invert both source axes.
      const halfTurn = tile.rot90 && Boolean(rot90);
      const outerH = tile.rot90 ? flipV : flipH;
      const outerV = tile.rot90 ? flipH : flipV;
      cells[target] = packTileCell(tile.index, {
        flipH: tile.flipH !== (Boolean(outerH) !== halfTurn),
        flipV: tile.flipV !== (Boolean(outerV) !== halfTurn),
        rot90: tile.rot90 !== Boolean(rot90),
      });
    }
  }
  return { width, height, cells };
}

/** Paint with a top-left anchor in cells. A zero cell within the stamp erases. */
export function paintTileStamp(grid: TileGrid, x: number, y: number, stamp: TileStamp, flags: TileTransform = {}): TileGrid["cells"] {
  checkTileGrid(grid);
  if (!Number.isInteger(x) || !Number.isInteger(y)) return grid.cells;
  const brush = transformTileStamp(stamp, flags);
  let result = grid.cells;
  for (let gy = Math.max(0, y); gy < Math.min(grid.height, y + brush.height); gy++) {
    for (let gx = Math.max(0, x); gx < Math.min(grid.width, x + brush.width); gx++) {
      const target = gy * grid.width + gx;
      const raw = emptyToZero(brush.cells[(gy - y) * brush.width + gx - x]);
      if (raw === grid.cells[target]) continue;
      if (result === grid.cells) result = grid.cells.slice();
      result[target] = raw;
    }
  }
  return result;
}

/** Raw cell under the pointer, including its transform bits. Undefined is outside the map. */
export function pickTileAt(grid: TileGrid, x: number, y: number): number | undefined {
  return contains(grid, x, y) ? grid.cells[y * grid.width + x] : undefined;
}

/** Four-connected fill. For a nonempty tile, its orientation is part of the matching value. */
export function floodFillTiles(grid: TileGrid, x: number, y: number, replacement: number): TileGrid["cells"] {
  checkTileGrid(grid);
  const picked = pickTileAt(grid, x, y);
  if (picked === undefined) return grid.cells;
  const target = emptyToZero(picked);
  const fill = emptyToZero(replacement >>> 0);
  if (target === fill) return grid.cells;
  const result = grid.cells.slice();
  const queue = new Uint32Array(result.length);
  let count = 0;
  function visit(index: number) {
    if (emptyToZero(result[index]) !== target) return;
    result[index] = fill;
    queue[count++] = index;
  }
  visit(y * grid.width + x);
  for (let head = 0; head < count; head++) {
    const index = queue[head];
    const column = index % grid.width;
    if (column > 0) visit(index - 1);
    if (column + 1 < grid.width) visit(index + 1);
    if (index >= grid.width) visit(index - grid.width);
    if (index + grid.width < result.length) visit(index + grid.width);
  }
  return result;
}

/** Flips precede rotation. Rotated rectangular tiles are clipped to the top-left of the fixed cell. */
export function tileSourceIndex(x: number, y: number, tileW: number, tileH: number, cell: TileCell): number {
  if (cell.rot90 && (x >= tileH || y >= tileW)) return -1;
  const sx = cell.rot90 ? y : x;
  const sy = cell.rot90 ? tileH - 1 - x : y;
  return (cell.flipV ? tileH - 1 - sy : sy) * tileW + (cell.flipH ? tileW - 1 - sx : sx);
}

export function transformTilePixels(pixels: Pixels, tileW: number, tileH: number, flags: TileTransform): Pixels {
  checkPixels(pixels, tileW, tileH);
  if (!flags.flipH && !flags.flipV && !flags.rot90) return pixels;
  const cell = unpackTileCell(packTileCell(1, flags));
  const output = new Uint8ClampedArray(pixels.length);
  const source = pixelWords(pixels);
  const dest = pixelWords(output);
  for (let y = 0, index = 0; y < tileH; y++) {
    for (let x = 0; x < tileW; x++, index++) {
      const from = tileSourceIndex(x, y, tileW, tileH, cell);
      if (from >= 0) dest[index] = source[from];
    }
  }
  return output;
}

export function tryGetTilemapContext(
  doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id, frameIndex = doc.activeFrame,
): ValidationResult<TilemapContext | undefined> {
  const frame = doc.frames[frameIndex];
  const layer = doc.layers.find((item) => item.id === layerId && item.kind === "tilemap");
  const tileset = doc.tilesets?.find((item) => item.id === layer?.tilesetId);
  if (!frame || !layer) return valid(undefined);
  if (!tileset) return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilesetId");
  const size = tryGetTilemapGridSize(doc.width, doc.height, tileset.tileW, tileset.tileH);
  if (!size.ok) return size;
  const celId = Object.hasOwn(frame.cels, layer.id) ? frame.cels[layer.id] : undefined;
  const cells = celId !== undefined ? doc.tilemapStore?.get(celId) : new Uint32Array(size.value.width * size.value.height);
  if (!cells) return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
  const context = { ...size.value, cells, celId, frame, layer, tileset };
  const grid = tryCheckTileGrid(context);
  return grid.ok ? valid(context) : grid;
}

/** Keep editable links together. Locked layers and foreign sets keep their original index buffer. */
export function replaceTilesetTilemapCells(
  doc: PixelDocument, tilesetId: string, edits: ReadonlyMap<CelId, TileGrid["cells"]>,
): PixelDocument {
  if (!edits.size) return doc;
  const linkedLayers = new Set<string>();
  const editable = new Set<CelId>();
  const shared = new Set<CelId>();
  for (const [index, layer] of doc.layers.entries()) {
    if (layer.kind !== "tilemap") continue;
    const linked = layer.tilesetId === tilesetId && !isLayerEffectivelyLocked(doc.layers, index);
    if (linked) linkedLayers.add(layer.id);
    const target = linked ? editable : shared;
    for (const frame of doc.frames) {
      if (!Object.hasOwn(frame.cels, layer.id)) continue;
      const id = frame.cels[layer.id];
      if (edits.has(id)) target.add(id);
    }
  }
  if (!editable.size) return doc;
  const tilemapStore = new Map(doc.tilemapStore);
  const detached = new Map<CelId, CelId>();
  for (const [id, cells] of edits) {
    if (!editable.has(id)) continue;
    const newId = shared.has(id) ? "tmap_" + crypto.randomUUID() : id;
    tilemapStore.set(newId, cells);
    if (newId !== id) detached.set(id, newId);
  }
  if (!detached.size) return { ...doc, tilemapStore };
  const frames = doc.frames.map((frame) => {
    let cels = frame.cels;
    for (const id of linkedLayers) {
      const newId = Object.hasOwn(cels, id) ? detached.get(cels[id]) : undefined;
      if (!newId) continue;
      if (cels === frame.cels) cels = { ...cels };
      cels[id] = newId;
    }
    return cels === frame.cels ? frame : { ...frame, cels };
  });
  return { ...doc, frames, tilemapStore };
}

/** Associate a grid edit with the document, allocating a cel for the first stroke. */
export function tryUpdateTilemapCel(
  doc: PixelDocument, edit: (grid: TilemapContext) => TileGrid["cells"] | ValidationFailure,
  layerId = doc.layers[doc.activeLayer]?.id, frameIndex = doc.activeFrame,
): ValidationResult<PixelDocument> {
  const resolved = tryGetTilemapContext(doc, layerId, frameIndex);
  if (!resolved.ok) return resolved;
  const context = resolved.value;
  if (!context || isLayerEffectivelyLocked(doc.layers, doc.layers.indexOf(context.layer))) return valid(doc);
  const cells = edit(context);
  if ("ok" in cells) return cells;
  if (cells === context.cells) return valid(doc);
  const checked = tryCheckTileGrid({ ...context, cells });
  if (!checked.ok) return checked;
  const indices = new Set(context.tileset.tiles.map(({ index }) => index));
  const allowed = TILE_INDEX_MASK | TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90;
  if (cells.some((raw) => {
    const index = raw & TILE_INDEX_MASK;
    return (raw & ~allowed) !== 0 || (index !== 0 && !indices.has(index));
  })) return invalid("INVALID_INPUT", "tile.cells", "cells");
  if (context.celId) {
    const next = replaceTilesetTilemapCells(doc, context.tileset.id, new Map([[context.celId, cells]]));
    return (next.frames !== doc.frames ? pixelLimitIssue(next) : undefined) ?? valid(next);
  }
  const limit = pixelLimitIssue(doc, cells.length);
  if (limit) return limit;
  const celId = "tmap_" + crypto.randomUUID();
  const frames = doc.frames.slice();
  frames[frameIndex] = { ...context.frame, cels: { ...context.frame.cels, [context.layer.id]: celId } };
  return valid({ ...doc, frames, tilemapStore: new Map(doc.tilemapStore).set(celId, cells) });
}

export type TilePixelHit = { tile: TileEntry; cell: Point; x: number; y: number };

// Tile entry arrays are immutable after publication. Sparse IDs need an index
// so a loupe over a large tileset doesn't scan the list for every sample.
const tileLookups = new WeakMap<TileEntry[], Map<number, TileEntry>>();
function tileByIndex(tiles: TileEntry[], index: number) {
  if (!index) return;
  if (tiles[index - 1]?.index === index) return tiles[index - 1];
  let lookup = tileLookups.get(tiles);
  if (!lookup) {
    lookup = new Map(tiles.map(tile => [tile.index, tile]));
    tileLookups.set(tiles, lookup);
  }
  return lookup.get(index);
}

export function locateTilePixel(
  grid: TilemapContext, pixelWidth: number, pixelHeight: number, px: number, py: number,
): TilePixelHit | undefined {
  if (!contains({ width: pixelWidth, height: pixelHeight }, px, py)) return;
  const { tileW, tileH } = grid.tileset;
  const cell = tileCellAtPixel(px, py, tileW, tileH);
  const fields = unpackTileCell(pickTileAt(grid, cell.x, cell.y) ?? 0);
  const tile = tileByIndex(grid.tileset.tiles, fields.index);
  if (!tile) return;
  const index = tileSourceIndex(px % tileW, py % tileH, tileW, tileH, fields);
  if (index < 0) return;
  return { tile, cell, x: index % tileW, y: Math.floor(index / tileW) };
}

/** Keep the tile CelId stable so every instance, including linked frames, sees the new pixels. */
export function tryEditTilePixelInPlace(
  doc: PixelDocument, px: number, py: number, color: Color,
  layerId = doc.layers[doc.activeLayer]?.id, frameIndex = doc.activeFrame,
): ValidationResult<PixelDocument> {
  const resolved = tryGetTilemapContext(doc, layerId, frameIndex);
  if (!resolved.ok) return resolved;
  const grid = resolved.value;
  if (!grid || isLayerEffectivelyLocked(doc.layers, doc.layers.indexOf(grid.layer))) return valid(doc);
  const hit = locateTilePixel(grid, doc.width, doc.height, px, py);
  if (!hit) return valid(doc);
  const source = doc.tilePixelStore?.get(hit.tile.celId);
  const { tileW, tileH } = grid.tileset;
  if (!source || source.length !== tileW * tileH * 4) return invalid("CORRUPT_PROJECT", "project.tilePixels", "tilePixelStore");
  const protection = tryTileProtection(doc);
  if (!protection.ok) return protection;
  if (protection.value.pixels.has(hit.tile.celId)) return lockedTileIssue(hit.tile.index);
  const editor = new PixelEditor(source, tileW, tileH);
  editor.write(hit.y * tileW + hit.x, color, grid.layer.alphaLock || protection.value.alpha.has(hit.tile.celId));
  const { pixels } = editor.finish();
  return valid(pixels === source ? doc : { ...doc, tilePixelStore: new Map(doc.tilePixelStore).set(hit.tile.celId, pixels) });
}

/** Render RGBA for a canvas-space rectangle (defaults to the whole canvas). Outside the map is transparent. */
export function tryRasterizeTilemap(
  grid: TileGrid, pixelWidth: number, pixelHeight: number, tileset: Tileset,
  tilePixelStore: ReadonlyMap<CelId, Pixels>, region: Rect = { x: 0, y: 0, w: pixelWidth, h: pixelHeight },
): ValidationResult<Pixels> {
  const checked = tryCheckTileGrid(grid);
  if (!checked.ok) return checked;
  const { tileW, tileH } = tileset;
  const size = tryGetTilemapGridSize(pixelWidth, pixelHeight, tileW, tileH);
  if (!size.ok) return size;
  if (size.value.width !== grid.width || size.value.height !== grid.height) {
    return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
  }
  if (!validSize(region.w, region.h) || !Number.isInteger(region.x) || !Number.isInteger(region.y)) {
    return invalid("INVALID_INPUT", "tile.region", "region");
  }
  const output = new Uint8ClampedArray(region.w * region.h * 4);
  const target = pixelWords(output);
  const right = Math.min(pixelWidth, region.x + region.w);
  const bottom = Math.min(pixelHeight, region.y + region.h);
  const xStart = Math.max(0, region.x);
  const yStart = Math.max(0, region.y);
  if (right <= xStart || bottom <= yStart) return valid(output);
  const celByIndex = new Map(tileset.tiles.map(({ index, celId }) => [index, celId]));
  type TileRaster = { words: Uint32Array<ArrayBuffer>; rows?: Uint32Array<ArrayBuffer>[] };
  const cache = new Map<number, TileRaster>();
  for (let ty = Math.floor(yStart / tileH); ty < Math.ceil(bottom / tileH); ty++) {
    for (let tx = Math.floor(xStart / tileW); tx < Math.ceil(right / tileW); tx++) {
      const raw = grid.cells[ty * grid.width + tx];
      if (!(raw & TILE_INDEX_MASK)) continue;
      const cached = cache.get(raw);
      let tile: TileRaster;
      if (cached) {
        tile = cached;
        // Repeated cells share row views so blitting does not allocate a subarray per row.
        tile.rows ??= Array.from({ length: tileH }, (_, row) => tile.words.subarray(row * tileW, (row + 1) * tileW));
      } else {
        const cell = unpackTileCell(raw);
        const id = celByIndex.get(cell.index);
        const pixels = id && tilePixelStore.get(id);
        if (!pixels || pixels.length !== tileW * tileH * 4) {
          return invalid("CORRUPT_PROJECT", "project.tilePixels", "tilePixelStore", { index: cell.index });
        }
        tile = { words: pixelWords(transformTilePixels(pixels, tileW, tileH, cell)) };
        cache.set(raw, tile);
      }
      const x = tx * tileW;
      const y = ty * tileH;
      const left = Math.max(x, xStart);
      const end = Math.min(x + tileW, right);
      const span = end - left;
      for (let py = Math.max(y, yStart); py < Math.min(y + tileH, bottom); py++) {
        const source = (py - y) * tileW + left - x;
        const dest = (py - region.y) * region.w + left - region.x;
        if (tile.rows && span === tileW) target.set(tile.rows[py - y], dest);
        else if (span >= 64) target.set(tile.words.subarray(source, source + span), dest);
        else {
          for (let offset = 0; offset < span; offset++) target[dest + offset] = tile.words[source + offset];
        }
      }
    }
  }
  return valid(output);
}

export const packTileCell = asserting(tryPackTileCell);
export const getTilemapGridSize = asserting(tryGetTilemapGridSize);
export const checkTileGrid = asserting(tryCheckTileGrid);
export const getTilemapContext = asserting(tryGetTilemapContext);
export const updateTilemapCel = asserting(tryUpdateTilemapCel);
export const editTilePixelInPlace = asserting(tryEditTilePixelInPlace);
export const rasterizeTilemap = asserting(tryRasterizeTilemap);
