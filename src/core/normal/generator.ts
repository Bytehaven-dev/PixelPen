import { mod } from "../drawing/geometry";
import { checkPixels } from "../drawing/pixels";
import { asRangeError, projectError } from "../projectErrors";
import type { Pixels } from "../types";
import { encodeNormalChannel } from "./encoding";

export type NormalProfile = "smooth" | "bevel" | "pillow";
export type NormalGenerationOptions = {
  bevelWidth: number;
  strength: number;
  profile: NormalProfile;
  /** Inclusive silhouette threshold, in source alpha bytes. */
  alphaThreshold?: number;
  invertY?: boolean;
  wrapX?: boolean;
  wrapY?: boolean;
};

export const DEFAULT_NORMAL_GENERATION: Readonly<NormalGenerationOptions> = Object.freeze({
  bevelWidth: 3, strength: 1, profile: "smooth", invertY: false,
});

export function createFlatNormalMap(diffuse: Pixels, width: number, height: number): Pixels {
  checkPixels(diffuse, width, height);
  const normal = new Uint8ClampedArray(diffuse.length);
  for (let i = 0; i < normal.length; i += 4) {
    if (diffuse[i + 3] === 0) continue;
    normal[i] = normal[i + 1] = 128;
    normal[i + 2] = 255;
    normal[i + 3] = diffuse[i + 3];
  }
  return normal;
}

/** Validate once before copying any frame data or reusing a trial. */
export function normalGenerationIssue({ bevelWidth, strength, alphaThreshold = 1 }: NormalGenerationOptions) {
  if (!Number.isInteger(alphaThreshold) || alphaThreshold < 1 || alphaThreshold > 255) {
    return projectError("INVALID_INPUT", "法线透明度阈值须为 1 至 255 之间的整数。",
      "Use an integer between 1 and 255 for the normal alpha threshold.");
  }
  if (!Number.isFinite(bevelWidth) || !Number.isFinite(strength)) {
    return projectError("INVALID_INPUT", "法线斜面宽度和强度须为有限数值。", "Normal bevel width and strength must be finite.");
  }
}

function heightSamples({ bevelWidth, strength, profile }: NormalGenerationOptions): Float32Array {
  const width = Math.min(16, Math.max(1, bevelWidth));
  const amplitude = width * Math.min(2, Math.max(0.1, strength));
  const heights = new Float32Array(Math.ceil((width + 0.5) ** 2) + 1);
  for (let squared = 1; squared < heights.length; squared++) {
    const ratio = Math.min(1, (Math.sqrt(squared) - 0.5) / width);
    if (profile === "pillow") heights[squared] = amplitude * Math.sqrt(ratio * (2 - ratio));
    else if (profile === "smooth") heights[squared] = amplitude * ratio * ratio * (3 - 2 * ratio);
    else heights[squared] = amplitude * ratio;
  }
  return heights;
}

/** The outer transparent ring must be beyond the bevel's reach even for the
 * neighbouring samples used by the gradient. A bounded halo works for tiny
 * repeating motifs too, where one extra copy may be narrower than the bevel. */
function silhouetteHeights(
  diffuse: Pixels, sourceWidth: number, sourceHeight: number, options: NormalGenerationOptions, threshold: number,
  offsets?: Float32Array,
) {
  const samples = heightSamples(options);
  const radius = Math.ceil(Math.sqrt(samples.length - 1));
  const padX = options.wrapX ? radius : 0, padY = options.wrapY ? radius : 0;
  const width = sourceWidth + 2 * padX, height = sourceHeight + 2 * padY;
  const columns = Int32Array.from({ length: width + 1 }, (_, x) => mod(x - 1 - padX, sourceWidth));
  const rows = Int32Array.from({ length: height + 1 }, (_, y) => mod(y - 1 - padY, sourceHeight) * sourceWidth);
  const stride = width + 2;
  const verticalDistances = new Float64Array(stride * (height + 2));
  for (let x = 1; x <= width; x++) {
    let nearest = 0;
    for (let y = 1; y <= height; y++) {
      if (diffuse[(rows[y] + columns[x]) * 4 + 3] < threshold) nearest = y;
      verticalDistances[y * stride + x] = (y - nearest) ** 2;
    }
    nearest = height + 1;
    for (let y = height; y >= 1; y--) {
      const index = y * stride + x;
      if (verticalDistances[index] === 0) nearest = y;
      verticalDistances[index] = Math.min(verticalDistances[index], (y - nearest) ** 2);
    }
  }

  const heights = new Float32Array(verticalDistances.length);
  const sites = new Int32Array(stride);
  const boundaries = new Float64Array(stride + 1);
  boundaries[0] = -Infinity;

  for (let y = 1; y <= height; y++) {
    const row = y * stride;
    let end = 0;
    sites[0] = 0;
    boundaries[1] = Infinity;
    // Each column contributes the parabola verticalDistance² + (x - column)².
    // Keep its first intersection only if it belongs to the lower envelope.
    for (let x = 1; x < stride; x++) {
      const parabola = verticalDistances[row + x] + x * x;
      let previous = sites[end];
      let intersection = (parabola - verticalDistances[row + previous] - previous * previous) / (2 * (x - previous));
      while (intersection <= boundaries[end]) {
        previous = sites[--end];
        intersection = (parabola - verticalDistances[row + previous] - previous * previous) / (2 * (x - previous));
      }
      sites[++end] = x;
      boundaries[end] = intersection;
      boundaries[end + 1] = Infinity;
    }

    let site = 0;
    for (let x = 1; x <= width; x++) {
      while (boundaries[site + 1] < x) site++;
      const nearest = sites[site];
      const distanceSquared = verticalDistances[row + nearest] + (x - nearest) ** 2;
      heights[row + x] = samples[Math.min(samples.length - 1, distanceSquared)];
      if (offsets && distanceSquared) heights[row + x] += offsets[rows[y] + columns[x]];
    }
  }
  return { heights, stride, origin: (padY + 1) * stride + padX + 1 };
}

/** Bake a tangent-space normal map from the visible alpha silhouette. */
export function generateNormalMap(
  diffuse: Pixels, width: number, height: number, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION,
  heightOffsets?: Float32Array,
): Pixels {
  checkPixels(diffuse, width, height);
  if (heightOffsets && heightOffsets.length !== width * height) throw projectError("INTERNAL", "高度场尺寸与画布不符。", "The height field size does not match the canvas.");
  const issue = normalGenerationIssue(options);
  if (issue) throw asRangeError(issue);
  const threshold = options.alphaThreshold ?? 1;
  const { heights, stride, origin } = silhouetteHeights(diffuse, width, height, options, threshold, heightOffsets);
  const normal = new Uint8ClampedArray(diffuse.length);
  const yDirection = options.invertY ? -0.5 : 0.5;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0, sample = origin + y * stride; x < width; x++, sample++, i += 4) {
      const alpha = diffuse[i + 3];
      if (alpha < threshold) continue;
      const nx = (heights[sample - 1] - heights[sample + 1]) * 0.5;
      const ny = (heights[sample + stride] - heights[sample - stride]) * yDirection;
      const nz = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      normal[i] = encodeNormalChannel(nx * nz);
      normal[i + 1] = encodeNormalChannel(ny * nz);
      normal[i + 2] = encodeNormalChannel(nz);
      normal[i + 3] = alpha;
    }
  }
  return normal;
}
