import { invalid } from "../validation";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { compositeFrame } from "../compositor";
import type { DocPatchCommand } from "../history";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { TILE_INDEX_MASK } from "../types";
import type { CelId, Color, LayerId, PixelDocument, Pixels } from "../types";
import { formatColor, packRgba, parseColor, readColor, tryParseColor, unpackRgba, writeColor } from "./color";
import type { PackedRGBA32 } from "./color";
import { rasterTargets } from "../selection/rasterTargets";

export function paletteSlotIssue(index: number, length: number) {
  if (!Number.isInteger(index) || index < 0 || index >= length) {
    return projectError("INVALID_INPUT", "调色板槽位无效。请重新选择色块。", "Invalid palette slot. Select the swatch again.");
  }
}

/** Reorder the base and each skin together. Strings are newly inserted swatches. */
function changeSlots(doc: PixelDocument, slots: readonly (number | string)[]): PixelDocument {
  const palette = slots.map((slot) => typeof slot === "string" ? slot : doc.palette[slot]);
  const paletteVariants = doc.paletteVariants.map((variant) => ({
    ...variant,
    colors: slots.map((slot, i) => typeof slot === "string" ? slot : variant.colors[slot] ?? palette[i]),
  }));
  return { ...doc, palette, paletteVariants };
}

export function addPaletteColor(doc: PixelDocument, color: string, index = doc.palette.length): PixelDocument {
  const issue = paletteSlotIssue(index, doc.palette.length + 1);
  if (issue) throw asRangeError(issue);
  const slots: (number | string)[] = doc.palette.map((_, i) => i);
  slots.splice(index, 0, formatColor(parseColor(color)));
  return changeSlots(doc, slots);
}

/** Extend every skin in a single edit, keeping existing swatch indices stable. */
export function appendUniqueColors(doc: PixelDocument, values: readonly string[]): PixelDocument {
  const seen = new Set(doc.palette.map(parseColor));
  const extra: string[] = [];
  for (const value of values) {
    const color = parseColor(value);
    if (seen.has(color)) continue;
    extra.push(formatColor(color));
    seen.add(color);
  }
  if (!extra.length) return doc;
  return { ...doc, palette: [...doc.palette, ...extra], paletteVariants: doc.paletteVariants.map((variant) => ({
    ...variant, colors: [...doc.palette.map((color, i) => variant.colors[i] ?? color), ...extra],
  })) };
}

export function removePaletteColor(doc: PixelDocument, index: number): PixelDocument {
  const result = tryRemovePaletteColor(doc, index);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

function changedPalette(doc: PixelDocument, expected: readonly string[]) {
  if (doc.palette !== expected) return projectError("INVALID_INPUT", "调色板已更改，请重新选择色块。",
    "The palette changed. Select the swatch again.");
}

export function tryRemovePaletteColor(doc: PixelDocument, index: number, expected = doc.palette): Result<PixelDocument> {
  const issue = changedPalette(doc, expected) ?? paletteSlotIssue(index, doc.palette.length);
  if (issue) return { ok: false, error: issue };
  return { ok: true, value: changeSlots(doc, doc.palette.map((_, i) => i).filter((i) => i !== index)) };
}

export function reorderPaletteColor(doc: PixelDocument, from: number, to: number): PixelDocument {
  const result = tryReorderPaletteColor(doc, from, to);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryReorderPaletteColor(doc: PixelDocument, from: number, to: number, expected = doc.palette): Result<PixelDocument> {
  const issue = changedPalette(doc, expected) ?? paletteSlotIssue(from, doc.palette.length) ?? paletteSlotIssue(to, doc.palette.length);
  if (issue) return { ok: false, error: issue };
  if (from === to) return { ok: true, value: doc };
  const slots = doc.palette.map((_, i) => i);
  slots.splice(from, 1);
  slots.splice(to, 0, from);
  return { ok: true, value: changeSlots(doc, slots) };
}

export function setPaletteColor(doc: PixelDocument, index: number, color: string): PixelDocument {
  const result = trySetPaletteColor(doc, index, color);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

function swatchChange(doc: PixelDocument, index: number, color: string): Result<{ source: PackedRGBA32; target: PackedRGBA32 }> {
  const issue = paletteSlotIssue(index, doc.palette.length);
  if (issue) return { ok: false, error: issue };
  const source = tryParseColor(doc.palette[index]), target = tryParseColor(color);
  if (source === undefined) return { ok: false, error: projectError("CORRUPT_PROJECT",
    "调色板中的原色值无效。", "The original palette color is invalid.") };
  if (target === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, index + 1);
  return { ok: true, value: { source, target } };
}

export function trySetPaletteColor(doc: PixelDocument, index: number, color: string): Result<PixelDocument> {
  const change = swatchChange(doc, index, color);
  if (!change.ok) return change;
  const { source, target } = change.value;
  if (source === target) return { ok: true, value: doc };
  const palette = doc.palette.slice();
  palette[index] = formatColor(target);
  return { ok: true, value: { ...doc, palette } };
}

function hue([r, g, b]: Color): number {
  const high = Math.max(r, g, b);
  const span = high - Math.min(r, g, b);
  if (span === 0) return 6;
  if (high === r) return ((g - b) / span + 6) % 6;
  if (high === g) return (b - r) / span + 2;
  return (r - g) / span + 4;
}

function luminance([r, g, b]: Color): number {
  const linear = (byte: number) => {
    const channel = byte / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function sortPalette(doc: PixelDocument, by: "hue" | "luminance"): PixelDocument {
  const value = by === "hue" ? hue : luminance;
  const sorted = doc.palette.map((color, index) => ({ index, key: value(unpackRgba(parseColor(color))) }));
  sorted.sort((a, b) => a.key - b.key);
  if (sorted.every(({ index }, i) => index === i)) return doc;
  return changeSlots(doc, sorted.map(({ index }) => index));
}

export type RecolorScope =
  | { kind: "project" }
  | { kind: "frame"; frameIndex: number }
  | { kind: "layer"; layerId: LayerId }
  | { kind: "cel"; layerId: LayerId; frameIndex: number };

/** Protect hidden artwork in the sprite picker. Keep every layer in this temporary
 * view so linked cels and skin mappings still account for all references. */
export function visibleRecolorView(doc: PixelDocument): PixelDocument {
  const layers = doc.layers.map((layer, i) =>
    layer.kind === "raster" && !layer.locked && !isLayerEffectivelyVisible(doc.layers, i)
      ? { ...layer, locked: true } : layer);
  return { ...doc, layers };
}

function rasterCelIds(doc: PixelDocument, scope: RecolorScope, sourceLayers = doc.layers): Set<CelId> {
  const layers = sourceLayers.filter((layer) =>
    layer.kind === "raster" && (scope.kind === "project" || scope.kind === "frame" || layer.id === scope.layerId));
  const ids = new Set<CelId>();
  const frames = scope.kind === "cel" || scope.kind === "frame" ? [doc.frames[scope.frameIndex]] : doc.frames;
  for (const frame of frames) {
    if (!frame) continue;
    for (const { id } of layers) {
      if (Object.hasOwn(frame.cels, id)) ids.add(frame.cels[id]);
    }
  }
  return ids;
}

function recolorTargets(doc: PixelDocument, scope: RecolorScope) {
  const frame = scope.kind === "frame" || scope.kind === "cel" ? doc.frames[scope.frameIndex] : undefined;
  const layerId = scope.kind === "layer" || scope.kind === "cel" ? scope.layerId : undefined;
  let layers = doc.layers;
  if (doc.material3d) {
    // Ordinary artwork contributes to base color. Each data channel has its own pixel values.
    const data = new Set(Object.values(doc.material3d.layers));
    data.delete(doc.material3d.layers.base);
    const active = layerId ?? doc.layers[doc.activeLayer]?.id;
    layers = data.has(active) ? layers.filter(layer => layer.id === active) : layers.filter(layer => !data.has(layer.id));
  }
  const { ids, alphaLocked, linkedOutside } = rasterTargets(doc, {
    kind: "selection",
    frameIds: scope.kind === "frame" || scope.kind === "cel" ? (frame ? [frame.id] : []) : undefined,
    layerIds: layerId !== undefined ? [layerId] : doc.material3d ? layers.map(layer => layer.id) : undefined,
  }, "color");
  if (doc.material3d && linkedOutside) {
    // A shared cel can also be referenced by another channel in a different frame.
    const allowed = new Set(layers);
    const protectedIds = rasterCelIds(doc, { kind: "project" }, doc.layers.filter(layer => !allowed.has(layer)));
    return { ids: ids.filter(id => !protectedIds.has(id)), alphaLocked, layers };
  }
  return { ids, alphaLocked, layers };
}

/** Count source pixels once per buffer. Report links only for matching, writable buffers. */
export function recolorStats(doc: PixelDocument, index: number, scope: RecolorScope) {
  const source = parseColor(doc.palette[index]);
  const { ids, alphaLocked, layers } = recolorTargets(doc, scope);
  const writable = new Set(ids);
  const matches = new Set<CelId>();
  let count = 0, skipped = 0, preserved = 0;
  for (const id of rasterCelIds(doc, scope, layers)) {
    const pixels = celPixels(doc, id);
    let hits = 0;
    for (let i = 0; i < pixels.length; i += 4) if (readColor(pixels, i) === source) hits++;
    if (!hits) continue;
    if (!writable.has(id) || (alphaLocked.has(id) && !(source & 255))) {
      skipped += hits;
      continue;
    }
    matches.add(id);
    count += hits;
    if (alphaLocked.has(id)) preserved += hits;
  }
  const linkedFrames: number[] = [];
  if (scope.kind === "frame" || scope.kind === "cel") doc.frames.forEach((frame, i) => {
    if (i !== scope.frameIndex && Object.values(frame.cels).some(id => matches.has(id))) linkedFrames.push(i + 1);
  });
  return { count, skipped, preserved, linkedFrames };
}

export function countPaletteColorPixels(
  doc: PixelDocument,
  index: number,
  scope: RecolorScope = { kind: "project" },
): number {
  if (!Number.isInteger(index) || index < 0 || index >= doc.palette.length) return 0;
  return recolorStats(doc, index, scope).count;
}

export function recolorPixelsPreview(pixels: Pixels, sourceHex: string, targetHex: string): Pixels {
  return replaceMatching(pixels, parseColor(sourceHex), parseColor(targetHex));
}

function replaceMatching(pixels: Pixels, source: PackedRGBA32, target: PackedRGBA32): Pixels {
  if (source === target) return pixels;
  let updated: Pixels | undefined;
  for (let i = 0; i < pixels.length; i += 4) {
    if (readColor(pixels, i) !== source) continue;
    updated ??= pixels.slice();
    writeColor(updated, i, target);
  }
  return updated ?? pixels;
}

function celPixels(doc: PixelDocument, id: CelId): Pixels {
  const pixels = doc.celStore.get(id);
  if (!pixels || pixels.length !== doc.width * doc.height * 4) throw invalid("CORRUPT_PROJECT", "project.layerData", "celStore").error;
  return pixels;
}

/** Source RGBA, once per linked buffer. Visible layers may use different cels in other frames. */
function* projectColorSources(doc: PixelDocument, visibleOnly = false, skip?: ReadonlyMap<CelId, Pixels>): Iterable<Pixels> {
  const layers = visibleOnly ? doc.layers.filter((_, i) => isLayerEffectivelyVisible(doc.layers, i)) : doc.layers;
  for (const id of rasterCelIds({ ...doc, layers }, { kind: "project" })) {
    if (!skip?.has(id)) yield celPixels(doc, id);
  }
  const seen = new Set<CelId>();
  for (const set of doc.tilesets ?? []) {
    const placed = visibleOnly ? new Set<number>() : null;
    if (placed) {
      const grids = new Set<CelId>();
      for (const layer of layers) {
        if (layer.kind !== "tilemap" || layer.tilesetId !== set.id) continue;
        for (const frame of doc.frames) if (frame.cels[layer.id]) grids.add(frame.cels[layer.id]);
      }
      for (const id of grids) {
        const cells = doc.tilemapStore?.get(id);
        if (!cells) throw invalid("CORRUPT_PROJECT", "project.tileGrid", "tilemapStore").error;
        for (const cell of cells) placed.add(cell & TILE_INDEX_MASK);
      }
    }
    for (const { celId, index } of set.tiles) {
      if (seen.has(celId) || (placed && !placed.has(index))) continue;
      const pixels = doc.tilePixelStore?.get(celId);
      if (!pixels || pixels.length !== set.tileW * set.tileH * 4) throw invalid("CORRUPT_PROJECT", "project.tilePixels", "tilePixelStore").error;
      seen.add(celId);
      yield pixels;
    }
  }
}

/** Search only for relevant source keys, without building an unbounded pixel histogram. */
function usedKeys(buffers: Iterable<Pixels>, candidates: Set<PackedRGBA32>) {
  const found = new Set<PackedRGBA32>();
  if (!candidates.size) return found;
  for (const pixels of buffers) {
    for (let i = 0; i < pixels.length; i += 4) {
      if (!pixels[i + 3]) continue;
      const key = readColor(pixels, i);
      if (!candidates.has(key)) continue;
      found.add(key);
      if (found.size === candidates.size) return found;
    }
  }
  return found;
}

/** Try to represent newly baked colors without editing authored slots or tinting other artwork.
 * The caller verifies the final rendered result, including identity mappings and the backdrop. */
export function extendBakedPalette(inputs: PixelDocument, baked: PixelDocument): PixelDocument {
  const { palette, paletteVariants } = baked;
  if (!paletteVariants.length || palette.length >= 256) return baked;
  const layerId = baked.layers[baked.activeLayer].id;
  const authored = new Set(palette.map(parseColor));
  const added = new Map<PackedRGBA32, Map<number, PackedRGBA32>>();
  const seen = new Set<CelId>();
  for (const [index, frame] of baked.frames.entries()) {
    const id = frame.cels[layerId];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const base = celPixels(baked, id);
    for (const [row, skin] of paletteVariants.entries()) {
      const tinted = compositeFrame(inputs, index, { variantId: skin.id, forExport: true });
      for (let i = 0; i < base.length; i += 4) {
        if (!base[i + 3]) continue;
        const key = readColor(base, i), color = readColor(tinted, i);
        if (key === color || authored.has(key)) continue;
        let colors = added.get(key);
        if (!colors) {
          // Do not turn a LUT-compatible palette into one that cannot be exported.
          if (palette.length + added.size >= 256) return baked;
          added.set(key, colors = new Map());
        }
        if (colors.has(row) && colors.get(row) !== color) return baked;
        colors.set(row, color);
      }
    }
  }
  if (!added.size) return baked;
  const other = { ...baked, layers: baked.layers.filter(layer => layer.id !== layerId) };
  if (usedKeys(projectColorSources(other), new Set(added.keys())).size) return baked;
  return {
    ...baked, palette: [...palette, ...Array.from(added.keys(), formatColor)],
    paletteVariants: paletteVariants.map((skin, row) => ({
      ...skin, colors: [...palette.map((hex, i) => skin.colors[i] ?? hex),
        ...Array.from(added, ([key, colors]) => formatColor(colors.get(row) ?? key))],
    })),
  };
}

export function removeUnusedColors(doc: PixelDocument): PixelDocument {
  const colors = doc.palette.map(parseColor);
  const variants = doc.paletteVariants.map(({ colors }) => colors.map(parseColor));
  const unused = new Set(colors);
  for (const variant of variants) for (const color of variant) unused.add(color);
  for (const pixels of projectColorSources(doc)) {
    if (unused.size === 0) break;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] !== 0) unused.delete(readColor(pixels, i));
    }
  }
  // A painted skin color also keeps its corresponding base slot and every other skin.
  const slots = colors.flatMap((color, i) =>
    unused.has(color) && variants.every((variant) => unused.has(variant[i] ?? color)) ? [] : [i]);
  return slots.length === colors.length ? doc : changeSlots(doc, slots);
}

function recolorBuffers(doc: PixelDocument, source: PackedRGBA32, target: PackedRGBA32, scope: RecolorScope) {
  const before = new Map<CelId, Pixels>();
  const after = new Map<CelId, Pixels>();
  const { ids, alphaLocked } = recolorTargets(doc, scope);
  const preserved = ((target & 0xffffff00) | (source & 255)) >>> 0;
  let lockedTarget: PackedRGBA32 | undefined;
  for (const id of ids) {
    const locked = alphaLocked.has(id);
    if (locked && !(source & 255)) continue;
    const original = celPixels(doc, id);
    const updated = replaceMatching(original, source, locked ? preserved : target);
    if (updated !== original) {
      if (locked && preserved !== target) lockedTarget = preserved;
      before.set(id, original);
      after.set(id, updated);
    }
  }
  return { before, after, lockedTarget };
}

/** The live picker previews the default skin. Avoid scanning other frames' pixels on every drag. */
export function recolorFramePreview(doc: PixelDocument, index: number, color: string, frameIndex: number): PixelDocument {
  const { after } = recolorBuffers(doc, parseColor(doc.palette[index]), parseColor(color), { kind: "frame", frameIndex });
  if (!after.size) return doc;
  const celStore = new Map(doc.celStore);
  for (const [id, pixels] of after) celStore.set(id, pixels);
  return { ...doc, celStore };
}

/** One history command changes the swatch and matching pixels. Each Linked Cel is changed once. */
export function liveRecolor(
  doc: PixelDocument, index: number, color: string, scope: RecolorScope = { kind: "project" },
): DocPatchCommand | null {
  const result = tryLiveRecolor(doc, index, color, scope);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryLiveRecolor(
  doc: PixelDocument, index: number, color: string, scope: RecolorScope = { kind: "project" },
): Result<DocPatchCommand | null> {
  const change = swatchChange(doc, index, color);
  if (!change.ok) return change;
  const { source, target } = change.value;
  if (source === target) return { ok: true, value: null };

  const palette = doc.palette.slice();
  palette[index] = formatColor(target);
  const { before, after, lockedTarget } = recolorBuffers(doc, source, target, scope);
  const patch: DocPatchCommand = {
    kind: "docPatch",
    before: { palette: doc.palette, celStore: before },
    after: { palette, celStore: after },
  };
  if (!doc.paletteVariants?.length) return { ok: true, value: patch };

  // Palette swaps are keyed by the first occurrence of the source RGBA, not by cel.
  // Keep that mapping for protected buffers, tiles and independent frames outside the edit.
  const bases = doc.palette.map(parseColor);
  const owner = bases.indexOf(source), destination = bases.indexOf(target);
  const keepSource = owner === index && !!(source & 255)
    && usedKeys(projectColorSources(doc, false, after), new Set([source])).has(source);
  // Alpha lock can produce a second exact RGBA key. Preserve its skin without
  // tinting a pre-existing off-palette color or overriding an authored slot.
  const extra = lockedTarget !== undefined && !bases.includes(lockedTarget) ? lockedTarget : undefined;
  const candidates = new Set<PackedRGBA32>();
  if (destination < 0 && (target & 255)) candidates.add(target);
  if (extra !== undefined) candidates.add(extra);
  const used = usedKeys(projectColorSources(doc), candidates);
  const reuse = keepSource && destination >= 0;
  if (reuse && extra === undefined) {
    patch.after.palette = doc.palette;
    return { ok: true, value: patch };
  }
  const nextPalette = keepSource ? doc.palette.slice() : palette;
  if (keepSource && !reuse) nextPalette.push(palette[index]);
  if (extra !== undefined) nextPalette.push(formatColor(extra));
  patch.after.palette = nextPalette;
  if (keepSource || used.has(target) || destination >= 0 || owner !== index || extra !== undefined) {
    patch.before.paletteVariants = doc.paletteVariants;
    patch.after.paletteVariants = doc.paletteVariants.map(variant => {
      const colors = doc.palette.map((base, i) => variant.colors[i] ?? base);
      const inherit = (key: PackedRGBA32) => used.has(key) ? formatColor(key) : variant.colors[owner] ?? formatColor(key);
      if (!reuse) colors[keepSource ? colors.length : index] = destination >= 0 ? colors[destination] : inherit(target);
      if (extra !== undefined) colors.push(inherit(extra));
      return { ...variant, colors };
    });
  }
  return { ok: true, value: patch };
}

export type PaletteExtraction = {
  source?: "frame" | "project";
  frameIndex?: number;
  variantId?: string | null;
  maxColors?: number;
  /** Keep mappings for hidden art and unused tiles when applying a frame palette to the project. */
  keepHiddenMappings?: boolean;
};

export function extractPalette(doc: PixelDocument, options: PaletteExtraction = {}): string[] {
  if (options.source !== "project") {
    const pixels = compositeFrame(doc, options.frameIndex ?? doc.activeFrame, { forExport: true, variantId: options.variantId });
    return extractPaletteFromPixels([pixels], options.maxColors);
  }
  return extractPaletteFromPixels(projectColorSources(doc), options.maxColors);
}

/** Carry over the original base/skin mapping, including several sources sharing a displayed color. */
export function applyExtractedPalette(doc: PixelDocument, options: PaletteExtraction): PixelDocument {
  const extracted = extractPalette(doc, options);
  const skin = options.source !== "project" ? doc.paletteVariants.find(v => v.id === options.variantId) : undefined;
  const byColor = new Map<PackedRGBA32, number[]>();
  const owners = new Map<PackedRGBA32, number>();
  doc.palette.forEach((hex, index) => {
    const base = parseColor(hex);
    if (owners.has(base)) return;
    owners.set(base, index);
    const displayed = parseColor(skin?.colors[index] ?? hex);
    const matches = byColor.get(displayed);
    if (matches) matches.push(index);
    else byColor.set(displayed, [index]);
  });
  // A composite color can itself be an existing, differently mapped source. Never insert
  // an identity swatch ahead of that source, even when its skin color was also extracted.
  const slots = Array.from(new Set(extracted.flatMap<number | string>(hex => {
    const key = parseColor(hex);
    return byColor.get(key) ?? [owners.get(key) ?? hex];
  })));
  const included = new Set(slots);
  const missing = new Set<PackedRGBA32>();
  for (const [base, index] of owners) {
    if (included.has(index)) continue;
    if (!(base & 255)) slots.push(index); // Transparent swatches never appear in a composite histogram.
    else if (doc.paletteVariants.some(v => parseColor(v.colors[index] ?? doc.palette[index]) !== base)) missing.add(base);
  }
  const visibleOnly = options.source !== "project" && !options.keepHiddenMappings;
  const used = usedKeys(projectColorSources(doc, visibleOnly), missing);
  for (const base of missing) if (used.has(base)) slots.push(owners.get(base)!);
  if (slots.length === doc.palette.length && slots.every((slot, i) => slot === i)) return doc;
  return changeSlots(doc, slots);
}

type ColorSample = { channels: Color; count: number };
const HISTOGRAM_BINS = 16 ** 4;

function gatherSamples(buffers: Iterable<ArrayLike<number>>, maxColors: number): Result<ColorSample[]> {
  const exact = new Map<PackedRGBA32, number>();
  let buckets: Float64Array | undefined;
  function accumulate(bins: Float64Array, color: PackedRGBA32, count: number): void {
    const r = color >>> 24;
    const g = (color >>> 16) & 255;
    const b = (color >>> 8) & 255;
    const a = color & 255;
    const bin = (((r & 240) << 8) | ((g & 240) << 4) | (b & 240) | (a >>> 4)) * 5;
    bins[bin] += r * count;
    bins[bin + 1] += g * count;
    bins[bin + 2] += b * count;
    bins[bin + 3] += a * count;
    bins[bin + 4] += count;
  }

  for (const pixels of buffers) {
    if (!Number.isSafeInteger(pixels?.length) || pixels.length < 0 || pixels.length % 4 !== 0) {
      return { ok: false, error: projectError("INVALID_INPUT", "提取调色板需要完整的 RGBA 像素。",
        "Palette extraction requires complete RGBA pixels.") };
    }
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] === 0) continue;
      const color = readColor(pixels, i);
      if (buckets) {
        accumulate(buckets, color, 1);
      } else {
        exact.set(color, (exact.get(color) ?? 0) + 1);
        // Large noisy images need bounded memory. Retain full counts and channel sums
        // per bucket so the subsequent median cut still weights every source pixel.
        if (maxColors <= 256 && exact.size > HISTOGRAM_BINS) {
          buckets = new Float64Array(HISTOGRAM_BINS * 5);
          for (const [sample, count] of exact) accumulate(buckets, sample, count);
          exact.clear();
        }
      }
    }
  }
  if (!buckets) return { ok: true, value: [...exact].map(([color, count]) => ({ channels: unpackRgba(color), count })) };

  const samples: ColorSample[] = [];
  for (let bin = 0; bin < buckets.length; bin += 5) {
    const count = buckets[bin + 4];
    if (count === 0) continue;
    samples.push({
      channels: [
        buckets[bin] / count, buckets[bin + 1] / count, buckets[bin + 2] / count, buckets[bin + 3] / count,
      ],
      count,
    });
  }
  return { ok: true, value: samples };
}

type ColorBox = { samples: ColorSample[]; range: number; channel: number; count: number };

function colorBox(samples: ColorSample[]): ColorBox {
  const low = [255, 255, 255, 255];
  const high = [0, 0, 0, 0];
  let count = 0;
  for (const sample of samples) {
    for (let c = 0; c < 4; c++) {
      low[c] = Math.min(low[c], sample.channels[c]);
      high[c] = Math.max(high[c], sample.channels[c]);
    }
    count += sample.count;
  }
  const span = high.map((max, c) => max - low[c]);
  const range = Math.max(...span);
  return { samples, count, channel: span.indexOf(range), range };
}

function colorCentroid({ samples, count }: ColorBox): PackedRGBA32 {
  const sum = [0, 0, 0, 0];
  for (const sample of samples) {
    for (let c = 0; c < 4; c++) sum[c] += sample.channels[c] * sample.count;
  }
  return packRgba(
    Math.round(sum[0] / count), Math.round(sum[1] / count),
    Math.round(sum[2] / count), Math.round(sum[3] / count),
  );
}

/** Visible RGBA values in encounter order, or weighted median cut if over the limit. */
export function extractPaletteFromPixels(buffers: Iterable<ArrayLike<number>>, maxColors = 256): string[] {
  const result = tryExtractPaletteFromPixels(buffers, maxColors);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryExtractPaletteFromPixels(buffers: Iterable<ArrayLike<number>>, maxColors = 256): Result<string[]> {
  if (!Number.isSafeInteger(maxColors) || maxColors < 1) return { ok: false, error: projectError("INVALID_INPUT",
    "目标色数须为正整数。", "The target number of colors must be a positive integer.") };
  const collected = gatherSamples(buffers, maxColors);
  if (!collected.ok) return collected;
  const samples = collected.value;
  if (samples.length <= maxColors) {
    return { ok: true, value: samples.map(({ channels: [r, g, b, a] }) =>
      formatColor(packRgba(Math.round(r), Math.round(g), Math.round(b), Math.round(a)))) };
  }
  const boxes = [colorBox(samples)];
  while (boxes.length < maxColors) {
    let splitIndex = -1;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      const best = boxes[splitIndex];
      if (box.samples.length > 1 && (!best || box.range > best.range
        || (box.range === best.range && box.count > best.count))) splitIndex = i;
    }
    if (splitIndex < 0) break;
    const { samples, channel, count } = boxes[splitIndex];
    samples.sort((a, b) => a.channels[channel] - b.channels[channel]);
    let midpoint = 0;
    let leftCount = 0;
    while (midpoint < samples.length - 1 && leftCount * 2 < count) {
      leftCount += samples[midpoint++].count;
    }
    boxes.splice(splitIndex, 1, colorBox(samples.slice(0, midpoint)), colorBox(samples.slice(midpoint)));
  }
  return { ok: true, value: [...new Set(boxes.map(colorCentroid))].map(formatColor) };
}
