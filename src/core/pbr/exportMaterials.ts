import { atlasSources, hashRgba, sourceDocument, sourceInputs } from "../atlasPreview";
import type { OneOffExport } from "../bridge";
import { compositeFrame } from "../compositor";
import { samePixelBuffer } from "../drawing/pixels";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { frameOrderKey } from "../layers/frameOrder";
import { DEFAULT_NORMAL_GENERATION, normalGenerationIssue, type NormalGenerationOptions } from "../normal/generator";
import { tryParseColor, type PackedRGBA32 } from "../palette/color";
import { buildPaletteSwap, findPaletteVariant } from "../palette/swap";
import { tryPixelCount, tryProjectPixelCount } from "../projectBudget";
import { getMaterialMaps, MATERIAL_CHANNELS, withMaterialMaps } from "../types";
import type { MaterialChannel, PackingOptions, PixelDocument, Pixels } from "../types";
import { exportBranches, type ExportBranch } from "./exportBranches";
import { canPreviewLighting } from "./lightingView";
import { materialCancelled } from "./task";
import { coveredMaterialPixels, emissionFromColors, makeNormalMap, SPECULAR_BRUSHES, type SpecularPreset } from "./materialOps";

export type ExportChannels = Record<MaterialChannel, boolean>;
export type ExportMaps = ExportChannels & { preset: SpecularPreset; colors: string[] };
export const noChannels: ExportChannels = { normal: false, emission: false, specular: false };

type MaterialSelection = { layerSplit?: PackingOptions["layerSplit"]; tileTarget?: boolean };
type Sources = { stored: ExportChannels; enabled: ExportChannels };

function invalidFrame(): Result<never> {
  return { ok: false, error: projectError("INVALID_INPUT",
    "请选择有效的材质导出帧或动画标签。", "Choose a valid frame or animation tag for material export.") };
}

/** Tag sheets export the union of all ranges. TileSet and TSX export just
 * the preview's source frame per tag. An explicit frame always wins. */
function exportFrames(doc: PixelDocument, frame?: number, tagId?: string, { layerSplit, tileTarget }: MaterialSelection = {}): Result<number[]> {
  const checked = (indices: number[]): Result<number[]> =>
    !indices.length || indices.some(index => !Number.isInteger(index) || !doc.frames[index])
      ? invalidFrame() : { ok: true, value: indices };
  if (frame !== undefined) return checked([frame]);
  const validRange = ({ from, to }: { from: number; to: number }) =>
    Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= to && to < doc.frames.length;
  if (tagId !== undefined) {
    const tag = doc.tags.find(item => item.id === tagId);
    if (!tag || !validRange(tag)) return invalidFrame();
    return checked(Array.from({ length: tag.to - tag.from + 1 }, (_, i) => tag.from + i));
  }
  const byTag = layerSplit === "byTag" && doc.tags.length > 0;
  if (byTag && !doc.tags.every(validRange)) return invalidFrame();
  if (tileTarget) return checked(byTag
    ? [...new Set(atlasSources(doc, layerSplit, doc.activeFrame, false).map(source => source.frame))]
    : [doc.activeFrame]);
  const indices = Array.from(doc.frames.keys());
  if (!byTag) return checked(indices);
  const selected = new Uint8Array(doc.frames.length);
  for (const { from, to } of doc.tags) selected.fill(1, from, to + 1);
  return checked(indices.filter(index => selected[index]));
}

export function materialSources(doc: PixelDocument, frame?: number, tagId?: string, selection?: MaterialSelection) {
  const result = tryMaterialSources(doc, frame, tagId, selection);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryMaterialSources(doc: PixelDocument, frame?: number, tagId?: string, selection?: MaterialSelection): Result<Sources> {
  const indices = exportFrames(doc, frame, tagId, selection);
  return indices.ok ? { ok: true, value: frameSources(doc, indices.value) } : indices;
}

function frameSources(doc: PixelDocument, indices: number[]) {
  const maps = getMaterialMaps(doc);
  const stored = { ...noChannels };
  const enabled = { ...noChannels };
  for (const channel of MATERIAL_CHANNELS) {
    enabled[channel] = maps[`${channel}Enabled`];
    stored[channel] = indices.some(i => Object.hasOwn(maps.cels[channel], doc.frames[i].id));
  }
  return { stored, enabled };
}

export function selectExportMaps(doc: PixelDocument, channels: ExportChannels) {
  const { cels, normalInvertY } = getMaterialMaps(doc);
  return withMaterialMaps(doc, {
    ...(channels.normal && normalInvertY && { normalInvertY: true }),
    normalEnabled: channels.normal, specularEnabled: channels.specular, emissionEnabled: channels.emission,
    cels: {
      normal: channels.normal ? cels.normal : {},
      specular: channels.specular ? cels.specular : {},
      emission: channels.emission ? cels.emission : {},
    },
  });
}

function presetPixels(diffuse: Pixels, preset: SpecularPreset) {
  const pixels = new Uint8ClampedArray(diffuse.length);
  const color = SPECULAR_BRUSHES[preset];
  for (let i = 0; i < pixels.length; i += 4) {
    if (!diffuse[i + 3]) continue;
    pixels.set(color, i);
    pixels[i + 3] = diffuse[i + 3];
  }
  return pixels;
}

export type MaterialExport = MaterialSelection & {
  doc: PixelDocument; maps: ExportMaps; frame?: number; tagId?: string; variantId?: string;
  paletteMode?: OneOffExport["paletteMode"];
  generation?: NormalGenerationOptions;
};

/** Only build channels absent from the requested range. Gaps in authored
 * animation tracks are intentional and keep the normal exporter defaults. */
export async function tryPrepareExportMaps(
  { doc, maps, frame, tagId, variantId, paletteMode, layerSplit, tileTarget, generation = DEFAULT_NORMAL_GENERATION }: MaterialExport,
  signal?: AbortSignal,
): Promise<Result<PixelDocument>> {
  if (signal?.aborted) return materialCancelled(signal);
  const frames = exportFrames(doc, frame, tagId, { layerSplit, tileTarget });
  if (!frames.ok) return frames;
  if (variantId != null && paletteMode !== "variants" && !doc.paletteVariants.some(item => item.id === variantId)) {
    return { ok: false, error: projectError("INVALID_INPUT", "预览皮肤已不存在，请重新选择。", "The preview skin no longer exists. Select another skin.") };
  }
  const output = selectExportMaps(doc, maps);
  const indices = frames.value;
  const { stored } = frameSources(doc, indices);
  const missing = MATERIAL_CHANNELS.filter(key => maps[key] && !stored[key]);
  if (!missing.length) return { ok: true, value: output };
  if (!canPreviewLighting(doc.width, doc.height)) return { ok: false, error: projectError("LIMIT_EXCEEDED",
    "生成材质贴图的画布最大为 1024 × 1024。", "Generating maps requires a canvas up to 1024 × 1024.") };
  if (missing.includes("normal")) {
    const issue = normalGenerationIssue(generation);
    if (issue) return { ok: false, error: issue };
  }
  if (missing.includes("specular") && !Object.hasOwn(SPECULAR_BRUSHES, maps.preset)) {
    return { ok: false, error: projectError("INVALID_INPUT", "请重新选择高光材质。", "Choose a specular material.") };
  }
  const colors = new Set<number>();
  for (const color of maps.colors) {
    const value = tryParseColor(color);
    if (value === undefined) return { ok: false, error: projectError("INVALID_INPUT", "请选择有效的发光颜色。", "Choose a valid emission color.") };
    colors.add(value >>> 8);
  }
  if (missing.includes("emission") && !colors.size) return { ok: false, error: projectError("INVALID_INPUT",
    "请选择要发光的颜色。", "Choose a color for emission.") };

  const store = new Map(doc.celStore);
  const cels = { ...output.materialMaps.cels };
  for (const key of missing) cels[key] = Object.create(null);
  const split = layerSplit === "byTopLevelLayer" || layerSplit === "bySlotItem";
  const batch = paletteMode === "variants" && doc.paletteVariants.length > 0;
  const skins = batch ? [undefined, ...doc.paletteVariants.map(skin => skin.id)] : [variantId];
  // Hiding a raised layer over opaque artwork changes the height field even
  // when the merged silhouette is identical. Match the compositor's RGBA swap.
  const heightAlphas = new Map<string, Map<PackedRGBA32, number>>();
  if (missing.includes("normal") && doc.layers.some(layer => layer.heightBias)) {
    for (const skin of skins) {
      const variant = findPaletteVariant(doc, skin);
      if (!variant) continue;
      const overrides = new Map<PackedRGBA32, number>();
      for (const [from, to] of buildPaletteSwap(doc.palette, variant)) {
        if ((from & 255) !== (to & 255)) overrides.set(from, to & 255);
      }
      if (overrides.size) heightAlphas.set(variant.id, overrides);
    }
  }
  const branches: ExportBranch[] = [];
  let foundEmission = false;
  // Tracks present only outside the selection were replaced above. Count
  // the references that actually go into the export packet.
  const result = withMaterialMaps({ ...output, celStore: store }, { ...output.materialMaps, cels });
  const count = tryProjectPixelCount(result);
  if (!count.ok) return count;
  let size = count.value;
  let lastYield = performance.now();

  // Skins may share a plane even when their palettes differ. Check the
  // actual bytes before reserving more room in the PXM1 packet.
  function addPlane(channel: MaterialChannel, pixels: Pixels, planes?: Map<string, string[]>): Result<string> {
    let candidates: string[] | undefined;
    if (planes) {
      const hash = channel + ":" + hashRgba(pixels, doc.width, doc.height);
      candidates = planes.get(hash) ?? [];
      const reused = candidates.find(id => samePixelBuffer(store.get(id)!, pixels));
      if (reused) return { ok: true, value: reused };
      if (!candidates.length) planes.set(hash, candidates);
    }
    size += doc.width * doc.height;
    const capacity = tryPixelCount(size);
    if (!capacity.ok) return capacity;
    const id = "export_" + crypto.randomUUID();
    store.set(id, pixels);
    candidates?.push(id);
    return { ok: true, value: id };
  }

  for (const selection of atlasSources(doc, split ? layerSplit : "merged", indices[0], false)) {
    const { rootLayerId, itemId } = selection;
    const view = sourceDocument(doc, selection);
    const visible = sourceInputs(view, rootLayerId);
    const targets = skins.map(skin => {
      const tracks: ExportBranch["cels"] = {};
      if (rootLayerId === undefined && !batch) return { skin, tracks: cels };
      for (const key of missing) tracks[key] = Object.create(null);
      branches.push({ rootLayerId, itemId, variantId: batch ? skin : undefined, cels: tracks });
      return { skin, tracks };
    });
    // All skins have the same linked inputs. Only a merged stack changes
    // when a slot moves in front of or behind another root.
    const linked = new Map<string, string>();
    const planes = batch ? new Map<string, string[]>() : undefined;
    for (const i of indices) {
      const source = doc.frames[i];
      const signature = JSON.stringify([rootLayerId === undefined ? frameOrderKey(view.layers, i) : "",
        ...visible.map(({ id }) => Object.hasOwn(source.cels, id) ? source.cels[id] : null)]);
      const prior = linked.get(signature);
      if (prior === undefined) linked.set(signature, source.id);
      for (const { skin, tracks } of targets) {
        if (performance.now() - lastYield > 16) {
          await new Promise(resolve => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
        if (signal?.aborted) return materialCancelled(signal);
        if (prior !== undefined) {
          for (const key of missing) {
            const track = tracks[key]!;
            if (track[prior]) track[source.id] = track[prior];
          }
          continue;
        }
        const diffuse = compositeFrame(view, i, { forExport: true, rootLayerId, variantId: skin ?? null });
        if (!coveredMaterialPixels(diffuse)) continue;
        const alphaOverrides = skin === undefined ? undefined : heightAlphas.get(skin);
        for (const channel of missing) {
          // Missing normals already resolve to flat. Don't charge an empty plane
          // when the silhouette threshold excludes this entire frame.
          if (channel === "normal" && (generation.alphaThreshold ?? 1) > 1
            && !coveredMaterialPixels(diffuse, generation.alphaThreshold)) continue;
          const track = tracks[channel]!;
          // A color-only swap keeps this frame's height field and silhouette.
          if (batch && skin !== undefined && (channel === "specular" || (channel === "normal" && !alphaOverrides))) {
            const base = targets[0].tracks[channel]![source.id];
            if (base && sameCoverage(diffuse, store.get(base)!)) {
              track[source.id] = base;
              continue;
            }
          }
          const pixels = channel === "normal" ? makeNormalMap(view, i, generation, diffuse, rootLayerId, alphaOverrides)
            : channel === "specular" ? presetPixels(diffuse, maps.preset) : emissionFromColors(diffuse, colors, skin);
          if (channel === "emission") {
            if (!coveredMaterialPixels(pixels)) continue;
            foundEmission = true;
          }
          const plane = addPlane(channel, pixels, planes);
          if (!plane.ok) return plane;
          track[source.id] = plane.value;
        }
      }
    }
  }
  if (signal?.aborted) return materialCancelled(signal);
  if (missing.includes("emission") && !foundEmission) return { ok: false, error: projectError("INVALID_INPUT",
    "所选帧中没有匹配的可见像素，请更换发光颜色。", "No visible pixels match the selected colors in this range.") };
  if (branches.length) exportBranches.set(result, branches);
  return { ok: true, value: result };
}

export async function prepareExportMaps(request: MaterialExport, signal?: AbortSignal): Promise<PixelDocument> {
  const result = await tryPrepareExportMaps(request, signal);
  if (result.ok) return result.value;
  if (signal?.aborted) throw signal.reason;
  throw result.error.kind === "validation" ? asRangeError(result.error) : result.error;
}

function sameCoverage(diffuse: Pixels, map: Pixels) {
  for (let i = 3; i < diffuse.length; i += 4) if (diffuse[i] !== map[i]) return false;
  return true;
}
