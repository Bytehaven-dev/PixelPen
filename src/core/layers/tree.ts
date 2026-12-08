import type { Layer, LayerId } from "../types";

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

export function isLayerEffectivelyVisible(layers: readonly Layer[], index: number): boolean {
  const chain = layerAncestors(layers, index);
  return chain.length > 0 && chain.every((layer, i) => {
    const parent = chain[i + 1];
    return layer.visible && (parent?.groupMode !== "slot"
      || topVisibleLayer(layers.filter(({ parentId }) => parentId === parent.id)) === layer);
  });
}

export function isLayerEffectivelyLocked(layers: readonly Layer[], index: number): boolean {
  return layerAncestors(layers, index).some((layer) => layer.locked);
}
