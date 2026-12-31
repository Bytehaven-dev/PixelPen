
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import { Artwork } from "../Artwork";
import {
  addBox, addSocket, getBoxesAtFrame, getEffectivePivot, getPivotInPixels, getSocketAtFrame,
  getSocketsAtFrame, normalizeAngle, setEffectivePivotInPixels, setSliceMargin, setSocketKeyframe, updateBox,
} from "../core/metadata";
import { getSocketAttachmentPlacements, watchSocketAttachmentAsset } from "../core/metadata/attachments";
import type { SocketAttachmentAsset, SocketAttachmentPlacement } from "../core/metadata/attachments";
import { getSocketMotionPath } from "../core/motion/motionPath";
import type { MotionNode } from "../core/motion/motionPath";
import type { BoxKind, GameMetadata, MetadataBox, Point, Rect, Slice9, SocketAttachment, SocketKeyframe } from "../core/types";
import { label as uiLabel } from "../ui";

export type AnnotationMode = "pivot" | "slice9" | BoxKind | "socket";
export type MotionPathOverlay = {
  nodes: readonly MotionNode[];
  onMove?(node: MotionNode): void;
  /** Receives drag positions, then null when the gesture ends or is cancelled. */
  onPreview?(node: MotionNode | null): void;
};
export type MetadataOverlayProps = {
  metadata: GameMetadata;
  width: number;
  height: number;
  /** CSS pixels per document pixel. Mount inside the positioned sprite board. */
  zoom: number;
  frameIndex: number;
  frameCount: number;
  active: boolean;
  /** Keep annotations and motion paths visible while the canvas owns input. */
  readOnly?: boolean;
  mode: AnnotationMode;
  visible?: boolean;
  name?: string;
  hold?: boolean;
  hiddenIds?: ReadonlySet<string>;
  selectedId?: string | null;
  projectPath?: string | null;
  attachmentLayer?: "front" | "back" | "both" | "none";
  attachmentAssets?: ReadonlyMap<string, SocketAttachmentAsset>;
  /** Use cumulative document time when the source attachment has its own animation durations. */
  playheadMs?: number;
  /** Undefined traces the selected socket while editing sockets. Null clears the trajectory. */
  motionPath?: MotionPathOverlay | null;
  onSelectAnnotation?(id: string | null): void;
  onMetadataChange(metadata: GameMetadata, label: string): void;
};

export const BOX_LABEL_PAIRS: Record<BoxKind, readonly [string, string]> = {
  hitbox: ["攻击框", "Hitbox"],
  hurtbox: ["受击框", "Hurtbox"],
  collider: ["碰撞框", "Collider"],
  trigger: ["触发区", "Trigger"],
};
export function boxKindLabel(kind: BoxKind): string {
  const [zh, en] = BOX_LABEL_PAIRS[kind];
  return uiLabel(zh, en);
}
export const BOX_COLORS: Record<BoxKind, string> = {
  hitbox: "#f4777d", hurtbox: "#77b4ef", collider: "#a3da7d", trigger: "#f4cc69",
};
const SLICE_COLORS: Record<keyof Slice9, string> = { l: "#82cbe8", r: "#82cbe8", t: "#e0acff", b: "#e0acff" };
const PAST = "#e782cd", FUTURE = "#73d9e5";
const EMPTY_ASSETS: ReadonlyMap<string, SocketAttachmentAsset> = new Map();

export function useSocketAttachmentAssets(
  attachments: readonly SocketAttachment[] | undefined, projectPath?: string | null,
): ReadonlyMap<string, SocketAttachmentAsset> {
  const key = JSON.stringify([...new Set(attachments?.map(({ sourcePath }) => sourcePath))].sort());
  const [state, setState] = useState<{ key: string; path?: string | null; assets: ReadonlyMap<string, SocketAttachmentAsset> }>();
  useLayoutEffect(() => {
    const paths = JSON.parse(key) as string[];
    const assets = new Map<string, SocketAttachmentAsset>();
    setState(undefined);
    const releases = paths.map(path => watchSocketAttachmentAsset(path, projectPath, asset => {
      assets.set(path, asset);
      setState({ key, path: projectPath, assets: new Map(assets) });
    }));
    return () => { for (const release of releases) release(); };
  }, [key, projectPath]);
  return state?.key === key && state.path === projectPath ? state.assets : EMPTY_ASSETS;
}

export function SocketAttachmentLayer({ placements, zoom, layer }: {
  placements: readonly SocketAttachmentPlacement[]; zoom: number; layer: SocketAttachment["zOrder"];
}) {
  const images = placements.filter(({ attachment }) => attachment.zOrder === layer);
  if (!images.length) return null;
  return <div className={"pp-socket-attachment-" + layer} aria-hidden
    style={{ position: "absolute", inset: 0, zIndex: layer === "back" ? -1 : undefined, pointerEvents: "none" }}>
    {images.map(({ attachment, raster, x, y }, index) => <Artwork key={attachment.socketId + ":" + index}
      pixels={raster.pixels} width={raster.width} height={raster.height} style={{
        position: "absolute", imageRendering: "pixelated", left: x * zoom, top: y * zoom,
        width: raster.width * zoom, height: raster.height * zoom,
      }} />)}
  </div>;
}

const handles = [
  { x: 0, y: 0, cursor: "nwse-resize" }, { x: 0.5, y: 0, cursor: "ns-resize" }, { x: 1, y: 0, cursor: "nesw-resize" },
  { x: 0, y: 0.5, cursor: "ew-resize" }, { x: 1, y: 0.5, cursor: "ew-resize" },
  { x: 0, y: 1, cursor: "nesw-resize" }, { x: 0.5, y: 1, cursor: "ns-resize" }, { x: 1, y: 1, cursor: "nwse-resize" },
] as const;
type Handle = typeof handles[number];
type Action =
  | { kind: "pivot"; pivot: Point; place: boolean }
  | { kind: "slice9"; side: keyof Slice9; margin: number }
  | { kind: "box"; box: MetadataBox; handle?: Handle }
  | { kind: "newBox"; boxKind: BoxKind }
  | { kind: "socket"; id: string; pose: SocketKeyframe }
  | { kind: "motion"; node: MotionNode; socket?: string; onMove?: MotionPathOverlay["onMove"]; onPreview?: MotionPathOverlay["onPreview"] }
  | { kind: "newSocket" };
type Drag = {
  pointerId: number;
  rect: DOMRectReadOnly;
  origin: Point;
  base: GameMetadata;
  action: Action;
  frameIndex: number;
  width: number;
  height: number;
  mode: AnnotationMode;
};
type Preview = { drag: Drag; metadata: GameMetadata; newRect?: Rect; node?: MotionNode };

const nearest = (value: number, length: number) => {
  const half = length / 2;
  if (value <= half / 2) return 0;
  if (value >= length - half / 2) return length;
  return half;
};

function resizeBox(rect: Rect, handle: Handle, dx: number, dy: number): Rect {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.w;
  let bottom = rect.y + rect.h;
  if (handle.x === 0) left = Math.min(left + dx, right - Math.min(1, rect.w));
  if (handle.x === 1) right = Math.max(right + dx, left + Math.min(1, rect.w));
  if (handle.y === 0) top = Math.min(top + dy, bottom - Math.min(1, rect.h));
  if (handle.y === 1) bottom = Math.max(bottom + dy, top + Math.min(1, rect.h));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function makePreview(drag: Drag, point: Point, shift: boolean): Preview {
  const { base, action, origin, width, height, frameIndex } = drag;
  const dx = Math.round(point.x - origin.x);
  const dy = Math.round(point.y - origin.y);
  let metadata = base;

  switch (action.kind) {
    case "pivot": {
      const next = action.place ? point : { x: action.pivot.x + dx, y: action.pivot.y + dy };
      const pivot = shift ? { x: nearest(next.x, width), y: nearest(next.y, height) }
        : action.place ? { x: Math.round(next.x), y: Math.round(next.y) } : next;
      metadata = setEffectivePivotInPixels(base, frameIndex, pivot, width, height);
      break;
    }
    case "slice9": {
      const change = { l: dx, r: -dx, t: dy, b: -dy }[action.side];
      if (change) metadata = setSliceMargin(base, action.side, action.margin + change, width, height);
      break;
    }
    case "box": {
      const { box, handle } = action;
      if (dx || dy) {
        const rect = handle ? resizeBox(box.rect, handle, dx, dy) : { ...box.rect, x: box.rect.x + dx, y: box.rect.y + dy };
        metadata = updateBox(base, box.id, { rect });
      }
      break;
    }
    case "newBox": {
      const left = Math.round(origin.x);
      const top = Math.round(origin.y);
      const x = Math.round(point.x);
      const y = Math.round(point.y);
      return {
        drag, metadata, newRect: { x: Math.min(left, x), y: Math.min(top, y), w: Math.abs(x - left), h: Math.abs(y - top) },
      };
    }
    case "socket": {
      const { id, pose } = action;
      if (!dx && !dy) break;
      const next = shift
        ? { ...pose, angle: normalizeAngle(Math.round(Math.atan2(point.y - pose.y, point.x - pose.x) * 180 / Math.PI)) }
        : { ...pose, x: pose.x + dx, y: pose.y + dy };
      metadata = setSocketKeyframe(base, id, frameIndex, next);
      break;
    }
    case "motion": {
      const { node, socket } = action;
      if (!dx && !dy) break;
      const moved = { ...node, x: node.x + dx, y: node.y + dy };
      const tracked = socket && base.sockets.find(({ id }) => id === socket);
      const pose = tracked && getSocketAtFrame(tracked, node.frameIndex);
      if (pose && socket) metadata = setSocketKeyframe(base, socket, node.frameIndex, { x: moved.x, y: moved.y, angle: pose.angle });
      return { drag, metadata, node: moved };
    }
    case "newSocket":
      break;
  }
  return { drag, metadata };
}

function labelText(x: number, y: number, unit: number, color: string, label: string) {
  return <text x={x} y={y} fill={color} fontSize={11 * unit} fontFamily="var(--mono)" stroke="#131a22"
    paintOrder="stroke" strokeWidth={2.5 * unit} strokeLinejoin="round" pointerEvents="none">{label}</text>;
}

function motionSegment(nodes: readonly MotionNode[], index: number): string {
  const from = nodes[index], to = nodes[index + 1];
  const before = nodes[index - 1] ?? from, after = nodes[index + 2] ?? to;
  const c1 = { x: from.x + (to.x - before.x) / 6, y: from.y + (to.y - before.y) / 6 };
  const c2 = { x: to.x - (after.x - from.x) / 6, y: to.y - (after.y - from.y) / 6 };
  return "M " + from.x + " " + from.y + " C " + c1.x + " " + c1.y + " " + c2.x + " " + c2.y + " " + to.x + " " + to.y;
}

function motionHandles(nodes: readonly MotionNode[], frameIndex: number, unit: number) {
  const positions = new Map<string, MotionNode[]>();
  for (const node of nodes) {
    const key = node.x + ":" + node.y;
    const group = positions.get(key);
    if (group) group.push(node);
    else positions.set(key, [node]);
  }
  const handles = new Map<number, Point>();
  for (const group of positions.values()) {
    if (group.length < 2) continue;
    const overlapping = group.filter((node) => node.frameIndex !== frameIndex);
    const radius = Math.max(17, overlapping.length * 3.5) * unit;
    overlapping.forEach((node, index) => {
      const angle = index * 2 * Math.PI / overlapping.length - Math.PI / 2;
      handles.set(node.frameIndex, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
    });
  }
  return handles;
}

export function MetadataOverlay(props: MetadataOverlayProps) {
  const { metadata, width, height, frameIndex, mode, visible = true, zoom, attachmentLayer = "both" } = props;
  const active = props.active && !props.readOnly;
  const overlay = useRef<SVGSVGElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [localSelection, setLocalSelection] = useState<string | null>(null);
  const selectedId = props.selectedId === undefined ? localSelection : props.selectedId;
  const unit = 1 / (zoom > 0 ? zoom : 1);
  const assets = useSocketAttachmentAssets(props.attachmentAssets || attachmentLayer === "none" ? undefined : metadata.socketAttachments,
    props.projectPath);
  const attachmentAssets = props.attachmentAssets ?? assets;
  const defaultSocket = props.motionPath === undefined && props.active && mode === "socket"
    ? metadata.sockets.find(({ id }) => id === selectedId && !props.hiddenIds?.has(id)) : undefined;
  const motionEditable = !props.readOnly && Boolean(defaultSocket || props.motionPath?.onMove);

  function clearDrag(drag: Drag) {
    dragRef.current = null;
    setPreview(null);
    if (overlay.current?.hasPointerCapture(drag.pointerId)) overlay.current.releasePointerCapture(drag.pointerId);
    if (drag.action.kind === "motion") drag.action.onPreview?.(null);
  }

  useLayoutEffect(() => {
    // Cancelling capture before pointerup must not revive an earlier annotation drag.
    const drag = dragRef.current;
    if (props.readOnly && drag) clearDrag(drag);
  }, [props.readOnly]);

  function isCurrent(drag: Drag) {
    return drag.base === metadata && drag.frameIndex === frameIndex && drag.width === width && drag.height === height
      && drag.mode === mode && (drag.action.kind === "motion" ? motionEditable : active);
  }

  function select(id: string | null) {
    setLocalSelection(id);
    props.onSelectAnnotation?.(id);
  }

  function localPoint(event: PointerEvent<SVGElement>, rect: DOMRectReadOnly): Point {
    return { x: (event.clientX - rect.left) * width / rect.width, y: (event.clientY - rect.top) * height / rect.height };
  }

  function begin(event: PointerEvent<SVGElement>, action: Action) {
    if (!(action.kind === "motion" ? motionEditable : active) || event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    // A split or resize can move and rescale the SVG before the next pointer sample.
    const rect = overlay.current!.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const origin = localPoint(event, rect);
    const drag = { pointerId: event.pointerId, rect, origin, base: metadata, action, frameIndex, width, height, mode };
    dragRef.current = drag;
    overlay.current!.focus({ preventScroll: true });
    overlay.current!.setPointerCapture(event.pointerId);
    if (action.kind === "box") select(action.box.id);
    if (action.kind === "socket") select(action.id);
    setPreview(makePreview(drag, origin, event.shiftKey));
  }

  function move(event: PointerEvent<SVGSVGElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    if (isCurrent(drag)) {
      const next = makePreview(drag, localPoint(event, drag.rect), event.shiftKey);
      if (drag.action.kind === "motion") drag.action.onPreview?.(next.node ?? null);
      setPreview(next);
    }
  }

  function finish(event: PointerEvent<SVGSVGElement>, cancelled = false) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    clearDrag(drag);
    if (cancelled || !isCurrent(drag)) return;
    const point = localPoint(event, drag.rect);
    const result = makePreview(drag, point, event.shiftKey);
    let next = result.metadata;
    const name = props.name?.trim();
    const { action } = drag;
    if (action.kind === "motion" && result.node) action.onMove?.(result.node);

    if (action.kind === "newBox" && result.newRect?.w && result.newRect.h) {
      const kind = action.boxKind;
      next = addBox(next, {
        name: name || kind, kind, fromFrame: frameIndex, toFrame: props.hold ? props.frameCount - 1 : frameIndex,
        rect: result.newRect, props: {},
      });
      select(next.boxes[next.boxes.length - 1].id);
    }
    if (action.kind === "newSocket") {
      next = addSocket(next, {
        name: name || "socket", keyframes: { [frameIndex]: { x: Math.round(point.x), y: Math.round(point.y), angle: 0 } },
      });
      select(next.sockets[next.sockets.length - 1].id);
    }
    if (next !== metadata) props.onMetadataChange(next, action.kind === "motion" ? uiLabel("移动挂点轨迹节点", "Move socket path node") : uiLabel("编辑游戏标注", "Edit game annotation"));
  }

  const current = preview && isCurrent(preview.drag) ? preview : null;
  const meta = current?.metadata ?? metadata;
  const placements = useMemo(() => attachmentLayer === "none" ? [] : getSocketAttachmentPlacements(
    meta, frameIndex, attachmentAssets, { hiddenIds: props.hiddenIds, elapsedMs: props.playheadMs },
  ), [attachmentLayer, meta, frameIndex, attachmentAssets, props.hiddenIds, props.playheadMs]);
  const sourceSocket = defaultSocket && meta.sockets.find(({ id }) => id === defaultSocket.id);
  const nodes = props.motionPath?.nodes.map((node) => current?.node?.frameIndex === node.frameIndex ? current.node : node)
    ?? (sourceSocket ? getSocketMotionPath(sourceSocket, props.frameCount, frameIndex, 4) : []);
  const nodeOffsets = motionHandles(nodes, frameIndex, unit);
  const showAnnotations = props.active || visible;
  const withHit = (enabled: boolean) => active && enabled ? "auto" : "none";
  const pivot = getPivotInPixels(getEffectivePivot(meta, frameIndex), width, height);
  const pivotOverride = Boolean(meta.framePivots?.[frameIndex]);
  const slice = meta.slice9;
  const sides: { side: keyof Slice9; x1: number; y1: number; x2: number; y2: number }[] = slice ? [
    { side: "l", x1: slice.l, y1: 0, x2: slice.l, y2: height },
    { side: "r", x1: width - slice.r, y1: 0, x2: width - slice.r, y2: height },
    { side: "t", x1: 0, y1: slice.t, x2: width, y2: slice.t },
    { side: "b", x1: 0, y1: height - slice.b, x2: width, y2: height - slice.b },
  ] : [];

  // SVG uses paint order for hit testing. Keep the active handle above overlapping namesakes and motion nodes.
  const shapes: ReactNode[] = [];
  let editing: ReactNode;
  for (const box of showAnnotations ? getBoxesAtFrame(meta, frameIndex) : []) {
    if (props.hiddenIds?.has(box.id)) continue;
    const { rect, kind } = box;
    const color = BOX_COLORS[kind];
    const picked = selectedId === box.id;
    const editable = active && mode === kind;
    const shape = <g key={box.id} pointerEvents={editable ? "auto" : "none"}>
      <rect x={rect.x} y={rect.y} width={Math.max(0, rect.w)} height={Math.max(0, rect.h)}
        fill={color} fillOpacity={picked ? 0.22 : 0.12} stroke={color} strokeWidth={picked ? 2 : 1}
        vectorEffect="non-scaling-stroke" cursor={editable ? "move" : undefined}
        onPointerDown={(event) => begin(event, { kind: "box", box })}><title>{uiLabel(...BOX_LABEL_PAIRS[kind]) + " · " + box.name}</title></rect>
      {labelText(rect.x + 3 * unit, rect.y + 11 * unit, unit, color, box.name)}
      {picked && editable && handles.map((handle) => <rect key={handle.x + "," + handle.y}
        x={rect.x + rect.w * handle.x - 3.5 * unit} y={rect.y + rect.h * handle.y - 3.5 * unit}
        width={7 * unit} height={7 * unit} fill="var(--panel)" stroke={color} strokeWidth={1}
        vectorEffect="non-scaling-stroke" cursor={handle.cursor}
        onPointerDown={(event) => begin(event, { kind: "box", box, handle })} />)}
      {picked && editable && Math.min(rect.w, rect.h) < 9 * unit &&
        <rect x={rect.x + rect.w / 2 - 3 * unit} y={rect.y + rect.h / 2 - 3 * unit} width={6 * unit} height={6 * unit}
          fill="transparent" cursor="move" onPointerDown={(event) => begin(event, { kind: "box", box })} />}
    </g>;
    if (picked && editable) editing = shape;
    else shapes.push(shape);
  }
  for (const { socket, position } of showAnnotations ? getSocketsAtFrame(meta, frameIndex) : []) {
    if (props.hiddenIds?.has(socket.id)) continue;
    const picked = selectedId === socket.id;
    const shape = <g key={socket.id} transform={"translate(" + position.x + " " + position.y + ")"} pointerEvents={withHit(mode === "socket")}
      cursor="move" onPointerDown={(event) => begin(event, { kind: "socket", id: socket.id, pose: position })}>
      <title>{socket.name + " · " + uiLabel("Shift 拖动调整角度", "Shift+drag to rotate")}</title>
      <circle r={11 * unit} fill="transparent" />
      {picked && <circle r={9 * unit} fill="none" stroke="var(--accent)" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
      <g stroke="#f4cc69" fill="var(--well)">
        <circle r={5 * unit} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        <path d={"M" + (-7 * unit) + " 0h" + (14 * unit) + " M0 " + (-7 * unit) + "v" + (14 * unit)}
          strokeWidth={1} vectorEffect="non-scaling-stroke" />
        <g transform={"rotate(" + position.angle + ")"}>
          <line x1={6 * unit} y1={0} x2={14 * unit} y2={0} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          <polygon points={(14 * unit) + ",0 " + (10 * unit) + "," + (-3 * unit) + " " + (10 * unit) + "," + (3 * unit)}
            fill="#f4cc69" stroke="none" />
        </g>
      </g>
      {labelText(8 * unit, -7 * unit, unit, "#f4cc69", socket.name)}
    </g>;
    if (picked && active && mode === "socket") editing = shape;
    else shapes.push(shape);
  }

  return <>
    {(attachmentLayer === "back" || attachmentLayer === "both")
      && <SocketAttachmentLayer placements={placements} zoom={zoom} layer="back" />}
    {(attachmentLayer === "front" || attachmentLayer === "both")
      && <SocketAttachmentLayer placements={placements} zoom={zoom} layer="front" />}
    {(showAnnotations || nodes.length > 0) && <svg ref={overlay} viewBox={"0 0 " + width + " " + height} preserveAspectRatio="none"
    tabIndex={active || motionEditable ? -1 : undefined} aria-label={active || motionEditable ? uiLabel("游戏标注画布", "Game annotation overlay") : undefined}
    aria-hidden={!active && !motionEditable}
    style={{
      position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "visible",
      pointerEvents: active ? "auto" : "none", touchAction: active ? "none" : undefined, outline: "none", zIndex: active ? 3 : undefined,
      cursor: active && mode !== "slice9" ? "crosshair" : undefined,
    }}
    onKeyDown={event => {
      const drag = dragRef.current;
      if (event.key !== "Escape" || !drag || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      clearDrag(drag);
    }}
    onPointerDown={(event) => {
      if (mode === "pivot") begin(event, { kind: "pivot", pivot, place: true });
      else if (mode === "socket") begin(event, { kind: "newSocket" });
      else if (mode !== "slice9") begin(event, { kind: "newBox", boxKind: mode });
      else if (active && event.button === 0) event.stopPropagation();
    }}
    onPointerMove={move} onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
    onLostPointerCapture={(event) => finish(event, true)}>
    {showAnnotations && <>
    {sides.map(({ side, ...line }) => <g key={side} pointerEvents={withHit(mode === "slice9")}>
      <line {...line} stroke={SLICE_COLORS[side]} strokeWidth={1} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
      <line {...line} stroke="transparent" strokeWidth={12} vectorEffect="non-scaling-stroke"
        cursor={side === "l" || side === "r" ? "ew-resize" : "ns-resize"}
        onPointerDown={(event) => begin(event, { kind: "slice9", side, margin: slice![side] })} />
    </g>)}
    {shapes}
    {current?.newRect && current.drag.action.kind === "newBox" && <rect
      x={current.newRect.x} y={current.newRect.y} width={current.newRect.w} height={current.newRect.h}
      stroke={BOX_COLORS[current.drag.action.boxKind]} fill={BOX_COLORS[current.drag.action.boxKind]} fillOpacity={0.2}
      strokeWidth={1} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" pointerEvents="none" />}
    <g transform={"translate(" + pivot.x + " " + pivot.y + ")"} pointerEvents={withHit(mode === "pivot")}
      cursor="move" onPointerDown={(event) => begin(event, { kind: "pivot", pivot, place: false })}>
      <title>{(pivotOverride ? uiLabel("逐帧锚点", "Per-frame pivot") : uiLabel("文档默认锚点", "Default document pivot")) + " · " + uiLabel("Shift 吸附中心或边缘", "Shift to snap to center or edge")}</title>
      <circle r={11 * unit} fill="transparent" />
      {pivotOverride
        ? <rect x={-5 * unit} y={-5 * unit} width={10 * unit} height={10 * unit} transform="rotate(45)"
          fill="var(--panel)" stroke="var(--accent)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
        : <circle r={5 * unit} fill="var(--panel)" stroke="var(--accent)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
      <path d={"M" + (-9 * unit) + " 0h" + (18 * unit) + " M0 " + (-9 * unit) + "v" + (18 * unit)}
        stroke="var(--accent)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </g>
    </>}
    {nodes.slice(0, -1).map((node, index) => <path key={"segment-" + node.frameIndex} d={motionSegment(nodes, index)} fill="none"
      stroke={nodes[index + 1].frameIndex <= frameIndex ? PAST : FUTURE} strokeWidth={1.5} vectorEffect="non-scaling-stroke"
      strokeDasharray={nodes[index + 1].frameIndex - node.frameIndex > 1 ? "3 3" : undefined} pointerEvents="none" />)}
    {nodes.map((node) => {
      const now = node.frameIndex === frameIndex;
      const color = now ? "var(--accent)" : node.frameIndex < frameIndex ? PAST : FUTURE;
      // Leave the live socket handle available to angular editing while the arc is open.
      const editable = motionEditable && (!defaultSocket || !now);
      const label = uiLabel("轨迹节点，第 " + (node.frameIndex + 1) + " 帧", "Motion node, frame " + (node.frameIndex + 1));
      const offset = nodeOffsets.get(node.frameIndex) ?? { x: 0, y: 0 };
      return <g key={node.frameIndex} transform={"translate(" + (node.x + offset.x) + " " + (node.y + offset.y) + ")"}
        pointerEvents={editable ? "auto" : "none"} style={{ touchAction: "none", cursor: editable ? "move" : undefined }}
        tabIndex={editable ? 0 : undefined} role={editable ? "button" : undefined} aria-label={editable ? label : undefined}
        onPointerDown={editable ? (event) => begin(event, {
          kind: "motion", node, socket: defaultSocket?.id, onMove: props.motionPath?.onMove, onPreview: props.motionPath?.onPreview,
        }) : undefined}
        onKeyDown={editable ? (event) => {
          const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
          const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
          if (!dx && !dy) return;
          event.preventDefault();
          event.stopPropagation();
          const moved = { ...node, x: node.x + dx, y: node.y + dy };
          if (props.motionPath?.onMove) props.motionPath.onMove(moved);
          else if (defaultSocket) {
            const pose = getSocketAtFrame(defaultSocket, node.frameIndex);
            if (pose) props.onMetadataChange(setSocketKeyframe(metadata, defaultSocket.id, node.frameIndex,
              { x: moved.x, y: moved.y, angle: pose.angle }), uiLabel("移动挂点轨迹节点", "Move socket path node"));
          }
        } : undefined}>
        <title>{label}</title>
        {(offset.x || offset.y) ? <line x1={-offset.x} y1={-offset.y} x2={0} y2={0} stroke={color}
          strokeOpacity={0.65} strokeWidth={1} vectorEffect="non-scaling-stroke" pointerEvents="none" /> : null}
        <circle r={9 * unit} fill="transparent" />
        <circle r={(now ? 5 : 4) * unit} stroke={color} strokeWidth={1.5}
          vectorEffect="non-scaling-stroke" fill={now ? color : "var(--well)"} />
        {labelText(7 * unit, -5 * unit, unit, color, String(node.frameIndex + 1))}
      </g>;
    })}
    {editing}
  </svg>}
  </>;
}
