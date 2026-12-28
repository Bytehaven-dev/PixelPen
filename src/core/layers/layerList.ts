import type { Layer, LayerId, PixelDocument } from "../types";
import { MAX_LAYERS } from "../types";
import { artMergePlan, canMergeDown } from "./merge";
import { canToggleClippingMask } from "./slots";
import { layerOrder, layerRoots } from "./multi";
import { layerAncestors, layerDeletionPlan } from "./tree";

export type LayerListState = {
  layerSearch?: string | null;
  layerFolds?: ReadonlyMap<LayerId, boolean>;
  foldedAt?: LayerId | null;
};

/** Display contextual ancestors, but don't select them when Shift-clicking across search results. */
export function layerListView(layers: Layer[], query: string, collapsed: ReadonlyMap<LayerId, boolean>,
  reveal: readonly LayerId[], renaming?: LayerId | null) {
  const filter = query.trim().toLowerCase();
  const include = new Set<LayerId>();
  const hits = new Set<LayerId>();
  const expanded = new Set<LayerId>();
  for (const [index, node] of layers.entries()) {
    const match = filter && node.name.toLowerCase().includes(filter);
    if (match) hits.add(node.id);
    if (!filter && node.kind === "group" && !(collapsed.get(node.id) ?? node.collapsed)) expanded.add(node.id);
    if (filter ? !match && node.id !== renaming : !reveal.includes(node.id)) continue;
    include.add(node.id);
    for (const parent of layerAncestors(layers, index).slice(1)) {
      include.add(parent.id);
      expanded.add(parent.id);
    }
  }
  const display = layers.map(node => node.kind === "group" ? { ...node, collapsed: !expanded.has(node.id) } : node);
  const order = layerOrder(display).filter(node => !filter || include.has(node.id)).map(node => node.id);
  const matches = order.filter(id => hits.has(id));
  return { order, expanded, matches, rangeOrder: filter ? matches : order, filtering: !!filter };
}

export type LayerListView = ReturnType<typeof layerListView>;
export type LayerCommand = "merge" | "visible" | "flatten" | "clip";

/** A selected folder may affect descendants that search has removed from the list. */
export function unlistedLayerCount(layers: Layer[], view: LayerListView, ids: readonly LayerId[]) {
  const listed = new Set(view.order);
  const selected = new Set(ids);
  if (view.filtering) {
    for (const [i, layer] of layers.entries()) {
      if (layerAncestors(layers, i).some(node => selected.has(node.id))) selected.add(layer.id);
    }
  }
  let count = 0;
  for (const id of selected) if (!listed.has(id)) count++;
  return count;
}

/** Title bar, command search, shortcuts and the inspector all use the same target check. */
export function layerCommandState(doc: PixelDocument | null, view: LayerListView, ids: readonly LayerId[], primary: LayerId) {
  const outside = doc ? unlistedLayerCount(doc.layers, view, ids) : 0;
  const ready = !!doc && ids.length > 0 && !outside;
  const deletion = ready ? layerDeletionPlan(doc.layers, ids) : undefined;
  return {
    outside, ready, deletion,
    group: ready && doc.layers.length < MAX_LAYERS,
    ungroup: ready && layerRoots(doc.layers, ids).every(layer => layer.kind === "group"),
    duplicate: !!doc && !!deletion && doc.layers.length + deletion.removed.size <= MAX_LAYERS,
    remove: !!deletion?.allowed,
    merge: ready && canMergeDown(doc, primary, view.order),
    clip: ready && canToggleClippingMask(doc, primary),
    visible: ready && artMergePlan(doc.layers).allowed,
    flatten: ready && artMergePlan(doc.layers, true).allowed,
  };
}
