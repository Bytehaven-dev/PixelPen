import { getMaterialMaps, MATERIAL_CHANNELS, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import type { Layer, LayerId, PixelDocument, Point, Rect } from "../types";
import type { GuidesState } from "../guides";
import { batchTransformCels } from "../selection/batchTransform";
import { visibleBounds } from "../motion/raster";
import { idAllocator } from "./edit";
import { groupLayersByParent, isLayerEffectivelyLocked, isLayerEffectivelyVisible, layerAncestors } from "./tree";

export type MoveOptions = { auto: boolean; snap: boolean; scope: "current" | "selected" | "all" };
export const defaultMove: MoveOptions = { auto: true, snap: false, scope: "current" };

export function movableLayers(doc: PixelDocument, ids: readonly LayerId[]) {
  return doc.layers.filter((layer, i) => layer.kind === "raster" && isLayerEffectivelyVisible(doc.layers, i)
    && !isLayerEffectivelyLocked(doc.layers, i)
    && layerAncestors(doc.layers, i).some((p) => ids.includes(p.id))).map((layer) => layer.id);
}

/** Return selectable ink from front to back. A locked base can still mask an editable clip. */
export function hitLayers(doc: PixelDocument, point: Point): Layer[] {
  if (point.x < 0 || point.y < 0 || point.x >= doc.width || point.y >= doc.height) return [];
  const index = (point.y * doc.width + point.x) * 4 + 3;
  const children = groupLayersByParent(doc.layers);
  const frame = doc.frames[doc.activeFrame];
  const hits: Layer[] = [];
  function stack(parent: LayerId | null) {
    let base = false, painted = false;
    for (const layer of children.get(parent) ?? []) {
      if (!layer.clippingMask) base = false;
      if ((!base && layer.clippingMask) || !layer.opacity || !isLayerEffectivelyVisible(doc.layers, doc.layers.indexOf(layer))) continue;
      const ink = layer.kind === "group" ? stack(layer.id)
        : layer.kind === "raster" && Boolean(doc.celStore.get(frame.cels[layer.id])?.[index]);
      if (!layer.clippingMask) base = ink;
      if (!ink) continue;
      painted = true;
      if (layer.kind === "raster" && !isLayerEffectivelyLocked(doc.layers, doc.layers.indexOf(layer))) hits.push(layer);
    }
    return painted;
  }
  stack(null);
  return hits.reverse();
}

// A cel can be shared by other frames, other layers, or a material map.
// Split only crossing links and preserve sharing within the moved set.
export function movePixels(doc: PixelDocument, ids: readonly LayerId[], frames: readonly string[], delta: Point) {
  if (!delta.x && !delta.y) return doc;
  const moved = new Set(movableLayers(doc, ids));
  const frameIds = new Set(frames);
  if (!moved.size || !frames.length) return doc;
  const materials = getMaterialMaps(doc).cels;
  const retained = new Set(MATERIAL_CHANNELS.flatMap((key) => Object.values(materials[key])));
  const selected = new Set<string>();
  for (const frame of doc.frames) {
    for (const [layer, cel] of Object.entries(frame.cels)) {
      (frameIds.has(frame.id) && moved.has(layer) ? selected : retained).add(cel);
    }
  }
  if (!selected.size) return doc;
  const allocate = idAllocator("cel_move", doc.celStore.keys());
  const split = new Map([...selected].filter((id) => retained.has(id)).map((id) => [id, allocate()]));
  let source = doc;
  if (split.size) {
    if ((referencedCelIds(doc).length + split.size) * doc.width * doc.height > MAX_UNIQUE_CEL_PIXELS) {
      throw new RangeError("分离关联帧将超出工程像素上限。");
    }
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
  const result = batchTransformCels(source, { kind: "selection", frameIds: frames, layerIds: [...moved] },
    { kind: "translate", dx: delta.x, dy: delta.y });
  return result.changedCelIds.length ? result.doc : doc;
}

export type MoveGeometry = { bounds: Rect; x: number[]; y: number[] };
const points = (lo: number, size: number) => [lo, lo + size / 2, lo + size];

export function moveGeometry(doc: PixelDocument, ids: LayerId[], snap: boolean, guides?: GuidesState): MoveGeometry | null {
  const x = points(0, doc.width), y = points(0, doc.height);
  if (guides?.visible && guides.snap) for (const guide of guides.items) (guide.axis === "x" ? x : y).push(guide.pos);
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
