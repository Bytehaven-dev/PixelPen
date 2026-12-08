import { useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { Crosshair, X } from "lucide-react";
import type { Locale } from "../core/settings";
import type { Pixels, Point } from "../core/types";
import type { SplitView } from "../core/workspace";
import "./panels.css";

type DisplayMode = "normal" | "value" | "pbr";
type PanDrag = { pointerId: number; start: Point; origin: Point };

export type SplitViewportProps = {
  pixels: Pixels | null;
  width: number;
  height: number;
  pbrPixels?: Pixels | null;
  /** Increment when updating a supplied pixel buffer in place. */
  pixelRevision?: number;
  view: SplitView;
  onViewChange: (view: SplitView) => void;
  locale?: Locale;
};

const ZOOM_LEVELS = [1, 2, 4, null] as const;
const ORIGIN = { x: 0, y: 0 };
const PAN_KEYS: Partial<Record<string, Point>> = {
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
};

export function SplitViewport({
  pixels, width, height, pbrPixels, pixelRevision, view, onViewChange, locale = "zh-CN",
}: SplitViewportProps) {
  const english = locale === "en-US";
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const grayscale = useRef<ImageData | null>(null);
  const panDrag = useRef<PanDrag | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [panning, setPanning] = useState(false);
  const { zoom, pan } = view.viewport;
  const mode: DisplayMode = view.lightingPreview ? "pbr" : view.valueCheck ? "value" : "normal";
  const validSize = Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
  const lit = validSize && pbrPixels?.length === width * height * 4 ? pbrPixels : null;
  const source = mode === "pbr" && lit ? lit : pixels;
  const fit = validSize ? Math.max(0, Math.min((size.width - 12) / width, (size.height - 12) / height)) : 0;
  const scale = zoom ?? fit;

  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setSize((current) => current.width === width && current.height === height ? current : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view.enabled]);

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context || mode !== "value") grayscale.current = null;
    if (!context) return;
    if (!source || source.length !== width * height * 4) {
      context.clearRect(0, 0, width, height);
      return;
    }
    if (mode !== "value") {
      context.putImageData(new ImageData(source, width, height), 0, 0);
      return;
    }
    let image = grayscale.current;
    if (!image || image.width !== width || image.height !== height) {
      image = context.createImageData(width, height);
      grayscale.current = image;
    }
    const data = image.data;
    for (let i = 0; i < source.length; i += 4) {
      const luma = Math.round((2126 * source[i] + 7152 * source[i + 1] + 722 * source[i + 2]) / 10000);
      data[i] = data[i + 1] = data[i + 2] = luma;
      data[i + 3] = source[i + 3];
    }
    context.putImageData(image, 0, 0);
  }, [source, height, width, mode, pixelRevision, view.enabled]);

  function movePan(nextPan: Point) {
    onViewChange({ ...view, viewport: { zoom, pan: nextPan } });
  }

  function moveToPointer(event: PointerEvent<HTMLDivElement>, drag: PanDrag) {
    movePan({
      x: drag.origin.x + event.clientX - drag.start.x,
      y: drag.origin.y + event.clientY - drag.start.y,
    });
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    const drag = panDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    panDrag.current = null;
    if (event.type === "pointerup") moveToPointer(event, drag);
    setPanning(false);
  }

  function close() {
    panDrag.current = null;
    setPanning(false);
    onViewChange({ ...view, enabled: false });
  }

  if (!view.enabled) return null;
  const label = english ? "Auxiliary viewport" : "辅助视口";
  const centerLabel = english ? "Center viewport" : "视口居中";
  const closeLabel = english ? "Close split view" : "关闭分屏";

  return <section className="pp-split" aria-label={label} onKeyDown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <header className="pp-split-toolbar">
      <div className="pp-zoom" role="group" aria-label={english ? "Auxiliary zoom" : "辅助视口缩放"}>
        {ZOOM_LEVELS.map((level) => <button type="button" key={level ?? "fit"} aria-pressed={zoom === level}
          onClick={() => onViewChange({ ...view, viewport: { zoom: level, pan: level === null ? ORIGIN : pan } })}>
          {level === null ? (english ? "Fit" : "适应") : `${level}×`}
        </button>)}
      </div>
      <select className="pp-split-mode" aria-label={english ? "Auxiliary view mode" : "辅助视口检视模式"} value={mode}
        onChange={(event) => onViewChange({ ...view,
          valueCheck: event.currentTarget.value === "value", lightingPreview: event.currentTarget.value === "pbr",
        })}>
        <option value="normal">{english ? "Normal" : "正常"}</option>
        <option value="value">{english ? "Grayscale" : "灰度明度"}</option>
        <option value="pbr">{english ? "PBR lighting" : "PBR 打光"}</option>
      </select>
      <button type="button" className="pp-icon" onClick={() => movePan(ORIGIN)} title={centerLabel} aria-label={centerLabel}>
        <Crosshair aria-hidden="true" />
      </button>
      <button type="button" className="pp-icon" onClick={close} title={closeLabel} aria-label={closeLabel}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div ref={area} className="pp-split-area" data-panning={panning} role="group" tabIndex={0}
      aria-label={english ? "Auxiliary canvas, arrow keys to pan" : "辅助画布，方向键平移"}
      onPointerDown={(event) => {
        if (event.button !== 0 || panDrag.current) return;
        const element = event.currentTarget;
        element.focus({ preventScroll: true });
        element.setPointerCapture(event.pointerId);
        panDrag.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: pan };
        setPanning(true);
      }}
      onPointerMove={(event) => {
        const drag = panDrag.current;
        if (drag?.pointerId === event.pointerId) moveToPointer(event, drag);
      }}
      onPointerUp={endPan} onPointerCancel={endPan} onLostPointerCapture={endPan}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const direction = PAN_KEYS[event.key];
        if (!direction) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 64 : 16;
        movePan({ x: pan.x + direction.x * step, y: pan.y + direction.y * step });
      }}>
      {validSize && <canvas ref={canvas} className="pp-split-canvas checker checker-dark" width={width} height={height}
        aria-label={english ? "Composited frame" : "合成帧"} role="img" style={{
          width: width * scale, height: height * scale,
          left: Math.round((size.width - width * scale) / 2 + pan.x),
          top: Math.round((size.height - height * scale) / 2 + pan.y),
        }} />}
      {mode === "pbr" && !lit && <span className="pp-split-status" role="status">
        {english ? "Lighting preview unavailable" : "暂无光照预览"}
      </span>}
    </div>
  </section>;
}

export default SplitViewport;
