import { compositeFrame } from "../compositor";
import { MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import type { CelId, Layer, LayerId, PixelDocument } from "../types";
import { idAllocator, newRasterLayer, removeFrameCels } from "./edit";
import { groupLayersByParent, isLayerEffectivelyVisible, layerAncestors } from "./tree";

function bake(
  source: PixelDocument, renderDoc: PixelDocument, bakedLayers: readonly Layer[],
  removed: ReadonlySet<LayerId>, layers: Layer[], merged: Layer,
): PixelDocument {
  if (source.width > MAX_SIDE || source.height > MAX_SIDE) {
    throw new RangeError("画布尺寸超过栅格图层上限，无法合并为栅格图层。");
  }
  const cleaned = removeFrameCels(source, removed);
  const { frames, celStore } = cleaned;
  const retained = referencedCelIds({ ...source, frames });
  const newCelId = idAllocator("cel", [...source.celStore.keys(), ...retained]);
  const maxCels = Math.floor(MAX_UNIQUE_CEL_PIXELS / (source.width * source.height));
  const baked = new Map<string, CelId | null>();
  let added = 0;
  const bakedFrames = frames.map((frame, index) => {
    const original = source.frames[index].cels;
    const inputs = bakedLayers.map((layer) => Object.hasOwn(original, layer.id) ? original[layer.id] : null);
    if (inputs.every((id) => id === null)) return frame;

    // Sharing the same input Cels in the same stack yields one new Linked Cel.
    // A frame whose partners differ gets its own Cel and keeps those edits independent.
    const key = JSON.stringify(inputs);
    if (!baked.has(key)) {
      const pixels = compositeFrame(renderDoc, index, { forExport: true });
      const hasPaint = pixels.some((byte, offset) => offset % 4 === 3 && byte !== 0);
      if (!hasPaint) baked.set(key, null);
      else {
        if (retained.length + added >= maxCels) {
          throw new RangeError("合并后的工程总像素数将超出上限。");
        }
        const id = newCelId();
        celStore.set(id, pixels);
        baked.set(key, id);
        added++;
      }
    }
    const id = baked.get(key);
    return id ? { ...frame, cels: { ...frame.cels, [merged.id]: id } } : frame;
  });
  return { ...source, ...cleaned, layers, activeLayer: layers.indexOf(merged), frames: bakedFrames };
}

/** Bake the selected raster and the immediate raster sibling below it in every frame. */
export function mergeDown(doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id): PixelDocument {
  const upper = doc.layers.find((layer) => layer.id === layerId);
  if (upper?.kind !== "raster") return doc;
  const siblings = doc.layers.filter((layer) => layer.parentId === upper.parentId);
  const upperIndex = siblings.indexOf(upper);
  const lower = siblings[upperIndex - 1];
  // Merging through a clipping stack would replace the matte for layers outside this pair.
  if (lower?.kind !== "raster" || lower.clippingMask || siblings[upperIndex + 1]?.clippingMask) return doc;

  const visible = upper.visible || lower.visible;
  const merged: Layer = {
    ...lower, visible, opacity: 100, blendMode: upper.clippingMask ? lower.blendMode : "normal",
  };
  delete merged.liveFx;
  // Bake relative to the shared parent. Its visibility and opacity still apply on display.
  // Preserve content when both siblings are hidden so the merged layer can be revealed later.
  const inputs = [lower, upper]
    .filter((layer) => layer.visible || !visible)
    .map((layer) => ({ ...layer, parentId: null, visible: true }));
  const layers = doc.layers.filter((layer) => layer !== upper).map((layer) => layer === lower ? merged : layer);
  const removed = new Set([lower.id, upper.id]);
  return bake(doc, { ...doc, layers: inputs }, inputs, removed, layers, merged);
}

function isArtLayer(layer: Layer): boolean {
  return layer.kind === "raster" || layer.kind === "tilemap";
}

function visibleArt(doc: PixelDocument): Layer[] {
  return doc.layers.filter((layer, index) => isArtLayer(layer) && isLayerEffectivelyVisible(doc.layers, index));
}

/** Bake visible artwork into a root raster. Hidden artwork, groups and guides stay editable. */
export function mergeVisible(doc: PixelDocument, name = "合并可见图层"): PixelDocument {
  const inputs = visibleArt(doc);
  if (inputs.length === 0) return doc;
  const removed = new Set(inputs.map((layer) => layer.id));
  const roots = new Set(doc.layers.flatMap((layer, index) => {
    if (!removed.has(layer.id)) return [];
    const chain = layerAncestors(doc.layers, index);
    return [chain[chain.length - 1].id];
  }));
  let lastPaintRoot = 0;
  doc.layers.forEach((layer, index) => {
    if (roots.has(layer.id)) lastPaintRoot = index;
  });
  const merged = newRasterLayer(idAllocator("lyr", doc.layers.map((layer) => layer.id))(), name);
  const layers = doc.layers.slice(0, lastPaintRoot + 1).filter((layer) => !removed.has(layer.id));
  layers.push(merged, ...doc.layers.slice(lastPaintRoot + 1).filter((layer) => !removed.has(layer.id)));
  return bake(doc, doc, inputs, removed, layers, merged);
}

/** Keep one painted raster of the visible canvas and any editor-only reference layers. */
export function flattenAll(doc: PixelDocument, name = "拼合图像"): PixelDocument {
  const inputs = visibleArt(doc);
  const painted = new Set(inputs.map((layer) => layer.id));
  const removed = new Set(doc.layers.filter(isArtLayer).map((layer) => layer.id));
  if (removed.size === 0) return doc;
  const children = groupLayersByParent(doc.layers);
  const layers: Layer[] = [];
  let abovePaint = 0;
  function visit(parentId: LayerId | null, visible: boolean, locked: boolean, opacity: number): void {
    for (const layer of children.get(parentId) ?? []) {
      if (layer.kind === "group") {
        visit(layer.id, visible && layer.visible, locked || layer.locked, opacity * layer.opacity / 100);
      } else if (layer.kind === "reference") {
        layers.push({
          ...layer, parentId: null, visible: visible && layer.visible, locked: locked || layer.locked,
          opacity: Math.round(layer.opacity * opacity / 100),
        });
      } else if (painted.has(layer.id)) {
        abovePaint = layers.length;
      }
    }
  }
  visit(null, true, false, 100);
  const merged = newRasterLayer(idAllocator("lyr", doc.layers.map((layer) => layer.id))(), name);
  layers.splice(abovePaint, 0, merged);
  return bake(doc, doc, inputs, removed, layers, merged);
}
