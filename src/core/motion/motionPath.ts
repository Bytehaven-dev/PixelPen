import { compositeFrame } from "../compositor";
import { checkPixels } from "../drawing/pixels";
import { isLayerProtected, layerAncestors } from "../layers/tree";
import { getSocketAtFrame, setSocketKeyframe } from "../metadata/index";
import { applyPositionPlan, planLayerShift } from "../timeline/ops";
import type { LayerId, PixelDocument, Pixels, Point, Socket } from "../types";
import { rasterCelPixels } from "./raster";
import type { FrameRange } from "./raster";

export type MotionNode = Point & { frameIndex: number };
export type MotionTarget = { kind: "socket" | "layer"; id: string };
export type MotionTracking = { target: MotionTarget | null; radius: number; visible: boolean };

/** Removing a target stops tracking instead of redirecting the next drag.
 * Drop its id even while hidden so a later layer with a recycled id is unrelated. */
export function validateMotionTracking(doc: PixelDocument, tracking: MotionTracking): MotionTracking {
  const { target } = tracking;
  if (!target) return tracking;
  const exists = target.kind === "socket"
    ? doc.metadata.sockets.some(socket => socket.id === target.id)
    : doc.layers.some(layer => layer.id === target.id && layer.kind !== "reference");
  return exists ? tracking : { ...tracking, visible: false, target: null };
}

export function toggleMotionTracking(doc: PixelDocument, tracking: MotionTracking, annotationId: string | null): MotionTracking {
  const current = validateMotionTracking(doc, tracking);
  if (current.target) return { ...current, visible: !current.visible };
  const socket = doc.metadata.sockets.find(({ id }) => id === annotationId) ?? doc.metadata.sockets[0];
  if (socket) return { ...current, visible: true, target: { kind: "socket", id: socket.id } };
  const layer = doc.layers[doc.activeLayer];
  if (!layer || layer.kind === "reference") return current;
  return { ...current, visible: true, target: { kind: "layer", id: layer.id } };
}

/** Every nontransparent pixel has one vote. Coordinates use the center of that pixel. */
export function getPixelCentroid(pixels: Pixels, width: number, height: number): Point | null {
  checkPixels(pixels, width, height);
  let count = 0, x = 0, y = 0;
  for (let i = 0; i < width * height; i++) {
    if (!pixels[i * 4 + 3]) continue;
    count++;
    x += i % width;
    y += Math.floor(i / width);
  }
  return count ? { x: x / count + 0.5, y: y / count + 0.5 } : null;
}

function samplePath(
  frameCount: number, frameIndex: number, radius: number, range: FrameRange | undefined,
  sample: (index: number) => Point | null,
): MotionNode[] {
  if (!Number.isSafeInteger(frameIndex) || !Number.isFinite(radius)
    || (range && (!Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to)))) return [];
  const distance = Math.max(0, Math.round(radius));
  const from = Math.max(0, range?.from ?? 0, frameIndex - distance);
  const to = Math.min(frameCount - 1, range?.to ?? frameCount - 1, frameIndex + distance);
  const nodes: MotionNode[] = [];
  for (let index = from; index <= to; index++) {
    const point = sample(index);
    if (point) nodes.push({ frameIndex: index, x: point.x, y: point.y });
  }
  return nodes;
}

export function getSocketMotionPath(
  socket: Socket, frameCount: number, frameIndex: number, radius: number, range?: FrameRange,
): MotionNode[] {
  return samplePath(frameCount, frameIndex, radius, range, (index) => getSocketAtFrame(socket, index));
}

function layerPixels(doc: PixelDocument, id: LayerId): (frameIndex: number) => Pixels | null {
  const layer = doc.layers.find((item) => item.id === id);
  if (!layer || layer.kind === "reference") return () => null;
  if (layer.kind === "raster") return (frameIndex) => rasterCelPixels(doc, id, frameIndex);
  const layers = doc.layers.filter((_, index) => layerAncestors(doc.layers, index).includes(layer))
    .map((item) => item === layer ? { ...item, parentId: null, visible: true } : item);
  const isolated = { ...doc, layers };
  return (frameIndex) => compositeFrame(isolated, frameIndex, { forExport: true });
}

export function getMotionPath(
  doc: PixelDocument, target: MotionTarget, frameIndex: number, radius = 4, range?: FrameRange,
): MotionNode[] {
  return createMotionPathReader(doc, target)(frameIndex, radius, range);
}

/** Keep only centroids in the last window, including null for empty frames.
 * A document revision or a different target gets its own reader. */
export function createMotionPathReader(doc: PixelDocument, target: MotionTarget) {
  if (target.kind === "socket") {
    const socket = doc.metadata.sockets.find(({ id }) => id === target.id);
    return (frameIndex: number, radius = 4, range?: FrameRange) =>
      socket ? getSocketMotionPath(socket, doc.frames.length, frameIndex, radius, range) : [];
  }
  const read = layerPixels(doc, target.id);
  let previous = new Map<number, Point | null>();
  return (frameIndex: number, radius = 4, range?: FrameRange) => {
    const next = new Map<number, Point | null>();
    const nodes = samplePath(doc.frames.length, frameIndex, radius, range, (index) => {
      let point = previous.get(index);
      if (point === undefined) {
        const pixels = read(index);
        point = pixels && getPixelCentroid(pixels, doc.width, doc.height);
      }
      next.set(index, point);
      return point;
    });
    previous = next;
    return nodes;
  };
}

export function planMotionMove(doc: PixelDocument, target: MotionTarget, node: MotionNode, includeHidden = false) {
  const { frameIndex, x, y } = node;
  if (target.kind !== "layer" || !doc.frames[frameIndex] || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const layers = doc.layers.filter((_, index) => layerAncestors(doc.layers, index).some(({ id }) => id === target.id));
  if (layers.some(({ kind }) => kind === "tilemap" || kind === "reference")) return;
  const raster = layers.filter(({ kind }) => kind === "raster");
  if (!raster.length || raster.some(layer => isLayerProtected(doc.layers, doc.layers.indexOf(layer)))) return;
  const origin = getMotionPath(doc, target, frameIndex, 0)[0];
  if (!origin) return;
  return planLayerShift(doc, raster, frameIndex, Math.round(x - origin.x), Math.round(y - origin.y), includeHidden);
}

export function moveMotionNode(doc: PixelDocument, target: MotionTarget, node: MotionNode): PixelDocument {
  const { frameIndex, x, y } = node;
  if (!doc.frames[frameIndex] || !Number.isFinite(x) || !Number.isFinite(y)) return doc;
  if (target.kind === "socket") {
    const socket = doc.metadata.sockets.find(({ id }) => id === target.id);
    const pose = socket && getSocketAtFrame(socket, frameIndex);
    if (!pose || (pose.x === x && pose.y === y)) return doc;
    return { ...doc, metadata: setSocketKeyframe(doc.metadata, target.id, frameIndex, { x, y, angle: pose.angle }) };
  }
  const plan = planMotionMove(doc, target, node);
  return plan ? applyPositionPlan(doc, plan) : doc;
}
