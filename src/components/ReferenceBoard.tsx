import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { ClipboardPaste, FlipHorizontal2, FolderOpen, Minus, Pipette, Plus, X } from "lucide-react";
import { decodeLocalImage } from "../Artwork";
import { readBinaryFile } from "../core/bridge";
import { intersectRects } from "../core/drawing/geometry";
import { sampleHex } from "../core/palette/eyedropper";
import type { Pixels, Point, Rect } from "../core/types";
import type { ControlBarPosition } from "../core/settings";
import { canvasArea, canvasMargins } from "./canvasGeometry";
import { observeCanvasSize } from "./useCanvasLayout";
import { label } from "../ui";

export type ReferenceBoardProps = {
  open: boolean;
  onClose: () => void;
  onPickColor: (hex: string, secondary: boolean) => void;
  readNativeImage?: () => Promise<ClipboardImage>;
  nativeDrop?: React.Ref<(path: string) => void>;
  copiedImage: () => ClipboardImage | null;
  presetImage?: (RefImageData & { id: string; cellSize: number }) | null;
  presetCell?: Point;
  onPresetViewChange?: (view: "original" | "mirrored" | null) => void;
};

type ClipboardImage = {
  width: number;
  height: number;
  pixels: Pixels;
};
type RefImageData = ClipboardImage & { name: string };

const initialBoard = { x: 0, y: 0, w: 272, h: 236 };
const minWidth = 228, minHeight = 168;
const compactWidth = 120, compactHeight = 108;

function containBoard(rect: Rect, area: Rect): Rect {
  const w = Math.min(rect.w, area.w), h = Math.min(rect.h, area.h);
  return { w, h, x: Math.max(area.x, Math.min(rect.x, area.x + area.w - w)),
    y: Math.max(area.y, Math.min(rect.y, area.y + area.h - h)) };
}

function referenceLayout(stage: HTMLElement, grid: HTMLElement, preferred: Rect | null) {
  const origin = stage.getBoundingClientRect();
  function bounds(element: Element): Rect {
    const r = element.getBoundingClientRect();
    return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
  }
  const dock = stage.querySelector<HTMLElement>(".controls")?.dataset.dock as ControlBarPosition | undefined;
  const work = canvasArea(grid.clientWidth, grid.clientHeight, stage.dataset.splitDock ? undefined : dock);
  const aux = grid.querySelector(".pp-split-area");
  const split = aux && bounds(aux);
  const viewport = grid.querySelector<HTMLElement>(".canvas-viewport");
  const lesson = stage.hasAttribute("data-heart-reference");
  const inset = viewport && lesson && !stage.dataset.splitDock
    ? grid.clientWidth - viewport.offsetWidth : 0;
  // The ruler is inside the viewport. A reserved strip on its left starts at the grid edge.
  const x = grid.offsetLeft + (inset > 0 && dock !== "left" ? 0 : work.x) + 4;
  // Keep the two toolbars and ruler reachable.
  const top = Math.max(grid.offsetTop + work.y, split?.y ?? 0);
  const bottom = grid.offsetTop + work.y + work.h - 4;
  const y = Math.min(top + 4, bottom - 74);
  const area = { x, y, w: grid.offsetLeft + work.x + work.w - 4 - x, h: bottom - y };
  if (preferred) {
    // A resize can put an old drag over the lesson or the divider. Use the
    // automatic position temporarily and restore the drag when it fits again.
    const placement = containBoard(preferred, area);
    const blocked = (lesson || split) && [...grid.querySelectorAll(".sprite-board, .ruler-band, .split-divider")].some(el => {
      const overlap = intersectRects(placement, bounds(el));
      return overlap.w > 0 && overlap.h > 0;
    });
    if (!blocked) return { area, placement };
  }
  if (inset > 0) {
    const w = Math.min(inset - 8, 200);
    const h = Math.min(w + (w < 176 ? 84 : 72), area.h);
    const left = dock === "left" ? area.x + area.w - w : area.x;
    const placement = containBoard({ x: left, y: area.y + Math.round((area.h - h) / 2), w, h }, area);
    return { area, placement };
  }
  const main = split ? { ...area, w: split.x - x - 10 } : area;
  const side = split && { ...area, x: split.x + 4, w: split.w - 8 };
  const artwork = grid.querySelector(".sprite-board");
  const frame = grid.querySelector(".floating-frame");
  const preview = grid.querySelector(".pp-split-canvas");
  let spaces: Rect[] = [];
  if (artwork) {
    const art = bounds(artwork), outline = frame ? bounds(frame) : art;
    const left = Math.min(art.x, outline.x) - 10, top = Math.min(art.y, outline.y) - 24;
    spaces = canvasMargins(main, { x: left, y: top,
      w: Math.max(art.x + art.w, outline.x + outline.w) - left + 10,
      h: Math.max(art.y + art.h, outline.y + outline.h) - top + 10 });
  }
  if (side && preview) spaces.push(...canvasMargins(side, bounds(preview)));
  const fits = (w: number, h: number) => spaces.find(r => r.w >= w && r.h >= h);
  // With side tools, a 228px board can cover the west shear handle. Use the
  // compact arrangement before overlapping a transform or auxiliary preview.
  const space = fits(initialBoard.w, initialBoard.h) ?? fits(minWidth, minHeight)
    ?? fits(compactWidth, compactHeight) ?? (frame && !side && fits(56, 160));
  if (space) return { area, placement: containBoard(initialBoard, space) };
  // When neither pane has a free margin, use the auxiliary pane's tiny layout.
  const fallback = side ?? main;
  const h = side && side.w < compactWidth ? initialBoard.h : minHeight;
  const placement = containBoard({ ...fallback, w: minWidth, h }, fallback);
  if (frame && fallback === main) placement.y += (fallback.h - placement.h) / 2;
  return { area, placement };
}

export function ReferenceBoard({ open, onClose, onPickColor, readNativeImage, nativeDrop, copiedImage, presetImage, presetCell, onPresetViewChange }: ReferenceBoardProps) {
  const [loaded, setLoaded] = useState<RefImageData | null>(null);
  const image = loaded ?? presetImage;
  const [box, setBox] = useState(initialBoard);
  const limits = useRef(initialBoard);
  const preferred = useRef<Rect | null>(null);
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(95);
  const [flipH, setFlipH] = useState(false);
  const [pickMode, setPickMode] = useState(false);
  const [pickedHint, setPickedHint] = useState<string | null>(null);
  const pickedHintTimer = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const board = useRef<HTMLElement>(null);
  const request = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const zoomAnchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{ kind: "move" | "resize"; id: number; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number } | null>(null);

  useLayoutEffect(() => {
    const stage = board.current?.closest<HTMLElement>(".stage-shell");
    const grid = stage?.querySelector<HTMLElement>(".drawing-layout");
    if (!open || !stage || !grid) return;
    const measure = () => {
      const { area, placement: next } = referenceLayout(stage, grid, preferred.current);
      limits.current = area;
      setBox(old => old.x === next.x && old.y === next.y && old.w === next.w && old.h === next.h ? old : next);
    };
    let stop: (() => void) | undefined;
    const watch = () => {
      stop?.();
      stop = observeCanvasSize(measure, stage, grid,
        ...grid.querySelectorAll(".canvas-viewport, .sprite-board, .pp-split-area, .pp-split-canvas"));
    };
    // Only layout changes matter here. Pointer and transform updates stay local.
    const changes = new MutationObserver(watch);
    changes.observe(grid, { childList: true });
    changes.observe(stage, { attributes: true, subtree: true, attributeFilter: ["data-dock", "data-split-dock", "data-heart-reference"] });
    watch();
    return () => { changes.disconnect(); stop?.(); };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) setPickedHint(null);
    if (open && !presetImage && !document.querySelector("dialog[open], [aria-modal=true]") &&
        !document.activeElement?.closest("input, textarea, [contenteditable=true], [role=textbox]")) {
      board.current?.focus({ preventScroll: true });
    }
    return () => {
      request.current++;
      window.clearTimeout(pickedHintTimer.current);
    };
  }, [open]);

  const showingPreset = open && !!presetImage && !loaded;
  useLayoutEffect(() => {
    if (!showingPreset || !onPresetViewChange) return;
    onPresetViewChange(flipH ? "mirrored" : "original");
    return () => onPresetViewChange(null);
  }, [showingPreset, flipH, onPresetViewChange]);

  const hintX = presetCell?.x, hintY = presetCell?.y;
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.putImageData(new ImageData(image.pixels, image.width, image.height), 0, 0);
    // Paint the cue only on the display canvas. Alt+click still samples the original ink.
    if (image === presetImage && hintX != null && hintY != null) {
      const size = presetImage.cellSize;
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#FFFFFF";
      ctx.strokeRect(hintX * size + 2, hintY * size + 2, size - 4, size - 4);
      ctx.strokeStyle = "#0969D4";
      ctx.strokeRect(hintX * size, hintY * size, size, size);
    }
  }, [image, open, presetImage, hintX, hintY]);

  useLayoutEffect(() => {
    const body = bodyRef.current, canvas = canvasRef.current;
    if (!body || !canvas) return;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (anchor) {
      const r = canvas.getBoundingClientRect();
      body.scrollLeft += r.left + r.width * anchor.u - anchor.x;
      body.scrollTop += r.top + r.height * anchor.v - anchor.y;
    } else {
      body.scrollLeft = (body.scrollWidth - body.clientWidth) / 2;
      body.scrollTop = (body.scrollHeight - body.clientHeight) / 2;
    }
  }, [image, open, zoom, box.w, box.h]);

  useEffect(() => {
    const body = bodyRef.current, canvas = canvasRef.current;
    if (!body || !canvas) return;
    // A passive wheel listener would also scroll the enlarged bitmap.
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const next = Math.max(0.25, Math.min(8, Number((zoom * (event.deltaY < 0 ? 1.15 : 0.87)).toFixed(2))));
      if (next === zoom) return;
      const r = canvas.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) {
        zoomAnchor.current = { x, y, u: (x - r.left) / r.width, v: (y - r.top) / r.height };
      }
      setZoom(next);
    };
    body.addEventListener("wheel", wheel, { passive: false });
    return () => body.removeEventListener("wheel", wheel);
  }, [image, open, zoom]);

  async function loadImage(read: () => Promise<ClipboardImage | null>, name = label("剪贴板参考图", "Clipboard image")) {
    const id = ++request.current;
    setError(null);
    try {
      const decoded = await read();
      if (id !== request.current) return;
      if (!decoded) {
        setError(label("剪贴板中未找到图片。", "No image found in clipboard."));
        return;
      }
      setLoaded({ name, width: decoded.width, height: decoded.height, pixels: decoded.pixels });
      setZoom(1);
    } catch (err) {
      if (id === request.current) setError(err instanceof Error ? err.message : label("无法读取图片。", "Could not read image."));
    }
  }

  function loadFile(file: File) {
    void loadImage(() => decodeLocalImage(file), file.name || undefined);
  }

  useImperativeHandle(nativeDrop, () => (path: string) => {
    const type = /\.gif$/i.test(path) ? "image/gif" : "image/png";
    void loadImage(async () => decodeLocalImage(new Blob([await readBinaryFile(path)], { type })), path.split(/[\\/]/).pop());
  });

  async function readClipboard() {
    if (readNativeImage) return readNativeImage();
    if (!navigator.clipboard?.read) return copiedImage();
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find(type => type.startsWith("image/"));
      if (imgType) return decodeLocalImage(await item.getType(imgType));
    }
    return items.length ? null : copiedImage();
  }

  if (!open) return null;

  // One shared pixel scale keeps the native aspect ratio as the board resizes.
  const fitPixel = image && `min(1px, 100cqw / ${image.width}, 100cqh / ${image.height})`;

  function startDrag(kind: "move" | "resize", event: ReactPointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      kind,
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: box.x,
      origY: box.y,
      origW: box.w,
      origH: box.h,
    };
  }

  function onDragMove(event: ReactPointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d || d.id !== event.pointerId) return;
    const dx = event.clientX - d.startX;
    const dy = event.clientY - d.startY;
    const area = limits.current;
    const next = containBoard(d.kind === "move"
      ? { x: Math.round(d.origX + dx), y: Math.round(d.origY + dy), w: d.origW, h: d.origH }
      : { x: d.origX, y: d.origY,
          w: Math.max(Math.min(minWidth, d.origW), Math.min(area.x + area.w - d.origX, 560, Math.round(d.origW + dx))),
          h: Math.max(Math.min(minHeight, d.origH), Math.min(area.y + area.h - d.origY, 520, Math.round(d.origH + dy))) }, area);
    preferred.current = next;
    setBox(next);
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d || d.id !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function sampleFromCanvas(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!image || (!event.altKey && !pickMode)) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    // CSS already fits the bitmap and clamps each dimension to at least 1px.
    const x = Math.floor((event.clientX - rect.left) * image.width / rect.width);
    const y = Math.floor((event.clientY - rect.top) * image.height / rect.height);
    if (x < 0 || x >= image.width || y < 0 || y >= image.height) return;
    const hex = sampleHex({ kind: "visible", pixels: image.pixels }, image.width, { x: flipH ? image.width - 1 - x : x, y });
    onPickColor(hex, event.button === 2);
    window.clearTimeout(pickedHintTimer.current);
    setPickedHint(hex);
    pickedHintTimer.current = window.setTimeout(() => setPickedHint(null), 1400);
  }

  return (
    <aside
      ref={board}
      tabIndex={0}
      data-shortcuts-local
      className="ref-board"
      data-compact={box.w < (presetImage ? 216 : 176) || undefined}
      data-tiny={box.w < compactWidth || undefined}
      aria-label={label("悬浮参考图板", "Floating reference board")}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h, opacity: opacity / 100 }}
      onPointerDownCapture={event => {
        if (!(event.target as Element).closest("button, input, textarea, select, [contenteditable]")) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={event => {
        if (event.isDefaultPrevented() || event.nativeEvent.isComposing ||
            (event.target as Element).closest("input:not([type=range]), textarea, select, [contenteditable], [role=textbox]")) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (readNativeImage && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "v") {
          // Desktop clipboard access uses the same native reader as the editor.
          event.preventDefault();
          if (!event.repeat) void loadImage(readClipboard);
        }
      }}
      onPaste={event => {
        if ((event.target as Element).closest("input:not([type=range]), textarea, select, [contenteditable], [role=textbox]")) return;
        event.preventDefault();
        event.stopPropagation();
        const file = [...event.clipboardData.files].find(item => item.type.startsWith("image/"));
        if (file) loadFile(file);
        else void loadImage(async () => event.clipboardData.types.length ? null : copiedImage());
      }}
    >
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) loadFile(f);
        }}
      />
      <header
        className="ref-board-head"
        onPointerDown={(e) => startDrag("move", e)}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        {loaded && presetImage ? <button type="button" className="ref-board-title pp-ellipsis"
          onPointerDown={event => event.stopPropagation()}
          onClick={() => { request.current++; setLoaded(null); setZoom(1); setError(null); }}>
          {label("恢复跟练图", "Restore guide")}
        </button> : <span className="ref-board-title pp-ellipsis">
          {image ? image.name : label("参考图板", "Reference")}
        </span>}
        {pickedHint && box.w >= minWidth && <span className="ref-board-picked mono">{pickedHint}</span>}
        <div className="ref-board-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" className="icon-button" data-tip={label("打开图片", "Open image")} aria-label={label("打开图片", "Open image")} onClick={() => fileRef.current?.click()}>
            <FolderOpen aria-hidden />
          </button>
          <button type="button" className="icon-button" data-tip={label("粘贴剪贴板图片", "Paste image")} aria-label={label("粘贴剪贴板图片", "Paste image")} onClick={() => void loadImage(readClipboard)}>
            <ClipboardPaste aria-hidden />
          </button>
          <button type="button" className="icon-button" aria-pressed={flipH} data-tip={label("水平镜像", "Flip horizontally")} aria-label={label("水平镜像", "Flip horizontally")} onClick={() => setFlipH((v) => !v)}>
            <FlipHorizontal2 aria-hidden />
          </button>
          <button type="button" className="icon-button" aria-pressed={pickMode} data-tip={label("直接吸色模式（也可 Alt+单击）", "Pick color (or Alt+Click)")} aria-label={label("吸色模式", "Pick color mode")} onClick={() => setPickMode((v) => !v)}>
            <Pipette aria-hidden />
          </button>
          <button type="button" className="icon-button" data-tip={label("关闭参考图板", "Close reference board")} aria-label={label("关闭参考图板", "Close reference board")} onClick={onClose}>
            <X aria-hidden />
          </button>
        </div>
      </header>
      <div
        ref={bodyRef}
        className="ref-board-body checker checker-slate"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = [...e.dataTransfer.files].find((file) => file.type.startsWith("image/"));
          if (f) loadFile(f);
        }}
      >
        {image ? (
          <canvas
            ref={canvasRef}
            width={image.width}
            height={image.height}
            className="ref-board-canvas"
            style={{
              width: `max(1px, ${fitPixel} * ${image.width * zoom})`,
              height: `max(1px, ${fitPixel} * ${image.height * zoom})`,
              transform: flipH ? "scaleX(-1)" : undefined,
              cursor: pickMode ? "crosshair" : "default",
            }}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={sampleFromCanvas}
          />
        ) : box.w < minWidth || box.h < minHeight ? (
          box.w >= compactWidth && box.h >= compactHeight &&
            <span className="ref-board-empty">{label("拖入或粘贴", "Drop or paste")}</span>
        ) : (
          <div className="ref-board-empty">
            <p>{label("拖入、打开或 Ctrl+V 粘贴参考图", "Drop, open, or press Ctrl+V to paste")}</p>
            <span>{label("Alt+单击可直接吸色", "Alt+Click samples color directly")}</span>
          </div>
        )}
        {error && <p className="ref-board-error field-error" role="alert">{error}</p>}
      </div>
      <footer className="ref-board-foot">
        <button type="button" className="icon-button" data-tip={label("缩小参考图", "Zoom out")} aria-label={label("缩小", "Zoom out")} onClick={() => setZoom((z) => Math.max(0.25, Number((z * 0.8).toFixed(2))))}>
          <Minus aria-hidden />
        </button>
        <span className="mono ref-board-zoom">{Math.round(zoom * 100)}%</span>
        <button type="button" className="icon-button" data-tip={label("放大参考图", "Zoom in")} aria-label={label("放大", "Zoom in")} onClick={() => setZoom((z) => Math.min(8, Number((z * 1.25).toFixed(2))))}>
          <Plus aria-hidden />
        </button>
        <input
          type="range"
          className="ref-board-opacity"
          min={25}
          max={100}
          value={opacity}
          aria-label={label("参考图板不透明度", "Reference board opacity")}
          data-tip={label(`不透明度 ${opacity}%`, `Opacity ${opacity}%`)}
          onChange={(e) => setOpacity(e.currentTarget.valueAsNumber)}
        />
        <span
          className="ref-board-resize"
          aria-hidden="true"
          onPointerDown={(e) => startDrag("resize", e)}
          onPointerMove={onDragMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        />
      </footer>
    </aside>
  );
}

export default ReferenceBoard;
