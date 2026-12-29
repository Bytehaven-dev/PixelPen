import { openProjectFile } from "../bridge";
import { compositeFrame } from "../compositor";
import { recordDiagnostic } from "../diagnostics";
import { AppError, toAppError, type Result } from "../errors";
import { autoTrim } from "../fx/canvasOps";
import { pathKey } from "../projectAssets";
import { asRangeError, projectError } from "../projectErrors";
import { rotateRotSprite } from "../selection/rotsprite";
import type { PixelRaster } from "../selection/rotsprite";
import { createPlaybackPlan, getPlaybackPosition } from "../timeline/playback";
import { MAX_SIDE } from "../types";
import type { GameMetadata, PixelDocument, Point, SocketAttachment, SocketKeyframe } from "../types";
import { getEffectivePivot, getPivotInPixels, getSocketsAtFrame, normalizeAngle } from "./index";
import { resolveProjectAssetPath } from "./assetPaths";

export type AttachmentFrame = PixelRaster & { pivot: Point; cropOffset?: Point };
export type SocketAttachmentAsset = {
  diskVersion?: string;
  frameCount: number;
  frameAt(frameIndex: number): AttachmentFrame | null;
  frameIndexAt(elapsedMs: number): number;
};
export type SocketAttachmentPlacement = {
  attachment: SocketAttachment;
  raster: PixelRaster;
  x: number;
  y: number;
};

// Two pools per live attachment. All frames share one rotation pool rather
// than each retaining a separate set of eight expanded images.
const PREVIEW_BYTES = 4 * Math.ceil(MAX_SIDE * Math.SQRT2) ** 2;
function previewCache<T extends PixelRaster>() {
  const entries = new Map<string, T | null>();
  let bytes = 0;
  return {
    get(key: string) {
      const hit = entries.get(key);
      if (hit !== undefined) { entries.delete(key); entries.set(key, hit); }
      return hit;
    },
    store(key: string, image: T | null) {
      const size = image?.pixels.buffer.byteLength ?? 0;
      if (size > PREVIEW_BYTES) return;
      while (entries.size >= 8 || bytes + size > PREVIEW_BYTES) {
        const first = entries.keys().next().value!;
        bytes -= entries.get(first)?.pixels.buffer.byteLength ?? 0;
        entries.delete(first);
      }
      entries.set(key, image);
      bytes += size;
    },
  };
}

const rotatedFrames = new WeakMap<AttachmentFrame, { index: number; pool: ReturnType<typeof previewCache<PixelRaster>> }>();

export function tryCreateSocketAttachmentAsset(doc: PixelDocument, diskVersion?: string): Result<SocketAttachmentAsset> {
  if (!Number.isSafeInteger(doc.width) || !Number.isSafeInteger(doc.height) || doc.width < 1 || doc.height < 1
    || !Array.isArray(doc.frames) || !doc.frames.length) {
    return { ok: false, error: projectError("CORRUPT_PROJECT", "附件尺寸或帧信息无效。", "Invalid attachment dimensions or frames.") };
  }
  if (doc.width > MAX_SIDE || doc.height > MAX_SIDE) {
    return { ok: false, error: projectError("LIMIT_EXCEEDED", `附件预览的宽高不能超过 ${MAX_SIDE} 像素。`,
      `Attachment previews support up to ${MAX_SIDE} pixels per side.`) };
  }
  const plan = createPlaybackPlan(doc.frames);
  const cache = previewCache<AttachmentFrame>();
  const pool = previewCache<PixelRaster>();
  const asset: SocketAttachmentAsset = {
    diskVersion,
    frameCount: doc.frames.length,
    frameIndexAt: (elapsedMs) => getPlaybackPosition(plan, elapsedMs)?.frameIndex ?? 0,
    frameAt(index) {
      if (!doc.frames[index]) return null;
      const cached = cache.get(String(index));
      if (cached !== undefined) return cached;
      const pixels = compositeFrame(doc, index, { forExport: true });
      let result: AttachmentFrame | null = null;
      if (pixels.some((value, offset) => offset % 4 === 3 && value > 0)) {
        const crop = autoTrim([pixels], doc.width, doc.height);
        const pivot = getPivotInPixels(getEffectivePivot(doc.metadata, index), doc.width, doc.height);
        result = {
          width: crop.width, height: crop.height, pixels: crop.cels[0],
          pivot, cropOffset: { x: crop.dx, y: crop.dy },
        };
      }
      if (result) rotatedFrames.set(result, { index, pool });
      cache.store(String(index), result);
      return result;
    },
  };
  return { ok: true, value: asset };
}

export function createSocketAttachmentAsset(doc: PixelDocument, diskVersion?: string): SocketAttachmentAsset {
  const result = tryCreateSocketAttachmentAsset(doc, diskVersion);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

type Listener = (asset: SocketAttachmentAsset) => void;
type FailureListener = (error: AppError) => void;
type Binding = {
  listeners: Map<Listener, FailureListener | undefined>;
  asset?: SocketAttachmentAsset;
  waitingForPreview?: boolean;
  pending?: { owner?: AbortSignal; cancel?: () => void };
};
const bindings = new Map<string, Binding>();

function bindingFor(path: string): Binding {
  const key = pathKey(path);
  let binding = bindings.get(key);
  if (!binding) bindings.set(key, binding = { listeners: new Map() });
  return binding;
}

function releaseUnused(path: string, binding: Binding) {
  const key = pathKey(path);
  if (binding.listeners.size || bindings.get(key) !== binding) return;
  binding.waitingForPreview = false;
  // A picker has not created its subscription yet. Removing the last *other*
  // socket must leave that pick alive until it commits, aborts or times out.
  if (binding.pending?.owner) return;
  bindings.delete(key);
  binding.asset = undefined;
  binding.pending?.cancel?.();
  binding.pending = undefined;
}

const cancelled = (signal?: AbortSignal) => ({
  ok: false as const, error: new AppError("CANCELLED", "Attachment preview cancelled.", { cause: signal?.reason }),
});

/** Explicit picks and reloads always read disk. Only the latest read may
 * refresh the inspector and overlays that are still bound to this file. */
async function readAttachment(path: string, projectPath: string | null | undefined, mode: "watch" | "pick" | "legacy",
  signal?: AbortSignal): Promise<Result<SocketAttachmentAsset>> {
  if (signal?.aborted) return cancelled(signal);
  const resolved = resolveProjectAssetPath(path, projectPath);
  const binding = bindingFor(resolved);
  binding.pending?.cancel?.();
  // Native file reads cannot be aborted. Release the UI on cancellation or
  // timeout and never publish the eventual bytes from a discarded request.
  let stop!: (failure: ReturnType<typeof cancelled>) => void;
  const stopped = new Promise<ReturnType<typeof cancelled>>(resolve => { stop = resolve; });
  const cancel = () => stop(cancelled(signal));
  // A row owns its own signal. New reads supersede cache publication, but
  // only path-scoped work (watchers and unowned refreshes) can be cancelled here.
  const pathScoped = mode !== "legacy" && !signal;
  const pending = { owner: signal, cancel: pathScoped ? cancel : undefined };
  binding.pending = pending;
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => stop({ ok: false, error: new AppError("TIMEOUT",
    "Attachment preview timed out.", { retryable: true }) }), 30_000);
  try {
    const read = openProjectFile(resolved).then(
      value => ({ ok: true as const, value }),
      cause => ({ ok: false as const, error: toAppError(cause, cause instanceof Error ? "INTERNAL" : "IO") }),
    );
    const opened = await Promise.race([read, stopped]);
    const current = binding.pending === pending;
    if (signal?.aborted || (!current && pathScoped)) return cancelled(signal);
    const result = opened.ok ? tryCreateSocketAttachmentAsset(opened.value.doc, opened.value.diskVersion) : opened;
    if (current && result.ok) {
      binding.waitingForPreview = false;
      binding.asset = result.value;
      for (const listener of binding.listeners.keys()) listener(result.value);
    } else if (current && !result.ok && mode === "watch" && result.error.kind !== "cancelled") {
      binding.waitingForPreview = false;
      let reported = false;
      for (const onFailure of binding.listeners.values()) {
        if (!onFailure) continue;
        onFailure(result.error);
        reported = true;
      }
      if (!reported || result.error.severity === "error") recordDiagnostic("attachment.preview", result.error);
    }
    return result;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    if (binding.pending === pending) {
      binding.pending = undefined;
      // Give the file picker one turn to publish a new binding.
      if (!binding.listeners.size) setTimeout(() => { if (!binding.pending) releaseUnused(resolved, binding); }, 0);
      // A different socket may be waiting for its first preview. Let any
      // replacement request or tab cleanup run before starting a fresh read.
      else if (signal && binding.waitingForPreview) setTimeout(() => {
        if (binding.waitingForPreview && binding.listeners.size && !binding.pending && bindings.get(pathKey(resolved)) === binding) {
          startWatch(resolved);
        }
      }, 0);
    }
  }
}

export function tryLoadSocketAttachmentAsset(path: string, projectPath?: string | null, signal?: AbortSignal) {
  return readAttachment(path, projectPath, "pick", signal);
}

/** Old consumers may still await a detached read, without refreshing a released binding. */
export async function loadSocketAttachmentAsset(path: string, projectPath?: string | null): Promise<SocketAttachmentAsset> {
  const result = await readAttachment(path, projectPath, "legacy");
  if (result.ok) return result.value;
  if (result.error.code === "LIMIT_EXCEEDED") throw asRangeError(result.error);
  throw result.error;
}

function startWatch(resolved: string) {
  void readAttachment(resolved, null, "watch").catch(cause => recordDiagnostic("attachment.preview", cause));
}

export function watchSocketAttachmentAsset(path: string, projectPath: string | null | undefined, listener: Listener,
  onFailure?: FailureListener) {
  const resolved = resolveProjectAssetPath(path, projectPath);
  const binding = bindingFor(resolved);
  binding.listeners.set(listener, onFailure);
  if (binding.asset) listener(binding.asset);
  else {
    binding.waitingForPreview = true;
    if (!binding.pending) startWatch(resolved);
  }
  return () => {
    binding.listeners.delete(listener);
    // The inspector and both overlays can exchange subscriptions in a single render.
    queueMicrotask(() => releaseUnused(resolved, binding));
  };
}

function rotate(point: Point, degrees: number): Point {
  switch (normalizeAngle(degrees)) {
    case 0: return point;
    case 90: return { x: -point.y, y: point.x };
    case 180: return { x: -point.x, y: -point.y };
    case 270: return { x: point.y, y: -point.x };
    default: {
      const angle = degrees * Math.PI / 180;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
    }
  }
}

export function placeSocketAttachment(
  attachment: SocketAttachment, pose: SocketKeyframe, source: AttachmentFrame,
): SocketAttachmentPlacement {
  const offset = rotate({ x: attachment.offsetX, y: attachment.offsetY }, pose.angle);
  const angle = normalizeAngle(pose.angle + attachment.angleOffset);
  let raster: PixelRaster = source;
  if (angle) {
    let rotations = rotatedFrames.get(source);
    if (!rotations) rotatedFrames.set(source, rotations = { index: 0, pool: previewCache<PixelRaster>() });
    const key = rotations.index + ":" + angle;
    const hit = rotations.pool.get(key);
    raster = hit ?? rotateRotSprite(source, angle);
    if (!hit) rotations.pool.store(key, raster);
  }
  const anchor = rotate({
    x: (attachment.anchorX ?? source.pivot.x) + (source.cropOffset?.x ?? 0) - source.width / 2,
    y: (attachment.anchorY ?? source.pivot.y) + (source.cropOffset?.y ?? 0) - source.height / 2,
  }, angle);
  return {
    attachment, raster,
    x: Math.round(pose.x + offset.x - anchor.x - raster.width / 2),
    y: Math.round(pose.y + offset.y - anchor.y - raster.height / 2),
  };
}

export function getSocketAttachmentPlacements(
  meta: GameMetadata, frameIndex: number, assets: ReadonlyMap<string, SocketAttachmentAsset>,
  options: { elapsedMs?: number; hiddenIds?: ReadonlySet<string> } = {},
): SocketAttachmentPlacement[] {
  if (!meta.socketAttachments?.length || !assets.size) return [];
  const poses = new Map(getSocketsAtFrame(meta, frameIndex).map(({ socket, position }) => [socket.id, position]));
  return meta.socketAttachments.flatMap((attachment) => {
    const { socketId, sourcePath, visible, frame } = attachment;
    const pose = poses.get(socketId), asset = assets.get(sourcePath);
    if (!visible || !pose || !asset?.frameCount || options.hiddenIds?.has(socketId)) return [];
    const index = frame === undefined
      ? options.elapsedMs === undefined ? frameIndex % asset.frameCount : asset.frameIndexAt(options.elapsedMs)
      : Math.max(0, Math.min(asset.frameCount - 1, frame));
    const source = asset.frameAt(index);
    const order = attachment.frameOrder?.[frameIndex];
    const placed = order && order !== attachment.zOrder ? { ...attachment, zOrder: order } : attachment;
    return source ? [placeSocketAttachment(placed, pose, source)] : [];
  });
}
