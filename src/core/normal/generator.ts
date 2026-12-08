import { checkPixels } from "../drawing/pixels";
import type { Pixels } from "../types";
import { encodeNormalChannel } from "./encoding";

export type NormalProfile = "smooth" | "bevel" | "pillow";
export type NormalGenerationOptions = {
  bevelWidth: number;
  strength: number;
  profile: NormalProfile;
  invertY?: boolean;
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

function heightSamples({ bevelWidth, strength, profile }: NormalGenerationOptions): Float32Array {
  if (!Number.isFinite(bevelWidth) || !Number.isFinite(strength)) {
    throw new RangeError("Normal bevel width and strength must be finite.");
  }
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

/** Exact Euclidean distances inside the silhouette, with one transparent pixel of padding. */
function silhouetteHeights(diffuse: Pixels, width: number, height: number, samples: Float32Array): Float32Array {
  const stride = width + 2;
  const verticalDistances = new Float64Array(stride * (height + 2));
  for (let x = 1; x <= width; x++) {
    let nearest = 0;
    for (let y = 1; y <= height; y++) {
      if (diffuse[((y - 1) * width + x - 1) * 4 + 3] === 0) nearest = y;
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
    }
  }
  return heights;
}

/** Bake a tangent-space normal map from the visible alpha silhouette. */
export function generateNormalMap(
  diffuse: Pixels, width: number, height: number, options: NormalGenerationOptions = DEFAULT_NORMAL_GENERATION,
  heightOffsets?: Float32Array,
): Pixels {
  checkPixels(diffuse, width, height);
  const heights = silhouetteHeights(diffuse, width, height, heightSamples(options));
  const stride = width + 2;
  if (heightOffsets) {
    if (heightOffsets.length !== width * height) throw new RangeError("高度场尺寸与画布不符。");
    for (let y = 0, index = 0; y < height; y++) {
      for (let x = 0; x < width; x++, index++) {
        if (diffuse[index * 4 + 3]) heights[(y + 1) * stride + x + 1] += heightOffsets[index];
      }
    }
  }
  const normal = new Uint8ClampedArray(diffuse.length);
  const yDirection = options.invertY ? -0.5 : 0.5;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0, sample = (y + 1) * stride + 1; x < width; x++, sample++, i += 4) {
      const alpha = diffuse[i + 3];
      if (alpha === 0) continue;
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
