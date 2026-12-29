import type { Layer, LayerId, PixelDocument } from "../types";
import { material3DChannels, type Material3DSettings } from "../material3d/types";

/** The document array orders siblings from bottom to top. Parent IDs define membership. */
export function groupLayersByParent(layers: readonly Layer[]): Map<LayerId | null, Layer[]> {
  const children = new Map<LayerId | null, Layer[]>();
  for (const layer of layers) {
    const siblings = children.get(layer.parentId);
    if (siblings) siblings.push(layer);
    else children.set(layer.parentId, [layer]);
  }
  return children;
}

export function topVisibleLayer(layers: readonly Layer[]): Layer | undefined {
  for (let index = layers.length - 1; index >= 0; index--) {
    if (layers[index].visible) return layers[index];
  }
}

export function assignSlotVisibility(
  layers: Layer[], selections: ReadonlyMap<LayerId, LayerId | null>,
): Layer[] {
  let next = layers;
  for (const [index, layer] of layers.entries()) {
    if (layer.parentId === null || !selections.has(layer.parentId)) continue;
    const visible = selections.get(layer.parentId) === layer.id;
    if (visible === layer.visible) continue;
    if (next === layers) next = layers.slice();
    next[index] = { ...layer, visible };
  }
  return next;
}

/** Walk the layer and its ancestor groups toward the root. */
export function layerAncestors(layers: readonly Layer[], index: number): Layer[] {
  const chain: Layer[] = [];
  let layer = layers[index];
  while (layer) {
    chain.push(layer);
    if (layer.parentId === null) return chain;
    if (chain.length >= layers.length) break;
    const parent = layers.find((candidate) => candidate.id === layer.parentId);
    if (!parent || parent.kind !== "group") break;
    layer = parent;
  }
  return [];
}

/** A clipping stack is local to its parent, even when the document array interleaves branches. */
export function clippingBase(layers: readonly Layer[], index: number): Layer | undefined {
  const layer = layers[index];
  if (!layer) return;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = layers[i];
    if (candidate.parentId !== layer.parentId || candidate.clippingMask) continue;
    return candidate.kind === "reference" ? undefined : candidate;
  }
}

export function isLayerEffectivelyVisible(layers: readonly Layer[], index: number): boolean {
  const chain = layerAncestors(layers, index);
  return chain.length > 0 && chain.every((layer, i) => {
    if (!layer.visible || layer.opacity === 0) return false;
    const parent = chain[i + 1];
    if (parent?.groupMode === "slot") {
      return !layer.clippingMask && topVisibleLayer(layers.filter(({ parentId }) => parentId === parent.id)) === layer;
    }
    if (!layer.clippingMask) return true;
    const base = clippingBase(layers, layers.indexOf(layer));
    return !!base?.visible && base.opacity !== 0;
  });
}

export function isLayerEffectivelyLocked(layers: readonly Layer[], index: number): boolean {
  return layerAncestors(layers, index).some((layer) => layer.locked);
}

/** Removing or replacing a raster also replaces its alpha. */
export function isLayerProtected(layers: readonly Layer[], index: number): boolean {
  const layer = layers[index];
  return isLayerEffectivelyLocked(layers, index) || (layer.kind === "raster" && layer.alphaLock);
}

/** Channel layers must stay raster layers. Their pixels remain editable. */
export function affectsMaterialLayers(material: Material3DSettings | undefined, removed: ReadonlySet<LayerId>): boolean {
  return !!material && material3DChannels.some(channel => removed.has(material.layers[channel]));
}

/** Array neighbours can be hidden PBR maps, even when the list contains
 * just the base. Prefer the displayed source when removing an extra layer. */
export function layerAfterRemoval(doc: PixelDocument, layers: Layer[]) {
  const previous = doc.layers[doc.activeLayer]?.id;
  const kept = layers.findIndex(layer => layer.id === previous);
  if (kept >= 0) return kept;
  const next = Math.min(doc.activeLayer, layers.length - 1);
  const material = doc.material3d;
  if (!material || layers[next]?.visible) return next;
  const sources = new Set(Object.values(material.layers));
  if (!sources.has(layers[next].id)) return next;
  const visible = layers.findIndex(layer => sources.has(layer.id) && layer.visible);
  return visible < 0 ? layers.findIndex(layer => layer.id === material.layers.base) : visible;
}

export function layerDeletionPlan(layers: readonly Layer[], ids: readonly LayerId[], material?: Material3DSettings) {
  const selected = new Set(ids);
  const removed = new Set<LayerId>();
  let locked = false, hiddenCount = 0;
  for (const [index, layer] of layers.entries()) {
    if (!layerAncestors(layers, index).some(parent => selected.has(parent.id))) continue;
    removed.add(layer.id);
    if (isLayerProtected(layers, index)) locked = true;
    if (!isLayerEffectivelyVisible(layers, index)) hiddenCount++;
  }
  const materialProtected = affectsMaterialLayers(material, removed);
  const allowed = !materialProtected && !locked && removed.size > 0 && removed.size < layers.length && ids.every(id => removed.has(id));
  return { removed, locked, hiddenCount, materialProtected, allowed };
}
