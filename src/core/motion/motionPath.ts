import { compositeFrame } from "../compositor";
import { checkPixels } from "../drawing/pixels";
import { isLayerEffectivelyLocked, layerAncestors } from "../layers/tree";
import { getSocketAtFrame, setSocketKeyframe } from "../metadata/index";
import { writeRasterCels } from "../timeline/ops";
import type { LayerId, PixelDocument, Pixels, Point, Socket } from "../types";
import { rasterCelPixels, translateRaster } from "./raster";
import type { FrameRange } from "./raster";

export type MotionNode = Point & { frameIndex: number };
export type MotionTarget = { kind: "socket" | "layer"; id: string };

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
  if (target.kind === "socket") {
    const socket = doc.metadata.sockets.find(({ id }) => id === target.id);
    return socket ? getSocketMotionPath(socket, doc.frames.length, frameIndex, radius, range) : [];
  }
  const read = layerPixels(doc, target.id);
  return samplePath(doc.frames.length, frameIndex, radius, range, (index) => {
    const pixels = read(index);
    return pixels && getPixelCentroid(pixels, doc.width, doc.height);
  });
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
  const layers = doc.layers.filter((_, index) => layerAncestors(doc.layers, index).some(({ id }) => id === target.id));
  if (layers.some(({ kind }) => kind === "tilemap" || kind === "reference")) return doc;
  const raster = layers.filter(({ kind }) => kind === "raster");
  if (!raster.length || raster.some((layer) => isLayerEffectivelyLocked(doc.layers, doc.layers.indexOf(layer)))) return doc;
  const origin = getMotionPath(doc, target, frameIndex, 0)[0];
  if (!origin) return doc;
  const offset = { x: Math.round(x - origin.x), y: Math.round(y - origin.y) };
  if (!offset.x && !offset.y) return doc;
  return writeRasterCels(doc, raster.flatMap(({ id: layerId }) => {
    const pixels = rasterCelPixels(doc, layerId, frameIndex);
    return pixels ? [{ layerId, frameIndex, pixels: translateRaster(pixels, doc.width, doc.height, offset) }] : [];
  }));
}
