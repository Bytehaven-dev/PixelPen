import { checkPixels, pixelWords } from "../drawing/pixels";
import { projectRangeError } from "../projectErrors";
import type { Pixels } from "../types";

export type PointLightOptions = {
  /** Pixel-edge coordinates of the draggable light. Y increases down the canvas. */
  lx: number;
  ly: number;
  /** Height above the drawing plane in source pixels. */
  lz: number;
  /** RGB bytes. Defaults to white. */
  color?: readonly [r: number, g: number, b: number];
  ambient?: number;
  specular?: number;
  invertY?: boolean;
};

const white = [255, 255, 255] as const;
const components = Int32Array.from({ length: 256 }, (_, byte) => byte === 128 ? 0 : 2 * byte - 255);
const inverseLengths = Float32Array.from({ length: 3 * 255 ** 2 + 1 }, (_, square) => square ? 1 / Math.sqrt(square) : 0);

// Packed reads and writes preserve the project's byte order on either CPU endianness.
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const rShift = littleEndian ? 0 : 24;
const gShift = littleEndian ? 8 : 16;
const bShift = littleEndian ? 16 : 8;
const aShift = littleEndian ? 24 : 0;
const alphaMask = 255 << aShift;
const flat = (128 << rShift) | (128 << gShift) | (255 << bShift);

function unit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Shade a straight-alpha frame with a point light and an orthographic viewer at +Z. */
export function renderPointLight(
  diffuse: Pixels, normal: Pixels | null, width: number, height: number, light: PointLightOptions, rowOffset = 0,
): Pixels {
  checkPixels(diffuse, width, height);
  if (normal) checkPixels(normal, width, height);
  const { lx, ly, lz, color = white, ambient = 0.25, specular = 0.22, invertY = false } = light;
  if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(lz) || lz < 0) {
    throw projectRangeError("INVALID_INPUT", "点光源的坐标须为有限数值，高度不能为负。", "A point light needs finite coordinates and nonnegative height.");
  }

  const result = new Uint8ClampedArray(diffuse.length);
  const output = pixelWords(result);
  const albedo = pixelWords(diffuse);
  const normals = normal ? pixelWords(normal) : null;
  const ambientFloor = unit(ambient);
  const specularStrength = unit(specular) * 255;
  const red = unit(color[0] / 255);
  const green = unit(color[1] / 255);
  const blue = unit(color[2] / 255);
  const lightHeightSquared = lz * lz;
  const firstDx = lx - 0.5;
  const neutralLight = red === green && green === blue;
  const ySign = invertY ? -1 : 1;

  for (let y = 0, i = 0; y < height; y++) {
    const dy = y + rowOffset + 0.5 - ly;
    const yzSquared = dy * dy + lightHeightSquared;
    for (let x = 0; x < width; x++, i++) {
      const pixel = albedo[i];
      const alpha = pixel & alphaMask;
      if (alpha === 0) continue;
      const dx = firstDx - x;
      const lightLengthSquared = dx * dx + yzSquared;
      const invLightLength = lightLengthSquared > 0 ? 1 / Math.sqrt(lightLengthSquared) : 0;
      const lightZ = lz * invLightLength;
      let dot = lightZ;
      let normalZ = 1;
      const packedNormal = normals ? normals[i] : 0;
      if ((packedNormal & alphaMask) && (packedNormal & ~alphaMask) !== flat) {
        const nx = components[(packedNormal >>> rShift) & 255];
        const ny = components[(packedNormal >>> gShift) & 255] * ySign;
        const nz = components[(packedNormal >>> bShift) & 255];
        const invNormalLength = inverseLengths[nx * nx + ny * ny + nz * nz];
        if (invNormalLength) {
          normalZ = nz * invNormalLength;
          dot = (nx * dx + ny * dy + nz * lz) * invLightLength * invNormalLength;
        }
      }

      const direct = Math.max(0, dot - ambientFloor);
      let shine = 0;
      if (specularStrength && dot > 0 && dot + normalZ > 0) {
        // For an orthographic viewer, |L + V|² is 2 + 2 Lz. A flat normal simplifies (N·H)².
        const halfDot = dot + normalZ;
        const h2 = normalZ === 1 ? (1 + lightZ) * 0.5 : (halfDot * halfDot) / (2 + 2 * lightZ);
        const h4 = h2 * h2;
        const h8 = h4 * h4;
        shine = specularStrength * h8 * h8;
      }

      const r = (pixel >>> rShift) & 255;
      const g = (pixel >>> gShift) & 255;
      const b = (pixel >>> bShift) & 255;
      const diffuseR = ambientFloor + direct * red;
      const shineR = shine * red + 0.5;
      const outR = Math.min(255, r * diffuseR + shineR);
      const outG = Math.min(255, neutralLight ? g * diffuseR + shineR : g * (ambientFloor + direct * green) + shine * green + 0.5);
      const outB = Math.min(255, neutralLight ? b * diffuseR + shineR : b * (ambientFloor + direct * blue) + shine * blue + 0.5);
      output[i] = alpha | (outR << rShift) | (outG << gShift) | (outB << bShift);
    }
  }
  return result;
}
