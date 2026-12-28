import { mod, rasterLine } from "../drawing/geometry";
import { resolveAxis } from "../drawing/symmetry";
import { getLocale } from "../i18n";
import type { PixelDocument, Point } from "../types";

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

/** Publish only the stores and cel links changed by this stroke. Keyboard edits
 * such as grid and wrap toggles have independent history entries. */
export function mergeTileStroke(current: PixelDocument, base: PixelDocument, draft: PixelDocument): PixelDocument {
  if (draft === base) return current;
  if (base.width !== current.width || base.height !== current.height || base.layers !== current.layers
    || base.frames !== current.frames || base.tilesets !== current.tilesets
    || base.tilemapStore !== current.tilemapStore || base.tilePixelStore !== current.tilePixelStore) {
    throw new Error(getLocale() === "en-US" ? "The tilemap changed. Retry this stroke."
      : "瓦片地图已变化，本次笔画未提交，请重新绘制。");
  }
  return { ...current, frames: draft.frames, tilemapStore: draft.tilemapStore, tilePixelStore: draft.tilePixelStore };
}
