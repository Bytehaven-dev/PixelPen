import { tryFrameViewportReader } from "../compositor";
import type { Result } from "../errors";
import { MAX_EDITABLE_MAP_SIDE } from "../types";
import type { PixelDocument, Pixels, Rect } from "../types";

// Raster documents are limited to 1024. A 256-cell tile grid may be far larger.
// Keep the supported 4096² map editable, without extending full-frame allocations beyond it.
export function needsMapViewport(doc: Pick<PixelDocument, "width" | "height">) {
  return doc.width > MAX_EDITABLE_MAP_SIDE || doc.height > MAX_EDITABLE_MAP_SIDE;
}

export function mapViewportBounds(doc: Pick<PixelDocument, "width" | "height">,
  left: number, top: number, width: number, height: number, zoom: number): Rect {
  const x = Math.min(doc.width, Math.max(0, Math.floor(left / zoom)));
  const y = Math.min(doc.height, Math.max(0, Math.floor(top / zoom)));
  return {
    x, y,
    w: Math.max(0, Math.min(doc.width, Math.ceil((left + width) / zoom)) - x),
    h: Math.max(0, Math.min(doc.height, Math.ceil((top + height) / zoom)) - y),
  };
}

/** Yield between tiles so another scroll, frame change, or close can cancel pending work. */
export function* tryMapViewportTiles(doc: PixelDocument, frame: number, area: Rect): Generator<Rect & { pixels: Pixels }, Result<void>> {
  const read = tryFrameViewportReader(doc, frame, { forExport: true }, 1024 * 1024);
  const edge = 128;
  for (let y = 0; y < area.h; y += edge) {
    for (let x = 0; x < area.w; x += edge) {
      const w = Math.min(edge, area.w - x), h = Math.min(edge, area.h - y);
      const pixels = read({ x: area.x + x, y: area.y + y, w, h });
      if (!pixels.ok) return pixels;
      yield { x, y, w, h, pixels: pixels.value };
    }
  }
  return { ok: true, value: undefined };
}

/** Direct iteration historically reports a failed tile on next(). */
export function* mapViewportTiles(doc: PixelDocument, frame: number, area: Rect) {
  const result = yield* tryMapViewportTiles(doc, frame, area);
  if (!result.ok) throw result.error;
}
