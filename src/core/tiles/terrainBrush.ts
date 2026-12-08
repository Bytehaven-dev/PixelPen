import { TILE_INDEX_MASK } from "../types";
import type { Tileset } from "../types";
import { autoTileNeighborMask, getAutoTileLayout, getAutoTileSlot, normalizeAutoTileMask } from "./autotile";
import { checkTileGrid, pickTileAt } from "./tilemap";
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

/** Paint/erase terrain and retile the touched 3×3 neighborhood. An incomplete lookup is atomic. */
export function paintTerrainBrush(
  grid: TileGrid, tileset: Tileset, x: number, y: number, paint: boolean,
): TileGrid["cells"] {
  checkTileGrid(grid);
  const brush = createTerrainBrush(tileset);
  const cell = pickTileAt(grid, x, y);
  if (!brush || cell === undefined || (!paint && !brush.masks.has(cell & TILE_INDEX_MASK))) return grid.cells;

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
        const slot = getAutoTileSlot(brush.layout, mask);
        const tile = brush.indices.get(slot.index);
        if (tile === undefined) throw new RangeError("地形集缺少掩码 " + slot.mask + " 对应的瓦片。");
        const current = grid.cells[i];
        next = brush.masks.get(current) === mask ? current : tile;
      }
      if (next === grid.cells[i]) continue;
      if (result === grid.cells) result = grid.cells.slice();
      result[i] = next;
    }
  }
  return result;
}
