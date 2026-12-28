import type { Layer, LayerId, PixelDocument } from "../types";
import { getLocale, t } from "../i18n";
import { addGroup, duplicateLayer, removeFrameCels, reorderLayer, updateLayer } from "./edit";
import { groupLayersByParent, layerAncestors, layerDeletionPlan } from "./tree";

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

function group(doc: PixelDocument, roots: Layer[], name: string) {
  const parentId = roots[0].parentId;
  if (roots.some((node) => node.parentId !== parentId)) throw new RangeError(t("layer.groupSiblings"));
  if (doc.layers.find((node) => node.id === parentId)?.groupMode === "slot" || roots.some((node) => node.groupMode === "slot")) {
    throw new RangeError(t("layer.normalGroup"));
  }
  const siblings = doc.layers.filter((node) => node.parentId === parentId);
  for (let i = 0; i < siblings.length; i++) {
    if (siblings[i].clippingMask && roots.includes(siblings[i]) !== roots.includes(siblings[i - 1])) {
      throw new RangeError(t("layer.includeBase"));
    }
  }
  let next = addGroup(doc, name, { parentId, index: siblings.indexOf(roots.at(-1)!) + 1 });
  const folder = next.layers[next.activeLayer];
  for (const node of roots) next = reorderLayer(next, node.id, { parentId: folder.id });
  return { doc: next, ids: [folder.id] };
}

function ungroup(doc: PixelDocument, roots: Layer[]) {
  let layers = doc.layers;
  const ids: LayerId[] = [];
  for (const root of roots) {
    const folder = layers.find((node) => node.id === root.id)!;
    const siblings = layers.filter((node) => node.parentId === folder.parentId);
    if (folder.kind !== "group") throw new RangeError(t("layer.chooseGroup"));
    if (folder.groupMode === "slot" || layers.find((node) => node.id === folder.parentId)?.groupMode === "slot") {
      throw new RangeError(t("layer.normalGroup"));
    }
    if (folder.clippingMask || siblings[siblings.indexOf(folder) + 1]?.clippingMask || folder.liveFx?.length
      || folder.opacity !== 100 || folder.blendMode !== "normal") {
      throw new RangeError(t("layer.resetGroup"));
    }
    const children = layers.filter((node) => node.parentId === folder.id);
    ids.push(...children.map((node) => node.id));
    layers = layers.flatMap((node) => node.parentId === folder.id ? [] : node !== folder ? [node]
      : children.map((child) => ({ ...child, parentId: folder.parentId,
        visible: folder.visible && child.visible, locked: folder.locked || child.locked })));
  }
  if (!layers.length) throw new RangeError(t("layer.keepOne"));
  const activeLayer = ids.length ? layers.findIndex((node) => node.id === ids.at(-1)) : Math.min(doc.activeLayer, layers.length - 1);
  return { doc: { ...doc, layers, activeLayer }, ids: ids.length ? ids : [layers[activeLayer].id] };
}

export function applyLayerAction(doc: PixelDocument, ids: LayerId[], action: LayerAction, name = "图层组", discardHidden = false) {
  const roots = layerRoots(doc.layers, ids);
  if (!roots.length) return { doc, ids };
  switch (action) {
    case "group": return group(doc, roots, name);
    case "ungroup": return ungroup(doc, roots);
    case "duplicate": {
      const copies: LayerId[] = [];
      let next = doc;
      for (const node of roots) {
        next = duplicateLayer(next, node.id);
        copies.push(next.layers[next.activeLayer].id);
      }
      // Stack sibling copies together above the originals, so duplicated masks keep their copied base.
      if (copies.length > 1 && roots.every((root) => root.parentId === roots[0].parentId)) {
        next = dropLayers(next, copies, roots.at(-1)!.id, 0);
      }
      return { doc: next, ids: copies };
    }
    case "delete": {
      const { removed, allowed, locked, hiddenCount } = layerDeletionPlan(doc.layers, ids);
      const en = getLocale() === "en-US";
      if (locked) throw new RangeError(en ? "Unlock the affected layers, groups and alpha before deleting." : "请先解除相关图层、图层组及透明度锁定再删除。");
      if (!allowed) throw new RangeError(en ? "Check the selection and keep at least one layer." : "请检查所选图层，至少保留一个图层。");
      if (hiddenCount && !discardHidden) throw new RangeError(en ? "Confirm deletion of hidden layers first." : "请先确认是否删除隐藏图层。");
      const layers = doc.layers.filter((node) => !removed.has(node.id));
      const activeLayer = Math.min(doc.activeLayer, layers.length - 1);
      return { doc: { ...doc, layers, activeLayer, ...removeFrameCels(doc, removed) }, ids: [layers[activeLayer].id] };
    }
    default: {
      const value = !roots.every((node) => node[action]);
      return { doc: roots.reduce((next, node) => updateLayer(next, node.id, { [action]: value }), doc), ids };
    }
  }
}

/** Insert before a stable sibling or at the top. The array itself need not be in preorder. */
export function dropLayers(doc: PixelDocument, ids: LayerId[], target: LayerId, fraction: number) {
  const roots = layerRoots(doc.layers, ids);
  const dest = doc.layers.find((node) => node.id === target);
  if (!dest || roots.includes(dest)) return doc;
  const inside = dest.kind === "group" && fraction > .25 && fraction < .75;
  const parentId = inside ? dest.id : dest.parentId;
  const siblings = doc.layers.filter((node) => node.parentId === parentId && !roots.includes(node));
  const before = inside ? undefined : siblings[siblings.indexOf(dest) + Number(fraction < .5)];
  let next = doc;
  for (const node of roots) {
    const index = before ? next.layers.filter((item) => item.parentId === parentId && item.id !== node.id)
      .findIndex((item) => item.id === before.id) : undefined;
    next = reorderLayer(next, node.id, { parentId, index });
  }
  return next;
}
