import { mod } from "../drawing/geometry";
import { changedBounds, checkPixels, pixelWords } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { getEffectivePivot, getPivotInPixels } from "../metadata/index";
import { isSelected } from "../selection/mask";
import type { LayerId, PixelDocument, Pixels, Point, SelectionMask } from "../types";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { tryGenerateMotionCels, rasterCelPixels, translateRaster, visibleBounds } from "./raster";
import type { FrameRange, MotionOutput } from "./raster";

const UNIT = 4096;
const PHASES = 256;
const sine = Array.from({ length: PHASES }, (_, index) => Math.round(UNIT * Math.sin(index * 2 * Math.PI / PHASES)));

function phase(frame: number, periodFrames: number) {
  const period = Math.max(1, Math.round(periodFrames));
  return Math.floor(mod(Math.round(frame), period) * PHASES / period);
}

export type WindWaveOptions = {
  pinEdge: "top" | "bottom" | "left" | "right";
  amplitude: number;
  wavelength: number;
  periodFrames: number;
};
export type SquashStretchOptions = { pivot: Point; scaleY: number };
export type HitShakeOptions = { amplitude: number; length?: number; flashFrames?: number };

export function windWave(
  pixels: Pixels, width: number, height: number, frame: number, options: WindWaveOptions,
): PixelEdit {
  const bounds = visibleBounds(pixels, width, height);
  if (!bounds) return { pixels, dirty: null };
  const { pinEdge, amplitude, periodFrames, wavelength } = options;
  if (![frame, amplitude, periodFrames, wavelength].every(Number.isFinite)) throw new RangeError("波浪参数无效。");
  const horizontal = pinEdge === "top" || pinEdge === "bottom";
  const endPinned = pinEdge === "bottom" || pinEdge === "right";
  const span = horizontal ? bounds.h : bounds.w;
  const amplitudePx = Math.max(0, Math.round(amplitude));
  const waveLengthPx = Math.max(1, Math.round(wavelength));
  const phaseIndex = phase(frame, periodFrames);
  const shifts = Array.from({ length: span }, (_, line) => {
    const depth = endPinned ? span - line - 1 : line;
    const wave = sine[mod(phaseIndex - Math.round(depth * PHASES / waveLengthPx), PHASES)];
    return Math.round(amplitudePx * depth * wave / (Math.max(1, span - 1) * UNIT));
  });
  const result = new Uint8ClampedArray(pixels.length);
  const source = pixelWords(pixels), target = pixelWords(result);
  for (let y = bounds.y; y < bounds.y + bounds.h; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.w; x++) {
      const dx = horizontal ? x + shifts[y - bounds.y] : x;
      const dy = horizontal ? y : y + shifts[x - bounds.x];
      if (dx >= 0 && dx < width && dy >= 0 && dy < height) target[dy * width + dx] = source[y * width + x];
    }
  }
  return { pixels: result, dirty: visibleBounds(result, width, height) };
}

/** Inverse nearest-neighbor sample about the edge-coordinate Pivot, using the reciprocal on X. */
export function squashStretch(pixels: Pixels, width: number, height: number, options: SquashStretchOptions): PixelEdit {
  checkPixels(pixels, width, height);
  const { pivot, scaleY } = options;
  if (![pivot.x, pivot.y, scaleY].every(Number.isFinite) || scaleY <= 0) throw new RangeError("挤压拉伸参数无效。");
  const scale = Math.round(UNIT * Math.max(0.5, Math.min(2, scaleY)));
  const x0 = Math.round(pivot.x * UNIT), y0 = Math.round(pivot.y * UNIT);
  const result = new Uint8ClampedArray(pixels.length);
  const source = pixelWords(pixels), target = pixelWords(result);
  const sourceX = Array.from({ length: width }, (_, x) => Math.floor((x0 + (x * UNIT + UNIT / 2 - x0) * scale / UNIT) / UNIT));
  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y0 + (y * UNIT + UNIT / 2 - y0) * UNIT / scale) / UNIT);
    if (sy < 0 || sy >= height) continue;
    for (let x = 0; x < width; x++) {
      const sx = sourceX[x];
      if (sx >= 0 && sx < width) target[y * width + x] = source[sy * width + sx];
    }
  }
  return { pixels: result, dirty: visibleBounds(result, width, height) };
}

export function hitShake(pixels: Pixels, width: number, height: number, frame: number, options: HitShakeOptions): PixelEdit {
  const { amplitude, length = 4, flashFrames = 0 } = options;
  if (![frame, amplitude, length, flashFrames].every(Number.isFinite)) throw new RangeError("受击震动参数无效。");
  const count = Math.max(3, Math.min(6, Math.round(length)));
  const step = Math.max(0, Math.round(frame));
  const strength = Math.max(0, 1 - Math.max(0, step - 1) / (count - 2));
  const dx = (step % 2 === 0 ? 1 : -1) * Math.round(Math.max(0, amplitude) * strength);
  let result = translateRaster(pixels, width, height, { x: dx, y: 0 });
  if (step < flashFrames && step < count) {
    if (result === pixels) result = pixels.slice();
    for (let i = 0; i < result.length; i += 4) {
      if (result[i + 3]) result.fill(255, i, i + 3);
    }
  }
  return { pixels: result, dirty: visibleBounds(result, width, height) };
}

export type SecondaryEffect =
  | ({ kind: "windWave" } & WindWaveOptions)
  | { kind: "squashStretch"; amount: number; periodFrames: number }
  | ({ kind: "hitShake" } & HitShakeOptions);

export type SecondaryMotionOptions = {
  layerId: LayerId;
  range: FrameRange;
  effect: SecondaryEffect;
  /** Omit to deform the existing pose in every frame instead of repeating one pose. */
  sourceFrame?: number;
  selection?: SelectionMask;
  output?: MotionOutput;
};

export function tryGenerateSecondaryMotion(doc: PixelDocument, options: SecondaryMotionOptions): Result<PixelDocument> {
  const { width, height } = doc;
  const { layerId, range, effect, sourceFrame, selection, output = { layerName: "二次运动" } } = options;
  const parameters = effect.kind === "windWave" ? [effect.amplitude, effect.periodFrames, effect.wavelength]
    : effect.kind === "hitShake" ? [effect.amplitude, effect.length ?? 4, effect.flashFrames ?? 0]
    : [effect.amount, effect.periodFrames];
  if (!parameters.every(n => Number.isFinite(n) && Number.isSafeInteger(Math.round(n)))
    || (sourceFrame !== undefined && (!Number.isSafeInteger(sourceFrame) || !doc.frames[sourceFrame]))) {
    return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
      ? "Check the motion parameters and source frame." : "请检查动作参数和源姿态所在帧。") };
  }
  const seeds = new Map<Pixels, Pixels>();
  function selected(pixels: Pixels) {
    if (!selection) return pixels;
    const cached = seeds.get(pixels);
    if (cached) return cached;
    const masked = new Uint8ClampedArray(pixels.length);
    const from = pixelWords(pixels), to = pixelWords(masked);
    for (let i = 0; i < from.length; i++) {
      if (isSelected(selection, i % width, Math.floor(i / width))) to[i] = from[i];
    }
    seeds.set(pixels, masked);
    return masked;
  }
  return tryGenerateMotionCels(doc, layerId, range, output, (index) => {
    const seed = sourceFrame ?? index;
    const original = rasterCelPixels(doc, layerId, seed);
    if (!original) return null;
    const pixels = selected(original);
    const step = index - range.from;
    let result: PixelEdit;
    switch (effect.kind) {
      case "windWave": result = windWave(pixels, width, height, step, effect); break;
      case "hitShake": result = hitShake(pixels, width, height, step, effect); break;
      case "squashStretch": {
        const amount = Math.max(0, Math.min(0.5, effect.amount));
        const scaleY = 1 + amount * sine[phase(step, effect.periodFrames)] / UNIT;
        const pivot = getPivotInPixels(getEffectivePivot(doc.metadata, seed), width, height);
        if (![pivot.x, pivot.y].every(Number.isFinite)) return { ok: false, error: new AppError("INVALID_INPUT",
          getLocale() === "en-US" ? "Check the pivot coordinates." : "请检查轴心坐标。") };
        result = squashStretch(pixels, width, height, { pivot, scaleY });
        break;
      }
    }
    if (output !== "replace") return result;
    const existing = rasterCelPixels(doc, layerId, index);
    if (selection && existing) {
      const merged = result.pixels.slice();
      const to = pixelWords(merged), from = pixelWords(existing);
      for (let i = 0; i < to.length; i++) {
        if (!merged[i * 4 + 3] && !isSelected(selection, i % width, Math.floor(i / width))) to[i] = from[i];
      }
      result = { pixels: merged, dirty: visibleBounds(merged, width, height) };
    }
    return existing && !changedBounds(existing, result.pixels, width, height) ? null : result;
  });
}

export function generateSecondaryMotion(doc: PixelDocument, options: SecondaryMotionOptions): PixelDocument {
  const result = tryGenerateSecondaryMotion(doc, options);
  if (result.ok) return result.value;
  if (result.error.code === "EDIT_REJECTED" || (result.error.code === "INVALID_INPUT" &&
    (!Number.isInteger(options.range.from) || !Number.isInteger(options.range.to) || options.range.from < 0
      || options.range.to >= doc.frames.length || options.range.from > options.range.to))) return doc;
  throw new RangeError(result.error.message, { cause: result.error });
}
