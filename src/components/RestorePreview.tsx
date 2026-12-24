import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { FrameThumbnail } from "../Artwork";
import { loadRecoverySnapshot, loadRestorePoint } from "../core/bridge";
import { getLocale } from "../core/i18n";
import type { PixelDocument } from "../core/types";
import { label as t } from "../ui";
import "./panels.css";
import "./restore.css";

export const restoreDate = (ms: number) => new Date(ms).toLocaleString(getLocale(), {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

export const restoreError = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useRestorePreview(id?: string, version?: number) {
  const [result, setResult] = useState<{ id: string; version?: number; doc?: PixelDocument; error?: string }>();
  useEffect(() => {
    setResult(undefined);
    if (!id) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      const reading = version === undefined ? loadRestorePoint(id) : loadRecoverySnapshot(id, version);
      void reading.then((doc) => {
        if (!stale) setResult({ id, version, doc });
      }).catch((error) => {
        if (!stale) setResult({ id, version, error: restoreError(error) });
      });
    }, 75);
    return () => { stale = true; clearTimeout(timer); };
  }, [id, version]);
  return result && result.id === id && result.version === version ? result : undefined;
}

export function RestorePreview({ doc, title, current }: { doc: PixelDocument; title: string; current?: PixelDocument }) {
  const [frame, setFrame] = useState(doc.activeFrame);
  const count = Math.max(doc.frames.length, current?.frames.length ?? 0);
  const index = Math.min(frame, count - 1);
  function picture(item: PixelDocument, caption: string) {
    return <figure>
      <div className="restore-art checker checker-slate">
        {index < item.frames.length
          ? <FrameThumbnail doc={item} index={index} maxSide={260} />
          : <small>{t("没有对应帧", "No matching frame")}</small>}
      </div>
      <figcaption>{caption}</figcaption>
      <small>{item.width} × {item.height} · {item.layers.length} {t("层", "layers")} · {item.frames.length} {t("帧", "frames")}</small>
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
