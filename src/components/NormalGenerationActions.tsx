import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { useNormalTrial } from "../app/useNormalTrial";
import { getMaterialMaps } from "../core/types";
import type { PixelDocument } from "../core/types";
import type { NormalGenerationOptions } from "../core/normal/generator";
import { tryGenerateNormalBatch, type NormalScope } from "../core/pbr/normalBatch";
import { toUserMessage } from "../core/errorMessages";
import { label } from "../ui";
import { confirmationEvents } from "./confirmation";

type Props = {
  doc: PixelDocument;
  generation: NormalGenerationOptions;
  trial: ReturnType<typeof useNormalTrial>;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onGenerated: (next: PixelDocument, title: string) => void;
};
const pair = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 4 };
type RequestScope = "current" | "all";

export function NormalGenerationActions({ doc, generation, trial, disabled, onBusyChange, onGenerated }: Props) {
  const [confirm, setConfirm] = useState<RequestScope | null>(null);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState("");
  const running = useRef<AbortController | null>(null);
  const origin = useRef<RequestScope | null>(null);
  const currentButton = useRef<HTMLButtonElement>(null);
  const allButton = useRef<HTMLButtonElement>(null);
  const track = getMaterialMaps(doc).cels.normal;
  const count = Object.keys(track).length;
  const missing = doc.frames.length - count;
  const exists = Object.hasOwn(track, doc.frames[doc.activeFrame].id);

  function request(scope: RequestScope) {
    origin.current = scope;
    if (scope === "current" ? exists : count > 0) setConfirm(scope);
    else void start(scope);
  }

  function cancel() {
    running.current?.abort();
    running.current = null;
    setProgress("");
    setConfirm(null);
    setMessage("");
  }

  function cancelOnEscape(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  useLayoutEffect(() => {
    cancel();
    return () => { running.current?.abort(); };
  }, [doc, generation, disabled]);

  const busy = !!progress;
  useLayoutEffect(() => {
    if (busy || confirm || !origin.current) return;
    const button = origin.current === "all" ? allButton.current : currentButton.current;
    origin.current = null;
    // Only restore focus lost when the inline action was removed. A user may
    // already have moved to the canvas or another field while the job ran.
    if (document.activeElement === document.body) button?.focus();
  }, [busy, confirm]);

  useLayoutEffect(() => {
    if (!busy) return;
    onBusyChange(true);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  async function start(scope: NormalScope) {
    if (running.current || disabled) return;
    const job = new AbortController();
    running.current = job;
    // Keep a completed trial available through the replace/fill confirmation.
    trial.setActive(false);
    setConfirm(null);
    setMessage("");
    setProgress("0 / " + (scope === "all" ? doc.frames.length : scope === "missing" ? missing : 1));
    try {
      const result = await tryGenerateNormalBatch(doc, generation, scope, job.signal, (n, total) => {
        if (running.current === job) setProgress(n + " / " + total);
      }, trial.completed);
      if (job.signal.aborted || running.current !== job) return;
      if (!result.ok) {
        if (result.error.kind !== "cancelled") setMessage(toUserMessage(result.error));
        return;
      }
      const next = result.value;
      if (next === doc) {
        setMessage(label("没有需要更新的法线", "No normals to update"));
        return;
      }
      const title = scope === "missing" ? label("补齐缺帧法线", "Generate missing normals")
        : scope === "fill" ? label("填补法线空白", "Fill normal gaps")
        : scope === "all" ? label("生成全帧法线", "Generate all frame normals")
        : label("生成当前帧法线", "Generate frame normal");
      onGenerated(next, title);
    } catch (error) {
      if (!job.signal.aborted) setMessage(toUserMessage(error));
    } finally {
      if (running.current === job) {
        running.current = null;
        setProgress("");
      }
    }
  }

  // Keep clicks on the message or gaps in the local shortcut scope, without another Tab stop.
  if (progress) return <div key="progress" style={pair} tabIndex={-1} data-shortcuts-local onKeyDown={cancelOnEscape}>
    <output style={{ alignSelf: "center" }}>{progress}</output>
    <button type="button" autoFocus className="pp-panel-btn" onClick={cancel}>{label("取消", "Cancel")}</button>
  </div>;

  if (confirm) {
    const all = confirm === "all";
    return <div key="confirm" role="group" tabIndex={-1} aria-label={label("处理已有法线", "Existing normals")}
      style={{ display: "grid", gap: 4 }} data-shortcuts-local {...confirmationEvents} onKeyDown={cancelOnEscape}>
      <output>{all ? label(`已有 ${count} 帧法线`, count === 1 ? "1 frame has normals" : `${count} frames have normals`)
        : label("当前帧已有法线", "This frame has normals")}</output>
      {(!all || missing > 0) && <button type="button" className="primary" onClick={() => start(all ? "missing" : "fill")}>
        {all ? label(`只补缺失的 ${missing} 帧`, missing === 1 ? "Fill 1 missing frame" : `Fill ${missing} missing frames`)
          : label("只填充空白像素", "Fill empty pixels only")}
      </button>}
      <div style={pair}>
        <button type="button" autoFocus className="pp-panel-btn" onClick={cancel}>{label("取消", "Cancel")}</button>
        <button type="button" className="pp-panel-btn" onClick={() => start(confirm)}>
          {all ? label("全部重算", "Replace all") : label("覆盖本帧", "Replace")}
        </button>
      </div>
    </div>;
  }

  return <>
    <div style={doc.frames.length === 1 ? { display: "grid" } : pair}>
      <button ref={currentButton} type="button" className="pp-panel-btn" disabled={disabled}
        onClick={() => request("current")}>{label("生成当前帧", "Current frame")}</button>
      {doc.frames.length > 1 && <button ref={allButton} type="button" className="pp-panel-btn" disabled={disabled}
        onClick={() => request("all")}>{label("生成全帧", "All frames")}</button>}
    </div>
    {message && <output>{message}</output>}
  </>;
}
