import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { ChevronLeft, ChevronRight, Columns2, GitCompareArrows, Layers, X } from "lucide-react";
import { computeFrameDiff, previousFrameIndex } from "../core/timeline/frameDiff";
import type { Pixels } from "../core/types";
import type { DocTab } from "../core/workspace";
import type { HistorySnapshot } from "../core/history";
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
      title={label("画面对比", "Compare artwork")}>
        <header className="pp-vdiff-head">
          <div className="pp-vdiff-title">
            <Columns2 size={15} aria-hidden="true" />
            <strong>{label("画面对比", "Compare artwork")}</strong>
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

function frameTitle(index: number) {
  return index < 0 ? "—" : label(`第 ${index + 1} 帧`, `Frame ${index + 1}`);
}

function padSnapshot(snapshot: HistorySnapshot, width: number, height: number) {
  if (snapshot.width === width && snapshot.height === height) return snapshot.pixels;
  const result = new Uint8ClampedArray(width * height * 4);
  const stride = snapshot.width * 4;
  for (let y = 0; y < snapshot.height; y++) {
    result.set(snapshot.pixels.subarray(y * stride, (y + 1) * stride), y * width * 4);
  }
  return result;
}

type Source = { id: string; name: string; snapshot?: HistorySnapshot };

export default function CompareArtwork({ tab, review, showAgent, variant, onClose }: {
  tab: DocTab; review?: AgentReview; showAgent?: boolean; variant: string | null; onClose: () => void;
}) {
  const { doc, activeFrame: index, manualBaseline, savedDoc, historySnapshots } = tab;
  const sources: Source[] = [];
  if (manualBaseline) sources.push({ id: "manual", name: label("手动基准", "Pinned frame"), snapshot: manualBaseline });
  if (savedDoc) sources.push({ id: "saved", name: label("上次保存", "Last saved") });
  const previous = previousFrameIndex(index, doc.frames.length);
  if (previous >= 0) sources.push({ id: "previous", name: index ? label("上一帧", "Previous frame")
    : label("循环上一帧", "Previous frame (loop)") });
  if (review) sources.push({ id: "agent", name: label("Agent 作画前后", "Agent edit") });
  historySnapshots.forEach((snapshot, i) => {
    if (snapshot) sources.push({ id: "snapshot" + i, name: label(`历史快照 ${i + 1}`, `Snapshot ${i + 1}`), snapshot });
  });
  sources.push({ id: "blank", name: label("空白画布", "Blank canvas") });
  const [sourceId, setSourceId] = useState(showAgent ? "agent" : sources[0].id);
  const source = sources.find(item => item.id === sourceId) ?? sources[0];
  const { id, name, snapshot } = source;
  const agent = id === "agent" ? review : undefined;
  const pairs = useMemo(() => agent ? pairFrames(agent.before, agent.after) : [], [agent]);
  const [selected, setSelected] = useState<{ review: AgentReview; index: number }>();
  const cursor = useMemo(() => !agent ? 0 : selected?.review === agent ? selected.index : firstReviewFrame(agent, pairs),
    [agent, pairs, selected]);
  const pair = pairs[cursor];
  const leftDoc = agent?.before ?? (id === "saved" ? savedDoc! : doc);
  const rightDoc = agent?.after ?? doc;
  const leftIndex = pair ? pair.before : id === "previous" ? previous : id === "saved"
    ? leftDoc.frames.findIndex(f => f.id === doc.frames[index].id) : snapshot?.frameIndex ?? -1;
  const rightIndex = pair?.after ?? index;
  const w = snapshot?.width ?? leftDoc.width, h = snapshot?.height ?? leftDoc.height;
  const width = Math.max(w, rightDoc.width), height = Math.max(h, rightDoc.height);
  const left = useMemo(() => snapshot ? padSnapshot(snapshot, width, height) :
    reviewPixels(leftDoc, leftIndex, width, height, variant), [snapshot, leftDoc, leftIndex, width, height, variant]);
  const right = useMemo(() => reviewPixels(rightDoc, rightIndex, width, height, variant),
    [rightDoc, rightIndex, width, height, variant]);
  const before = (agent ? label("作画前", "Before") : name) + (id === "blank" ? "" : " · " + frameTitle(leftIndex));
  const after = (agent ? label("作画后", "After") : label("当前", "Current")) + " · " + frameTitle(rightIndex);
  const details = [
    leftIndex < 0 && id !== "blank" ? label("新增帧", "New frame") : rightIndex < 0 ? label("删除帧", "Deleted frame") : "",
    w !== rightDoc.width || h !== rightDoc.height ? label("左上角对齐", "Top-left aligned") : "",
    snapshot || agent ? label("保留至关闭标签", "Until tab closes") : "",
    agent ? agent.name : "",
  ].filter(Boolean).join(" · ");

  return <VisualDiffOverlay open width={width} height={height} beforePixels={left} afterPixels={right}
    beforeLabel={before} afterLabel={after} onClose={onClose}
    frameControls={<div className="pp-agent-compare">
      <select aria-label={label("对比来源", "Comparison source")}
        title={snapshot || agent ? label("保留至关闭该标签", "Kept until the tab closes") : name} value={id} onChange={e => setSourceId(e.target.value)}>
        {sources.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
      <strong title={[before, after, details].filter(Boolean).join(" · ")}>
        {id === "blank" ? after : frameTitle(leftIndex) + " → " + frameTitle(rightIndex)}
        {details && <span> · {details}</span>}
      </strong>
      {agent && <>
        <button type="button" className="pp-icon" disabled={!cursor} onClick={() => setSelected({ review: agent, index: cursor - 1 })}
          aria-label={label("上一帧", "Previous frame")}><ChevronLeft size={15} /></button>
        <select value={cursor} aria-label={label("选择对比帧", "Compare frame")}
          onChange={e => setSelected({ review: agent, index: Number(e.target.value) })}>
          {pairs.map((item, i) => <option key={item.id} value={i}>{frameTitle(item.after < 0 ? item.before : item.after)}
            {item.before < 0 ? " +" : item.after < 0 ? " −" : ""}</option>)}
        </select>
        <button type="button" className="pp-icon" disabled={cursor + 1 === pairs.length} onClick={() => setSelected({ review: agent, index: cursor + 1 })}
          aria-label={label("下一帧", "Next frame")}><ChevronRight size={15} /></button>
      </>}
    </div>} />;
}
