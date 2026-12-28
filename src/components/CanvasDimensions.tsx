import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Lock, Unlock } from "lucide-react";
import { Artwork } from "../Artwork";
import { compositeFrame } from "../core/compositor";
import { croppedFrameCount, frameContentBounds, reframeOffset, validSide } from "../core/canvasSize";
import { MAX_SIDE } from "../core/types";
import type { PixelDocument, Point } from "../core/types";
import { computeScrubValue } from "../core/uiControlMath";
import { label } from "../ui";
import "./canvasDimensions.css";

// Typed dimensions are live drafts. Never coerce a bad value on blur before a destructive submit.
export function PixelInput({ name, axis, value, change, disabled, min = 1, max = MAX_SIDE, pair }: {
  name: string; axis?: string; value: number; change: (n: number) => void;
  disabled?: boolean; min?: number; max?: number;
  pair?: { w: number; h: number; change: (w: number, h: number) => void };
}) {
  const drag = useRef<{ x: number; start: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const original = useRef({ value, w: pair?.w, h: pair?.h });
  const invalid = !Number.isInteger(value) || value < min || value > max;
  useEffect(() => {
    const field = input.current!;
    const wheel = (event: WheelEvent) => {
      if (disabled || document.activeElement !== field || !event.deltaY) return;
      event.preventDefault();
      if (!invalid) change(Math.max(min, Math.min(max, value - Math.sign(event.deltaY) * (event.shiftKey ? 5 : 1))));
    };
    field.addEventListener("wheel", wheel, { passive: false });
    return () => field.removeEventListener("wheel", wheel);
  }, [change, disabled, invalid, max, min, value]);
  return <span className={"pp-scrub pp-pixel-input" + (disabled ? " is-disabled" : "")}>
    {axis && <span className="pp-scrub-handle"
      onPointerDown={e => {
        if (disabled || e.button !== 0 || invalid) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, start: value };
      }}
      onPointerMove={e => {
        const from = drag.current;
        if (!from || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        change(computeScrubValue(from.start, e.clientX - from.x, min, max, 1, e.shiftKey ? 2 : e.altKey ? 14 : 6));
      }}
      onLostPointerCapture={() => { drag.current = null; }}>{axis}</span>}
    <input ref={input} type="number" className="pp-scrub-input mono" aria-label={name} aria-invalid={invalid} required
      min={min} max={max} step={1} disabled={disabled} value={Number.isFinite(value) ? value : ""}
      onFocus={() => { original.current = { value, w: pair?.w, h: pair?.h }; }} onChange={e => change(e.currentTarget.valueAsNumber)}
      onKeyDown={e => {
        const before = original.current;
        if (e.key === "Escape" && Object.is(value, before.value) && Object.is(pair?.w, before.w) && Object.is(pair?.h, before.h)) return;
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          if (e.key === "Escape") {
            // Undo both sides directly. Rounding the inverse ratio can change the other side.
            if (pair && before.w !== undefined && before.h !== undefined) pair.change(before.w, before.h);
            else change(before.value);
          }
          e.currentTarget.blur();
        }
      }} />
    <span className="pp-scrub-unit mono" aria-hidden="true">px</span>
  </span>;
}

export function DimensionPair({ w, h, change, names, fixed, presets }: {
  w: number; h: number; change: (w: number, h: number) => void; names: [string, string];
  fixed?: boolean; presets?: (side: number) => void;
}) {
  const [ratio, setRatio] = useState<number | null>(null);
  const pair = { w, h, change };
  const valid = validSide(w) && validSide(h);
  return <>
    <div className="pp-dim-row">
      <PixelInput axis="W" name={names[0]} value={w} disabled={fixed} pair={pair}
        change={n => change(n, ratio && validSide(n) ? Math.round(n / ratio) : h)} />
      <div className="pp-dim-tools">
        <button type="button" className="pp-dim-btn" aria-label={label("锁定比例", "Lock aspect ratio")}
          data-tip={label("锁定宽高比", "Lock aspect ratio")} aria-pressed={!!ratio} disabled={fixed || (!valid && !ratio)}
          onClick={() => setRatio(ratio ? null : w / h)}>
          {ratio ? <Lock size={12} aria-hidden /> : <Unlock size={12} aria-hidden />}
        </button>
        <button type="button" className="pp-dim-btn" aria-label={label("交换宽高", "Swap width and height")}
          data-tip={label("交换宽高", "Swap width & height")} disabled={fixed || !valid}
          onClick={() => { change(h, w); if (ratio) setRatio(1 / ratio); }}>
          <ArrowLeftRight size={12} aria-hidden />
        </button>
      </div>
      <PixelInput axis="H" name={names[1]} value={h} disabled={fixed} pair={pair}
        change={n => change(ratio && validSide(n) ? Math.round(n * ratio) : w, n)} />
    </div>
    {ratio && !valid && <small className="pp-section-caption">
      {label("锁定比例下最大尺寸", "Maximum at this ratio")} {Math.round(Math.min(1, ratio) * MAX_SIDE)}×{Math.round(Math.min(1, 1 / ratio) * MAX_SIDE)} px
    </small>}
    {presets && <div className="presets" aria-label={label("画布尺寸预设", "Canvas size presets")}>
      {[16, 32, 48, 64, 128].map(n => <button key={n} type="button" aria-pressed={!fixed && n === w && n === h}
        onClick={() => { presets(n); if (ratio) setRatio(1); }}>{n}²</button>)}
    </div>}
  </>;
}

export function ReframePreview({ doc, w, h, anchor }: {
  doc: PixelDocument; w: number; h: number; anchor: Point;
}) {
  const pixels = useMemo(() => compositeFrame(doc, doc.activeFrame), [doc]);
  const shrinking = w < doc.width || h < doc.height;
  const bounds = useMemo(() => shrinking ? frameContentBounds(doc) : [], [doc, shrinking]);
  const offset = reframeOffset(doc, w, h, anchor);
  const count = croppedFrameCount(bounds, w, h, offset);
  const scale = Math.min(138 / Math.max(w, doc.width), 92 / Math.max(h, doc.height));
  return <div className="pp-aspect-card pp-reframe-preview">
    <div className="pp-aspect-stage">
      <div className="checker checker-slate pp-reframe-stage" style={{
        width: Math.max(w, doc.width) * scale, height: Math.max(h, doc.height) * scale,
      }}>
        <Artwork pixels={pixels} width={doc.width} height={doc.height} maxSide={180}
          label={label("当前帧与保留区域", "Current frame and retained area")} style={{
            width: doc.width * scale, height: doc.height * scale,
            left: Math.max(0, offset.x) * scale, top: Math.max(0, offset.y) * scale,
          }} />
        <span className="pp-reframe-outline" style={{
          width: w * scale, height: h * scale, left: Math.max(0, -offset.x) * scale, top: Math.max(0, -offset.y) * scale,
        }} />
      </div>
    </div>
    <div className="pp-aspect-meta mono"><span>{doc.width}×{doc.height}</span> → <span>{w}×{h} px</span></div>
    {shrinking && <small role="status" className={count ? "pp-size-warning" : "pp-section-caption"}>
      {count ? label(`${count} / ${doc.frames.length} 帧将裁掉像素`, `Pixels cropped in ${count} of ${doc.frames.length} frames`)
        : label("仅裁掉透明边缘", "Only transparent edges cropped")}
    </small>}
  </div>;
}
