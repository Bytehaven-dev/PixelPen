import { DEFAULT_NORMAL_GENERATION } from "../normal/generator";
import type { NormalGenerationOptions } from "../normal/generator";
import { FLAT_NORMAL_COLOR } from "../normal/encoding";
import type { PbrBrushView } from "./materialOps";
import { createPbrScene } from "./multiLight";
import type { PbrPreset, PbrScene } from "./multiLight";

export type PbrLightingView = PbrBrushView & {
  generation: Omit<NormalGenerationOptions, "invertY">;
  previewLighting: boolean;
  scene: PbrScene;
  preset: PbrPreset | "";
};

export function createPbrLightingView(width: number, height: number): PbrLightingView {
  const { bevelWidth, strength, profile } = DEFAULT_NORMAL_GENERATION;
  return {
    channel: "diffuse", normalColor: FLAT_NORMAL_COLOR, emissionColor: "#FFAC51", emissionStrength: 1,
    specularPreset: "metal", generation: { bevelWidth, strength, profile }, previewLighting: false,
    scene: createPbrScene("daylight", width, height), preset: "daylight",
  };
}
