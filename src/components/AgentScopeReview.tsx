import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentFrameList } from "../core/agentWriteScope";
import { layerPixels, summarizeScopedEdit } from "../core/agentAuthorization";
import type { AgentAuthorization } from "../core/agentAuthorization";
import type { BrushSpec } from "../core/agentBrushes";
import { brushDisplayName, brushMarkers } from "./AgentBrushMarkers";
import { compositeFrame } from "../core/compositor";
import { pixelWords } from "../core/drawing/pixels";
import type { PixelDocument } from "../core/types";
import { label as t } from "../ui";
import { VisualSelect } from "./ui/Controls";

export type ScopeReview = { after: PixelDocument; canSave: boolean };

function Raster({ grant, frame, kind, after, brush, merged, maskColor }: {
  grant: AgentAuthorization; frame: number; kind: "mask" | "before" | "after" | "diff"; after?: PixelDocument;
  brush?: BrushSpec; merged?: { before: Uint32Array; after: Uint32Array };
  maskColor?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { width, height, bounds, bits } = grant.scope.mask;
  const layerId = brush?.layer ?? grant.scope.mask.layerId;
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const scale = Math.min(1, 512 / Math.max(width, height));
    const w = canvas.width = Math.max(1, Math.round(width * scale));
    const h = canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) return;
    const image = context.createImageData(w, h);
    const base = !merged && layerPixels(grant.before, frame, layerId);
    const draft = !merged && after && layerPixels(after, frame, layerId);
    const a = merged?.before ?? (base ? pixelWords(base) : undefined);
    const b = merged?.after ?? (draft ? pixelWords(draft) : undefined);
    const dest = pixelWords(image.data);
    if (kind !== "diff") {
      const source = kind === "after" ? b : a;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        dest[y * w + x] = source?.[Math.floor(y * height / h) * width + Math.floor(x * width / w)] ?? 0;
      }
    }
    // Preserve isolated changes and small selections even when downsampling.
    if (kind === "mask" && grant.wholeFrame && !brush) {
      for (let p = 0; p < image.data.length; p += 4) {
        image.data[p] = Math.floor(image.data[p] * .48);
        image.data[p + 1] = 186;
        image.data[p + 2] = 176;
        image.data[p + 3] = 196;
      }
    } else if (kind === "mask" || (kind === "diff" && a !== b)) {
      const mask = kind === "mask" ? atob(bits) : "";
      const tint = maskColor && Number.parseInt(maskColor.slice(1), 16);
      const area = mask ? bounds : { x: 0, y: 0, w: width, h: height };
      for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) {
        const sx = x + area.x, sy = y + area.y, i = sy * width + sx, bit = y * area.w + x;
        const rect = brush?.bounds;
        if (rect && (sx < rect.x || sy < rect.y || sx >= rect.x + rect.w || sy >= rect.y + rect.h)) continue;
        if (mask ? !(mask.charCodeAt(bit >> 3) & (1 << (bit & 7))) : (a?.[i] ?? 0) === (b?.[i] ?? 0)) continue;
        const p = 4 * (Math.floor(sy * h / height) * w + Math.floor(sx * w / width));
        image.data[p] = tint ? tint >> 16 : mask ? Math.floor(image.data[p] * .48) : 250;
        image.data[p + 1] = tint ? (tint >> 8) & 255 : mask ? 186 : 89;
        image.data[p + 2] = tint ? tint & 255 : mask ? 176 : 118;
        image.data[p + 3] = mask ? 196 : 255;
      }
    }
    context.putImageData(image, 0, 0);
  }, [grant, frame, kind, after, width, height, bounds, layerId, bits, brush, merged, maskColor]);
  const title = maskColor ? t("当前画笔允许区域", "Allowed brush area")
    : kind === "mask" ? t("青色为允许区域", "Teal marks the allowed area")
    : kind === "before" ? (brush ? t("整层原图", "Original layer") : t("原图", "Original"))
    : kind === "after" ? (brush ? t("整层草稿", "Draft layer") : t("草稿", "Draft"))
    : brush ? t("当前画笔差异", "Brush changes") : t("差异", "Changes");
  return <figure><div className="checker checker-slate">
    <canvas ref={ref} aria-label={title} style={{ aspectRatio: width + " / " + height }} />
  </div><figcaption>{title}</figcaption></figure>;
}

type ReviewProps = {
  grant: AgentAuthorization; review?: ScopeReview; brushPlan?: readonly BrushSpec[];
  excluded?: readonly string[]; toggleBrush?: (id: string) => void;
};

export function AgentScopeReview(props: ReviewProps) {
  const group = props.grant.group;
  if (group) return <BrushReview {...props} brushes={props.brushPlan ?? group.brushes} />;
  return <LayerReview {...props} />;
}

function BrushReview({ grant, brushes, review, excluded = [], toggleBrush }: ReviewProps & { brushes: readonly BrushSpec[] }) {
  const [selected, select] = useState(0);
  const [whole, setWhole] = useState(true);
  const markers = brushMarkers(grant.group!.brushes);
  const brush = brushes[selected] ?? brushes[0];
  const frame = brush.frame;
  const merged = useMemo(() => review && whole ? {
    before: pixelWords(compositeFrame(grant.before, frame, { forExport: true })),
    after: pixelWords(compositeFrame(review.after, frame, { forExport: true })),
  } : undefined, [frame, grant, review, whole]);
  const counts = useMemo(() => review && brushes.map(b => {
    const before = layerPixels(grant.before, b.frame, b.layer);
    const after = layerPixels(review.after, b.frame, b.layer);
    if (before === after) return 0;
    const a = before && pixelWords(before), z = after && pixelWords(after);
    const { x, y, w, h } = b.bounds ?? { x: 0, y: 0, w: grant.before.width, h: grant.before.height };
    let count = 0;
    for (let row = y; row < y + h; row++) {
      const first = row * grant.before.width + x;
      for (let i = first; i < first + w; i++) if ((a?.[i] ?? 0) !== (z?.[i] ?? 0)) count++;
    }
    return count;
  }), [grant, brushes, review]);
  return <section className="pp-approval-review">
    <div className="pp-approval-target">
      <strong>{t("协作画笔", "Brushes")} · {excluded.length ? (brushes.length - excluded.length) + " / " : ""}{brushes.length}</strong>
      {counts && <span>{t("变更像素", "Changed pixels")} · {counts.reduce((n, c) => n + c, 0)}</span>}
    </div>
    <div className="pp-brush-review-list">
      {brushes.map((b, i) => {
        const layer = grant.before.layers.find(l => l.id === b.layer);
        const area = b.bounds;
        const marker = markers.get(b.id)!;
        return <button key={b.id} type="button" className="pp-button" aria-pressed={i === selected}
          data-brush-id={b.id} data-excluded={excluded.includes(b.id) || undefined}
          onClick={() => { select(i); setWhole(false); }}>
          <span className="pp-brush-review-name">
            <span className="pp-brush-number" style={{ backgroundColor: marker.color }}>{marker.number}</span>
            <bdi>{brushDisplayName(b, grant.group!.brushes, layer?.name || t("图层", "Layer"),
              t(`第 ${b.frame + 1} 帧`, `Frame ${b.frame + 1}`))}</bdi>
          </span>
          <bdi title={b.layer}>{layer?.name ?? b.layer} · {t("帧 ", "Frame ")}{b.frame + 1}</bdi>
          <span>{area ? `(${area.x}, ${area.y}) · ${area.w}×${area.h}` : t("整帧", "Full frame")}</span>
          {counts && <span className="pp-brush-review-pixels">
            {excluded.includes(b.id) ? t("未采用", "Excluded") : counts[i] + " px"}</span>}
        </button>;
      })}
    </div>
    {review && <div className="pp-approval-frame">
      <button type="button" className="pp-button" aria-pressed={whole} onClick={() => setWhole(true)}>
        {t("整图", "Composite")} · {t("帧 ", "Frame ")}{frame + 1}</button>
      <button type="button" className="pp-button" aria-pressed={!whole} onClick={() => setWhole(false)}>
        {t("当前画笔", "Selected brush")}</button>
      {toggleBrush && <button type="button" className="pp-button pp-brush-choice" onClick={() => toggleBrush(brush.id)}>
        {excluded.includes(brush.id) ? t("恢复画笔 ", "Restore brush ") : t("不采用画笔 ", "Exclude brush ")}
        {markers.get(brush.id)!.number}</button>}
    </div>}
    <div className="pp-approval-images">
      {review ? (["before", "after", "diff"] as const).map(kind =>
        <Raster key={kind} grant={grant} frame={frame} kind={kind} after={review.after}
          brush={whole ? undefined : brush} merged={merged} />)
        : <Raster grant={grant} frame={frame} kind="mask" brush={brush} maskColor={markers.get(brush.id)?.color} />}
    </div>
    {review ? !!grant.clippedWrites && <p>{t("选区外裁剪 ", "Clipped by selection ") + grant.clippedWrites}</p>
      : grant.group?.boundary && <p>{t("只允许在授权选区与画笔范围的交集内作画。", "Brushes are clipped to the approved selection.")}</p>}
  </section>;
}

function LayerReview({ grant, review }: ReviewProps) {
  const { scope, frames, layerName, wholeFrame } = grant;
  const changes = useMemo(() => review && summarizeScopedEdit(grant, review.after), [grant, review]);
  const [frame, setFrame] = useState(changes?.changed[0]?.frame ?? frames[0]);
  const selected = changes?.changed.find(row => row.frame === frame);
  const area = scope.mask.bounds;
  return <section className="pp-approval-review">
    <div className="pp-approval-target">
      <strong><bdi>{layerName}</bdi> · {t("第 ", "Frames ") + agentFrameList(frames) + t(" 帧", "")}</strong>
      <span>{wholeFrame ? t("整帧", "Whole frame") : t("选区", "Selection")} · {scope.pixels}
        {t(" 像素/帧", " px/frame")} · ({area.x}, {area.y}) · {area.w}×{area.h}</span>
    </div>
    <div className="pp-approval-images">
      {review ? <>
        <Raster grant={grant} frame={frame} kind="before" />
        <Raster grant={grant} frame={frame} kind="after" after={review.after} />
        <Raster grant={grant} frame={frame} kind="diff" after={review.after} />
      </> : <Raster grant={grant} frame={frame} kind="mask" />}
    </div>
    {frames.length > 1 && <label className="pp-approval-frame">
      {t("查看帧", "View frame")}
      <VisualSelect ariaLabel={t("查看帧", "View frame")} size="xs" value={String(frame)}
        onChange={value => setFrame(Number(value))}
        options={frames.map(i => ({ value: String(i), label: String(i + 1) }))} />
      {changes && <span>{(selected?.pixels ?? 0) + t(" 像素变化", selected?.pixels === 1 ? " changed pixel" : " changed pixels")}</span>}
    </label>}
    {changes ? <>
      <p>{t("该图层实际变化", "Layer changes")} · {changes.changed.length
        ? t("第 ", "frames ") + agentFrameList(changes.changed.map(row => row.frame)) + t(" 帧", "")
        : t("无", "none")} · {changes.total}{t(" 个像素", " pixels")}</p>
      <p>{t("选区外裁剪", "Clipped writes")} · {grant.clippedWrites ?? t("未知", "unknown")}
        {changes.changed.some(item => item.linkChanged) && t(" · 单元格引用有变化", " · Cel references changed")}</p>
      <p>{t("仅展示授权图层。应用后有净变化时可一次撤销。", "Only the authorized layer is shown. Net edits apply as one undo step.")}</p>
    </> : <>
      <p>{t("仅允许当前桌面会话中持有本流 ID 的客户端在以上范围内画像素。禁止结构修改。", "Only clients in this desktop session with this stream ID may draw pixels here. No structural edits.")}</p>
      <p>{grant.canSave
        ? t("结束时审阅，写回原文件须另行勾选。", "Review at finish. Saving the original requires a separate choice.")
        : t("结束时审阅，仅应用到标签，不写回原文件。", "Review at finish. Apply to the tab only. The original file stays unchanged.")}
        {t("每步保存草稿，空闲 3 分钟停止并保留草稿。", " Every step is backed up. After 3 idle minutes the stream stops with its draft retained.")}</p>
    </>}
  </section>;
}
