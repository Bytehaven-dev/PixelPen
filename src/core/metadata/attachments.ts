import { openProject } from "../bridge";
import { compositeFrame } from "../compositor";
import { autoTrim } from "../fx/canvasOps";
import { rotateRotSprite } from "../selection/rotsprite";
import type { PixelRaster } from "../selection/rotsprite";
import { createPlaybackPlan, getPlaybackPosition } from "../timeline/playback";
import { MAX_SIDE } from "../types";
import type { GameMetadata, PixelDocument, Point, SocketAttachment, SocketKeyframe } from "../types";
import { getEffectivePivot, getPivotInPixels, getSocketsAtFrame, normalizeAngle } from "./index";
import { resolveProjectAssetPath } from "./assetPaths";

export type AttachmentFrame = PixelRaster & { pivot: Point; cropOffset?: Point };
export type SocketAttachmentAsset = {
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

export function createSocketAttachmentAsset(doc: PixelDocument): SocketAttachmentAsset {
  if (doc.width > MAX_SIDE || doc.height > MAX_SIDE) throw new RangeError("附件画布超出栅格预览尺寸。");
  const plan = createPlaybackPlan(doc.frames);
  const cache = new Map<number, AttachmentFrame | null>();
  return {
    frameCount: doc.frames.length,
    frameIndexAt: (elapsedMs) => getPlaybackPosition(plan, elapsedMs)?.frameIndex ?? 0,
    frameAt(index) {
      if (!doc.frames[index]) return null;
      if (cache.has(index)) return cache.get(index)!;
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
      if (cache.size >= 8) cache.delete(cache.keys().next().value!);
      cache.set(index, result);
      return result;
    },
  };
}

const assetCache = new Map<string, Promise<SocketAttachmentAsset>>();

export function loadSocketAttachmentAsset(path: string, projectPath?: string | null): Promise<SocketAttachmentAsset> {
  const resolved = resolveProjectAssetPath(path, projectPath);
  let request = assetCache.get(resolved);
  if (!request) {
    request = openProject(resolved).then(createSocketAttachmentAsset);
    assetCache.set(resolved, request);
    const pending = request;
    void pending.catch(() => { if (assetCache.get(resolved) === pending) assetCache.delete(resolved); });
    if (assetCache.size > 8) assetCache.delete(assetCache.keys().next().value!);
  }
  return request;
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

const rotatedFrames = new WeakMap<AttachmentFrame, Map<number, PixelRaster>>();

export function placeSocketAttachment(
  attachment: SocketAttachment, pose: SocketKeyframe, source: AttachmentFrame,
): SocketAttachmentPlacement {
  const offset = rotate({ x: attachment.offsetX, y: attachment.offsetY }, pose.angle);
  const angle = normalizeAngle(pose.angle + attachment.angleOffset);
  let rotations = rotatedFrames.get(source);
  if (!rotations) rotatedFrames.set(source, rotations = new Map());
  let raster = rotations.get(angle);
  if (!raster) {
    raster = angle ? rotateRotSprite(source, angle) : source;
    if (rotations.size >= 8) rotations.delete(rotations.keys().next().value!);
    rotations.set(angle, raster);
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
