import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Columns2, GitCompareArrows, Layers, X } from "lucide-react";
import { computeFrameDiff } from "../core/timeline/frameDiff";
import type { Pixels } from "../core/types";
import { label } from "../ui";
import { SegmentedControl } from "./ui/Controls";

export type VisualDiffMode = "wipe" | "diff" | "blend";

export type VisualDiffOverlayProps = {
  open: boolean;
  width: number;
  height: number;
  beforeLabel: string;
  afterLabel: string;
  beforePixels: Pixels;
  afterPixels: Pixels;
  onClose: () => void;
};

function drawRgbaToCanvas(canvas: HTMLCanvasElement | null, pixels: Pixels, width: number, height: number) {
  if (!canvas || pixels.length !== width * height * 4) return;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
}

/**
 * Interactive Visual Diff modal allowing pixel artists to inspect Before vs After
 * via a draggable vertical Wipe Curtain, Pixel Diff Highlight, or Blend overlay.
 */
export function VisualDiffOverlay({
  open,
  width,
  height,
  beforeLabel,
  afterLabel,
  beforePixels,
  afterPixels,
  onClose,
}: VisualDiffOverlayProps) {
  const [mode, setMode] = useState<VisualDiffMode>("wipe");
  const [split, setSplit] = useState(50);
  const [blendAlpha, setBlendAlpha] = useState(50);
  const stageRef = useRef<HTMLDivElement>(null);
  const beforeRef = useRef<HTMLCanvasElement>(null);
  const afterRef = useRef<HTMLCanvasElement>(null);
  const diffRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);

  const diff = useMemo(
    () => (open && beforePixels.length === afterPixels.length
      ? computeFrameDiff(afterPixels, beforePixels, width, height)
      : null),
    [open, beforePixels, afterPixels, width, height],
  );

  useEffect(() => {
    if (!open) return;
    drawRgbaToCanvas(beforeRef.current, beforePixels, width, height);
    drawRgbaToCanvas(afterRef.current, afterPixels, width, height);
    if (diff) drawRgbaToCanvas(diffRef.current, diff.overlay, width, height);
  }, [open, beforePixels, afterPixels, width, height, diff, mode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const totalPixels = Math.max(1, width * height);
  const changedCount = diff?.changedCount ?? 0;
  const changedPct = ((changedCount / totalPixels) * 100).toFixed(1);

  function updateSplitFromClientX(clientX: number) {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplit(Math.max(0, Math.min(100, Number(pct.toFixed(1)))));
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (mode !== "wipe") return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    updateSplitFromClientX(event.clientX);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current || mode !== "wipe") return;
    updateSplitFromClientX(event.clientX);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  return (
    <div className="pp-vdiff-backdrop" role="dialog" aria-modal="true" aria-label={label("卷帘视觉对比", "Visual diff compare")}>
      <div className="pp-vdiff-card">
        <header className="pp-vdiff-head">
          <div className="pp-vdiff-title">
            <Columns2 size={15} aria-hidden="true" />
            <strong>{label("卷帘视觉对比", "Visual Diff Compare")}</strong>
            <span className="pp-vdiff-stat mono">
              {changedCount
                ? label(`变更 ${changedCount} px (${changedPct}%)`, `${changedCount} px changed (${changedPct}%)`)
                : label("像素完全一致", "Identical pixels")}
            </span>
          </div>
          <SegmentedControl
            size="xs"
            ariaLabel={label("对比模式", "Compare mode")}
            value={mode}
            options={[
              { value: "wipe", label: label("卷帘对比", "Wipe"), icon: <Columns2 size={12} /> },
              { value: "diff", label: label("像素差分", "Diff"), icon: <GitCompareArrows size={12} /> },
              { value: "blend", label: label("叠印混合", "Blend"), icon: <Layers size={12} /> },
            ]}
            onChange={(m) => setMode(m as VisualDiffMode)}
          />
          <button type="button" className="icon-button" aria-label={label("关闭", "Close")} onClick={onClose}>
            <X size={15} />
          </button>
        </header>

        <div
          ref={stageRef}
          className={"pp-vdiff-stage checker checker-slate" + (mode === "wipe" ? " is-wipe" : "")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          <div className="pp-vdiff-canvas-wrap" style={{ aspectRatio: `${width} / ${height}` }}>
            {mode === "diff" ? (
              <canvas ref={diffRef} className="pp-vdiff-canvas" />
            ) : (
              <>
                <canvas ref={afterRef} className="pp-vdiff-canvas" />
                <canvas
                  ref={beforeRef}
                  className="pp-vdiff-canvas is-before"
                  style={mode === "wipe"
                    ? { clipPath: `inset(0 ${100 - split}% 0 0)` }
                    : { opacity: blendAlpha / 100 }}
                />
              </>
            )}
          </div>
          {mode === "wipe" && (
            <>
              <div className="pp-vdiff-divider" style={{ left: `${split}%` }} aria-hidden="true">
                <span className="pp-vdiff-handle" />
              </div>
              <span className="pp-vdiff-tag is-left">{beforeLabel}</span>
              <span className="pp-vdiff-tag is-right">{afterLabel}</span>
            </>
          )}
          {mode === "diff" && (
            <div className="pp-vdiff-legend">
              <span><i style={{ background: "#38e8ff" }} />{label("新增 / 改动", "Added / Changed")}</span>
              <span><i style={{ background: "#f4485c" }} />{label("移除像素", "Removed")}</span>
            </div>
          )}
        </div>

        <footer className="pp-vdiff-foot">
          {mode === "wipe" ? (
            <label className="pp-vdiff-slider">
              <span>{label("卷帘位置", "Wipe position")}</span>
              <input type="range" min={0} max={100} value={Math.round(split)} onChange={(e) => setSplit(Number(e.currentTarget.value))} />
              <span className="mono">{Math.round(split)}%</span>
            </label>
          ) : mode === "blend" ? (
            <label className="pp-vdiff-slider">
              <span>{label("修改前透明度", "Before opacity")}</span>
              <input type="range" min={0} max={100} value={blendAlpha} onChange={(e) => setBlendAlpha(Number(e.currentTarget.value))} />
              <span className="mono">{blendAlpha}%</span>
            </label>
          ) : (
            <span className="pp-vdiff-hint">
              {label("青色高亮新增或改色像素，珊瑚红标出移除像素，未变化像素低亮显示。", "Cyan marks added/changed pixels, coral marks removed pixels, unchanged pixels are dimmed.")}
            </span>
          )}
          <button type="button" className="secondary" onClick={onClose}>{label("关闭", "Close")}</button>
        </footer>
      </div>
    </div>
  );
}

export default VisualDiffOverlay;
