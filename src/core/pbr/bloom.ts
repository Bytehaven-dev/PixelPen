import { checkPixels } from "../drawing/pixels";
import { asRangeError, projectError } from "../projectErrors";
import type { Pixels } from "../types";

export type BloomOptions = { radius: number; intensity: number };

export function bloomIssue(options: BloomOptions) {
  if (!Number.isFinite(options.radius) || !Number.isFinite(options.intensity)) {
    return projectError("INVALID_INPUT", "辉光半径与强度须为有限数值。", "Bloom radius and strength must be finite numbers.");
  }
}

let bloomSource: Uint8Array | undefined;
let bloomHoriz: Uint16Array | undefined;
let bloomSums: Uint32Array | undefined;

function scratchBloom(totalRgb: number, stride: number) {
  if (!bloomSource || bloomSource.length < totalRgb) bloomSource = new Uint8Array(totalRgb);
  if (!bloomHoriz || bloomHoriz.length < totalRgb) bloomHoriz = new Uint16Array(totalRgb);
  if (!bloomSums || bloomSums.length < stride) bloomSums = new Uint32Array(stride);
  return {
    source: bloomSource.subarray(0, totalRgb),
    horizontal: bloomHoriz.subarray(0, totalRgb),
    sums: bloomSums.subarray(0, stride),
  };
}

/** Add a separable box blur of premultiplied emission to a straight-alpha preview in place. */
export function addEmissionBloom(
  output: Pixels, emission: Pixels, width: number, height: number, options: BloomOptions,
): void {
  checkPixels(output, width, height);
  checkPixels(emission, width, height);
  const issue = bloomIssue(options);
  if (issue) throw asRangeError(issue);
  const radius = Math.max(0, Math.min(8, Math.round(options.radius)));
  const gain = Math.max(0, Math.min(4, options.intensity)) / (2 * radius + 1) ** 2;
  if (!radius || !gain) return;
  const stride = width * 3;
  const { source, horizontal, sums } = scratchBloom(stride * height, stride);
  let hasEmission = false;
  for (let i = 0, dst = 0; i < emission.length; i += 4, dst += 3) {
    const alpha = emission[i + 3];
    if (alpha === 0) {
      source[dst] = 0; source[dst + 1] = 0; source[dst + 2] = 0;
      continue;
    }
    hasEmission = true;
    source[dst] = (emission[i] * alpha + 127) / 255;
    source[dst + 1] = (emission[i + 1] * alpha + 127) / 255;
    source[dst + 2] = (emission[i + 2] * alpha + 127) / 255;
  }
  if (!hasEmission) return;
  const initial = Math.min(width, radius + 1) * 3;
  for (let row = 0; row < source.length; row += stride) {
    let r = 0, g = 0, b = 0;
    for (let dx = 0; dx < initial; dx += 3) {
      r += source[row + dx]; g += source[row + dx + 1]; b += source[row + dx + 2];
    }
    for (let x = 0, at = row; x < width; x++, at += 3) {
      horizontal[at] = r; horizontal[at + 1] = g; horizontal[at + 2] = b;
      if (x >= radius) {
        const left = at - radius * 3;
        r -= source[left]; g -= source[left + 1]; b -= source[left + 2];
      }
      if (x + radius + 1 < width) {
        const right = at + (radius + 1) * 3;
        r += source[right]; g += source[right + 1]; b += source[right + 2];
      }
    }
  }

  sums.fill(0); // 255 × 17² can exceed a u16.
  for (let y = 0; y < Math.min(height, radius + 1); y++) {
    const row = y * stride;
    for (let i = 0; i < stride; i++) sums[i] += horizontal[row + i];
  }
  for (let y = 0, dst = 0; y < height; y++) {
    const remove = y >= radius ? (y - radius) * stride : -1;
    const insert = y + radius + 1 < height ? (y + radius + 1) * stride : -1;
    for (let i = 0; i < stride; i += 3, dst += 4) {
      const r = sums[i] * gain, g = sums[i + 1] * gain, b = sums[i + 2] * gain;
      const glow = Math.max(r, g, b);
      if (glow >= 0.5) {
        const alpha = output[dst + 3];
        const coverage = Math.max(alpha, Math.min(255, Math.round(glow)));
        output[dst] = (output[dst] * alpha + r * 255) / coverage;
        output[dst + 1] = (output[dst + 1] * alpha + g * 255) / coverage;
        output[dst + 2] = (output[dst + 2] * alpha + b * 255) / coverage;
        output[dst + 3] = coverage;
      }
      if (remove !== -1) {
        sums[i] -= horizontal[remove + i];
        sums[i + 1] -= horizontal[remove + i + 1];
        sums[i + 2] -= horizontal[remove + i + 2];
      }
      if (insert !== -1) {
        sums[i] += horizontal[insert + i];
        sums[i + 1] += horizontal[insert + i + 1];
        sums[i + 2] += horizontal[insert + i + 2];
      }
    }
  }
}
