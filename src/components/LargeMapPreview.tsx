import { useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Map as MapIcon, Minus, Plus } from "lucide-react";
import { toUserMessage } from "../core/errorMessages";
import { mapViewportBounds, tryMapViewportTiles } from "../core/tiles/mapViewport";
import { MAX_EDITABLE_MAP_SIDE } from "../core/types";
import type { PixelDocument } from "../core/types";
import { Dialog, label } from "../ui";
import "./largeMapPreview.css";

/** Keep the full-resolution document outside editor tools that require a full RGBA buffer. */
export default function LargeMapPreview({ doc, close }: { doc: PixelDocument; close: () => void }) {
  const [frame, setFrame] = useState(doc.activeFrame);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState("");
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const center = useRef<{ x: number; y: number } | null>(null);
  const drag = useRef<{ x: number; y: number; id: number } | null>(null);
  function scale(value: number) {
    const el = stage.current!;
    center.current = { x: (el.scrollLeft + el.clientWidth / 2) / zoom, y: (el.scrollTop + el.clientHeight / 2) / zoom };
    setZoom(value);
  }
  useLayoutEffect(() => {
    const area = stage.current!, output = canvas.current!;
    if (center.current) {
      area.scrollLeft = center.current.x * zoom - area.clientWidth / 2;
      area.scrollTop = center.current.y * zoom - area.clientHeight / 2;
      center.current = null;
    }
    let pending = 0, generation = 0, disposed = false;
    function render(ticket: number) {
      if (disposed || ticket !== generation) return;
      const bounds = mapViewportBounds(doc, area.scrollLeft, area.scrollTop, area.clientWidth, area.clientHeight, zoom);
      if (!bounds.w || !bounds.h) return;
      output.width = bounds.w;
      output.height = bounds.h;
      Object.assign(output.style, { left: bounds.x * zoom + "px", top: bounds.y * zoom + "px",
        width: bounds.w * zoom + "px", height: bounds.h * zoom + "px" });
      const ctx = output.getContext("2d");
      if (!ctx) { setError(label("无法创建预览画布。", "Could not create the preview canvas.")); return; }
      const tiles = tryMapViewportTiles(doc, frame, bounds);
      const failed = (reason: unknown) => {
        ctx.clearRect(0, 0, output.width, output.height);
        setError(toUserMessage(reason));
      };
      const advance = () => {
        if (disposed || ticket !== generation) return;
        try {
          const deadline = performance.now() + 5;
          do {
            const tile = tiles.next();
            if (tile.done) {
              if (!tile.value.ok) failed(tile.value.error);
              return;
            }
            const { x, y, w, h, pixels } = tile.value;
            ctx.putImageData(new ImageData(pixels, w, h), x, y);
          } while (performance.now() < deadline);
          pending = requestAnimationFrame(advance);
        } catch (reason) {
          failed(reason);
        }
      };
      setError("");
      advance();
    }
    function schedule() {
      if (disposed) return;
      cancelAnimationFrame(pending);
      const ticket = ++generation;
      pending = requestAnimationFrame(() => render(ticket));
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(area);
    area.addEventListener("scroll", schedule);
    schedule();
    return () => {
      disposed = true;
      cancelAnimationFrame(pending);
      observer.disconnect();
      area.removeEventListener("scroll", schedule);
    };
  }, [doc, frame, zoom]);
  return <Dialog className="large-map-preview" icon={MapIcon} title={label("大地图只读预览", "Large map · Read-only preview")} close={close}>
    <div className="map-preview-tools">
      <strong title={doc.name}>{doc.name}</strong>
      <span>{doc.width} × {doc.height}</span>
      {doc.frames.length > 1 && <>
        <button className="pp-icon" aria-label={label("上一帧", "Previous frame")} disabled={!frame}
          onClick={() => setFrame(frame - 1)}><ChevronLeft /></button>
        <span>{frame + 1} / {doc.frames.length}</span>
        <button className="pp-icon" aria-label={label("下一帧", "Next frame")} disabled={frame + 1 === doc.frames.length}
          onClick={() => setFrame(frame + 1)}><ChevronRight /></button>
      </>}
      <button className="pp-icon" aria-label={label("缩小", "Zoom out")} disabled={zoom <= .5} onClick={() => scale(zoom / 2)}><Minus /></button>
      <span>{zoom * 100}%</span>
      <button className="pp-icon" aria-label={label("放大", "Zoom in")} disabled={zoom >= 8} onClick={() => scale(zoom * 2)}><Plus /></button>
    </div>
    <div className="map-preview-stage checker checker-slate" ref={stage} tabIndex={0} role="region"
      aria-label={label("地图视口", "Map viewport")} title={label("拖动平移", "Drag to pan")}
      onPointerDown={e => {
        if (e.button !== 0 || e.target === e.currentTarget) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x:e.clientX + e.currentTarget.scrollLeft, y:e.clientY + e.currentTarget.scrollTop, id:e.pointerId };
      }}
      onPointerMove={e => {
        if (drag.current?.id !== e.pointerId) return;
        e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY);
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <div style={{ width: doc.width * zoom, height: doc.height * zoom, position: "relative" }}>
        <canvas ref={canvas} />
      </div>
    </div>
    {error && <p className="field-error" role="alert">{error}</p>}
    <div className="dialog-footer">
      <small>{label(`地图边长超过 ${MAX_EDITABLE_MAP_SIDE} px，无法编辑。`, `Maps wider or taller than ${MAX_EDITABLE_MAP_SIDE} px are read-only.`)}</small>
      <button className="secondary" onClick={close}>{label("关闭", "Close")}</button>
    </div>
  </Dialog>;
}
