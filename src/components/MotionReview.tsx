import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { Artwork } from "../Artwork";
import { compositeFrame } from "../core/compositor";
import { createPlaybackPlan, startPlayback } from "../core/timeline/playback";
import type { PixelDocument } from "../core/types";
import { label } from "../ui";
import type { MotionPreview } from "./MotionPanel";
import { SegmentedControl } from "./ui/Controls";
import "./motionReview.css";

export type MotionReviewProps = {
  original: PixelDocument;
  preview: MotionPreview;
  variant: string | null;
  back(): void;
  apply(): void;
};

export function MotionReview({ original, preview, variant, back, apply }: MotionReviewProps) {
  const { doc, frameIndex, request } = preview;
  const sourceId = request.kind === "secondary" ? request.options.layerId : request.layerId;
  const sourceName = original.layers.find(layer => layer.id === sourceId)?.name;
  const outputName = doc.layers[doc.activeLayer].name;
  const { from, to } = request.kind === "secondary" ? request.options.range
    : request.kind === "smear" ? { from: request.to, to: request.to } : { from: 0, to: doc.frames.length - 1 };
  const [view, setView] = useState<"before" | "after">("after");
  const [frame, setFrame] = useState(frameIndex);
  const reduced = useMemo(() => window.matchMedia("(prefers-reduced-motion: reduce)"), []);
  const [playing, setPlaying] = useState<"auto" | "manual" | false>(() =>
    from < to && !reduced.matches && !(request.kind === "secondary" && request.options.effect.kind === "hitShake")
      ? "auto" : false);
  const step = useRef(frameIndex - from);
  const plan = useMemo(() => createPlaybackPlan(doc.frames, { from, to, loop: true, direction: "forward" }), [doc.frames, from, to]);
  useEffect(() => {
    if (playing !== "auto") return;
    const stopPreview = () => { if (reduced.matches) setPlaying(false); };
    stopPreview();
    reduced.addEventListener("change", stopPreview);
    return () => reduced.removeEventListener("change", stopPreview);
  }, [reduced, playing]);
  useEffect(() => {
    if (!playing) return;
    return startPlayback(plan, {
      startStep: step.current,
      onFrame(index, cursor) { step.current = cursor; setFrame(index); },
    });
  }, [playing, plan]);
  function seek(index: number) {
    setPlaying(false);
    step.current = index - from;
    setFrame(index);
  }
  const pixels = useMemo(() => compositeFrame(view === "after" ? doc : original, frame, { forExport: true, variantId: variant }),
    [doc, original, frame, variant, view]);
  const playbackLabel = playing ? label("暂停", "Pause") : label("播放", "Play");
  return <div className="dialog-form">
    <div className="motion-review-summary">
      <span title={sourceName}>{sourceName}</span><span>→</span><strong title={outputName}>{outputName}</strong>
      <span className="mono">{from === to ? `#${to + 1}` : `#${from + 1}–#${to + 1}`}</span>
    </div>
    <SegmentedControl size="sm" fullWidth value={view} onChange={setView} ariaLabel={label("预览画面", "Preview image")}
      options={[{ value: "before", label: label("原稿", "Original") }, { value: "after", label: label("应用后", "After") }]} />
    <div className="motion-review-art checker checker-slate">
      <Artwork pixels={pixels} width={doc.width} height={doc.height} label={label(`第 ${frame + 1} 帧`, `Frame ${frame + 1}`)} />
    </div>
    {from !== to && <div className="motion-review-player">
      <button type="button" className="pp-icon" aria-label={playbackLabel} onClick={() => setPlaying(playing ? false : "manual")}>
        {playing ? <Pause /> : <Play />}
      </button>
      <button type="button" className="pp-icon" aria-label={label("上一帧", "Previous frame")}
        onClick={() => seek(frame === from ? to : frame - 1)}><ChevronLeft /></button>
      <input type="range" min={from + 1} max={to + 1} value={frame + 1}
        aria-label={label("预览帧", "Preview frame")} onChange={event => seek(event.currentTarget.valueAsNumber - 1)} />
      <button type="button" className="pp-icon" aria-label={label("下一帧", "Next frame")}
        onClick={() => seek(frame === to ? from : frame + 1)}><ChevronRight /></button>
      <span className="mono">#{frame + 1} · {doc.frames[frame].durationMs} ms</span>
    </div>}
    <div className="dialog-footer">
      <button type="button" autoFocus className="secondary" onClick={back}>{label("返回", "Back")}</button>
      <button type="button" className="primary" onClick={apply}>{label("应用", "Apply")}</button>
    </div>
  </div>;
}
