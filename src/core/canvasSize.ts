import { getLocale } from "./i18n";
import { tryProjectPixelCount, projectPixelError } from "./projectBudget";
import { visibleBounds } from "./motion/raster";
import { getMaterialMaps, MATERIAL_CHANNELS, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "./types";
import type { PixelDocument, Point, Rect } from "./types";

export const TEMPLATE_SIZE = {
  sprite: [32, 32], autotile: [128, 96], dungeon: [192, 128], ui: [64, 64],
} as const;

export function validSide(n: number) {
  return Number.isInteger(n) && n >= 1 && n <= MAX_SIDE;
}

/** A saved brush keeps its original dimensions and pixels when the canvas changes.
 * Split only links to transformed cels. Several brushes can share the same stamp. */
export function canvasBrushes(doc: PixelDocument) {
  const brushes = doc.customBrushes;
  if (!brushes?.length) return brushes;
  const canvas = new Set(referencedCelIds(doc));
  const copies = new Map<string, string>();
  const reserved = new Set(brushes.map(brush => brush.celId));
  let serial = 0;
  return brushes.map(brush => {
    if (!canvas.has(brush.celId)) return brush;
    let celId = copies.get(brush.celId);
    if (!celId) {
      do { celId = "stamp_" + serial++; } while (canvas.has(celId) || reserved.has(celId) || doc.celStore.has(celId));
      copies.set(brush.celId, celId);
    }
    return { ...brush, celId };
  });
}

export function canvasSizeError(width: number, height: number, cels: number | PixelDocument = 0) {
  const en = getLocale() === "en-US";
  if (!validSide(width) || !validSide(height)) {
    return en ? `Enter whole numbers from 1 to ${MAX_SIDE} px for both dimensions.`
      : `宽高须为 1–${MAX_SIDE} px 的整数。`;
  }
  if (typeof cels !== "number") {
    if (cels.layers.some(layer => layer.kind === "tilemap")) {
      return en ? "Rasterize the tilemap before transforming the canvas." : "画布变换需要先将瓦片地图转换为栅格。";
    }
    const measured = tryProjectPixelCount({ ...cels, width, height, customBrushes: canvasBrushes(cels) });
    if (!measured.ok) return measured.error.message;
    const pixels = measured.value;
    if (pixels <= MAX_UNIQUE_CEL_PIXELS) return "";
    const count = referencedCelIds(cels).length;
    // Report the actionable Cel count only when it describes every buffer.
    if (pixels !== width * height * count) return projectPixelError(pixels);
    cels = count;
  }
  const total = width * height * cels;
  if (total > MAX_UNIQUE_CEL_PIXELS) {
    const count = total.toLocaleString(), limit = MAX_UNIQUE_CEL_PIXELS.toLocaleString();
    return en ? `${cels} unique cels need ${count} pixels. Limit ${limit}. Reduce the dimensions.`
      : `${cels} 个独立 Cel 共需 ${count} 像素，超过 ${limit} 像素上限。请缩小尺寸。`;
  }
  return "";
}

export function reframeOffset(doc: Pick<PixelDocument, "width" | "height">, w: number, h: number, anchor: Point) {
  return { x: Math.trunc((w - doc.width) * anchor.x / 2), y: Math.trunc((h - doc.height) * anchor.y / 2) };
}

/** Resize writes hidden and locked rasters and material channels too. Scan each linked buffer only once. */
export function frameContentBounds(doc: PixelDocument) {
  const maps = getMaterialMaps(doc).cels;
  const layers = doc.layers.filter(layer => layer.kind === "raster");
  const cache = new Map<string, Rect | null>();
  return doc.frames.map(frame => {
    let x = doc.width, y = doc.height, right = 0, bottom = 0;
    function include(id: string | undefined) {
      if (!id) return;
      if (!cache.has(id)) {
        const pixels = doc.celStore.get(id);
        cache.set(id, pixels ? visibleBounds(pixels, doc.width, doc.height) : null);
      }
      const bounds = cache.get(id);
      if (!bounds) return;
      x = Math.min(x, bounds.x);
      y = Math.min(y, bounds.y);
      right = Math.max(right, bounds.x + bounds.w);
      bottom = Math.max(bottom, bounds.y + bounds.h);
    }
    for (const layer of layers) include(frame.cels[layer.id]);
    for (const channel of MATERIAL_CHANNELS) include(maps[channel][frame.id]);
    return right ? { x, y, w: right - x, h: bottom - y } : null;
  });
}

export function croppedFrameCount(bounds: readonly (Rect | null)[], w: number, h: number, offset: Point) {
  return bounds.filter(r => r && (r.x + offset.x < 0 || r.y + offset.y < 0 ||
    r.x + r.w + offset.x > w || r.y + r.h + offset.y > h)).length;
}
