import { materialWeight, mixMaterialByte } from "../atlasMaterials";
import { checkPixels } from "../drawing/pixels";
import { asRangeError, projectError } from "../projectErrors";
import type { Pixels, Point } from "../types";
import { addEmissionBloom, bloomIssue } from "./bloom";
import type { BloomOptions } from "./bloom";
import type { PbrFrame } from "./materialOps";

export type LightColor = readonly [r: number, g: number, b: number];
export type PbrLight = { color: LightColor; intensity: number };
export type PbrDirectionalLight = PbrLight & { azimuth: number; elevation: number };
export type PbrPointLight = PbrLight & { lx: number; ly: number; lz: number; radius: number };
export type CrtOptions = { scanline?: number; grille?: number };
export type PbrScene = {
  ambient: number;
  ambientColor?: LightColor;
  directional?: PbrDirectionalLight;
  points?: readonly PbrPointLight[];
  rim?: PbrLight;
  bloom?: BloomOptions | false;
  crt?: boolean | CrtOptions;
  invertY?: boolean;
};
export type PbrPreset = "daylight" | "dungeonTorch" | "moonlight" | "cyberNeon";
export const DEFAULT_SPECULAR_COLOR = [64, 64, 64, 255] as const;

// Canvas Y points down. Directional azimuth turns from right towards +Y (up).
// Keep the existing 5° minimum elevation when dragging to the edge.
const dragSpan = 85;
export function directionFromHandle(point: Point, width: number, height: number) {
  const x = (point.x - width / 2) / (width / 2);
  const y = (height / 2 - point.y) / (height / 2);
  return {
    azimuth: (Math.atan2(y, x) * 180 / Math.PI + 360) % 360,
    elevation: 90 - Math.min(1, Math.hypot(x, y)) * dragSpan,
  };
}

export function directionalHandle({ azimuth, elevation }: Pick<PbrDirectionalLight, "azimuth" | "elevation">,
  width: number, height: number) {
  const angle = azimuth * Math.PI / 180;
  const radius = (90 - elevation) / dragSpan;
  return { lx: width * (1 + Math.cos(angle) * radius) / 2, ly: height * (1 - Math.sin(angle) * radius) / 2 };
}

/** Preset point positions are canvas fractions; height and radius are fractions of its longest side. */
export const PBR_PRESETS: Readonly<Record<PbrPreset, Readonly<PbrScene>>> = {
  daylight: {
    ambient: 0.43, ambientColor: [225, 239, 255],
    directional: { azimuth: 125, elevation: 62, color: [255, 246, 218], intensity: 0.64 },
    rim: { color: [219, 244, 255], intensity: 0.07 },
  },
  dungeonTorch: {
    ambient: 0.16, ambientColor: [116, 136, 255],
    directional: { azimuth: 120, elevation: 35, color: [149, 160, 229], intensity: 0.14 },
    points: [{ lx: 0.31, ly: 0.45, lz: 0.22, radius: 0.72, color: [255, 153, 65], intensity: 1.15 }],
    rim: { color: [110, 132, 238], intensity: 0.1 },
  },
  moonlight: {
    ambient: 0.26, ambientColor: [104, 137, 234],
    directional: { azimuth: 68, elevation: 43, color: [159, 192, 255], intensity: 0.53 },
    rim: { color: [133, 193, 255], intensity: 0.18 },
  },
  cyberNeon: {
    ambient: 0.12, ambientColor: [158, 122, 231],
    directional: { azimuth: 93, elevation: 52, color: [174, 185, 250], intensity: 0.19 },
    points: [
      { lx: 0.19, ly: 0.36, lz: 0.2, radius: 0.57, color: [255, 70, 177], intensity: 0.94 },
      { lx: 0.77, ly: 0.56, lz: 0.19, radius: 0.64, color: [59, 226, 255], intensity: 1.06 },
    ],
    rim: { color: [246, 109, 219], intensity: 0.16 },
    bloom: { radius: 2, intensity: 0.85 },
  },
};

export function createPbrScene(preset: PbrPreset, width: number, height: number): PbrScene {
  const scene = structuredClone(PBR_PRESETS[preset]);
  const extent = Math.max(width, height);
  return { ...scene, points: scene.points?.map((point) => ({
    ...point, lx: point.lx * width, ly: point.ly * height, lz: Math.max(1, point.lz * extent), radius: point.radius * extent,
  })) ?? [] };
}

const white = [255, 255, 255] as const;
const components = Int32Array.from({ length: 256 }, (_, byte) => byte === 128 ? 0 : 2 * byte - 255);
const unit = (value: number) => Math.max(0, Math.min(1, value));
/** Check the complete scene before queueing, including disabled lights and effects. */
export function lightingSceneIssue(scene: PbrScene) {
  const points = scene.points ?? [];
  if (points.length > 3) return projectError("LIMIT_EXCEEDED", "最多可配置三盏点光源。", "Use at most three point lights.");
  if (scene.directional && ![scene.directional.azimuth, scene.directional.elevation].every(Number.isFinite)) {
    return projectError("INVALID_INPUT", "方向光角度须为有限数值。", "Directional light angles must be finite numbers.");
  }
  for (const { lx, ly, lz, radius } of points) {
    if (![lx, ly, lz, radius].every(Number.isFinite) || lz < 0 || radius <= 0) {
      return projectError("INVALID_INPUT", "点光源须设置有限坐标、非负高度与正数半径。",
        "Use finite coordinates, non-negative height and a positive radius for point lights.");
    }
  }
  const ambient = { color: scene.ambientColor ?? white, intensity: scene.ambient };
  for (const light of [ambient, scene.directional, scene.rim, ...points]) {
    if (light && (!Number.isFinite(light.intensity) || light.color?.length !== 3 || !light.color.every(Number.isFinite))) {
      return projectError("INVALID_INPUT", "光照颜色和强度须为有限数值。", "Light color values and intensity must be finite numbers.");
    }
  }
  if (scene.crt && typeof scene.crt === "object" && ![scene.crt.scanline ?? 0, scene.crt.grille ?? 0].every(Number.isFinite)) {
    return projectError("INVALID_INPUT", "扫描线和栅格强度须为有限数值。", "Scanline and grille strengths must be finite numbers.");
  }
  if (scene.bloom) return bloomIssue(scene.bloom);
}

const colorScale = (color: LightColor, intensity: number): LightColor => {
  const gain = Math.max(0, intensity);
  return [unit(color[0] / 255) * gain, unit(color[1] / 255) * gain, unit(color[2] / 255) * gain];
};

type PreparedLight = { x: number; y: number; z: number; color: LightColor; radiusSquared?: number };

const HALF_STEPS = 512;
const specularLobes = new Array<Float32Array | undefined>(256);

function specularLobe(smoothness: number): Float32Array {
  let row = specularLobes[smoothness];
  if (!row) {
    const gloss = smoothness / 255;
    const exponent = 4 + 124 * gloss * gloss;
    row = Float32Array.from({ length: HALF_STEPS + 1 }, (_, step) => (step / HALF_STEPS) ** exponent);
    specularLobes[smoothness] = row;
  }
  return row;
}

function prepareLights(scene: PbrScene): PreparedLight[] {
  const points = scene.points ?? [];
  const lights: PreparedLight[] = [];
  if (scene.directional) {
    const { azimuth, elevation, color, intensity } = scene.directional;
    const a = (azimuth % 360) * Math.PI / 180;
    const e = Math.max(0, Math.min(90, elevation)) * Math.PI / 180;
    const plane = Math.cos(e);
    // Tiny positive sin/cos residues at cardinal angles can enable an entire specular lobe.
    const axis = (v: number) => Math.abs(v) < 1e-12 ? 0 : v;
    if (intensity !== 0) lights.push({ x: axis(Math.cos(a) * plane), y: axis(Math.sin(a) * plane),
      z: Math.sin(e), color: colorScale(color, intensity) });
  }
  for (const { lx, ly, lz, radius, intensity, color } of points) {
    if (intensity !== 0) lights.push({ x: lx, y: ly, z: lz, color: colorScale(color, intensity), radiusSquared: radius ** 2 });
  }
  return lights;
}

function silhouetteRim(diffuse: Pixels, width: number, height: number, i: number, x: number, y: number): number {
  if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return 1;
  const stride = width * 4;
  const neighbor = Math.min(diffuse[i - 1], diffuse[i + 7], diffuse[i - stride + 3], diffuse[i + stride + 3]);
  return Math.max(0, 1 - neighbor / diffuse[i + 3]);
}

/** Render a straight-alpha preview with at most one directional and three point lights. */
export function renderMultiLight(frame: PbrFrame, width: number, height: number, scene: PbrScene): Pixels {
  const { diffuse, normal, emission, specular } = frame;
  checkPixels(diffuse, width, height);
  if (normal) checkPixels(normal, width, height);
  if (emission) checkPixels(emission, width, height);
  if (specular) checkPixels(specular, width, height);
  const issue = lightingSceneIssue(scene);
  if (issue) throw asRangeError(issue);
  const lights = prepareLights(scene);
  const ambient = colorScale(scene.ambientColor ?? white, scene.ambient);
  const rim = scene.rim?.intensity ? colorScale(scene.rim.color, scene.rim.intensity) : null;
  const invertY = scene.invertY ? -1 : 1;
  const output = new Uint8ClampedArray(diffuse.length);
  const defaultSpecular = DEFAULT_SPECULAR_COLOR[0];
  const defaultSmoothness = DEFAULT_SPECULAR_COLOR[1];

  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      const alpha = diffuse[i + 3];
      const glow = emission?.[i + 3] ?? 0;
      const coverage = Math.max(alpha, glow);
      if (!coverage) continue;
      let lr = ambient[0], lg = ambient[1], lb = ambient[2];
      let sr = 0, sg = 0, sb = 0;
      if (alpha && (lights.length || rim)) {
        let nx = 0, ny = 0, nz = 1;
        if (normal?.[i + 3] && (normal[i] !== 128 || normal[i + 1] !== 128 || normal[i + 2] !== 255)) {
          const weight = materialWeight(normal[i + 3], alpha);
          const r = components[mixMaterialByte(128, normal[i], weight)];
          const g = components[mixMaterialByte(128, normal[i + 1], weight)];
          const b = components[mixMaterialByte(255, normal[i + 2], weight)];
          const length = Math.sqrt(r * r + g * g + b * b);
          if (length) { nx = r / length; ny = g * invertY / length; nz = b / length; }
        }
        let strength: number = defaultSpecular, smoothness: number = defaultSmoothness;
        if (specular?.[i + 3]) {
          const weight = materialWeight(specular[i + 3], alpha);
          strength = mixMaterialByte(defaultSpecular, specular[i], weight);
          smoothness = mixMaterialByte(defaultSmoothness, specular[i + 1], weight);
        }
        const lobe = specularLobes[smoothness] ?? specularLobe(smoothness);
        for (const light of lights) {
          let { x: lx, y: ly, z: lz } = light;
          let attenuation = 1;
          if (light.radiusSquared !== undefined) {
            lx -= x + 0.5;
            ly = y + 0.5 - ly;
            const radial = lx * lx + ly * ly;
            if (radial >= light.radiusSquared) continue;
            const falloff = 1 - radial / light.radiusSquared;
            attenuation = falloff * falloff;
            const square = radial + lz * lz;
            if (square === 0) continue;
            const inverse = 1 / Math.sqrt(square);
            lx *= inverse; ly *= inverse; lz *= inverse;
          }
          const dot = nx * lx + ny * ly + nz * lz;
          if (dot <= 0) continue;
          const direct = dot * attenuation;
          const half = HALF_STEPS * unit((dot + nz) / Math.sqrt(2 + 2 * lz));
          const sample = Math.min(HALF_STEPS - 1, Math.floor(half));
          const spec = lobe[sample] + (lobe[sample + 1] - lobe[sample]) * (half - sample);
          const shine = strength * spec * attenuation;
          const [r, g, b] = light.color;
          lr += direct * r; lg += direct * g; lb += direct * b;
          sr += shine * r; sg += shine * g; sb += shine * b;
        }
        if (rim) {
          const edge = Math.max((1 - unit(nz)) ** 2, silhouetteRim(diffuse, width, height, i, x, y)) * 255;
          sr += rim[0] * edge; sg += rim[1] * edge; sb += rim[2] * edge;
        }
      }
      output[i] = ((diffuse[i] * lr + sr) * alpha + (emission?.[i] ?? 0) * glow) / coverage;
      output[i + 1] = ((diffuse[i + 1] * lg + sg) * alpha + (emission?.[i + 1] ?? 0) * glow) / coverage;
      output[i + 2] = ((diffuse[i + 2] * lb + sb) * alpha + (emission?.[i + 2] ?? 0) * glow) / coverage;
      output[i + 3] = coverage;
    }
  }
  if (emission && scene.bloom) addEmissionBloom(output, emission, width, height, scene.bloom);
  if (scene.crt) applyCrtInPlace(output, width, height, scene.crt === true ? undefined : scene.crt);
  return output;
}

function applyCrtInPlace(
  output: Pixels, width: number, height: number, { scanline = 0.18, grille = 0.09 }: CrtOptions = {},
): Pixels {
  for (let y = 0, i = 0; y < height; y++) {
    const row = y % 2 ? 1 - unit(scanline) : 1;
    const dim = row * (1 - unit(grille));
    for (let x = 0; x < width; x++, i += 4) {
      const phase = x % 3;
      output[i] *= phase === 0 ? row : dim;
      output[i + 1] *= phase === 1 ? row : dim;
      output[i + 2] *= phase === 2 ? row : dim;
    }
  }
  return output;
}

export function applyCrtFilter(
  pixels: Pixels, width: number, height: number, options: CrtOptions = {},
): Pixels {
  checkPixels(pixels, width, height);
  return applyCrtInPlace(pixels.slice(), width, height, options);
}
