import { hsvToRgb, rgbToHsv, shiftHueToward } from "../drawing/color";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { formatColor, packRgba, tryParseColor, unpackRgba } from "./color";

/** Interpolate premultiplied RGBA so a transparent endpoint doesn't tint the visible steps. */
export function blendRamp(start: string, end: string, steps: number): string[] {
  const result = tryBlendRamp(start, end, steps);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryBlendRamp(start: string, end: string, steps: number): Result<string[]> {
  if (!Number.isInteger(steps) || steps < 2 || steps > 256) return { ok: false, error: projectError("INVALID_INPUT",
    "色阶长度须为 2 到 256 之间的整数。", "Ramp length must be an integer from 2 to 256.") };
  const from = tryParseColor(start), to = tryParseColor(end);
  if (from === undefined || to === undefined) return { ok: false, error: projectError("INVALID_INPUT",
    "请选择有效的前景色和背景色。", "Select valid foreground and background colors.") };
  const a = unpackRgba(from), b = unpackRgba(to);
  return { ok: true, value: Array.from({ length: steps }, (_, i) => {
    const t = i / (steps - 1);
    const alpha = a[3] * (1 - t) + b[3] * t;
    const weight = alpha ? b[3] * t / alpha : t;
    const mix = (k: number) => Math.round(a[k] * (1 - weight) + b[k] * weight);
    return formatColor(packRgba(mix(0), mix(1), mix(2), Math.round(alpha)));
  }) };
}

/** Return darkest to lightest swatches, preserving the base color and alpha. */
export function generateHueShiftedRamp(baseHex: string, stepsEachSide = 3, hueShiftDeg = 18): string[] {
  const result = tryGenerateHueShiftedRamp(baseHex, stepsEachSide, hueShiftDeg);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryGenerateHueShiftedRamp(baseHex: string, stepsEachSide = 3, hueShiftDeg = 18): Result<string[]> {
  if (!Number.isSafeInteger(stepsEachSide) || stepsEachSide < 0 || stepsEachSide * 2 + 1 > 0xffffffff
    || !Number.isFinite(hueShiftDeg) || hueShiftDeg < 0) {
    return { ok: false, error: projectError("INVALID_INPUT", "色阶步数与色相偏移必须为非负数，步数必须为有效整数。",
      "Use a nonnegative whole number of steps and a nonnegative hue shift.") };
  }
  const base = tryParseColor(baseHex);
  if (base === undefined) return { ok: false, error: projectError("INVALID_INPUT", "请选择有效的基色。", "Select a valid base color.") };
  const [r, g, b, a] = unpackRgba(base);
  const { h, s, v } = rgbToHsv([r, g, b]);
  const ramp: string[] = [];
  for (let step = -stepsEachSide; step <= stepsEachSide; step++) {
    if (step === 0) {
      ramp.push(formatColor(base));
      continue;
    }
    const dark = step < 0;
    const distance = Math.abs(step);
    const fraction = distance / stepsEachSide;
    const target = dark ? 250 : 42;
    const shift = distance * hueShiftDeg;
    const hue = s === 0 && shift > 0 ? target : shiftHueToward(h, target, shift);
    const tint = shift > 0 ? 0.18 * fraction * (dark ? 1 : 1 - v) : 0;
    const saturation = s === 0 ? tint : dark ? s + (1 - s) * 0.12 * fraction : s * (1 - 0.32 * fraction);
    const value = dark ? v * (1 - 0.48 * fraction) : v + (1 - v) * 0.62 * fraction;
    ramp.push(formatColor(packRgba(...hsvToRgb({ h: hue, s: saturation, v: value }), a)));
  }
  return { ok: true, value: ramp };
}
