import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { Eraser, Grid2X2, Hand, Minus, Pencil, Pipette, Plus, Redo2, Scan, Trash2, Undo2 } from "lucide-react";
import { validSide } from "../core/canvasSize";
import { tryNormalizeColor } from "../core/colorInput";
import type { CapturedCustomBrush } from "../core/drawing/customBrush";
import { rasterLine } from "../core/drawing/geometry";
import { stampPixelState } from "../core/drawing/stampPixelState";
import { formatColor, parseColor, readColor, writeColor } from "../core/palette/color";
import { MAX_SIDE } from "../core/types";
import type { Point } from "../core/types";
import { IconButton, label } from "../ui";
import { ColorChipInput } from "./ui/Controls";
import "./stampEditor.css";

type Stamp = CapturedCustomBrush;
type Tool = "pencil" | "eraser" | "picker" | "hand";
type Gesture = { id: number; mouseButton?: number; otherReleased?: boolean; fallback?: AbortController } & (
  { pan: Point } | { rect: DOMRect; color: number; image: ImageData; last?: Point; changed: boolean }
);
const mouseButtonMasks = [1, 4, 2]; // DOM button order: primary, auxiliary, secondary.
const scrollKeys = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "]);
const zoomSteps = [0.125, 0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];

function blank(w: number, h: number): Stamp {
  return { w, h, pixels: new Uint8ClampedArray(w * h * 4) };
}

// Copy original RGBA bytes, including invisible colors. The canvas is only a preview.
function resized(source: Stamp, w: number, h: number) {
  const result = blank(w, h);
  const bytes = Math.min(source.w, w) * 4;
  for (let y = 0; y < Math.min(source.h, h); y++) {
    const offset = y * source.w * 4;
    result.pixels.set(source.pixels.subarray(offset, offset + bytes), y * w * 4);
  }
  return result;
}

function remember(stack: Stamp[], stamp: Stamp) {
  stack.push(stamp);
  // Keep full immutable snapshots affordable even for a 1024 × 1024 stamp.
  let bytes = 0;
  for (let i = stack.length - 1; i >= 0; i--) {
    bytes += stack[i].pixels.byteLength;
    if (bytes > 32 * 1024 * 1024 || stack.length - i > 64) {
      stack.splice(0, i + 1);
      break;
    }
  }
}

function inside(stamp: Stamp, p: Point) {
  return p.x >= 0 && p.x < stamp.w && p.y >= 0 && p.y < stamp.h;
}

function stampPoint(rect: DOMRect, stamp: Stamp, e: { clientX: number; clientY: number }): Point {
  return { x: Math.floor((e.clientX - rect.left) * stamp.w / rect.width),
    y: Math.floor((e.clientY - rect.top) * stamp.h / rect.height) };
}

// A large project palette should take one Tab stop and stay out of pointer-move renders.
const StampPalette = memo(function StampPalette({ palette, ink, choose }: {
  palette: readonly string[]; ink: string; choose: (color: string) => void;
}) {
  const colors = useMemo(() => [...new Set(palette.map(tryNormalizeColor).filter(c => c !== null))], [palette]);
  const selected = Math.max(0, colors.indexOf(ink));
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || !(e.target instanceof HTMLButtonElement)) return;
    const columns = getComputedStyle(e.currentTarget).gridTemplateColumns.split(" ").length;
    const index = [...e.currentTarget.children].indexOf(e.target);
    const next = e.key === "ArrowLeft" ? index - 1 : e.key === "ArrowRight" ? index + 1
      : e.key === "ArrowUp" ? index - columns : e.key === "ArrowDown" ? index + columns
      : e.key === "Home" ? 0 : e.key === "End" ? colors.length - 1 : undefined;
    if (next === undefined) return;
    e.preventDefault();
    if (!colors[next]) return;
    (e.currentTarget.children[next] as HTMLButtonElement).focus();
    choose(colors[next]);
  }
  return <div className="stamp-edit-palette" role="group" aria-label={label("工程调色板", "Project palette")} onKeyDown={navigate}>
    {colors.map((hex, i) => <button type="button" key={hex} className="checker checker-slate" tabIndex={i === selected ? 0 : -1}
      data-tip={hex} aria-label={hex} aria-pressed={ink === hex} onClick={() => choose(hex)}>
      <span style={{ backgroundColor: hex }} />
    </button>)}
  </div>;
});

export function StampEditor({ initial, fg, bg, palette, onChange }: {
  initial: CapturedCustomBrush | null;
  fg: string;
  bg: string;
  palette: readonly string[];
  onChange: (value: CapturedCustomBrush) => void;
}) {
  const [stamp, setStamp] = useState(() => initial ?? blank(16, 16));
  const { w, h, pixels } = stamp;
  const [tool, setTool] = useState<Tool>("pencil");
  const [ink, setInk] = useState(() => tryNormalizeColor(fg) ?? "#000000");
  const [draft, setDraft] = useState<string>();
  const [width, setWidth] = useState(String(w));
  const [height, setHeight] = useState(String(h));
  const [crop, setCrop] = useState(false);
  const [grid, setGrid] = useState(true);
  const [zoom, setZoom] = useState<number | null>(null);
  const [fit, setFit] = useState(1);
  const [cursor, setCursor] = useState<Point>();
  const view = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cancelCrop = useRef<HTMLButtonElement>(null);
  const originalInk = useRef(ink);
  const gesture = useRef<Gesture | null>(null);
  const history = useRef<{ undo: Stamp[]; redo: Stamp[] }>({ undo: [], redo: [] });
  const anchor = useRef<{ x: number; y: number; u: number; v: number }>(null);
  const scale = zoom ?? fit;
  const canResize = validSide(Number(width)) && validSide(Number(height));
  const changedSize = Number(width) !== w || Number(height) !== h;
  const hasPixels = stampPixelState(pixels) !== "empty";

  useLayoutEffect(() => {
    if (crop) cancelCrop.current?.focus();
    else view.current?.focus({ preventScroll: true });
  }, [crop]);

  useLayoutEffect(() => {
    const el = view.current!;
    let hidden = false;
    const measure = () => {
      // The library keeps the draft mounted behind its name and location form.
      if (!el.clientWidth) { hidden = true; return; }
      if (hidden) (cancelCrop.current ?? el).focus({ preventScroll: true });
      hidden = false;
      const ratio = Math.min((el.clientWidth - 16) / w, (el.clientHeight - 16) / h, 64);
      if (ratio > 0) setFit(ratio < 1 ? ratio : Math.floor(ratio));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [w, h]);

  useLayoutEffect(() => {
    const at = anchor.current;
    if (!at) return;
    const rect = canvas.current!.getBoundingClientRect();
    view.current!.scrollBy(rect.left + at.u * rect.width - at.x, rect.top + at.v * rect.height - at.y);
    anchor.current = null;
  }, [scale]);

  function magnify(direction: number, pointer?: WheelEvent) {
    if (gesture.current) return;
    setCursor(undefined);
    if (!direction) { setZoom(null); return; }
    const next = direction > 0 ? zoomSteps.find(z => z > scale) : zoomSteps.filter(z => z < scale).pop();
    if (!next) return;
    const area = view.current!.getBoundingClientRect();
    const rect = canvas.current!.getBoundingClientRect();
    const x = pointer?.clientX ?? area.left + area.width / 2;
    const y = pointer?.clientY ?? area.top + area.height / 2;
    anchor.current = { x, y, u: (x - rect.left) / rect.width, v: (y - rect.top) / rect.height };
    setZoom(next);
  }

  useLayoutEffect(() => {
    const el = view.current!;
    const wheel = (e: WheelEvent) => {
      if (gesture.current && "image" in gesture.current) { e.preventDefault(); return; }
      if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
      e.preventDefault();
      magnify(-e.deltaY, e);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [scale]);

  function renderStamp() {
    canvas.current!.getContext("2d")!.putImageData(new ImageData(pixels, w, h), 0, 0);
  }

  useLayoutEffect(() => {
    renderStamp();
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      gesture.current?.fallback?.abort();
    };
  }, [stamp]);

  function publish(next: Stamp, action?: "undo" | "redo") {
    const { undo, redo } = history.current;
    remember(action === "undo" ? redo : undo, stamp);
    if (!action) redo.length = 0;
    if (next.w !== w || next.h !== h) { setZoom(null); setCursor(undefined); }
    setWidth(String(next.w));
    setHeight(String(next.h));
    setCrop(false);
    setStamp(next);
    view.current?.focus({ preventScroll: true });
    onChange(next);
  }

  function restore(action: "undo" | "redo") {
    if (gesture.current) return;
    const next = history.current[action].pop();
    if (next) publish(next, action);
  }

  function resize() {
    if (!canResize || !changedSize || gesture.current) return;
    if (!crop && hasPixels && (Number(width) < w || Number(height) < h)) {
      setCrop(true);
      return;
    }
    publish(resized(stamp, Number(width), Number(height)));
  }

  const selectInk = useCallback((hex: string) => {
    setInk(hex);
    setDraft(undefined);
    setTool("pencil");
  }, []);

  function cancel() {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    current.fallback?.abort();
    if ("image" in current) renderStamp();
    if (view.current?.hasPointerCapture(current.id)) view.current.releasePointerCapture(current.id);
    setCursor(undefined);
  }

  function draw(current: Gesture, p: Point) {
    if ("pan" in current) return;
    const start = current.last;
    // Stop at the edge. Returning after a trip outside starts a new segment.
    current.last = inside(stamp, p) ? p : undefined;
    if (!current.last && !start) return;
    if (start && start.x === p.x && start.y === p.y) return;
    const from = start ?? p;
    const end = { x: Math.max(-MAX_SIDE, Math.min(w + MAX_SIDE, p.x)),
      y: Math.max(-MAX_SIDE, Math.min(h + MAX_SIDE, p.y)) };
    let dirty = false;
    for (const point of rasterLine(from, end)) {
      if (!inside(stamp, point)) break;
      const offset = (point.y * w + point.x) * 4;
      if (readColor(current.image.data, offset) === current.color) continue;
      writeColor(current.image.data, offset, current.color);
      dirty = current.changed = true;
    }
    if (dirty) canvas.current!.getContext("2d")!.putImageData(current.image, 0, 0,
      Math.min(from.x, end.x), Math.min(from.y, end.y), Math.abs(from.x - end.x) + 1, Math.abs(from.y - end.y) + 1);
  }

  function begin(event: ReactPointerEvent<HTMLDivElement>) {
    if (gesture.current || !event.isPrimary || ![0, 1, 2, 5].includes(event.button)) return;
    event.preventDefault();
    const el = event.currentTarget;
    el.focus({ preventScroll: true });
    const id = event.pointerId;
    const mouseButton = event.pointerType === "mouse" && event.button <= 2 ? event.button : undefined;
    const erase = event.button === 2 || event.button === 5;
    if (event.button === 1 || (tool === "hand" && !erase && !event.altKey)) {
      gesture.current = { id, mouseButton, pan: { x: el.scrollLeft + event.clientX, y: el.scrollTop + event.clientY } };
    } else {
      // Keep one input transform through pointerup, even if a pending scroll or resize moves the canvas.
      const rect = canvas.current!.getBoundingClientRect();
      const p = stampPoint(rect, stamp, event);
      if (!inside(stamp, p)) return;
      if (!erase && (tool === "picker" || event.altKey)) {
        selectInk(formatColor(readColor(pixels, (p.y * w + p.x) * 4)));
        return;
      }
      const current = gesture.current = { id, mouseButton, rect, color: erase || tool === "eraser" ? 0 : parseColor(ink),
        image: new ImageData(pixels.slice(), w, h), changed: false };
      draw(current, p);
      setCursor(p);
    }
    el.setPointerCapture(id);
  }

  function movePointer(event: PointerEvent) {
    const current = gesture.current;
    if (current?.id === event.pointerId && current.mouseButton !== undefined) {
      // Only the last mouse button released gets pointerup. End on the initiating button.
      const mask = mouseButtonMasks[current.mouseButton];
      if (!(event.buttons & mask)) { finish(event); return; }
      current.otherReleased = event.button >= 0 && !(event.buttons & mouseButtonMasks[event.button]);
    }
    move(event);
  }

  function lostCapture(event: ReactPointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (current?.id !== event.pointerId) return;
    // Chromium can drop capture repeatedly after a second button is released.
    // Track only the still-held initiating button until it ends, even outside the view.
    if (!current.otherReleased || current.mouseButton === undefined || !(event.buttons & mouseButtonMasks[current.mouseButton])) {
      cancel();
      return;
    }
    if (current.fallback) return;
    current.fallback = new AbortController();
    const options = { capture: true, signal: current.fallback.signal };
    window.addEventListener("pointermove", movePointer, options);
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", e => { if (current.id === e.pointerId) cancel(); }, options);
  }

  function move(event: PointerEvent) {
    const current = gesture.current;
    if (current && event.pointerId !== current.id) return;
    if (current && "pan" in current) {
      view.current!.scrollTo(current.pan.x - event.clientX, current.pan.y - event.clientY);
      return;
    }
    const rect = current?.rect ?? canvas.current!.getBoundingClientRect();
    const p = stampPoint(rect, stamp, event);
    if (current) {
      for (const sample of event.getCoalescedEvents?.() ?? []) draw(current, stampPoint(rect, stamp, sample));
      draw(current, p);
    }
    setCursor(inside(stamp, p) && tool !== "hand" ? p : undefined);
  }

  function finish(event: PointerEvent) {
    const current = gesture.current;
    if (current?.id !== event.pointerId) return;
    // A capture released before its first move may not emit lostpointercapture.
    if (!current.fallback && !view.current!.hasPointerCapture(current.id)) { cancel(); return; }
    if (current.mouseButton === undefined || current.mouseButton === event.button) move(event);
    gesture.current = null;
    current.fallback?.abort();
    if (event.buttons && view.current!.hasPointerCapture(current.id)) view.current!.releasePointerCapture(current.id);
    if (event.pointerType === "touch") setCursor(undefined);
    if ("image" in current && current.changed) publish({ w, h, pixels: current.image.data });
  }

  function keyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.defaultPrevented) return;
    if (e.target === view.current && gesture.current && "image" in gesture.current && scrollKeys.has(e.key)) {
      e.preventDefault();
      return;
    }
    const key = e.key.toLowerCase();
    if (e.target instanceof HTMLInputElement) {
      if (key !== "enter" && key !== "escape") return;
      if (e.target.type === "color" && key === "enter") return;
      if (key === "escape") {
        if (e.target.type === "text") setInk(originalInk.current);
        if (e.target.type === "number") { setWidth(String(w)); setHeight(String(h)); }
      } else if (e.target.type === "number") resize();
      view.current?.focus({ preventScroll: true });
    } else if (key === "escape" && (gesture.current || crop)) {
      cancel(); setCrop(false);
    } else if (e.altKey) return;
    else if (e.ctrlKey || e.metaKey) {
      if (key === "z") restore(e.shiftKey ? "redo" : "undo");
      else if (key === "y") restore("redo");
      else return;
    } else if (key === "b") setTool("pencil");
    else if (key === "e") setTool("eraser");
    else if (key === "i") setTool("picker");
    else if (key === "h") setTool("hand");
    else if (key === "=" || key === "+") magnify(1);
    else if (key === "-") magnify(-1);
    else if (key === "0") magnify(0);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  return <section className="pp-stamp-editor" data-shortcuts-local aria-label={label("印章编辑器", "Stamp editor")} onKeyDown={keyDown}>
    <div className="stamp-edit-tools">
      <IconButton icon={Pencil} title={label("铅笔 · B", "Pencil · B")} active={tool === "pencil"} click={() => setTool("pencil")} />
      <IconButton icon={Eraser} title={label("橡皮擦 · E", "Eraser · E")} active={tool === "eraser"} click={() => setTool("eraser")} />
      <IconButton icon={Pipette} title={label("吸管 · I", "Eyedropper · I")} active={tool === "picker"} click={() => setTool("picker")} />
      <IconButton icon={Hand} title={label("平移 · H", "Pan · H")} active={tool === "hand"} click={() => setTool("hand")} />
      <span className="separator" />
      <IconButton icon={Undo2} title={label("撤销 · Ctrl+Z", "Undo · Ctrl+Z")} disabled={!history.current.undo.length} click={() => restore("undo")} />
      <IconButton icon={Redo2} title={label("重做 · Ctrl+Y", "Redo · Ctrl+Y")} disabled={!history.current.redo.length} click={() => restore("redo")} />
      <IconButton icon={Trash2} title={label("清空印章", "Clear stamp")} disabled={!hasPixels}
        click={() => { if (!gesture.current) publish(blank(w, h)); }} />
      <span className="spacer" />
      <IconButton icon={Grid2X2} title={label("像素网格", "Pixel grid")} active={grid && scale >= 8} disabled={scale < 8} click={() => setGrid(!grid)} />
      <IconButton icon={Minus} title={label("缩小", "Zoom out")} disabled={scale <= zoomSteps[0]} click={() => magnify(-1)} />
      <button type="button" className="stamp-edit-fit mono" data-tip={label("适合窗口 · 0", "Fit to view · 0")}
        aria-label={label("适合窗口", "Fit to view")} onClick={() => magnify(0)}>
        <Scan size={14} aria-hidden />{Math.round(scale * 100)}%
      </button>
      <IconButton icon={Plus} title={label("放大", "Zoom in")} disabled={scale >= 64} click={() => magnify(1)} />
    </div>
    <div ref={view} className="stamp-edit-view" data-tool={tool} tabIndex={0}
      onPointerDown={begin} onPointerMove={e => { if (!gesture.current?.fallback) movePointer(e.nativeEvent); }}
      onPointerUp={e => finish(e.nativeEvent)} onPointerLeave={() => setCursor(undefined)}
      onPointerCancel={e => { if (gesture.current?.id === e.pointerId) cancel(); }}
      onLostPointerCapture={lostCapture}
      onContextMenu={e => e.preventDefault()}>
      <div className="stamp-edit-board checker checker-slate" style={{
        width: Math.max(1, w * scale), height: Math.max(1, h * scale),
        backgroundSize: grid && scale >= 8 && Math.min(w, h) > 1 ? scale * 2 + "px " + scale * 2 + "px" : undefined,
      }}>
        <canvas ref={canvas} width={w} height={h} aria-label={label("印章画布", "Stamp canvas")} />
        {grid && scale >= 8 && <span className="stamp-edit-grid" style={{ backgroundSize: scale + "px " + scale + "px" }} />}
        {cursor && scale >= 3 && <span className="stamp-edit-cursor" style={{
          left: cursor.x * scale, top: cursor.y * scale, width: scale, height: scale,
        }} />}
      </div>
    </div>
    <div className="stamp-edit-size">
      {crop ? <>
        <span role="alert">{label("右侧或底部超出的像素将被裁掉。", "Pixels beyond the right or bottom edge will be cropped.")}</span>
        <button ref={cancelCrop} type="button" className="secondary" onClick={() => setCrop(false)}>{label("取消", "Cancel")}</button>
        <button type="button" className="primary" onClick={resize}>{label("确认裁切", "Crop")}</button>
      </> : <>
        <input type="number" aria-label={label("印章宽度", "Stamp width")} value={width} min={1} max={MAX_SIDE}
          onChange={e => setWidth(e.currentTarget.value)} />
        <span>×</span>
        <input type="number" aria-label={label("印章高度", "Stamp height")} value={height} min={1} max={MAX_SIDE}
          onChange={e => setHeight(e.currentTarget.value)} />
        <span>px</span>
        <button type="button" className="secondary" disabled={!canResize || !changedSize}
          data-tip={label("以左上角为原点调整画布", "Resize the canvas from the top left")} onClick={resize}>
          {label("调整尺寸", "Resize")}
        </button>
        <span className="spacer" />
        {!canResize ? <span role="alert">{label("每边 1–", "Each side 1–")}{MAX_SIDE} px</span>
          : cursor ? <span className="mono">X {cursor.x} &nbsp; Y {cursor.y}</span>
          : <span className="stamp-edit-tip">{label("右键擦除 · Alt 吸色", "Right-click erases · Alt picks")}</span>}
      </>}
    </div>
    <div className="stamp-edit-colors" onFocus={e => {
      if (e.target instanceof HTMLInputElement && e.target.type === "text") originalInk.current = ink;
    }} onBlur={() => setDraft(undefined)}>
      <ColorChipInput label={label("画笔颜色", "Ink color")} value={draft ?? ink}
        quickColors={[{ label: label("前景色", "Foreground"), color: fg }, { label: label("背景色", "Background"), color: bg }]}
        onChange={text => {
          const normalized = tryNormalizeColor(text);
          // A canvas pointerdown can draw before the text field's blur update takes effect.
          if (normalized) selectInk(normalized);
          else setInk(originalInk.current);
          setDraft(text);
        }} />
      <StampPalette palette={palette} ink={ink} choose={selectInk} />
    </div>
  </section>;
}
