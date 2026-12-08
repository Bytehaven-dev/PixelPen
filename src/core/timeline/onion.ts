
import type { Layer, LayerId, PixelDocument } from "../types";

export type OnionSettings = {
  before: number;
  after: number;
  opacity: number;
  falloff: number;
  layers: "active" | "visible";
  placement: "below" | "above";
  beforeTint?: string;
  afterTint?: string;
};

export type OnionFrame = {
  frameIndex: number;
  distance: number;
  side: "before" | "after";
  tint: string;
  opacity: number;
  layerIds: readonly LayerId[];
  placement: OnionSettings["placement"];
};

export const DEFAULT_ONION_SETTINGS: Readonly<OnionSettings> = {
  before: 1, after: 0, opacity: 0.35, falloff: 0.25, layers: "visible", placement: "below",
};

function clamp(value: number, maximum: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(maximum, value)) : 0;
}

function isVisible(layer: Layer, layers: ReadonlyMap<LayerId, Layer>): boolean {
  let current: Layer | undefined = layer;
  for (let depth = 0; current && depth < layers.size; depth++) {
    if (!current.visible || current.opacity === 0) return false;
    if (current.parentId === null) return true;
    current = layers.get(current.parentId);
  }
  return false;
}

/** Returns farthest ghosts first so nearer ghosts remain legible when composited. */
export function getOnionFrames(
  doc: Pick<PixelDocument, "frames" | "layers" | "activeLayer">,
  currentFrame: number,
  settings: OnionSettings,
): OnionFrame[] {
  if (!Number.isInteger(currentFrame) || currentFrame < 0 || currentFrame >= doc.frames.length) return [];
  const candidates = settings.layers === "active" ? doc.layers.slice(doc.activeLayer, doc.activeLayer + 1) : doc.layers;
  const byId = new Map(doc.layers.map((layer) => [layer.id, layer]));
  const layerIds = candidates.filter((layer) => layer.kind === "raster" && isVisible(layer, byId)).map((layer) => layer.id);
  if (!layerIds.length) return [];

  const ghosts: OnionFrame[] = [];
  const before = Math.floor(clamp(settings.before, 3));
  const after = Math.floor(clamp(settings.after, 3));
  for (let distance = Math.max(before, after); distance > 0; distance--) {
    const opacity = clamp(settings.opacity, 1) * Math.max(0, 1 - clamp(settings.falloff, 1) * (distance - 1));
    if (opacity === 0) continue;
    if (distance <= before && currentFrame - distance >= 0) ghosts.push({
      frameIndex: currentFrame - distance, distance, side: "before", tint: settings.beforeTint ?? "#ec6090",
      opacity, layerIds, placement: settings.placement,
    });
    if (distance <= after && currentFrame + distance < doc.frames.length) ghosts.push({
      frameIndex: currentFrame + distance, distance, side: "after", tint: settings.afterTint ?? "#5bc5e8",
      opacity, layerIds, placement: settings.placement,
    });
  }
  return ghosts;
}
