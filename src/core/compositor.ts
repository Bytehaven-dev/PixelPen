import type { BlendMode, Color, Layer, LayerId, LiveLayerFx, PixelDocument, Pixels, Rect } from "./types";
import type { Result } from "./errors";
import { intersectRects } from "./drawing/geometry";
import { pixelWords } from "./drawing/pixels";
import { topVisibleLayer } from "./layers/tree";
import { layersForFrame } from "./layers/frameOrder";
import { packRgba, tryParseColor, unpackRgba, writeColor } from "./palette/color";
import { projectRangeError, projectError } from "./projectErrors";
import type { PackedRGBA32, RgbaImage } from "./palette/color";
import { buildPaletteSwap, findPaletteVariant } from "./palette/swap";
import { getTilemapContext, rasterizeTilemap } from "./tiles/tilemap";

const CHANNEL_UNIT = 4096;
const ALPHA_UNIT = 255 * 100;
const MAX_CHANNEL = 255 * CHANNEL_UNIT;
const MAX_LUMA = 255 * 100;
const EMPTY_TILE_PIXELS = new Map<string, Pixels>();

type SeparableMode = Exclude<BlendMode, "color" | "luminosity">;

function roundDiv(numerator: number, denominator: number): number {
  return Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
}

const SOFT_LIGHT_CURVE = Array.from({ length: 256 }, (_, d) => {
  if (d <= 63) {
    return roundDiv(4 * d * (4 * d * d + 255 * (255 - 3 * d)) * CHANNEL_UNIT, 255 * 255);
  }
  const square = d * 255 * CHANNEL_UNIT * CHANNEL_UNIT;
  const floor = Math.floor(Math.sqrt(square));
  return square > floor * (floor + 1) ? floor + 1 : floor;
});

// W3C Compositing and Blending §10.1, with Add defined as min(255, d + s).
// Blend colors are RGBA8 channel values with 12 fractional bits.
function blendChannel(d: number, s: number, mode: SeparableMode): number {
  switch (mode) {
    case "normal": return s * CHANNEL_UNIT;
    case "multiply": return roundDiv(d * s * CHANNEL_UNIT, 255);
    case "screen": return roundDiv((255 * 255 - (255 - d) * (255 - s)) * CHANNEL_UNIT, 255);
    case "overlay":
      return d <= 127
        ? roundDiv(2 * d * s * CHANNEL_UNIT, 255)
        : roundDiv((255 * 255 - 2 * (255 - d) * (255 - s)) * CHANNEL_UNIT, 255);
    case "add": return Math.min(255, d + s) * CHANNEL_UNIT;
    case "darken": return Math.min(d, s) * CHANNEL_UNIT;
    case "lighten": return Math.max(d, s) * CHANNEL_UNIT;
    case "softLight":
      if (s <= 127) {
        const numerator = d * (255 * 255 - (255 - 2 * s) * (255 - d));
        return roundDiv(numerator * CHANNEL_UNIT, 255 * 255);
      }
      const base = d * CHANNEL_UNIT;
      return base + roundDiv((2 * s - 255) * (SOFT_LIGHT_CURVE[d] - base), 255);
    case "colorDodge":
      if (d === 0) return 0;
      return s === 255 ? MAX_CHANNEL : Math.min(MAX_CHANNEL, roundDiv(d * MAX_CHANNEL, 255 - s));
    case "colorBurn":
      if (d === 255) return MAX_CHANNEL;
      // PixelPen's format rounds the complement to a byte before converting to Q12.
      return s === 0 ? 0 : (255 - Math.min(255, roundDiv((255 - d) * 255, s))) * CHANNEL_UNIT;
  }
}

function lum100(r: number, g: number, b: number): number {
  return 30 * r + 59 * g + 11 * b;
}

// W3C SetLum and ClipColor. Keep luma in hundredths of a byte until the final Q12 rounding.
// Reusable out-tuple avoids per-pixel array & closure allocations in color/luminosity modes.
const lumOut: [number, number, number] = [0, 0, 0];
function setLumInto(r: number, g: number, b: number, target: number): [number, number, number] {
  const original = lum100(r, g, b);
  const delta = target - original;
  const low = Math.min(r, g, b) * 100 + delta;
  const high = Math.max(r, g, b) * 100 + delta;
  let numerator = 1;
  let denominator = 1;
  if (low < 0) {
    numerator = target;
    denominator = target - low;
  } else if (high > MAX_LUMA) {
    numerator = MAX_LUMA - target;
    denominator = high - target;
  }
  const base = target * denominator;
  const denom100 = 100 * denominator;
  lumOut[0] = roundDiv((base + (100 * r - original) * numerator) * CHANNEL_UNIT, denom100);
  lumOut[1] = roundDiv((base + (100 * g - original) * numerator) * CHANNEL_UNIT, denom100);
  lumOut[2] = roundDiv((base + (100 * b - original) * numerator) * CHANNEL_UNIT, denom100);
  return lumOut;
}

function percent(opacity: number): number {
  if (!Number.isFinite(opacity)) throw projectError("INVALID_INPUT", "不透明度须为 0 到 100 的百分比。", "Opacity must be a percentage from 0 to 100.");
  return Math.min(100, Math.max(0, Math.round(opacity)));
}

function blendAt(
  dst: Pixels, offset: number, r: number, g: number, b: number, a: number, opacity: number, mode: BlendMode,
): void {
  const strength = a * opacity;
  if (strength === 0) return;
  const da = dst[offset + 3];
  if (da === 0 || (mode === "normal" && strength === ALPHA_UNIT)) {
    dst[offset] = r;
    dst[offset + 1] = g;
    dst[offset + 2] = b;
    dst[offset + 3] = roundDiv(strength, 100);
    return;
  }

  if (mode === "normal") {
    // Source-only and overlap both use the source RGB. Their sum and Q12 cancel exactly.
    const source = strength * 255;
    const destination = (ALPHA_UNIT - strength) * da;
    const total = source + destination;
    dst[offset] = roundDiv(source * r + destination * dst[offset], total);
    dst[offset + 1] = roundDiv(source * g + destination * dst[offset + 1], total);
    dst[offset + 2] = roundDiv(source * b + destination * dst[offset + 2], total);
    dst[offset + 3] = roundDiv(total, ALPHA_UNIT);
    return;
  }

  // Effective source alpha is strength/25500. Keep all weights as integers.
  // The terms correspond to source-only, overlap, and the uncovered destination.
  // Round the divided RGB and alpha to bytes, ties up. A transparent backdrop
  // selects the source RGB even in Multiply (there is zero overlap).
  // Intermediates including the final division numerator are below 2^43.
  const sourceOnly = strength * (255 - da);
  const overlap = strength * da;
  const destinationOnly = (ALPHA_UNIT - strength) * da;
  const total = sourceOnly + overlap + destinationOnly;
  const fixedColor = mode === "color" ? setLumInto(r, g, b, lum100(dst[offset], dst[offset + 1], dst[offset + 2]))
    : mode === "luminosity" ? setLumInto(dst[offset], dst[offset + 1], dst[offset + 2], lum100(r, g, b)) : undefined;
  for (let channel = 0; channel < 3; channel++) {
    const s = channel === 0 ? r : channel === 1 ? g : b;
    const d = dst[offset + channel];
    const blended = mode === "color" || mode === "luminosity" ? fixedColor![channel] : blendChannel(d, s, mode);
    const mixed = sourceOnly * s * CHANNEL_UNIT
      + overlap * blended
      + destinationOnly * d * CHANNEL_UNIT;
    dst[offset + channel] = roundDiv(mixed, total * CHANNEL_UNIT);
  }
  dst[offset + 3] = roundDiv(total, ALPHA_UNIT);
}

/** Straight RGBA8, with the source over the destination. */
export function blendPixel(dst: Color, src: Color, opacity: number, mode: BlendMode): Color {
  const pixels = Uint8ClampedArray.from(dst);
  blendAt(pixels, 0, src[0], src[1], src[2], src[3], percent(opacity), mode);
  return [pixels[0], pixels[1], pixels[2], pixels[3]];
}

/** Composite equally sized RGBA8 buffers in place. A swap applies before blending. */
export function blendPixels(
  dst: Pixels, src: ArrayLike<number>, opacity: number, mode: BlendMode,
  swap?: ReadonlyMap<PackedRGBA32, PackedRGBA32>,
): void {
  if (dst.length !== src.length || dst.length % 4 !== 0) {
    throw projectRangeError("INTERNAL", "合成的像素尺寸不一致。", "Mismatched pixel dimensions during blending.");
  }
  blendView(dst, { pixels: src, start: 0, stride: src.length, swap }, src.length, percent(opacity), mode);
}

type PixelView = {
  pixels: ArrayLike<number>;
  start: number;
  stride: number;
  swap?: ReadonlyMap<PackedRGBA32, PackedRGBA32>;
};

const lowByteFirst = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Process R/B in parallel using two 16-bit lanes. Each sum is at most 255².
 * (x+128 + ((x+128) >> 8)) >> 8 exactly rounds x/255 in that range. */
function normalWords(dst: Pixels, src: Pixels, start: number, stride: number, rowBytes: number) {
  const dest = pixelWords(dst), source = pixelWords(src);
  const width = rowBytes >>> 2, step = stride >>> 2;
  let previous = -1, background = -1, result = 0;
  for (let row = 0, offset = start >>> 2; row < dest.length; row += width, offset += step) {
    for (let j = row, k = offset; j < row + width; j++, k++) {
      const s = source[k], a = s >>> 24;
      if (!a) continue;
      if (a === 255) { dest[j] = s; continue; }
      const d = dest[j];
      if (s === previous && d === background) {
        // Long flat runs occur in sprites and silhouettes. Only batch writes
        // after comparing both inputs, and never read across a cropped row.
        let end = j + 1;
        while (end < row + width && source[k + end - j] === s && dest[end] === d) end++;
        if (end - j >= 16) dest.fill(result, j, end);
        else for (let n = j; n < end; n++) dest[n] = result;
        k += end - j - 1;
        j = end - 1;
        continue;
      }
      const da = d >>> 24;
      if (da === 255) {
        const inv = 255 - a;
        const rb = (s & 0xff00ff) * a + (d & 0xff00ff) * inv + 0x800080;
        const g = ((s >>> 8) & 255) * a + ((d >>> 8) & 255) * inv + 128;
        result = 0xff000000 | (((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff)
          | ((g + (g >>> 8)) & 0xff00);
        dest[j] = result;
      } else if (da === 0) {
        dest[j] = result = s;
      } else {
        blendAt(dst, j * 4, s & 255, (s >>> 8) & 255, (s >>> 16) & 255, a, 100, "normal");
        result = dest[j];
      }
      previous = s; background = d;
    }
  }
}

function normalWordsOpacity(dst: Pixels, src: Pixels, start: number, stride: number, rowBytes: number, opacity: number) {
  const dest = pixelWords(dst), source = pixelWords(src);
  const width = rowBytes >>> 2, step = stride >>> 2;
  let previous = -1, background = -1, result = 0;
  for (let row = 0, offset = start >>> 2; row < dest.length; row += width, offset += step) {
    for (let j = row, k = offset; j < row + width; j++, k++) {
      const s = source[k], a = s >>> 24;
      if (!a) continue;
      const d = dest[j];
      if (s === previous && d === background) {
        let end = j + 1;
        while (end < row + width && source[k + end - j] === s && dest[end] === d) end++;
        if (end - j >= 16) dest.fill(result, j, end);
        else for (let n = j; n < end; n++) dest[n] = result;
        k += end - j - 1;
        j = end - 1;
        continue;
      }
      const da = d >>> 24;
      const strength = a * opacity;
      if (da === 0) {
        result = (s & 0x00ffffff) | (roundDiv(strength, 100) << 24);
        dest[j] = result;
      } else if (da === 255) {
        const inv = ALPHA_UNIT - strength;
        const r = roundDiv(strength * (s & 255) + inv * (d & 255), ALPHA_UNIT);
        const g = roundDiv(strength * ((s >>> 8) & 255) + inv * ((d >>> 8) & 255), ALPHA_UNIT);
        const b = roundDiv(strength * ((s >>> 16) & 255) + inv * ((d >>> 16) & 255), ALPHA_UNIT);
        result = 0xff000000 | r | (g << 8) | (b << 16);
        dest[j] = result;
      } else {
        blendAt(dst, j * 4, s & 255, (s >>> 8) & 255, (s >>> 16) & 255, a, opacity, "normal");
        result = dest[j];
      }
      previous = s; background = d;
    }
  }
}

function blendView(
  dst: Pixels, { pixels, start, stride, swap }: PixelView, rowBytes: number,
  opacity: number, mode: BlendMode, mask?: Uint8Array,
): void {
  if (opacity === 0 || rowBytes === 0) return;
  if (mode === "normal" && !swap && !mask) {
    if (lowByteFirst && pixels instanceof Uint8ClampedArray &&
        ((dst.byteOffset | pixels.byteOffset | start | stride | rowBytes) & 3) === 0) {
      if (opacity === 100) normalWords(dst, pixels as Pixels, start, stride, rowBytes);
      else normalWordsOpacity(dst, pixels as Pixels, start, stride, rowBytes, opacity);
      return;
    }
    if (opacity === 100) {
      // Normal over an opaque backdrop is a byte interpolation with denominator 255.
      for (let row = 0; row < dst.length; row += rowBytes, start += stride) {
        for (let to = row, from = start; to < row + rowBytes; to += 4, from += 4) {
          const a = pixels[from + 3];
          if (a === 0) continue;
          const r = pixels[from];
          const g = pixels[from + 1];
          const b = pixels[from + 2];
          if (a === 255) {
            dst[to] = r;
            dst[to + 1] = g;
            dst[to + 2] = b;
            dst[to + 3] = 255;
          } else if (dst[to + 3] === 255) {
            const remaining = 255 - a;
            dst[to] = roundDiv(a * r + remaining * dst[to], 255);
            dst[to + 1] = roundDiv(a * g + remaining * dst[to + 1], 255);
            dst[to + 2] = roundDiv(a * b + remaining * dst[to + 2], 255);
          } else {
            blendAt(dst, to, r, g, b, a, opacity, mode);
          }
        }
      }
      return;
    }
  }
  for (let row = 0; row < dst.length; row += rowBytes, start += stride) {
    for (let to = row, from = start; to < row + rowBytes; to += 4, from += 4) {
      const matte = mask ? mask[to >>> 2] : 255;
      let a = pixels[from + 3];
      if (a === 0 || matte === 0) continue;
      let r = pixels[from];
      let g = pixels[from + 1];
      let b = pixels[from + 2];
      const mapped = swap?.get(packRgba(r, g, b, a));
      if (mapped !== undefined) {
        r = mapped >>> 24;
        g = (mapped >>> 16) & 255;
        b = (mapped >>> 8) & 255;
        a = mapped & 255;
      }
      if (matte !== 255) a = roundDiv(a * matte, 255);
      blendAt(dst, to, r, g, b, a, opacity, mode);
    }
  }
}

function applyOutline(
  pixels: Pixels, width: number, height: number, fx: Extract<LiveLayerFx, { kind: "outline" }>, color: Color,
): Pixels {
  const output = pixels.slice();
  const adaptive = fx.mode === "selOut";
  const radius = fx.thickness;
  const neighbors: [number, number][] = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (fx.connectivity === 8 || Math.abs(dx) + Math.abs(dy) <= radius) neighbors.push([dx, dy]);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (fx.inner !== (pixels[at + 3] > 0)) continue;
      let edge = false;
      let strength = 0;
      let count = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (const [dx, dy] of neighbors) {
        const nx = x + dx;
        const ny = y + dy;
        const sample = (ny * width + nx) * 4;
        const alpha = nx >= 0 && nx < width && ny >= 0 && ny < height ? pixels[sample + 3] : 0;
        if (alpha === 0) {
          edge = true;
          if (fx.inner && !adaptive) break;
          continue;
        }
        strength = Math.max(strength, alpha);
        if (adaptive) {
          red += pixels[sample];
          green += pixels[sample + 1];
          blue += pixels[sample + 2];
          count++;
        }
      }
      if (fx.inner ? !edge : strength === 0) continue;

      let [r, g, b, a] = color;
      if (adaptive) {
        const avgR = roundDiv(red, count);
        const avgG = roundDiv(green, count);
        const avgB = roundDiv(blue, count);
        // Darken the mean and move one eighth of red and green into blue.
        r = roundDiv(5 * avgR, 8);
        g = roundDiv(5 * avgG, 8);
        b = roundDiv(5 * avgB + avgR + avgG, 8);
        a = 255;
      }
      if (fx.inner) {
        output[at] = roundDiv(pixels[at] * (255 - a) + r * a, 255);
        output[at + 1] = roundDiv(pixels[at + 1] * (255 - a) + g * a, 255);
        output[at + 2] = roundDiv(pixels[at + 2] * (255 - a) + b * a, 255);
      } else {
        const alpha = roundDiv(strength * a, 255);
        if (alpha > 0) writeColor(output, at, packRgba(r, g, b, alpha));
      }
    }
  }
  return output;
}

function applyShadow(
  pixels: Pixels, width: number, height: number, dx: number, dy: number, color: Color, opacity: number,
): Pixels {
  const [r, g, b, a] = color;
  if (a === 0 || opacity === 0) return pixels;
  const output = new Uint8ClampedArray(pixels.length);
  for (let y = Math.max(0, -dy); y < Math.min(height, height - dy); y++) {
    for (let x = Math.max(0, -dx); x < Math.min(width, width - dx); x++) {
      const alpha = roundDiv(pixels[(y * width + x) * 4 + 3] * a * opacity, ALPHA_UNIT);
      if (alpha > 0) writeColor(output, ((y + dy) * width + x + dx) * 4, packRgba(r, g, b, alpha));
    }
  }
  blendPixels(output, pixels, 100, "normal");
  return output;
}

function applyColorOverlay(pixels: Pixels, color: Color, opacity: number): Pixels {
  if (opacity === 0) return pixels;
  const output = pixels.slice();
  for (let at = 0; at < pixels.length; at += 4) {
    if (pixels[at + 3] === 0) continue;
    for (let channel = 0; channel < 3; channel++) {
      output[at + channel] = roundDiv(pixels[at + channel] * (100 - opacity) + color[channel] * opacity, 100);
    }
  }
  return output;
}

/** Apply enabled effects in list order without changing the input image. */
export function applyLayerLiveFx(image: RgbaImage, fxList: readonly LiveLayerFx[]): RgbaImage {
  const { width, height } = image;
  let { pixels } = image;
  for (const fx of fxList) {
    if (!fx.enabled) continue;
    const text = fx.color;
    const packed = typeof text === "string" ? tryParseColor(text) : undefined;
    if (packed === undefined) continue;
    const color = unpackRgba(packed);
    switch (fx.kind) {
      case "outline": pixels = applyOutline(pixels, width, height, fx, color); break;
      case "dropShadow":
        pixels = applyShadow(pixels, width, height, fx.offsetX, fx.offsetY, color, percent(fx.opacity));
        break;
      case "colorOverlay": pixels = applyColorOverlay(pixels, color, percent(fx.opacity)); break;
    }
  }
  return { width, height, pixels };
}

export type CompositeDraft = {
  layerId: LayerId;
  /** A whole replacement buffer. Null previews an empty Cel. */
  pixels: Pixels | null;
  /** Omit to use the frame passed to compositeFrame. */
  frameIndex?: number;
};

export type CompositeFrameOptions = {
  variantId?: string | null;
  draft?: CompositeDraft;
  forExport?: boolean;
  /** Decoded reference images, keyed by the persisted image path. */
  referenceImages?: ReadonlyMap<string, RgbaImage>;
  /** Select one top-level layer, including its attached clipping stack. */
  rootLayerId?: LayerId;
};

type RasterView = PixelView & { pixels: Pixels };

type ClipCheckpoint = {
  prefix: Pixels;
  matte: Uint8Array;
  firstDynamicClip: number;
};

type StrokeRenderPlan = {
  children: ReturnType<typeof layersForFrame>;
  changedLayers: ReadonlySet<LayerId>;
  affected: ReadonlySet<LayerId>;
  firstRoot: number;
  swap?: ReadonlyMap<PackedRGBA32, PackedRGBA32>;
  rootPrefix?: Pixels;
  clipPrefixes: Map<LayerId, ClipCheckpoint>;
  staticSources: Map<LayerId, Pixels>;
  cacheBytes: number;
};

type StrokeRender = { plan: StrokeRenderPlan } & (
  { capture: true } | { capture: false; replacement: Pixels | null }
);

function referencePixels(bounds: Rect, ref: NonNullable<Layer["refImage"]>, image: RgbaImage): Pixels {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height)
    || image.width < 1 || image.height < 1 || image.pixels.length !== image.width * image.height * 4) {
    throw projectError("INTERNAL", "参考图像素尺寸无效，请重新载入参考图。", "Invalid reference image dimensions. Reload the reference image.");
  }
  const pixels = new Uint8ClampedArray(bounds.w * bounds.h * 4);
  const startX = Math.max(bounds.x, Math.ceil(ref.x - 0.5));
  const startY = Math.max(bounds.y, Math.ceil(ref.y - 0.5));
  const endX = Math.min(bounds.x + bounds.w, Math.ceil(ref.x + image.width * ref.scale - 0.5));
  const endY = Math.min(bounds.y + bounds.h, Math.ceil(ref.y + image.height * ref.scale - 0.5));
  for (let y = startY; y < endY; y++) {
    const imageY = Math.min(image.height - 1, Math.floor((y + 0.5 - ref.y) / ref.scale));
    for (let x = startX; x < endX; x++) {
      const imageX = Math.min(image.width - 1, Math.floor((x + 0.5 - ref.x) / ref.scale));
      const from = (imageY * image.width + imageX) * 4;
      const to = ((y - bounds.y) * bounds.w + x - bounds.x) * 4;
      pixels[to] = image.pixels[from];
      pixels[to + 1] = image.pixels[from + 1];
      pixels[to + 2] = image.pixels[from + 2];
      pixels[to + 3] = image.pixels[from + 3];
    }
  }
  return pixels;
}

function compactView(view: RasterView, rowBytes: number, height: number): Pixels {
  const length = rowBytes * height;
  if (!view.swap && view.start === 0 && view.stride === rowBytes && view.pixels.length === length) {
    return view.pixels;
  }
  const pixels = new Uint8ClampedArray(length);
  for (let to = 0, from = view.start; to < length; to += rowBytes, from += view.stride) {
    pixels.set(view.pixels.subarray(from, from + rowBytes), to);
  }
  if (view.swap) {
    for (let at = 0; at < pixels.length; at += 4) {
      const alpha = pixels[at + 3];
      if (alpha === 0) continue;
      const color = view.swap.get(packRgba(pixels[at], pixels[at + 1], pixels[at + 2], alpha));
      if (color !== undefined) writeColor(pixels, at, color);
    }
  }
  return pixels;
}

function hasLiveFx(layer: Layer): boolean {
  return layer.liveFx?.some(({ enabled }) => enabled) ?? false;
}

function layerOpacity(layer: Layer): number {
  const opacity = percent(layer.opacity);
  return layer.kind === "reference" && layer.refImage
    ? roundDiv(opacity * percent(layer.refImage.opacity), 100) : opacity;
}

function colorSwap(doc: PixelDocument, variantId?: string | null): ReadonlyMap<PackedRGBA32, PackedRGBA32> | undefined {
  const variant = findPaletteVariant(doc, variantId);
  return variant && buildPaletteSwap(doc.palette, variant);
}

function frameAt(doc: PixelDocument, frameIndex: number) {
  const frame = doc.frames[frameIndex];
  if (!frame) throw projectError("INTERNAL", "帧索引无效，请重新选择帧。", "Invalid frame index. Select the frame again.");
  if (!frame.cels) throw projectError("CORRUPT_PROJECT", "帧的图层数据缺失。", "Missing layer data for the frame.");
  return frame;
}

/** An unpainted layer has no entry. A referenced plane must exist even on a hidden layer. */
export function rasterPixels(doc: PixelDocument, cels: Record<string, string>, layerId: LayerId): Pixels | null {
  if (!Object.hasOwn(cels, layerId)) return null;
  const pixels = doc.celStore?.get(cels[layerId]);
  if (!pixels || pixels.length !== doc.width * doc.height * 4) {
    throw projectError("CORRUPT_PROJECT", "图层像素缺失或尺寸不符。", "Layer pixels are missing or have incorrect dimensions.");
  }
  return pixels;
}

function renderBounds(
  doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions, bounds: Rect,
  children = layersForFrame(doc.layers, frameIndex),
  stroke?: StrokeRender,
): Pixels {
  const frame = frameAt(doc, frameIndex);
  const { cels } = frame;
  const rowBytes = bounds.w * 4;
  const output = new Uint8ClampedArray(rowBytes * bounds.h);
  const full = canvasBounds(doc);
  const plan = stroke?.plan;
  const swap = plan ? plan.swap : colorSwap(doc, options.variantId);
  const draft = options.draft?.frameIndex === undefined || options.draft.frameIndex === frameIndex
    ? options.draft : undefined;
  let withinStroke = false;

  function packed(pixels: Pixels, colors?: typeof swap): RasterView {
    return { pixels, start: 0, stride: rowBytes, swap: colors };
  }

  function viewOf(pixels: Pixels, colors?: typeof swap): RasterView {
    return { pixels, start: (bounds.y * doc.width + bounds.x) * 4, stride: doc.width * 4, swap: colors };
  }

  function rasterInput(layer: Layer): Pixels | null {
    if (stroke?.capture === false && stroke.plan.changedLayers.has(layer.id)) return stroke.replacement;
    if (draft?.layerId === layer.id) return draft.pixels;
    return rasterPixels(doc, cels, layer.id);
  }

  function layerSource(layer: Layer): RasterView | undefined {
    const cached = withinStroke && plan?.staticSources.get(layer.id);
    if (cached) return viewOf(cached);
    let view: RasterView;
    switch (layer.kind) {
      case "group": {
        const nested = children.get(layer.id);
        if (!nested?.length) return;
        const pixels = new Uint8ClampedArray(output.length);
        renderChildren(layer, pixels);
        view = packed(pixels);
        break;
      }
      case "reference": {
        const ref = layer.refImage;
        const image = !options.forExport && ref && options.referenceImages?.get(ref.path);
        if (!image || !ref) return;
        view = packed(referencePixels(bounds, ref, image));
        break;
      }
      case "tilemap": {
        if (!Object.hasOwn(cels, layer.id)) return;
        const grid = getTilemapContext(doc, layer.id, frameIndex);
        if (!grid) throw projectError("CORRUPT_PROJECT", "瓦片图层的瓦片库无效。", "Invalid tileset for the tilemap layer.");
        const pixels = rasterizeTilemap(grid, doc.width, doc.height, grid.tileset, doc.tilePixelStore ?? EMPTY_TILE_PIXELS, bounds);
        view = packed(pixels, swap);
        break;
      }
      case "raster": {
        const pixels = rasterInput(layer);
        if (pixels === null) return;
        if (pixels.length !== doc.width * doc.height * 4) {
          throw projectError("INTERNAL", "预览像素尺寸与画布不符。", "Preview dimensions do not match the canvas.");
        }
        view = viewOf(pixels, swap);
        break;
      }
    }
    // A zero-strength effect can return the original Cel. The prefetch worker
    // transfers static sources, so it must never include that shared buffer.
    const celBuffer = layer.kind === "raster" ? view.pixels.buffer : undefined;
    if (hasLiveFx(layer)) {
      const image = { width: bounds.w, height: bounds.h, pixels: compactView(view, rowBytes, bounds.h) };
      view = packed(applyLayerLiveFx(image, layer.liveFx!).pixels);
    }
    if (stroke?.capture && withinStroke && !stroke.plan.affected.has(layer.id)
      && view.pixels.buffer !== celBuffer && stroke.plan.cacheBytes >= output.length) {
      stroke.plan.staticSources.set(layer.id, view.swap ? compactView(view, rowBytes, bounds.h) : view.pixels);
      stroke.plan.cacheBytes -= output.length;
    }
    return view;
  }

  function renderChildren(group: Layer, target: Pixels): void {
    const siblings = children.get(group.id) ?? [];
    if (group.groupMode === "slot") {
      const selected = topVisibleLayer(siblings);
      if (selected) renderStack([selected], target);
    } else {
      renderStack(siblings, target);
    }
  }

  function renderStack(siblings: readonly Layer[], target: Pixels, only?: LayerId, first = 0, atRoot = false): void {
    for (let index = first; index < siblings.length;) {
      if (atRoot && plan && index === plan.firstRoot) {
        withinStroke = true;
        if (stroke?.capture && index > 0) plan.rootPrefix = target.slice();
      }
      const base = siblings[index++];
      if (base.clippingMask) continue; // An orphan never attaches across a parent or root boundary.
      const firstClip = index;
      while (siblings[index]?.clippingMask) index++;
      if ((only !== undefined && base.id !== only) || !base.visible || base.opacity === 0) continue;
      const opacity = layerOpacity(base);
      if (opacity === 0) continue;
      const clips = firstClip === index || base.kind === "reference" ? undefined : siblings.slice(firstClip, index)
        .filter((layer) => layer.visible && layer.opacity > 0 && layer.kind !== "reference");
      if (base.kind === "group" && opacity === 100 && base.blendMode === "normal"
        && !hasLiveFx(base) && !clips?.length) {
        renderChildren(base, target);
        continue;
      }
      if (!clips?.length) {
        const source = layerSource(base);
        if (source) blendView(target, source, rowBytes, opacity, base.blendMode);
        continue;
      }
      const buffer = new Uint8ClampedArray(target.length);
      const mask = new Uint8Array(buffer.length / 4);
      const saved = withinStroke && plan?.clipPrefixes.get(base.id);
      if (saved) {
        copyRect(saved.prefix, full, buffer, bounds, bounds);
        for (let row = 0; row < bounds.h; row++) {
          const read = (bounds.y + row) * doc.width + bounds.x;
          mask.set(saved.matte.subarray(read, read + bounds.w), row * bounds.w);
        }
      } else {
        const source = layerSource(base);
        if (!source) continue;
        blendView(buffer, source, rowBytes, opacity, "normal");
        for (let at = 0; at < mask.length; at++) mask[at] = buffer[at * 4 + 3];
      }
      const firstDynamicClip = stroke?.capture && withinStroke && !stroke.plan.affected.has(base.id)
        ? clips.findIndex((clip) => stroke.plan.affected.has(clip.id)) : -1;
      for (let idx = saved ? saved.firstDynamicClip : 0; idx < clips.length; idx++) {
        if (stroke?.capture && idx === firstDynamicClip && stroke.plan.cacheBytes >= buffer.length + mask.length) {
          stroke.plan.clipPrefixes.set(base.id, { prefix: buffer.slice(), matte: mask, firstDynamicClip });
          stroke.plan.cacheBytes -= buffer.length + mask.length;
        }
        const clip = clips[idx];
        const pixels = layerSource(clip);
        if (pixels) blendView(buffer, pixels, rowBytes, layerOpacity(clip), clip.blendMode, mask);
      }
      blendView(target, packed(buffer), rowBytes, 100, base.blendMode);
    }
  }

  const roots = children.get(null) ?? [];
  if (options.rootLayerId !== undefined && !roots.some((layer) => layer.id === options.rootLayerId)) {
    throw projectError("INVALID_INPUT", "导出目标须为顶层图层或图层组。", "Choose a top-level layer or group to export.");
  }

  if (stroke?.capture === false) {
    if (stroke.plan.rootPrefix) copyRect(stroke.plan.rootPrefix, full, output, bounds, bounds);
    renderStack(roots, output, options.rootLayerId, stroke.plan.firstRoot, true);
  } else {
    renderStack(roots, output, options.rootLayerId, 0, true);
  }
  return output;
}

function canvasBounds(doc: PixelDocument): Rect {
  return { x: 0, y: 0, w: doc.width, h: doc.height };
}

function rectIssue(rect: Rect) {
  if (![rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger) || rect.w < 0 || rect.h < 0) {
    return projectError("INVALID_INPUT", "合成区域必须使用整数像素坐标及非负尺寸。", "Use whole pixel coordinates and non-negative dimensions.");
  }
}

function clippedRect(canvas: Rect, rect: Rect): Rect {
  const issue = rectIssue(rect);
  if (issue) throw issue;
  return intersectRects(canvas, rect);
}

type Halo = { x: number; y: number };

function liveFxHalo(
  children: ReadonlyMap<LayerId | null, Layer[]>, parent: LayerId | null = null,
  affected?: ReadonlySet<LayerId>, skip?: (id: LayerId) => boolean,
): Halo {
  const max: Halo = { x: 0, y: 0 };
  for (const layer of children.get(parent) ?? []) {
    if (!layer.visible || layer.opacity === 0 || (affected && !affected.has(layer.id)) || skip?.(layer.id)) continue;
    const halo = layer.kind === "group" ? liveFxHalo(children, layer.id, affected, skip) : { x: 0, y: 0 };
    for (const fx of layer.liveFx ?? []) {
      if (!fx.enabled) continue;
      if (fx.kind === "outline") {
        halo.x += fx.thickness;
        halo.y += fx.thickness;
      } else if (fx.kind === "dropShadow" && fx.opacity > 0) {
        halo.x += Math.abs(fx.offsetX);
        halo.y += Math.abs(fx.offsetY);
      }
    }
    max.x = Math.max(max.x, halo.x);
    max.y = Math.max(max.y, halo.y);
  }
  return max;
}

function padBounds(bounds: Rect, canvas: Rect, halo: Halo): Rect {
  return intersectRects(canvas, {
    x: bounds.x - halo.x, y: bounds.y - halo.y, w: bounds.w + 2 * halo.x, h: bounds.h + 2 * halo.y,
  });
}

function copyRect(source: Pixels, sourceRect: Rect, target: Pixels, targetRect: Rect, rect: Rect): void {
  const bytes = rect.w * 4;
  const sourceStride = sourceRect.w * 4;
  const targetStride = targetRect.w * 4;
  let from = (rect.y - sourceRect.y) * sourceStride + (rect.x - sourceRect.x) * 4;
  let to = (rect.y - targetRect.y) * targetStride + (rect.x - targetRect.x) * 4;
  for (let row = 0; row < rect.h; row++, from += sourceStride, to += targetStride) {
    target.set(source.subarray(from, from + bytes), to);
  }
}

const STROKE_BAND_HEIGHT = 32;

/** Find changed pixels in short row bands so a long diagonal does not invalidate its entire bounding box. */
function strokeRegions(before: Pixels | null, after: Pixels | null, canvas: Rect, candidates: Rect, halo: Halo): Rect[] {
  if (before === after) return [];
  const previous = before && pixelWords(before);
  const next = after && pixelWords(after);
  const regions: Rect[] = [];
  const bottom = candidates.y + candidates.h;
  const right = candidates.x + candidates.w;
  for (let start = candidates.y; start < bottom; start += STROKE_BAND_HEIGHT) {
    let left = right;
    let top = bottom;
    let maxX = -1;
    let maxY = -1;
    const end = Math.min(start + STROKE_BAND_HEIGHT, bottom);
    for (let y = start; y < end; y++) {
      const row = y * canvas.w;
      for (let x = candidates.x; x < right; x++) {
        const pixel = row + x;
        if ((previous ? previous[pixel] : 0) === (next ? next[pixel] : 0)) continue;
        left = Math.min(left, x);
        maxX = Math.max(maxX, x);
        if (top === bottom) top = y;
        maxY = y;
      }
    }
    if (maxY < 0) continue;
    const region = padBounds({ x: left, y: top, w: maxX - left + 1, h: maxY - top + 1 }, canvas, halo);
    const last = regions.at(-1);
    if (last && last.x === region.x && last.w === region.w && last.y + last.h >= region.y) {
      last.h = Math.max(last.h, region.y + region.h - last.y);
    } else {
      regions.push(region);
    }
  }
  return regions;
}

export type StrokeComposite = {
  /** Immutable raw raster pixels represented by this result. Null is an empty Cel. */
  readonly source: Pixels | null;
  /** Immutable, full-canvas straight RGBA8. */
  readonly pixels: Pixels;
  /** Canvas rectangles rewritten relative to the previous result, with the effects margin applied. */
  readonly regions: readonly Rect[];
};

export type StrokeCompositor = {
  readonly base: StrokeComposite;
  /**
   * Preview a raster or linked Cel. Use the previous displayed result and the bounds of all
   * source changes since that result. Omit sourceDirty when coalescing from an uncertain state.
   */
  render(pixels: Pixels | null, previous?: StrokeComposite, sourceDirty?: Rect | null): StrokeComposite;
  /**
   * Promote a result to the committed base after applying the same paint to the document.
   * Null means render structure or other source pixels changed and the caller must prepare again.
   */
  rebase(doc: PixelDocument, committed: StrokeComposite): StrokeCompositor | null;
};

type StrokeCompositeOptions = Omit<CompositeFrameOptions, "draft">;

/** Immutable, structured-cloneable part of a stroke compositor. Never transfer document pixels. */
export type StrokePreparation = { plan: StrokeRenderPlan; pixels: Pixels; readHalo: Halo; writeHalo: Halo };

export function prepareStrokeData(
  doc: PixelDocument, frameIndex: number, layerId: LayerId, options: StrokeCompositeOptions = {},
): StrokePreparation {
  const frame = frameAt(doc, frameIndex);
  if (doc.layers.find(({ id }) => id === layerId)?.kind !== "raster") {
    throw projectError("INVALID_INPUT", "笔画合成需要栅格图层。", "Select a raster layer for the stroke.");
  }
  const canvas = canvasBounds(doc);
  const children = layersForFrame(doc.layers, frameIndex);
  const celId = Object.hasOwn(frame.cels, layerId) ? frame.cels[layerId] : undefined;
  const changedLayers = new Set(doc.layers.filter((layer) => layer.kind === "raster"
    && (layer.id === layerId || (celId !== undefined && Object.hasOwn(frame.cels, layer.id) && frame.cels[layer.id] === celId)))
    .map(({ id }) => id));
  const affected = new Set(changedLayers);
  const byId = new Map(doc.layers.map((layer) => [layer.id, layer]));
  for (const id of changedLayers) {
    for (let parent = byId.get(id)?.parentId; parent != null && !affected.has(parent); parent = byId.get(parent)?.parentId) {
      affected.add(parent);
    }
  }
  const roots = children.get(null) ?? [];
  let firstRoot = roots.findIndex(({ id }) => affected.has(id));
  if (firstRoot < 0) firstRoot = roots.length;
  // For a changed clip, reuse the backdrop below the entire clipping chain.
  while (firstRoot > 0 && roots[firstRoot]?.clippingMask) firstRoot--;
  const plan: StrokeRenderPlan = {
    children, changedLayers, affected, firstRoot, clipPrefixes: new Map(), staticSources: new Map(),
    swap: colorSwap(doc, options.variantId),
    // Bound additional buffers beside the backdrop for the active frame.
    cacheBytes: Math.min(canvas.w * canvas.h * 4 * 2, 8 * 1024 * 1024),
  };
  const writeHalo = liveFxHalo(children, null, affected);
  rasterPixels(doc, frame.cels, layerId);
  const pixels = renderBounds(doc, frameIndex, options, canvas, children, { capture: true, plan });
  const remaining = new Map(children);
  remaining.set(null, roots.slice(firstRoot));
  const readHalo = liveFxHalo(remaining, null, undefined, (id) => plan.clipPrefixes.has(id) || plan.staticSources.has(id));
  return { plan, pixels, readHalo, writeHalo };
}

/** Bind cached or worker-prepared pixels to this frame's actual source and edit history. */
export function prepareStrokeComposite(
  doc: PixelDocument, frameIndex: number, layerId: LayerId, options: StrokeCompositeOptions = {},
  data = prepareStrokeData(doc, frameIndex, layerId, options),
): StrokeCompositor {
  const { plan, pixels, readHalo, writeHalo } = data;
  const { changedLayers, firstRoot } = plan;
  const roots = plan.children.get(null) ?? [];
  const canvas = canvasBounds(doc);
  const source = rasterPixels(doc, frameAt(doc, frameIndex).cels, layerId);
  if (!changedLayers.has(layerId) || pixels.length !== canvas.w * canvas.h * 4) {
    throw projectError("INTERNAL", "笔画合成缓存与当前画布不匹配。", "The stroke cache does not match the current canvas.");
  }
  const base = { source, pixels, regions: [] };
  const results = new WeakSet<StrokeComposite>([base]);

  function session(current: PixelDocument, base: StrokeComposite): StrokeCompositor {
    // Ping-pong scratch buffers eliminate 4-8 MiB/RAF allocations during continuous strokes.
    // Rebase creates a fresh session, so any committed pixels remain immutable.
    let scratch: [Pixels, Pixels] | null = null;
    let turn = 0;
    return {
      base,
      render(pixels, previous = base, sourceDirty) {
        if (!results.has(previous)) throw projectError("INTERNAL", "笔画预览与当前合成缓存不匹配。", "The stroke preview does not match the current cache.");
        if (pixels && pixels.length !== canvas.w * canvas.h * 4) {
          throw projectError("INTERNAL", "笔画像素尺寸与画布不符。", "Stroke dimensions do not match the canvas.");
        }
        if (firstRoot === roots.length) {
          const unchanged = { source: pixels, pixels: previous.pixels, regions: [] };
          results.add(unchanged);
          return unchanged;
        }
        const bounds = sourceDirty ? clippedRect(canvas, sourceDirty) : canvas;
        const regions = strokeRegions(previous.source, pixels, canvas, bounds, writeHalo);
        let output: Pixels;
        if (regions.length > 0) {
          if (!scratch) {
            scratch = [new Uint8ClampedArray(previous.pixels.length), new Uint8ClampedArray(previous.pixels.length)];
          }
          let candidate = scratch[turn];
          turn ^= 1;
          if (candidate === previous.pixels || candidate === base.pixels) {
            candidate = scratch[turn];
            turn ^= 1;
          }
          if (candidate === previous.pixels || candidate === base.pixels) {
            output = previous.pixels.slice();
          } else {
            candidate.set(previous.pixels);
            output = candidate;
          }
        } else {
          output = previous.pixels;
        }
        for (const region of regions) {
          const read = padBounds(region, canvas, readHalo);
          const patch = renderBounds(current, frameIndex, options, read, plan.children, { capture: false, plan, replacement: pixels });
          copyRect(patch, read, output, canvas, region);
        }
        const rendered = { source: pixels, pixels: output, regions };
        results.add(rendered);
        return rendered;
      },
      rebase(next, committed) {
        const nextFrame = next.frames[frameIndex];
        if (!results.has(committed) || nextFrame?.id !== current.frames[frameIndex].id
          || next.width !== current.width || next.height !== current.height || next.layers !== current.layers
          || next.palette !== current.palette || next.paletteVariants !== current.paletteVariants
          || next.tilesets !== current.tilesets || next.tilePixelStore !== current.tilePixelStore
          || next.tilemapStore !== current.tilemapStore) return null;
        const oldCels = current.frames[frameIndex].cels;
        const cels = nextFrame.cels;
        const nextId = Object.hasOwn(cels, layerId) ? cels[layerId] : undefined;
        for (const layer of current.layers) {
          if (layer.kind !== "raster") {
            if (layer.kind === "tilemap" && cels[layer.id] !== oldCels[layer.id]) return null;
            continue;
          }
          const id = Object.hasOwn(cels, layer.id) ? cels[layer.id] : undefined;
          if (changedLayers.has(layer.id)) {
            if (id !== nextId) return null;
          } else {
            if (id !== undefined && id === nextId) return null;
            const oldId = Object.hasOwn(oldCels, layer.id) ? oldCels[layer.id] : undefined;
            if (id !== oldId || (id !== undefined && next.celStore.get(id) !== current.celStore.get(id))) return null;
          }
        }
        const source = nextId === undefined ? null : next.celStore.get(nextId);
        if (source === undefined || (source && source.length !== canvas.w * canvas.h * 4)) return null;
        if (source !== committed.source) {
          const a = source && pixelWords(source);
          const b = committed.source && pixelWords(committed.source);
          for (let at = 0; at < canvas.w * canvas.h; at++) {
            if ((a ? a[at] : 0) !== (b ? b[at] : 0)) return null;
          }
        }
        const base = { source, pixels: committed.pixels, regions: [] };
        results.add(base);
        return session(next, base);
      },
    };
  }

  return session(doc, base);
}

/** Composite a frame into a new straight RGBA8 buffer without editing the document. */
export function compositeFrame(
  doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions = {},
): Pixels {
  return renderBounds(doc, frameIndex, options, canvasBounds(doc));
}

/** Reuse immutable layer structure and effect padding across tiles of a single frame. */
export function tryFrameViewportReader(doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions,
  maxReadPixels = Infinity) {
  const canvas = canvasBounds(doc);
  const children = layersForFrame(doc.layers, frameIndex);
  const halo = liveFxHalo(children);
  return (viewport: Rect): Result<Pixels> => {
    const issue = rectIssue(viewport);
    if (issue) return { ok: false, error: issue };
    const rect = intersectRects(canvas, viewport);
    if (rect.w === 0 || rect.h === 0) return { ok: true, value: new Uint8ClampedArray() };
    const read = padBounds(rect, canvas, halo);
    if (read.w * read.h > maxReadPixels) {
      return { ok: false, error: projectError("LIMIT_EXCEEDED", "实时特效范围超出分块预览上限。请减少描边或阴影范围后重试。",
        "The live effect exceeds the tiled preview limit. Reduce the outline or shadow extent and retry.") };
    }
    const pixels = renderBounds(doc, frameIndex, options, read, children);
    if (read.w === rect.w && read.h === rect.h) return { ok: true, value: pixels };
    const output = new Uint8ClampedArray(rect.w * rect.h * 4);
    copyRect(pixels, read, output, rect, rect);
    return { ok: true, value: output };
  };
}

/** Existing callers read prevalidated rectangles. Bounded previews handle each read as a Result. */
export function frameViewportReader(doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions,
  maxReadPixels = Infinity) {
  const read = tryFrameViewportReader(doc, frameIndex, options, maxReadPixels);
  return (viewport: Rect): Pixels => {
    const result = read(viewport);
    if (!result.ok) throw result.error;
    return result.value;
  };
}

/** Render the viewport's intersection with the canvas as tightly packed RGBA8. */
export function compositeFrameViewport(
  doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions, viewport: Rect,
): Pixels {
  return frameViewportReader(doc, frameIndex, options)(viewport);
}

/**
 * Update a full-size prior composite using the canvas-space bounds of the changed source pixels.
 * Keep layer structure, effects, and rendering options stable between previews.
 */
export function compositeFrameRegion(
  doc: PixelDocument, frameIndex: number, options: CompositeFrameOptions, region: Rect, previous: Pixels,
): Pixels {
  frameAt(doc, frameIndex);
  if (previous.length !== doc.width * doc.height * 4) throw projectError("INTERNAL", "上一次合成的像素尺寸不一致。", "The previous composite has incorrect dimensions.");
  const canvas = canvasBounds(doc);
  const dirty = clippedRect(canvas, region);
  if (dirty.w === 0 || dirty.h === 0) return previous;

  const children = layersForFrame(doc.layers, frameIndex);
  const halo = liveFxHalo(children);
  // Expand once for changed output pixels and again for the surrounding samples they read.
  const write = padBounds(dirty, canvas, halo);
  const read = padBounds(write, canvas, halo);
  const pixels = renderBounds(doc, frameIndex, options, read, children);
  if (write.w === canvas.w && write.h === canvas.h) return pixels;
  const output = previous.slice();
  copyRect(pixels, read, output, canvas, write);
  return output;
}
