import type { Layer, LayerId, PixelDocument } from "../types";
import { MAX_LAYERS } from "../types";
import { artMergePlan, canMergeDown } from "./merge";
import { canToggleClippingMask } from "./slots";
import { layerRoots } from "./multi";
import { groupLayersByParent, layerAncestors, layerDeletionPlan } from "./tree";
import { material3DChannels } from "../material3d/types";

export type LayerListState = {
  layerSearch?: string | null;
  layerFolds?: ReadonlyMap<LayerId, boolean>;
  foldedAt?: LayerId | null;
};

/** The base is a disclosure row, not a compositing group. Keep the real layers
 * (and their locks, parents and visibility) intact even in older projects. */
function layerOutline(layers: Layer[], material?: PixelDocument["material3d"]) {
  const indexById = new Map(layers.map((layer, index) => [layer.id, index]));
  const base = material?.layers.base;
  const channels = new Set<LayerId>();
  if (material && base && indexById.has(base)) {
    for (const key of material3DChannels) {
      const id = material.layers[key];
      if (id !== base && indexById.has(id)) channels.add(id);
    }
  }
  const children = groupLayersByParent(channels.size ? layers.filter(layer => !channels.has(layer.id)) : layers);
  if (base && channels.size) children.set(base, [...channels].reverse().map(id => layers[indexById.get(id)!]));
  function path(id: LayerId) {
    const index = indexById.get(id);
    if (index === undefined) return [];
    return base && channels.has(id) ? [layers[index], ...layerAncestors(layers, indexById.get(base)!)]
      : layerAncestors(layers, index);
  }
  return { children, indexById, channels, materialRoot: channels.size ? base : undefined, path };
}

/** Display contextual ancestors, but don't select them when Shift-clicking across search results. */
export function layerListView(layers: Layer[], query: string, collapsed: ReadonlyMap<LayerId, boolean>,
  reveal: readonly LayerId[], renaming?: LayerId | null, material?: PixelDocument["material3d"]) {
  const outline = layerOutline(layers, material);
  const filter = query.trim().toLowerCase();
  const include = new Set<LayerId>();
  const hits = new Set<LayerId>();
  const expanded = new Set<LayerId>();
  for (const node of layers) {
    const match = filter && node.name.toLowerCase().includes(filter);
    if (match) hits.add(node.id);
    const root = node.id === outline.materialRoot;
    if (!filter && (root || node.kind === "group") && !(collapsed.get(node.id) ?? (root || node.collapsed))) expanded.add(node.id);
    if (filter ? !match && node.id !== renaming : !reveal.includes(node.id)) continue;
    include.add(node.id);
    for (const parent of outline.path(node.id).slice(1)) {
      include.add(parent.id);
      expanded.add(parent.id);
    }
  }
  const order: LayerId[] = [];
  function visit(parent: LayerId | null) {
    const siblings = outline.children.get(parent);
    if (!siblings) return;
    for (let i = siblings.length - 1; i >= 0; i--) {
      const { id } = siblings[i];
      if (filter && !include.has(id)) continue;
      order.push(id);
      if (expanded.has(id)) visit(id);
    }
  }
  visit(null);
  const matches = order.filter(id => hits.has(id));
  return { ...outline, order, expanded, matches, rangeOrder: filter ? matches : order, filtering: !!filter };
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
  const plan = doc && ids.length ? layerDeletionPlan(doc.layers, ids, doc.material3d) : undefined;
  const deletion = ready ? plan : undefined;
  return {
    outside, ready, deletion, materialProtected: !!plan?.materialProtected,
    group: ready && doc.layers.length < MAX_LAYERS && !ids.some(id => view.channels.has(id)),
    ungroup: ready && layerRoots(doc.layers, ids).every(layer => layer.kind === "group"),
    duplicate: !!doc && !!deletion && doc.layers.length + deletion.removed.size <= MAX_LAYERS,
    remove: !!deletion?.allowed,
    merge: ready && canMergeDown(doc, primary, view.order),
    clip: ready && canToggleClippingMask(doc, primary),
    visible: ready && artMergePlan(doc.layers, false, doc.material3d).allowed,
    flatten: ready && artMergePlan(doc.layers, true, doc.material3d).allowed,
  };
}
