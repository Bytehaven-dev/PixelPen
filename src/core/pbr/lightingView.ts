import { DEFAULT_NORMAL_GENERATION } from "../normal/generator";
import type { NormalGenerationOptions } from "../normal/generator";
import { FLAT_NORMAL_COLOR } from "../normal/encoding";
import type { PbrBrushView } from "./materialOps";
import { createPbrScene } from "./multiLight";
import type { PbrPreset, PbrScene } from "./multiLight";
import { MAX_SIDE } from "../types";

export function canPreviewLighting(width: number, height: number) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE;
}

export function lightingSizeLimit(english: boolean) {
  return english ? `Lighting supports up to ${MAX_SIDE} × ${MAX_SIDE} px.`
    : `光照仅支持 ${MAX_SIDE} × ${MAX_SIDE} 像素以内的画布。`;
}

export type PbrLightingView = PbrBrushView & {
  generation: Omit<NormalGenerationOptions, "invertY">;
  previewLighting: boolean;
  scene: PbrScene;
  preset: PbrPreset | "";
};

/** Keep scene identity stable for cached previews. Undo and tab changes resolve
 * against the document each time, even when the light panel is closed. */
export function sceneForNormalSource(scene: PbrScene, invertY: boolean): PbrScene {
  return Boolean(scene.invertY) === invertY ? scene : { ...scene, invertY };
}

export function createPbrLightingView(width: number, height: number): PbrLightingView {
  const { bevelWidth, strength, profile } = DEFAULT_NORMAL_GENERATION;
  return {
    channel: "diffuse", normalColor: FLAT_NORMAL_COLOR, emissionColor: "#FFAC51", emissionStrength: 1,
    specularPreset: "metal", generation: { bevelWidth, strength, profile }, previewLighting: false,
    scene: createPbrScene("daylight", width, height), preset: "daylight",
  };
}
