import { mod } from "../drawing/geometry";
import type { Point, TileConfig } from "../types";

/** Native tilemaps use a fixed cell grid with no visual guide offset or spacing. */
export function tileCellAtPixel(px: number, py: number, tileW: number, tileH: number): Point {
  return { x: Math.floor(px / tileW), y: Math.floor(py / tileH) };
}

export type TileWrapCopy = Point & { opacity: number };

/** Offsets are in canvas pixels. The host draws the original at (0, 0). */
export function getTileWrapCopies(
  width: number, height: number, config: Pick<TileConfig, "wrapX" | "wrapY">, opacity: number,
): TileWrapCopy[] {
  const copies: TileWrapCopy[] = [];
  const xs = config.wrapX ? [-width, 0, width] : [0];
  const ys = config.wrapY ? [-height, 0, height] : [0];
  for (const y of ys) {
    for (const x of xs) {
      if (x || y) copies.push({ x, y, opacity: Math.max(0, Math.min(1, opacity)) });
    }
  }
  return copies;
}

export type TileGridPlacement = { offsetX: number; offsetY: number; spacingX: number; spacingY: number };

function gridBoundaries(length: number, tileSize: number, offset: number, spacing: number): number[] {
  if (!Number.isInteger(tileSize) || tileSize < 1 || !Number.isInteger(spacing) || spacing < 0) return [];
  const pitch = tileSize + spacing;
  const first = mod(offset, pitch) - pitch;
  const boundaries: number[] = [];
  for (let start = first; start <= length; start += pitch) {
    if (start >= 0) boundaries.push(start);
    const end = start + tileSize;
    if (spacing > 0 && end >= 0 && end <= length) boundaries.push(end);
  }
  return boundaries;
}

/** Grid edges in source-pixel coordinates, including both edges of a spaced cell. */
export function getTileGridLines(
  width: number, height: number, config: Pick<TileConfig, "showGrid" | "gridW" | "gridH">, placement: TileGridPlacement,
): { x: number[]; y: number[] } {
  if (!config.showGrid) return { x: [], y: [] };
  return {
    x: gridBoundaries(width, config.gridW, placement.offsetX, placement.spacingX),
    y: gridBoundaries(height, config.gridH, placement.offsetY, placement.spacingY),
  };
}
