
import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Flag, Repeat2, ZoomIn, ZoomOut, Tags, AudioLines, ChevronLeft, ChevronRight, Copy, Film, Grid2X2, Link2, Lock, MoveRight, Pause, LocateFixed, Play, Plus, Trash2, X } from "lucide-react";
import { Artwork } from "../../Artwork";
import type { AgentDrawing } from "../../core/agentDrawing";
import type { Locale } from "../../core/settings";
import { layerAncestors } from "../../core/layers/tree";
import { rasterCelAccess } from "../../core/selection/rasterTargets";
import { MAX_FRAMES } from "../../core/types";
import type { AnimationTag, CelId, LayerId, PixelDocument, Pixels } from "../../core/types";
import type { OnionSettings } from "../../core/timeline/onion";
import {
  applyPositionPlan, canPasteCels, clearCels, copyCels, countCelReferences, createFrameLockCheck, cutPixelsUnchanged, deleteFrame, deleteFrames, duplicateFrame, duplicateFrames, getCelId, insertFrame, linkSelectedCels,
  moveCels, moveFrame, pasteCels, planFrameAlignment, positionLayerAccess, removeTag, reverseFrameSelection, saveTag, scaleFrameDurations, setFrameMarker, setFrameDurations, setTimelineFps,
  planFrameSplit, splitFrame, unlinkSelectedCels, writableCelLayers,
} from "../../core/timeline/ops";
import type { CelAddress, CelClipboard, TagDraft } from "../../core/timeline/ops";
import { isContiguousFrames, selectFrameIndices, sortedSelectedFrames } from "../../core/timeline/selection";
import type { FrameSelectModifiers } from "../../core/timeline/selection";
import { FrameRuler } from "./FrameRuler";
import { useAgentDisplay } from "../AgentDrawing";
import type { AgentDisplay } from "../AgentDrawing";
import { agentThumbnailSlices } from "../../core/frameThumbnail";
import { celHasInk, createAgentThumbnails, createCelProjection, revealOffset } from "./agentPreview";
import type { PlaybackTag, PreviewLoop } from "../../core/timeline/playback";
import { MIN_FRAME_MS, normalizeDurationMs } from "../../core/timeline/playback";
import { label as uiLabel } from "../../ui";
import { eventChord, isNudgeCommand } from "../../shortcuts";
import type { ShortcutId } from "../../shortcuts";
import { AudioTrack, type TemporaryAudio } from "./AudioTrack";
import { ContextMenu, DurationForm, FpsForm, InlineNumber, MarkerForm, OnionControls, TAG_COLOR, TagForm, TimelineIcon, TimelineTools, TweenForm } from "./controls";
import type { Menu, MenuItem } from "./controls";
import { CollapseChevron, SegmentedControl, VisualSelect } from "../ui/Controls";
import type { VisualSelectOption } from "../ui/Controls";
import { computeReorderShift, computeReorderSlot } from "../../core/uiControlMath";
import "./timeline.css";

export type TimelineProps = {
  locale: Locale; // Invalidate the memoized labels without remounting the timeline.
  doc: PixelDocument;
  agentJob?: AgentDrawing;
  variantId?: string | null;
  bindings: ReadonlyMap<string, ShortcutId>;
  frameIndex: number;
  activeLayerId: LayerId;
  playing: boolean;
  dropped: number;
  speed: number;
  onSpeedChange(speed: number): void;
  zoom: number;
  onZoomChange(zoom: number): void;
  loop?: PlaybackTag;
  onLoopChange(loop?: PreviewLoop): void;
  selectedTagId: string | null;
  projectPath?: string | null;
  temporaryAudio?: TemporaryAudio;
  onTemporaryAudioChange(value?: TemporaryAudio): void;
  onionEnabled: boolean;
  onionSettings: OnionSettings;
  onionHoldKey: string;
  collapsed: boolean;
  onCollapseChange(collapsed: boolean): void;
  height?: number;
  onHeightChange?(height: number): void;
  onFrameRange?(ids: string[]): void;
  onReviewAlignment(ids: string[], mode: "bottom" | "pivotCenter"): void;
  /** Does not create a history command. A cell pick may update both indices at once. */
  onSelect(frameIndex: number, layerId?: LayerId): void;
  onPlayingChange(playing: boolean): void;
  onSelectedTagChange(tagId: string | null): void;
  onOnionChange(enabled: boolean, settings: OnionSettings): void;
  /** Commit one undoable edit and adopt the returned active indices. */
  onDocumentChange(doc: PixelDocument, label: string): boolean | void;
  renderThumbnail(frameIndex: number): ReactNode;
};

type CellPoint = { row: number; frame: number };
// A deliberate single-frame pick overrides a paused loop without arming a batch edit.
type TimelineSelection = { kind: "current" } | { kind: "frames" | "cells"; keys: ReadonlySet<number> };
const NO_SELECTION: ReadonlySet<number> = new Set();
type DragBase = { pointerId: number; x: number; y: number; originX: number; originY: number; moved: boolean };
type FrameDrag = DragBase & {
  kind: "frame";
  frameId: string;
  from: number;
  shift: boolean;
  toggle: boolean;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
};
type DragGhost = {
  from: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  x: number;
  y: number;
  outside: boolean;
};
type CellDrag = DragBase & {
  kind: "cell";
  start: CellPoint;
  end: CellPoint;
  shift: boolean;
  toggle: boolean;
  base: ReadonlySet<number>;
  selected: ReadonlySet<number>;
};
type Gesture = FrameDrag | CellDrag;
type Clipboard =
  | { kind: "copy"; content: CelClipboard }
  | { kind: "move"; content: CelClipboard; addresses: CelAddress[]; frames: PixelDocument["frames"]; layers: PixelDocument["layers"] };

const STRIP_COLUMN = 84;
const MATRIX_COLUMN = 54;
const LAYER_COLUMN = 105;
const ROW_HEIGHT = 25;
const RULER_HEIGHT = 20;
const STRIP_HEADER_HEIGHT = 83;
const MATRIX_HEADER_HEIGHT = 32;
const TAG_LANE_HEIGHT = 24;
const ZOOM_LEVELS = [.65, .8, 1, 1.25, 1.5, 2];
const MAX_HEIGHT = 420;
const matrixKey = ({ row, frame }: CellPoint) => row * MAX_FRAMES + frame;
function nearestCell(keys: ReadonlySet<number>, origin: CellPoint): CellPoint {
  let nearest = origin;
  let distance = Infinity;
  for (const key of keys) {
    const row = Math.floor(key / MAX_FRAMES);
    const frame = key % MAX_FRAMES;
    const candidate = Math.abs(row - origin.row) + Math.abs(frame - origin.frame);
    if (candidate < distance || (candidate === distance && key < matrixKey(nearest))) {
      nearest = { row, frame };
      distance = candidate;
    }
  }
  return nearest;
}
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const sameCell = (a: CellPoint, b: CellPoint) => a.row === b.row && a.frame === b.frame;
const frameLabel = (index: number) => String(index + 1).padStart(2, "0");

function tagTracks(tags: readonly AnimationTag[]) {
  const ends: number[] = [];
  const tracks = [...tags].sort((a, b) => a.from - b.from || a.to - b.to).map((tag) => {
    let lane = ends.findIndex((last) => last < tag.from);
    if (lane < 0) lane = ends.length;
    ends[lane] = tag.to;
    return { tag, lane };
  });
  return { tracks, height: ends.length * TAG_LANE_HEIGHT };
}

function revealLayer(scroll: HTMLElement, top: number) {
  if (top < scroll.scrollTop + RULER_HEIGHT) scroll.scrollTop = top - RULER_HEIGHT;
  else if (top + ROW_HEIGHT > scroll.scrollTop + scroll.clientHeight) {
    scroll.scrollTop = top + ROW_HEIGHT - scroll.clientHeight;
  }
}

function AgentThumbnail({ strokes, index, priority, variantId, request }: {
  strokes: AgentDrawing["strokes"]; index: number; priority: boolean; variantId?: string | null;
  request: ReturnType<typeof createAgentThumbnails>;
}) {
  const doc = strokes.preview, variant = variantId ?? null;
  const scale = Math.min(1, 56 / Math.max(doc.width, doc.height));
  const width = Math.max(1, Math.round(doc.width * scale)), height = Math.max(1, Math.round(doc.height * scale));
  const id = doc.frames[index].id;
  const version = strokes.frameKey(index, variant);
  const [ready, setReady] = useState<{ request: typeof request; id: string; version: string; pixels: Pixels }>();
  const shown = ready?.request === request && ready.id === id ? ready : undefined;
  const needsPaint = shown?.version !== version;
  const paintLatest = useEffectEvent(() => request(version,
    agentThumbnailSlices(strokes, index, variant, width, height),
    pixels => setReady({ request, id, version, pixels }), priority,
    () => strokes.preview.frames[index]?.id === id && strokes.frameKey(index, variant) === version));
  // Keep the last successful card until its replacement is ready. Drop stale
  // work before the next RAF, including playback buffers changed in place.
  useLayoutEffect(() => {
    if (needsPaint) return paintLatest();
  }, [request, id, needsPaint, version, priority]);
  return <span className="frame-thumbnail" data-agent-preview="true">
    <Artwork width={width} height={height} pixels={shown?.pixels ?? null} />
  </span>;
}

/** Nonadjacent references get a line below the intervening cells. */
function linkGaps(frames: PixelDocument["frames"]): Map<LayerId, { from: number; to: number }[]> {
  const previous = new Map<LayerId, Map<CelId, number>>();
  const gaps = new Map<LayerId, { from: number; to: number }[]>();
  frames.forEach((frame, to) => {
    for (const [layerId, id] of Object.entries(frame.cels)) {
      const row = previous.get(layerId) ?? new Map<CelId, number>();
      const from = row.get(id);
      row.set(id, to);
      previous.set(layerId, row);
      if (from === undefined || to === from + 1) continue;
      const lines = gaps.get(layerId) ?? [];
      lines.push({ from, to });
      gaps.set(layerId, lines);
    }
  });
  return gaps;
}

export const Timeline = memo(function Timeline(props: TimelineProps) {
  const { doc, frameIndex, activeLayerId, playing, collapsed, selectedTagId, onSelect, onPlayingChange, onSelectedTagChange } = props;
  const total = doc.frames.length;
  const [matrix, setMatrix] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const [localHeight, setLocalHeight] = useState<number>();
  const [viewport, setViewport] = useState({ left: 0, width: 480, top: 0, height: 180 });
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);
  const [focusedTagId, setFocusedTagId] = useState<string | null>(null);
  const [markerIndex, setMarkerIndex] = useState<number | null>(null);
  // One owner for the highlight, batch actions, canvas range and destructive shortcuts.
  const [selection, setSelection] = useState<TimelineSelection | null>(null);
  const selectedFrameSet = selection?.kind === "frames" ? selection.keys : NO_SELECTION;
  const cellSelection = matrix && selection?.kind === "cells" ? selection.keys : NO_SELECTION;
  const [tagEditor, setTagEditor] = useState<{ tag: TagDraft; selected?: readonly number[] } | null>(null);
  const [fpsEditor, setFpsEditor] = useState<readonly number[] | null>(null);
  const [durationEditor, setDurationEditor] = useState<readonly number[] | null>(null);
  const [tweenEditor, setTweenEditor] = useState<{ from: number; to: number; layerId: LayerId } | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [feedback, setFeedback] = useState("");
  const [slot, setSlot] = useState<number | null>(null);
  const [dragging, setDragging] = useState<{ showBatch: boolean } | null>(null);
  const [dragGhost, setDragGhost] = useState<DragGhost | null>(null);
  const [resizing, setResizing] = useState(false);
  const [maxHeight, setMaxHeight] = useState(MAX_HEIGHT);
  const timeline = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const matrixRows = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const frameAnchor = useRef(frameIndex);
  const rangeLeadRef = useRef(frameIndex);
  const expectedPosition = useRef({ frameIndex, activeLayerId });
  const cellAnchor = useRef<CellPoint | null>(null);
  const focusCell = useRef(false);
  const pendingReveal = useRef<AgentDisplay["target"]>(null);
  const resize = useRef<{ pointerId: number; startY: number; height: number } | null>(null);
  const selectedTag = doc.tags.find((tag) => tag.id === selectedTagId);
  const latestProps = useRef(props);
  const column = Math.round((matrix ? MATRIX_COLUMN : STRIP_COLUMN) * props.zoom);
  const sharedDurationUnit = matrix && column < 50;
  const frameInset = sharedDurationUnit ? 1 : 2;
  const zoomIndex = ZOOM_LEVELS.indexOf(props.zoom);
  const gutter = matrix ? LAYER_COLUMN : 0;
  const preferredHeight = props.height ?? localHeight ?? (matrix ? 210 : 150);
  const { tracks, height: trackHeight } = useMemo(() => tagTracks(doc.tags), [doc.tags]);
  const display = useAgentDisplay(props.agentJob, doc);
  const pen = display?.target;
  const penLayer = pen && display.doc.layers.find(layer => layer.id === pen.layerId);
  const locateTitle = pen ? uiLabel(
    `定位 Agent 落笔 · 第 ${pen.frameIndex + 1} 帧 · ${penLayer?.name ?? pen.layerId}`,
    `Reveal Agent stroke · Frame ${pen.frameIndex + 1} · ${penLayer?.name ?? pen.layerId}`,
  ) : undefined;
  const session = props.agentJob?.kind === "stream" ? props.agentJob.streamId : props.agentJob;
  const requestThumbnail = useMemo(createAgentThumbnails, [session, props.variantId]);
  const showCells = matrix && !collapsed;
  const projectCels = useMemo(() => createCelProjection(doc.frames, showCells ? display : null),
    [doc.frames, showCells, session, display?.doc.frames]);
  const celFrames = useMemo(() => projectCels(display), [projectCels, display]);
  const usage = useMemo(() => showCells ? countCelReferences({ ...doc, frames: celFrames }) : null,
    [celFrames, doc.layers, doc.normalMap, doc.materialMaps, doc.customBrushes, showCells]);
  const gaps = useMemo(() => showCells ? linkGaps(celFrames) : null, [celFrames, showCells]);
  const lockedGroupByLayer = useMemo(() => {
    const map = new Map<LayerId, string>();
    for (let row = 0; row < doc.layers.length; row++) {
      const layer = doc.layers[row];
      const lockedGroup = layerAncestors(doc.layers, row).find(parent => parent !== layer && parent.locked);
      if (lockedGroup) map.set(layer.id, lockedGroup.name);
    }
    return map;
  }, [doc.layers]);
  const writableLayers = useMemo(() => writableCelLayers(doc.layers), [doc.layers]);
  const lockedCels = useMemo(() => {
    let count = 0;
    for (const key of cellSelection) {
      if (!writableLayers.has(doc.layers[Math.floor(key / MAX_FRAMES)]?.id)) count++;
    }
    return count;
  }, [cellSelection, doc.layers, writableLayers]);
  const frameHasLock = useMemo(() => createFrameLockCheck(doc), [doc.layers, doc.frames]);
  const deleteLockHint = uiLabel("含锁定或透明度锁定的单元格，无法删除整帧", "Cannot delete frames containing locked or alpha-locked cels");
  const firstColumn = clamp(Math.floor(viewport.left / column) - 1, 0, Math.max(0, total - 1));
  const lastColumn = clamp(Math.ceil((viewport.left + viewport.width - gutter) / column) + 1, firstColumn, total);
  const columns = Array.from({ length: lastColumn - firstColumn }, (_, index) => firstColumn + index);
  // A virtual unmount bypasses the input's blur commit. Pin just its header,
  // in tab order, without expanding the ruler or the matrix to cover the gap.
  const editingColumn = editingFrameId === null ? -1 : doc.frames.findIndex(frame => frame.id === editingFrameId);
  const headerColumns = editingColumn >= 0 && editingColumn < firstColumn ? [editingColumn, ...columns]
    : editingColumn >= lastColumn ? [...columns, editingColumn] : columns;
  const visibleTracks = useMemo(() => collapsed ? [] : tracks.filter(({ tag }) =>
    tag.id === focusedTagId || (tag.from < lastColumn && tag.to >= firstColumn)),
    [collapsed, tracks, focusedTagId, firstColumn, lastColumn]);
  // Keep the full scroll geometry with two overscan rows around the visible matrix.
  const rowOffset = RULER_HEIGHT + trackHeight + MATRIX_HEADER_HEIGHT;
  const activeRow = matrix ? doc.layers.findIndex(layer => layer.id === activeLayerId) : -1;
  // Match the Layers panel's edit target. Agent previews can use a different frame or cel.
  const currentAccess = useMemo(() => showCells && doc.layers[activeRow]?.kind === "raster"
    ? rasterCelAccess(doc, activeLayerId, doc.frames[frameIndex].id) : null,
    [showCells, doc, activeRow, activeLayerId, frameIndex]);
  const activeRowTop = activeRow < 0 ? null : rowOffset + activeRow * ROW_HEIGHT;
  const firstRow = clamp(Math.floor((viewport.top - rowOffset) / ROW_HEIGHT) - 2, 0, doc.layers.length - 1);
  const lastRow = clamp(Math.ceil((viewport.top + viewport.height - rowOffset) / ROW_HEIGHT) + 2, firstRow + 1, doc.layers.length);
  const contentWidth = Math.max(gutter + column * total, viewport.width);
  const structure = useMemo(() => JSON.stringify([doc.frames.map(({ id }) => id), doc.layers.map(({ id }) => id)]),
    [doc.frames, doc.layers]);
  useLayoutEffect(() => { latestProps.current = props; }, [props]);

  function renderThumbnail(index: number, ghost = false) {
    if (collapsed) return null;
    // A pinned duration input may be hundreds of columns away from the viewport.
    const visible = ghost || (index * column + column > viewport.left && index * column + gutter < viewport.left + viewport.width
      && trackHeight + STRIP_HEADER_HEIGHT > viewport.top && RULER_HEIGHT + trackHeight < viewport.top + viewport.height);
    const version = visible && display ? display.frameVersion(index) : 0;
    const draftIndex = version && display ? display.frame(index) : -1;
    if (!display || !props.agentJob || draftIndex < 0) return props.renderThumbnail(index);
    return <AgentThumbnail strokes={props.agentJob.strokes} index={draftIndex}
      priority={ghost || index === frameIndex || index === pen?.frameIndex}
      variantId={props.variantId} request={requestThumbnail} />;
  }

  useLayoutEffect(() => {
    const root = timeline.current!;
    // Undo can remove the focused frame, and a batch command can remove its own
    // button. Keep keyboard ownership only when the focused node was detached.
    function retainFocus(event: FocusEvent) {
      const previous = event.target;
      if (event.relatedTarget || !(previous instanceof HTMLElement)) return;
      queueMicrotask(() => {
        if (!previous.isConnected && root.isConnected && document.activeElement === document.body) {
          root.focus({ preventScroll: true });
        }
      });
    }
    root.addEventListener("focusout", retainFocus);
    return () => root.removeEventListener("focusout", retainFocus);
  }, []);

  useEffect(() => {
    if (selectedTagId && !selectedTag) onSelectedTagChange(null);
  }, [selectedTag, selectedTagId, onSelectedTagChange]);

  function clearSelection() {
    setSelection(null);
    focusCell.current = false;
    cellAnchor.current = null;
    frameAnchor.current = rangeLeadRef.current = frameIndex;
  }

  function resetGesture() {
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    setDragging(null);
    setDragGhost(null);
    setSlot(null);
    const scroll = scroller.current;
    if (scroll?.hasPointerCapture(drag.pointerId)) scroll.releasePointerCapture(drag.pointerId);
  }

  function cancelGesture() {
    if (gesture.current?.kind === "cell") clearSelection();
    resetGesture();
  }

  useLayoutEffect(() => { cancelGesture(); }, [structure, matrix, collapsed]);
  useLayoutEffect(() => {
    if (!dragging) return;
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || !gesture.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancelGesture();
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [dragging, frameIndex]);

  useLayoutEffect(() => {
    clearSelection();
    setMenu(null);
    setTagEditor(null);
    setFpsEditor(null);
    setMarkerIndex(null);
    setDurationEditor(null);
    setTweenEditor(null);
  }, [structure]);

  useLayoutEffect(() => {
    // External navigation (playback, inspector, shortcuts) must not leave old cells armed.
    const previous = expectedPosition.current;
    if (previous.frameIndex !== frameIndex || (previous.activeLayerId !== activeLayerId && selection?.kind === "cells")) {
      resetGesture();
      clearSelection();
    }
    expectedPosition.current = { frameIndex, activeLayerId };
  }, [frameIndex, activeLayerId]);

  useLayoutEffect(() => {
    // Resuming can stop on the very same frame before the first playback tick.
    if (props.loop && playing) clearSelection();
    else if (!props.loop && selection?.kind === "current") setSelection(null);
  }, [playing, props.loop]);

  function syncViewport(scroll: HTMLElement) {
    const left = scroll.scrollLeft, width = scroll.clientWidth, top = scroll.scrollTop, height = scroll.clientHeight;
    setViewport(prev => prev.left === left && prev.width === width && prev.top === top && prev.height === height
      ? prev : { left, width, top, height });
  }

  useLayoutEffect(() => {
    if (collapsed) return;
    const scroll = scroller.current!;
    let previousWidth = scroll.clientWidth;
    let previousHeight = scroll.clientHeight;
    const measure = () => {
      const width = scroll.clientWidth;
      const height = scroll.clientHeight;
      if (width < previousWidth && !gesture.current) {
        // Keep a visible playhead in view when the inspector expands, without
        // pulling a user browsing other frames back to the active column.
        const left = latestProps.current.frameIndex * column;
        const right = left + gutter + column;
        if (left + column > scroll.scrollLeft && left + gutter < scroll.scrollLeft + previousWidth
          && right > scroll.scrollLeft + width) {
          scroll.scrollLeft = Math.min(left, right - width);
        }
      }
      // Preserve a previously visible row, but respect manual vertical browsing.
      if (height < previousHeight && !gesture.current && activeRowTop !== null
        && activeRowTop < scroll.scrollTop + previousHeight
        && activeRowTop + ROW_HEIGHT > scroll.scrollTop + RULER_HEIGHT) {
        revealLayer(scroll, activeRowTop);
      }
      previousWidth = width;
      previousHeight = height;
      syncViewport(scroll);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    measure();
    return () => observer.disconnect();
  }, [collapsed, column, gutter, activeRowTop]);

  useLayoutEffect(() => {
    if (collapsed) return;
    const root = timeline.current!;
    // The shell's CSS reserves space for the canvas, title, tabs and status bar.
    // Read that limit without overwriting a preferred height set in a larger window.
    const measure = () => {
      const limit = parseFloat(getComputedStyle(root).maxHeight);
      setMaxHeight(Number.isFinite(limit) ? Math.min(MAX_HEIGHT, limit) : MAX_HEIGHT);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root.closest(".editor") ?? document.documentElement);
    measure();
    return () => observer.disconnect();
  }, [collapsed]);

  useLayoutEffect(() => {
    if (collapsed) return;
    const scroll = scroller.current!;
    const left = frameIndex * column;
    const start = scroll.scrollLeft;
    if (left < start) scroll.scrollLeft = left;
    else if (left + gutter + column > start + scroll.clientWidth) {
      scroll.scrollLeft = left + gutter + column - scroll.clientWidth;
    } else return;
    // A jump past the one-column overscan needs new ticks and cards before paint.
    if (Math.abs(scroll.scrollLeft - start) > column) syncViewport(scroll);
  }, [column, frameIndex, gutter, collapsed]);

  useLayoutEffect(() => {
    if (!collapsed && activeRowTop !== null) revealLayer(scroller.current!, activeRowTop);
  }, [activeLayerId, activeRowTop, collapsed]);

  useLayoutEffect(() => {
    if (!focusCell.current) return;
    const focused = document.activeElement;
    if (!matrix || collapsed || (focused !== document.body && focused !== timeline.current && !matrixRows.current?.contains(focused))) {
      focusCell.current = false;
      return;
    }
    // The new active row or column may only mount after scrolling the virtual window.
    const button = matrixRows.current?.querySelector<HTMLButtonElement>(".pp-timeline-cel[aria-current=true]");
    if (button) {
      focusCell.current = false;
      button.focus();
    } else {
      // Toggling off a distant secondary cell can leave the active index unchanged.
      // In that case the normal frame/layer change effects won't reveal the target.
      const scroll = scroller.current!;
      const row = doc.layers.findIndex(layer => layer.id === activeLayerId);
      scroll.scrollLeft = frameIndex * column;
      scroll.scrollTop = rowOffset + row * ROW_HEIGHT;
    }
  }, [dragging, matrix, collapsed, frameIndex, activeLayerId, viewport, doc.layers, column, rowOffset]);

  function revealPen(target: NonNullable<AgentDisplay["target"]>) {
    const scroll = scroller.current;
    if (!scroll || doc.frames[target.frameIndex]?.id !== target.frameId) return;
    const row = matrix ? doc.layers.findIndex(layer => layer.id === target.layerId) : -1;
    const top = row < 0 ? trackHeight : trackHeight + MATRIX_HEADER_HEIGHT + row * ROW_HEIGHT;
    const size = row >= 0 ? ROW_HEIGHT : matrix ? MATRIX_HEADER_HEIGHT : STRIP_HEADER_HEIGHT;
    scroll.scrollLeft = revealOffset(scroll.scrollLeft, scroll.clientWidth - gutter, target.frameIndex * column, column);
    scroll.scrollTop = revealOffset(scroll.scrollTop, scroll.clientHeight - RULER_HEIGHT, top, size);
  }

  // Run once after the normal expansion effects reveal the user's active frame.
  // Navigating to the pen via onSelect would interrupt the live drawing.
  useLayoutEffect(() => {
    if (collapsed || !pendingReveal.current) return;
    revealPen(pendingReveal.current);
    pendingReveal.current = null;
  }, [collapsed]);

  useEffect(() => {
    if (matrix) return;
    const scroll = scroller.current!;
    function wheel(event: WheelEvent) {
      if (!event.deltaY || Math.abs(event.deltaX) >= Math.abs(event.deltaY)
        || scroll.scrollWidth <= scroll.clientWidth) return;
      // With stacked tags let the browser reach either vertical edge first.
      const maxTop = scroll.scrollHeight - scroll.clientHeight;
      if (event.deltaY > 0 ? scroll.scrollTop < maxTop - 0.5 : scroll.scrollTop > 0.5) return;
      event.preventDefault();
      scroll.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 24 : 1);
    }
    scroll.addEventListener("wheel", wheel, { passive: false });
    return () => scroll.removeEventListener("wheel", wheel);
  }, [matrix]);

  function previewRange(from: number, to: number) {
    if (!doc.frames[from] || !doc.frames[to]) return;
    props.onLoopChange([doc.frames[from].id, doc.frames[to].id]);
    clearSelection();
    onPlayingChange(true);
  }
  function showMarker(index: number) {
    pause();
    setMarkerIndex(index);
  }

  const dismissMenu = useCallback(() => setMenu(null), []);

  function pause() {
    const current = latestProps.current;
    if (current.playing) current.onPlayingChange(false);
  }

  function edit(action: (base: PixelDocument) => PixelDocument, label: string) {
    pause();
    setFeedback("");
    const { doc: current, frameIndex: activeFrame, activeLayerId: layerId, onDocumentChange } = latestProps.current;
    const activeLayer = current.layers.findIndex(({ id }) => id === layerId);
    const base = current.activeFrame === activeFrame && (activeLayer < 0 || current.activeLayer === activeLayer)
      ? current : { ...current, activeFrame, activeLayer: activeLayer < 0 ? current.activeLayer : activeLayer };
    const next = action(base);
    if (next === base) return false;
    return onDocumentChange(next, label) !== false;
  }

  function activate(index: number, layerId?: LayerId) {
    pause();
    setFeedback("");
    expectedPosition.current = { frameIndex: index, activeLayerId: layerId ?? activeLayerId };
    if (index !== frameIndex || layerId !== undefined) onSelect(index, layerId);
  }

  function chooseFrame(index: number, modifiers: FrameSelectModifiers = {}, layerId?: LayerId) {
    const next = selectFrameIndices(
      { activeFrame: frameIndex, anchor: frameAnchor.current, selected: selectedFrameSet },
      index,
      total,
      modifiers,
    );
    frameAnchor.current = next.anchor;
    rangeLeadRef.current = modifiers.shift || modifiers.toggle ? clamp(index, 0, Math.max(0, total - 1)) : next.activeFrame;
    cellAnchor.current = null;
    setSelection(next.selected.size ? { kind: "frames", keys: next.selected } : props.loop ? { kind: "current" } : null);
    activate(next.activeFrame, layerId);
  }

  function selectCells(keys: ReadonlySet<number>) {
    setSelection(keys.size ? { kind: "cells", keys } : null);
  }

  function activateCell(point: CellPoint) {
    frameAnchor.current = rangeLeadRef.current = point.frame;
    activate(point.frame, doc.layers[point.row].id);
  }

  function chooseCell(point: CellPoint) {
    selectCells(new Set([matrixKey(point)]));
    cellAnchor.current = point;
    activateCell(point);
  }

  function setHeight(value: number) {
    const next = clamp(value, minHeight, maxHeight);
    if (next !== height) {
      if (props.height === undefined) setLocalHeight(next);
      props.onHeightChange?.(next);
    }
    return next;
  }

  function openMenu(event: MouseEvent<HTMLElement>, items: MenuItem[]) {
    event.preventDefault();
    event.stopPropagation();
    pause();
    setMenu({ x: event.clientX, y: event.clientY, items });
  }

  function newTag(indices: readonly number[]) {
    pause();
    const names = new Set(doc.tags.map(({ name }) => name));
    let suffix = 1;
    while (names.has("tag_" + suffix)) suffix++;
    const draft: TagDraft = {
      name: "tag_" + suffix, from: Math.min(...indices), to: Math.max(...indices),
      direction: "forward", loop: true, color: TAG_COLOR,
    };
    setTagEditor({ tag: draft, selected: indices });
  }
  const newTagItem = (indices: readonly number[]): MenuItem => ({
    label: props.loop && indices.length === 1 ? uiLabel(`从当前帧新建 Tag（第 ${indices[0] + 1} 帧）…`, `New tag from current frame (${indices[0] + 1})…`)
      : uiLabel("从所选帧新建 Tag…", "New tag from selection…"),
    run: () => newTag(indices),
  });
  const fpsLabel = uiLabel("默认 FPS 与帧时长…", "Default FPS and frame durations…");
  function openFps(indices: readonly number[]) {
    pause();
    setFpsEditor(indices);
  }

  function alignFrames(indices: readonly number[], mode: "bottom" | "pivotCenter") {
    const plan = planFrameAlignment(doc, indices, mode);
    if (plan.clippedPixels || plan.overBudget || plan.hidden.length || plan.protectedLayers.length
      || (mode === "pivotCenter" && indices.some(i => doc.metadata.framePivots?.[i]))) {
      props.onReviewAlignment(indices.map(i => doc.frames[i].id), mode);
      return;
    }
    edit(base => applyPositionPlan(base, plan), uiLabel("对齐帧", "Align frames"));
  }

  function splitFrameItem(index: number): MenuItem {
    const frame = doc.frames[index];
    const halves = planFrameSplit(doc, index);
    const title = uiLabel("等时拆帧", "Split frame");
    const detail = halves === "full" ? uiLabel("已达帧数上限", "Frame limit reached")
      : halves === "short" ? uiLabel(`至少 ${2 * MIN_FRAME_MS} ms`, `Min. ${2 * MIN_FRAME_MS} ms`)
      : halves === "turn" ? uiLabel("会延长往返播放", "Would extend ping-pong playback")
      : `${halves[0]} + ${halves[1]} ms`;
    return { label: `${title} · ${detail}`, disabled: typeof halves === "string", run: () => {
      edit(base => {
        const current = base.frames[index];
        if (current?.id !== frame.id || current.durationMs !== frame.durationMs || typeof planFrameSplit(base, index) === "string") {
          setFeedback(uiLabel("帧已变动，请重新选择", "Frame changed. Select it again."));
          return base;
        }
        const next = splitFrame(base, index);
        if (next === base) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
        return next;
      }, title);
    } };
  }

  function openFrameMenu(event: MouseEvent<HTMLElement>, index: number) {
    const indices = sortedSelectedFrames(selectedFrameSet, index, total);
    const from = indices[0];
    const to = indices[indices.length - 1];
    const multi = indices.length > 1;
    if (!multi) chooseFrame(index);
    const contiguous = isContiguousFrames(indices);
    const canTween = tweenAllowed && (multi ? contiguous : index < total - 1);
    const tweenSpan = multi ? { from, to } : { from: index, to: total - 1 };
    openMenu(event, [
      { label: uiLabel("帧标记与备注…", "Frame marker and note…"), run: () => showMarker(index) },
      { label: uiLabel("循环预览所选帧", "Loop selected frames"), disabled: !multi || !contiguous, run: () => previewRange(from, to) },
      newTagItem(indices),
      { label: multi ? uiLabel(`批量修改 ${indices.length} 帧时长…`, `Edit duration (${indices.length} frames)…`) : uiLabel("修改帧时长…", "Edit frame duration…"), run: () => setDurationEditor(indices) },
      ...(!multi ? [splitFrameItem(index)] : []),
      { label: uiLabel("速度加倍 (×0.5 时长)", "Double speed (×0.5 duration)"), run: () => edit((base) => scaleFrameDurations(base, indices, 0.5), uiLabel("批量加速帧时长", "Speed up frames")) },
      { label: uiLabel("速度减半 (×2 时长)", "Half speed (×2 duration)"), run: () => edit((base) => scaleFrameDurations(base, indices, 2), uiLabel("批量减速帧时长", "Slow down frames")) },
      { label: fpsLabel, run: () => openFps(indices) },
      { label: uiLabel("对齐帧 · 最低轮廓底边", "Align feet to bottom ground"), disabled: !multi, run: () => alignFrames(indices, "bottom") },
      { label: uiLabel("对齐帧 · 底边对齐锚点并水平居中", "Align to pivot ground & center"), run: () => alignFrames(indices, "pivotCenter") },
      { label: uiLabel("位置位移补间…", "Integer position tween…"), disabled: !canTween, run: () => setTweenEditor({ ...tweenSpan, layerId: activeLayerId }) },
      { label: uiLabel("反转所选帧顺序", "Reverse selected frames"), disabled: indices.length < 2, run: () => edit((base) => reverseFrameSelection(base, indices), uiLabel("反转帧序", "Reverse frames")) },
      { label: multi ? uiLabel(`批量复制 ${indices.length} 帧`, `Duplicate ${indices.length} frames`) : uiLabel("复制此帧", "Duplicate frame"), disabled: total + indices.length > MAX_FRAMES, run: () => {
        if (multi) duplicateSelection(indices);
        else duplicate(index);
      } },
      { label: matrix ? deleteFramesLabel(indices.length) : multi ? uiLabel(`批量删除 ${indices.length} 帧`, `Delete ${indices.length} frames`) : uiLabel("删除此帧", "Delete frame"),
        disabled: total - indices.length < 1 || indices.some(frameHasLock), run: () => {
        if (multi) edit((base) => deleteFrames(base, indices), uiLabel("批量删除帧", "Delete frames"));
        else edit((base) => deleteFrame(base, index), uiLabel("删除帧", "Delete frame"));
      } },
    ]);
  }

  function duplicate(index: number) {
    if (!edit((base) => duplicateFrame(base, index), uiLabel("复制帧", "Duplicate frame"))) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
  }

  function duplicateSelection(indices: readonly number[]) {
    const copied = edit(base => duplicateFrames(base, indices), uiLabel("批量复制帧", "Duplicate frames"));
    if (!copied) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
    else if (doc.metadata.sockets.some(socket => {
      // The file format holds the last pose and has no key for an absent socket.
      const first = Math.min(...Object.keys(socket.keyframes).map(Number));
      return first > indices[0] && first <= indices[indices.length - 1];
    })) setFeedback(uiLabel("部分源帧尚无挂点姿态，副本将沿用前一帧的姿态",
      "Some source frames have no socket pose. Their copies inherit the preceding pose."));
  }

  function addresses(selection: ReadonlySet<number>): CelAddress[] {
    return [...selection].flatMap((key) => {
      const layer = doc.layers[Math.floor(key / MAX_FRAMES)];
      const index = key % MAX_FRAMES;
      return layer?.kind === "raster" && index < total ? [{ layerId: layer.id, frameIndex: index }] : [];
    });
  }

  function deleteFramesLabel(count: number) {
    return uiLabel(`删除 ${count} 帧（所有图层）`, `Delete ${count} ${count === 1 ? "frame" : "frames"} (all layers)`);
  }

  const clearLockHint = uiLabel("图层或透明度已锁定，无法清空", "Cannot clear cels with layer or alpha lock");
  function clearSelectedCels(cells: CelAddress[], locked = lockedCels) {
    if (locked === cells.length) {
      setFeedback(clearLockHint);
      return;
    }
    edit(base => clearCels(base, cells), uiLabel("清空单元格", "Clear cels"));
    if (locked) setFeedback(uiLabel(`已跳过 ${locked} 个锁定的单元格`, `Skipped ${locked} locked ${locked === 1 ? "cel" : "cels"}`));
  }

  function copySelection(cells: CelAddress[], move = false) {
    if (move && cells.some(cell => !writableLayers.has(cell.layerId))) {
      setFeedback(uiLabel("图层或透明度已锁定，无法剪切", "Cannot cut cels with layer or alpha lock"));
      return;
    }
    const content = copyCels(doc, cells);
    if (!content) return;
    setFeedback("");
    setClipboard(move ? { kind: "move", content, addresses: cells, frames: doc.frames, layers: doc.layers } : { kind: "copy", content });
  }

  function pasteSelection(target: CelAddress) {
    if (!clipboard) return;
    const current = latestProps.current.doc;
    if (clipboard.kind === "move" && (clipboard.frames !== current.frames || clipboard.layers !== current.layers
      || !cutPixelsUnchanged(current, clipboard.content))) {
      setClipboard(null);
      setFeedback(uiLabel("原单元格已变动，请重新选择", "Source cels changed; please re-select"));
      return;
    }
    const next = clipboard.kind === "copy"
      ? edit((base) => pasteCels(base, clipboard.content, target), uiLabel("粘贴单元格", "Paste cels"))
      : edit((base) => moveCels(base, clipboard.addresses, target), uiLabel("移动单元格", "Move cels"));
    if (next && clipboard.kind === "move") setClipboard(null);
    if (!next) setFeedback(uiLabel("目标单元格不可用", "Target cel is unavailable"));
  }

  function openCellMenu(event: MouseEvent<HTMLElement>, point: CellPoint) {
    const current: CelAddress = { layerId: doc.layers[point.row].id, frameIndex: point.frame };
    const selection = cellSelection.has(matrixKey(point)) ? addresses(cellSelection) : [current];
    if (!cellSelection.has(matrixKey(point))) chooseCell(point);
    const rowCounts = new Map<LayerId, number>();
    const writable = selection.filter(({ layerId }) => writableLayers.has(layerId));
    for (const cell of writable) rowCounts.set(cell.layerId, (rowCounts.get(cell.layerId) ?? 0) + 1);
    const committedUsage = celFrames === doc.frames ? usage : countCelReferences(doc);
    const unlinkable = writableCelLayers(doc.layers, "unlink");
    const canUnlink = selection.some(({ layerId, frameIndex: frame }) => {
      if (!unlinkable.has(layerId)) return false;
      const id = getCelId(doc.frames[frame], layerId);
      return id !== null && (committedUsage?.get(id) ?? 0) > 1;
    });
    const indices = [...new Set(selection.map((cell) => cell.frameIndex))].sort((a, b) => a - b);
    openMenu(event, [
      { label: uiLabel("关联选中单元格", "Link selected cels"), disabled: ![...rowCounts.values()].some((count) => count >= 2), run: () => {
        if (!edit((base) => linkSelectedCels(base, selection), uiLabel("关联单元格", "Link cels"))) setFeedback(uiLabel("单元格已关联或已达到工程容量上限", "Cels already linked or capacity limit reached"));
      } },
      { label: uiLabel("解除关联", "Unlink cels"), disabled: !canUnlink, run: () => {
        if (!edit((base) => unlinkSelectedCels(base, selection), uiLabel("解除关联", "Unlink cels"))) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
      } },
      { label: uiLabel("复制单元格", "Copy cels"), run: () => copySelection(selection) },
      { label: uiLabel("剪切单元格", "Cut cels"), disabled: writable.length !== selection.length, run: () => copySelection(selection, true) },
      { label: uiLabel("粘贴到此处", "Paste here"), disabled: !clipboard || !canPasteCels(doc, clipboard.content, current), run: () => pasteSelection(current) },
      { label: uiLabel("清空单元格", "Clear cels"), disabled: !writable.length, run: () => clearSelectedCels(selection, selection.length - writable.length) },
      newTagItem(indices),
      { label: uiLabel("反转所选帧顺序", "Reverse selected frames"), disabled: indices.length < 2, run: () =>
        edit((base) => reverseFrameSelection(base, indices), uiLabel("反转帧序", "Reverse frames")) },
    ]);
  }

  function rectangleSelection(from: CellPoint, to: CellPoint, base: ReadonlySet<number>): Set<number> {
    const selected = new Set(base);
    for (let row = Math.min(from.row, to.row); row <= Math.max(from.row, to.row); row++) {
      if (doc.layers[row]?.kind !== "raster") continue;
      for (let frame = Math.min(from.frame, to.frame); frame <= Math.max(from.frame, to.frame); frame++) {
        selected.add(matrixKey({ row, frame }));
      }
    }
    return selected;
  }

  function begin(event: PointerEvent<HTMLButtonElement>, next: Gesture) {
    if (event.button !== 0 || gesture.current) return false;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    pause();
    gesture.current = next;
    scroller.current!.setPointerCapture(event.pointerId);
    // Keep the rows under the pointer until release. Showing the batch toolbar
    // mid-drag otherwise shifts a horizontal selection onto the adjacent layer.
    setDragging({ showBatch: batchSelection });
    return true;
  }

  function dragBase(event: PointerEvent<HTMLButtonElement>): DragBase {
    const { pointerId, clientX: x, clientY: y } = event;
    return { pointerId, x, y, originX: x, originY: y, moved: false };
  }

  function startCell(event: PointerEvent<HTMLButtonElement>, point: CellPoint) {
    const toggle = event.ctrlKey || event.metaKey;
    const fallbackAnchor: CellPoint | null = activeRow >= 0 && doc.layers[activeRow]?.kind === "raster"
      ? { row: activeRow, frame: clamp(frameIndex, 0, Math.max(0, total - 1)) }
      : null;
    const start = event.shiftKey ? (cellAnchor.current ?? fallbackAnchor ?? point) : point;
    const base = toggle
      ? (cellSelection.size ? cellSelection : (fallbackAnchor ? new Set([matrixKey(fallbackAnchor)]) : new Set<number>()))
      : new Set<number>();
    const selected = rectangleSelection(start, point, base);
    if (toggle && sameCell(start, point) && base.has(matrixKey(point)) && selected.size > 1) selected.delete(matrixKey(point));
    if (!begin(event, { ...dragBase(event), kind: "cell", start, end: point, shift: event.shiftKey, toggle, base, selected })) return;
    if (!event.shiftKey) cellAnchor.current = point;
    else if (!cellAnchor.current && fallbackAnchor) cellAnchor.current = fallbackAnchor;
    selectCells(selected);
  }

  function pointAt(x: number, y: number): CellPoint {
    const rect = matrixRows.current!.getBoundingClientRect();
    return {
      frame: clamp(Math.floor((x - rect.left - gutter) / column), 0, total - 1),
      row: clamp(Math.floor((y - rect.top) / ROW_HEIGHT), 0, doc.layers.length - 1),
    };
  }

  const frameMetrics = useMemo(
    () => Array.from({ length: total }, (_, index) => ({ left: index * column, width: column })),
    [total, column],
  );

  function dropSlot(drag: Extract<Gesture, { kind: "frame" }>): number {
    const scroll = scroller.current!;
    // The grab offset starts at the inset card, but insertion uses full columns.
    const columnLeft = drag.x - drag.offsetX - frameInset - scroll.getBoundingClientRect().left + scroll.scrollLeft - gutter;
    return computeReorderSlot(frameMetrics, drag.from, columnLeft);
  }

  function track(drag: Gesture) {
    if (drag.kind === "frame") {
      setSlot(dropSlot(drag));
    } else {
      const end = pointAt(drag.x, drag.y);
      if (sameCell(end, drag.end)) return;
      drag.end = end;
      drag.selected = rectangleSelection(drag.start, end, drag.base);
      selectCells(drag.selected);
    }
  }

  useEffect(() => {
    if (!dragging) return;
    const scroll = scroller.current!;
    let requestId = 0;
    function queueScroll() {
      if (!requestId) requestId = requestAnimationFrame(scrollWhileDragging);
    }
    function scrollWhileDragging() {
      requestId = 0;
      const drag = gesture.current;
      if (!drag?.moved) return;
      const rect = scroll.getBoundingClientRect();
      const dx = drag.x < rect.left + gutter + 16 ? -9 : drag.x > rect.right - 16 ? 9 : 0;
      const dy = drag.kind === "cell" && Math.abs(drag.y - drag.originY) >= 4
        ? drag.y < rect.top + 16 ? -7 : drag.y > rect.bottom - 16 ? 7 : 0 : 0;
      const { scrollLeft, scrollTop } = scroll;
      if (dx) scroll.scrollLeft += dx;
      if (dy) scroll.scrollTop += dy;
      if (scroll.scrollLeft !== scrollLeft || scroll.scrollTop !== scrollTop) {
        track(drag);
        queueScroll();
      }
    }
    scroll.addEventListener("pointermove", queueScroll);
    queueScroll();
    return () => {
      scroll.removeEventListener("pointermove", queueScroll);
      cancelAnimationFrame(requestId);
    };
  }, [dragging, column, gutter, structure]);

  function move(event: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.kind === "frame" && (drag.shift || drag.toggle)) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.moved ||= Math.abs(drag.x - drag.originX) >= 4 || Math.abs(drag.y - drag.originY) >= 4;
    if (!drag.moved) return;
    track(drag);
    if (drag.kind === "frame") {
      const rect = scroller.current!.getBoundingClientRect();
      const outside = drag.y < rect.top || drag.y > rect.bottom;
      if (ghostRef.current) {
        ghostRef.current.style.transform = `translate3d(${Math.round(drag.x - drag.offsetX)}px, ${Math.round(drag.y - drag.offsetY)}px, 0)`;
      }
      setDragGhost((prev) => (
        prev && prev.from === drag.from && prev.outside === outside
          ? prev
          : {
              from: drag.from,
              offsetX: drag.offsetX,
              offsetY: drag.offsetY,
              width: drag.width,
              height: drag.height,
              x: drag.x,
              y: drag.y,
              outside,
            }
      ));
    }
  }

  function end(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (cancelled) { cancelGesture(); return; }
    resetGesture();
    if (drag.kind === "cell") {
      if (drag.moved) {
        drag.x = event.clientX;
        drag.y = event.clientY;
        track(drag);
      }
      // The virtual window may have unmounted the button that owned the pointer-down focus.
      if (drag.moved && drag.selected.size) focusCell.current = true;
      if (!drag.shift && !drag.toggle && doc.layers[drag.end.row]?.kind === "raster") {
        activateCell(drag.end);
      } else if (drag.selected.size) {
        const active = { row: doc.layers.findIndex(layer => layer.id === activeLayerId), frame: frameIndex };
        if (!drag.selected.has(matrixKey(active)) || !drag.selected.has(matrixKey(drag.end))) {
          // A deselected cell must never remain the keyboard paste target or the Shift anchor.
          const next = nearestCell(drag.selected, active);
          cellAnchor.current = next;
          focusCell.current = true;
          activateCell(next);
        }
      }
      return;
    }
    if (doc.frames[drag.from]?.id !== drag.frameId) return;
    if (!drag.moved) {
      chooseFrame(drag.from, { shift: drag.shift, toggle: drag.toggle });
      return;
    }
    const rect = scroller.current!.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom) return;
    drag.x = event.clientX;
    const to = dropSlot(drag);
    if (to === drag.from || to === drag.from + 1) return;
    edit(base => base.frames[drag.from]?.id === drag.frameId
      ? moveFrame(base, drag.from, to > drag.from ? to - 1 : to) : base, uiLabel("调整帧序", "Reorder frames"));
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || menu || markerIndex !== null || tagEditor || fpsEditor || durationEditor || tweenEditor
      || (event.target as Element).closest("input, select, textarea, [contenteditable], [data-shortcuts-local], [role=listbox]")) return;
    // Resolve the same commands as the canvas, including remaps. A frame header or
    // numeric control must not edit a stale selection or fall through to canvas pixels.
    const chord = eventChord(event.nativeEvent);
    const command = chord && props.bindings.get(chord);
    if (command && isNudgeCommand(command)) {
      event.preventDefault();
      event.stopPropagation();
      if (collapsed || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    }
    if (command === "clear" || command === "cut" || command === "copy" || command === "paste") {
      event.preventDefault();
      event.stopPropagation();
      if (collapsed || playing || event.repeat || gesture.current) return;
      if (!cellSelection.size || !(event.target as Element).closest(".pp-timeline-cel[data-selected=true]")) {
        if (command !== "clear") setFeedback(uiLabel("请先在矩阵中选择单元格", "Select cels in the matrix first"));
        return;
      }
      const selected = addresses(cellSelection);
      if (command === "paste") {
        const target = selected.find(cell => cell.frameIndex === frameIndex && cell.layerId === activeLayerId);
        if (target) pasteSelection(target);
      } else if (command === "clear") {
        clearSelectedCels(selected);
      } else {
        copySelection(selected, command === "cut");
      }
      return;
    }
    if (collapsed) return;
    if (event.key === "Escape" && selection) {
      event.preventDefault();
      event.stopPropagation();
      // Closing an overlay can restore focus here while Escape is still held.
      if (!event.repeat) clearSelection();
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      const baseCursor = event.shiftKey && selectedFrameSet.size > 0 ? rangeLeadRef.current : frameIndex;
      chooseFrame(clamp(baseCursor + (event.key === "ArrowLeft" ? -1 : 1), 0, total - 1), { shift: event.shiftKey });
      return;
    }
  }

  const tagIndices = useMemo(() => cellSelection.size
    ? [...new Set([...cellSelection].map((key) => key % MAX_FRAMES))].sort((a, b) => a - b)
    : sortedSelectedFrames(selectedFrameSet, frameIndex, total), [cellSelection, selectedFrameSet, frameIndex, total]);
  const multiSelected = tagIndices.length > 1;
  const currentLocked = frameHasLock(frameIndex);
  const batchLocked = tagIndices.some(frameHasLock);
  const clearCount = cellSelection.size - lockedCels;
  const batchSelection = multiSelected || cellSelection.size > 1;
  const showBatch = dragging?.showBatch ?? batchSelection;
  // The strip minimum includes the 8px scrollbar. Reserve one more lane
  // for tags without letting a deep stack take over the canvas.
  const tagSpace = !matrix && tracks.length ? TAG_LANE_HEIGHT : 0;
  // Keep room for a whole tool group between the paging arrows, even with a 3-digit loop.
  const stackTools = !collapsed && (!!props.loop || tracks.length > 0) && viewport.width < (pen ? 385 : 335);
  const minHeight = Math.min(maxHeight, (showBatch ? 191 : 148) + tagSpace + (audioOpen ? 64 : 0) + (stackTools ? 27 : 0));
  const height = clamp(preferredHeight, minHeight, maxHeight);
  const rangeIds = useMemo(() => !collapsed && multiSelected ? tagIndices.flatMap((i) => doc.frames[i] ? [doc.frames[i].id] : []) : [],
    [structure, matrix, selectedFrameSet, cellSelection, multiSelected, collapsed]);
  useLayoutEffect(() => { props.onFrameRange?.(rangeIds); }, [rangeIds, props.onFrameRange]);
  useLayoutEffect(() => () => props.onFrameRange?.([]), [props.onFrameRange]);
  const contiguousSelected = isContiguousFrames(tagIndices);
  const tweenLayer = tweenEditor && doc.layers.find(({ id }) => id === tweenEditor.layerId);
  const tweenAllowed = positionLayerAccess(doc.layers, doc.layers.findIndex(({ id }) => id === activeLayerId)) === "visible";
  const canBatchTween = contiguousSelected && tweenAllowed;

  const toggleTitle = collapsed ? uiLabel("展开时间轴", "Expand timeline") : uiLabel("收起时间轴", "Collapse timeline");
  const loopRange = props.loop && `${props.loop.from + 1}–${props.loop.to + 1}`;
  // Only tag creation inherits the loop. Frame actions and the canvas still use the actual selection.
  const tagLoop = !selection && props.loop;
  const createTag = tagLoop ? {
    label: uiLabel(`从临时循环新建 Tag（第 ${loopRange} 帧）…`, `New tag from preview loop (frames ${loopRange})…`),
    run: () => newTag(Array.from({ length: tagLoop.to - tagLoop.from + 1 }, (_, i) => tagLoop.from + i)),
  } : newTagItem(tagIndices);
  const addFrame = <TimelineIcon title={uiLabel("添加空白帧", "Insert blank frame")} disabled={total >= MAX_FRAMES}
    action={() => edit((base) => insertFrame(base, frameIndex + 1), uiLabel("添加帧", "Insert frame"))}><Plus /></TimelineIcon>;
  return <section ref={timeline} tabIndex={-1} className="pp-timeline" data-collapsed={collapsed || undefined} data-dragging-frame={dragGhost ? "true" : undefined} aria-label={uiLabel("动画时间轴", "Animation timeline")} data-compact={column < 76} style={{ height: collapsed ? undefined : height }} onKeyDown={keyboard}>
    <div hidden={collapsed} className="pp-timeline-resize" data-resizing={resizing || undefined} role="separator" aria-label={uiLabel("调整时间轴高度", "Resize timeline height")} aria-orientation="horizontal"
      aria-valuemin={minHeight} aria-valuemax={maxHeight} aria-valuenow={height} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || resize.current) return;
        resize.current = { pointerId: event.pointerId, startY: event.clientY, height: timeline.current!.getBoundingClientRect().height };
        setResizing(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = resize.current;
        if (start?.pointerId !== event.pointerId) return;
        // Rebase at the limit so reversing direction responds on the next pixel.
        start.height = setHeight(start.height + start.startY - event.clientY);
        start.startY = event.clientY;
      }}
      onPointerUp={() => { resize.current = null; setResizing(false); }}
      onLostPointerCapture={() => { resize.current = null; setResizing(false); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          setHeight(height + (event.key === "ArrowUp" ? 12 : -12));
        }
      }} />

    <header className="pp-timeline-head" data-has-agent-target={pen ? true : undefined} data-stack-tools={stackTools || undefined}>
      <button type="button" className="section-toggle" aria-label={toggleTitle} data-tip={toggleTitle}
        aria-expanded={!collapsed} aria-controls="timeline-frames" onClick={() => props.onCollapseChange(!collapsed)}>
        <CollapseChevron open={!collapsed} /><span>{uiLabel("时间轴", "Timeline")}</span>
      </button>
      {pen && <button type="button" className="pp-timeline-agent" data-tip={locateTitle} aria-label={locateTitle}
        aria-controls="timeline-frames" onMouseDown={event => event.preventDefault()} onClick={() => {
          if (!collapsed) return revealPen(pen);
          pendingReveal.current = pen;
          props.onCollapseChange(false);
        }}>
        <LocateFixed aria-hidden="true" /><b>{frameLabel(pen.frameIndex)}</b>
      </button>}
      <TimelineTools key={collapsed ? "collapsed" : "expanded"}>
        <span className="count">{collapsed ? `${frameIndex + 1} / ${total}` : uiLabel(`${total} 帧`, total === 1 ? "1 frame" : `${total} frames`)}
          {collapsed && addFrame}
        </span>
        {!collapsed && <>
          <SegmentedControl
            size="xs"
            ariaLabel={uiLabel("时间轴视图", "Timeline view")}
            value={matrix ? "matrix" : "strip"}
            options={[
              { value: "strip", label: uiLabel("条状", "Strip") },
              { value: "matrix", label: uiLabel("矩阵", "Matrix") },
            ]}
            onChange={(mode) => {
              if (mode === "strip" && cellSelection.size) clearSelection();
              setMatrix(mode === "matrix");
            }}
          />
          <div className="pp-timeline-controls">
            {addFrame}
            <TimelineIcon title={uiLabel("复制当前帧", "Duplicate current frame")} disabled={total >= MAX_FRAMES} action={() => duplicate(frameIndex)}><Copy /></TimelineIcon>
            <TimelineIcon title={matrix ? uiLabel(`删除第 ${frameIndex + 1} 帧（所有图层）`, `Delete frame ${frameIndex + 1} (all layers)`) : uiLabel("删除当前帧", "Delete current frame")}
              hint={currentLocked ? deleteLockHint : undefined} disabled={currentLocked || total <= 1}
              action={() => edit((base) => deleteFrame(base, frameIndex), uiLabel("删除帧", "Delete frame"))}><Trash2 /></TimelineIcon>
          </div>
          <div className="pp-timeline-controls">
            <TimelineIcon title={uiLabel("帧标记与备注", "Frame marker and note")} pressed={doc.frames[frameIndex].marker !== undefined}
              action={() => showMarker(frameIndex)}><Flag /></TimelineIcon>
            <TimelineIcon title={createTag.label} action={createTag.run}><Tags /></TimelineIcon>
          </div>
          <OnionControls layers={doc.layers} activeLayerId={activeLayerId} holdKey={props.onionHoldKey} playing={playing}
            frameIndex={frameIndex} range={props.loop ?? selectedTag} enabled={props.onionEnabled} settings={props.onionSettings} change={props.onOnionChange} />
          <TimelineIcon audioToggle title={uiLabel("音频轨", "Audio track")} pressed={audioOpen} action={() => setAudioOpen(!audioOpen)}><AudioLines /></TimelineIcon>
          <button type="button" className="pp-timeline-number mono" data-tip={fpsLabel} aria-haspopup="dialog"
            onClick={() => openFps(tagIndices)}>{uiLabel("默认", "Default")} {doc.fps} fps</button>
        </>}
        {!collapsed && <div className="pp-timeline-controls pp-timeline-zoom">
          <TimelineIcon title={uiLabel("缩小时间轴", "Zoom out timeline")} disabled={zoomIndex <= 0} action={() => props.onZoomChange(ZOOM_LEVELS[zoomIndex - 1])}><ZoomOut /></TimelineIcon>
          <button className="pp-zoom-reset" type="button" data-tip={uiLabel("重置时间轴缩放", "Reset timeline zoom")}
            onClick={() => props.onZoomChange(1)}>{Math.round(props.zoom * 100)}%</button>
          <TimelineIcon title={uiLabel("放大时间轴", "Zoom in timeline")} disabled={zoomIndex === ZOOM_LEVELS.length - 1} action={() => props.onZoomChange(ZOOM_LEVELS[zoomIndex + 1])}><ZoomIn /></TimelineIcon>
        </div>}
        {props.dropped > 0 && <span className="pp-timeline-dropped" role="status" title={uiLabel("播放时钟跳过的帧数", "Frames skipped by playback clock")}>
          {uiLabel(`跳过 ${props.dropped} 帧`, `${props.dropped} skipped`)}
        </span>}
        <VisualSelect size="xs" align="right" className="pp-play-speed"
          ariaLabel={uiLabel("预览倍速", "Preview speed")} value={String(props.speed)}
          options={[.25, .5, 1, 2].map(rate => ({ value: String(rate), label: rate + "×" }))}
          onChange={val => props.onSpeedChange(Number(val))} />
      </TimelineTools>
      <div className="pp-timeline-playback">
        {loopRange ? <button type="button" className="secondary pp-loop-active"
          data-tip={uiLabel("退出临时循环", "Clear preview loop")} aria-label={uiLabel("退出临时循环", "Clear preview loop")}
          aria-description={uiLabel(`第 ${loopRange} 帧`, `Frames ${loopRange}`)}
          onClick={() => props.onLoopChange(undefined)}><Repeat2 aria-hidden />{loopRange}<X aria-hidden /></button> :
        <VisualSelect
          size="xs"
          align="right"
          className={doc.tags.length ? "pp-timeline-range" : "pp-timeline-range is-all-only"}
          ariaLabel={uiLabel("播放范围", "Playback range")}
          value={selectedTag?.id ?? ""}
          options={[
            { value: "", label: uiLabel("全部播放", "All frames"), icon: <Film size={12} /> },
            ...doc.tags.map((tag): VisualSelectOption<string> => ({
              value: tag.id,
              label: tag.name,
              icon: <span style={{ width: 8, height: 8, borderRadius: "50%", background: tag.color, display: "inline-block" }} />,
            })),
          ]}
          onChange={(val) => { clearSelection(); onSelectedTagChange(val || null); }}
        />}
        <div className="pp-transport pp-timeline-controls">
          <TimelineIcon title={uiLabel("上一帧", "Previous frame")} disabled={total <= 1}
            action={() => chooseFrame((frameIndex + total - 1) % total)}><ChevronLeft /></TimelineIcon>
          <button type="button" className="secondary pp-play" aria-label={playing ? uiLabel("暂停", "Pause") : uiLabel("播放", "Play")} data-tip={playing ? uiLabel("暂停", "Pause") : uiLabel("播放", "Play")} onClick={() => onPlayingChange(!playing)}>
            {playing ? <><Pause />{uiLabel("暂停", "Pause")}</> : <><Play />{uiLabel("播放", "Play")}</>}
          </button>
          <TimelineIcon title={uiLabel("下一帧", "Next frame")} disabled={total <= 1}
            action={() => chooseFrame((frameIndex + 1) % total)}><ChevronRight /></TimelineIcon>
        </div>
      </div>
      {!collapsed && showBatch && (
        <div className="pp-timeline-batch" role="toolbar" data-matrix={matrix || undefined} aria-label={uiLabel("多帧批量操作", "Batch frame actions")}>
          <span className="pp-timeline-batch-count mono">{uiLabel(`已选 ${tagIndices.length} 帧`, `${tagIndices.length} sel`)}</span>
          <TimelineTools batch>
            {cellSelection.size > 0 && <button type="button" className="pp-timeline-batch-btn" disabled={!clearCount}
              data-tip={!clearCount ? clearLockHint
                : uiLabel(`清空所选的 ${clearCount} 个可编辑单元格，保留所有帧`, `Clear ${clearCount} editable ${clearCount === 1 ? "cel" : "cels"} and keep all frames`)}
              onClick={() => clearSelectedCels(addresses(cellSelection))}>{uiLabel("清空所选格", "Clear selected cels")}</button>}
            <button type="button" className="pp-timeline-batch-btn" disabled={!contiguousSelected}
              data-tip={uiLabel("连续选择多帧后临时循环", "Loop a contiguous selection")}
              onClick={() => previewRange(tagIndices[0], tagIndices[tagIndices.length - 1])}><Repeat2 />{uiLabel("循环预览", "Loop selection")}</button>
            <button type="button" className="pp-timeline-batch-btn" onClick={() => setDurationEditor(tagIndices)}>{uiLabel("时长", "Time")}</button>
            <button type="button" className="pp-timeline-batch-btn" data-tip={uiLabel("所选帧时长减半，速度加倍", "Halve selected durations to double the speed")}
              onClick={() => edit((base) => scaleFrameDurations(base, tagIndices, 0.5), uiLabel("批量加速帧时长", "Speed up frames"))}>
              {uiLabel("时长", "Duration")} <span className="mono">×0.5</span>
            </button>
            <button type="button" className="pp-timeline-batch-btn" data-tip={uiLabel("所选帧时长加倍，速度减半", "Double selected durations to halve the speed")}
              onClick={() => edit((base) => scaleFrameDurations(base, tagIndices, 2), uiLabel("批量减速帧时长", "Slow down frames"))}>
              {uiLabel("时长", "Duration")} <span className="mono">×2</span>
            </button>
            <button type="button" className="pp-timeline-batch-btn" disabled={!multiSelected} data-tip={uiLabel("反转所选帧顺序", "Reverse selected frames")}
              onClick={() => edit((base) => reverseFrameSelection(base, tagIndices), uiLabel("反转帧序", "Reverse frames"))}>{uiLabel("反转", "Rev")}</button>
            <button type="button" className="pp-timeline-batch-btn" disabled={!multiSelected}
              data-tip={uiLabel("所选帧对齐到最低轮廓底边", "Align selected frames to unified ground baseline")}
              onClick={() => alignFrames(tagIndices, "bottom")}>
              {uiLabel("贴地", "Ground")}
            </button>
            <button type="button" className="pp-timeline-batch-btn" disabled={!canBatchTween}
              data-tip={!tweenAllowed ? uiLabel("请选择可见、未锁定的栅格层，并关闭透明度锁。", "Use a visible, unlocked raster layer with Alpha Lock off.")
                : contiguousSelected ? uiLabel("整数像素位置补间", "Integer position tween") : uiLabel("位置补间需连续选中帧", "Position tween requires a contiguous frame range")}
              onClick={() => setTweenEditor({ from: tagIndices[0], to: tagIndices[tagIndices.length - 1], layerId: activeLayerId })}>
              <MoveRight aria-hidden="true" />{uiLabel("补间", "Tween")}
            </button>
            <button type="button" className="pp-timeline-batch-btn" disabled={total + tagIndices.length > MAX_FRAMES}
              data-tip={uiLabel("批量复制所选帧", "Duplicate selected frames")}
              onClick={() => duplicateSelection(tagIndices)}>{uiLabel("复制", "Dup")}</button>
            <button type="button" className="pp-timeline-batch-btn is-danger" disabled={batchLocked || total - tagIndices.length < 1}
              data-tip={batchLocked ? deleteLockHint : matrix ? deleteFramesLabel(tagIndices.length) : uiLabel("批量删除所选帧", "Delete selected frames")}
              onClick={() => edit((base) => deleteFrames(base, tagIndices), uiLabel("批量删除帧", "Delete frames"))}>
              {matrix ? deleteFramesLabel(tagIndices.length) : uiLabel("删除", "Del")}
            </button>
          </TimelineTools>
          <button type="button" className="pp-timeline-batch-close" aria-label={uiLabel("取消多选", "Clear selection")}
            onClick={clearSelection}><X aria-hidden="true" /></button>
        </div>
      )}
      {feedback && <span className="pp-timeline-feedback" role="status">{feedback}</span>}
    </header>

    <div id="timeline-frames" hidden={collapsed} className="pp-timeline-scroll" ref={scroller}
      onScroll={event => syncViewport(event.currentTarget)}
      onPointerMove={move} onPointerUp={(event) => end(event)} onPointerCancel={(event) => end(event, true)}
      onLostPointerCapture={(event) => end(event, true)}>
      <div style={{ width: contentWidth }}>
        <FrameRuler frames={doc.frames} frame={frameIndex} agentFrame={pen?.frameIndex} columns={columns} gutter={gutter} column={column}
          loop={props.loop} seek={chooseFrame} pause={pause} range={previewRange} mark={showMarker} />
        {tracks.length > 0 && <div className="pp-timeline-tag-lane" style={{ height: trackHeight }} aria-label={uiLabel("Tag 轨道", "Tag lane")}
          onContextMenu={(event) => openMenu(event, [createTag])}>
          {visibleTracks.map(({ tag, lane }) => <button key={tag.id} type="button" className="pp-timeline-tag"
            onFocus={() => setFocusedTagId(tag.id)} onBlur={() => setFocusedTagId(null)}
            aria-pressed={!props.loop && tag.id === selectedTagId} data-tip={tag.name + " · " + (tag.from + 1) + "–" + (tag.to + 1)}
            style={{
              left: gutter + tag.from * column + 2, width: (tag.to - tag.from + 1) * column - 4,
              top: lane * TAG_LANE_HEIGHT + 3, "--tag-color": tag.color,
            } as CSSProperties}
            onClick={() => { clearSelection(); onSelectedTagChange(tag.id); onPlayingChange(true); }}
            onDoubleClick={() => { pause(); setTagEditor({ tag }); }}
            onContextMenu={(event) => openMenu(event, [
              { label: uiLabel("编辑 Tag", "Edit tag"), run: () => setTagEditor({ tag }) },
              { label: uiLabel("删除 Tag", "Delete tag"), run: () => edit((base) => removeTag(base, tag.id), uiLabel("删除动画 Tag", "Delete animation tag")) },
              createTag,
            ])}>{tag.name}</button>)}
        </div>}

        <div className={"pp-timeline-frame-row" + (matrix ? " matrix" : "")} data-narrow={sharedDurationUnit || undefined}
          data-playing={playing || undefined}>
          {matrix && <span className="pp-timeline-layer" style={{ width: gutter, padding: "6px 5px" }}>
            {sharedDurationUnit ? uiLabel("图层 · 时长 (ms)", "Layers · ms") : uiLabel("图层", "Layers")}
          </span>}
          {headerColumns.map((index) => {
            const frame = doc.frames[index];
            const durationLabel = uiLabel("第 " + (index + 1) + " 帧时长", `Frame ${index + 1} duration`);
            // A live number input already exposes its current value to screen readers.
            const durationHint = editingFrameId === frame.id ? "ms" : `${frame.durationMs} ms`;
            const picked = selectedFrameSet.has(index);
            const eventNames = frame.events.length ? frame.events.map(({ name }) => name).join(" · ") : undefined;
            const pivot = doc.metadata.framePivots?.[index];
            const isDraggedSource = dragGhost?.from === index;
            const shiftX = dragGhost && !dragGhost.outside && slot !== null
              ? computeReorderShift(frameMetrics, dragGhost.from, slot, index, 0)
              : 0;
            const frameTransform = dragGhost
              ? (isDraggedSource ? `translate3d(${shiftX}px, 0, 0) scale(0.95)` : `translate3d(${shiftX}px, 0, 0)`)
              : undefined;
            return <div key={frame.id} className={"pp-timeline-frame" + (matrix ? " matrix" : "")}
              style={{ left: gutter + index * column + frameInset, width: column - frameInset * 2, transform: frameTransform }}
              aria-current={index === frameIndex ? "true" : undefined} data-selected={!!picked}
              data-agent-target={index === pen?.frameIndex || undefined}
              data-dragging={isDraggedSource ? "true" : undefined}
              data-shift={shiftX ? (shiftX < 0 ? "left" : "right") : undefined}
              onContextMenu={(event) => openFrameMenu(event, index)}>
              <button type="button" className="pp-timeline-pick" aria-label={uiLabel("第 " + (index + 1) + " 帧", `Frame ${index + 1}`)}
                aria-description={[index === frameIndex && uiLabel("当前帧", "Current frame"), picked && uiLabel("已选", "Selected"),
                  index === pen?.frameIndex && uiLabel("Agent 正在绘制", "Agent drawing here"),
                  frame.events.length > 0 && uiLabel("有帧事件", "Has frame events"), eventNames,
                  pivot && uiLabel("逐帧锚点", "Per-frame pivot")].filter(Boolean).join(" · ") || undefined}
                data-tip={eventNames}
                onPointerDown={matrix ? undefined : (event) => {
                  const card = event.currentTarget.closest<HTMLElement>(".pp-timeline-frame")?.getBoundingClientRect();
                  begin(event, {
                    ...dragBase(event),
                    kind: "frame",
                    frameId: frame.id,
                    from: index,
                    shift: event.shiftKey,
                    toggle: event.ctrlKey || event.metaKey,
                    offsetX: card ? event.clientX - card.left : column / 2 - frameInset,
                    offsetY: card ? event.clientY - card.top : 36,
                    width: card ? card.width : column - frameInset * 2,
                    height: card ? card.height : 75,
                  });
                }}
                onClick={(event) => {
                  if (matrix || event.detail === 0) {
                    chooseFrame(index, { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey });
                  }
                }}>
                {frame.events.length > 0 && <span className="pp-timeline-event" aria-hidden />}
                {pivot && <span className="pp-timeline-pivot-mark" aria-hidden />}
                {matrix ? frameLabel(index) : <span className="pp-timeline-thumb checker checker-slate">{renderThumbnail(index)}</span>}
              </button>
              <div className="pp-timeline-frame-meta mono"
                onFocus={event => { if (event.target instanceof HTMLInputElement) setEditingFrameId(frame.id); }}
                onBlur={event => { if (event.target instanceof HTMLInputElement) setEditingFrameId(null); }}>
                <InlineNumber label={sharedDurationUnit ? `${durationLabel} · ${durationHint}` : durationLabel}
                  value={frame.durationMs} suffix={sharedDurationUnit ? "" : "ms"} min={MIN_FRAME_MS} max={10000}
                  onCommit={(ms) => edit((base) => setFrameDurations(base, [index], ms), uiLabel("设置帧时长", "Set frame duration"))} />
              </div>
            </div>;
          })}
          {slot !== null && dragGhost && !dragGhost.outside
            && slot !== dragGhost.from && slot !== dragGhost.from + 1 && (
            <div className="pp-timeline-insertion" style={{ left: Math.min(contentWidth - 2, gutter + slot * column) }} />
          )}
        </div>

        {showCells && <div ref={matrixRows} aria-label={uiLabel("Cel 矩阵", "Cel matrix")}
          style={{ height: doc.layers.length * ROW_HEIGHT, paddingTop: firstRow * ROW_HEIGHT }}>
          {doc.layers.slice(firstRow, lastRow).map((layer, offset) => {
            const row = firstRow + offset;
            const access = row === activeRow ? currentAccess : null;
            const lockedGroupName = lockedGroupByLayer.get(layer.id);
            const inheritedLock = lockedGroupName !== undefined
              ? uiLabel(`所在组「${lockedGroupName}」已锁定`, `Locked by group “${lockedGroupName}”`)
              : !layer.locked && access?.locked ? uiLabel("关联像素已锁定", "Linked pixels are locked") : "";
            const lock = [layer.locked && uiLabel("图层已锁定", "Layer locked"), inheritedLock].filter(Boolean).join(" · ");
            const alpha = layer.alphaLock ? uiLabel("透明度已锁定", "Alpha Lock")
              : access?.alphaLock ? uiLabel("关联像素的透明度已锁定", "Linked pixels have Alpha Lock") : "";
            const protection = [lock, alpha].filter(Boolean).join(" · ") || undefined;
            return <div key={layer.id} className="pp-timeline-cel-row">
            <button type="button" className="pp-timeline-layer" title={layer.name} style={{ width: gutter }}
              aria-current={row === activeRow ? "true" : undefined} aria-description={protection}
              onClick={() => chooseFrame(frameIndex, {}, layer.id)}>
              <span>{layer.name}</span>
              {alpha && <span aria-hidden title={alpha} className={layer.alphaLock ? "layer-lock" : "layer-protected"}><Grid2X2 /></span>}
              {lock && <span aria-hidden title={lock} className={layer.locked ? "layer-lock" : "layer-protected"}><Lock /></span>}
            </button>
            {gaps?.get(layer.id)?.filter(({ from, to }) => from < lastColumn && to >= firstColumn).map(({ from, to }) =>
              <span key={from + ":" + to} className="pp-timeline-gap" aria-hidden="true"
                style={{ left: gutter + (from + 0.5) * column, width: (to - from) * column }} />)}
            {layer.kind === "raster" && columns.map((index) => {
              const point = { row, frame: index };
              const id = getCelId(celFrames[index], layer.id);
              const version = id ? display?.celVersion(id) ?? 0 : 0;
              const filled = !!id && celHasInk((version && display ? display.doc : doc).celStore.get(id), version);
              const atPen = index === pen?.frameIndex && layer.id === pen.layerId;
              const references = id ? usage?.get(id) ?? 0 : 0;
              const linked = references > 1;
              const previous = linked && index > 0 && getCelId(celFrames[index - 1], layer.id) === id;
              const next = linked && index < total - 1 && getCelId(celFrames[index + 1], layer.id) === id;
              const kind = linked ? uiLabel("关联 Cel，" + references + " 个引用", `Linked cel, ${references} refs`) : id ? uiLabel("独立 Cel", "Unique cel") : uiLabel("空 Cel", "Empty cel");
              const description = kind + (id && !filled ? uiLabel("，全透明", ", transparent") : "")
                + (row === activeRow && index === frameIndex && protection ? " · " + protection : "")
                + (atPen ? uiLabel("，Agent 正在绘制", ", Agent drawing here") : "");
              return <button type="button" key={doc.frames[index].id} className="pp-timeline-cel"
                style={{ left: gutter + index * column, width: column }} data-selected={cellSelection.has(matrixKey(point))}
                data-filled={filled} data-agent-target={atPen || undefined}
                aria-current={layer.id === activeLayerId && index === frameIndex ? "true" : undefined}
                aria-label={uiLabel(layer.name + "，第 " + (index + 1) + " 帧，" + description, `${layer.name}, frame ${index + 1}, ${description}`)} title={description}
                onPointerDown={(event) => startCell(event, point)}
                onClick={(event) => {
                  if (event.detail === 0) {
                    chooseCell(point);
                  }
                }}
                onContextMenu={(event) => openCellMenu(event, point)}>
                {previous && <span className="pp-timeline-wire before" />}
                {next && <span className="pp-timeline-wire after" />}
                {linked ? <span className="pp-timeline-linked"><Link2 /></span> : <span className="pp-timeline-dot" data-filled={filled} />}
              </button>;
            })}
          </div>;
          })}
        </div>}
      </div>
    </div>

    <AudioTrack expanded={audioOpen && !collapsed} frames={doc.frames} frameIndex={frameIndex} playing={playing} track={doc.audioTrack}
      temporary={props.temporaryAudio} onTemporaryChange={props.onTemporaryAudioChange}
      projectPath={props.projectPath} gutter={gutter} column={column} viewport={viewport} onSelect={(index) => chooseFrame(index)}
      onTrackChange={(audioTrack) => edit((base) => ({ ...base, audioTrack }), audioTrack ? uiLabel("设置参考音轨", "Set reference audio") : uiLabel("移除参考音轨", "Remove reference audio"))} />

    {markerIndex !== null && doc.frames[markerIndex] && <MarkerForm index={markerIndex}
      initial={doc.frames[markerIndex].marker} close={() => setMarkerIndex(null)} apply={note => {
        edit(base => setFrameMarker(base, markerIndex, note), uiLabel("编辑帧标记", "Edit frame marker"));
        setMarkerIndex(null);
      }} />}
    <ContextMenu menu={menu} dismiss={dismissMenu} />
    {tagEditor && <TagForm tag={tagEditor.tag} selected={tagEditor.selected} frameCount={total} close={() => setTagEditor(null)} apply={(draft) => {
      edit((base) => saveTag(base, draft), draft.id ? uiLabel("编辑动画 Tag", "Edit animation tag") : uiLabel("新建动画 Tag", "New animation tag"));
      setTagEditor(null);
    }} />}
    {fpsEditor && <FpsForm fps={doc.fps} frames={doc.frames} selected={fpsEditor} close={() => setFpsEditor(null)} apply={(fps, indices) => {
      edit(base => setTimelineFps(base, fps, indices), indices
        ? uiLabel("设置默认 FPS 并同步帧时长", "Set default FPS and apply durations")
        : uiLabel("设置默认 FPS", "Set default FPS"));
      setFpsEditor(null);
    }} />}
    {durationEditor && <DurationForm durationMs={normalizeDurationMs(doc.frames[durationEditor[0]]?.durationMs)}
      count={durationEditor.length} close={() => setDurationEditor(null)} apply={(ms) => {
        edit((base) => setFrameDurations(base, durationEditor, ms), uiLabel("批量设置帧时长", "Set frame durations"));
        setDurationEditor(null);
      }} />}
    {tweenEditor && tweenLayer && <TweenForm
      doc={doc} layer={tweenLayer}
      fromFrame={tweenEditor.from}
      toFrame={tweenEditor.to}
      close={() => setTweenEditor(null)}
      apply={(plan) => {
        const applied = edit(
          (base) => applyPositionPlan(base, plan, true),
          uiLabel("整数像素位移补间", "Integer position tween"),
        );
        if (!applied) setFeedback(uiLabel("未应用补间，请检查图层和工程像素上限。", "Tween not applied. Check the layer and pixel budget."));
        else setTweenEditor(null);
      }}
    />}
    {dragGhost && doc.frames[dragGhost.from] && createPortal(
      <div
        ref={ghostRef}
        className={"pp-timeline-drag-ghost" + (dragGhost.outside ? " is-outside" : "")}
        aria-hidden="true"
        style={{
          width: dragGhost.width,
          height: dragGhost.height,
          transform: `translate3d(${Math.round(dragGhost.x - dragGhost.offsetX)}px, ${Math.round(dragGhost.y - dragGhost.offsetY)}px, 0)`,
        }}
      >
        <div className="pp-timeline-drag-ghost-card">
          <div className="pp-timeline-pick">
              <span className="pp-timeline-thumb checker checker-slate">{renderThumbnail(dragGhost.from, true)}</span>
          </div>
          <div className="pp-timeline-frame-meta mono">
            <span className="pp-timeline-ghost-ms">{doc.frames[dragGhost.from].durationMs} ms</span>
          </div>
        </div>
      </div>,
      document.body,
    )}
  </section>;
});
