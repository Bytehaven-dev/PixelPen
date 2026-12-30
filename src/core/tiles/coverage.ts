import type { Pixels, TilePixelStore, Tileset } from "../types";
import { getAutoTileLayout, type AutoTileLayout, type AutoTileSlot } from "./autotile";
import { sandboxNeighborhood, sandboxSlotAt } from "./sandbox";

/** A view into the source image. No full atlas or per-tile copies for inspection. */
export type TileSource = {
  index: number; pixels: Pixels; stride: number; x: number; y: number; empty: boolean;
};
export type CoverageRow = { slot: AutoTileSlot; sources: TileSource[] };
export type TerrainCoverage = {
  layout: AutoTileLayout; tileW: number; tileH: number; rows: CoverageRow[];
  missing: number; empty: number; variants: number; painted: number; unassigned: number[];
};

function transparent(pixels: Pixels, stride: number, left: number, top: number, w: number, h: number) {
  for (let y = top; y < top + h; y++) {
    const start = (y * stride + left) * 4 + 3;
    for (let i = start; i < start + w * 4; i += 4) if (pixels[i]) return false;
  }
  return true;
}

function summarize(layout: AutoTileLayout, tileW: number, tileH: number, rows: CoverageRow[],
  unassigned: number[] = []): TerrainCoverage {
  let missing = 0, empty = 0, variants = 0, painted = 0;
  for (const { sources } of rows) {
    if (!sources.length) { missing++; continue; }
    // Mirror createTerrainBrush, including imported sets with unsorted or sparse IDs.
    sources.sort((a, b) => a.index - b.index);
    variants += sources.length - 1;
    for (const source of sources) if (source.empty) empty++;
    if (sources.some(source => !source.empty)) painted++;
  }
  return { layout, tileW, tileH, rows, missing, empty, variants, painted, unassigned };
}

export function atlasCoverage(layout: AutoTileLayout, pixels: Pixels, tileW: number, tileH: number) {
  const stride = layout.columns * tileW;
  return summarize(layout, tileW, tileH, layout.slots.map(slot => {
    const x = slot.x * tileW, y = slot.y * tileH;
    return { slot, sources: [{ index: slot.index + 1, pixels, stride, x, y,
      empty: transparent(pixels, stride, x, y, tileW, tileH) }] };
  }));
}

// Indexed tile edits replace their pixel buffers. Aliases need only one alpha scan.
const emptyImages = new WeakMap<Pixels, boolean>();
export function tilesetCoverage(set: Tileset, store: TilePixelStore | undefined) {
  if (set.autoTileMode === "none") return;
  const layout = getAutoTileLayout(set.autoTileMode);
  const rows: CoverageRow[] = layout.slots.map(slot => ({ slot, sources: [] }));
  const byMask = new Map(rows.map(row => [row.slot.mask, row]));
  const { tileW, tileH } = set;
  const unassigned: number[] = [];
  for (const tile of set.tiles) {
    const row = tile.terrainMask === undefined ? undefined : byMask.get(tile.terrainMask);
    if (!row) { unassigned.push(tile.index); continue; }
    const pixels = store?.get(tile.celId);
    if (!pixels || pixels.length !== tileW * tileH * 4) continue;
    let empty = emptyImages.get(pixels);
    if (empty === undefined) {
      empty = transparent(pixels, tileW, 0, 0, tileW, tileH);
      emptyImages.set(pixels, empty);
    }
    row.sources.push({ index: tile.index, pixels, stride: tileW, x: 0, y: 0, empty });
  }
  return summarize(layout, tileW, tileH, rows, unassigned);
}

/** A variant changes only the center sample. Its neighbors use the real brush defaults. */
export function coverageNeighborhood(report: TerrainCoverage, row: CoverageRow, variant: number) {
  const terrain = sandboxNeighborhood(row.slot);
  return terrain.map((occupied, i) => {
    if (!occupied) return null;
    const slot = sandboxSlotAt(report.layout, terrain, i % 3, Math.floor(i / 3), 3)!;
    const sources = report.rows[slot.index].sources;
    return { slot, source: sources[i === 4 ? variant : 0] };
  });
}
