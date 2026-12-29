import { useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { Contrast, Crosshair, Eye, Sun, X } from "lucide-react";
import { SegmentedControl, VisualSelect } from "./ui/Controls";
import type { Locale } from "../core/settings";
import type { PixelDocument, Pixels, Point } from "../core/types";
import type { AgentDrawing } from "../core/agentDrawing";
import { useAgentFrame } from "./AgentDrawing";
import { useViewportFocus } from "./useViewportFocus";
import type { SplitView } from "../core/workspace";
import { canPreviewLighting, lightingSizeLimit } from "../core/pbr/lightingView";
import "./panels.css";

type DisplayMode = "normal" | "value" | "pbr";
type PanDrag = { pointerId: number; start: Point; origin: Point; current: Point };

export type SplitViewportProps = {
  pixels: Pixels | null;
  live?: { job: AgentDrawing; doc: PixelDocument; frame: number; variant: string | null };
  width: number;
  height: number;
  pbrPixels?: Pixels | null;
  /** Increment when updating a supplied pixel buffer in place. */
  pixelRevision?: number;
  view: SplitView;
  space?: boolean;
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
  pixels, width, height, pbrPixels, pixelRevision, live, view, space, onViewChange, locale = "zh-CN",
}: SplitViewportProps) {
  const english = locale === "en-US";
  const area = useRef<HTMLDivElement>(null);
  const [keyboardFocus, setKeyboardFocus] = useViewportFocus(area, view.enabled);
  const canvas = useRef<HTMLCanvasElement>(null);
  const grayscale = useRef<ImageData | null>(null);
  const panDrag = useRef<PanDrag | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [panning, setPanning] = useState(false);
  const { zoom, pan } = view.viewport;
  const canLight = canPreviewLighting(width, height);
  const mode: DisplayMode = view.lightingPreview && canLight ? "pbr" : view.valueCheck ? "value" : "normal";
  const validSize = Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
  const lit = validSize && pbrPixels?.length === width * height * 4 ? pbrPixels : null;
  const ink = useAgentFrame(live?.job, live?.doc ?? null, live?.frame ?? 0, live?.variant ?? null);
  const source = mode === "pbr" && lit ? lit : ink?.pixels ?? pixels;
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
    drag.current = {
      x: drag.origin.x + event.clientX - drag.start.x,
      y: drag.origin.y + event.clientY - drag.start.y,
    };
    movePan(drag.current);
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    const drag = panDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    panDrag.current = null;
    if ((event.type === "pointerup" || event.type === "pointermove") &&
      (event.pointerType !== "mouse" || event.button === 0)) moveToPointer(event, drag);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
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
      <SegmentedControl
        size="xs"
        ariaLabel={english ? "Auxiliary zoom" : "辅助视口缩放"}
        value={zoom === null ? "fit" : String(zoom)}
        options={ZOOM_LEVELS.map((level) => ({
          value: level === null ? "fit" : String(level),
          label: level === null ? (english ? "Fit" : "适应") : `${level}×`,
        }))}
        onChange={(val) => {
          const level = val === "fit" ? null : (Number(val) as 1 | 2 | 4);
          onViewChange({ ...view, viewport: { zoom: level, pan: level === null ? ORIGIN : pan } });
        }}
      />
      <VisualSelect
        size="xs"
        align="right"
        className="pp-split-mode"
        ariaLabel={english ? "Auxiliary view mode" : "辅助视口检视模式"}
        value={mode}
        options={[
          { value: "normal", label: english ? "Normal" : "正常", icon: <Eye size={13} /> },
          { value: "value", label: english ? "Grayscale" : "灰度明度", icon: <Contrast size={13} /> },
          { value: "pbr", label: english ? "PBR lighting" : "PBR 打光", icon: <Sun size={13} />,
            disabled: !canLight, description: canLight ? undefined : lightingSizeLimit(english) },
        ]}
        onChange={(next) => onViewChange({ ...view, valueCheck: next === "value", lightingPreview: next === "pbr" })}
      />
      <button type="button" className="pp-icon" onClick={() => movePan(ORIGIN)} data-tip={centerLabel} aria-label={centerLabel}>
        <Crosshair aria-hidden="true" />
      </button>
      <button type="button" className="pp-icon" onClick={close} data-tip={closeLabel} aria-label={closeLabel}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div ref={area} className="pp-split-area" data-panning={panning} role="group" tabIndex={0}
      data-keyboard-focus={keyboardFocus && !space && !panning || undefined}
      aria-label={english ? "Auxiliary canvas, arrow keys to pan" : "辅助画布，方向键平移"}
      onPointerDown={(event) => {
        if (event.button !== 0 || panDrag.current) return;
        const element = event.currentTarget;
        element.focus({ preventScroll: true });
        setKeyboardFocus(false);
        element.setPointerCapture(event.pointerId);
        panDrag.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: pan, current: pan };
        setPanning(true);
      }}
      onPointerMove={(event) => {
        const drag = panDrag.current;
        if (drag?.pointerId !== event.pointerId) return;
        if (event.pointerType === "mouse" && !(event.buttons & 1)) endPan(event);
        else moveToPointer(event, drag);
      }}
      onPointerUp={endPan} onPointerCancel={endPan} onLostPointerCapture={endPan}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const direction = PAN_KEYS[event.key];
        if (!direction) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 64 : 16;
        const shift = (p: Point) => ({ x: p.x + direction.x * step, y: p.y + direction.y * step });
        const drag = panDrag.current;
        if (drag) {
          drag.origin = shift(drag.origin);
          drag.current = shift(drag.current);
        } else setKeyboardFocus(true);
        movePan(drag?.current ?? shift(pan));
      }}>
      {validSize && <canvas ref={canvas} className="pp-split-canvas checker checker-slate" width={width} height={height}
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
