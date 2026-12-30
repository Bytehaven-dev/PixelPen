import { getMaterialMaps, MATERIAL_CHANNELS } from "../types";
import type { Result } from "../errors";
import { tryPixelCapacity } from "../projectBudget";
import { asRangeError } from "../projectErrors";
import type { Layer, LayerId, PixelDocument, Pixels, Point, Rect } from "../types";
import { readColor } from "../palette/color";
import { buildPaletteSwap, findPaletteVariant } from "../palette/swap";
import type { GuidesState } from "../guides";
import { canvasGuides } from "../guides";
import { getTilemapContext, locateTilePixel } from "../tiles/tilemap";
import { tryBatchTransformCels } from "../selection/batchTransform";
import { materialRasterChannel, rasterCelAccess } from "../selection/rasterTargets";
import { translateRaster, visibleBounds } from "../motion/raster";
import { idAllocator } from "./edit";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible, layerAncestors } from "./tree";
import { layersForFrame } from "./frameOrder";

export type MoveOptions = { auto: boolean; snap: boolean; scope: "current" | "selected" | "all" };
export const defaultMove: MoveOptions = { auto: true, snap: false, scope: "current" };

export function movableLayers(doc: PixelDocument, ids: readonly LayerId[]) {
  return doc.layers.filter((layer, i) => layer.kind === "raster" && !layer.alphaLock && isLayerEffectivelyVisible(doc.layers, i)
    && !isLayerEffectivelyLocked(doc.layers, i)
    && layerAncestors(doc.layers, i).some((p) => ids.includes(p.id))).map((layer) => layer.id);
}

/** Return selectable ink from front to back. A locked base can still mask an editable clip. */
export function hitLayers(doc: PixelDocument, point: Point, variantId?: string | null): Layer[] {
  if (point.x < 0 || point.y < 0 || point.x >= doc.width || point.y >= doc.height) return [];
  const index = (point.y * doc.width + point.x) * 4;
  const variant = findPaletteVariant(doc, variantId);
  const swap = variant && buildPaletteSwap(doc.palette, variant);
  const children = layersForFrame(doc.layers, doc.activeFrame);
  const frame = doc.frames[doc.activeFrame];
  const hits: Layer[] = [];
  function alphaAt(pixels: Pixels | undefined, offset: number) {
    // Source transparency is skipped before skin lookup, just as in blendView.
    if (!pixels?.[offset + 3]) return 0;
    return (swap?.get(readColor(pixels, offset)) ?? pixels[offset + 3]) & 255;
  }
  function tileInk(layer: Layer) {
    if (!frame.cels[layer.id]) return 0;
    const grid = getTilemapContext(doc, layer.id);
    if (!grid) return 0;
    const hit = locateTilePixel(grid, doc.width, doc.height, point.x, point.y);
    if (!hit) return 0;
    const source = doc.tilePixelStore?.get(hit.tile.celId);
    return alphaAt(source, (hit.y * grid.tileset.tileW + hit.x) * 4);
  }
  function stack(parent: LayerId | null): number {
    let base = 0, painted = 0;
    for (const layer of children.get(parent) ?? []) {
      if (!layer.clippingMask) base = 0;
      if ((!base && layer.clippingMask) || !layer.opacity || !isLayerEffectivelyVisible(doc.layers, doc.layers.indexOf(layer))) continue;
      const start = hits.length;
      const source = layer.kind === "group" ? stack(layer.id)
        : layer.kind === "tilemap" ? tileInk(layer)
        : layer.kind === "raster" ? alphaAt(doc.celStore.get(frame.cels[layer.id]), index) : 0;
      const ink = (layer.clippingMask ? Math.round(source * base / 255) : source) * layer.opacity / 100;
      if (!layer.clippingMask) base = Math.round(ink);
      if (!Math.round(ink)) {
        hits.length = start; // A fully masked group cannot supply selectable children.
        continue;
      }
      painted = Math.round(ink + painted * (255 - ink) / 255);
      if (layer.kind === "raster" && !layer.alphaLock && !isLayerEffectivelyLocked(doc.layers, doc.layers.indexOf(layer))) hits.push(layer);
    }
    return painted;
  }
  stack(null);
  return hits.reverse();
}

/** Picking for a brush must also respect locks on other references to the same pixels. */
export function pickPaintLayer(doc: PixelDocument, point: Point, variantId?: string | null) {
  const frameId = doc.frames[doc.activeFrame].id;
  return hitLayers(doc, point, variantId).find(layer => {
    if (materialRasterChannel(doc, layer.id) !== "base") return false;
    const access = rasterCelAccess(doc, layer.id, frameId);
    return access?.visible && !access.locked && !access.alphaLock;
  });
}

// A cel can be shared by other frames, other layers, or a material map.
// Split only crossing links and preserve sharing within the moved set.
export function tryMovePixels(doc: PixelDocument, ids: readonly LayerId[], frames: readonly string[], delta: Point,
  budgetDoc: PixelDocument = doc): Result<PixelDocument> {
  if (delta.x === 0 && delta.y === 0) return { ok: true, value: doc };
  const moved = new Set(movableLayers(doc, ids));
  const frameIds = new Set(frames);
  if (!moved.size || !frames.length) return { ok: true, value: doc };
  const materials = getMaterialMaps(doc).cels;
  const retained = new Set(MATERIAL_CHANNELS.flatMap((key) => Object.values(materials[key])));
  for (const brush of doc.customBrushes ?? []) retained.add(brush.celId);
  const grids = new Set(doc.layers.filter(layer => layer.kind === "tilemap").map(layer => layer.id));
  const selected = new Set<string>();
  for (const frame of doc.frames) {
    for (const [layer, cel] of Object.entries(frame.cels)) {
      if (grids.has(layer)) continue;
      (frameIds.has(frame.id) && moved.has(layer) ? selected : retained).add(cel);
    }
  }
  if (!selected.size) return { ok: true, value: doc };
  const allocate = idAllocator("cel_move", doc.celStore.keys());
  const split = new Map([...selected].filter((id) => retained.has(id)).map((id) => [id, allocate()]));
  let source = doc;
  if (split.size) {
    // A drag preview only projects one frame, but its material tracks can still reference other frames.
    const capacity = tryPixelCapacity(budgetDoc, split.size * doc.width * doc.height);
    if (!capacity.ok) return capacity;
    const celStore = new Map(doc.celStore);
    for (const [old, id] of split) celStore.set(id, celStore.get(old)!);
    source = { ...doc, celStore, frames: doc.frames.map((frame) => {
      if (!frameIds.has(frame.id)) return frame;
      const cels = { ...frame.cels };
      let changed = false;
      for (const layer of moved) {
        const other = split.get(cels[layer]);
        if (other) { cels[layer] = other; changed = true; }
      }
      return changed ? { ...frame, cels } : frame;
    }) };
  }
  const result = tryBatchTransformCels(source, { kind: "selection", frameIds: frames, layerIds: [...moved] },
    { kind: "translate", dx: delta.x, dy: delta.y });
  if (!result.ok) return result;
  return { ok: true, value: result.value.changedCelIds.length ? result.value.doc : doc };
}

/** Compatibility for callers expecting a document. Gestures and commits use tryMovePixels. */
export function movePixels(doc: PixelDocument, ids: readonly LayerId[], frames: readonly string[], delta: Point): PixelDocument {
  const result = tryMovePixels(doc, ids, frames, delta);
  if (!result.ok) throw result.error.code === "INVALID_INPUT" ? asRangeError(result.error) : result.error;
  return result.value;
}

export type MoveGeometry = { bounds: Rect; x: number[]; y: number[] };

/** Preview a single independent raster against the prepared stroke compositor.
 * Keep document edits and link splitting in movePixels at commit time. */
export function createLayerMovePreview(doc: PixelDocument, ids: readonly LayerId[], bounds: Rect) {
  const layer = doc.layers[doc.activeLayer];
  if (ids.length !== 1 || layer?.id !== ids[0] || layer.kind !== "raster" || layer.alphaLock
    || doc.tileConfig.wrapX || doc.tileConfig.wrapY || doc.layers.some(l => l.kind === "reference")
    || !isLayerEffectivelyVisible(doc.layers, doc.activeLayer) || isLayerEffectivelyLocked(doc.layers, doc.activeLayer)) return null;
  const frame = doc.frames[doc.activeFrame];
  const id = frame.cels[layer.id];
  const source = doc.celStore.get(id);
  if (!source) return null;
  const materials = getMaterialMaps(doc).cels;
  if (MATERIAL_CHANNELS.some(key => Object.values(materials[key]).includes(id))
    || doc.frames.some((f, i) => Object.entries(f.cels).some(([key, cel]) =>
      cel === id && (i !== doc.activeFrame || key !== layer.id)))) return null;

  let previous = source, lastX = 0, lastY = 0;
  return ({ x, y }: Point) => {
    // Always translate the original so pixels clipped during the drag can re-enter.
    const pixels = translateRaster(source, doc.width, doc.height, { x, y });
    const dirty = { x: bounds.x + Math.min(lastX, x), y: bounds.y + Math.min(lastY, y),
      w: bounds.w + Math.abs(lastX - x), h: bounds.h + Math.abs(lastY - y) };
    const preview = { pixels, previous, dirty };
    previous = pixels;
    lastX = x;
    lastY = y;
    return preview;
  };
}

const points = (lo: number, size: number) => [lo, lo + size / 2, lo + size];

export function moveGeometry(doc: PixelDocument, ids: LayerId[], snap: boolean, guides?: GuidesState): MoveGeometry | null {
  const x = points(0, doc.width), y = points(0, doc.height);
  if (guides?.snap) for (const guide of canvasGuides(guides, doc.width, doc.height)) (guide.axis === "x" ? x : y).push(guide.pos);
  const moving = new Set(movableLayers(doc, ids));
  let left = doc.width, top = doc.height, right = 0, bottom = 0;
  for (const [i, layer] of doc.layers.entries()) {
    if (layer.kind !== "raster" || (!snap && !moving.has(layer.id)) || !isLayerEffectivelyVisible(doc.layers, i)) continue;
    const pixels = doc.celStore.get(doc.frames[doc.activeFrame].cels[layer.id]);
    const rect = pixels && visibleBounds(pixels, doc.width, doc.height);
    if (!rect) continue;
    if (moving.has(layer.id)) {
      left = Math.min(left, rect.x); top = Math.min(top, rect.y);
      right = Math.max(right, rect.x + rect.w); bottom = Math.max(bottom, rect.y + rect.h);
    } else {
      x.push(...points(rect.x, rect.w)); y.push(...points(rect.y, rect.h));
    }
  }
  return right > left && bottom > top ? { bounds: { x: left, y: top, w: right - left, h: bottom - top }, x, y } : null;
}

export function moveDelta(geometry: MoveGeometry, raw: Point, threshold: number, constrain: boolean) {
  function axis(delta: number, start: number, size: number, targets: number[]) {
    if (delta === 0 || threshold <= 0) return { delta };
    let nearest: number | undefined, offset = Infinity;
    for (const a of points(start, size)) for (const target of targets) {
      const diff = target - a - delta;
      if (Number.isInteger(diff) && Math.abs(diff) <= threshold && Math.abs(diff) < Math.abs(offset)) {
        offset = diff; nearest = target;
      }
    }
    return { delta: nearest == null ? delta : delta + offset, guide: nearest };
  }
  const b = geometry.bounds;
  const horizontal = Math.abs(raw.x) >= Math.abs(raw.y);
  const x = axis(constrain && !horizontal ? 0 : raw.x, b.x, b.w, geometry.x);
  const y = axis(constrain && horizontal ? 0 : raw.y, b.y, b.h, geometry.y);
  return { x: x.delta, y: y.delta, guideX: x.guide, guideY: y.guide };
}
