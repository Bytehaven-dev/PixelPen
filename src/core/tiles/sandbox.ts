import { rasterLine } from "../drawing/geometry";
import type { Point } from "../types";
import { autoTileMaskAt, getAutoTileSlot, type AutoTileLayout, type AutoTileSlot } from "./autotile";

export const SANDBOX_SIDE = 8;

/** Use the same connections for the hand-painted sandbox and the 3×3 inspection. */
export function sandboxSlotAt(layout: AutoTileLayout, terrain: readonly boolean[], x: number, y: number,
  side = SANDBOX_SIDE) {
  const mask = autoTileMaskAt(layout.mode, terrain, side, side, x, y);
  return mask === null ? undefined : getAutoTileSlot(layout, mask);
}

export function sandboxNeighborhood(slot: AutoTileSlot): boolean[] {
  const [n, ne, e, se, s, sw, w, nw] = slot.wangId;
  return [nw, n, ne, w, 1, e, sw, s, se].map(Boolean);
}

/** Paint a continuous stroke within the sandbox; reuse the input for a no-op. */
export function paintSandboxTerrain(terrain: boolean[], from: Point, to: Point, paint: boolean): boolean[] {
  let next = terrain;
  for (const { x, y } of rasterLine(from, to)) {
    if (x < 0 || y < 0 || x >= SANDBOX_SIDE || y >= SANDBOX_SIDE) continue;
    const index = y * SANDBOX_SIDE + x;
    if (terrain[index] === paint) continue;
    if (next === terrain) next = terrain.slice();
    next[index] = paint;
  }
  return next;
}

/** Grow a single four-connected island, surrounded by at least one empty cell. */
export function createSandboxIsland(seed: number): boolean[] {
  const terrain = Array<boolean>(SANDBOX_SIDE ** 2).fill(false);
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const centerX = 3 + Math.floor(random() * 2);
  const centerY = 3 + Math.floor(random() * 2);
  terrain[centerY * SANDBOX_SIDE + centerX] = true;
  const size = 14 + Math.floor(random() * 12);

  for (let count = 1; count < size; count++) {
    const frontier: number[] = [];
    for (let y = 1; y < SANDBOX_SIDE - 1; y++) {
      for (let x = 1; x < SANDBOX_SIDE - 1; x++) {
        const cell = y * SANDBOX_SIDE + x;
        if (!terrain[cell] && (terrain[cell - 1] || terrain[cell + 1]
          || terrain[cell - SANDBOX_SIDE] || terrain[cell + SANDBOX_SIDE])) {
          frontier.push(cell);
        }
      }
    }
    terrain[frontier[Math.floor(random() * frontier.length)]] = true;
  }
  return terrain;
}
