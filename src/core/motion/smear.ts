import { createDitherPattern } from "../drawing/dither";
import { intersectRects, rasterLine } from "../drawing/geometry";
import { checkPixels, checkSize, pixelWords } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import type { Color, LayerId, PixelDocument, Pixels, Point } from "../types";
import { getPixelCentroid } from "./motionPath";
import { generateMotionCels, rasterCelPixels, visibleBounds } from "./raster";
import type { FrameRange } from "./raster";

export type AfterimageOptions = {
  steps?: number;
  /** Relative intensity per step back, in 0..1. Defaults to 0.55. */
  decay?: number;
  /** Override individual ages, starting at the most recent prior frame. */
  opacities?: readonly number[];
  /** One color or a gradient of palette colors, in order from the nearest to the oldest age. */
  colors?: readonly Color[];
  loop?: boolean;
};

function unit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

/** Rasterize a trace of the prior poses. The newest visible ghost owns an overlapping pixel. */
export function afterimage(
  frames: readonly (Pixels | null)[], width: number, height: number, index: number, options: AfterimageOptions = {},
): PixelEdit {
  checkSize(width, height);
  const output = new Uint8ClampedArray(width * height * 4);
  const requestedSteps = options.steps ?? 3;
  const steps = Number.isFinite(requestedSteps) ? Math.max(1, Math.min(4, Math.round(requestedSteps))) : 3;
  if (!frames.length || !Number.isInteger(index) || index < 0 || index >= frames.length) return { pixels: output, dirty: null };
  for (let age = Math.min(steps, frames.length - 1); age >= 1; age--) {
    const source = frames[options.loop ? (index - age + frames.length) % frames.length : index - age];
    if (!source) continue;
    checkPixels(source, width, height);
    const opacity = unit(options.opacities?.[age - 1], unit(options.decay, 0.55) ** age);
    const tint = options.colors?.[Math.min(age, options.colors.length) - 1];
    for (let i = 0; i < source.length; i += 4) {
      const a = Math.round(source[i + 3] * opacity * (tint ? tint[3] / 255 : 1));
      if (a === 0) continue;
      output[i] = tint?.[0] ?? source[i];
      output[i + 1] = tint?.[1] ?? source[i + 1];
      output[i + 2] = tint?.[2] ?? source[i + 2];
      output[i + 3] = a;
    }
  }
  return { pixels: output, dirty: visibleBounds(output, width, height) };
}

export type SmearOptions = {
  destination?: Pixels | null;
  /** Source-to-destination translation in canvas pixels. Inferred from the two poses if omitted. */
  displacement?: Point;
  rotation?: { center: Point; degrees: number };
  dither?: "bayer2" | "bayer4";
};

/** Sweep pixel centers and copy the winning RGBA value without color interpolation. */
export function pixelSmear(source: Pixels, width: number, height: number, options: SmearOptions): PixelEdit {
  const bounds = visibleBounds(source, width, height);
  const output = new Uint8ClampedArray(source.length);
  const target = pixelWords(output), original = pixelWords(source);
  const canvas = { x: 0, y: 0, w: width, h: height };
  const { destination, rotation, dither } = options;
  if (destination) checkPixels(destination, width, height);
  const from = destination && !options.displacement ? getPixelCentroid(source, width, height) : null;
  const to = destination && !options.displacement ? getPixelCentroid(destination, width, height) : null;
  const vector = options.displacement ?? (from && to ? { x: to.x - from.x, y: to.y - from.y } : { x: 0, y: 0 });
  const offset = { x: Math.round(vector.x), y: Math.round(vector.y) };
  if (![offset.x, offset.y].every(Number.isSafeInteger)) throw new RangeError("拉丝位移必须是有限像素坐标。");
  const distance = Math.max(Math.abs(offset.x), Math.abs(offset.y));
  const patterns = dither ? Array.from({ length: 17 }, (_, index) =>
    createDitherPattern({ kind: dither, coverage: index / 16 })) : null;

  function pen(progress: number) {
    const pattern = patterns?.[Math.max(1, Math.min(16, Math.round(32 * progress)))];
    return (index: number, x: number, y: number) => {
      if (!pattern || pattern[y % pattern.length][x % pattern.length]) target[y * width + x] = original[index];
    };
  }

  if (bounds && rotation?.degrees) {
    const { center } = rotation;
    if (![center.x, center.y, rotation.degrees].every(Number.isFinite)) throw new RangeError("拉丝旋转参数无效。");
    const radians = Math.max(-360, Math.min(360, rotation.degrees)) * Math.PI / 180;
    const radius = Math.hypot(
      Math.max(Math.abs(bounds.x - center.x), Math.abs(bounds.x + bounds.w - center.x)),
      Math.max(Math.abs(bounds.y - center.y), Math.abs(bounds.y + bounds.h - center.y)),
    );
    const steps = Math.max(1, Math.ceil(Math.min(distance + radius * Math.abs(radians), 8 * Math.hypot(width, height))));
    for (let step = 0; step <= steps; step++) {
      const phase = step / steps;
      const cos = Math.cos(radians * phase), sin = Math.sin(radians * phase);
      const write = pen(phase);
      for (let y = bounds.y; y < bounds.y + bounds.h; y++) {
        for (let x = bounds.x; x < bounds.x + bounds.w; x++) {
          const index = y * width + x;
          if (!source[index * 4 + 3]) continue;
          const dx = x + 0.5 - center.x, dy = y + 0.5 - center.y;
          const px = Math.floor(center.x + dx * cos - dy * sin + phase * offset.x);
          const py = Math.floor(center.y + dx * sin + dy * cos + phase * offset.y);
          if (px >= 0 && px < width && py >= 0 && py < height) write(index, px, py);
        }
      }
    }
  } else if (bounds) {
    let step = 0;
    for (const delta of rasterLine({ x: 0, y: 0 }, offset)) {
      const clip = intersectRects(canvas, { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y });
      if (clip.w === 0 || clip.h === 0) break;
      const write = pen(distance ? step / distance : 1);
      for (let y = clip.y; y < clip.y + clip.h; y++) {
        for (let x = clip.x; x < clip.x + clip.w; x++) {
          const index = (y - delta.y) * width + x - delta.x;
          if (source[index * 4 + 3]) write(index, x, y);
        }
      }
      step++;
    }
  }
  if (destination) {
    const end = pixelWords(destination);
    for (let i = 0; i < end.length; i++) if (destination[i * 4 + 3]) target[i] = end[i];
  }
  return { pixels: output, dirty: visibleBounds(output, width, height) };
}

export function generateAfterimageLayer(
  doc: PixelDocument, layerId: LayerId, options: AfterimageOptions & { layerName?: string } = {},
): PixelDocument {
  const frames = doc.frames.map((_, index) => rasterCelPixels(doc, layerId, index));
  return generateMotionCels(doc, layerId, { from: 0, to: frames.length - 1 },
    { layerName: options.layerName ?? "像素残影", belowSource: true },
    (index) => afterimage(frames, doc.width, doc.height, index, options));
}

export function generateSmearLayer(
  doc: PixelDocument, layerId: LayerId, range: FrameRange,
  options: Omit<SmearOptions, "destination"> & { layerName?: string } = {},
): PixelDocument {
  return generateMotionCels(doc, layerId, range, { layerName: options.layerName ?? "像素拉丝", belowSource: true }, (index) => {
    const source = rasterCelPixels(doc, layerId, index - 1)
      ?? (options.displacement || options.rotation ? rasterCelPixels(doc, layerId, index) : null);
    if (!source) return null;
    return pixelSmear(source, doc.width, doc.height, {
      ...options, destination: options.displacement || options.rotation ? null : rasterCelPixels(doc, layerId, index),
    });
  });
}
