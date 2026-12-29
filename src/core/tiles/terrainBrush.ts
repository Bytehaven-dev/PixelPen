import { TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK, TILE_ROT_90 } from "../types";
import type { Tileset } from "../types";
import { autoTileNeighborMask, getAutoTileLayout, getAutoTileSlot, normalizeAutoTileMask } from "./autotile";
import type { AutoTileKind } from "./autotile";
import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { tryCheckTileGrid, pickTileAt } from "./tilemap";
import type { TileGrid } from "./tilemap";

/** The lowest entry index is the default when a tileset has several tiles for the same mask. */
export function createTerrainBrush(tileset: Tileset) {
  const mode = tileset.autoTileMode;
  if (mode === "none") return;
  const layout = getAutoTileLayout(mode);
  const indices = new Map<number, number>();
  const masks = new Map<number, number>();
  for (const tile of tileset.tiles) {
    const mask = tile.terrainMask;
    if (mask === undefined || normalizeAutoTileMask(mode, mask) !== mask) continue;
    const slot = getAutoTileSlot(layout, mask).index;
    masks.set(tile.index, mask);
    if (tile.index < (indices.get(slot) ?? Infinity)) indices.set(slot, tile.index);
  }
  return { mode, layout, indices, masks };
}

// Match the displayed connections, including the cell's source-axis flips and clockwise turn.
function placedMask(mode: AutoTileKind, mask: number, cell: number) {
  if (!(cell & (TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90))) return mask;
  const count = mode === "blob16" ? 4 : 8;
  let result = 0;
  for (let bit = 0; bit < count; bit++) {
    if (!(mask & (1 << bit))) continue;
    let dest = bit;
    if (cell & TILE_FLIP_H) dest = (count - dest) % count;
    if (cell & TILE_FLIP_V) dest = (count + count / 2 - dest) % count;
    if (cell & TILE_ROT_90) dest = (dest + count / 4) % count;
    result |= 1 << dest;
  }
  return result;
}

/** Paint/erase terrain and retile the touched 3×3 neighborhood. An incomplete lookup is atomic. */
export function tryPaintTerrainBrush(
  grid: TileGrid, tileset: Tileset, x: number, y: number, paint: boolean,
): ValidationResult<TileGrid["cells"]> {
  const checked = tryCheckTileGrid(grid);
  if (!checked.ok) return checked;
  const brush = createTerrainBrush(tileset);
  const cell = pickTileAt(grid, x, y);
  if (!brush || cell === undefined || (!paint && !brush.masks.has(cell & TILE_INDEX_MASK))) return valid(grid.cells);

  const occupied = (gx: number, gy: number) => gx === x && gy === y ? paint
    : brush.masks.has((pickTileAt(grid, gx, gy) ?? 0) & TILE_INDEX_MASK);
  let result = grid.cells;
  for (let gy = Math.max(0, y - 1); gy <= Math.min(grid.height - 1, y + 1); gy++) {
    for (let gx = Math.max(0, x - 1); gx <= Math.min(grid.width - 1, x + 1); gx++) {
      const i = gy * grid.width + gx;
      const center = gx === x && gy === y;
      if (!center && !occupied(gx, gy)) continue;
      let next = 0;
      if (occupied(gx, gy)) {
        const mask = autoTileNeighborMask(brush.mode, (dx, dy) => occupied(gx + dx, gy + dy));
        const current = grid.cells[i];
        const original = brush.masks.get(current & TILE_INDEX_MASK);
        if (original !== undefined && placedMask(brush.mode, original, current) === mask) continue;
        const slot = getAutoTileSlot(brush.layout, mask);
        const tile = brush.indices.get(slot.index);
        if (tile === undefined) return invalid("EDIT_REJECTED", "tile.terrain", "terrainMask", { mask: slot.mask });
        next = tile;
      }
      if (next === grid.cells[i]) continue;
      if (result === grid.cells) result = grid.cells.slice();
      result[i] = next;
    }
  }
  return valid(result);
}

export const paintTerrainBrush = asserting(tryPaintTerrainBrush);
