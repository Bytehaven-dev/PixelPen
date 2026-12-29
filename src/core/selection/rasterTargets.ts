import { getMaterialMaps, MATERIAL_CHANNELS } from "../types";
import type { CelId, FrameId, LayerId, PixelDocument } from "../types";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../layers/tree";
import { material3DChannels, type Material3DChannel } from "../material3d/types";

export type BatchCelScope =
  | { kind: "selection"; frameIds?: readonly FrameId[]; layerIds?: readonly LayerId[] }
  | { kind: "cells"; cells: readonly { frameId: FrameId; layerId: LayerId }[] }
  | { kind: "activeLayer" }
  | { kind: "visibleLayers" };
export type RasterScope = BatchCelScope | { kind: "activeCel" };

export function rasterScope(scope: string): RasterScope {
  if (scope === "doc") return { kind: "selection" };
  if (scope === "layer") return { kind: "activeLayer" };
  return { kind: "activeCel" };
}

// A cel can be linked across layers, even outside the current frame range.
// Pointer edits need only protected references. Batches also count editable links.
function rasterProtection(doc: PixelDocument, selected: Pick<ReadonlySet<CelId>, "has">, refs?: Map<CelId, number>) {
  const locked = new Set<CelId>(), alphaLocked = new Set<CelId>();
  const hasLocks = doc.layers.some(layer => layer.locked);
  for (const [index, layer] of doc.layers.entries()) {
    if (layer.kind !== "raster") continue;
    const protectedLayer = hasLocks && isLayerEffectivelyLocked(doc.layers, index);
    if (!refs && !protectedLayer && !layer.alphaLock) continue;
    for (const frame of doc.frames) {
      const id = frame.cels[layer.id];
      if (!selected.has(id)) continue;
      if (refs) refs.set(id, (refs.get(id) ?? 0) + 1);
      if (protectedLayer) locked.add(id);
      if (layer.alphaLock) alphaLocked.add(id);
    }
  }
  // A raster edit must never write through an alias to a material or stamp.
  if (doc.normalMap || doc.materialMaps) {
    const maps = getMaterialMaps(doc).cels;
    for (const channel of MATERIAL_CHANNELS) for (const id of Object.values(maps[channel])) {
      if (selected.has(id)) locked.add(id);
    }
  }
  for (const brush of doc.customBrushes ?? []) if (selected.has(brush.celId)) locked.add(brush.celId);
  return { locked, alphaLocked };
}

/** Resolve a live raster address, including empty cells. Visibility belongs to the
 * addressed layer, while every link contributes its locks to the shared pixels. */
export function rasterCelAccess(doc: PixelDocument, layerId: LayerId, frameId: FrameId) {
  const index = doc.layers.findIndex(layer => layer.id === layerId);
  const layer = doc.layers[index];
  const frame = doc.frames.find(frame => frame.id === frameId);
  if (layer?.kind !== "raster" || !frame) return null;
  const celId = Object.hasOwn(frame.cels, layerId) ? frame.cels[layerId] : undefined;
  const visible = isLayerEffectivelyVisible(doc.layers, index);
  if (!celId) return { celId, visible, locked: isLayerEffectivelyLocked(doc.layers, index), alphaLock: layer.alphaLock };
  const { locked, alphaLocked } = rasterProtection(doc, new Set([celId]));
  return { celId, visible, locked: locked.has(celId), alphaLock: alphaLocked.has(celId) };
}

/** Ordinary artwork can share base color pixels. Each data map has its own links. */
export function materialRasterChannel(doc: PixelDocument, layerId: LayerId) {
  const settings = doc.material3d;
  if (!settings) return "base";
  return material3DChannels.find(channel => settings.layers[channel] === layerId) ?? "base";
}

/** Keep linked frames in the edited channel while isolating other material maps. */
export function splitMaterialSelection(doc: PixelDocument, layerId: LayerId, celId: CelId) {
  if (!doc.material3d) return;
  const channel = materialRasterChannel(doc, layerId);
  const targets: LayerId[] = [];
  let shared = false;
  for (const layer of doc.layers) {
    if (layer.kind !== "raster") continue;
    if (materialRasterChannel(doc, layer.id) === channel) targets.push(layer.id);
    else if (!shared && doc.frames.some(frame => frame.cels[layer.id] === celId)) shared = true;
  }
  if (!shared) return;
  const copy = "cel_" + crypto.randomUUID();
  const frames = doc.frames.map(frame => {
    let cels = frame.cels;
    for (const id of targets) {
      if (cels[id] !== celId) continue;
      if (cels === frame.cels) cels = { ...cels };
      cels[id] = copy;
    }
    return cels === frame.cels ? frame : { ...frame, cels };
  });
  return { frames, celId: copy };
}

/** Filters and batch edits keep linked cels linked. A lock on any reference
 * protects the shared buffer, even when that reference is outside the range. */
export function rasterTargets(doc: PixelDocument, scope: RasterScope, access: "color" | "shape" = "shape", mode?: "filter") {
  const frames = scope.kind === "selection" && scope.frameIds ? new Set(scope.frameIds) : null;
  const cells = new Map<FrameId, Set<LayerId>>();
  if (scope.kind === "cells") for (const { frameId, layerId } of scope.cells) {
    if (!cells.has(frameId)) cells.set(frameId, new Set());
    cells.get(frameId)!.add(layerId);
  }
  const layers = doc.layers.flatMap((layer, index) => {
    if (layer.kind !== "raster") return [];
    const included = scope.kind === "visibleLayers" ? isLayerEffectivelyVisible(doc.layers, index)
      : scope.kind === "activeLayer" || scope.kind === "activeCel" ? index === doc.activeLayer
        : scope.kind !== "selection" || !scope.layerIds || scope.layerIds.includes(layer.id);
    return [{ layer, included }];
  });
  const selected = new Map<CelId, number>();
  const channels = mode === "filter" && doc.material3d ? new Map<CelId, Set<Material3DChannel>>() : undefined;
  for (const [index, frame] of doc.frames.entries()) {
    if (scope.kind === "activeCel" && index !== doc.activeFrame || frames && !frames.has(frame.id)) continue;
    for (const { layer, included } of layers) {
      if (!included || scope.kind === "cells" && !cells.get(frame.id)?.has(layer.id)) continue;
      if (!Object.hasOwn(frame.cels, layer.id)) continue;
      const id = frame.cels[layer.id];
      selected.set(id, (selected.get(id) ?? 0) + 1);
      if (channels) {
        if (!channels.has(id)) channels.set(id, new Set());
        channels.get(id)!.add(materialRasterChannel(doc, layer.id));
      }
    }
  }

  const refs = new Map<CelId, number>();
  const { locked, alphaLocked } = rasterProtection(doc, selected, refs);

  const ids: CelId[] = [];
  let linkedOutside = 0, references = 0, skippedAlpha = 0;
  for (const [id, hits] of selected) {
    const count = refs.get(id)!;
    references += count;
    if (locked.has(id)) continue;
    if (access === "shape" && alphaLocked.has(id)) { skippedAlpha++; continue; }
    ids.push(id);
    linkedOutside += count - hits;
  }
  // Legacy documents can alias artwork to a data map. Only links within
  // selected channels follow a filter, even when they span multiple frames.
  const splitChannels = new Map<CelId, Set<Material3DChannel>>();
  if (channels && linkedOutside) {
    const linked = new Set(ids.filter(id => refs.get(id)! > selected.get(id)!));
    for (const { layer } of layers) {
      const channel = materialRasterChannel(doc, layer.id);
      for (const frame of doc.frames) {
        const id = frame.cels[layer.id];
        if (!linked.has(id) || channels.get(id)!.has(channel)) continue;
        splitChannels.set(id, channels.get(id)!);
        linkedOutside--;
      }
    }
  }
  return { ids, references, linkedOutside, skipped: selected.size - ids.length, skippedAlpha, alphaLocked, splitChannels };
}
