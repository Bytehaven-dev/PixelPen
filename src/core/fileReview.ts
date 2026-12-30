import { agentFrameList as frameRanges } from "./agentWriteScope";
import { AppError } from "./errors";
import type { PixelDocument } from "./types";

type Label = (zh: string, en: string) => string;
export type ClippedLayer = { layer: number; name: string; frames: string };
export type FileReview =
  | { kind: "upgrade"; path: string; reasons: string[] }
  | { kind: "clip"; path: string; layers: ClippedLayer[] };
export type FileChoice = "cancel" | "copy" | "overwrite" | "clip";

// The archive writer, not the normalized in-memory version, decides compatibility.
export function archiveUpgradeReasons(error: AppError, label: Label): string[] | undefined {
  if (error.code !== "CONFLICT") return;
  const features = (error.details as { archiveUpgrade?: unknown } | undefined)?.archiveUpgrade;
  if (!Array.isArray(features) || !features.length) return;
  return features.map(feature => {
    switch (feature) {
      case "material3d": return label("3D 材质", "3D materials");
      case "normalInvertY": return label("源法线为 −Y", "−Y source normals");
      case "layerFrameOrder": return label("装备槽位逐帧遮挡", "Per-frame slot order");
      case "socketFrameOrder": return label("挂点素材逐帧遮挡", "Per-frame attachment order");
      case "godotCanvasSpecular": return label("预设中的 Godot 高光转换", "Godot specular conversion in a preset");
      case "unityUrpLit": return label("预设中的 Unity URP 2D 受光预制体", "Unity URP 2D lit prefab in a preset");
      default: return label("新版工程属性", "New project properties");
    }
  });
}

// Use the source layer number as well as its name. Names may repeat, even in one group.
export function clippedLayers(doc: Pick<PixelDocument, "layers" | "frames">, clips: unknown): ClippedLayer[] {
  if (clips === undefined) return [];
  const invalid = () => new AppError("INVALID_RESPONSE", "Aseprite 裁切范围无效。");
  if (!clips || typeof clips !== "object" || Array.isArray(clips)) throw invalid();
  return Object.entries(clips).map(([key, frames]) => {
    const index = Number(key);
    if (String(index) !== key || !Number.isInteger(index) || !doc.layers[index]
      || !Array.isArray(frames) || !frames.length || frames.length > doc.frames.length
      || frames.some((frame, i) => !Number.isInteger(frame) || !doc.frames[frame] || (i > 0 && frames[i - 1] >= frame))) {
      throw invalid();
    }
    return { layer: index + 1, name: doc.layers[index].name, frames: frameRanges(frames) };
  });
}
