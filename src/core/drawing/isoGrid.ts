import type { Pixels, Point, Rect } from "../types";
import { checkPixelPoint } from "./geometry";

export type IsoGridOptions = { tileWidth?: number; origin?: Point };
export type IsoCell = { col: number; row: number };
export type IsoGridLine = { start: Point; end: Point };

/** A 2:1 guide needs an even span. Never round the actual extraction cell. */
export function isoGuideSize(cellWidth: number) {
  const height = Math.max(1, Math.ceil(cellWidth / 2));
  return { width: height * 2, height };
}

function grid({ tileWidth = 32, origin = { x: 0, y: 0 } }: IsoGridOptions) {
  if (!Number.isSafeInteger(tileWidth) || tileWidth < 2 || tileWidth % 2 ||
    !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) {
    throw new RangeError("The isometric grid requires an even positive tile width and a finite origin.");
  }
  return { origin, halfWidth: tileWidth / 2, halfHeight: tileWidth / 4 };
}

/** Integer grid coordinates give the top vertex of a cell. Add 0.5 on each axis for its center. */
export function isoToPixel(col: number, row: number, options: IsoGridOptions = {}): Point {
  const { origin, halfWidth, halfHeight } = grid(options);
  return { x: origin.x + (col - row) * halfWidth, y: origin.y + (col + row) * halfHeight };
}

export function pixelToIso(px: number, py: number, options: IsoGridOptions = {}): IsoCell {
  const { origin, halfWidth, halfHeight } = grid(options);
  const x = (px - origin.x) / halfWidth;
  const y = (py - origin.y) / halfHeight;
  return { col: (x + y) / 2, row: (y - x) / 2 };
}

/** Pick the half-open cell containing a screen point, including negative indices. */
export function pickIsoCell(px: number, py: number, options: IsoGridOptions = {}): IsoCell {
  const { col, row } = pixelToIso(px, py, options);
  return { col: Math.floor(col) + 0, row: Math.floor(row) + 0 };
}

/** Two families of clipped lines, without doubled edges between adjacent diamonds. */
export function isoGridLines(bounds: Rect, options: IsoGridOptions = {}): IsoGridLine[] {
  const { x, y, w, h } = bounds;
  if (![x, y, w, h, x + w, y + h].every(Number.isFinite) || w < 0 || h < 0) {
    throw new RangeError("Grid bounds must be finite and nonnegative in size.");
  }
  if (!w || !h) return [];
  const { origin, halfWidth } = grid(options);
  const lines: IsoGridLine[] = [];
  const xMax = x + w;
  const yMax = y + h;
  const addFamily = (slope: number) => {
    const left = (x - origin.x) * slope;
    const right = (xMax - origin.x) * slope;
    const start = Math.ceil((y - origin.y - Math.max(left, right)) / halfWidth);
    const end = Math.floor((yMax - origin.y - Math.min(left, right)) / halfWidth);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new RangeError("Grid bounds exceed the supported coordinate range.");
    }
    for (let i = start; i <= end; i++) {
      const intercept = origin.y + i * halfWidth;
      const topX = origin.x + (y - intercept) / slope;
      const bottomX = origin.x + (yMax - intercept) / slope;
      const from = Math.max(x, Math.min(topX, bottomX));
      const to = Math.min(xMax, Math.max(topX, bottomX));
      if (from >= to) continue;
      lines.push({
        start: { x: from, y: intercept + (from - origin.x) * slope },
        end: { x: to, y: intercept + (to - origin.x) * slope },
      });
    }
  };
  addFamily(0.5);
  addFamily(-0.5);
  return lines;
}

/** Snap a pixel line to integer steps along one of the two 2:1 diagonals. */
export function snapIsoLineEndpoint(start: Point, end: Point): Point {
  checkPixelPoint(start);
  checkPixelPoint(end);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const direction = dx * dy < 0 ? -1 : 1;
  const steps = Math.round((2 * dx + direction * dy) / 5);
  return { x: start.x + 2 * steps, y: start.y + direction * steps };
}

/**
 * Snaps a line endpoint to the nearest pixel-art 2:1 isometric axis:
 * vertical (0:1), horizontal (1:0), or 2:1 diagonals (+2:+1 / +2:-1).
 */
export function snapIsoOrAxisEndpoint(start: Point, end: Point): Point {
  checkPixelPoint(start);
  checkPixelPoint(end);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return { ...start };
  const candidates: Point[] = [
    { x: start.x, y: end.y },
    { x: end.x, y: start.y },
    snapIsoLineEndpoint(start, end),
  ];
  let best = candidates[0];
  let bestDist = Infinity;
  for (const c of candidates) {
    const dist = (c.x - end.x) ** 2 + (c.y - end.y) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

export type IsoCubeColors = {
  top: readonly [number, number, number, number];
  left: readonly [number, number, number, number];
  right: readonly [number, number, number, number];
  outline?: readonly [number, number, number, number] | null;
};

/**
 * Generates crisp pixel-art 2:1 isometric cube or flat diamond pixels onto an RGBA buffer.
 * Set `extrudeHeight = 0` for a flat 2:1 isometric diamond tile.
 */
export function rasterizeIsoCube(
  width: number,
  height: number,
  tileW: number,
  extrudeHeight: number,
  colors: IsoCubeColors,
  basePixels?: Pixels,
): Pixels {
  const out: Pixels = basePixels ? basePixels.slice() : new Uint8ClampedArray(width * height * 4);
  const safeW = Math.max(4, Math.min(width, Math.floor(tileW / 2) * 2));
  const halfW = safeW / 2;
  const halfH = Math.max(2, Math.floor(safeW / 4));
  const h = Math.max(0, Math.min(height - halfH * 2, Math.round(extrudeHeight)));
  const totalH = halfH * 2 + h;
  const ox = Math.floor((width - safeW) / 2);
  const oy = Math.floor((height - totalH) / 2);

  const put = (x: number, y: number, rgba: readonly [number, number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const o = (y * width + x) * 4;
    out[o] = rgba[0];
    out[o + 1] = rgba[1];
    out[o + 2] = rgba[2];
    out[o + 3] = rgba[3];
  };

  // Top 2:1 diamond face
  for (let row = 0; row < halfH * 2; row++) {
    const dist = row < halfH ? row : (halfH * 2 - 1 - row);
    const span = (dist + 1) * 2;
    const xStart = ox + halfW - span;
    const xEnd = ox + halfW + span - 1;
    const py = oy + row;
    for (let px = xStart; px <= xEnd; px++) {
      const isEdge = row === 0 || row === halfH * 2 - 1 || px === xStart || px === xEnd || px === xStart + 1 || px === xEnd - 1;
      put(px, py, colors.outline && isEdge ? colors.outline : colors.top);
    }
  }

  // Left and right vertical extruded faces
  if (h > 0) {
    for (let dx = 0; dx < halfW; dx++) {
      const stepY = Math.floor(dx / 2);
      const topLeftY = oy + halfH + stepY;
      const pxL = ox + dx;
      const pxR = ox + safeW - 1 - dx;
      for (let ey = 0; ey < h; ey++) {
        const py = topLeftY + ey;
        const isOutlineL = Boolean(colors.outline && (dx === 0 || dx === halfW - 1 || ey === h - 1));
        const isOutlineR = Boolean(colors.outline && (dx === 0 || dx === halfW - 1 || ey === h - 1));
        put(pxL, py, isOutlineL ? colors.outline! : colors.left);
        put(pxR, py, isOutlineR ? colors.outline! : colors.right);
      }
    }
  }

  return out;
}
