import type { AttachmentZOrder, FrameOrder, Layer, LayerId, PixelDocument } from "../types";
import { groupLayersByParent } from "./tree";

export function isOrderSlot(layer: Layer): boolean {
  return layer.parentId === null && layer.kind === "group" && layer.groupMode === "slot" && !layer.clippingMask;
}

export function validFrameOrder(order: FrameOrder, frameCount: number): boolean {
  return !!order && typeof order === "object" && !Array.isArray(order)
    && Object.entries(order).every(([index, value]) =>
      /^(0|[1-9]\d*)$/.test(index) && Number(index) < frameCount && (value === "front" || value === "back"));
}

/** Apply one edit atomically. Missing keys mean the normal stack (or the attachment default). */
export function setFrameOrder<T extends { frameOrder?: FrameOrder }>(
  owner: T, frameCount: number, indices: readonly number[], order: AttachmentZOrder | undefined,
): T {
  if (!indices.length || indices.some(i => !Number.isInteger(i) || i < 0 || i >= frameCount)
    || indices.every(i => owner.frameOrder?.[i] === order)) return owner;
  const frameOrder = { ...owner.frameOrder };
  for (const index of indices) {
    if (order) frameOrder[index] = order;
    else delete frameOrder[index];
  }
  return withFrameOrder(owner, frameOrder);
}

export function withFrameOrder<T extends { frameOrder?: FrameOrder }>(owner: T, frameOrder: FrameOrder): T {
  if (owner.frameOrder === frameOrder) return owner;
  const result = { ...owner };
  if (Object.keys(frameOrder).length) result.frameOrder = frameOrder;
  else delete result.frameOrder;
  return result;
}

export function setSlotFrameOrder(
  doc: PixelDocument, id: LayerId, indices: readonly number[], order: AttachmentZOrder | undefined,
): PixelDocument {
  const index = doc.layers.findIndex(layer => layer.id === id);
  const slot = doc.layers[index];
  if (!slot || slot.locked || !isOrderSlot(slot)) return doc;
  const changed = setFrameOrder(slot, doc.frames.length, indices, order);
  if (changed === slot) return doc;
  const layers = doc.layers.slice();
  layers[index] = changed;
  return { ...doc, layers };
}

/** Shared frame caches span edits, so each override must identify its slot. */
export function frameOrderKey(layers: readonly Layer[], frame: number): string {
  let key = "";
  for (const layer of layers) {
    const order = layer.frameOrder?.[frame];
    // Length-prefix IDs to keep adjacent overrides unambiguous. Other frames do not affect this key.
    if (order && isOrderSlot(layer)) key += `${layer.id.length}:${layer.id}${order[0]}`;
  }
  return key;
}

/** Move whole root stacks, keeping orphan clips at the bottom and siblings stable within each band. */
export function layersForFrame(layers: readonly Layer[], frame: number) {
  const children = groupLayersByParent(layers);
  const roots = children.get(null);
  if (!roots?.some(layer => layer.frameOrder?.[frame] && isOrderSlot(layer))) return children;
  const back: Layer[] = [], normal: Layer[] = [], front: Layer[] = [];
  let target = back;
  for (const layer of roots) {
    if (!layer.clippingMask) {
      const order = isOrderSlot(layer) && layer.frameOrder?.[frame];
      target = order === "front" ? front : order === "back" ? back : normal;
    }
    target.push(layer);
  }
  children.set(null, [...back, ...normal, ...front]);
  return children;
}
