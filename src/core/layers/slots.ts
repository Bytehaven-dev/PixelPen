import { t } from "../i18n";
import type { GroupMode, LayerId, PixelDocument } from "../types";
import { idAllocator } from "./edit";
import { assignSlotVisibility, clippingBase, groupLayersByParent, topVisibleLayer } from "./tree";

export function setGroupMode(doc: PixelDocument, groupId: LayerId, mode: GroupMode): PixelDocument {
  const group = doc.layers.find((layer) => layer.id === groupId);
  if (group?.kind !== "group") throw new RangeError(t("layer.missingGroup"));
  let layers = doc.layers;
  if (mode === "slot") {
    if (group.parentId !== null) throw new RangeError(t("layer.slotRoot"));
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
    layers = layers.map((layer) => layer === group ? { ...layer, groupMode: mode } : layer);
  }
  return layers === doc.layers ? doc : { ...doc, layers };
}

export function selectSlotItem(doc: PixelDocument, groupId: LayerId, itemId: LayerId | null): PixelDocument {
  const group = doc.layers.find((layer) => layer.id === groupId);
  if (group?.kind !== "group" || group.groupMode !== "slot") throw new RangeError(t("layer.missingSlot"));
  if (itemId !== null && !doc.layers.some((layer) => layer.id === itemId && layer.parentId === groupId)) {
    throw new RangeError(t("layer.slotChild"));
  }
  return selectItems(doc, new Map([[groupId, itemId]]));
}

function selectItems(doc: PixelDocument, selections: ReadonlyMap<LayerId, LayerId | null>): PixelDocument {
  const layers = assignSlotVisibility(doc.layers, selections);
  return layers === doc.layers ? doc : { ...doc, layers };
}

function validVariant(doc: PixelDocument, variantId: string | null): string | null {
  return doc.paletteVariants.some((variant) => variant.id === variantId) ? variantId : null;
}

export function captureOutfitPreset(doc: PixelDocument, name: string, variantId: string | null): PixelDocument {
  const title = name.trim();
  if (!title) throw new RangeError(t("layer.outfitName"));
  const presets = doc.outfitPresets ?? [];
  const id = idAllocator("outfit", presets.map((preset) => preset.id))();
  const children = groupLayersByParent(doc.layers);
  const slots = doc.layers.filter((layer) => layer.kind === "group" && layer.groupMode === "slot");
  const activeItems = Object.fromEntries(slots.map((slot) => [slot.id, topVisibleLayer(children.get(slot.id) ?? [])?.id ?? null]));
  return { ...doc, outfitPresets: [...presets, { id, name: title, activeItems, variantId: validVariant(doc, variantId) }] };
}

/** Return the variant separately so the caller can update its tab's preview state. */
export function applyOutfitPreset(doc: PixelDocument, presetId: string): { doc: PixelDocument; variantId: string | null } {
  const preset = doc.outfitPresets?.find((item) => item.id === presetId);
  if (!preset) throw new RangeError(t("layer.missingOutfit"));
  const children = groupLayersByParent(doc.layers);
  const selections = new Map<LayerId, LayerId | null>();
  for (const slot of doc.layers) {
    if (slot.kind !== "group" || slot.groupMode !== "slot" || !Object.hasOwn(preset.activeItems, slot.id)) continue;
    const item = preset.activeItems[slot.id];
    selections.set(slot.id, children.get(slot.id)?.some(({ id }) => id === item) ? item : null);
  }
  return { doc: selectItems(doc, selections), variantId: validVariant(doc, preset.variantId) };
}

export function randomizeOutfit(doc: PixelDocument, seed?: number): PixelDocument {
  if (seed !== undefined && !Number.isSafeInteger(seed)) throw new RangeError(t("layer.seed"));
  let state = (seed ?? Math.floor(Math.random() * 0x100000000)) >>> 0;
  const children = groupLayersByParent(doc.layers);
  const selections = new Map<LayerId, LayerId | null>();
  for (const slot of doc.layers) {
    if (slot.kind !== "group" || slot.groupMode !== "slot") continue;
    const items = children.get(slot.id) ?? [];
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    selections.set(slot.id, items[Math.floor(state * items.length / 0x100000000)]?.id ?? null);
  }
  return selectItems(doc, selections);
}

export function removeOutfitPreset(doc: PixelDocument, presetId: string): PixelDocument {
  if (!doc.outfitPresets?.some(({ id }) => id === presetId)) return doc;
  return { ...doc, outfitPresets: doc.outfitPresets.filter(({ id }) => id !== presetId) };
}

export function canToggleClippingMask(doc: PixelDocument, layerId: LayerId): boolean {
  const index = doc.layers.findIndex(candidate => candidate.id === layerId);
  const layer = doc.layers[index];
  // Allow repairing old or orphaned masks even on a layer that cannot create a new one.
  return !!layer?.clippingMask || (layer?.kind === "raster"
    && !doc.layers.some(parent => parent.id === layer.parentId && parent.groupMode === "slot")
    && !!clippingBase(doc.layers, index));
}

export function toggleClippingMask(doc: PixelDocument, layerId: LayerId): PixelDocument {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) throw new RangeError(t("layer.missing"));
  if (!canToggleClippingMask(doc, layerId)) {
    throw new RangeError(t("layer.clipBase"));
  }
  return { ...doc, layers: doc.layers.map((candidate) => candidate === layer
    ? { ...candidate, clippingMask: !layer.clippingMask } : candidate) };
}
