import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ComparisonFrame } from "./ComparisonFrame";
import { tryLoadRecoverySnapshot, loadRestorePoint, type RecoverySnapshot } from "../core/bridge";
import { toUserMessage } from "../core/errorMessages";
import { getLocale } from "../core/i18n";
import type { PixelDocument } from "../core/types";
import { label as t } from "../ui";
import "./panels.css";
import "./restore.css";

export const restoreDate = (ms: number) => new Date(ms).toLocaleString(getLocale(), {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

export const restoreError = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useRestorePreview(id?: string, version?: number, source?: RecoverySnapshot) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ id: string; version?: number; source?: object; doc?: PixelDocument; error?: string }>();
  useEffect(() => {
    setResult(undefined);
    if (!id) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      const reading = version === undefined
        ? loadRestorePoint(id).then(value => ({ ok: true as const, value }))
        : tryLoadRecoverySnapshot(id, version, source);
      void reading.then(result => {
        if (!stale) setResult({ id, version, source, ...(result.ok ? { doc: result.value } : { error: toUserMessage(result.error) }) });
      }).catch((error) => {
        if (!stale) setResult({ id, version, source, error: restoreError(error) });
      });
    }, 75);
    return () => { stale = true; clearTimeout(timer); };
  }, [id, version, source, attempt]);
  if (!result || result.id !== id || result.version !== version || result.source !== source) return;
  return { ...result, retry: result.error !== undefined ? () => setAttempt(n => n + 1) : undefined };
}

export function RestorePreview({ doc, title, current }: { doc: PixelDocument; title: string; current?: PixelDocument }) {
  const [frame, setFrame] = useState(doc.activeFrame);
  const count = Math.max(doc.frames.length, current?.frames.length ?? 0);
  const index = Math.min(frame, count - 1);
  function picture(item: PixelDocument, caption: string) {
    return <figure>
      <div className="restore-art checker checker-slate">
        <ComparisonFrame doc={item} index={index} maxSide={260} />
      </div>
      <figcaption>{caption}</figcaption>
      <small>
        <span>{item.width}×{item.height}</span>
        <span>{item.layers.length} {t("层", item.layers.length === 1 ? "layer" : "layers")} · {item.frames.length} {t("帧", item.frames.length === 1 ? "frame" : "frames")}</span>
      </small>
    </figure>;
  }
  return <div className="restore-preview">
    <div className="restore-pair">
      {picture(doc, title)}
      {current && picture(current, t("当前工程", "Current project"))}
    </div>
    {count > 1 && <div className="restore-frames">
      <button className="pp-icon" disabled={!index} aria-label={t("上一帧", "Previous frame")} onClick={() => setFrame(index - 1)}><ChevronLeft /></button>
      <input type="range" aria-label={t("预览帧", "Preview frame")} min={0} max={count - 1} step={1} value={index}
        onChange={(event) => setFrame(event.target.valueAsNumber)} />
      <button className="pp-icon" disabled={index + 1 === count} aria-label={t("下一帧", "Next frame")} onClick={() => setFrame(index + 1)}><ChevronRight /></button>
      <span>{index + 1} / {count}</span>
    </div>}
  </div>;
}
