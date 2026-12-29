import { compositeFrame } from "../compositor";
import { checkPixels, samePixelBuffer } from "../drawing/pixels";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { frameOrderKey } from "../layers/frameOrder";
import { spriteBaseView } from "../material3d/maps";
import { DEFAULT_NORMAL_GENERATION, generateNormalMap } from "../normal/generator";
import { projectNormalInvertY } from "../normal/direction";
import type { NormalGenerationOptions } from "../normal/generator";
import { packRgba, parseColor, readColor, tryParseColor, unpackRgba, type PackedRGBA32 } from "../palette/color";
import { extractedSkin } from "./skinEmission";
import { getTilemapContext, rasterizeTilemap } from "../tiles/tilemap";
import { getMaterialMaps, referencedCelIds, withMaterialMaps } from "../types";
import { tryPixelCapacity, tryPixelCount, tryProjectPixelCount } from "../projectBudget";
import type { Result } from "../errors";
import { canPreviewLighting } from "./lightingView";
import { projectError } from "../projectErrors";
import type { CelId, Color, FrameId, MaterialChannel, PixelDocument, Pixels } from "../types";

export { DEFAULT_SPECULAR_COLOR } from "./multiLight";

/** The second byte is smoothness; higher values narrow the specular highlight. */
export const SPECULAR_PRESETS = {
  metal: [235, 210, 64, 255],
  leather: [110, 120, 64, 255],
  cloth: [28, 40, 64, 255],
  glass: [250, 245, 64, 255],
} as const satisfies Record<string, Color>;
// An opaque black texel suppresses highlights. Erasing it restores the 64/64 default.
export const SPECULAR_BRUSHES = { ...SPECULAR_PRESETS, none: [0, 0, 0, 255] } as const satisfies Record<string, Color>;
export type SpecularPreset = keyof typeof SPECULAR_BRUSHES;

const enabledKey = {
  normal: "normalEnabled", emission: "emissionEnabled", specular: "specularEnabled",
} as const;
type MaterialBuffers = Record<MaterialChannel, Pixels | null>;
export type PbrFrame = { diffuse: Pixels } & MaterialBuffers;

export function materialChannelEnabled(doc: PixelDocument, channel: MaterialChannel): boolean {
  return getMaterialMaps(doc)[enabledKey[channel]];
}

export function setMaterialChannelEnabled(doc: PixelDocument, channel: MaterialChannel, enabled: boolean): PixelDocument {
  const maps = getMaterialMaps(doc);
  if (maps[enabledKey[channel]] === enabled) return doc;
  return withMaterialMaps(doc, { ...maps, [enabledKey[channel]]: enabled });
}

export function readMaterialFrame(doc: PixelDocument, frameIndex = doc.activeFrame, diffuse?: Pixels): PbrFrame {
  const frame = doc.frames[frameIndex];
  if (!frame) throw projectError("INTERNAL", "帧索引无效。", "Invalid frame index.");
  const size = doc.width * doc.height * 4;
  if (diffuse && diffuse.length !== size) throw projectError("INTERNAL", "底色预览尺寸与画布不符。", "The base preview does not match the canvas.");
  const maps = getMaterialMaps(doc);
  function pixels(channel: MaterialChannel): Pixels | null {
    if (!maps[enabledKey[channel]] || !Object.hasOwn(maps.cels[channel], frame.id)) return null;
    const source = doc.celStore.get(maps.cels[channel][frame.id]);
    if (!source || source.length !== size) throw projectError("CORRUPT_PROJECT", "工程材质像素缺失或尺寸不符。", "Material pixels are missing or incorrectly sized.");
    return source;
  }
  return {
    diffuse: diffuse ?? compositeFrame(spriteBaseView(doc), frameIndex, { forExport: true }),
    normal: pixels("normal"), emission: pixels("emission"), specular: pixels("specular"),
  };
}

export { fadeSkinEmission, needsEmissionFade } from "./skinEmission";

function materialCanvasIssue(doc: PixelDocument) {
  if (!canPreviewLighting(doc.width, doc.height)) {
    return projectError("LIMIT_EXCEEDED", "材质画布宽高最多为 1024 像素。", "Material canvas dimensions cannot exceed 1024 px.");
  }
}

function missingMaterialFrame() {
  return projectError("INVALID_INPUT", "材质目标帧不存在，请重新选择。", "Select an existing frame for the material.");
}

// Match each output buffer to at most one existing cel and vice versa. This
// preserves intentional link changes and lets a partial bake keep identical
// cels that are also used by a different channel, a brush or a raster.
function matchMaterialFrames(doc: PixelDocument, cels: Record<FrameId, CelId>, updates: ReadonlyMap<FrameId, Pixels | null>) {
  const assigned = new Map<Pixels, CelId>();
  const seen = new Set<CelId>();
  const mismatches = new Map<CelId, Pixels>();
  let unchanged = true;
  for (const [frame, pixels] of updates) {
    const id = Object.hasOwn(cels, frame) ? cels[frame] : undefined;
    if (!pixels && !id) continue;
    if (!pixels || !id) { unchanged = false; continue; }
    if (assigned.get(pixels) === id) continue;
    if (assigned.has(pixels) || seen.has(id) || mismatches.get(id) === pixels) {
      unchanged = false;
      continue;
    }
    const previous = doc.celStore.get(id);
    if (!previous || !samePixelBuffer(previous, pixels)) {
      mismatches.set(id, pixels);
      unchanged = false;
      continue;
    }
    assigned.set(pixels, id);
    seen.add(id);
  }
  return { unchanged, assigned };
}

export function writeMaterialFrames(
  doc: PixelDocument, channel: MaterialChannel, updates: ReadonlyMap<FrameId, Pixels | null>,
): PixelDocument {
  const result = tryWriteMaterialFrames(doc, channel, updates);
  if (!result.ok) throw result.error;
  return result.value;
}

export function tryWriteMaterialFrames(
  doc: PixelDocument, channel: MaterialChannel, updates: ReadonlyMap<FrameId, Pixels | null>,
): Result<PixelDocument> {
  if (!updates.size) return { ok: true, value: doc };
  const issue = materialCanvasIssue(doc);
  if (issue) return { ok: false, error: issue };
  const frames = new Set(doc.frames.map(frame => frame.id));
  for (const id of updates.keys()) if (!frames.has(id)) return { ok: false, error: missingMaterialFrame() };
  const maps = getMaterialMaps(doc);
  const { unchanged, assigned } = matchMaterialFrames(doc, maps.cels[channel], updates);
  if (unchanged) return { ok: true, value: setMaterialChannelEnabled(doc, channel, true) };
  const cels = { ...maps.cels[channel] };
  const celStore = new Map(doc.celStore);
  const replaced = new Set<CelId>();
  for (const [frame, pixels] of updates) {
    const previous = Object.hasOwn(cels, frame) ? cels[frame] : undefined;
    if (previous && pixels && assigned.get(pixels) === previous) continue;
    if (previous) replaced.add(previous);
    if (!pixels) {
      delete cels[frame];
      continue;
    }
    checkPixels(pixels, doc.width, doc.height);
    let id = assigned.get(pixels);
    if (!id) {
      id = "mat_" + crypto.randomUUID();
      assigned.set(pixels, id);
      celStore.set(id, pixels);
    }
    Object.defineProperty(cels, frame, { value: id, configurable: true, writable: true, enumerable: true });
  }
  const next = withMaterialMaps({ ...doc, celStore },
    { ...maps, [enabledKey[channel]]: true, cels: { ...maps.cels, [channel]: cels } });
  const references = new Set(referencedCelIds(next));
  const budget = tryPixelCapacity(next);
  if (!budget.ok) return budget;
  const brushIds = new Set(doc.customBrushes?.map(({ celId }) => celId));
  for (const id of replaced) if (!references.has(id) && !brushIds.has(id)) celStore.delete(id);
  return { ok: true, value: next };
}

/** A rectangular history patch is safe only if this is the cel's sole owner.
 * The same storage id may also be referenced by a raster layer or brush. */
export function exclusiveMaterialCel(doc: PixelDocument, channel: MaterialChannel, frame: FrameId, id: CelId): boolean {
  const maps = getMaterialMaps(doc).cels;
  if (maps[channel][frame] !== id || doc.customBrushes?.some(brush => brush.celId === id)) return false;
  for (const [name, track] of Object.entries(maps)) {
    for (const [key, cel] of Object.entries(track)) {
      if (cel === id && (name !== channel || key !== frame)) return false;
    }
  }
  return !doc.frames.some(item => Object.values(item.cels).includes(id));
}

/** A manual frame edit detaches its material cel if it was linked by a batch bake. */
export function writeMaterialCel(doc: PixelDocument, channel: MaterialChannel, frameId: FrameId, pixels: Pixels | null): PixelDocument {
  return writeMaterialFrames(doc, channel, new Map([[frameId, pixels]]));
}

export function tryWriteMaterialCel(doc: PixelDocument, channel: MaterialChannel, frameId: FrameId, pixels: Pixels | null) {
  return tryWriteMaterialFrames(doc, channel, new Map([[frameId, pixels]]));
}

/** Reuse the compositor's visible layer, group, slot and clipping coverage in a grayscale height pass. */
function heightOffsets(
  doc: PixelDocument, frameIndex: number, rootLayerId?: string, alphaOverrides?: ReadonlyMap<PackedRGBA32, number>,
): Float32Array | undefined {
  if (!doc.layers.some((layer, index) => layer.heightBias && isLayerEffectivelyVisible(doc.layers, index))) return;
  const { width, height } = doc;
  const frame = doc.frames[frameIndex];
  const layersById = new Map(doc.layers.map((layer) => [layer.id, layer]));
  const cels: Record<string, CelId> = Object.create(null);
  const celStore = new Map<CelId, Pixels>();
  const layers = doc.layers.map((layer, index) => {
    const flat = { ...layer, blendMode: "normal" as const, liveFx: undefined };
    if (layer.kind !== "raster" && layer.kind !== "tilemap") return flat;
    if (!Object.hasOwn(frame.cels, layer.id) || !isLayerEffectivelyVisible(doc.layers, index)) {
      return { ...flat, kind: "raster" as const };
    }
    let source: Pixels | undefined;
    if (layer.kind === "raster") source = doc.celStore.get(frame.cels[layer.id]);
    else {
      const context = getTilemapContext(doc, layer.id, frameIndex);
      if (context) source = rasterizeTilemap(context, width, height, context.tileset, doc.tilePixelStore ?? new Map());
    }
    if (!source || source.length !== width * height * 4) throw projectError("CORRUPT_PROJECT",
      "生成高度所需的图层像素缺失或尺寸不符。", "Layer pixels needed for height generation are missing or incorrectly sized.");
    let bias = layer.heightBias ?? 0;
    let parent = layer.parentId;
    while (parent !== null) {
      const group = layersById.get(parent);
      if (!group) break;
      bias += group.heightBias ?? 0;
      parent = group.parentId;
    }
    const gray = 128 + Math.round(Math.max(-16, Math.min(16, bias)) * 7);
    const plane = new Uint8ClampedArray(source.length);
    for (let offset = 0; offset < source.length; offset += 4) {
      plane[offset] = gray;
      const alpha = source[offset + 3];
      plane[offset + 3] = alpha && alphaOverrides ? alphaOverrides.get(readColor(source, offset)) ?? alpha : alpha;
    }
    const id = "height_" + index;
    cels[layer.id] = id;
    celStore.set(id, plane);
    return { ...flat, kind: "raster" as const };
  });
  // Keep the original frame index so height follows the slot order of the diffuse image.
  const frames = doc.frames.slice();
  frames[frameIndex] = { ...frame, cels };
  const field = compositeFrame({ ...doc, layers, frames, celStore }, frameIndex, { forExport: true, rootLayerId });
  const offsets = new Float32Array(width * height);
  for (let pixel = 0, i = 0; i < field.length; pixel++, i += 4) {
    offsets[pixel] = (field[i] - 128) * field[i + 3] / (7 * 255);
  }
  return offsets;
}

export function makeNormalMap(
  doc: PixelDocument, frameIndex: number, options: NormalGenerationOptions, diffuse: Pixels,
  rootLayerId?: string, alphaOverrides?: ReadonlyMap<PackedRGBA32, number>,
): Pixels {
  const { wrapX = false, wrapY = false } = doc.tileConfig ?? {};
  return generateNormalMap(diffuse, doc.width, doc.height,
    { ...options, wrapX, wrapY, invertY: projectNormalInvertY(doc) }, heightOffsets(doc, frameIndex, rootLayerId, alphaOverrides));
}

export function generateFrameNormal(
  doc: PixelDocument, frameIndex = doc.activeFrame, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION,
): PixelDocument {
  const updates = new Map(materialFrameBatches(doc, "normal",
    (diffuse, index, view) => makeNormalMap(view, index, options, diffuse), [frameIndex]));
  return writeGeneratedNormals(doc, updates);
}

/** An empty silhouette has no generated normal. Leave any hand-painted cel
 * untouched and keep missing frames available for a future fill. */
export function writeGeneratedNormals(doc: PixelDocument, updates: ReadonlyMap<FrameId, Pixels | null>): PixelDocument {
  return writeMaterialFrames(doc, "normal", coveredNormals(updates));
}

function coveredNormals(updates: ReadonlyMap<FrameId, Pixels | null>) {
  const covered = new Map<FrameId, Pixels>();
  for (const [id, pixels] of updates) if (pixels) covered.set(id, pixels);
  return covered;
}

export function tryWriteGeneratedNormals(doc: PixelDocument, updates: ReadonlyMap<FrameId, Pixels | null>) {
  return tryWriteMaterialFrames(doc, "normal", coveredNormals(updates));
}

/** A transparent plane and an empty trial both mean no generated pixels. */
export function coveredMaterialPixels(pixels: Pixels | null, threshold = 1): Pixels | null {
  if (!pixels) return null;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] >= threshold) return pixels;
  return null;
}

type MaterialBake = (diffuse: Pixels, frameIndex: number, view: PixelDocument) => Pixels;

/** Produce one entry per requested frame. Linked inputs share the same output
 * buffer. Callers can stop between entries without mutating the source. */
export function* materialFrameBatches(
  doc: PixelDocument, channel: MaterialChannel, bake: MaterialBake,
  indices: readonly number[], preview = false,
): Generator<[FrameId, Pixels | null]> {
  for (const entry of tryMaterialFrameBatches(doc, channel, bake, indices, preview)) {
    if (!entry.ok) throw entry.error;
    yield entry.value;
  }
}

export function* tryMaterialFrameBatches(
  doc: PixelDocument, channel: MaterialChannel, bake: MaterialBake,
  indices: readonly number[], preview = false,
): Generator<Result<[FrameId, Pixels | null]>> {
  const issue = materialCanvasIssue(doc);
  if (issue) { yield { ok: false, error: issue }; return; }
  if (indices.some(index => !Number.isInteger(index) || !doc.frames[index])) {
    yield { ok: false, error: missingMaterialFrame() };
    return;
  }
  // Use one sprite stack for linked inputs, silhouette and layer height offsets.
  // Writes and pixel budgets still belong to the full document.
  const view = spriteBaseView(doc);
  const cache = new Map<string, Pixels | null>();
  const visible = view.layers.filter(({ kind }, index) => (kind === "raster" || kind === "tilemap")
    && isLayerEffectivelyVisible(view.layers, index));
  // Bound temporary output without copying old materials to the Worker. Each
  // selected old ID can match at most one output, even when another owner
  // retains it. The writer checks actual project capacity after matching.
  let pixelsAfter = 0;
  if (!preview && indices.length > 1) {
    const track = getMaterialMaps(doc).cels[channel];
    const candidates = new Set<CelId>();
    for (const index of indices) {
      const id = doc.frames[index].id;
      if (Object.hasOwn(track, id)) candidates.add(track[id]);
    }
    const count = tryProjectPixelCount(doc);
    if (!count.ok) { yield count; return; }
    pixelsAfter = count.value - candidates.size * doc.width * doc.height;
  }
  for (const frameIndex of indices) {
    const frame = doc.frames[frameIndex];
    const key = JSON.stringify([frameOrderKey(view.layers, frameIndex),
      ...visible.map(({ id }) => Object.hasOwn(frame.cels, id) ? frame.cels[id] : null)]);
    if (!cache.has(key)) {
      const diffuse = compositeFrame(view, frameIndex, { forExport: true });
      const pixels = coveredMaterialPixels(bake(diffuse, frameIndex, view));
      if (pixels) {
        pixelsAfter += doc.width * doc.height;
        const capacity = tryPixelCount(pixelsAfter);
        if (!capacity.ok) { yield capacity; return; }
      }
      cache.set(key, pixels);
    }
    yield { ok: true, value: [frame.id, cache.get(key) ?? null] };
  }
}

function bakeFrames(doc: PixelDocument, channel: MaterialChannel, bake: MaterialBake): PixelDocument {
  const updates = new Map(materialFrameBatches(doc, channel, bake, [...doc.frames.keys()]));
  return channel === "normal" ? writeGeneratedNormals(doc, updates) : writeMaterialFrames(doc, channel, updates);
}

export function generateAllFramesNormal(doc: PixelDocument, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION): PixelDocument {
  return bakeFrames(doc, "normal", (diffuse, frame, view) => makeNormalMap(view, frame, options, diffuse));
}

/** Compare source RGB to the chosen palette colors and preserve source alpha as emission strength. */
export function emissionFromColors(diffuse: Pixels, selected: ReadonlySet<number>, variantId?: string): Pixels {
  const emission = new Uint8ClampedArray(diffuse.length);
  if (variantId != null) extractedSkin.set(emission, variantId);
  for (let i = 0; i < diffuse.length; i += 4) {
    const rgb = (diffuse[i] << 16) | (diffuse[i + 1] << 8) | diffuse[i + 2];
    if (!diffuse[i + 3] || !selected.has(rgb)) continue;
    emission[i] = diffuse[i];
    emission[i + 1] = diffuse[i + 1];
    emission[i + 2] = diffuse[i + 2];
    emission[i + 3] = diffuse[i + 3];
  }
  return emission;
}

export function extractEmissionByColors(doc: PixelDocument, colors: Iterable<string | Color>): PixelDocument {
  const selected = new Set(Array.from(colors, (color) =>
    (typeof color === "string" ? parseColor(color) : packRgba(...color)) >>> 8));
  if (!selected.size) return doc;
  return bakeFrames(doc, "emission", (diffuse) => emissionFromColors(diffuse, selected));
}

/** Interactive extraction must never erase an authored track for an unmatched selection. */
export function tryExtractEmissionByColors(doc: PixelDocument, colors: Iterable<string | Color>): Result<PixelDocument> {
  const selected = new Set<number>();
  for (const color of colors) {
    const value = typeof color === "string" ? tryParseColor(color) : packRgba(...color);
    if (value === undefined) return { ok: false, error: projectError("INVALID_INPUT",
      "请选择有效的发光颜色。", "Choose a valid emission color.") };
    selected.add(value >>> 8);
  }
  if (!selected.size) return { ok: false, error: projectError("INVALID_INPUT",
    "请选择要发光的颜色。", "Choose a color for emission.") };
  const updates = new Map<FrameId, Pixels | null>();
  let found = false;
  for (const entry of tryMaterialFrameBatches(doc, "emission", diffuse => emissionFromColors(diffuse, selected), [...doc.frames.keys()])) {
    if (!entry.ok) return entry;
    const [id, pixels] = entry.value;
    if (pixels) found = true;
    updates.set(id, pixels);
  }
  if (!found) return { ok: false, error: projectError("INVALID_INPUT",
    "没有匹配的可见像素，请更换发光颜色。", "No visible pixels match. Choose another emission color.") };
  return tryWriteMaterialFrames(doc, "emission", updates);
}

export type PbrBrushView = {
  channel: "diffuse" | MaterialChannel;
  normalColor: string;
  emissionColor: string;
  emissionStrength: number;
  specularPreset: SpecularPreset;
};

export function getPbrBrushColor(view: PbrBrushView): Color | null {
  switch (view.channel) {
    case "diffuse": return null;
    case "normal": return unpackRgba(parseColor(view.normalColor));
    case "emission": {
      const [r, g, b] = unpackRgba(parseColor(view.emissionColor));
      return [r, g, b, Math.round(255 * Math.min(1, Math.max(0, view.emissionStrength)))];
    }
    case "specular": return SPECULAR_BRUSHES[view.specularPreset];
  }
}
