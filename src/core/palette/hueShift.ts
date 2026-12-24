import { formatColor, packRgba, parseColor, unpackRgba } from "./color";

export type HueShiftOptions = {
  /** Number of total colors in the ramp (odd counts 3, 5, 7, 9 place the base color in the center). */
  steps: number;
  /** Degrees to shift shadows (negative = cooler/toward blue-indigo; positive = warmer). */
  shadowShiftDeg: number;
  /** Degrees to shift highlights (positive = warmer/toward yellow; negative = cooler). */
  highlightShiftDeg: number;
  /** Lightness spread from center toward shadows/highlights (0.15..0.5). */
  contrast: number;
  /** Saturation boost applied toward shadows and highlights (-0.25..0.35). */
  saturationBoost: number;
  /** When true, automatically steers shadows toward cool indigo (240°) and highlights toward warm yellow (60°). */
  autoWarmCool?: boolean;
};

export type HueShiftPreset = {
  id: string;
  labelZh: string;
  labelEn: string;
  options: Omit<HueShiftOptions, "steps">;
};

export const HUE_SHIFT_PRESETS: readonly HueShiftPreset[] = [
  {
    id: "natural",
    labelZh: "自然冷暖",
    labelEn: "Natural",
    options: { shadowShiftDeg: 32, highlightShiftDeg: 26, contrast: 0.34, saturationBoost: 0.14, autoWarmCool: true },
  },
  {
    id: "cyber",
    labelZh: "赛博霓虹",
    labelEn: "Cyber",
    options: { shadowShiftDeg: -42, highlightShiftDeg: -22, contrast: 0.38, saturationBoost: 0.24, autoWarmCool: false },
  },
  {
    id: "sunset",
    labelZh: "落日暖金",
    labelEn: "Sunset",
    options: { shadowShiftDeg: -36, highlightShiftDeg: 34, contrast: 0.36, saturationBoost: 0.18, autoWarmCool: false },
  },
  {
    id: "pastel",
    labelZh: "柔和粉彩",
    labelEn: "Pastel",
    options: { shadowShiftDeg: 20, highlightShiftDeg: 18, contrast: 0.24, saturationBoost: -0.06, autoWarmCool: true },
  },
];

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function wrapHue(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Shortest signed angle from `fromDeg` toward `targetDeg` in [-180, 180]. */
function shortestHueDelta(fromDeg: number, targetDeg: number): number {
  const diff = ((targetDeg - fromDeg + 540) % 360) - 180;
  return diff;
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  else if (max === gn) h = ((bn - rn) / d + 2) * 60;
  else h = ((rn - gn) / d + 4) * 60;
  return [h, s, l];
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = wrapHue(h) / 360;
  const sn = clamp01(s);
  const ln = clamp01(l);
  if (sn === 0) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number) => {
    const tn = ((t % 1) + 1) % 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  return [
    Math.round(clamp01(hue2rgb(hn + 1 / 3)) * 255),
    Math.round(clamp01(hue2rgb(hn)) * 255),
    Math.round(clamp01(hue2rgb(hn - 1 / 3)) * 255),
  ];
}

/**
 * Generates a pixel-art Hue-Shifting color ramp ordered from deepest shadow to brightest highlight.
 * Uses classic cool-shadow (toward 240° indigo) and warm-highlight (toward 60° yellow) steering
 * when `autoWarmCool` is enabled, or explicit signed hue offsets otherwise.
 */
export function generateHueShiftRamp(baseHex: string, options: HueShiftOptions): string[] {
  const count = Math.max(3, Math.min(11, Math.round(options.steps)));
  const [r, g, b, alpha] = unpackRgba(parseColor(baseHex));
  const [baseH, baseS, baseL] = rgbToHsl(r, g, b);
  const contrast = Math.max(0.12, Math.min(0.46, options.contrast));
  const satBoost = Math.max(-0.3, Math.min(0.4, options.saturationBoost));
  const center = (count - 1) / 2;

  const shadowDir = options.autoWarmCool
    ? Math.sign(shortestHueDelta(baseH, 240)) || 1
    : 1;
  const highlightDir = options.autoWarmCool
    ? Math.sign(shortestHueDelta(baseH, 60)) || 1
    : 1;

  const ramp: string[] = [];
  for (let i = 0; i < count; i++) {
    const t = center === 0 ? 0 : (i - center) / center; // -1 (deep shadow) .. 0 (base) .. +1 (highlight)
    if (Math.abs(t) < 1e-6) {
      ramp.push(formatColor(packRgba(r, g, b, alpha)));
      continue;
    }
    const mag = Math.abs(t);
    const curved = Math.pow(mag, 0.92);
    const hueOffset = t < 0
      ? shadowDir * options.shadowShiftDeg * curved
      : highlightDir * options.highlightShiftDeg * curved;
    const nextH = wrapHue(baseH + hueOffset);
    // Keep shadows rich (not muddy gray) and highlights crisp (not washed out)
    const nextL = t < 0
      ? clamp01(baseL - contrast * curved * (0.45 + 0.55 * baseL))
      : clamp01(baseL + contrast * curved * (0.45 + 0.55 * (1 - baseL)));
    const nextS = t < 0
      ? clamp01(baseS + satBoost * curved)
      : clamp01(baseS + satBoost * 0.45 * curved - 0.08 * Math.pow(mag, 2));
    const [nr, ng, nb] = hslToRgb(nextH, nextS, nextL);
    ramp.push(formatColor(packRgba(nr, ng, nb, alpha)));
  }
  return ramp;
}
