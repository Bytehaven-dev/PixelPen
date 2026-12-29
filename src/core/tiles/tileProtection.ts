import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { isLayerEffectivelyLocked } from "../layers/tree";
import { TILE_INDEX_MASK } from "../types";
import type { CelId, PixelDocument, TilemapStore } from "../types";

type Protection = {
  locked: Map<string, Set<number>>;
  pixels: Set<CelId>;
  alpha: Set<CelId>;
};

// An in-place stroke replaces the pixel store on every point but leaves the map
// references unchanged. Cache by immutable document parts, never by tab or ID.
const cache = new WeakMap<TilemapStore, Pick<PixelDocument, "frames" | "layers" | "tilesets"> & Protection>();

export function tryTileProtection({ layers, frames, tilesets, tilemapStore }: PixelDocument): ValidationResult<Protection> {
  const cached = tilemapStore && cache.get(tilemapStore);
  if (cached && cached.layers === layers && cached.frames === frames && cached.tilesets === tilesets) return valid(cached);

  const locked = new Map<string, Set<number>>();
  const alphaLocked = new Map<string, Set<number>>();
  const pixels = new Set<CelId>(), alpha = new Set<CelId>();
  const visited = new Map<Set<number>, Set<CelId>>();
  for (const [index, layer] of layers.entries()) {
    if (layer.kind !== "tilemap" || !layer.tilesetId) continue;
    const target = isLayerEffectivelyLocked(layers, index) ? locked : layer.alphaLock ? alphaLocked : null;
    if (!target) continue;
    let indices = target.get(layer.tilesetId);
    if (!indices) target.set(layer.tilesetId, indices = new Set<number>());
    let seen = visited.get(indices);
    if (!seen) visited.set(indices, seen = new Set<CelId>());
    for (const frame of frames) {
      if (!Object.hasOwn(frame.cels, layer.id)) continue;
      const id = frame.cels[layer.id];
      if (seen.has(id)) continue;
      seen.add(id);
      const cells = tilemapStore?.get(id);
      if (!cells) return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
      for (const raw of cells) {
        const tile = raw & TILE_INDEX_MASK;
        if (tile) indices.add(tile);
      }
    }
  }
  // Distinct indices and even different tilesets can share the same tile art.
  for (const set of tilesets ?? []) {
    const full = locked.get(set.id), opacity = alphaLocked.get(set.id);
    if (!full && !opacity) continue;
    for (const tile of set.tiles) {
      if (full?.has(tile.index)) pixels.add(tile.celId);
      if (opacity?.has(tile.index)) alpha.add(tile.celId);
    }
  }
  const result = { locked, pixels, alpha };
  if (tilemapStore) cache.set(tilemapStore, { layers, frames, tilesets, ...result });
  return valid(result);
}

export const tileProtection = asserting(tryTileProtection);

export function lockedTileIssue(index: number) {
  return invalid("EDIT_REJECTED", "tile.locked", "index", { index });
}

export function lockedTileError(index: number) {
  const { error } = lockedTileIssue(index);
  return Object.assign(new RangeError(error.message), { code: error.code, details: error.details });
}
