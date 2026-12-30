import { mod, rasterLine } from "../drawing/geometry";
import { resolveAxis } from "../drawing/symmetry";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import type { Color, PixelDocument, Point, Rect } from "../types";
import { tryStartLocalTileEdit } from "./tilesetOps";
import { tryEditTilePixelInPlace } from "./tilemap";

/** Keep each repeated copy in its own grid until after interpolation. A partial
 * final cell belongs to that copy, so pixel and cell periods can differ. */
export function* tileStrokePoints(
  doc: Pick<PixelDocument, "width" | "height" | "tileConfig">, from: Point, to: Point, tileW = 1, tileH = 1,
): IterableIterator<Point> {
  const { width, height, tileConfig } = doc;
  const columns = Math.ceil(width / tileW), rows = Math.ceil(height / tileH);
  const cell = (p: Point) => ({
    x: Math.floor(p.x / width) * columns + Math.floor(mod(p.x, width) / tileW),
    y: Math.floor(p.y / height) * rows + Math.floor(mod(p.y, height) / tileH),
  });
  for (const p of rasterLine(cell(from), cell(to))) {
    const x = resolveAxis(p.x, columns, tileConfig.wrapX);
    const y = resolveAxis(p.y, rows, tileConfig.wrapY);
    if (x >= 0 && y >= 0) yield { x, y };
  }
}

export function tileEditBounds(point: Point, tileW: number, tileH: number): Rect {
  return { x: Math.floor(point.x / tileW) * tileW, y: Math.floor(point.y / tileH) * tileH, w: tileW, h: tileH };
}

/** The pointer-down cell remains the boundary, including drags over a wrap copy. */
export function tryPaintTilePixel(doc: PixelDocument, base: PixelDocument, x: number, y: number, color: Color,
  layerId: string, frame: number, cell?: Rect) {
  if (cell) {
    if (x < cell.x || x >= cell.x + cell.w || y < cell.y || y >= cell.y + cell.h) {
      return { ok: true, value: doc } as const;
    }
    if (doc === base) return tryStartLocalTileEdit(doc, x, y, color, layerId, frame);
  }
  return tryEditTilePixelInPlace(doc, x, y, color, layerId, frame);
}

/** Publish the stores, new tile variants and cel links changed by this stroke. Keyboard edits
 * such as grid and wrap toggles have independent history entries. */
export function tryMergeTileStroke(current: PixelDocument, base: PixelDocument, draft: PixelDocument): Result<PixelDocument> {
  if (draft === base) return { ok: true, value: current };
  if (base.width !== current.width || base.height !== current.height || base.layers !== current.layers
    || base.frames !== current.frames || base.tilesets !== current.tilesets
    || base.tilemapStore !== current.tilemapStore || base.tilePixelStore !== current.tilePixelStore) {
    return { ok: false, error: new AppError("REVISION_CONFLICT", getLocale() === "en-US"
      ? "The tilemap changed. Retry this stroke." : "瓦片地图已变化，本次笔画未提交，请重新绘制。") };
  }
  return { ok: true, value: { ...current, frames: draft.frames, tilesets: draft.tilesets,
    tilemapStore: draft.tilemapStore, tilePixelStore: draft.tilePixelStore } };
}

/** Existing direct callers assert on stale drafts. The editor handles the conflict before recording. */
export function mergeTileStroke(current: PixelDocument, base: PixelDocument, draft: PixelDocument): PixelDocument {
  const result = tryMergeTileStroke(current, base, draft);
  if (!result.ok) throw result.error;
  return result.value;
}
