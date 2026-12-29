import type { PixelDocument, TileEntry } from "../types";
import { normalizeAutoTileMask } from "./autotile";
import { tileProtection } from "./tileProtection";

export type TerrainReuseRow = {
  target: TileEntry;
  mask?: number;
  source?: TileEntry;
  alternative?: TileEntry;
  status: "change" | "skip" | "same" | "noMask" | "invalidMask" | "missing" | "ambiguous" | "invalidRect"
    | "locked" | "conflict" | "replace";
};

export type TerrainReusePlan = {
  problem?: "sets" | "empty" | "size" | "mode" | "noTerrain" | "incomplete";
  rows: TerrainReuseRow[];
  canFillMasks: boolean;
  changes: number;
  next: PixelDocument;
};

type Options = {
  fillMissingMasks?: boolean;
  replace?: ReadonlySet<number>;
  skip?: ReadonlySet<number>;
};

function sameCollision(a: TileEntry, b: TileEntry): boolean {
  if (a.collision !== b.collision) return false;
  if (a.collision !== "customRect") return true;
  const r = a.collisionRect, s = b.collisionRect;
  return !!r && !!s && r.x === s.x && r.y === s.y && r.w === s.w && r.h === s.h;
}

/** Prepare exactly one immutable document edit. The preview is also the proposed write. */
export function planTerrainReuse(
  doc: PixelDocument, sourceId: string, targetId: string, options: Options = {},
): TerrainReusePlan {
  const source = doc.tilesets?.find(set => set.id === sourceId);
  const target = doc.tilesets?.find(set => set.id === targetId);
  const empty = { rows: [], changes: 0, next: doc, canFillMasks: false };
  if (!source || !target || source === target) return { ...empty, problem: "sets" };
  if (!source.tiles.length || !target.tiles.length) return { ...empty, problem: "empty" };
  if (source.tileW !== target.tileW || source.tileH !== target.tileH) return { ...empty, problem: "size" };
  const mode = source.autoTileMode;
  if (mode === "none") return { ...empty, problem: "noTerrain" };
  const plain = target.autoTileMode === "none";
  if (!plain && mode !== target.autoTileMode) return { ...empty, problem: "mode" };

  const valid = (mask: number) => Number.isInteger(mask) && normalizeAutoTileMask(mode, mask) === mask;
  const byIndex = new Map<number, TileEntry>();
  // Keep one counterexample per ambiguous mask, even if thousands of variants share it.
  const byMask = new Map<number, { first: TileEntry; alternative?: TileEntry }>();
  for (const tile of source.tiles) {
    byIndex.set(tile.index, tile);
    const mask = tile.terrainMask;
    if (mask === undefined || !valid(mask)) continue;
    const group = byMask.get(mask);
    if (!group) byMask.set(mask, { first: tile });
    else if (!group.alternative && !sameCollision(group.first, tile)) group.alternative = tile;
  }
  if (!byMask.size) return { ...empty, problem: "noTerrain" };

  // Never infer a missing mask from an array offset. Raster extraction can deduplicate
  // tiles, and previously deleted slots leave gaps even in equally sized sets.
  const canFillMasks = byIndex.size === target.tiles.length && target.tiles.every(tile => {
    const peer = byIndex.get(tile.index);
    return peer && (tile.terrainMask === undefined || tile.terrainMask === peer.terrainMask);
  });
  const locked = tileProtection(doc).locked.get(target.id);
  const rows = target.tiles.map((tile): TerrainReuseRow => {
    const mask = tile.terrainMask ?? (canFillMasks && options.fillMissingMasks
      ? byIndex.get(tile.index)?.terrainMask : undefined);
    const row = { target: tile, mask };
    if (mask === undefined) return { ...row, status: "noMask" };
    if (!valid(mask)) return { ...row, status: "invalidMask" };
    const group = byMask.get(mask);
    if (!group) return { ...row, status: "missing" };
    const { first: from, alternative } = group;
    const matched = { ...row, source: from };
    if (alternative) return { ...matched, alternative, status: "ambiguous" };
    const r = from.collisionRect;
    if (from.collision === "customRect" && (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w <= 0 || r.h <= 0)) {
      return { ...matched, status: "invalidRect" };
    }
    const same = sameCollision(from, tile);
    if (same && tile.terrainMask === mask && !plain) return { ...matched, status: "same" };
    if (locked?.has(tile.index)) return { ...matched, status: "locked" };
    if (!same && tile.collision !== "none") {
      return { ...matched, status: options.replace?.has(tile.index) ? "replace" : "conflict" };
    }
    return { ...matched, status: options.skip?.has(tile.index) ? "skip" : "change" };
  });
  const changes = rows.filter(row => row.status === "change" || row.status === "replace").length;
  // Changing a plain set's mode affects the whole set, including any locked references.
  if (plain && (!canFillMasks || !options.fillMissingMasks || changes !== rows.length)) {
    return { ...empty, rows, canFillMasks, problem: "incomplete" };
  }
  if (!changes) return { ...empty, rows, canFillMasks };
  const tiles = rows.map(({ target: tile, source: from, mask, status }) => {
    if (!from || (status !== "change" && status !== "replace")) return tile;
    const next = { ...tile, terrainMask: mask, collision: from.collision };
    if (from.collision === "customRect" && from.collisionRect) next.collisionRect = { ...from.collisionRect };
    else delete next.collisionRect;
    return next;
  });
  const tilesets = doc.tilesets!.map(set => set === target ? { ...set, autoTileMode: mode, tiles } : set);
  return { rows, changes, canFillMasks, next: { ...doc, tilesets } };
}
