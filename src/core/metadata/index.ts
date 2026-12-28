
import type {
  FrameEvent, GameMetadata, MetadataBox, Pivot, Point, Rect, Slice9, Socket, SocketAttachment, SocketKeyframe,
} from "../types";
import { fitSlice9 } from "./slice9";

export const BOX_LABELS = { hitbox: "攻击框", hurtbox: "受击框", collider: "碰撞框", trigger: "触发框" } as const;

export function getBoxesAtFrame(meta: GameMetadata, frameIndex: number): MetadataBox[] {
  return meta.boxes.filter((box) => box.fromFrame <= frameIndex && frameIndex <= box.toFrame);
}

export function getSocketAtFrame(socket: Socket, frameIndex: number): SocketKeyframe | null {
  let lastFrame = -1;
  for (const index of Object.keys(socket.keyframes).map(Number)) {
    if (index > lastFrame && index <= frameIndex) lastFrame = index;
  }
  return lastFrame < 0 ? null : socket.keyframes[lastFrame];
}

export type SocketAtFrame = { socket: Socket; position: SocketKeyframe };
export function getSocketsAtFrame(meta: GameMetadata, frameIndex: number): SocketAtFrame[] {
  return meta.sockets.flatMap((socket) => {
    const position = getSocketAtFrame(socket, frameIndex);
    return position ? [{ socket, position }] : [];
  });
}

export function getPivotInPixels(pivot: Pivot, width: number, height: number): Point {
  return pivot.normalized ? { x: pivot.x * width, y: pivot.y * height } : { x: pivot.x, y: pivot.y };
}

export function getEffectivePivot(meta: GameMetadata, frameIndex: number): Pivot {
  return meta.framePivots?.[frameIndex] ?? meta.pivot;
}

function samePivot(a: Pivot | undefined, b: Pivot): boolean {
  return a?.x === b.x && a.y === b.y && a.normalized === b.normalized;
}

export function setFramePivot(meta: GameMetadata, frameIndex: number, pivot: Pivot | null): GameMetadata {
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) return meta;
  const old = meta.framePivots?.[frameIndex];
  if (pivot) {
    if (!Number.isFinite(pivot.x) || !Number.isFinite(pivot.y) || samePivot(old, pivot)) return meta;
    return { ...meta, framePivots: { ...meta.framePivots, [frameIndex]: { ...pivot } } };
  }
  if (!old) return meta;
  const { framePivots, ...rest } = meta;
  const remaining = { ...framePivots };
  delete remaining[frameIndex];
  return Object.keys(remaining).length ? { ...rest, framePivots: remaining } : rest;
}

function pivotFromPixels(point: Point, normalized: boolean, width: number, height: number): Pivot {
  return normalized ? { x: point.x / width, y: point.y / height, normalized } : { ...point, normalized };
}

export function setPivot(meta: GameMetadata, pivot: Pivot): GameMetadata {
  return samePivot(meta.pivot, pivot) ? meta : { ...meta, pivot };
}

export function setPivotInPixels(meta: GameMetadata, point: Point, width: number, height: number): GameMetadata {
  return setPivot(meta, pivotFromPixels(point, meta.pivot.normalized, width, height));
}

export function setEffectivePivotInPixels(
  meta: GameMetadata, frameIndex: number, point: Point, width: number, height: number,
): GameMetadata {
  const override = meta.framePivots?.[frameIndex];
  return override
    ? setFramePivot(meta, frameIndex, pivotFromPixels(point, override.normalized, width, height))
    : setPivotInPixels(meta, point, width, height);
}

export function setSlice9(meta: GameMetadata, slice9: Slice9 | null): GameMetadata {
  const old = meta.slice9;
  if (slice9 === old || (old && slice9 && old.l === slice9.l && old.r === slice9.r && old.t === slice9.t && old.b === slice9.b)) {
    return meta;
  }
  return { ...meta, slice9 };
}

export function setSliceMargin(
  meta: GameMetadata, side: keyof Slice9, margin: number, width: number, height: number,
): GameMetadata {
  if (!meta.slice9 || !Number.isFinite(margin)) return meta;
  const opposite = { l: "r", r: "l", t: "b", b: "t" } as const;
  const size = side === "l" || side === "r" ? width : height;
  const limit = Math.max(0, size - 1 - meta.slice9[opposite[side]]);
  return setSlice9(meta, fitSlice9({ ...meta.slice9, [side]: Math.max(0, Math.min(limit, Math.round(margin))) }, width, height));
}

/** A deterministic ID allocator for additions, including boxes split by a frame reorder. */
export function allocateAnnotationId(meta: GameMetadata, prefix: "box" | "sock"): string {
  const used = new Set([...meta.boxes, ...meta.sockets].map(({ id }) => id));
  let index = used.size + 1;
  while (used.has(prefix + "_" + index)) index++;
  return prefix + "_" + index;
}

export function addBox(meta: GameMetadata, box: Omit<MetadataBox, "id">): GameMetadata {
  return { ...meta, boxes: [...meta.boxes, { ...box, id: allocateAnnotationId(meta, "box") }] };
}

export function updateBox(meta: GameMetadata, id: string, patch: Partial<Omit<MetadataBox, "id">>): GameMetadata {
  if (!meta.boxes.some((box) => box.id === id)) return meta;
  return { ...meta, boxes: meta.boxes.map((box) => box.id === id ? { ...box, ...patch } : box) };
}

export function removeBox(meta: GameMetadata, id: string): GameMetadata {
  const boxes = meta.boxes.filter((box) => box.id !== id);
  return boxes.length === meta.boxes.length ? meta : { ...meta, boxes };
}

export function addSocket(meta: GameMetadata, socket: Omit<Socket, "id">): GameMetadata {
  return { ...meta, sockets: [...meta.sockets, { ...socket, id: allocateAnnotationId(meta, "sock") }] };
}

export function updateSocket(meta: GameMetadata, id: string, patch: Partial<Omit<Socket, "id">>): GameMetadata {
  if (!meta.sockets.some((socket) => socket.id === id)) return meta;
  return { ...meta, sockets: meta.sockets.map((socket) => socket.id === id ? { ...socket, ...patch } : socket) };
}

export function removeSocket(meta: GameMetadata, id: string): GameMetadata {
  const sockets = meta.sockets.filter((socket) => socket.id !== id);
  if (sockets.length === meta.sockets.length) return meta;
  return { ...setSocketAttachment(meta, id, null), sockets };
}

/** Each socket can bind one external preview. The binding follows the socket ID. */
export function setSocketAttachment(
  meta: GameMetadata, socketId: string, attachment: Omit<SocketAttachment, "socketId"> | null,
): GameMetadata {
  const attachments = meta.socketAttachments ?? [];
  const index = attachments.findIndex((item) => item.socketId === socketId);
  if (!attachment) {
    if (index < 0) return meta;
    const { socketAttachments, ...rest } = meta;
    const remaining = socketAttachments!.filter((item) => item.socketId !== socketId);
    return remaining.length ? { ...rest, socketAttachments: remaining } : rest;
  }
  if (!meta.sockets.some((socket) => socket.id === socketId) || !attachment.sourcePath.trim()) return meta;
  const next = attachments.slice();
  const value = { ...attachment, socketId };
  if (index < 0) next.push(value);
  else next[index] = value;
  return { ...meta, socketAttachments: next };
}

export function setSocketKeyframe(meta: GameMetadata, id: string, frameIndex: number, keyframe: SocketKeyframe): GameMetadata {
  const socket = meta.sockets.find((candidate) => candidate.id === id);
  if (!socket || !Number.isInteger(frameIndex) || frameIndex < 0) return meta;
  const previous = socket.keyframes[frameIndex];
  if (previous && previous.x === keyframe.x && previous.y === keyframe.y && previous.angle === keyframe.angle) return meta;
  return updateSocket(meta, id, { keyframes: { ...socket.keyframes, [frameIndex]: keyframe } });
}

export function removeSocketKeyframe(meta: GameMetadata, id: string, frameIndex: number): GameMetadata {
  const socket = meta.sockets.find((candidate) => candidate.id === id);
  if (!socket || !Object.hasOwn(socket.keyframes, frameIndex)) return meta;
  const keyframes = { ...socket.keyframes };
  delete keyframes[frameIndex];
  return updateSocket(meta, id, { keyframes });
}

export function addFrameEvent(events: readonly FrameEvent[], event: FrameEvent): FrameEvent[] {
  return [...events, event];
}

export function updateFrameEvent(events: FrameEvent[], index: number, patch: Partial<FrameEvent>): FrameEvent[] {
  if (!events[index]) return events;
  return events.map((event, position) => position === index ? { ...event, ...patch } : event);
}

export function removeFrameEvent(events: FrameEvent[], index: number): FrameEvent[] {
  return events[index] ? events.filter((_, position) => position !== index) : events;
}

type CanvasSize = { width: number; height: number };
export type MetadataTransform =
  | ({ kind: "crop"; rect: Rect } & CanvasSize)
  | ({ kind: "resize"; newWidth: number; newHeight: number } & CanvasSize)
  | ({ kind: "reframe"; newWidth: number; newHeight: number; offset: Point } & CanvasSize)
  | ({ kind: "rotate"; degrees: 90 | -90 | 180 } & CanvasSize)
  | ({ kind: "flip"; axis: "x" | "y" } & CanvasSize);

type Geometry = CanvasSize & { point(point: Point): Point; angle(angle: number): number };
export function normalizeAngle(angle: number): number {
  return ((angle % 360) + 360) % 360;
}

function geometry(op: MetadataTransform): Geometry {
  const { width, height } = op;
  const sameAngle = (angle: number) => angle;
  switch (op.kind) {
    case "crop":
      return {
        width: op.rect.w, height: op.rect.h, point: ({ x, y }) => ({ x: x - op.rect.x, y: y - op.rect.y }),
        angle: sameAngle,
      };
    case "reframe":
      return {
        width: op.newWidth, height: op.newHeight,
        point: ({ x, y }) => ({ x: x + op.offset.x, y: y + op.offset.y }), angle: sameAngle,
      };
    case "resize": {
      const sx = op.newWidth / width;
      const sy = op.newHeight / height;
      return {
        width: op.newWidth, height: op.newHeight, point: ({ x, y }) => ({ x: x * sx, y: y * sy }),
        angle: sx === sy ? sameAngle : (angle) => {
          const radians = angle * Math.PI / 180;
          return normalizeAngle(Math.atan2(sy * Math.sin(radians), sx * Math.cos(radians)) * 180 / Math.PI);
        },
      };
    }
    case "rotate":
      if (op.degrees === 180) return {
        width, height, point: ({ x, y }) => ({ x: width - x, y: height - y }),
        angle: (angle) => normalizeAngle(angle + 180),
      };
      return {
        width: height, height: width,
        point: op.degrees === 90 ? ({ x, y }) => ({ x: height - y, y: x }) : ({ x, y }) => ({ x: y, y: width - x }),
        angle: (angle) => normalizeAngle(angle + op.degrees),
      };
    case "flip":
      return {
        width, height,
        point: op.axis === "x" ? ({ x, y }) => ({ x: width - x, y }) : ({ x, y }) => ({ x, y: height - y }),
        angle: (angle) => normalizeAngle(op.axis === "x" ? 180 - angle : -angle),
      };
  }
}

function mapRect({ x, y, w, h }: Rect, mapPoint: Geometry["point"]): Rect {
  const first = mapPoint({ x, y });
  const last = mapPoint({ x: x + w, y: y + h });
  return { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), w: Math.abs(last.x - first.x), h: Math.abs(last.y - first.y) };
}

/** Convert stretch-region boundaries into insets on the destination canvas. */
function transformSlice9(slice: Slice9, source: CanvasSize, target: Geometry): Slice9 {
  const center = mapRect({
    x: slice.l, y: slice.t, w: Math.max(0, source.width - slice.l - slice.r), h: Math.max(0, source.height - slice.t - slice.b),
  }, target.point);
  const bound = (value: number, size: number) => Math.max(0, Math.min(size, Math.round(value)));
  return fitSlice9({
    l: bound(center.x, target.width), r: target.width - bound(center.x + center.w, target.width),
    t: bound(center.y, target.height), b: target.height - bound(center.y + center.h, target.height),
  }, target.width, target.height);
}

/** Pixel-edge coordinates, origin at top left, x right and y down. Boxes may extend outside the canvas. */
export function transformMetadata(meta: GameMetadata, op: MetadataTransform): GameMetadata {
  const target = geometry(op);
  const transformPivot = (pivot: Pivot) => pivotFromPixels(
    target.point(getPivotInPixels(pivot, op.width, op.height)), pivot.normalized, target.width, target.height,
  );
  return {
    ...meta,
    pivot: transformPivot(meta.pivot),
    ...(meta.framePivots && {
      framePivots: Object.fromEntries(Object.entries(meta.framePivots).map(([index, pivot]) => [index, transformPivot(pivot)])),
    }),
    slice9: meta.slice9 && transformSlice9(meta.slice9, op, target),
    boxes: meta.boxes.map((box) => ({ ...box, rect: mapRect(box.rect, target.point) })),
    sockets: meta.sockets.map((socket) => ({
      ...socket,
      keyframes: Object.fromEntries(Object.entries(socket.keyframes).map(([index, pose]) => [
        index, { ...target.point(pose), angle: target.angle(pose.angle) },
      ])),
    })),
  };
}
