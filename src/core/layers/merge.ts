import { compositeFrame } from "../compositor";
import { pixelWords } from "../drawing/pixels";
import { getLocale } from "../i18n";
import { extendBakedPalette } from "../palette/ops";
import { MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import { projectPixelCount } from "../projectBudget";
import type { CelId, Layer, LayerId, PixelDocument } from "../types";
import { idAllocator, newRasterLayer, removeFrameCels } from "./edit";
import { groupLayersByParent, isLayerEffectivelyVisible, isLayerProtected, layerAncestors } from "./tree";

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
  const available = MAX_UNIQUE_CEL_PIXELS - projectPixelCount({ ...source, frames, layers });
  const maxAdded = Math.floor(available / (source.width * source.height));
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
        if (added >= maxAdded) {
          throw new RangeError(getLocale() === "en-US" ? "The merge would exceed the project pixel limit." : "合并后的工程总像素数将超出上限。");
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

function mergeDownPair(doc: PixelDocument, layerId: LayerId) {
  const upper = doc.layers.find((layer) => layer.id === layerId);
  if (upper?.kind !== "raster" || doc.layers.some(parent => parent.id === upper.parentId && parent.groupMode === "slot")) return;
  const siblings = doc.layers.filter((layer) => layer.parentId === upper.parentId);
  const upperIndex = siblings.indexOf(upper);
  const lower = siblings[upperIndex - 1];
  // Merging through a clipping stack would replace the matte for layers outside this pair.
  if (lower?.kind !== "raster" || lower.clippingMask || siblings[upperIndex + 1]?.clippingMask) return;
  if (lower.visible !== upper.visible || !lower.opacity || !upper.opacity
    || isLayerProtected(doc.layers, doc.layers.indexOf(lower)) || isLayerProtected(doc.layers, doc.layers.indexOf(upper))) return;
  return { lower, upper };
}

export function canMergeDown(doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id, listed?: readonly LayerId[]): boolean {
  const pair = mergeDownPair(doc, layerId);
  return !!pair && (!listed || listed.includes(pair.upper.id) && listed.includes(pair.lower.id));
}

// Skin lookup happens on raw RGBA before opacity, clipping, blending and effects. A baked
// pixel may no longer match its old slot, or it may match a different slot by accident.
function mergeMismatch(source: PixelDocument, result: PixelDocument, checkBlend = false) {
  if (!checkBlend && !source.paletteVariants.length) return;
  const skins = [null, ...source.paletteVariants];
  const checked = new Set<string>();
  for (const [index, frame] of source.frames.entries()) {
    // Include the backdrop: two linked foreground cels may have different backgrounds.
    const key = JSON.stringify(frame.cels);
    if (checked.has(key)) continue;
    checked.add(key);
    for (const skin of skins) {
      const options = { forExport: true, variantId: skin?.id };
      const a = pixelWords(compositeFrame(source, index, options));
      const b = pixelWords(compositeFrame(result, index, options));
      for (let i = 0; i < a.length; i++) {
        if (a[i] === b[i]) continue;
        if (!skin && checkBlend) return getLocale() === "en-US"
          ? "Merging down would change the blend in one or more frames. Keep both layers or merge visible layers."
          : "向下合并会改变部分帧的混合效果。请保留两层或使用「合并可见图层」。";
        return getLocale() === "en-US"
          ? `Merging would change skin “${skin?.name ?? "Default"}” in frame ${index + 1}. The layers and palette were kept.`
          : `合并会改变皮肤「${skin?.name ?? "默认"}」在第 ${index + 1} 帧的显示效果，已保留原图层和色板。`;
      }
    }
  }
}

function verifySkins(source: PixelDocument, result: PixelDocument): PixelDocument {
  const mismatch = mergeMismatch(source, result);
  if (!mismatch) return result;
  const mapped = extendBakedPalette(source, result);
  if (mapped !== result && !mergeMismatch(source, mapped)) return mapped;
  throw new RangeError(mismatch);
}

/** Bake the selected raster and the immediate raster sibling below it in every frame. */
export function mergeDown(doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id): PixelDocument {
  const pair = mergeDownPair(doc, layerId);
  if (!pair) return doc;
  const { lower, upper } = pair;
  const merged: Layer = {
    ...lower, opacity: 100, blendMode: upper.clippingMask ? lower.blendMode : "normal",
  };
  delete merged.liveFx;
  // Bake relative to the shared parent. Its visibility and opacity still apply on display.
  // Preserve content when both siblings are hidden so the merged layer can be revealed later.
  const inputs = [lower, upper].map((layer) => ({ ...layer, parentId: null, visible: true }));
  const layers = doc.layers.filter((layer) => layer !== upper).map((layer) => layer === lower ? merged : layer);
  const removed = new Set([lower.id, upper.id]);
  const pairDoc = { ...doc, layers: inputs };
  const result = bake(doc, pairDoc, inputs, removed, layers, merged);
  const checkBlend = lower.blendMode !== "normal" || upper.blendMode !== "normal";
  if (!checkBlend && !doc.paletteVariants.length) return result;
  const reveal = new Set(layerAncestors(doc.layers, doc.layers.indexOf(lower)).map(layer => layer.id));
  reveal.add(upper.id);
  const show = (source: PixelDocument) => ({ ...source, layers: source.layers.map(layer =>
    !layer.visible && reveal.has(layer.id) ? { ...layer, visible: true } : layer) });
  const before = show(doc);
  const mismatch = mergeMismatch(before, show(result), checkBlend);
  if (!mismatch) return result;
  const modes = new Set([merged.blendMode, lower.blendMode, upper.blendMode]);
  function matchingMode(candidate: PixelDocument) {
    for (const blendMode of modes) {
      const originalMode = blendMode === merged.blendMode;
      if (candidate === result && originalMode) continue;
      const alternate = originalMode ? candidate
        : { ...candidate, layers: layers.map(layer => layer === merged ? { ...merged, blendMode } : layer) };
      if (!mergeMismatch(before, show(alternate), checkBlend)) return alternate;
    }
  }
  const alternate = matchingMode(result);
  if (alternate) return alternate;
  const mapped = extendBakedPalette(pairDoc, result);
  const matching = mapped === result ? undefined : matchingMode(mapped);
  if (matching) return matching;
  throw new RangeError(mismatch);
}

function isArtLayer(layer: Layer): boolean {
  return layer.kind === "raster" || layer.kind === "tilemap";
}

/** Preflight the exact same layers used by the renderer and the removal step. References survive flattening. */
export function artMergePlan(layers: readonly Layer[], flatten = false) {
  const inputs: Layer[] = [];
  const removed = new Set<LayerId>();
  let locked = false, hiddenCount = 0;
  for (const [index, layer] of layers.entries()) {
    if (!isArtLayer(layer)) {
      if (flatten && layer.kind === "group" && layer.locked) locked = true;
      continue;
    }
    if (isLayerEffectivelyVisible(layers, index)) inputs.push(layer);
    else {
      hiddenCount++;
      if (!flatten) continue;
    }
    if (isLayerProtected(layers, index)) locked = true;
    removed.add(layer.id);
  }
  return { inputs, removed, hiddenCount, locked, allowed: !locked && removed.size > 0 };
}

/** Count the artwork flattening removes without baking, including hidden groups' children. */
export function countHiddenArtLayers(doc: PixelDocument): number {
  return artMergePlan(doc.layers, true).hiddenCount;
}

/** Bake visible artwork into a root raster. Hidden artwork, groups and guides stay editable. */
export function mergeVisible(doc: PixelDocument, name = "合并可见图层"): PixelDocument {
  const { allowed, inputs, removed } = artMergePlan(doc.layers);
  if (!allowed) return doc;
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
  return verifySkins(doc, bake(doc, doc, inputs, removed, layers, merged));
}

/** Keep one painted raster of the visible canvas and any editor-only reference layers. */
export function flattenAll(doc: PixelDocument, name = "拼合图像"): PixelDocument {
  const { allowed, inputs, removed } = artMergePlan(doc.layers, true);
  if (!allowed) return doc;
  const painted = new Set(inputs.map((layer) => layer.id));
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
  return verifySkins(doc, bake(doc, doc, inputs, removed, layers, merged));
}
