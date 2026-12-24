import { hsvToRgb, rgbToHsv, shiftHueToward } from "../drawing/color";
import { formatColor, packRgba, parseColor, unpackRgba } from "./color";

/** Interpolate premultiplied RGBA so a transparent endpoint doesn't tint the visible steps. */
export function blendRamp(start: string, end: string, steps: number): string[] {
  if (!Number.isInteger(steps) || steps < 2 || steps > 256) throw new RangeError("Invalid ramp length.");
  const a = unpackRgba(parseColor(start)), b = unpackRgba(parseColor(end));
  return Array.from({ length: steps }, (_, i) => {
    const t = i / (steps - 1);
    const alpha = a[3] * (1 - t) + b[3] * t;
    const weight = alpha ? b[3] * t / alpha : t;
    const mix = (k: number) => Math.round(a[k] * (1 - weight) + b[k] * weight);
    return formatColor(packRgba(mix(0), mix(1), mix(2), Math.round(alpha)));
  });
}

/** Return darkest to lightest swatches, preserving the base color and alpha. */
export function generateHueShiftedRamp(baseHex: string, stepsEachSide = 3, hueShiftDeg = 18): string[] {
  if (!Number.isSafeInteger(stepsEachSide) || stepsEachSide < 0
    || !Number.isFinite(hueShiftDeg) || hueShiftDeg < 0) {
    throw new RangeError("色阶步数与色相偏移必须为非负数，步数必须为整数。");
  }
  const base = parseColor(baseHex);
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
  return ramp;
}
