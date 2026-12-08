import { hsvToRgb, rgbToHsv, shiftHueToward } from "../drawing/color";
import { formatColor, packRgba, parseColor, unpackRgba } from "./color";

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
