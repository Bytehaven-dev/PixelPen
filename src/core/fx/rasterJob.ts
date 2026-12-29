import { rasterizeIsoCube } from "../drawing/isoGrid";
import { samePixelBuffer } from "../drawing/pixels";
import { generateHueShiftRamp } from "../palette/hueShift";
import { idAllocator } from "../layers/edit";
import { tryPixelCapacity } from "../projectBudget";
import { materialRasterChannel, type rasterTargets } from "../selection/rasterTargets";
import { shearPixels } from "../selection/shear";
import { adjustBrightnessContrast, adjustHsv, grayscale, invertColors, replaceColor } from "./colorAdjust";
import { applyDropShadow } from "./dropShadow";
import { applyOutline } from "./outline";
import { quantizeToPalette } from "./quantize";
import type { QuantizeDither } from "./quantize";
import { parseColor, tryParseColor, unpackRgba } from "../palette/color";
import { offsetCanvas } from "./canvasOps";
import { removeIsolatedPixels } from "./cleanup";
import { pixelate } from "./pixelate";
import type { PixelateOptions } from "./pixelate";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { MAX_SIDE } from "../types";
import type { CelId, PixelDocument, Pixels, SelectionMask } from "../types";

export type OperationKind = "outline" | "dropShadow" | "quantize" | "shear" | "isoCube" | "hsv" | "contrast" | "replace" | "offset" | "trim" | "scale" | "template";
export type OperationValues = { a: number; b: number; c: number; mode: string; scope: string; source: string; color: string };

export type FilterKind = Exclude<OperationKind, "trim" | "scale" | "template"> | "gray" | "invert" | "stray";

/** Batch shortcuts use the same solid four-neighbor outline and exact replacement
 * as the filter dialogs. Only the selected colors and target range differ. */
export function filterDefaults(kind: "outline" | "replace", source: string, color: string): OperationValues {
  return { scope: "cel", a: kind === "outline" ? 4 : 0, b: 0, c: 0, mode: kind === "outline" ? "outer" : "nearest", source, color };
}

export function filterAccess(kind: FilterKind, mode?: string): "color" | "shape" {
  switch (kind) {
    case "gray": case "invert": case "hsv": case "contrast": case "quantize": case "replace": return "color";
    case "outline": return mode?.endsWith("inner") ? "color" : "shape";
    default: return "shape";
  }
}

/** A tolerant replacement may match transparent or partially opaque pixels.
 * Keep hidden RGB and the original coverage on protected cels, including
 * mixed locked/unlocked results returned by the same worker batch. */
export function keepRasterAlpha(before: Pixels, after: Pixels): Pixels {
  if (after === before) return before;
  const result = after.slice();
  for (let a = 3; a < before.length; a += 4) {
    if (!before[a]) {
      result[a - 3] = before[a - 3];
      result[a - 2] = before[a - 2];
      result[a - 1] = before[a - 1];
    }
    result[a] = before[a];
  }
  return result;
}

/** Preview and commit must impose identical alpha protection after a worker reply. */
export function filteredCels(doc: PixelDocument, kind: FilterKind, ids: readonly CelId[], output: Pixels[],
  alphaLocked?: ReadonlySet<CelId>) {
  let changed: Map<CelId, Pixels> | undefined;
  for (const [i, id] of ids.entries()) {
    const before = doc.celStore.get(id)!;
    const after = kind === "replace" && alphaLocked?.has(id) ? keepRasterAlpha(before, output[i]) : output[i];
    // Worker transfers lose object identity. Compare the final, protected
    // pixels so a no-op preserves the document and the redo branch.
    if (samePixelBuffer(before, after)) continue;
    changed ??= new Map(doc.celStore);
    changed.set(id, after);
  }
  return changed ?? doc.celStore;
}

/** Preview and commit use the same remapping, after alpha protection and no-op detection. */
export function tryFilteredDocument(doc: PixelDocument, kind: FilterKind, targets: ReturnType<typeof rasterTargets>,
  output: Pixels[], ids: readonly CelId[] = targets.ids): Result<PixelDocument> {
  const { alphaLocked, splitChannels } = targets;
  const celStore = filteredCels(doc, kind, ids, output, alphaLocked);
  if (celStore === doc.celStore) return { ok: true, value: doc };
  const shared = ids.filter(id => splitChannels.has(id) && celStore.get(id) !== doc.celStore.get(id));
  if (!shared.length) return { ok: true, value: { ...doc, celStore } };
  const capacity = tryPixelCapacity(doc, shared.length * doc.width * doc.height);
  if (!capacity.ok) return capacity;
  const allocate = idAllocator("cel_filter", celStore.keys());
  const copies = new Map<CelId, CelId>();
  for (const id of shared) {
    const copy = allocate();
    copies.set(id, copy);
    celStore.set(copy, celStore.get(id)!);
    celStore.set(id, doc.celStore.get(id)!);
  }
  const frames = doc.frames.map(frame => {
    let cels = frame.cels;
    for (const [layer, id] of Object.entries(frame.cels)) {
      const copy = copies.get(id);
      if (!copy || !splitChannels.get(id)!.has(materialRasterChannel(doc, layer))) continue;
      if (cels === frame.cels) cels = { ...cels };
      cels[layer] = copy;
    }
    return cels === frame.cels ? frame : { ...frame, cels };
  });
  return { ok: true, value: { ...doc, frames, celStore } };
}

export type RasterJob = { width: number; height: number } & (
  | { kind: FilterKind; values?: OperationValues; palette: readonly string[]; mask: SelectionMask }
  | { kind: "pixelate"; w: number; h: number; options: PixelateOptions }
);

/** Preflight the complete request before the first transfer, allocation or edit. */
export function validateRasterBatch(job: RasterJob, images: readonly Pixels[]): Result<void> {
  const { width, height, kind } = job;
  const fail = (zh: string, en: string, code: "INVALID_INPUT" | "LIMIT_EXCEEDED" = "INVALID_INPUT"): Result<never> =>
    ({ ok: false, error: new AppError(code, getLocale() === "en-US" ? en : zh) });
  if (![width, height].every(Number.isSafeInteger) || width < 1 || height < 1
    || images.some(image => !(image instanceof Uint8ClampedArray) || image.length !== width * height * 4)) {
    return fail("原图尺寸与像素数据不符，请检查图片。", "Check the source dimensions and pixel data.");
  }
  const ok = { ok: true, value: undefined } as const;
  const validColor = (hex: string) => typeof hex === "string" && tryParseColor(hex) !== undefined;
  const badColor = () => fail("颜色无效，请检查色板或输入六位或八位色值。", "Check the palette or enter a 6- or 8-digit hex color.");
  const badValues = () => fail("滤镜参数无效，请检查数值范围。", "Check the filter parameters and their ranges.");
  if (kind === "pixelate") {
    if (![job.w, job.h].every(Number.isSafeInteger) || job.w < 1 || job.h < 1 || !job.options) return badValues();
    if (job.w > MAX_SIDE || job.h > MAX_SIDE || width * height > 4096 * 4096) {
      return fail("请缩小原图或目标尺寸后重试。", "Reduce the source or output dimensions and retry.", "LIMIT_EXCEEDED");
    }
    const { colorCount = 16, ditherStrength = 0, palette, sampling = "dominant", dither = "bayer4" } = job.options;
    if ((!palette?.length && (!Number.isInteger(colorCount) || colorCount < 1 || colorCount > 64))
      || !Number.isFinite(ditherStrength) || ditherStrength < 0 || ditherStrength > 1
      || !["center", "dominant"].includes(sampling) || !["bayer2", "bayer4", "bayer8"].includes(dither)) {
      return fail("自动取色须为 1 至 64 色，抖动强度须为 0% 至 100%。", "Use 1–64 automatic colors and 0–100% dithering.");
    }
    if (palette && (!Array.isArray(palette) || !palette.every(color => typeof color === "string" ? validColor(color)
      : Array.isArray(color) && color.length === 4 && color.every(n => Number.isInteger(n) && n >= 0 && n <= 255)))) return badColor();
    return ok;
  }
  if (kind === "gray" || kind === "invert" || kind === "stray") return ok;
  if (!job.values) return fail("滤镜参数缺失，请重新打开滤镜。", "Missing filter settings. Reopen the filter.");
  const { a, b, c, mode, color, source } = job.values;
  switch (kind) {
    case "hsv": return [a, b, c].every(Number.isFinite) && Math.abs(b) <= 100 && Math.abs(c) <= 100 ? ok : badValues();
    case "contrast": return Math.abs(a) <= 255 && Math.abs(b) <= 255 && [a, b].every(Number.isFinite) ? ok : badValues();
    case "offset": case "shear": return [a, b].every(Number.isSafeInteger) ? ok : badValues();
    case "outline":
      if ((a !== 4 && a !== 8) || typeof mode !== "string") return badValues();
      return mode.startsWith("selective") || validColor(color) ? ok : badColor();
    case "replace":
      if (!Number.isFinite(a) || a < 0 || a > 255) return badValues();
      return validColor(color) && validColor(source) ? ok : badColor();
    case "dropShadow":
      if (![a, b, c].every(Number.isFinite) || c < 0 || c > 100) return badValues();
      return validColor(color) ? ok : badColor();
    case "isoCube":
      if (![a, b, c].every(Number.isFinite)) return badValues();
      return validColor(source) ? ok : badColor();
    case "quantize":
      if (!Number.isFinite(a) || a < 0 || a > 128) return badValues();
      if (!Array.isArray(job.palette) || !job.palette.every(validColor)) return badColor();
      return job.palette.some(hex => tryParseColor(hex)! & 255) ? ok
        : fail("调色板至少需要一种可见颜色。", "Add a visible palette color first.");
    default: return badValues();
  }
}

export function tryApplyRasterBatch(job: RasterJob, images: readonly Pixels[]): Result<Pixels[]> {
  const checked = validateRasterBatch(job, images);
  if (!checked.ok) return checked;
  return { ok: true, value: images.map(pixels => applyRasterFilter(job, pixels)) };
}

export function applyRasterFilter(job: RasterJob, pixels: Pixels): Pixels {
  const { kind, width, height } = job;
  if (kind === "pixelate") return pixelate(pixels, width, height, job.w, job.h, job.options);
  const { mask } = job;
  if (kind === "gray") return grayscale(pixels, width, height, mask).pixels;
  if (kind === "invert") return invertColors(pixels, width, height, mask).pixels;
  if (kind === "stray") return removeIsolatedPixels(pixels, width, height, mask).pixels;
  if (!job.values) throw new Error("Missing filter parameters");
  const { a, b, c, mode, source, color } = job.values;
  switch (kind) {
    case "outline":
      return applyOutline(pixels, width, height, {
        selection: mask, neighbors: a === 8 ? 8 : 4, placement: mode.endsWith("inner") ? "inner" : "outer",
        ...(mode.startsWith("selective") ? { mode: "selective" } : { mode: "solid", color: unpackRgba(parseColor(color)) }),
      }).pixels;
    case "dropShadow":
      return applyDropShadow(pixels, width, height, {
        offsetX: a, offsetY: b, color: unpackRgba(parseColor(color)), opacity: c, selection: mask,
      }).pixels;
    case "quantize": {
      const paletteColors = job.palette.map((hex) => unpackRgba(parseColor(hex)));
      const dither: QuantizeDither = mode === "bayer2" || mode === "bayer4" || mode === "floydSteinberg" ? mode : "none";
      return quantizeToPalette(pixels, width, height, paletteColors, dither, a, mask).pixels;
    }
    case "shear":
      return shearPixels(
        pixels,
        width,
        height,
        { skewX: a, skewY: b, anchor: mode === "top" || mode === "center" ? mode : "bottom" },
        mask,
      ).pixels;
    case "isoCube": {
      const ramp = generateHueShiftRamp(source, {
        steps: 5,
        shadowShiftDeg: 28,
        highlightShiftDeg: 22,
        contrast: 0.30,
        saturationBoost: 0.14,
        autoWarmCool: true,
      });
      const outlineRgba = c !== 0 ? unpackRgba(parseColor(ramp[0])) : null;
      return rasterizeIsoCube(width, height, a, b, {
        top: unpackRgba(parseColor(ramp[3])),
        left: unpackRgba(parseColor(ramp[2])),
        right: unpackRgba(parseColor(ramp[1])),
        outline: outlineRgba,
      }, pixels);
    }
    case "hsv": return adjustHsv(pixels, width, height, { hue: a, saturation: b / 100, value: c / 100 }, mask).pixels;
    case "contrast": return adjustBrightnessContrast(pixels, width, height, { brightness: a, contrast: b / 255 }, mask).pixels;
    case "replace": return replaceColor(pixels, width, height, unpackRgba(parseColor(source)), unpackRgba(parseColor(color)), a, mask).pixels;
    case "offset": return offsetCanvas(pixels, width, height, a, b).pixels;
  }
}
