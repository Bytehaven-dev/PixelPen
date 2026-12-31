import { compositeFrame } from "./compositor";
import type { CompositeFrameOptions } from "./compositor";
import { createFramePool, FRAME_CACHE_BYTES } from "./frameCache";
import type { Frame, PixelDocument, Pixels } from "./types";
import { isTabDirty } from "./workspace";
import type { DocTab } from "./workspace";
import type { AgentWriteMask } from "./agentWriteScope";
import type { AgentAuthorization } from "./agentAuthorization";
import type { AgentBrush, BrushBatch, BrushSpec } from "./agentBrushes";
import { AppError, type Result } from "./errors";
import type { ErrorCode } from "./errorCodes";

export type AgentFailure = Extract<Result<never>, { ok: false }>;

/** Keep the legacy wire text for older desktops. Decisions use error.code only. */
export function agentFailure(code: ErrorCode, message: string, details?: unknown): AgentFailure {
  return { ok: false, error: new AppError(code, code + ": " + message, { details }) };
}

export function isAgentInterruption(error: AppError) {
  switch (error.code) {
    case "CANCELLED": case "EXPIRED": case "BUSY": case "READ_ONLY": case "WRITE_SCOPE":
    case "REVISION_CONFLICT": case "TARGET_MISMATCH": case "TAB_NOT_FOUND": case "OUT_OF_ORDER":
      return true;
    default: return false;
  }
}

export type DrawingSpeed = "instant" | "slow" | "normal" | "fast";
export type DrawingOutcome = "completed" | "skipped" | "cancelled";
export type DrawingInfo = { startedAtMs: number; label: string } & (
  | { mode: "playback"; durationMs: number }
  | { mode: "stream"; opCount: number; savedOpCount: number; brushes?: AgentBrush[] }
);
export type StreamStep = {
  action: "begin" | "append" | "finish" | "cancel" | "interrupt" | "heartbeat" | "stopBrush";
  seq?: number | null; count: number;
  brushes?: BrushSpec[]; batches?: BrushBatch[]; brushId?: string;
};
export type StreamSave = { kind: "none" | "discarded" | "draft" | "project" | "recovery"; recoveryId?: string; error?: string };
type PenTip = { cel: string; x: number; y: number };
type StreamTarget = {
  id: string; revision: number; activeFrame: number; activeLayer: number; writeScope?: AgentWriteMask;
  requiresConfirmation?: boolean; authorization?: AgentAuthorization;
};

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
  if (!Number.isInteger(writes) || !writes || before.width !== after.width || before.height !== after.height
    || !Array.isArray(cels) || !cels.length || cels.length > 4096 || cels.some(id => typeof id !== "string" || !id)
    || (bindings !== undefined && (!Array.isArray(bindings) || bindings.length !== cels.length
      || bindings.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(id => typeof id !== "string"))))) {
    throw new AppError("INVALID_RESPONSE", "Invalid drawing trace");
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
  if (previous !== undefined) {
    // When transforms precede the ink, the editor's original pixels would be
    // wrong. Undo only the recorded ink on the private candidate copy.
    const prior = traceBytes(previous);
    if (prior.length !== writes * 4) throw new AppError("INVALID_RESPONSE", "Invalid previous drawing pixels");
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
  version: () => number, versions: ReadonlyMap<string, number>, slots?: ReadonlyMap<string, number>,
  pool = createFramePool(FRAME_CACHE_BYTES / 2)) {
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
  // A stream owns a bounded pool across immutable snapshots. Never keep the
  // snapshot itself in a key. Playback also needs its in-place write counters.
  const { identity } = pool;
  const context = [preview.width, preview.height, identity(preview.layers), identity(preview.palette),
    identity(preview.paletteVariants), identity(preview.tilesets), identity(preview.tilePixelStore)];
  const keys = new Map<number, { tick: number; variant: string | null; key: string }>();
  function frameKey(frame: number, variant: string | null) {
    const tick = slots ? version() : 0;
    const known = keys.get(frame);
    if (known && known.tick === tick && known.variant === variant) return known.key;
    const { id, cels } = preview.frames[frame];
    // Frame index and layer identity also distinguish per-frame layer order and FX.
    const sources = Object.entries(cels).map(([layer, cel]) => rasterLayer(preview, layer)
      ? [layer, cel, identity(preview.celStore.get(cel)), versions.get(cel) ?? 0]
      : [layer, cel, identity(preview.tilemapStore?.get(cel))]);
    const key = JSON.stringify([context, id, frame, variant, sources]);
    keys.set(frame, { tick, variant, key });
    return key;
  }
  function peek(frame: number, variant: string | null) {
    return pool.lookup(frameKey(frame, variant))?.pixels;
  }
  function render(frame: number, variant: string | null, refs?: CompositeFrameOptions["referenceImages"]) {
    if (refs?.size) return compositeFrame(preview, frame, { variantId: variant, referenceImages: refs });
    const cached = peek(frame, variant);
    if (cached) return cached;
    const pixels = compositeFrame(preview, frame, { variantId: variant, forExport: true });
    pool.store(frameKey(frame, variant), { pixels, frame, bytes: pixels.byteLength });
    return pixels;
  }
  return { preview, frameIndex, tip, render, currentTip, version, versions, frameKey, peek, pool };
}

// Each acknowledged step is an immutable replacement. No interpolation, clocks or
// pending tail of future operations. An old request cannot overwrite a newer draft.
export type StreamDrawing = ReturnType<typeof streamDrawing>;
export type AgentDrawing = ReturnType<typeof startDrawing> | StreamDrawing;
export const STREAM_IDLE_MS = 180_000;

/** Resolve the editor selection in the displayed draft. Stamp capture copies the pixels synchronously. */
export function agentStampSource(job: AgentDrawing, doc: PixelDocument): PixelDocument | null {
  const { strokes } = job, { preview } = strokes;
  const frame = doc.frames[doc.activeFrame], layer = doc.layers[doc.activeLayer];
  if (!frame || !layer || preview.width !== doc.width || preview.height !== doc.height) return null;
  const activeFrame = strokes.frameIndex(frame.id);
  const activeLayer = preview.layers.findIndex(candidate => candidate.id === layer.id);
  if (activeFrame < 0 || activeLayer < 0) return null;
  return { ...preview, activeFrame, activeLayer };
}

type DrawingTarget = Readonly<{ frameId: string; layerId: string; frameIndex: number; celId: string }>;
export type AgentDisplay = {
  readonly doc: PixelDocument;
  readonly version: number;
  /** Editor coordinates. A draft-only frame must never select an unrelated timeline slot. */
  readonly target: DrawingTarget | null;
  /** The live preview can also display a frame that has not been committed yet. */
  readonly draftTarget: DrawingTarget | null;
  frame(index: number): number;
  frameVersion(index: number): number;
  celVersion(id: string): number;
};

// Index only the current tip, shared across all subscribers and playback ticks.
// A linked cel is detached by the rasterizer before ink reaches the draft.
const lastTip = new WeakMap<PixelDocument["frames"], DrawingTarget>();
function locateTip(draft: PixelDocument, tip: PenTip | null): DrawingTarget | null {
  if (!tip) return null;
  const cached = lastTip.get(draft.frames);
  if (cached?.celId === tip.cel) return cached;
  for (const [frameIndex, frame] of draft.frames.entries()) {
    const layerId = rasterEntries(draft, frame).find(([, cel]) => cel === tip.cel)?.[0];
    if (layerId === undefined) continue;
    const hit = { frameId: frame.id, frameIndex, layerId, celId: tip.cel };
    lastTip.set(draft.frames, hit);
    return hit;
  }
  return null;
}

/** Resolve the tip once in the draft, then map it to the editor by stable frame ID. */
export function agentDisplay(job: AgentDrawing, doc: PixelDocument): AgentDisplay | null {
  const strokes = job.strokes, draft = strokes.preview;
  if (draft.width !== doc.width || draft.height !== doc.height) return null;
  const version = strokes.version();
  const draftTarget = locateTip(draft, strokes.currentTip());
  const frameIndex = draftTarget && indexFrames(doc.frames).get(draftTarget.frameId);
  const target = draftTarget && frameIndex != null ? { ...draftTarget, frameIndex } : null;
  const frame = (index: number) => doc.frames[index] ? strokes.frameIndex(doc.frames[index].id) : -1;
  const celVersion = (id: string) => strokes.versions.get(id) ?? 0;
  function frameVersion(index: number) {
    const n = frame(index);
    if (n < 0) return 0;
    let changed = 0;
    for (const [, id] of rasterEntries(draft, draft.frames[n])) changed = Math.max(changed, celVersion(id));
    return changed;
  }
  return { doc: draft, version, target, draftTarget, frame, frameVersion, celVersion };
}

// Only a clean, versioned source may be updated automatically. Keep pre-existing
// edits, untitled projects and incomplete drawings in local recovery instead.
export function canSaveAgentProject(tab: DocTab, idle: boolean) {
  return !idle && !!tab.path && !!tab.diskVersion && !tab.diskConflict && !isTabDirty(tab);
}

export function streamDrawing(target: StreamTarget, label: string, previous: StreamDrawingState | undefined,
  candidate: PixelDocument, count: number, tip: PenTip | null, close: (reason: "cancel" | "interrupt" | "retire") => void | Promise<void | string>,
  original?: PixelDocument, brushes = previous?.info.brushes) {
  const opCount = (previous?.info.opCount ?? 0) + count;
  const info = { mode: "stream" as const, startedAtMs: previous?.info.startedAtMs ?? Date.now(), label, opCount,
    savedOpCount: opCount, ...(brushes && { brushes }) };
  const versions = new Map(previous?.strokes.versions);
  const base = previous?.strokes.preview ?? original;
  // A skipped (e.g. alpha-locked) append must not make Follow jump back.
  const prior = candidate === base ? previous?.strokes.currentTip() : null;
  const lastStroke = tip ?? (prior && (!brushes || brushes.some(b => !b.stopped && b.tip?.cel === prior.cel
    && b.tip.x === prior.x && b.tip.y === prior.y)) ? prior : null);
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
    // Heartbeats keep the same sequence; only steps that carry ops consume one.
    nextSeq: previous ? previous.nextSeq + (count ? 1 : 0) : 1,
    strokes: drawingFrame(candidate, () => lastStroke, () => opCount, versions, undefined, previous?.strokes.pool),
    cancel: () => close("cancel"), interrupt: () => close("interrupt"), retire: () => close("retire"),
  };
}
type StreamDrawingState = {
  streamId: string; recoveryId: string; nextSeq: number; info: { startedAtMs: number; opCount: number; brushes?: AgentBrush[] };
  strokes: ReturnType<typeof drawingFrame>;
};

export function validateStream(job: AgentDrawing | undefined, streamId: string, current: StreamTarget, seq?: number | null): Result<StreamDrawing> {
  if (job?.kind !== "stream" || job.streamId !== streamId || job.target.id !== current.id) {
    return agentFailure("CANCELLED", "Stream closed or unknown on this tab. Do not retry.");
  }
  if (job.target.revision !== current.revision) {
    job.interrupt();
    return agentFailure("REVISION_CONFLICT", "Stream target changed. Inspect again.", {
      expected: job.target.revision, actual: current.revision,
    });
  }
  if (seq != null && seq !== job.nextSeq) {
    return agentFailure("OUT_OF_ORDER", "Expected seq " + job.nextSeq + ".", { expected: job.nextSeq, actual: seq });
  }
  return { ok: true, value: job };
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

/** Global read-only and per-tab locks reject writes only; reads stay available. */
export const AGENT_READONLY_ERROR = "READ_ONLY: Live editing is disabled in the Agent hub.";
export const AGENT_TAB_LOCKED_ERROR = "READ_ONLY: This tab is locked for Agent edits.";

export function agentWriteRejection(tabId: string, readOnly: boolean, lockedTabs: ReadonlySet<string>): string | null {
  if (readOnly) return AGENT_READONLY_ERROR;
  return lockedTabs.has(tabId) ? AGENT_TAB_LOCKED_ERROR : null;
}

/** Heartbeats and stopping an individual brush do not change the draft. */
export function needsAgentWriteConfirmation(request: {
  readOnly: boolean; step?: { action: StreamStep["action"] } | null;
}): boolean {
  return !request.readOnly && request.step?.action !== "heartbeat" && request.step?.action !== "stopBrush";
}

/** Only appends reuse the confirmed base Rust cached for (tabId, streamId). */
export function agentStreamUsesBaseRequest(request: {
  streamId?: string | null; step?: { action: StreamStep["action"] } | null;
}): boolean {
  return !!request.streamId && request.step?.action === "append";
}

/** Rust already computed this request's candidate. Attachment rebasing can
 * replace the document, so only an untouched reference may reuse that stage. */
export function canReuseStagedAgentDraft(
  requestId: string | null | undefined, candidate: unknown, draft: unknown,
): requestId is string {
  return typeof requestId === "string" && requestId.length > 0 && draft === candidate;
}
