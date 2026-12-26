
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Flag, Repeat2, ZoomIn, ZoomOut, Tags, AudioLines, ChevronLeft, ChevronRight, Copy, Film, Link2, MoveRight, Pause, Play, Plus, Trash2, X } from "lucide-react";
import { MAX_FRAMES } from "../../core/types";
import type { AnimationTag, CelId, LayerId, PixelDocument } from "../../core/types";
import type { OnionSettings } from "../../core/timeline/onion";
import {
  alignFramesToGround, clearCels, copyCels, countCelReferences, deleteFrame, deleteFrames, duplicateFrame, duplicateFrames, getCelId, insertFrame, linkSelectedCels,
  moveCels, moveFrame, pasteCels, removeTag, reverseFrameSelection, saveTag, scaleFrameDurations, setFrameMarker, setFrameDurations, setTimelineFps, tweenLayerPosition, unlinkSelectedCels,
} from "../../core/timeline/ops";
import type { CelAddress, CelClipboard, TagDraft } from "../../core/timeline/ops";
import { isContiguousFrames, selectFrameIndices, sortedSelectedFrames } from "../../core/timeline/selection";
import type { FrameSelectModifiers } from "../../core/timeline/selection";
import { FrameRuler } from "./FrameRuler";
import type { PlaybackTag, PreviewLoop } from "../../core/timeline/playback";
import { normalizeDurationMs } from "../../core/timeline/playback";
import { label as uiLabel, scrollToolbar } from "../../ui";
import { AudioTrack } from "./AudioTrack";
import { ContextMenu, DurationForm, InlineNumber, MarkerForm, OnionControls, TAG_COLOR, TagForm, TimelineIcon, TweenForm } from "./controls";
import type { Menu, MenuItem } from "./controls";
import { CollapseChevron, SegmentedControl, VisualSelect } from "../ui/Controls";
import type { VisualSelectOption } from "../ui/Controls";
import { computeReorderShift, computeReorderSlot } from "../../core/uiControlMath";
import "./timeline.css";

export type TimelineProps = {
  doc: PixelDocument;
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
  onionEnabled: boolean;
  onionSettings: OnionSettings;
  onionHoldKey: string;
  collapsed: boolean;
  onCollapseChange(collapsed: boolean): void;
  height?: number;
  onHeightChange?(height: number): void;
  onFrameRange?(ids: string[]): void;
  /** Does not create a history command. A cell pick may update both indices at once. */
  onSelect(frameIndex: number, layerId?: LayerId): void;
  onPlayingChange(playing: boolean): void;
  onSelectedTagChange(tagId: string | null): void;
  onOnionChange(enabled: boolean, settings: OnionSettings): void;
  /** Commit one undoable edit and adopt the returned active indices. */
  onDocumentChange(doc: PixelDocument, label: string): void;
  renderThumbnail(frameIndex: number): ReactNode;
};

type CellPoint = { row: number; frame: number };
type DragBase = { pointerId: number; x: number; y: number; originX: number; originY: number; moved: boolean };
type FrameDrag = DragBase & {
  kind: "frame";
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
};
type Gesture = FrameDrag | CellDrag;
type Clipboard =
  | { kind: "copy"; content: CelClipboard }
  | { kind: "move"; addresses: CelAddress[]; frames: PixelDocument["frames"]; layers: PixelDocument["layers"] };

const STRIP_COLUMN = 84;
const MATRIX_COLUMN = 54;
const LAYER_COLUMN = 105;
const ROW_HEIGHT = 25;
const MIN_HEIGHT = 132;
const ZOOM_LEVELS = [.65, .8, 1, 1.25, 1.5, 2];
const MAX_HEIGHT = 420;
const matrixKey = ({ row, frame }: CellPoint) => row * MAX_FRAMES + frame;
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
  return { tracks, height: Math.max(1, ends.length) * 24 };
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

export function Timeline(props: TimelineProps) {
  const { doc, frameIndex, activeLayerId, playing, collapsed, selectedTagId, onSelect, onPlayingChange, onSelectedTagChange } = props;
  const total = doc.frames.length;
  const [matrix, setMatrix] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  const [localHeight, setLocalHeight] = useState<number>();
  const [viewport, setViewport] = useState({ left: 0, width: 480, top: 0, height: 180 });
  const [markerIndex, setMarkerIndex] = useState<number | null>(null);
  const [selectedFrameSet, setSelectedFrameSet] = useState<ReadonlySet<number>>(() => new Set());
  const [cellSelection, setCellSelection] = useState<ReadonlySet<number>>(new Set());
  const [tagEditor, setTagEditor] = useState<TagDraft | null>(null);
  const [durationEditor, setDurationEditor] = useState<readonly number[] | null>(null);
  const [tweenEditor, setTweenEditor] = useState<{ from: number; to: number } | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [feedback, setFeedback] = useState("");
  const [slot, setSlot] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dragGhost, setDragGhost] = useState<DragGhost | null>(null);
  const [resizing, setResizing] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const matrixRows = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const frameAnchor = useRef(frameIndex);
  const rangeLeadRef = useRef(frameIndex);
  const expectedFrameRef = useRef<number | null>(null);
  const cellAnchor = useRef<CellPoint | null>(null);
  const resize = useRef<{ pointerId: number; startY: number; height: number } | null>(null);
  const selectedTag = doc.tags.find((tag) => tag.id === selectedTagId);
  const latestProps = useRef(props);
  const column = Math.round((matrix ? MATRIX_COLUMN : STRIP_COLUMN) * props.zoom);
  const zoomIndex = ZOOM_LEVELS.indexOf(props.zoom);
  const gutter = matrix ? LAYER_COLUMN : 0;
  const height = props.height ?? localHeight ?? (matrix ? 210 : 150);
  const { tracks, height: trackHeight } = useMemo(() => tagTracks(doc.tags), [doc.tags]);
  const usage = useMemo(() => matrix ? countCelReferences(doc) : null,
    [doc.frames, doc.layers, doc.normalMap, doc.materialMaps, doc.customBrushes, matrix]);
  const gaps = useMemo(() => matrix ? linkGaps(doc.frames) : null, [doc.frames, matrix]);
  const firstColumn = clamp(Math.floor(viewport.left / column) - 1, 0, Math.max(0, total - 1));
  const lastColumn = clamp(Math.ceil((viewport.left + viewport.width - gutter) / column) + 1, firstColumn, total);
  const columns = Array.from({ length: lastColumn - firstColumn }, (_, index) => firstColumn + index);
  // Keep the full scroll geometry with two overscan rows around the visible matrix.
  const rowOffset = 20 + (tracks.length ? trackHeight : 0) + 32;
  const firstRow = clamp(Math.floor((viewport.top - rowOffset) / ROW_HEIGHT) - 2, 0, doc.layers.length - 1);
  const lastRow = clamp(Math.ceil((viewport.top + viewport.height - rowOffset) / ROW_HEIGHT) + 2, firstRow + 1, doc.layers.length);
  const contentWidth = Math.max(gutter + column * total, viewport.width);
  const structure = useMemo(() => JSON.stringify([doc.frames.map(({ id }) => id), doc.layers.map(({ id }) => id)]),
    [doc.frames, doc.layers]);
  useLayoutEffect(() => { latestProps.current = props; }, [props]);

  useEffect(() => {
    if (selectedTagId && !selectedTag) onSelectedTagChange(null);
  }, [selectedTag, selectedTagId, onSelectedTagChange]);

  useEffect(() => {
    setSelectedFrameSet(new Set());
    setCellSelection(new Set());
    setMenu(null);
    setTagEditor(null);
    setMarkerIndex(null);
    setDurationEditor(null);
    setTweenEditor(null);
    frameAnchor.current = clamp(latestProps.current.frameIndex, 0, Math.max(0, latestProps.current.doc.frames.length - 1));
    rangeLeadRef.current = frameAnchor.current;
    expectedFrameRef.current = null;
    cellAnchor.current = null;
  }, [structure]);

  useEffect(() => {
    if (expectedFrameRef.current === frameIndex) {
      expectedFrameRef.current = null;
      return;
    }
    expectedFrameRef.current = null;
    frameAnchor.current = frameIndex;
    rangeLeadRef.current = frameIndex;
    setSelectedFrameSet((prev) => (prev.size ? new Set() : prev));
  }, [frameIndex]);

  useLayoutEffect(() => {
    if (collapsed) return;
    const scroll = scroller.current!;
    const measure = () => setViewport({ left: scroll.scrollLeft, width: scroll.clientWidth, top: scroll.scrollTop, height: scroll.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    measure();
    return () => observer.disconnect();
  }, [collapsed]);

  useLayoutEffect(() => {
    if (collapsed) return;
    const scroll = scroller.current!;
    const left = frameIndex * column;
    if (left < scroll.scrollLeft) scroll.scrollLeft = left;
    else if (left + gutter + column > scroll.scrollLeft + scroll.clientWidth) {
      scroll.scrollLeft = left + gutter + column - scroll.clientWidth;
    }
  }, [column, frameIndex, gutter, collapsed]);

  useLayoutEffect(() => {
    if (!matrix || collapsed) return;
    const row = doc.layers.findIndex((layer) => layer.id === activeLayerId);
    if (row < 0) return;
    const scroll = scroller.current!;
    const top = rowOffset + row * ROW_HEIGHT;
    if (top < scroll.scrollTop) scroll.scrollTop = top;
    else if (top + ROW_HEIGHT > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = top + ROW_HEIGHT - scroll.clientHeight;
    }
  }, [matrix, activeLayerId, rowOffset, collapsed]);

  useEffect(() => {
    if (matrix) return;
    const scroll = scroller.current!;
    function wheel(event: WheelEvent) {
      if (!event.deltaY || Math.abs(event.deltaX) >= Math.abs(event.deltaY)
        || scroll.scrollWidth <= scroll.clientWidth || scroll.scrollHeight > scroll.clientHeight) return;
      event.preventDefault();
      scroll.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 24 : 1);
    }
    scroll.addEventListener("wheel", wheel, { passive: false });
    return () => scroll.removeEventListener("wheel", wheel);
  }, [matrix]);

  function previewRange(from: number, to: number) {
    if (!doc.frames[from] || !doc.frames[to]) return;
    props.onLoopChange([doc.frames[from].id, doc.frames[to].id]);
    setSelectedFrameSet(new Set());
    setCellSelection(new Set());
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
    onDocumentChange(next, label);
    return true;
  }

  function chooseFrame(index: number, modifiers: FrameSelectModifiers = {}, layerId?: LayerId) {
    pause();
    setFeedback("");
    const next = selectFrameIndices(
      { activeFrame: frameIndex, anchor: frameAnchor.current, selected: selectedFrameSet },
      index,
      total,
      modifiers,
    );
    frameAnchor.current = next.anchor;
    rangeLeadRef.current = modifiers.shift || modifiers.toggle ? clamp(index, 0, Math.max(0, total - 1)) : next.activeFrame;
    setSelectedFrameSet(next.selected);
    if (next.activeFrame !== frameIndex) {
      expectedFrameRef.current = next.activeFrame;
      onSelect(next.activeFrame, layerId);
    } else if (layerId !== undefined) {
      onSelect(next.activeFrame, layerId);
    }
  }

  function setHeight(value: number) {
    const next = clamp(value, MIN_HEIGHT, MAX_HEIGHT);
    setLocalHeight(next);
    props.onHeightChange?.(next);
  }

  function openMenu(event: MouseEvent<HTMLElement>, items: MenuItem[]) {
    event.preventDefault();
    event.stopPropagation();
    pause();
    setMenu({ x: event.clientX, y: event.clientY, items });
  }

  function selectedFrames(fallback: number): readonly number[] {
    if (matrix && cellSelection.size) {
      const indices = [...new Set([...cellSelection].map((key) => key % MAX_FRAMES))].sort((a, b) => a - b);
      if (indices.includes(fallback)) return indices;
    }
    return sortedSelectedFrames(selectedFrameSet, fallback, total);
  }

  function newTag(indices: readonly number[], immediate: boolean) {
    const names = new Set(doc.tags.map(({ name }) => name));
    let suffix = 1;
    while (names.has("tag_" + suffix)) suffix++;
    const draft: TagDraft = {
      name: "tag_" + suffix, from: Math.min(...indices), to: Math.max(...indices),
      direction: "forward", loop: true, color: TAG_COLOR,
    };
    if (immediate) edit((base) => saveTag(base, draft), uiLabel("新建动画 Tag", "New animation tag"));
    else { pause(); setTagEditor(draft); }
  }

  function openFrameMenu(event: MouseEvent<HTMLElement>, index: number) {
    const indices = selectedFrames(index);
    const from = indices[0];
    const to = indices[indices.length - 1];
    const multi = indices.length > 1;
    if (!multi) chooseFrame(index);
    const activeLayer = doc.layers.find(({ id }) => id === activeLayerId);
    const contiguous = isContiguousFrames(indices);
    const canTween = activeLayer?.kind === "raster" && !activeLayer.locked && (multi ? contiguous : index < total - 1);
    const tweenSpan = multi ? { from, to } : { from: index, to: total - 1 };
    openMenu(event, [
      { label: uiLabel("帧标记与备注…", "Frame marker and note…"), run: () => showMarker(index) },
      { label: uiLabel("循环预览所选帧", "Loop selected frames"), disabled: !multi || !contiguous, run: () => previewRange(from, to) },
      { label: uiLabel("从所选帧新建 Tag", "New tag from selection"), run: () => newTag(indices, true) },
      { label: multi ? uiLabel(`批量修改 ${indices.length} 帧时长…`, `Edit duration (${indices.length} frames)…`) : uiLabel("修改帧时长…", "Edit frame duration…"), run: () => setDurationEditor(indices) },
      { label: uiLabel("速度加倍 (×0.5 时长)", "Double speed (×0.5 duration)"), run: () => edit((base) => scaleFrameDurations(base, indices, 0.5), uiLabel("批量加速帧时长", "Speed up frames")) },
      { label: uiLabel("速度减半 (×2 时长)", "Half speed (×2 duration)"), run: () => edit((base) => scaleFrameDurations(base, indices, 2), uiLabel("批量减速帧时长", "Slow down frames")) },
      { label: uiLabel("全部帧沿用 FPS", "Sync all frames to FPS"), run: () => edit(
        (base) => setFrameDurations(base, base.frames.map((_, i) => i), 1000 / base.fps), uiLabel("按 FPS 同步时长", "Sync durations to FPS"),
      ) },
      { label: uiLabel("批量脚底贴地对齐（底边）", "Align feet to bottom ground"), run: () => edit((base) => alignFramesToGround(base, indices, "bottom"), uiLabel("批量脚底贴地对齐", "Align frames to ground")) },
      { label: uiLabel("批量对齐到锚点重心", "Align to pivot ground & center"), run: () => edit((base) => alignFramesToGround(base, indices, "pivotCenter"), uiLabel("对齐到锚点重心", "Align frames to pivot")) },
      { label: uiLabel("位置位移补间…", "Integer position tween…"), disabled: !canTween, run: () => setTweenEditor(tweenSpan) },
      { label: uiLabel("反转所选帧顺序", "Reverse selected frames"), disabled: indices.length < 2, run: () => edit((base) => reverseFrameSelection(base, indices), uiLabel("反转帧序", "Reverse frames")) },
      { label: multi ? uiLabel(`批量复制 ${indices.length} 帧`, `Duplicate ${indices.length} frames`) : uiLabel("复制此帧", "Duplicate frame"), disabled: total + indices.length > MAX_FRAMES, run: () => {
        if (multi) {
          if (!edit((base) => duplicateFrames(base, indices), uiLabel("批量复制帧", "Duplicate frames"))) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
        } else {
          duplicate(index);
        }
      } },
      { label: multi ? uiLabel(`批量删除 ${indices.length} 帧`, `Delete ${indices.length} frames`) : uiLabel("删除此帧", "Delete frame"), disabled: total - indices.length < 1, run: () => {
        if (multi) edit((base) => deleteFrames(base, indices), uiLabel("批量删除帧", "Delete frames"));
        else edit((base) => deleteFrame(base, index), uiLabel("删除帧", "Delete frame"));
      } },
    ]);
  }

  function duplicate(index: number) {
    if (!edit((base) => duplicateFrame(base, index), uiLabel("复制帧", "Duplicate frame"))) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached"));
  }

  function addresses(selection: ReadonlySet<number>): CelAddress[] {
    return [...selection].flatMap((key) => {
      const layer = doc.layers[Math.floor(key / MAX_FRAMES)];
      const index = key % MAX_FRAMES;
      return layer?.kind === "raster" && index < total ? [{ layerId: layer.id, frameIndex: index }] : [];
    });
  }

  function copySelection(cells: CelAddress[], move = false) {
    const content = copyCels(doc, cells);
    if (!content) return;
    setFeedback("");
    setClipboard(move ? { kind: "move", addresses: cells, frames: doc.frames, layers: doc.layers } : { kind: "copy", content });
  }

  function pasteSelection(target: CelAddress) {
    if (!clipboard) return;
    if (clipboard.kind === "move" && (clipboard.frames !== doc.frames || clipboard.layers !== doc.layers)) {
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
    if (!cellSelection.has(matrixKey(point))) {
      setCellSelection(new Set([matrixKey(point)]));
      cellAnchor.current = point;
      chooseFrame(point.frame, {}, current.layerId);
    }
    const rowCounts = new Map<LayerId, number>();
    const writable = selection.filter(({ layerId }) => !doc.layers.find(({ id }) => id === layerId)?.locked);
    for (const cell of writable) rowCounts.set(cell.layerId, (rowCounts.get(cell.layerId) ?? 0) + 1);
    const canUnlink = writable.some(({ layerId, frameIndex: frame }) => {
      const id = getCelId(doc.frames[frame], layerId);
      return id !== null && (usage?.get(id) ?? 0) > 1;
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
      { label: uiLabel("粘贴到此处", "Paste here"), disabled: !clipboard || doc.layers[point.row].locked, run: () => pasteSelection(current) },
      { label: uiLabel("清空单元格", "Clear cels"), disabled: !writable.length, run: () => edit((base) => clearCels(base, selection), uiLabel("清空单元格", "Clear cels")) },
      { label: uiLabel("从所选帧新建 Tag", "New tag from selection"), run: () => newTag(indices, true) },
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
    setDragging(true);
    return true;
  }

  function dragBase(event: PointerEvent<HTMLButtonElement>): DragBase {
    const { pointerId, clientX: x, clientY: y } = event;
    return { pointerId, x, y, originX: x, originY: y, moved: false };
  }

  function startCell(event: PointerEvent<HTMLButtonElement>, point: CellPoint) {
    const toggle = event.ctrlKey || event.metaKey;
    const activeRow = doc.layers.findIndex(({ id }) => id === activeLayerId);
    const fallbackAnchor: CellPoint | null = activeRow >= 0 && doc.layers[activeRow]?.kind === "raster"
      ? { row: activeRow, frame: clamp(frameIndex, 0, Math.max(0, total - 1)) }
      : null;
    const start = event.shiftKey ? (cellAnchor.current ?? fallbackAnchor ?? point) : point;
    const base = toggle
      ? (cellSelection.size ? cellSelection : (fallbackAnchor ? new Set([matrixKey(fallbackAnchor)]) : new Set<number>()))
      : new Set<number>();
    if (!begin(event, { ...dragBase(event), kind: "cell", start, end: point, shift: event.shiftKey, toggle, base })) return;
    if (!event.shiftKey) cellAnchor.current = point;
    else if (!cellAnchor.current && fallbackAnchor) cellAnchor.current = fallbackAnchor;
    const selection = rectangleSelection(start, point, base);
    if (toggle && sameCell(start, point) && base.has(matrixKey(point)) && selection.size > 1) selection.delete(matrixKey(point));
    setCellSelection(selection);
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
    const ghostLeft = drag.x - drag.offsetX - scroll.getBoundingClientRect().left + scroll.scrollLeft - gutter;
    return computeReorderSlot(frameMetrics, drag.from, ghostLeft);
  }

  function track(drag: Gesture) {
    if (drag.kind === "frame") {
      setSlot(dropSlot(drag));
    } else {
      const end = pointAt(drag.x, drag.y);
      if (sameCell(end, drag.end)) return;
      drag.end = end;
      setCellSelection(rectangleSelection(drag.start, end, drag.base));
    }
  }

  useEffect(() => {
    if (!dragging) return;
    let requestId = 0;
    function scrollWhileDragging() {
      const drag = gesture.current;
      const scroll = scroller.current;
      if (drag?.moved && scroll) {
        const rect = scroll.getBoundingClientRect();
        const dx = drag.x < rect.left + gutter + 16 ? -9 : drag.x > rect.right - 16 ? 9 : 0;
        const dy = drag.kind === "cell" ? drag.y < rect.top + 16 ? -7 : drag.y > rect.bottom - 16 ? 7 : 0 : 0;
        const { scrollLeft, scrollTop } = scroll;
        if (dx) scroll.scrollLeft += dx;
        if (dy) scroll.scrollTop += dy;
        if (scroll.scrollLeft !== scrollLeft || scroll.scrollTop !== scrollTop) track(drag);
      }
      requestId = requestAnimationFrame(scrollWhileDragging);
    }
    requestId = requestAnimationFrame(scrollWhileDragging);
    return () => cancelAnimationFrame(requestId);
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
    gesture.current = null;
    setDragging(false);
    setDragGhost(null);
    setSlot(null);
    if (cancelled) return;
    if (drag.kind === "cell") {
      if (drag.moved) {
        drag.x = event.clientX;
        drag.y = event.clientY;
        track(drag);
      }
      const { row, frame } = drag.end;
      if (!drag.shift && !drag.toggle && doc.layers[row]?.kind === "raster") {
        chooseFrame(frame, {}, doc.layers[row].id);
      }
      return;
    }
    if (!drag.moved) {
      chooseFrame(drag.from, { shift: drag.shift, toggle: drag.toggle });
      return;
    }
    const rect = scroller.current!.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom) return;
    drag.x = event.clientX;
    const to = dropSlot(drag);
    if (to === drag.from || to === drag.from + 1) return;
    edit((base) => moveFrame(base, drag.from, to > drag.from ? to - 1 : to), uiLabel("调整帧序", "Reorder frames"));
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || collapsed || menu || markerIndex !== null || tagEditor || durationEditor || tweenEditor || (event.target as Element).closest("input, select, textarea, [contenteditable]")) return;
    if (event.key === "Escape" && (selectedFrameSet.size > 0 || cellSelection.size > 0)) {
      event.preventDefault();
      event.stopPropagation();
      setSelectedFrameSet(new Set());
      setCellSelection(new Set());
      frameAnchor.current = frameIndex;
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      const baseCursor = event.shiftKey && selectedFrameSet.size > 0 ? rangeLeadRef.current : frameIndex;
      chooseFrame(clamp(baseCursor + (event.key === "ArrowLeft" ? -1 : 1), 0, total - 1), { shift: event.shiftKey });
      return;
    }
    if (!matrix) return;
    const selected = addresses(cellSelection);
    if (!selected.length) return;
    if (event.key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      edit((base) => clearCels(base, selected), uiLabel("清空单元格", "Clear cels"));
      return;
    }
    if ((!event.ctrlKey && !event.metaKey) || event.shiftKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "c" || key === "x" || key === "v") {
      event.preventDefault();
      event.stopPropagation();
      if (key === "v") pasteSelection({ frameIndex, layerId: activeLayerId });
      else copySelection(selected, key === "x");
    }
  }

  const tagIndices = selectedFrames(frameIndex);
  const multiSelected = tagIndices.length > 1;
  const rangeIds = useMemo(() => !collapsed && multiSelected ? tagIndices.flatMap((i) => doc.frames[i] ? [doc.frames[i].id] : []) : [],
    [structure, matrix, selectedFrameSet, cellSelection, multiSelected, collapsed]);
  useLayoutEffect(() => { props.onFrameRange?.(rangeIds); }, [rangeIds, props.onFrameRange]);
  useLayoutEffect(() => () => props.onFrameRange?.([]), [props.onFrameRange]);
  const contiguousSelected = isContiguousFrames(tagIndices);
  const activeLayerObj = doc.layers.find(({ id }) => id === activeLayerId);
  const canBatchTween = contiguousSelected && activeLayerObj?.kind === "raster" && !activeLayerObj.locked;

  const toggleTitle = collapsed ? uiLabel("展开时间轴", "Expand timeline") : uiLabel("收起时间轴", "Collapse timeline");
  return <section className="pp-timeline" data-collapsed={collapsed || undefined} data-dragging-frame={dragGhost ? "true" : undefined} aria-label={uiLabel("动画时间轴", "Animation timeline")} data-compact={column < 76} style={{ height: collapsed ? undefined : Math.max(height, (multiSelected ? 191 : 148) + (audioOpen ? 64 : 0)) }} onKeyDown={keyboard}>
    <div hidden={collapsed} className="pp-timeline-resize" data-resizing={resizing || undefined} role="separator" aria-label={uiLabel("调整时间轴高度", "Resize timeline height")} aria-orientation="horizontal"
      aria-valuemin={MIN_HEIGHT} aria-valuemax={MAX_HEIGHT} aria-valuenow={height} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        resize.current = { pointerId: event.pointerId, startY: event.clientY, height };
        setResizing(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = resize.current;
        if (start?.pointerId === event.pointerId) setHeight(start.height + start.startY - event.clientY);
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

    <header className="pp-timeline-head" onWheel={scrollToolbar}>
      <button type="button" className="section-toggle" aria-label={toggleTitle} data-tip={toggleTitle}
        aria-expanded={!collapsed} aria-controls="timeline-frames" onClick={() => props.onCollapseChange(!collapsed)}>
        <CollapseChevron open={!collapsed} /><span>{uiLabel("时间轴", "Timeline")}</span>
      </button>
      <span className="count">{collapsed ? `${frameIndex + 1} / ${total}` : uiLabel(`${total} 帧`, total === 1 ? "1 frame" : `${total} frames`)}</span>
      {!collapsed && <>
      <SegmentedControl
        size="xs"
        ariaLabel={uiLabel("时间轴视图", "Timeline view")}
        value={matrix ? "matrix" : "strip"}
        options={[
          { value: "strip", label: uiLabel("条状", "Strip") },
          { value: "matrix", label: uiLabel("矩阵", "Matrix") },
        ]}
        onChange={(mode) => setMatrix(mode === "matrix")}
      />
      <div className="pp-timeline-controls">
        <TimelineIcon title={uiLabel("添加空白帧", "Insert blank frame")} disabled={total >= MAX_FRAMES}
          action={() => edit((base) => insertFrame(base, frameIndex + 1), uiLabel("添加帧", "Insert frame"))}><Plus /></TimelineIcon>
        <TimelineIcon title={uiLabel("复制当前帧", "Duplicate current frame")} disabled={total >= MAX_FRAMES} action={() => duplicate(frameIndex)}><Copy /></TimelineIcon>
        <TimelineIcon title={uiLabel("删除当前帧", "Delete current frame")} disabled={total <= 1}
          action={() => edit((base) => deleteFrame(base, frameIndex), uiLabel("删除帧", "Delete frame"))}><Trash2 /></TimelineIcon>
      </div>
      <div className="pp-timeline-controls">
        <TimelineIcon title={uiLabel("帧标记与备注", "Frame marker and note")} pressed={doc.frames[frameIndex].marker !== undefined}
          action={() => showMarker(frameIndex)}><Flag /></TimelineIcon>
        <TimelineIcon title={uiLabel("从所选帧新建 Tag", "New tag from selection")} action={() => newTag(tagIndices, false)}><Tags /></TimelineIcon>
      </div>
      <OnionControls layers={doc.layers} activeLayerId={activeLayerId} holdKey={props.onionHoldKey} enabled={props.onionEnabled} settings={props.onionSettings} change={props.onOnionChange} />
      <TimelineIcon audioToggle title={uiLabel("音频轨", "Audio track")} pressed={audioOpen} action={() => setAudioOpen(!audioOpen)}><AudioLines /></TimelineIcon>
      <InlineNumber label={uiLabel("动画 FPS", "Animation FPS")} value={doc.fps} suffix="fps" min={1} max={0xffff_ffff}
        onCommit={(fps) => edit((base) => setTimelineFps(base, fps), uiLabel("设置动画 FPS", "Set animation FPS"))} />
      {multiSelected && (
        <div className="pp-timeline-batch" role="toolbar" aria-label={uiLabel("多帧批量操作", "Batch frame actions")}>
          <button type="button" className="pp-timeline-batch-btn" disabled={!contiguousSelected}
            data-tip={uiLabel("连续选择多帧后临时循环", "Loop a contiguous selection")}
            onClick={() => previewRange(tagIndices[0], tagIndices[tagIndices.length - 1])}><Repeat2 />{uiLabel("循环预览", "Loop selection")}</button>
          <span className="pp-timeline-batch-count mono">{uiLabel(`已选 ${tagIndices.length} 帧`, `${tagIndices.length} sel`)}</span>
          <button type="button" className="pp-timeline-batch-btn" onClick={() => setDurationEditor(tagIndices)}>{uiLabel("时长", "Time")}</button>
          <button type="button" className="pp-timeline-batch-btn mono" data-tip={uiLabel("速度加倍（时长 ×0.5）", "Double speed (×0.5 ms)")}
            onClick={() => edit((base) => scaleFrameDurations(base, tagIndices, 0.5), uiLabel("批量加速帧时长", "Speed up frames"))}>×0.5</button>
          <button type="button" className="pp-timeline-batch-btn mono" data-tip={uiLabel("速度减半（时长 ×2）", "Half speed (×2 ms)")}
            onClick={() => edit((base) => scaleFrameDurations(base, tagIndices, 2), uiLabel("批量减速帧时长", "Slow down frames"))}>×2</button>
          <button type="button" className="pp-timeline-batch-btn" data-tip={uiLabel("反转所选帧顺序", "Reverse selected frames")}
            onClick={() => edit((base) => reverseFrameSelection(base, tagIndices), uiLabel("反转帧序", "Reverse frames"))}>{uiLabel("反转", "Rev")}</button>
          <button type="button" className="pp-timeline-batch-btn"
            data-tip={uiLabel("批量脚底贴地对齐（消除走路上下飘动）", "Align selected frames to unified ground baseline")}
            onClick={() => edit((base) => alignFramesToGround(base, tagIndices, "bottom"), uiLabel("批量脚底贴地对齐", "Align frames to ground"))}>
            {uiLabel("贴地", "Ground")}
          </button>
          <button type="button" className="pp-timeline-batch-btn" disabled={!canBatchTween}
            data-tip={contiguousSelected ? uiLabel("整数像素位置补间", "Integer position tween") : uiLabel("位置补间需连续选中帧", "Position tween requires a contiguous frame range")}
            onClick={() => setTweenEditor({ from: tagIndices[0], to: tagIndices[tagIndices.length - 1] })}>
            <MoveRight aria-hidden="true" />{uiLabel("补间", "Tween")}
          </button>
          <button type="button" className="pp-timeline-batch-btn" disabled={total + tagIndices.length > MAX_FRAMES}
            data-tip={uiLabel("批量复制所选帧", "Duplicate selected frames")}
            onClick={() => { if (!edit((base) => duplicateFrames(base, tagIndices), uiLabel("批量复制帧", "Duplicate frames"))) setFeedback(uiLabel("已达到工程容量上限", "Project capacity limit reached")); }}>{uiLabel("复制", "Dup")}</button>
          <button type="button" className="pp-timeline-batch-btn is-danger" disabled={total - tagIndices.length < 1}
            data-tip={uiLabel("批量删除所选帧", "Delete selected frames")}
            onClick={() => edit((base) => deleteFrames(base, tagIndices), uiLabel("批量删除帧", "Delete frames"))}>{uiLabel("删除", "Del")}</button>
          <button type="button" className="pp-timeline-batch-close" aria-label={uiLabel("取消多选", "Clear selection")}
            onClick={() => { setSelectedFrameSet(new Set()); setCellSelection(new Set()); frameAnchor.current = frameIndex; }}><X aria-hidden="true" /></button>
        </div>
      )}
      </>}
      <span className="spacer" />
      {!collapsed && <div className="pp-timeline-controls pp-timeline-zoom">
        <TimelineIcon title={uiLabel("缩小时间轴", "Zoom out timeline")} disabled={zoomIndex <= 0} action={() => props.onZoomChange(ZOOM_LEVELS[zoomIndex - 1])}><ZoomOut /></TimelineIcon>
        <button className="pp-zoom-reset" type="button" data-tip={uiLabel("重置时间轴缩放", "Reset timeline zoom")}
          onClick={() => props.onZoomChange(1)}>{Math.round(props.zoom * 100)}%</button>
        <TimelineIcon title={uiLabel("放大时间轴", "Zoom in timeline")} disabled={zoomIndex === ZOOM_LEVELS.length - 1} action={() => props.onZoomChange(ZOOM_LEVELS[zoomIndex + 1])}><ZoomIn /></TimelineIcon>
      </div>}
      <div className="pp-transport">
        {props.dropped > 0 && <span className="pp-timeline-dropped" role="status" title={uiLabel("播放时钟跳过的帧数", "Frames skipped by playback clock")}>
          {uiLabel(`跳过 ${props.dropped} 帧`, `${props.dropped} skipped`)}
        </span>}
        <VisualSelect size="xs" align="right" className="pp-play-speed"
          ariaLabel={uiLabel("预览倍速", "Preview speed")} value={String(props.speed)}
          options={[.25, .5, 1, 2].map(rate => ({ value: String(rate), label: rate + "×" }))}
          onChange={val => props.onSpeedChange(Number(val))} />
        {props.loop ? <button type="button" className="secondary pp-loop-active"
          data-tip={uiLabel("退出临时循环", "Clear preview loop")} aria-label={uiLabel("退出临时循环", "Clear preview loop")}
          onClick={() => props.onLoopChange(undefined)}><Repeat2 />{props.loop.from + 1}–{props.loop.to + 1}<X /></button> :
        <VisualSelect
          size="xs"
          align="right"
          className="pp-timeline-range"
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
          onChange={(val) => onSelectedTagChange(val || null)}
        />}
        <div className="pp-timeline-controls">
          <TimelineIcon title={uiLabel("上一帧", "Previous frame")} disabled={total <= 1}
            action={() => chooseFrame((frameIndex + total - 1) % total)}><ChevronLeft /></TimelineIcon>
          <button type="button" className="secondary pp-play" aria-label={playing ? uiLabel("暂停", "Pause") : uiLabel("播放", "Play")} data-tip={playing ? uiLabel("暂停", "Pause") : uiLabel("播放", "Play")} onClick={() => onPlayingChange(!playing)}>
            {playing ? <><Pause />{uiLabel("暂停", "Pause")}</> : <><Play />{uiLabel("播放", "Play")}</>}
          </button>
          <TimelineIcon title={uiLabel("下一帧", "Next frame")} disabled={total <= 1}
            action={() => chooseFrame((frameIndex + 1) % total)}><ChevronRight /></TimelineIcon>
        </div>
      </div>
      {feedback && <span className="pp-timeline-feedback" role="status">{feedback}</span>}
    </header>

    <div id="timeline-frames" hidden={collapsed} className="pp-timeline-scroll" ref={scroller} onScroll={(event) => {
      const scroll = event.currentTarget;
      setViewport({ left: scroll.scrollLeft, width: scroll.clientWidth, top: scroll.scrollTop, height: scroll.clientHeight });
    }} onPointerMove={move} onPointerUp={(event) => end(event)} onPointerCancel={(event) => end(event, true)}
      onLostPointerCapture={(event) => end(event, true)}>
      <div style={{ width: contentWidth }}>
        <FrameRuler frames={doc.frames} frame={frameIndex} columns={columns} gutter={gutter} column={column}
          loop={props.loop} seek={chooseFrame} pause={pause} range={previewRange} mark={showMarker} />
        {tracks.length > 0 && <div className="pp-timeline-tag-lane" style={{ height: trackHeight }} aria-label={uiLabel("Tag 轨道", "Tag lane")}
          onContextMenu={(event) => openMenu(event, [{ label: uiLabel("从所选帧新建 Tag", "New tag from selection"), run: () => newTag(tagIndices, true) }])}>
          {tracks.map(({ tag, lane }) => <button key={tag.id} type="button" className="pp-timeline-tag"
            aria-pressed={tag.id === selectedTagId} data-tip={tag.name + " · " + (tag.from + 1) + "–" + (tag.to + 1)}
            style={{
              left: gutter + tag.from * column + 2, width: (tag.to - tag.from + 1) * column - 4,
              top: lane * 24 + 3, "--tag-color": tag.color,
            } as CSSProperties}
            onClick={() => { onSelectedTagChange(tag.id); onPlayingChange(true); }}
            onDoubleClick={() => { pause(); setTagEditor(tag); }}
            onContextMenu={(event) => openMenu(event, [
              { label: uiLabel("编辑 Tag", "Edit tag"), run: () => setTagEditor(tag) },
              { label: uiLabel("删除 Tag", "Delete tag"), run: () => edit((base) => removeTag(base, tag.id), uiLabel("删除动画 Tag", "Delete animation tag")) },
              { label: uiLabel("从所选帧新建 Tag", "New tag from selection"), run: () => newTag(tagIndices, true) },
            ])}>{tag.name}</button>)}
        </div>}

        <div className={"pp-timeline-frame-row" + (matrix ? " matrix" : "")}>
          {matrix && <span className="pp-timeline-layer" style={{ width: gutter, padding: "6px 5px" }}>{uiLabel("图层", "Layers")}</span>}
          {columns.map((index) => {
            const frame = doc.frames[index];
            const picked = selectedFrameSet.has(index);
            const isDraggedSource = dragGhost?.from === index;
            const shiftX = dragGhost && !dragGhost.outside && slot !== null
              ? computeReorderShift(frameMetrics, dragGhost.from, slot, index, 0)
              : 0;
            const frameTransform = dragGhost
              ? (isDraggedSource ? `translate3d(${shiftX}px, 0, 0) scale(0.95)` : `translate3d(${shiftX}px, 0, 0)`)
              : undefined;
            return <div key={frame.id} className={"pp-timeline-frame" + (matrix ? " matrix" : "")}
              style={{ left: gutter + index * column + 2, width: column - 4, transform: frameTransform }}
              aria-current={index === frameIndex ? "true" : undefined} data-selected={!!picked}
              data-dragging={isDraggedSource ? "true" : undefined}
              data-shift={shiftX ? (shiftX < 0 ? "left" : "right") : undefined}
              onContextMenu={(event) => openFrameMenu(event, index)}>
              <button type="button" className="pp-timeline-pick" aria-label={uiLabel("第 " + (index + 1) + " 帧", `Frame ${index + 1}`)}
                data-tip={frame.events.length ? frame.events.map(({ name }) => name).join(" · ") : undefined}
                onPointerDown={matrix ? undefined : (event) => {
                  const card = event.currentTarget.closest<HTMLElement>(".pp-timeline-frame")?.getBoundingClientRect();
                  begin(event, {
                    ...dragBase(event),
                    kind: "frame",
                    from: index,
                    shift: event.shiftKey,
                    toggle: event.ctrlKey || event.metaKey,
                    offsetX: card ? event.clientX - card.left : column / 2,
                    offsetY: card ? event.clientY - card.top : 36,
                    width: card ? card.width : column - 4,
                    height: card ? card.height : 75,
                  });
                }}
                onClick={(event) => {
                  if (matrix || event.detail === 0) {
                    chooseFrame(index, { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey });
                  }
                }}>
                {frame.events.length > 0 && <span className="pp-timeline-event" aria-label={uiLabel("有帧事件", "Has frame events")} />}
                {doc.metadata.framePivots?.[index] && <span className="pp-timeline-pivot-mark" aria-label={uiLabel("逐帧锚点", "Per-frame pivot")} />}
                {matrix ? frameLabel(index) : <span className="pp-timeline-thumb checker checker-slate">{props.renderThumbnail(index)}</span>}
              </button>
              <div className="pp-timeline-frame-meta mono">
                {!matrix && <b>{frameLabel(index)}</b>}
                <InlineNumber label={uiLabel("第 " + (index + 1) + " 帧时长", `Frame ${index + 1} duration`)} value={frame.durationMs} suffix="ms" min={10} max={10000}
                  onCommit={(ms) => edit((base) => setFrameDurations(base, [index], ms), uiLabel("设置帧时长", "Set frame duration"))} />
              </div>
            </div>;
          })}
          {slot !== null && dragGhost && !dragGhost.outside
            && slot !== dragGhost.from && slot !== dragGhost.from + 1 && (
            <div className="pp-timeline-insertion" style={{ left: Math.min(contentWidth - 2, gutter + slot * column) }} />
          )}
        </div>

        {matrix && <div ref={matrixRows} aria-label={uiLabel("Cel 矩阵", "Cel matrix")}
          style={{ height: doc.layers.length * ROW_HEIGHT, paddingTop: firstRow * ROW_HEIGHT }}>
          {doc.layers.slice(firstRow, lastRow).map((layer, offset) => {
            const row = firstRow + offset;
            return <div key={layer.id} className="pp-timeline-cel-row">
            <button type="button" className="pp-timeline-layer" title={layer.name} style={{ width: gutter }}
              aria-current={layer.id === activeLayerId ? "true" : undefined}
              onClick={() => chooseFrame(frameIndex, {}, layer.id)}>{layer.name}</button>
            {gaps?.get(layer.id)?.filter(({ from, to }) => from < lastColumn && to >= firstColumn).map(({ from, to }) =>
              <span key={from + ":" + to} className="pp-timeline-gap" aria-hidden="true"
                style={{ left: gutter + (from + 0.5) * column, width: (to - from) * column }} />)}
            {layer.kind === "raster" && columns.map((index) => {
              const point = { row, frame: index };
              const id = getCelId(doc.frames[index], layer.id);
              const references = id ? usage?.get(id) ?? 0 : 0;
              const linked = references > 1;
              const previous = linked && index > 0 && getCelId(doc.frames[index - 1], layer.id) === id;
              const next = linked && index < total - 1 && getCelId(doc.frames[index + 1], layer.id) === id;
              const description = linked ? uiLabel("关联 Cel，" + references + " 个引用", `Linked cel, ${references} refs`) : id ? uiLabel("独立 Cel", "Unique cel") : uiLabel("空 Cel", "Empty cel");
              return <button type="button" key={doc.frames[index].id} className="pp-timeline-cel"
                style={{ left: gutter + index * column, width: column }} data-selected={cellSelection.has(matrixKey(point))}
                aria-current={layer.id === activeLayerId && index === frameIndex ? "true" : undefined}
                aria-label={uiLabel(layer.name + "，第 " + (index + 1) + " 帧，" + description, `${layer.name}, frame ${index + 1}, ${description}`)} title={description}
                onPointerDown={(event) => startCell(event, point)}
                onClick={(event) => {
                  if (event.detail === 0) {
                    setCellSelection(new Set([matrixKey(point)]));
                    cellAnchor.current = point;
                    chooseFrame(index, {}, layer.id);
                  }
                }}
                onContextMenu={(event) => openCellMenu(event, point)}>
                {previous && <span className="pp-timeline-wire before" />}
                {next && <span className="pp-timeline-wire after" />}
                {linked ? <span className="pp-timeline-linked"><Link2 /></span> : <span className="pp-timeline-dot" data-filled={!!id} />}
              </button>;
            })}
          </div>;
          })}
        </div>}
      </div>
    </div>

    <AudioTrack expanded={audioOpen && !collapsed} frames={doc.frames} frameIndex={frameIndex} playing={playing} track={doc.audioTrack}
      projectPath={props.projectPath} gutter={gutter} column={column} viewport={viewport} onSelect={(index) => chooseFrame(index)}
      onTrackChange={(audioTrack) => edit((base) => ({ ...base, audioTrack }), audioTrack ? uiLabel("设置参考音轨", "Set reference audio") : uiLabel("移除参考音轨", "Remove reference audio"))} />

    {markerIndex !== null && doc.frames[markerIndex] && <MarkerForm index={markerIndex}
      initial={doc.frames[markerIndex].marker} close={() => setMarkerIndex(null)} apply={note => {
        edit(base => setFrameMarker(base, markerIndex, note), uiLabel("编辑帧标记", "Edit frame marker"));
        setMarkerIndex(null);
      }} />}
    {menu && <ContextMenu menu={menu} dismiss={dismissMenu} />}
    {tagEditor && <TagForm tag={tagEditor} frameCount={total} close={() => setTagEditor(null)} apply={(draft) => {
      edit((base) => saveTag(base, draft), draft.id ? uiLabel("编辑动画 Tag", "Edit animation tag") : uiLabel("新建动画 Tag", "New animation tag"));
      setTagEditor(null);
    }} />}
    {durationEditor && <DurationForm durationMs={normalizeDurationMs(doc.frames[durationEditor[0]]?.durationMs)}
      count={durationEditor.length} close={() => setDurationEditor(null)} apply={(ms) => {
        edit((base) => setFrameDurations(base, durationEditor, ms), uiLabel("批量设置帧时长", "Set frame durations"));
        setDurationEditor(null);
      }} />}
    {tweenEditor && activeLayerObj && <TweenForm
      fromFrame={tweenEditor.from}
      toFrame={tweenEditor.to}
      layerName={activeLayerObj.name}
      close={() => setTweenEditor(null)}
      apply={(dx, dy, ease) => {
        const applied = edit(
          (base) => tweenLayerPosition(base, activeLayerObj.id, tweenEditor.from, tweenEditor.to, dx, dy, ease),
          uiLabel("整数像素位移补间", "Integer position tween"),
        );
        if (!applied) setFeedback(uiLabel("起始帧当前图层无像素，请先在起始帧绘制内容", "Start frame has no pixels on the active layer"));
        setTweenEditor(null);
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
            <span className="pp-timeline-thumb checker checker-slate">{props.renderThumbnail(dragGhost.from)}</span>
          </div>
          <div className="pp-timeline-frame-meta mono">
            <b>{frameLabel(dragGhost.from)}</b>
            <span className="pp-timeline-ghost-ms">{doc.frames[dragGhost.from].durationMs} ms</span>
          </div>
        </div>
      </div>,
      document.body,
    )}
  </section>;
}
