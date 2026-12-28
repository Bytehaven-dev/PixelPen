import { compositeFrame } from "./compositor";
import type { CompositeFrameOptions } from "./compositor";
import type { Frame, PixelDocument, Pixels } from "./types";
import { isTabDirty } from "./workspace";
import type { DocTab } from "./workspace";

export type DrawingSpeed = "instant" | "slow" | "normal" | "fast";
export type DrawingOutcome = "completed" | "skipped" | "cancelled";
export type DrawingInfo = { startedAtMs: number; label: string } & (
  | { mode: "playback"; durationMs: number }
  | { mode: "stream"; opCount: number; savedOpCount: number }
);
export type StreamStep = { action: "begin" | "append" | "finish" | "cancel" | "interrupt"; seq?: number | null; count: number };
export type StreamSave = { kind: "none" | "discarded" | "draft" | "project" | "recovery"; recoveryId?: string; error?: string };
type PenTip = { cel: string; x: number; y: number };
type StreamTarget = { id: string; revision: number; activeFrame: number; activeLayer: number };

export function drawingDuration(count: number, speed: DrawingSpeed, durationMs?: number | null) {
  if (!count || speed === "instant" || durationMs === 0) return 0;
  if (durationMs != null) return Math.min(12000, Math.max(1, durationMs));
  const normal = Math.min(6000, Math.round(320 + Math.sqrt(count) * 135));
  return Math.round(normal * (speed === "slow" ? 2 : speed === "fast" ? 0.5 : 1));
}

export function resolveAgentTarget<T extends { id: string; path: string | null }>(
  tabs: readonly T[], active: string | null, assigned: string | null,
  request: { tabId?: string | null; path?: string | null }, pathKey: (path: string) => string,
): T | undefined {
  const { tabId, path } = request;
  const wanted = tabId ?? (path ? null : assigned ?? active);
  if (!wanted && !path) return undefined;
  return tabs.find(item => (wanted === null || item.id === wanted)
    && (!path || (item.path && pathKey(item.path) === pathKey(path))));
}

// Tile grids use a separate store. An identical ID on a tile layer is never
// a reference to the raster being drawn, even in the same frame.
const rasterLayers = new WeakMap<PixelDocument["layers"], Set<string>>();
function rasterLayer(doc: PixelDocument, id: string) {
  if (!doc.layers) return true;
  let layers = rasterLayers.get(doc.layers);
  if (!layers) {
    layers = new Set(doc.layers.filter(l => l.kind === "raster").map(l => l.id));
    rasterLayers.set(doc.layers, layers);
  }
  return layers.has(id);
}

function rasterEntries(doc: PixelDocument, frame: Frame) {
  return Object.entries(frame.cels).filter(([layer]) => rasterLayer(doc, layer));
}

function traceBytes(data: string) {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

// The Rust rasterizer sends one ordered (cel slot + pixel index, RGBA) pair per
// changed pixel. The playback store is private, never part of history or saves.
export function decodeStrokes(metadata: string, before: PixelDocument, after: PixelDocument) {
  const { cels, data, bindings, previous } = JSON.parse(metadata) as {
    cels: string[]; data: string; bindings?: [string, string][]; previous?: string;
  };
  const bytes = traceBytes(data);
  const view = new DataView(bytes.buffer);
  const writes = bytes.byteLength / 8;
  if (!Number.isInteger(writes) || !writes || before.width !== after.width || before.height !== after.height) {
    throw new Error("Invalid drawing trace");
  }
  const { width, height } = after;
  const base = bindings ? before : after;
  const celStore = new Map(base.celStore);
  const preview = { ...base, celStore };
  const slots = new Map(cels.map((id, slot) => [id, slot]));
  const versions = new Map<string, number>();
  const targets: (Pixels | undefined)[] = [];
  const original = new Map(before.frames.map(frame => [frame.id, frame]));
  if (bindings) {
    // A subsequent copy/filter can replace or relink the painted slot. Keep
    // its real address until the final atomic transition to the candidate.
    const indices = indexFrames(before.frames);
    preview.frames = before.frames.slice();
    for (const [slot, [id, layer]] of bindings.entries()) {
      const index = indices.get(id);
      if (index === undefined || !rasterLayer(before, layer)) {
        // A structural edit also created the target. No drawable starting slot.
        return { length: 0, advance() {}, ...drawingFrame(after, () => null, () => 0, versions) };
      }
      const frame = preview.frames[index];
      preview.frames[index] = { ...frame, cels: { ...frame.cels, [layer]: cels[slot] } };
    }
  }
  for (const frame of preview.frames) {
    for (const [layer, cel] of rasterEntries(preview, frame)) {
      const slot = slots.get(cel);
      if (slot === undefined || targets[slot]) continue;
      const oldId = original.get(frame.id)?.cels[layer];
      const old = previous ? after.celStore.get(cel) : oldId ? before.celStore.get(oldId) : undefined;
      const buffer = old?.slice() ?? new Uint8ClampedArray(width * height * 4);
      targets[slot] = buffer;
      celStore.set(cel, buffer);
    }
  }
  if (previous) {
    // When transforms precede the ink, the editor's original pixels would be
    // wrong. Undo only the recorded ink on the private candidate copy.
    const prior = traceBytes(previous);
    if (prior.length !== writes * 4) throw new Error("Invalid drawing trace");
    for (let i = writes - 1; i >= 0; i--) {
      const key = view.getUint32(i * 8, true);
      targets[key >>> 20]?.set(prior.subarray(i * 4, i * 4 + 4), (key & 0xfffff) * 4);
    }
  }

  const length = writes + (bindings ? 1 : 0);
  let written = 0;
  let cursor: PenTip | null = null;
  function advance(to: number) {
    if (bindings && to >= length && written < length) {
      written = length;
      cursor = null;
      for (const id of after.celStore.keys()) versions.set(id, written);
      Object.assign(playback, drawingFrame(after, () => null, () => written, versions));
      return;
    }
    const end = Math.min(writes, to);
    for (; written < end; written++) {
      const offset = written * 8;
      const key = view.getUint32(offset, true);
      const slot = key >>> 20, index = key & 0xfffff;
      const target = targets[slot];
      // Removed layers and frames have no visible destination in the final project.
      if (!target || index >= width * height) continue;
      target.set(bytes.subarray(offset + 4, offset + 8), index * 4);
      versions.set(cels[slot], written + 1);
      if (written === end - 1) cursor = { cel: cels[slot], x: index % width, y: Math.floor(index / width) };
    }
  }
  const playback = { length, advance, ...drawingFrame(preview, () => cursor, () => written, versions, slots) };
  return playback;
}

// Raster-only appends normally keep the frame list. Reuse its index across
// steps without retaining completed documents or earlier drawings.
const frameIndices = new WeakMap<PixelDocument["frames"], Map<string, number>>();
function indexFrames(frames: PixelDocument["frames"]) {
  let indices = frameIndices.get(frames);
  if (!indices) {
    indices = new Map(frames.map((frame, i) => [frame.id, i]));
    frameIndices.set(frames, indices);
  }
  return indices;
}

function drawingFrame(preview: PixelDocument, currentTip: () => PenTip | null,
  version: () => number, versions: ReadonlyMap<string, number>, slots?: ReadonlyMap<string, number>) {
  const indices = indexFrames(preview.frames);
  function frameIndex(id: string) {
    const frame = indices.get(id) ?? -1;
    return frame >= 0 && (!slots || rasterEntries(preview, preview.frames[frame]).some(([, cel]) => slots.has(cel))) ? frame : -1;
  }
  function tip(frame: number) {
    const cursor = currentTip();
    return cursor && frame >= 0 && rasterEntries(preview, preview.frames[frame])
      .some(([, cel]) => cel === cursor.cel) ? cursor : null;
  }
  // The board and inspector usually display the same frame, so render it once.
  let cache: { written: number; frame: number; variant: string | null; pixels: Pixels } | undefined;
  function render(frame: number, variant: string | null, refs?: CompositeFrameOptions["referenceImages"]) {
    if (refs?.size) return compositeFrame(preview, frame, { variantId: variant, referenceImages: refs });
    const written = version();
    if (!cache || written !== cache.written || frame !== cache.frame || variant !== cache.variant) {
      cache = { written, frame, variant, pixels: compositeFrame(preview, frame, { variantId: variant, forExport: true }) };
    }
    return cache.pixels;
  }
  return { preview, frameIndex, tip, render, currentTip, version, versions };
}

// Each acknowledged step is an immutable replacement. No interpolation, clocks or
// pending tail of future operations. An old request cannot overwrite a newer draft.
export type StreamDrawing = ReturnType<typeof streamDrawing>;
export type AgentDrawing = ReturnType<typeof startDrawing> | StreamDrawing;
export const STREAM_IDLE_MS = 180_000;

type DrawingTarget = { frameId: string; layerId: string; frameIndex: number; celId: string };
export type AgentDisplay = {
  readonly doc: PixelDocument;
  readonly version: number;
  readonly target: DrawingTarget | null;
  frame(index: number): number;
  frameVersion(index: number): number;
  celVersion(id: string): number;
};

// Index only the current tip, shared across all subscribers and playback ticks.
// A linked cel is detached by the rasterizer before ink reaches the draft.
const lastTip = new WeakMap<PixelDocument["frames"], { id: string; frameId: string; layerId: string }>();
function locateTip(draft: PixelDocument, doc: PixelDocument, tip: PenTip | null): DrawingTarget | null {
  if (!tip) return null;
  let hit = lastTip.get(draft.frames);
  if (hit?.id !== tip.cel) {
    hit = undefined;
    for (const frame of draft.frames) {
      const layerId = rasterEntries(draft, frame).find(([, cel]) => cel === tip.cel)?.[0];
      if (layerId === undefined) continue;
      hit = { id: tip.cel, frameId: frame.id, layerId };
      lastTip.set(draft.frames, hit);
      break;
    }
  }
  if (!hit) return null;
  const { frameId, layerId } = hit;
  const frameIndex = indexFrames(doc.frames).get(frameId) ?? -1;
  return frameIndex < 0 ? null : { frameId, layerId, frameIndex, celId: tip.cel };
}

/** Read-only view. Its public indices refer to the editor, not the possibly reordered draft. */
export function agentDisplay(job: AgentDrawing, doc: PixelDocument): AgentDisplay | null {
  const strokes = job.strokes, draft = strokes.preview;
  if (draft.width !== doc.width || draft.height !== doc.height) return null;
  const version = strokes.version();
  const target = locateTip(draft, doc, strokes.currentTip());
  const frame = (index: number) => doc.frames[index] ? strokes.frameIndex(doc.frames[index].id) : -1;
  const celVersion = (id: string) => strokes.versions.get(id) ?? 0;
  function frameVersion(index: number) {
    const n = frame(index);
    if (n < 0) return 0;
    let changed = 0;
    for (const [, id] of rasterEntries(draft, draft.frames[n])) changed = Math.max(changed, celVersion(id));
    return changed;
  }
  return { doc: draft, version, target, frame, frameVersion, celVersion };
}

// Only a clean, versioned source may be updated automatically. Keep pre-existing
// edits, untitled projects and incomplete drawings in local recovery instead.
export function canSaveAgentProject(tab: DocTab, idle: boolean) {
  return !idle && !!tab.path && !!tab.diskVersion && !tab.diskConflict && !isTabDirty(tab);
}

export function streamDrawing(target: StreamTarget, label: string, previous: StreamDrawingState | undefined,
  candidate: PixelDocument, count: number, tip: PenTip | null, close: (reason: "cancel" | "interrupt" | "retire") => void | Promise<void | string>,
  original?: PixelDocument) {
  const opCount = (previous?.info.opCount ?? 0) + count;
  const info = { mode: "stream" as const, startedAtMs: previous?.info.startedAtMs ?? Date.now(), label, opCount, savedOpCount: opCount };
  const versions = new Map(previous?.strokes.versions);
  const base = previous?.strokes.preview ?? original;
  // A skipped (e.g. alpha-locked) append must not make Follow jump back.
  const lastStroke = tip ?? (candidate === base ? previous?.strokes.currentTip() : null) ?? null;
  // The IPC reader reuses untouched buffers. A single append can change many cels,
  // including cels on other frames, even though it only reports one pen tip.
  if (count && base && candidate.celStore !== base.celStore) {
    for (const [id, pixels] of candidate.celStore) {
      if (base.celStore.get(id) !== pixels) versions.set(id, opCount);
    }
  }
  return {
    kind: "stream" as const, target, info, streamId: previous?.streamId ?? crypto.randomUUID(),
    recoveryId: previous?.recoveryId ?? "agent-" + crypto.randomUUID(),
    nextSeq: (previous?.nextSeq ?? 0) + 1, strokes: drawingFrame(candidate, () => lastStroke, () => opCount, versions),
    cancel: () => close("cancel"), interrupt: () => close("interrupt"), retire: () => close("retire"),
  };
}
type StreamDrawingState = {
  streamId: string; recoveryId: string; nextSeq: number; info: { startedAtMs: number; opCount: number };
  strokes: ReturnType<typeof drawingFrame>;
};

export function validateStream(job: AgentDrawing | undefined, streamId: string, current: StreamTarget, seq?: number | null) {
  if (job?.kind !== "stream" || job.streamId !== streamId || job.target.id !== current.id) {
    throw new Error("CANCELLED: Stream closed or unknown on this tab. Do not retry.");
  }
  if (job.target.revision !== current.revision) {
    job.interrupt();
    throw new Error("REVISION_CONFLICT: Stream target changed. Inspect again.");
  }
  if (seq != null && seq !== job.nextSeq) throw new Error("OUT_OF_ORDER: Expected seq " + job.nextSeq + ".");
  return job;
}

// Owned by the tab's request, independent of the currently mounted canvas.
// Elapsed time also advances offscreen. Hidden tabs never need a composite.
export function startDrawing(strokes: ReturnType<typeof decodeStrokes>, durationMs: number, label: string) {
  const info: DrawingInfo = { mode: "playback", startedAtMs: Date.now(), durationMs, label };
  const subscribers = new Set<() => void>();
  const thumbnails = new Set<() => void>();
  let thumbnailAt = -Infinity;
  let thumbnailProgress = 0;
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let resolve!: (outcome: DrawingOutcome) => void;
  const finished = new Promise<DrawingOutcome>(done => { resolve = done; });
  let progress = 0;
  let closed = false;
  function finish(result: DrawingOutcome) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (result !== "cancelled") {
      progress = thumbnailProgress = 1;
      strokes.advance(strokes.length);
    }
    resolve(result);
  }
  function tick() {
    const elapsed = performance.now() - started;
    if (elapsed >= durationMs) {
      finish("completed");
      return;
    }
    progress = elapsed / durationMs;
    strokes.advance(Math.max(1, Math.floor(strokes.length * progress)));
    subscribers.forEach(notify => notify());
    if (elapsed - thumbnailAt >= 80) {
      thumbnailAt = elapsed;
      thumbnailProgress = progress;
      thumbnails.forEach(notify => notify());
    }
    timer = setTimeout(tick, Math.min(33, durationMs - elapsed));
  }
  tick();
  return {
    kind: "playback" as const, info, strokes, finished,
    skip: () => finish("skipped"),
    cancel: () => finish("cancelled"),
    progress: () => progress,
    thumbnailProgress: () => thumbnailProgress,
    subscribeThumbnails: (notify: () => void) => {
      thumbnails.add(notify);
      return () => { thumbnails.delete(notify); };
    },
    subscribe: (notify: () => void) => {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
  };
}
