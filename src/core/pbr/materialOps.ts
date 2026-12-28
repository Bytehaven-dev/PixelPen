import { compositeFrame } from "../compositor";
import { checkPixels, samePixelBuffer } from "../drawing/pixels";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { DEFAULT_NORMAL_GENERATION, generateNormalMap } from "../normal/generator";
import type { NormalGenerationOptions } from "../normal/generator";
import { packRgba, parseColor, unpackRgba } from "../palette/color";
import { getTilemapContext, rasterizeTilemap } from "../tiles/tilemap";
import { MAX_SIDE, getMaterialMaps, referencedCelIds, withMaterialMaps } from "../types";
import { assertPixelCapacity, assertPixelCount, projectPixelCount } from "../projectBudget";
import type { CelId, Color, FrameId, MaterialChannel, PixelDocument, Pixels } from "../types";

export { DEFAULT_SPECULAR_COLOR } from "./multiLight";

/** The second byte is smoothness; higher values narrow the specular highlight. */
export const SPECULAR_PRESETS = {
  metal: [235, 210, 64, 255],
  leather: [110, 120, 64, 255],
  cloth: [28, 40, 64, 255],
  glass: [250, 245, 64, 255],
} as const satisfies Record<string, Color>;
export type SpecularPreset = keyof typeof SPECULAR_PRESETS;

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
  if (!frame) throw new RangeError("帧索引无效。");
  const maps = getMaterialMaps(doc);
  function pixels(channel: MaterialChannel): Pixels | null {
    if (!maps[enabledKey[channel]] || !Object.hasOwn(maps.cels[channel], frame.id)) return null;
    const source = doc.celStore.get(maps.cels[channel][frame.id]);
    if (!source) throw new RangeError("工程缺少材质 Cel。");
    return source;
  }
  return {
    diffuse: diffuse ?? compositeFrame(doc, frameIndex, { forExport: true }),
    normal: pixels("normal"), emission: pixels("emission"), specular: pixels("specular"),
  };
}

function checkMaterialCanvas(doc: PixelDocument): void {
  if (doc.width > MAX_SIDE || doc.height > MAX_SIDE) throw new RangeError("材质画布宽高最多为 1024 像素。");
}

// Repeating a bake must keep redo intact. Compare each shared buffer once
// and retain real changes to which frames share a material cel.
function sameMaterialFrames(doc: PixelDocument, cels: Record<FrameId, CelId>, updates: ReadonlyMap<FrameId, Pixels | null>) {
  const links = new Map<Pixels, CelId>();
  const seen = new Set<CelId>();
  for (const [frame, pixels] of updates) {
    const id = Object.hasOwn(cels, frame) ? cels[frame] : undefined;
    if (!pixels && !id) continue;
    if (!pixels || !id) return false;
    if (links.get(pixels) === id) continue;
    const previous = doc.celStore.get(id);
    if (links.has(pixels) || seen.has(id) || !previous || !samePixelBuffer(previous, pixels)) return false;
    links.set(pixels, id);
    seen.add(id);
  }
  return true;
}

function writeMaterialFrames(
  doc: PixelDocument, channel: MaterialChannel, updates: ReadonlyMap<FrameId, Pixels | null>,
): PixelDocument {
  if (!updates.size) return doc;
  checkMaterialCanvas(doc);
  const maps = getMaterialMaps(doc);
  if (maps[enabledKey[channel]] && sameMaterialFrames(doc, maps.cels[channel], updates)) return doc;
  const cels = { ...maps.cels[channel] };
  const celStore = new Map(doc.celStore);
  const replaced = new Set<CelId>();
  const assigned = new Map<Pixels, CelId>();
  for (const [frame, pixels] of updates) {
    const previous = Object.hasOwn(cels, frame) ? cels[frame] : undefined;
    if (previous && celStore.get(previous) === pixels) continue;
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
  assertPixelCapacity(next);
  const brushIds = new Set(doc.customBrushes?.map(({ celId }) => celId));
  for (const id of replaced) if (!references.has(id) && !brushIds.has(id)) celStore.delete(id);
  return next;
}

/** A manual frame edit detaches its material cel if it was linked by a batch bake. */
export function writeMaterialCel(doc: PixelDocument, channel: MaterialChannel, frameId: FrameId, pixels: Pixels | null): PixelDocument {
  if (!doc.frames.some(({ id }) => id === frameId)) throw new RangeError("材质 Cel 关联了不存在的帧。");
  return writeMaterialFrames(doc, channel, new Map([[frameId, pixels]]));
}

/** Reuse the compositor's visible layer, group, slot and clipping coverage in a grayscale height pass. */
function heightOffsets(doc: PixelDocument, frameIndex: number): Float32Array | undefined {
  if (!doc.layers.some((layer) => layer.visible && layer.heightBias)) return;
  const { width, height } = doc;
  const frame = doc.frames[frameIndex];
  const layersById = new Map(doc.layers.map((layer) => [layer.id, layer]));
  const cels: Record<string, CelId> = Object.create(null);
  const celStore = new Map<CelId, Pixels>();
  const layers = doc.layers.map((layer, index) => {
    const flat = { ...layer, blendMode: "normal" as const, liveFx: undefined };
    if (layer.kind !== "raster" && layer.kind !== "tilemap") return flat;
    if (!layer.visible || !Object.hasOwn(frame.cels, layer.id)) return { ...flat, kind: "raster" as const };
    let source: Pixels | undefined;
    if (layer.kind === "raster") source = doc.celStore.get(frame.cels[layer.id]);
    else {
      const context = getTilemapContext(doc, layer.id, frameIndex);
      if (context) source = rasterizeTilemap(context, width, height, context.tileset, doc.tilePixelStore ?? new Map());
    }
    if (!source) throw new RangeError("工程缺少高度生成所需的图层 Cel。");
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
      plane[offset + 3] = source[offset + 3];
    }
    const id = "height_" + index;
    cels[layer.id] = id;
    celStore.set(id, plane);
    return { ...flat, kind: "raster" as const };
  });
  const field = compositeFrame({ ...doc, layers, frames: [{ ...frame, cels }], celStore }, 0, { forExport: true });
  const offsets = new Float32Array(width * height);
  for (let pixel = 0, i = 0; i < field.length; pixel++, i += 4) {
    offsets[pixel] = (field[i] - 128) * field[i + 3] / (7 * 255);
  }
  return offsets;
}

function makeNormalMap(doc: PixelDocument, frameIndex: number, options: NormalGenerationOptions, diffuse: Pixels): Pixels {
  return generateNormalMap(diffuse, doc.width, doc.height, options, heightOffsets(doc, frameIndex));
}

export function generateFrameNormal(
  doc: PixelDocument, frameIndex = doc.activeFrame, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION,
): PixelDocument {
  checkMaterialCanvas(doc);
  const diffuse = compositeFrame(doc, frameIndex, { forExport: true });
  return writeMaterialCel(doc, "normal", doc.frames[frameIndex].id, makeNormalMap(doc, frameIndex, options, diffuse));
}

function bakeFrames(
  doc: PixelDocument, channel: MaterialChannel, bake: (diffuse: Pixels, frameIndex: number) => Pixels,
): PixelDocument {
  checkMaterialCanvas(doc);
  const cache = new Map<string, Pixels | null>();
  const updates = new Map<FrameId, Pixels | null>();
  const visible = doc.layers.filter(({ kind }, index) => (kind === "raster" || kind === "tilemap")
    && isLayerEffectivelyVisible(doc.layers, index));
  // The whole channel is being replaced. Other channels and brushes can keep its old cels alive.
  const maps = getMaterialMaps(doc);
  let pixelsAfter = projectPixelCount(withMaterialMaps(doc, { ...maps, cels: { ...maps.cels, [channel]: {} } }));
  for (const [frameIndex, frame] of doc.frames.entries()) {
    const key = JSON.stringify(visible.map(({ id }) => Object.hasOwn(frame.cels, id) ? frame.cels[id] : null));
    if (!cache.has(key)) {
      const diffuse = compositeFrame(doc, frameIndex, { forExport: true });
      const pixels = bake(diffuse, frameIndex);
      const hasCoverage = pixels.some((byte, offset) => (offset & 3) === 3 && byte !== 0);
      if (hasCoverage) {
        pixelsAfter += doc.width * doc.height;
        assertPixelCount(pixelsAfter);
      }
      cache.set(key, hasCoverage ? pixels : null);
    }
    updates.set(frame.id, cache.get(key) ?? null);
  }
  return writeMaterialFrames(doc, channel, updates);
}

export function generateAllFramesNormal(doc: PixelDocument, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION): PixelDocument {
  return bakeFrames(doc, "normal", (diffuse, frame) => makeNormalMap(doc, frame, options, diffuse));
}

/** Compare source RGB to the chosen palette colors and preserve source alpha as emission strength. */
export function extractEmissionByColors(doc: PixelDocument, colors: Iterable<string | Color>): PixelDocument {
  const selected = new Set(Array.from(colors, (color) =>
    (typeof color === "string" ? parseColor(color) : packRgba(...color)) >>> 8));
  if (!selected.size) return doc;
  return bakeFrames(doc, "emission", (diffuse) => {
    const emission = new Uint8ClampedArray(diffuse.length);
    for (let i = 0; i < diffuse.length; i += 4) {
      const rgb = (diffuse[i] << 16) | (diffuse[i + 1] << 8) | diffuse[i + 2];
      if (!diffuse[i + 3] || !selected.has(rgb)) continue;
      emission[i] = diffuse[i];
      emission[i + 1] = diffuse[i + 1];
      emission[i + 2] = diffuse[i + 2];
      emission[i + 3] = diffuse[i + 3];
    }
    return emission;
  });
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
    case "specular": return SPECULAR_PRESETS[view.specularPreset];
  }
}
