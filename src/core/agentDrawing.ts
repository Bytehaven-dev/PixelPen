import { compositeFrame } from "./compositor";
import type { CompositeFrameOptions } from "./compositor";
import type { PixelDocument, Pixels } from "./types";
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

// The Rust rasterizer sends one ordered (cel slot + pixel index, RGBA) pair per
// changed pixel. The playback store is private, never part of history or saves.
export function decodeStrokes(metadata: string, before: PixelDocument, after: PixelDocument) {
  const { cels, data } = JSON.parse(metadata) as { cels: string[]; data: string };
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  const view = new DataView(bytes.buffer);
  const length = bytes.byteLength / 8;
  if (!Number.isInteger(length) || !length || before.width !== after.width || before.height !== after.height) {
    throw new Error("Invalid drawing trace");
  }
  const { width, height } = after;
  const celStore = new Map(after.celStore);
  const preview = { ...after, celStore };
  const slots = new Map(cels.map((id, slot) => [id, slot]));
  const targets: (Pixels | undefined)[] = [];
  const original = new Map(before.frames.map(frame => [frame.id, frame]));
  for (const frame of after.frames) {
    for (const [layer, cel] of Object.entries(frame.cels)) {
      const slot = slots.get(cel);
      if (slot === undefined || targets[slot]) continue;
      const oldId = original.get(frame.id)?.cels[layer];
      const old = oldId ? before.celStore.get(oldId) : undefined;
      const buffer = old?.slice() ?? new Uint8ClampedArray(width * height * 4);
      targets[slot] = buffer;
      celStore.set(cel, buffer);
    }
  }

  let written = 0;
  let cursor: PenTip | null = null;
  function advance(to: number) {
    const end = Math.min(length, to);
    for (; written < end; written++) {
      const offset = written * 8;
      const key = view.getUint32(offset, true);
      const slot = key >>> 20, index = key & 0xfffff;
      const target = targets[slot];
      // Removed layers and frames have no visible destination in the final project.
      if (!target || index >= width * height) continue;
      target.set(bytes.subarray(offset + 4, offset + 8), index * 4);
      if (written === end - 1) cursor = { cel: cels[slot], x: index % width, y: Math.floor(index / width) };
    }
  }
  return { length, advance, ...drawingFrame(preview, () => cursor, () => written, slots) };
}

function drawingFrame(preview: PixelDocument, currentTip: () => PenTip | null,
  version: () => number, slots?: ReadonlyMap<string, number>) {
  function frameIndex(id: string) {
    const frame = preview.frames.findIndex(frame => frame.id === id);
    return frame >= 0 && (!slots || Object.values(preview.frames[frame].cels).some(cel => slots.has(cel))) ? frame : -1;
  }
  function tip(frame: number) {
    const cursor = currentTip();
    return cursor && frame >= 0 && Object.values(preview.frames[frame].cels).includes(cursor.cel) ? cursor : null;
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
  return { preview, frameIndex, tip, render };
}

// Each acknowledged step is an immutable replacement. No interpolation, clocks or
// pending tail of future operations. An old request cannot overwrite a newer draft.
export type StreamDrawing = ReturnType<typeof streamDrawing>;
export type AgentDrawing = ReturnType<typeof startDrawing> | StreamDrawing;
export const STREAM_IDLE_MS = 180_000;

// Only a clean, versioned source may be updated automatically. Keep pre-existing
// edits, untitled projects and incomplete drawings in local recovery instead.
export function canSaveAgentProject(tab: DocTab, idle: boolean) {
  return !idle && !!tab.path && !!tab.diskVersion && !tab.diskConflict && !isTabDirty(tab);
}

export function streamDrawing(target: StreamTarget, label: string, previous: StreamDrawingState | undefined,
  candidate: PixelDocument, count: number, tip: PenTip | null, close: (reason: "cancel" | "interrupt" | "retire") => void | Promise<void | string>) {
  const opCount = (previous?.info.opCount ?? 0) + count;
  const info = { mode: "stream" as const, startedAtMs: previous?.info.startedAtMs ?? Date.now(), label, opCount, savedOpCount: opCount };
  return {
    kind: "stream" as const, target, info, streamId: previous?.streamId ?? crypto.randomUUID(),
    recoveryId: previous?.recoveryId ?? "agent-" + crypto.randomUUID(),
    nextSeq: (previous?.nextSeq ?? 0) + 1, strokes: drawingFrame(candidate, () => tip, () => opCount),
    cancel: () => close("cancel"), interrupt: () => close("interrupt"), retire: () => close("retire"),
  };
}
type StreamDrawingState = {
  streamId: string; recoveryId: string; nextSeq: number; info: { startedAtMs: number; opCount: number };
};

export function validateStream(job: AgentDrawing | undefined, streamId: string, current: StreamTarget, seq?: number | null) {
  if (job?.kind !== "stream" || job.streamId !== streamId || job.target.id !== current.id) {
    throw new Error("CANCELLED: Stream closed or unknown on this tab. Do not retry.");
  }
  if (job.target.revision !== current.revision || job.target.activeFrame !== current.activeFrame ||
    job.target.activeLayer !== current.activeLayer) {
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
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let resolve!: (outcome: DrawingOutcome) => void;
  const finished = new Promise<DrawingOutcome>(done => { resolve = done; });
  let progress = 0;
  function finish(result: DrawingOutcome) {
    clearTimeout(timer);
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
    timer = setTimeout(tick, Math.min(33, durationMs - elapsed));
  }
  tick();
  return {
    kind: "playback" as const, info, strokes, finished,
    skip: () => finish("skipped"),
    cancel: () => finish("cancelled"),
    progress: () => progress,
    subscribe: (notify: () => void) => {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
  };
}
