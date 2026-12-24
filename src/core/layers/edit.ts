import { MAX_LAYERS, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import type { Frame, Layer, LayerId, PixelDocument, ReferenceImage } from "../types";
import { assignSlotVisibility, groupLayersByParent, layerAncestors } from "./tree";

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

function checkPlacement(layers: readonly Layer[], nodes: readonly Layer[], placement: LayerPlacement): void {
  const { parentId } = placement;
  if (parentId === null) return;
  const parentIndex = layers.findIndex((layer) => layer.id === parentId);
  const parents = layerAncestors(layers, parentIndex);
  if (parents[0]?.kind !== "group") throw new RangeError("目标图层组不存在。");
  if (nodes.some((node) => node.id === parentId)) throw new RangeError("图层组不能移入自己的子树。");
  if (parents.length + subtreeGroupDepth(nodes) > MAX_GROUP_DEPTH) {
    throw new RangeError("图层组最多允许两层嵌套。");
  }
}

function insertAt(layers: Layer[], nodes: Layer[], placement: LayerPlacement): Layer[] {
  const siblings = layers.filter((layer) => layer.parentId === placement.parentId);
  const index = placement.index ?? siblings.length;
  if (!Number.isInteger(index) || index < 0 || index > siblings.length) {
    throw new RangeError("图层排序位置无效。");
  }
  const offset = index < siblings.length ? layers.indexOf(siblings[index])
    : siblings.length > 0 ? layers.lastIndexOf(siblings[siblings.length - 1]) + 1
    : layers.length;
  return [...layers.slice(0, offset), ...nodes, ...layers.slice(offset)];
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
): PixelDocument {
  if (doc.layers.length >= MAX_LAYERS) throw new RangeError("工程图层数已达上限。");
  const id = idAllocator("lyr", doc.layers.map((layer) => layer.id))();
  const layer = { ...newRasterLayer(id, name, placement.parentId), ...extras };
  checkPlacement(doc.layers, [layer], placement);
  const layers = insertAt(doc.layers, [layer], placement);
  return { ...doc, layers: selectVisibleSlotChild(layers, layer), activeLayer: layers.indexOf(layer) };
}

export function addLayer(doc: PixelDocument, name = "新建图层", placement = ROOT): PixelDocument {
  return addNode(doc, name, placement, {});
}

export function addGroup(doc: PixelDocument, name = "新建图层组", placement = ROOT): PixelDocument {
  return addNode(doc, name, placement, { kind: "group", collapsed: false });
}

function checkedPercent(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError("不透明度须为 0 到 100 的百分比。");
  return Math.max(0, Math.min(100, Math.round(value)));
}

function checkedReference(ref: ReferenceImage): ReferenceImage {
  if (!ref.path.trim() || !Number.isFinite(ref.x) || !Number.isFinite(ref.y)
    || !Number.isFinite(ref.scale) || ref.scale <= 0) {
    throw new RangeError("参考图路径、位置或缩放无效。");
  }
  return { ...ref, opacity: checkedPercent(ref.opacity) };
}

export function addReferenceLayer(
  doc: PixelDocument, ref: ReferenceImage, name = "参考图", position: "bottom" | "top" = "bottom",
): PixelDocument {
  const placement: LayerPlacement = { parentId: null, index: position === "bottom" ? 0 : undefined };
  return addNode(doc, name, placement, { kind: "reference", refImage: checkedReference(ref), locked: true });
}

export function updateReferenceLayer(
  doc: PixelDocument, layerId: LayerId, patch: Partial<ReferenceImage>,
): PixelDocument {
  const index = doc.layers.findIndex((layer) => layer.id === layerId);
  const layer = doc.layers[index];
  if (layer?.kind !== "reference" || !layer.refImage) throw new RangeError("参考图层不存在。");
  const layers = doc.layers.slice();
  layers[index] = { ...layer, refImage: checkedReference({ ...layer.refImage, ...patch }) };
  return { ...doc, layers };
}

export function placeReferenceLayer(
  doc: PixelDocument, layerId: LayerId, position: "bottom" | "top",
): PixelDocument {
  if (!doc.layers.some((layer) => layer.id === layerId && layer.kind === "reference")) {
    throw new RangeError("参考图层不存在。");
  }
  return reorderLayer(doc, layerId, { parentId: null, index: position === "bottom" ? 0 : undefined });
}

export function updateLayer(doc: PixelDocument, layerId: LayerId, patch: LayerProperties): PixelDocument {
  const index = doc.layers.findIndex((layer) => layer.id === layerId);
  const layer = doc.layers[index];
  if (!layer) throw new RangeError("图层不存在。");
  const layers = doc.layers.slice();
  layers[index] = { ...layer, ...patch, opacity: checkedPercent(patch.opacity ?? layer.opacity) };
  return { ...doc, layers: patch.visible === true ? selectVisibleSlotChild(layers, layers[index]) : layers };
}

export function reorderLayer(doc: PixelDocument, layerId: LayerId, placement: LayerPlacement): PixelDocument {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) throw new RangeError("图层不存在。");
  const nodes = subtree(doc.layers, layer);
  checkPlacement(doc.layers, nodes, placement);
  const movedIds = new Set(nodes.map((node) => node.id));
  const remaining = doc.layers.filter((candidate) => !movedIds.has(candidate.id));
  const movedRoot = { ...layer, parentId: placement.parentId };
  const layers = insertAt(remaining, [movedRoot, ...nodes.slice(1)], placement);
  const active = doc.layers[doc.activeLayer]?.id;
  return {
    ...doc,
    layers: selectVisibleSlotChild(layers, movedRoot),
    activeLayer: layers.findIndex((node) => node.id === active),
  };
}

export function duplicateLayer(doc: PixelDocument, layerId: LayerId): PixelDocument {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) throw new RangeError("图层不存在。");
  const originals = subtree(doc.layers, layer);
  if (doc.layers.length + originals.length > MAX_LAYERS) throw new RangeError("工程图层数已达上限。");

  const referenced = referencedCelIds(doc);
  const sourceIds = new Set(originals.filter((node) => node.kind === "raster" || node.kind === "tilemap").map((node) => node.id));
  const tileIds = new Set(originals.filter((node) => node.kind === "tilemap").map((node) => node.id));
  const maps = new Set<string>();
  const celIds = new Set<string>();
  for (const frame of doc.frames) {
    for (const id of sourceIds) {
      if (Object.hasOwn(frame.cels, id)) (tileIds.has(id) ? maps : celIds).add(frame.cels[id]);
    }
  }
  if (referenced.length + celIds.size > MAX_UNIQUE_CEL_PIXELS / (doc.width * doc.height)) {
    throw new RangeError("复制图层后工程的总像素数将超出上限。");
  }

  const nextLayerId = idAllocator("lyr", doc.layers.map((node) => node.id));
  const nextCelId = idAllocator("cel", [...doc.celStore.keys(), ...referenced, ...(doc.tilemapStore?.keys() ?? [])]);
  const remapLayers = new Map(originals.map(({ id }) => [id, nextLayerId()]));
  const remapCels = new Map([...celIds].map((id) => [id, nextCelId()]));
  const remapMaps = new Map([...maps].map((id) => [id, nextCelId()]));
  const tilemapStore = new Map(doc.tilemapStore);
  for (const [original, copy] of remapMaps) {
    const grid = tilemapStore.get(original);
    if (!grid) throw new RangeError("瓦片图层数据缺失。");
    tilemapStore.set(copy, grid.slice());
  }
  const copies = originals.map((original): Layer => ({
    ...original,
    id: remapLayers.get(original.id)!,
    parentId: original.parentId === null ? null : remapLayers.get(original.parentId) ?? original.parentId,
    name: original === layer ? `${original.name} 副本` : original.name,
    ...(original.refImage && { refImage: { ...original.refImage } }),
  }));

  const roster = doc.layers.filter((node) => node.parentId === layer.parentId);
  const layers = insertAt(doc.layers, copies, { parentId: layer.parentId, index: roster.indexOf(layer) + 1 });
  const celStore = new Map(doc.celStore);
  for (const [original, copy] of remapCels) {
    const pixels = doc.celStore.get(original);
    if (!pixels) throw new RangeError("图层 Cel 像素缺失。");
    celStore.set(copy, pixels.slice());
  }
  const frames = doc.frames.map((frame) => {
    const cels = { ...frame.cels };
    for (const id of sourceIds) {
      if (Object.hasOwn(frame.cels, id)) cels[remapLayers.get(id)!] = (tileIds.has(id) ? remapMaps : remapCels).get(frame.cels[id])!;
    }
    return { ...frame, cels };
  });
  return { ...doc, layers: selectVisibleSlotChild(layers, copies[0]), activeLayer: layers.indexOf(copies[0]), frames, celStore,
    ...(maps.size ? { tilemapStore } : {}) };
}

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

export function removeLayer(doc: PixelDocument, layerId: LayerId): PixelDocument {
  const layer = doc.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return doc;
  const removed = new Set(subtree(doc.layers, layer).map((node) => node.id));
  const layers = doc.layers.filter((node) => !removed.has(node.id));
  if (layers.length === 0) return doc;
  const active = doc.layers[doc.activeLayer]?.id;
  const survivingIndex = layers.findIndex((node) => node.id === active);
  const activeLayer = survivingIndex >= 0 ? survivingIndex : Math.min(doc.activeLayer, layers.length - 1);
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

  const ancestry = new Set(layerAncestors(doc.layers, index).map((layer) => layer.id));
  const children = doc.layers[index].kind === "group"
    ? new Set(subtree(doc.layers, doc.layers[index]).map((layer) => layer.id)) : new Set<LayerId>();
  return {
    doc: applyVisibility((layer) => ancestry.has(layer.id) || (children.has(layer.id) && snapshot.get(layer.id)!)),
    solo: { layerId, visibility: snapshot },
  };
}
