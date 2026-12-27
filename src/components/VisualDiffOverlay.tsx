import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { ChevronLeft, ChevronRight, Columns2, GitCompareArrows, Layers, X } from "lucide-react";
import { computeFrameDiff } from "../core/timeline/frameDiff";
import type { Pixels } from "../core/types";
import { Dialog, label } from "../ui";
import { firstReviewFrame, pairFrames, reviewPixels } from "../core/agentCompare";
import type { AgentReview } from "../core/agentCompare";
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
  frameControls?: React.ReactNode;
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
  frameControls,
  onClose,
}: VisualDiffOverlayProps) {
  const [mode, setMode] = useState<VisualDiffMode>("wipe");
  const [split, setSplit] = useState(50);
  const [blendAlpha, setBlendAlpha] = useState(50);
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

  if (!open) return null;

  const totalPixels = Math.max(1, width * height);
  const changedCount = diff?.changedCount ?? 0;
  const changedPct = ((changedCount / totalPixels) * 100).toFixed(1);

  function updateSplitFromClientX(clientX: number) {
    const rect = afterRef.current?.getBoundingClientRect();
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
    <Dialog className="pp-vdiff-card" close={onClose} heading={false}
      title={frameControls ? label("Agent 作画前后对比", "Compare Agent edits") : label("卷帘视觉对比", "Visual diff compare")}>
        <header className="pp-vdiff-head">
          <div className="pp-vdiff-title">
            <Columns2 size={15} aria-hidden="true" />
            <strong>{frameControls ? label("Agent 作画前后对比", "Compare Agent edits") : label("卷帘视觉对比", "Visual Diff Compare")}</strong>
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

        {frameControls}
        <div
          className={"pp-vdiff-stage checker checker-slate" + (mode === "wipe" ? " is-wipe" : "")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <div className="pp-vdiff-canvas-wrap" style={{ aspectRatio: `${width} / ${height}`, width: `min(85cqw, ${82 * width / height}cqh)` }}>
            {mode === "diff" ? (
              <canvas ref={diffRef} className="pp-vdiff-canvas" />
            ) : (
              <>
                <canvas ref={afterRef} className="pp-vdiff-canvas"
                  style={mode === "wipe" ? { clipPath: `inset(0 0 0 ${split}%)` } : undefined} />
                <canvas
                  ref={beforeRef}
                  className="pp-vdiff-canvas is-before"
                  style={mode === "wipe"
                    ? { clipPath: `inset(0 ${100 - split}% 0 0)` }
                    : { opacity: blendAlpha / 100 }}
                />
              </>
            )}
            {mode === "wipe" && <div className="pp-vdiff-divider" style={{ left: `${split}%` }} aria-hidden="true">
              <span className="pp-vdiff-handle" />
            </div>}
          </div>
          {mode === "wipe" && (
            <>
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
    </Dialog>
  );
}

export function AgentCompare({ review, variant, onClose }: {
  review: AgentReview; variant: string | null; onClose: () => void;
}) {
  const { before, after, name } = review;
  const pairs = useMemo(() => pairFrames(before, after), [before, after]);
  const [selected, setSelected] = useState<{ review: AgentReview; index: number }>();
  const cursor = useMemo(() => selected?.review === review ? selected.index : firstReviewFrame(review, pairs),
    [review, pairs, selected]);
  const setCursor = (index: number) => setSelected({ review, index });
  const pair = pairs[cursor];
  const width = Math.max(before.width, after.width), height = Math.max(before.height, after.height);
  const left = useMemo(() => reviewPixels(before, pair.before, width, height, variant), [before, pair, width, height, variant]);
  const right = useMemo(() => reviewPixels(after, pair.after, width, height, variant), [after, pair, width, height, variant]);
  const title = (i: number) => i < 0 ? "—" : label(`第 ${i + 1} 帧`, `Frame ${i + 1}`);
  return <VisualDiffOverlay open width={width} height={height} beforePixels={left} afterPixels={right} onClose={onClose}
    beforeLabel={label("作画前 · ", "Before · ") + title(pair.before)}
    afterLabel={label("作画后 · ", "After · ") + title(pair.after)}
    frameControls={<div className="pp-agent-compare">
      <strong title={name}>{name}</strong>
      <span>{pair.before < 0 ? label("新增帧", "New frame") : pair.after < 0 ? label("删除帧", "Removed frame")
        : before.width !== after.width || before.height !== after.height ? label("左上角对齐", "Top-left aligned")
        : label("最近一次作画", "Last Agent edit")}</span>
      <button type="button" className="pp-icon" disabled={!cursor} onClick={() => setCursor(cursor - 1)} aria-label={label("上一帧", "Previous frame")}><ChevronLeft size={15} /></button>
      <select value={cursor} aria-label={label("选择对比帧", "Compare frame")} onChange={e => setCursor(Number(e.target.value))}>
        {pairs.map((item, i) => <option key={item.id} value={i}>{title(item.after < 0 ? item.before : item.after)}
          {item.before < 0 ? " +" : item.after < 0 ? " −" : ""}</option>)}
      </select>
      <button type="button" className="pp-icon" disabled={cursor + 1 === pairs.length} onClick={() => setCursor(cursor + 1)} aria-label={label("下一帧", "Next frame")}><ChevronRight size={15} /></button>
    </div>} />;
}

export default VisualDiffOverlay;
