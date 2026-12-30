import { agentFailure } from "./agentDrawing";
import type { Result } from "./errors";
import { tryCreateMaterial3D } from "./material3d/maps";
import { MAX_DEFAULT_FPS } from "./timeline/playback";
import { MAX_FRAMES, MAX_SIDE, type PixelDocument } from "./types";

/** Only the desktop can publish a tab. A create request has no file target. */
export type AgentCreate = {
  intent: "firstDrawing" | "newProject";
  expectedTabIds: string[];
  kind: "sprite" | "animation" | "material3d";
  name?: string | null;
  width: number;
  height: number;
  frames?: number | null;
  fps?: number | null;
  tileSize?: number | null;
};

export function matchesCreationTarget(spec: AgentCreate, tabs: readonly { id: string }[]) {
  if (spec.intent !== "newProject" && (spec.intent !== "firstDrawing" || tabs.length)) return false;
  const expected = new Set(spec.expectedTabIds);
  return expected.size === tabs.length && tabs.every(tab => expected.has(tab.id));
}

export function creationLabel(spec: AgentCreate, label: (zh: string, en: string) => string) {
  const size = `${spec.width}×${spec.height}`;
  if (spec.kind === "material3d") return spec.tileSize
    ? label(`3D 材质图集 · ${size} · 每格 ${spec.tileSize}×${spec.tileSize}`, `3D atlas · ${size} · ${spec.tileSize}×${spec.tileSize} cells`)
    : label(`3D 平铺材质 · ${size}`, `3D seamless material · ${size}`);
  if (spec.kind === "animation") return label(`动画 · ${size} · ${spec.frames} 帧`, `Animation · ${size} · ${spec.frames} frames`)
    + ` · ${spec.fps ?? 8} FPS`;
  return label(`像素画 · ${size}`, `Sprite · ${size}`);
}

export function buildAgentProject(spec: AgentCreate, name: string,
  freshDocument: (name: string, width: number, height: number, fps: number) => PixelDocument): Result<PixelDocument> {
  const { kind, width, height, frames, fps, tileSize } = spec;
  if (kind === "material3d") {
    const material = tryCreateMaterial3D(name, width, height, tileSize ?? 0);
    return material.ok ? { ok: true, value: material.value.doc } : material;
  }
  const inRange = (n: number, limit: number) => Number.isInteger(n) && n > 0 && n <= limit;
  if (!inRange(width, MAX_SIDE) || !inRange(height, MAX_SIDE) || !inRange(fps ?? 8, MAX_DEFAULT_FPS)
    || (kind === "animation" ? !inRange(frames ?? 0, MAX_FRAMES) : kind !== "sprite")) {
    return agentFailure("INVALID_ARGS", "Check project type, dimensions, frame count and FPS.");
  }
  const doc = freshDocument(name, width, height, fps ?? 8);
  // Empty frames use the same sparse cel store as a manually created canvas.
  if (kind === "animation" && frames) {
    const durationMs = doc.frames[0].durationMs;
    doc.frames = Array.from({ length: frames }, (_, i) => ({ id: `frm_${i}`, durationMs, cels: {}, events: [] }));
  }
  return { ok: true, value: doc };
}
