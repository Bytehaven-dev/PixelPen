import { compositeFrame } from "../compositor";
import type { DocPatchCommand } from "../history";
import type { CelId, Color, LayerId, PixelDocument, Pixels } from "../types";
import { formatColor, packRgba, parseColor, readColor, unpackRgba, writeColor } from "./color";
import type { PackedRGBA32 } from "./color";

function checkIndex(index: number, length: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= length) throw new RangeError("调色板槽位无效。");
}

/** Reorder the base and each skin together. A null slot is newly inserted. */
function changeSlots(doc: PixelDocument, slots: readonly (number | null)[], extra = ""): PixelDocument {
  const palette = slots.map((index) => index === null ? extra : doc.palette[index]);
  const paletteVariants = doc.paletteVariants.map((variant) => ({
    ...variant,
    colors: slots.map((index, newIndex) => index === null ? extra : variant.colors[index] ?? palette[newIndex]),
  }));
  return { ...doc, palette, paletteVariants };
}

export function addPaletteColor(doc: PixelDocument, color: string, index = doc.palette.length): PixelDocument {
  checkIndex(index, doc.palette.length + 1);
  const slots: (number | null)[] = doc.palette.map((_, i) => i);
  slots.splice(index, 0, null);
  return changeSlots(doc, slots, formatColor(parseColor(color)));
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
  checkIndex(index, doc.palette.length);
  return changeSlots(doc, doc.palette.map((_, i) => i).filter((i) => i !== index));
}

export function reorderPaletteColor(doc: PixelDocument, from: number, to: number): PixelDocument {
  checkIndex(from, doc.palette.length);
  checkIndex(to, doc.palette.length);
  if (from === to) return doc;
  const slots = doc.palette.map((_, i) => i);
  slots.splice(from, 1);
  slots.splice(to, 0, from);
  return changeSlots(doc, slots);
}

export function setPaletteColor(doc: PixelDocument, index: number, color: string): PixelDocument {
  checkIndex(index, doc.palette.length);
  const palette = doc.palette.slice();
  palette[index] = formatColor(parseColor(color));
  return { ...doc, palette };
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
  return changeSlots(doc, sorted.map(({ index }) => index));
}

export type RecolorScope =
  | { kind: "project" }
  | { kind: "frame"; frameIndex: number }
  | { kind: "layer"; layerId: LayerId }
  | { kind: "cel"; layerId: LayerId; frameIndex: number };

function rasterCelIds(doc: PixelDocument, scope: RecolorScope): Set<CelId> {
  const layers = doc.layers.filter((layer) =>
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

export function countPaletteColorPixels(
  doc: PixelDocument,
  index: number,
  scope: RecolorScope = { kind: "project" },
): number {
  if (!Number.isInteger(index) || index < 0 || index >= doc.palette.length) return 0;
  const source = parseColor(doc.palette[index]);
  let count = 0;
  for (const id of rasterCelIds(doc, scope)) {
    const pixels = doc.celStore.get(id);
    if (!pixels) continue;
    for (let i = 0; i < pixels.length; i += 4) {
      if (readColor(pixels, i) === source) count++;
    }
  }
  return count;
}

export function recolorPixelsPreview(pixels: Pixels, sourceHex: string, targetHex: string): Pixels {
  const source = parseColor(sourceHex);
  const target = parseColor(targetHex);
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
  if (!pixels) throw new RangeError("图层 Cel 像素缺失。");
  return pixels;
}

export function removeUnusedColors(doc: PixelDocument): PixelDocument {
  const colors = doc.palette.map(parseColor);
  const unused = new Set(colors);
  for (const id of rasterCelIds(doc, { kind: "project" })) {
    if (unused.size === 0) break;
    const pixels = celPixels(doc, id);
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] !== 0) unused.delete(readColor(pixels, i));
    }
  }
  const slots = colors.flatMap((color, i) => unused.has(color) ? [] : [i]);
  return slots.length === colors.length ? doc : changeSlots(doc, slots);
}

/** One history command changes the swatch and matching pixels. Each Linked Cel is changed once. */
export function liveRecolor(
  doc: PixelDocument, index: number, color: string, scope: RecolorScope = { kind: "project" },
): DocPatchCommand | null {
  checkIndex(index, doc.palette.length);
  const source = parseColor(doc.palette[index]);
  const target = parseColor(color);
  if (source === target) return null;

  const palette = doc.palette.slice();
  palette[index] = formatColor(target);
  const before = new Map<CelId, Pixels>();
  const after = new Map<CelId, Pixels>();
  for (const id of rasterCelIds(doc, scope)) {
    const original = celPixels(doc, id);
    let updated: Pixels | undefined;
    for (let i = 0; i < original.length; i += 4) {
      if (readColor(original, i) !== source) continue;
      updated ??= original.slice();
      writeColor(updated, i, target);
    }
    if (updated) {
      before.set(id, original);
      after.set(id, updated);
    }
  }
  return {
    kind: "docPatch",
    before: { palette: doc.palette, celStore: before },
    after: { palette, celStore: after },
  };
}

export type PaletteExtraction = {
  source?: "frame" | "project";
  frameIndex?: number;
  maxColors?: number;
};

export function extractPalette(doc: PixelDocument, options: PaletteExtraction = {}): string[] {
  if (options.source !== "project") {
    const pixels = compositeFrame(doc, options.frameIndex ?? doc.activeFrame, { forExport: true });
    return extractPaletteFromPixels([pixels], options.maxColors);
  }
  const buffers = [...rasterCelIds(doc, { kind: "project" })].map((id) => celPixels(doc, id));
  return extractPaletteFromPixels(buffers, options.maxColors);
}

type ColorSample = { channels: Color; count: number };
const HISTOGRAM_BINS = 16 ** 4;

function gatherSamples(buffers: Iterable<ArrayLike<number>>, maxColors: number): ColorSample[] {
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
    if (pixels.length % 4 !== 0) throw new RangeError("提取调色板需要完整的 RGBA 像素。");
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
  if (!buckets) return [...exact].map(([color, count]) => ({ channels: unpackRgba(color), count }));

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
  return samples;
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
  if (!Number.isSafeInteger(maxColors) || maxColors < 1) throw new RangeError("目标色数须为正整数。");
  const samples = gatherSamples(buffers, maxColors);
  if (samples.length <= maxColors) {
    return samples.map(({ channels: [r, g, b, a] }) =>
      formatColor(packRgba(Math.round(r), Math.round(g), Math.round(b), Math.round(a))));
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
  return [...new Set(boxes.map(colorCentroid))].map(formatColor);
}
