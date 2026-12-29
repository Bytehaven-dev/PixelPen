import type { Layer, LayerId, PixelDocument } from "../types";
import { asserting, invalid, valid, type ValidationResult } from "../validation";
import { tryAddGroup, tryDuplicateRoots, removeFrameCels, tryReorderLayer, tryUpdateLayer } from "./edit";
import { groupLayersByParent, layerAfterRemoval, layerAncestors, layerDeletionPlan } from "./tree";

export type LayerSelection = { ids: LayerId[]; anchor: LayerId };
export type LayerAction = "group" | "ungroup" | "duplicate" | "delete" | "visible" | "locked";

export function layerOrder(layers: Layer[], includeCollapsed = false): Layer[] {
  const children = groupLayersByParent(layers);
  const rows: Layer[] = [];
  function visit(parent: LayerId | null) {
    for (const layer of [...(children.get(parent) ?? [])].reverse()) {
      rows.push(layer);
      if (layer.kind === "group" && (includeCollapsed || !layer.collapsed)) visit(layer.id);
    }
  }
  visit(null);
  return rows;
}

export function pickLayers(order: LayerId[], previous: LayerSelection, target: LayerId, toggle: boolean, range: boolean): LayerSelection {
  const start = order.indexOf(previous.anchor), end = order.indexOf(target);
  if (range && start >= 0 && end >= 0) {
    const block = order.slice(Math.min(start, end), Math.max(start, end) + 1);
    return { anchor: previous.anchor, ids: [...new Set([...(toggle ? previous.ids : []), ...block])] };
  }
  const ids = !toggle ? [target] : previous.ids.includes(target)
    ? previous.ids.filter((id) => id !== target) : [...previous.ids, target];
  return { ids: ids.length ? ids : [target], anchor: target };
}

// Selecting a folder and a descendant must never apply the same operation twice.
export function layerRoots(layers: Layer[], ids: readonly LayerId[]) {
  return layers.filter((node, i) => ids.includes(node.id)
    && !layerAncestors(layers, i).slice(1).some((p) => ids.includes(p.id)));
}

type LayerChange = ValidationResult<{ doc: PixelDocument; ids: LayerId[] }>;

function group(doc: PixelDocument, roots: Layer[], name: string): LayerChange {
  const parentId = roots[0].parentId;
  if (roots.some((node) => node.parentId !== parentId)) return invalid("EDIT_REJECTED", "layer.groupSiblings", "selection");
  if (doc.layers.find((node) => node.id === parentId)?.groupMode === "slot" || roots.some((node) => node.groupMode === "slot")) {
    return invalid("EDIT_REJECTED", "layer.normalGroup", "selection");
  }
  const siblings = doc.layers.filter((node) => node.parentId === parentId);
  for (let i = 0; i < siblings.length; i++) {
    if (siblings[i].clippingMask && roots.includes(siblings[i]) !== roots.includes(siblings[i - 1])) {
      return invalid("EDIT_REJECTED", "layer.includeBase", "selection");
    }
  }
  const added = tryAddGroup(doc, name, { parentId, index: siblings.indexOf(roots.at(-1)!) + 1 });
  if (!added.ok) return added;
  let next = added.value;
  const folder = next.layers[next.activeLayer];
  for (const node of roots) {
    const moved = tryReorderLayer(next, node.id, { parentId: folder.id });
    if (!moved.ok) return moved;
    next = moved.value;
  }
  return valid({ doc: next, ids: [folder.id] });
}

function ungroup(doc: PixelDocument, roots: Layer[]): LayerChange {
  let layers = doc.layers;
  const ids: LayerId[] = [];
  for (const root of roots) {
    const folder = layers.find((node) => node.id === root.id)!;
    const siblings = layers.filter((node) => node.parentId === folder.parentId);
    if (folder.kind !== "group") return invalid("EDIT_REJECTED", "layer.chooseGroup", "selection");
    if (folder.groupMode === "slot" || layers.find((node) => node.id === folder.parentId)?.groupMode === "slot") {
      return invalid("EDIT_REJECTED", "layer.normalGroup", "selection");
    }
    if (folder.clippingMask || siblings[siblings.indexOf(folder) + 1]?.clippingMask || folder.liveFx?.length
      || folder.opacity !== 100 || folder.blendMode !== "normal") {
      return invalid("EDIT_REJECTED", "layer.resetGroup", "selection");
    }
    const children = layers.filter((node) => node.parentId === folder.id);
    ids.push(...children.map((node) => node.id));
    layers = layers.flatMap((node) => node.parentId === folder.id ? [] : node !== folder ? [node]
      : children.map((child) => ({ ...child, parentId: folder.parentId,
        visible: folder.visible && child.visible, locked: folder.locked || child.locked })));
  }
  if (!layers.length) return invalid("EDIT_REJECTED", "layer.keepOne", "selection");
  const activeLayer = ids.length ? layers.findIndex((node) => node.id === ids.at(-1)) : layerAfterRemoval(doc, layers);
  return valid({ doc: { ...doc, layers, activeLayer }, ids: ids.length ? ids : [layers[activeLayer].id] });
}

export function tryApplyLayerAction(doc: PixelDocument, ids: LayerId[], action: LayerAction, name = "图层组", discardHidden = false): LayerChange {
  const roots = layerRoots(doc.layers, ids);
  if (!roots.length) return valid({ doc, ids });
  switch (action) {
    case "group": return group(doc, roots, name);
    case "ungroup": return ungroup(doc, roots);
    case "duplicate": return tryDuplicateRoots(doc, roots);
    case "delete": {
      const { removed, allowed, locked, hiddenCount, materialProtected } = layerDeletionPlan(doc.layers, ids, doc.material3d);
      if (materialProtected) return invalid("EDIT_REJECTED", "layer.materialDelete", "selection");
      if (locked) return invalid("EDIT_REJECTED", "layer.lockedDelete", "locked");
      if (!allowed) return invalid("EDIT_REJECTED", "layer.deleteSelection", "selection");
      if (hiddenCount && !discardHidden) return invalid("EDIT_REJECTED", "layer.hiddenDelete", "discardHidden", { hiddenCount });
      const layers = doc.layers.filter((node) => !removed.has(node.id));
      const activeLayer = layerAfterRemoval(doc, layers);
      return valid({ doc: { ...doc, layers, activeLayer, ...removeFrameCels(doc, removed) }, ids: [layers[activeLayer].id] });
    }
    default: {
      const value = !roots.every((node) => node[action]);
      let next = doc;
      for (const node of roots) {
        const updated = tryUpdateLayer(next, node.id, { [action]: value });
        if (!updated.ok) return updated;
        next = updated.value;
      }
      return valid({ doc: next, ids });
    }
  }
}

/** Insert before a stable sibling or at the top. The array itself need not be in preorder. */
export function tryDropLayers(doc: PixelDocument, ids: LayerId[], target: LayerId, fraction: number): ValidationResult<PixelDocument> {
  const roots = layerRoots(doc.layers, ids);
  const dest = doc.layers.find((node) => node.id === target);
  if (!dest || roots.includes(dest)) return valid(doc);
  const inside = dest.kind === "group" && fraction > .25 && fraction < .75;
  const parentId = inside ? dest.id : dest.parentId;
  const siblings = doc.layers.filter((node) => node.parentId === parentId && !roots.includes(node));
  const before = inside ? undefined : siblings[siblings.indexOf(dest) + Number(fraction < .5)];
  let next = doc;
  for (const node of roots) {
    const index = before ? next.layers.filter((item) => item.parentId === parentId && item.id !== node.id)
      .findIndex((item) => item.id === before.id) : undefined;
    const moved = tryReorderLayer(next, node.id, { parentId, index });
    if (!moved.ok) return moved;
    next = moved.value;
  }
  return valid(next);
}

export const applyLayerAction = asserting(tryApplyLayerAction);
export const dropLayers = asserting(tryDropLayers);
