import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { MAX_LAYERS, referencedCelIds } from "../types";
import { headerLimitIssue, pixelLimitIssue } from "../validationBudget";
import type { Layer, LayerId, PixelDocument, ReferenceImage } from "../types";
import { assignSlotVisibility, clippingBase, groupLayersByParent, isLayerEffectivelyLocked, isLayerEffectivelyVisible, layerAfterRemoval, layerAncestors, layerDeletionPlan } from "./tree";

export type LayerPlacement = {
  parentId: LayerId | null;
  /** Zero is the bottom sibling. For moves, count siblings after removing the moving layer. */
  index?: number;
};

export type LayerProperties = Partial<Pick<Layer,
  "name" | "visible" | "opacity" | "locked" | "alphaLock" | "blendMode" | "collapsed" | "liveFx"
>>;

const ROOT: LayerPlacement = { parentId: null };
const MAX_GROUP_DEPTH = 2;

export function idAllocator(prefix: string, usedIds: Iterable<string>): () => string {
  const used = new Set(usedIds);
  let n = 1;
  return () => {
    let id = `${prefix}_${n++}`;
    while (used.has(id)) id = `${prefix}_${n++}`;
    used.add(id);
    return id;
  };
}

/** A missing preset item means an empty slot. Reusing its ID would
 * silently equip unrelated artwork, even after saving and reopening. */
export function layerIdAllocator(doc: PixelDocument) {
  const used = new Set(doc.layers.map(layer => layer.id));
  for (const preset of doc.outfitPresets ?? []) {
    for (const [slot, item] of Object.entries(preset.activeItems)) {
      used.add(slot);
      if (item) used.add(item);
    }
  }
  return idAllocator("lyr", used);
}

export function newRasterLayer(id: LayerId, name: string, parentId: LayerId | null = null): Layer {
  return {
    id, name, parentId, kind: "raster", visible: true, opacity: 100,
    locked: false, alphaLock: false, blendMode: "normal",
  };
}

function subtree(layers: readonly Layer[], root: Layer): Layer[] {
  const children = groupLayersByParent(layers);
  const result: Layer[] = [];
  function visit(layer: Layer): void {
    result.push(layer);
    for (const child of children.get(layer.id) ?? []) visit(child);
  }
  visit(root);
  return result;
}

function subtreeGroupDepth(nodes: readonly Layer[]): number {
  const depth = new Map<LayerId, number>();
  let max = 0;
  for (const node of nodes) {
    const parentDepth = node.parentId === null ? 0 : depth.get(node.parentId) ?? 0;
    const groupDepth = parentDepth + Number(node.kind === "group");
    depth.set(node.id, groupDepth);
    max = Math.max(max, groupDepth);
  }
  return max;
}

function placementIssue(layers: readonly Layer[], nodes: readonly Layer[], placement: LayerPlacement) {
  const { parentId } = placement;
  if (parentId === null) return;
  if (nodes.some(node => node.groupMode === "slot")) return invalid("EDIT_REJECTED", "layer.slotRoot", "parentId");
  const parentIndex = layers.findIndex((layer) => layer.id === parentId);
  const parents = layerAncestors(layers, parentIndex);
  if (parents[0]?.kind !== "group") return invalid("EDIT_REJECTED", "layer.missingGroup", "parentId");
  if (nodes.some((node) => node.id === parentId)) return invalid("EDIT_REJECTED", "layer.selfParent", "parentId");
  if (parents.length + subtreeGroupDepth(nodes) > MAX_GROUP_DEPTH) {
    return invalid("LIMIT_EXCEEDED", "layer.depth", "parentId", { limit: MAX_GROUP_DEPTH });
  }
}

function insertAt(layers: Layer[], nodes: Layer[], placement: LayerPlacement): ValidationResult<Layer[]> {
  const siblings = layers.filter((layer) => layer.parentId === placement.parentId);
  const index = placement.index ?? siblings.length;
  if (!Number.isInteger(index) || index < 0 || index > siblings.length) {
    return invalid("INVALID_INPUT", "layer.position", "index", { limit: siblings.length });
  }
  const offset = index < siblings.length ? layers.indexOf(siblings[index])
    : siblings.length > 0 ? layers.lastIndexOf(siblings[siblings.length - 1]) + 1
    : layers.length;
  return valid([...layers.slice(0, offset), ...nodes, ...layers.slice(offset)]);
}

function selectVisibleSlotChild(layers: Layer[], layer: Layer): Layer[] {
  const parent = layers.find(({ id }) => id === layer.parentId);
  if (parent?.groupMode !== "slot") return layers;
  const normalized = layer.clippingMask
    ? layers.map((item) => item.id === layer.id ? { ...item, clippingMask: false } : item) : layers;
  return layer.visible ? assignSlotVisibility(normalized, new Map([[parent.id, layer.id]])) : normalized;
}

function addNode(
  doc: PixelDocument, name: string, placement: LayerPlacement, extras: Partial<Layer>,
): ValidationResult<PixelDocument> {
  if (doc.layers.length >= MAX_LAYERS) return invalid("LIMIT_EXCEEDED", "layer.limit", "layers", { limit: MAX_LAYERS });
  const id = layerIdAllocator(doc)();
  const layer = { ...newRasterLayer(id, name, placement.parentId), ...extras };
  const issue = placementIssue(doc.layers, [layer], placement);
  if (issue) return issue;
  const inserted = insertAt(doc.layers, [layer], placement);
  if (!inserted.ok) return inserted;
  const layers = inserted.value;
  return valid({ ...doc, layers: selectVisibleSlotChild(layers, layer), activeLayer: layers.indexOf(layer) });
}

export function tryAddLayer(doc: PixelDocument, name = "新建图层", placement = ROOT): ValidationResult<PixelDocument> {
  return addNode(doc, name, placement, {});
}

export function tryAddGroup(doc: PixelDocument, name = "新建图层组", placement = ROOT): ValidationResult<PixelDocument> {
  return addNode(doc, name, placement, { kind: "group", collapsed: false });
}

function checkedPercent(value: number): ValidationResult<number> {
  if (!Number.isFinite(value)) return invalid("INVALID_INPUT", "layer.opacity", "opacity");
  return valid(Math.max(0, Math.min(100, Math.round(value))));
}

function checkedReference(ref: ReferenceImage): ValidationResult<ReferenceImage> {
  if (!ref.path.trim() || !Number.isFinite(ref.x) || !Number.isFinite(ref.y)
    || !Number.isFinite(ref.scale) || ref.scale <= 0) {
    return invalid("INVALID_INPUT", "layer.reference", "reference");
  }
  const opacity = checkedPercent(ref.opacity);
  return opacity.ok ? valid({ ...ref, opacity: opacity.value }) : opacity;
}

export function tryAddReferenceLayer(
  doc: PixelDocument, ref: ReferenceImage, name = "参考图", position: "bottom" | "top" = "bottom",
): ValidationResult<PixelDocument> {
  const placement: LayerPlacement = { parentId: null, index: position === "bottom" ? 0 : undefined };
  const image = checkedReference(ref);
  if (!image.ok) return image;
  const next = addNode(doc, name, placement, { kind: "reference", refImage: image.value, locked: true });
  return next.ok ? headerLimitIssue(next.value, doc) ?? next : next;
}

export function canTransformReference(doc: PixelDocument, index: number): boolean {
  const layer = doc.layers[index];
  return layer?.kind === "reference" && !!layer.refImage
    && isLayerEffectivelyVisible(doc.layers, index) && !isLayerEffectivelyLocked(doc.layers, index);
}

/** Check the current document again when a drag or inspector edit is applied. */
export function tryTransformReferenceLayer(
  doc: PixelDocument, layerId: LayerId, patch: Partial<Pick<ReferenceImage, "x" | "y" | "scale">>,
): ValidationResult<PixelDocument> {
  const index = doc.layers.findIndex(layer => layer.id === layerId);
  return canTransformReference(doc, index) ? tryUpdateReferenceLayer(doc, layerId, patch) : valid(doc);
}

export function tryUpdateReferenceLayer(
  doc: PixelDocument, layerId: LayerId, patch: Partial<ReferenceImage>,
): ValidationResult<PixelDocument> {
  const index = doc.layers.findIndex((layer) => layer.id === layerId);
  const layer = doc.layers[index];
  if (layer?.kind !== "reference" || !layer.refImage) return invalid("EDIT_REJECTED", "layer.missingReference", "layerId");
  const layers = doc.layers.slice();
  const image = checkedReference({ ...layer.refImage, ...patch });
  if (!image.ok) return image;
  layers[index] = { ...layer, refImage: image.value };
  const next = { ...doc, layers };
  return (patch.path !== undefined ? headerLimitIssue(next, doc) : undefined) ?? valid(next);
}

export function tryPlaceReferenceLayer(
  doc: PixelDocument, layerId: LayerId, position: "bottom" | "top",
): ValidationResult<PixelDocument> {
  if (!doc.layers.some((layer) => layer.id === layerId && layer.kind === "reference")) {
    return invalid("EDIT_REJECTED", "layer.missingReference", "layerId");
  }
  return tryReorderLayer(doc, layerId, { parentId: null, index: position === "bottom" ? 0 : undefined });
}

export function tryUpdateLayer(doc: PixelDocument, layerId: LayerId, patch: LayerProperties): ValidationResult<PixelDocument> {
  const index = doc.layers.findIndex((layer) => layer.id === layerId);
  const layer = doc.layers[index];
  if (!layer) return invalid("EDIT_REJECTED", "layer.missing", "layerId");
  const layers = doc.layers.slice();
  // A full layer can also satisfy LayerProperties. Never rebind a channel by
  // copying another layer's identity or type along with its appearance.
  const opacity = checkedPercent(patch.opacity ?? layer.opacity);
  if (!opacity.ok) return opacity;
  layers[index] = { ...layer, ...patch, id: layer.id, kind: layer.kind, opacity: opacity.value };
  return valid({ ...doc, layers: patch.visible === true ? selectVisibleSlotChild(layers, layers[index]) : layers });
}

export function tryReorderLayer(doc: PixelDocument, layerId: LayerId, placement: LayerPlacement): ValidationResult<PixelDocument> {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return invalid("EDIT_REJECTED", "layer.missing", "layerId");
  const nodes = subtree(doc.layers, layer);
  const issue = placementIssue(doc.layers, nodes, placement);
  if (issue) return issue;
  const movedIds = new Set(nodes.map((node) => node.id));
  const remaining = doc.layers.filter((candidate) => !movedIds.has(candidate.id));
  const movedRoot = { ...layer, parentId: placement.parentId };
  const inserted = insertAt(remaining, [movedRoot, ...nodes.slice(1)], placement);
  if (!inserted.ok) return inserted;
  const layers = inserted.value;
  const active = doc.layers[doc.activeLayer]?.id;
  return valid({
    ...doc,
    layers: selectVisibleSlotChild(layers, movedRoot),
    activeLayer: layers.findIndex((node) => node.id === active),
  });
}

export function tryDuplicateLayer(doc: PixelDocument, layerId: LayerId): ValidationResult<PixelDocument> {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return invalid("EDIT_REJECTED", "layer.missing", "layerId");
  const result = tryDuplicateRoots(doc, [layer]);
  return result.ok ? valid(result.value.doc) : result;
}

/** Insert whole branches without splitting any existing clipping stack. A
 * copied mask travels with its copied base, or stays next to its own source. */
function placeCopies(layers: Layer[], copies: Map<Layer, Layer[]>) {
  const after = new Map<Layer, Layer[]>();
  for (const siblings of groupLayersByParent(layers).values()) {
    let copyingBase = false;
    let top: Layer | undefined;
    const block: Layer[] = [];
    for (const layer of siblings) {
      const copy = copies.get(layer);
      if (!layer.clippingMask) copyingBase = !!copy;
      if (copyingBase) top = layer;
      if (!copy) continue;
      if (copyingBase) block.push(...copy);
      else after.set(layer, copy);
    }
    if (top) after.set(top, block);
  }
  return layers.flatMap(layer => [layer, ...(after.get(layer) ?? [])]);
}

/** Resolve the disjoint selection once so links across copied branches
 * share one new buffer, independent of the originals. */
export function tryDuplicateRoots(doc: PixelDocument, roots: Layer[]): ValidationResult<{ doc: PixelDocument; ids: LayerId[] }> {
  if (!roots.length) return valid({ doc, ids: [] });
  const trees = roots.map(layer => subtree(doc.layers, layer));
  const originals = trees.flat();
  if (doc.layers.length + originals.length > MAX_LAYERS) return invalid("LIMIT_EXCEEDED", "layer.limit", "layers", { limit: MAX_LAYERS });

  const referenced = referencedCelIds(doc);
  const sourceIds = new Set(originals.filter((node) => node.kind === "raster" || node.kind === "tilemap").map((node) => node.id));
  const tileIds = new Set(originals.filter((node) => node.kind === "tilemap").map((node) => node.id));
  const maps = new Set<string>();
  const tileSizes = new Map(originals.filter(node => node.kind === "tilemap").map(node => {
    const set = doc.tilesets?.find(set => set.id === node.tilesetId);
    return [node.id, set && Math.ceil(doc.width / set.tileW) * Math.ceil(doc.height / set.tileH)];
  }));
  const celIds = new Set<string>();
  for (const frame of doc.frames) {
    for (const id of sourceIds) {
      if (!Object.hasOwn(frame.cels, id)) continue;
      const gridSize = tileSizes.get(id);
      if (gridSize !== undefined && doc.tilemapStore?.get(frame.cels[id])?.length !== gridSize) {
        return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
      }
      (tileIds.has(id) ? maps : celIds).add(frame.cels[id]);
    }
  }
  const nextLayerId = layerIdAllocator(doc);
  const nextCelId = idAllocator("cel", [...doc.celStore.keys(), ...referenced, ...(doc.tilemapStore?.keys() ?? [])]);
  const remapLayers = new Map(originals.map(({ id }) => [id, nextLayerId()]));
  const remapCels = new Map([...celIds].map((id) => [id, nextCelId()]));
  const remapMaps = new Map([...maps].map((id) => [id, nextCelId()]));
  const tilemapStore = new Map(doc.tilemapStore);
  for (const [original, copy] of remapMaps) {
    const grid = tilemapStore.get(original);
    if (!grid) return invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore");
    tilemapStore.set(copy, grid);
  }
  const copies = trees.map(tree => tree.map((original): Layer => ({
    ...original,
    id: remapLayers.get(original.id)!,
    parentId: original.parentId === null ? null : remapLayers.get(original.parentId) ?? original.parentId,
    name: original === tree[0] ? `${original.name} 副本` : original.name,
    ...(original.refImage && { refImage: { ...original.refImage } }),
  })));

  let layers = placeCopies(doc.layers, new Map(roots.map((layer, i) => [layer, copies[i]])));
  const activeLayer = layers.indexOf(copies.at(-1)![0]);
  for (const [copy] of copies) layers = selectVisibleSlotChild(layers, copy);
  const celStore = new Map(doc.celStore);
  for (const [original, copy] of remapCels) {
    const pixels = doc.celStore.get(original);
    if (!pixels || pixels.length !== doc.width * doc.height * 4) return invalid("CORRUPT_PROJECT", "project.layerData", "celStore");
    celStore.set(copy, pixels);
  }
  const frames = doc.frames.map((frame) => {
    const cels = { ...frame.cels };
    for (const id of sourceIds) {
      if (Object.hasOwn(frame.cels, id)) cels[remapLayers.get(id)!] = (tileIds.has(id) ? remapMaps : remapCels).get(frame.cels[id])!;
    }
    return { ...frame, cels };
  });
  const next = { ...doc, layers, activeLayer, frames, celStore,
    ...(maps.size ? { tilemapStore } : {}) };
  // Validate the proposed IDs and embedded references before copying any large planes.
  const limit = pixelLimitIssue(next) ?? headerLimitIssue(next, doc);
  if (limit) return limit;
  for (const copy of remapMaps.values()) tilemapStore.set(copy, tilemapStore.get(copy)!.slice());
  for (const copy of remapCels.values()) celStore.set(copy, celStore.get(copy)!.slice());
  return valid({ doc: next, ids: copies.map(([copy]) => copy.id) });
}

export const addLayer = asserting(tryAddLayer);
export const addGroup = asserting(tryAddGroup);
export const addReferenceLayer = asserting(tryAddReferenceLayer);
export const transformReferenceLayer = asserting(tryTransformReferenceLayer);
export const updateReferenceLayer = asserting(tryUpdateReferenceLayer);
export const placeReferenceLayer = asserting(tryPlaceReferenceLayer);
export const updateLayer = asserting(tryUpdateLayer);
export const reorderLayer = asserting(tryReorderLayer);
export const duplicateLayer = asserting(tryDuplicateLayer);

export function removeFrameCels(
  doc: PixelDocument, removed: ReadonlySet<LayerId>,
): Pick<PixelDocument, "frames" | "celStore" | "tilemapStore"> {
  const tilemapLayers = new Set(doc.layers.filter(({ kind }) => kind === "tilemap").map(({ id }) => id));
  const candidates = new Set<string>();
  const tilemapCandidates = new Set<string>();
  const frames = doc.frames.map((frame) => {
    const entries = Object.entries(frame.cels).filter(([id, celId]) => {
      if (!removed.has(id)) return true;
      (tilemapLayers.has(id) ? tilemapCandidates : candidates).add(celId);
      return false;
    });
    return { ...frame, cels: Object.fromEntries(entries) };
  });
  const retained = new Set(referencedCelIds({ ...doc, frames }));
  // Stamps can share a canvas-sized raster but are not canvas references.
  for (const brush of doc.customBrushes ?? []) retained.add(brush.celId);
  const celStore = new Map(doc.celStore);
  for (const id of candidates) {
    if (!retained.has(id)) celStore.delete(id);
  }
  if (tilemapCandidates.size === 0) return { frames, celStore };

  const retainedMaps = new Set(frames.flatMap(({ cels }) =>
    Object.entries(cels).filter(([layerId]) => tilemapLayers.has(layerId)).map(([, id]) => id)));
  const tilemapStore = new Map(doc.tilemapStore);
  for (const id of tilemapCandidates) {
    if (!retainedMaps.has(id)) tilemapStore.delete(id);
  }
  return { frames, celStore, tilemapStore };
}

export function removeLayer(doc: PixelDocument, layerId: LayerId, discardHidden = false): PixelDocument {
  const { allowed, removed, hiddenCount } = layerDeletionPlan(doc.layers, [layerId], doc.material3d);
  if (!allowed || (hiddenCount && !discardHidden)) return doc;
  const layers = doc.layers.filter((node) => !removed.has(node.id));
  const activeLayer = layerAfterRemoval(doc, layers);
  return { ...doc, layers, activeLayer, ...removeFrameCels(doc, removed) };
}

export type LayerSolo = {
  layerId: LayerId;
  visibility: ReadonlyMap<LayerId, boolean>;
};

/** Keep the returned solo state per tab. Toggling a different layer retains the initial snapshot. */
export function toggleSolo(
  doc: PixelDocument, layerId: LayerId, solo: LayerSolo | null = null,
): { doc: PixelDocument; solo: LayerSolo | null } {
  const index = doc.layers.findIndex((layer) => layer.id === layerId);
  if (index < 0 && layerId !== solo?.layerId) return { doc, solo };
  const snapshot = new Map(solo?.visibility ?? []);
  for (const layer of doc.layers) {
    if (!snapshot.has(layer.id)) snapshot.set(layer.id, layer.visible);
  }
  const applyVisibility = (visible: (layer: Layer) => boolean): PixelDocument => ({
    ...doc,
    layers: doc.layers.map((layer) => {
      const value = visible(layer);
      return value === layer.visible ? layer : { ...layer, visible: value };
    }),
  });
  if (layerId === solo?.layerId) {
    return { doc: applyVisibility((layer) => snapshot.get(layer.id)!), solo: null };
  }

  const chain = layerAncestors(doc.layers, index);
  const required = new Set(chain.map((layer) => layer.id));
  const children = new Set<LayerId>();
  function includeGroup(layer: Layer) {
    if (layer.kind === "group") for (const child of subtree(doc.layers, layer)) children.add(child.id);
  }
  includeGroup(doc.layers[index]);
  // A clip is invisible without its matte. Restore the matte group's own
  // child visibility from the initial snapshot, including when switching solos.
  for (const layer of chain) {
    if (!layer.clippingMask) continue;
    const base = clippingBase(doc.layers, doc.layers.indexOf(layer));
    if (!base) continue;
    required.add(base.id);
    includeGroup(base);
  }
  return {
    doc: applyVisibility((layer) => required.has(layer.id) || (children.has(layer.id) && snapshot.get(layer.id)!)),
    solo: { layerId, visibility: snapshot },
  };
}
