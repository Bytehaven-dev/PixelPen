import type { DocTab } from "./workspace";
import type { PixelDocument, Rect } from "./types";
import { isLayerEffectivelyLocked } from "./layers/tree";

/** Private desktop IPC. Never accept a write scope from an Agent request. */
export type AgentWriteMask = {
  width: number;
  height: number;
  frameIds: string[];
  layerId: string;
  bounds: Rect;
  bits: string;
};
export type AgentWriteScope = { mask: AgentWriteMask; pixels: number };
export type AgentScopeInfo = {
  layerId: string;
  frames: number[];
  bounds: Rect;
  pixelsPerFrame: number;
  valid: boolean;
  strokesOnly: true;
};

export function writableAgentLayer(doc: PixelDocument, index: number) {
  return doc.layers[index]?.kind === "raster" && !isLayerEffectivelyLocked(doc.layers, index);
}

/** Freeze the actual mask, not a reference to a mutable marquee or its box. */
export function captureAgentScope(tab: DocTab, selected: readonly string[], layerId: string): AgentWriteScope | null {
  const { doc, activeFrame, selection } = tab;
  const layer = doc.layers.findIndex(l => l.id === layerId);
  if (!selection || !writableAgentLayer(doc, layer)) return null;
  const frameIds = [...new Set(selected.length ? selected : [doc.frames[activeFrame].id])];
  const available = new Set(doc.frames.map(f => f.id));
  if (frameIds.some(id => !available.has(id))) return null;
  const { bounds, mask } = selection;
  const { x, y, w, h } = bounds;
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0
    || x + w > doc.width || y + h > doc.height || mask.length !== w * h) return null;
  const bits = new Uint8Array(Math.ceil(mask.length / 8));
  let pixels = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    bits[i >> 3] |= 1 << (i & 7);
    pixels++;
  }
  if (!pixels) return null;
  let binary = "";
  for (let offset = 0; offset < bits.length; offset += 8192) {
    binary += String.fromCharCode(...bits.subarray(offset, offset + 8192));
  }
  return { pixels, mask: { width: doc.width, height: doc.height, frameIds, layerId,
    bounds: { x, y, w, h }, bits: btoa(binary) } };
}

/** Public status uses current zero-based indices. Detached targets stay blocked. */
export function agentScopeInfo(doc: PixelDocument, scope?: AgentWriteScope): AgentScopeInfo | undefined {
  if (!scope) return;
  const { width, height, layerId, frameIds, bounds } = scope.mask;
  const ids = new Set(frameIds);
  const frames = doc.frames.flatMap((frame, i) => ids.has(frame.id) ? [i] : []);
  const valid = doc.width === width && doc.height === height && frames.length === ids.size
    && writableAgentLayer(doc, doc.layers.findIndex(l => l.id === layerId));
  return { layerId, frames, valid, bounds, pixelsPerFrame: scope.pixels, strokesOnly: true };
}

export function agentFrameList(indices: readonly number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i];
    while (indices[i + 1] === indices[i] + 1) i++;
    parts.push(start === indices[i] ? String(start + 1) : `${start + 1}–${indices[i] + 1}`);
  }
  return parts.join(", ");
}
