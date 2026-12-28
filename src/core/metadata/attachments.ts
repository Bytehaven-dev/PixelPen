import { openProjectFile } from "../bridge";
import { compositeFrame } from "../compositor";
import { autoTrim } from "../fx/canvasOps";
import { pathKey } from "../projectAssets";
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

export function createSocketAttachmentAsset(doc: PixelDocument, diskVersion?: string): SocketAttachmentAsset {
  if (doc.width > MAX_SIDE || doc.height > MAX_SIDE) throw new RangeError("附件画布超出栅格预览尺寸。");
  const plan = createPlaybackPlan(doc.frames);
  const cache = previewCache<AttachmentFrame>();
  const pool = previewCache<PixelRaster>();
  return {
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
}

type Listener = (asset: SocketAttachmentAsset) => void;
type Binding = { listeners: Set<Listener>; asset?: SocketAttachmentAsset; pending?: Promise<SocketAttachmentAsset> };
const bindings = new Map<string, Binding>();

function bindingFor(path: string): Binding {
  const key = pathKey(path);
  let binding = bindings.get(key);
  if (!binding) bindings.set(key, binding = { listeners: new Set() });
  return binding;
}

function releaseUnused(path: string, binding: Binding) {
  const key = pathKey(path);
  if (binding.listeners.size || bindings.get(key) !== binding) return;
  bindings.delete(key);
  binding.asset = undefined;
  binding.pending = undefined;
}

/** Explicit picks and reloads always read disk. Only the latest read may
 * refresh the inspector and overlays that are still bound to this file. */
export async function loadSocketAttachmentAsset(path: string, projectPath?: string | null): Promise<SocketAttachmentAsset> {
  const resolved = resolveProjectAssetPath(path, projectPath);
  const binding = bindingFor(resolved);
  // Explicit reload also handles replacements with unchanged mtime and length.
  const pending = openProjectFile(resolved).then(({ doc, diskVersion }) => createSocketAttachmentAsset(doc, diskVersion));
  binding.pending = pending;
  try {
    const asset = await pending;
    if (binding.pending === pending) {
      binding.asset = asset;
      for (const listener of binding.listeners) listener(asset);
    }
    return asset;
  } finally {
    if (binding.pending === pending) {
      binding.pending = undefined;
      // Give the file picker one turn to publish a new binding.
      if (!binding.listeners.size) setTimeout(() => { if (!binding.pending) releaseUnused(resolved, binding); }, 0);
    }
  }
}

export function watchSocketAttachmentAsset(path: string, projectPath: string | null | undefined, listener: Listener) {
  const resolved = resolveProjectAssetPath(path, projectPath);
  const binding = bindingFor(resolved);
  binding.listeners.add(listener);
  if (binding.asset) listener(binding.asset);
  else if (!binding.pending) void loadSocketAttachmentAsset(resolved).catch(() => {
    // Keep the binding available for explicit reload or relinking.
  });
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
    return source ? [placeSocketAttachment(attachment, pose, source)] : [];
  });
}
