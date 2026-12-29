import { asserting, invalid, valid, type ValidationResult } from "../validation";
import type { GroupMode, Layer, LayerId, PixelDocument } from "../types";
import { idAllocator } from "./edit";
import { withFrameOrder } from "./frameOrder";
import { assignSlotVisibility, clippingBase, groupLayersByParent, topVisibleLayer } from "./tree";

export function trySetGroupMode(doc: PixelDocument, groupId: LayerId, mode: GroupMode): ValidationResult<PixelDocument> {
  const group = doc.layers.find((layer) => layer.id === groupId);
  if (group?.kind !== "group") return invalid("EDIT_REJECTED", "layer.missingGroup", "groupId");
  let layers = doc.layers;
  if (mode === "slot") {
    if (group.parentId !== null) return invalid("EDIT_REJECTED", "layer.slotRoot", "groupId");
    const items = doc.layers.filter((layer) => layer.parentId === groupId);
    const selected = topVisibleLayer(items)?.id ?? null;
    layers = assignSlotVisibility(layers, new Map([[groupId, selected]]));
    // Direct slot items cannot depend on a second simultaneously visible sibling.
    if (items.some((layer) => layer.clippingMask)) {
      layers = layers.map((layer) => layer.parentId === groupId && layer.clippingMask
        ? { ...layer, clippingMask: false } : layer);
    }
  }
  if (mode !== (group.groupMode ?? "normal")) {
    layers = layers.map((layer) => layer === group
      ? { ...(mode !== "slot" && layer.frameOrder ? withFrameOrder(layer, {}) : layer), groupMode: mode }
      : layer);
  }
  return valid(layers === doc.layers ? doc : { ...doc, layers });
}

export function trySelectSlotItem(doc: PixelDocument, groupId: LayerId, itemId: LayerId | null): ValidationResult<PixelDocument> {
  const group = doc.layers.find((layer) => layer.id === groupId);
  if (group?.kind !== "group" || group.groupMode !== "slot") return invalid("EDIT_REJECTED", "layer.missingSlot", "groupId");
  if (itemId !== null && !doc.layers.some((layer) => layer.id === itemId && layer.parentId === groupId)) {
    return invalid("INVALID_INPUT", "layer.slotChild", "itemId");
  }
  return valid(selectItems(doc, new Map([[groupId, itemId]])));
}

function selectItems(doc: PixelDocument, selections: ReadonlyMap<LayerId, LayerId | null>): PixelDocument {
  const layers = assignSlotVisibility(doc.layers, selections);
  return layers === doc.layers ? doc : { ...doc, layers };
}

function validVariant(doc: PixelDocument, variantId: string | null): string | null {
  return doc.paletteVariants.some((variant) => variant.id === variantId) ? variantId : null;
}

export function tryCaptureOutfitPreset(doc: PixelDocument, name: string, variantId: string | null): ValidationResult<PixelDocument> {
  const title = name.trim();
  if (!title) return invalid("INVALID_INPUT", "layer.outfitName", "name");
  const presets = doc.outfitPresets ?? [];
  const id = idAllocator("outfit", presets.map((preset) => preset.id))();
  const children = groupLayersByParent(doc.layers);
  const slots = doc.layers.filter((layer) => layer.kind === "group" && layer.groupMode === "slot");
  const activeItems = Object.fromEntries(slots.map((slot) => [slot.id, topVisibleLayer(children.get(slot.id) ?? [])?.id ?? null]));
  return valid({ ...doc, outfitPresets: [...presets, { id, name: title, activeItems, variantId: validVariant(doc, variantId) }] });
}

/** Return the variant separately so the caller can update its tab's preview state. */
export function tryApplyOutfitPreset(doc: PixelDocument, presetId: string): ValidationResult<{ doc: PixelDocument; variantId: string | null }> {
  const preset = doc.outfitPresets?.find((item) => item.id === presetId);
  if (!preset) return invalid("EDIT_REJECTED", "layer.missingOutfit", "presetId");
  const children = groupLayersByParent(doc.layers);
  const selections = new Map<LayerId, LayerId | null>();
  for (const slot of doc.layers) {
    if (slot.kind !== "group" || slot.groupMode !== "slot" || !Object.hasOwn(preset.activeItems, slot.id)) continue;
    const item = preset.activeItems[slot.id];
    selections.set(slot.id, children.get(slot.id)?.some(({ id }) => id === item) ? item : null);
  }
  return valid({ doc: selectItems(doc, selections), variantId: validVariant(doc, preset.variantId) });
}

export function tryRandomizeOutfit(doc: PixelDocument, seed?: number): ValidationResult<PixelDocument> {
  if (seed !== undefined && !Number.isSafeInteger(seed)) return invalid("INVALID_INPUT", "layer.seed", "seed");
  let state = (seed ?? Math.floor(Math.random() * 0x100000000)) >>> 0;
  const children = groupLayersByParent(doc.layers);
  const selections = new Map<LayerId, LayerId | null>();
  for (const slot of doc.layers) {
    if (slot.kind !== "group" || slot.groupMode !== "slot") continue;
    const items = children.get(slot.id) ?? [];
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    selections.set(slot.id, items[Math.floor(state * items.length / 0x100000000)]?.id ?? null);
  }
  return valid(selectItems(doc, selections));
}

export function removeOutfitPreset(doc: PixelDocument, presetId: string): PixelDocument {
  if (!doc.outfitPresets?.some(({ id }) => id === presetId)) return doc;
  return { ...doc, outfitPresets: doc.outfitPresets.filter(({ id }) => id !== presetId) };
}

function clippingLayout(doc: PixelDocument, layer: Layer) {
  // Allow repairing old or orphaned masks even on a layer that cannot create a new one.
  if (layer.clippingMask) return doc.layers;
  if (layer.kind !== "raster" || doc.layers.some(parent => parent.id === layer.parentId && parent.groupMode === "slot")) return;
  const base = clippingBase(doc.layers, doc.layers.indexOf(layer));
  if (!doc.material3d) return base && doc.layers;

  // The material compositor excludes data maps from artwork. They cannot
  // provide a matte or clip to one another when switching channels.
  const maps = new Set(Object.values(doc.material3d.layers));
  maps.delete(doc.material3d.layers.base);
  if (maps.has(layer.id)) return;
  if (!base || !maps.has(base.id)) return base && doc.layers;

  // Keep the same artwork order and parentage. Place the new clip chain
  // directly above its matte so the canvas sees the same stack as the material.
  const art = doc.layers.filter(node => node.parentId === layer.parentId && !maps.has(node.id));
  const matte = clippingBase(art, art.indexOf(layer));
  if (!matte) return;
  const masks = new Set<Layer>();
  for (const sibling of art.slice(art.indexOf(matte) + 1)) {
    if (sibling !== layer && !sibling.clippingMask) break;
    masks.add(sibling);
  }
  return doc.layers.flatMap(node => node === matte ? [node, ...masks] : masks.has(node) ? [] : [node]);
}

export function canToggleClippingMask(doc: PixelDocument, layerId: LayerId): boolean {
  const layer = doc.layers.find(candidate => candidate.id === layerId);
  return !!layer && !!clippingLayout(doc, layer);
}

export function tryToggleClippingMask(doc: PixelDocument, layerId: LayerId): ValidationResult<PixelDocument> {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return invalid("EDIT_REJECTED", "layer.missing", "layerId");
  const layout = clippingLayout(doc, layer);
  if (!layout) return invalid("EDIT_REJECTED", "layer.clipBase", "layerId");
  const activeLayer = layout.indexOf(doc.layers[doc.activeLayer]);
  return valid({ ...doc, activeLayer, layers: layout.map((candidate) => candidate === layer
    ? { ...candidate, clippingMask: !layer.clippingMask } : candidate) });
}

export const setGroupMode = asserting(trySetGroupMode);
export const selectSlotItem = asserting(trySelectSlotItem);
export const captureOutfitPreset = asserting(tryCaptureOutfitPreset);
export const applyOutfitPreset = asserting(tryApplyOutfitPreset);
export const randomizeOutfit = asserting(tryRandomizeOutfit);
export const toggleClippingMask = asserting(tryToggleClippingMask);
