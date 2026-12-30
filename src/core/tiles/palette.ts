import { TILE_INDEX_MASK } from "../types";
import type { PixelDocument, TileEntry, Tileset } from "../types";
import type { TileStamp } from "./tilemap";

export type TilemapEditMode = "stamp" | "pixel" | "terrain";
type Brush = { stamp: TileStamp | null; mode: TilemapEditMode; onlyCell?: boolean };
export type TilemapPaletteView = Brush & {
  tilesetId: string | null;
  saved?: ReadonlyMap<string, Brush>;
};

export function supportsTerrain(set: Tileset): boolean {
  return set.autoTileMode !== "none" && set.tiles.some(tile => tile.terrainMask !== undefined);
}

/** Remember only the brush, never a prior view (which would retain a chain of old maps). */
export function selectTileset(view: TilemapPaletteView, set: Tileset): TilemapPaletteView {
  const same = view.tilesetId === set.id;
  const brush = same ? view : view.saved?.get(set.id);
  let saved = view.saved;
  if (!same && view.tilesetId) {
    saved = new Map(saved).set(view.tilesetId, { stamp: view.stamp, mode: view.mode, onlyCell: view.onlyCell });
  }
  const mode = brush?.mode === "terrain" && !supportsTerrain(set) ? "stamp" : brush?.mode ?? "stamp";
  let stamp = brush?.stamp ?? null;
  if (!stamp || !stamp.cells.every(raw => !raw || set.tiles.some(tile => tile.index === (raw & TILE_INDEX_MASK)))) {
    const first = set.tiles[0];
    stamp = first ? { width: 1, height: 1, cells: Uint32Array.of(first.index) } : null;
  }
  return same && mode === view.mode && stamp === view.stamp ? view : { tilesetId: set.id, mode, stamp, saved, onlyCell: brush?.onlyCell };
}

/** Follow a newly selected map. Asset edits alone must not end an explicit visit to another set. */
export function tilePaletteForDocument(
  doc: PixelDocument, view: TilemapPaletteView = { tilesetId: null, stamp: null, mode: "stamp" }, followLayer = true,
): TilemapPaletteView {
  const sets = doc.tilesets ?? [];
  const active = doc.layers[doc.activeLayer];
  const map = active?.kind === "tilemap" ? sets.find(set => set.id === active.tilesetId) : undefined;
  const set = (followLayer && map) || sets.find(item => item.id === view.tilesetId) || map || sets[0];
  if (!set) return view.tilesetId === null ? view : { tilesetId: null, stamp: null, mode: "stamp" };
  const next = selectTileset(view, set);
  if (next.saved) {
    const ids = new Set(sets.map(item => item.id));
    const kept = [...next.saved].filter(([id]) => ids.has(id));
    if (kept.length !== next.saved.size) return { ...next, saved: new Map(kept) };
  }
  return next;
}

/** Slots are sorted by index but indices may have gaps after a deletion. */
export function tileStampPage(tiles: readonly TileEntry[], stamp: TileStamp | null, pageSize: number): number {
  const raw = stamp?.cells.find(cell => cell !== 0);
  const slot = raw ? tiles.findIndex(tile => tile.index === (raw & TILE_INDEX_MASK)) : -1;
  return slot < 0 ? 0 : Math.floor(slot / pageSize);
}
