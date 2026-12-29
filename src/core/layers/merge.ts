import { compositeFrame } from "../compositor";
import { pixelWords } from "../drawing/pixels";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { extendBakedPalette } from "../palette/ops";
import { MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, referencedCelIds } from "../types";
import { tryProjectPixelCount } from "../projectBudget";
import { asRangeError, projectError } from "../projectErrors";
import type { CelId, Layer, LayerId, PixelDocument } from "../types";
import { idAllocator, layerIdAllocator, newRasterLayer, removeFrameCels } from "./edit";
import { frameOrderKey } from "./frameOrder";
import { affectsMaterialLayers, assignSlotVisibility, groupLayersByParent, isLayerEffectivelyVisible, isLayerProtected, layerAncestors } from "./tree";

function bake(
  source: PixelDocument, renderDoc: PixelDocument, bakedLayers: readonly Layer[],
  removed: ReadonlySet<LayerId>, layers: Layer[], merged: Layer,
): Result<PixelDocument> {
  if (source.width > MAX_SIDE || source.height > MAX_SIDE) {
    return { ok: false, error: projectError("LIMIT_EXCEEDED",
      `画布尺寸超过栅格图层上限，无法合并为栅格图层。请将宽高缩至 ${MAX_SIDE} 像素以内。`,
      `The canvas is too large to merge into a raster layer. Reduce each side to ${MAX_SIDE} px or less.`) };
  }
  const cleaned = removeFrameCels(source, removed);
  const { frames, celStore } = cleaned;
  const count = tryProjectPixelCount({ ...source, ...cleaned, layers });
  if (!count.ok) return count;
  const retained = referencedCelIds({ ...source, frames });
  const newCelId = idAllocator("cel", [...source.celStore.keys(), ...retained]);
  const available = MAX_UNIQUE_CEL_PIXELS - count.value;
  const maxAdded = Math.floor(available / (source.width * source.height));
  const baked = new Map<string, CelId | null>();
  let added = 0;
  // removeFrameCels owns both copies. An early exit discards every tentative frame and pixel.
  for (const [index, frame] of frames.entries()) {
    const original = source.frames[index].cels;
    const inputs = bakedLayers.map((layer) => Object.hasOwn(original, layer.id) ? original[layer.id] : null);
    if (inputs.every((id) => id === null)) continue;

    // Sharing the same input Cels in the same stack yields one new Linked Cel.
    // A frame whose partners differ gets its own Cel and keeps those edits independent.
    const key = JSON.stringify([frameOrderKey(renderDoc.layers, index), inputs]);
    if (!baked.has(key)) {
      const pixels = compositeFrame(renderDoc, index, { forExport: true });
      const hasPaint = pixels.some((byte, offset) => offset % 4 === 3 && byte !== 0);
      if (!hasPaint) baked.set(key, null);
      else {
        if (added >= maxAdded) {
          return { ok: false, error: projectError("LIMIT_EXCEEDED",
            "合并后的工程总像素数将超出上限。请减少帧数或缩小画布。",
            "The merge would exceed the project pixel limit. Reduce the frame count or canvas size.") };
        }
        const id = newCelId();
        celStore.set(id, pixels);
        baked.set(key, id);
        added++;
      }
    }
    const id = baked.get(key);
    if (id) frames[index] = { ...frame, cels: { ...frame.cels, [merged.id]: id } };
  }
  return { ok: true, value: { ...source, ...cleaned, layers, activeLayer: layers.indexOf(merged) } };
}

function mergeDownPair(doc: PixelDocument, layerId: LayerId) {
  const upper = doc.layers.find((layer) => layer.id === layerId);
  if (upper?.kind !== "raster" || doc.layers.some(parent => parent.id === upper.parentId && parent.groupMode === "slot")) return;
  const siblings = doc.layers.filter((layer) => layer.parentId === upper.parentId);
  const upperIndex = siblings.indexOf(upper);
  const lower = siblings[upperIndex - 1];
  // Merging through a clipping stack would replace the matte for layers outside this pair.
  if (lower?.kind !== "raster" || lower.clippingMask || siblings[upperIndex + 1]?.clippingMask) return;
  // Baking replaces the lower layer's channel pixels even though it keeps its ID.
  if (doc.material3d && affectsMaterialLayers(doc.material3d, new Set([lower.id, upper.id]))) return;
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
    const key = JSON.stringify([frameOrderKey(source.layers, index), frame.cels]);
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

function verifySkins(source: PixelDocument, baked: Result<PixelDocument>): Result<PixelDocument> {
  if (!baked.ok) return baked;
  const result = baked.value;
  const mismatch = mergeMismatch(source, result);
  if (!mismatch) return baked;
  const mapped = extendBakedPalette(source, result);
  if (mapped !== result && !mergeMismatch(source, mapped)) return { ok: true, value: mapped };
  return { ok: false, error: new AppError("CONFLICT", mismatch) };
}

/** Bake the selected raster and the immediate raster sibling below it in every frame. */
export function tryMergeDown(doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id): Result<PixelDocument> {
  const pair = mergeDownPair(doc, layerId);
  if (!pair) return { ok: false, error: new AppError("EDIT_REJECTED", getLocale() === "en-US"
    ? "These layers cannot be merged. Select two adjacent editable raster layers with matching visibility."
    : "这两层无法向下合并。请选择可编辑、可见性一致的相邻栅格图层。") };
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
  const baked = bake(doc, pairDoc, inputs, removed, layers, merged);
  if (!baked.ok) return baked;
  const result = baked.value;
  // Even a normal pair can round the backdrop differently. A later blend
  // such as Color Dodge can amplify a one-byte difference to black vs white.
  const checkBlend = doc.layers.some(layer => layer.kind !== "reference" && layer.blendMode !== "normal");
  if (!checkBlend && !doc.paletteVariants.length) return baked;
  const reveal = new Set(layerAncestors(doc.layers, doc.layers.indexOf(lower)).map(layer => layer.id));
  reveal.add(upper.id);
  const show = (source: PixelDocument) => ({ ...source, layers: source.layers.map(layer =>
    !layer.visible && reveal.has(layer.id) ? { ...layer, visible: true } : layer) });
  const before = show(doc);
  const mismatch = mergeMismatch(before, show(result), checkBlend);
  if (!mismatch) return baked;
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
  if (alternate) return { ok: true, value: alternate };
  const mapped = extendBakedPalette(pairDoc, result);
  const matching = mapped === result ? undefined : matchingMode(mapped);
  if (matching) return { ok: true, value: matching };
  return { ok: false, error: new AppError("CONFLICT", mismatch) };
}

function isArtLayer(layer: Layer): boolean {
  return layer.kind === "raster" || layer.kind === "tilemap";
}

/** Preflight the exact same layers used by the renderer and the removal step. References survive flattening. */
export function artMergePlan(layers: readonly Layer[], flatten = false, material?: PixelDocument["material3d"]) {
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
  const materialProtected = affectsMaterialLayers(material, removed);
  return { inputs, removed, hiddenCount, locked, materialProtected, allowed: !materialProtected && !locked && removed.size > 0 };
}

/** Count the artwork flattening removes without baking, including hidden groups' children. */
export function countHiddenArtLayers(doc: PixelDocument): number {
  return artMergePlan(doc.layers, true, doc.material3d).hiddenCount;
}

function blockedMerge(plan: ReturnType<typeof artMergePlan>): Result<never> {
  const english = getLocale() === "en-US";
  const message = plan.materialProtected
    ? english ? "Keep the material channel layers separate." : "材质通道图层需要单独保留，无法合并。"
    : plan.locked
      ? english ? "Unlock the affected layers, groups and alpha before merging." : "请先解除相关图层、图层组及透明度锁定再合并。"
      : english ? "No artwork to merge. Check layer visibility." : "没有可合并的图层，请检查图层可见性。";
  return { ok: false, error: new AppError("EDIT_REJECTED", message) };
}

/** Bake visible artwork into a root raster. Hidden artwork, groups and guides stay editable. */
export function tryMergeVisible(doc: PixelDocument, name = "合并可见图层"): Result<PixelDocument> {
  const plan = artMergePlan(doc.layers, false, doc.material3d);
  if (!plan.allowed) return blockedMerge(plan);
  const { inputs, removed } = plan;
  const emptiedSlots = new Map<LayerId, null>();
  const roots = new Set(doc.layers.flatMap((layer, index) => {
    if (!removed.has(layer.id)) return [];
    const chain = layerAncestors(doc.layers, index);
    // Older slots may have several visible flags. Removing the rendered
    // top item must not reveal a different item over the baked artwork.
    if (chain[1]?.groupMode === "slot") emptiedSlots.set(chain[1].id, null);
    return [chain[chain.length - 1].id];
  }));
  let lastPaintRoot = 0;
  doc.layers.forEach((layer, index) => {
    if (roots.has(layer.id)) lastPaintRoot = index;
  });
  const merged = newRasterLayer(layerIdAllocator(doc)(), name);
  const layers = doc.layers.slice(0, lastPaintRoot + 1).filter((layer) => !removed.has(layer.id));
  layers.push(merged, ...doc.layers.slice(lastPaintRoot + 1).filter((layer) => !removed.has(layer.id)));
  return verifySkins(doc, bake(doc, doc, inputs, removed, assignSlotVisibility(layers, emptiedSlots), merged));
}

/** Keep one painted raster of the visible canvas and any editor-only reference layers. */
export function tryFlattenAll(doc: PixelDocument, name = "拼合图像"): Result<PixelDocument> {
  const plan = artMergePlan(doc.layers, true, doc.material3d);
  if (!plan.allowed) return blockedMerge(plan);
  const { inputs, removed } = plan;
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
  const merged = newRasterLayer(layerIdAllocator(doc)(), name);
  layers.splice(abovePaint, 0, merged);
  return verifySkins(doc, bake(doc, doc, inputs, removed, layers, merged));
}

// The original API left disabled commands unchanged and raised RangeError for a lossy bake.
// Editor commands use the Result variants above so neither rejection can commit an edit.
export function mergeDown(doc: PixelDocument, layerId = doc.layers[doc.activeLayer]?.id): PixelDocument {
  const result = tryMergeDown(doc, layerId);
  if (result.ok) return result.value;
  if (result.error.code === "EDIT_REJECTED") return doc;
  throw asRangeError(result.error);
}

export function mergeVisible(doc: PixelDocument, name = "合并可见图层"): PixelDocument {
  const result = tryMergeVisible(doc, name);
  if (result.ok) return result.value;
  if (result.error.code === "EDIT_REJECTED") return doc;
  throw asRangeError(result.error);
}

export function flattenAll(doc: PixelDocument, name = "拼合图像"): PixelDocument {
  const result = tryFlattenAll(doc, name);
  if (result.ok) return result.value;
  if (result.error.code === "EDIT_REJECTED") return doc;
  throw asRangeError(result.error);
}
