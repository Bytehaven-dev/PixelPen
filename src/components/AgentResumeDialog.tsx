import { useEffect, useState } from "react";
import { Copy, History } from "lucide-react";
import { recordDiagnostic } from "../core/diagnostics";
import type { StreamDrawing } from "../core/agentDrawing";
import { matchesArchive, type ResumeTarget } from "../core/agentRecovery";
import { agentOperationStatus, type AgentOperationStatus } from "../core/agentRuntime";
import { agentScopeInfo, type AgentWriteScope } from "../core/agentWriteScope";
import type { DocTab } from "../core/workspace";
import { Dialog, label as t } from "../ui";
import { agentHandoff } from "./AgentDrawing";

type Props = {
  item: DocTab;
  job?: StreamDrawing;
  target: ResumeTarget;
  readOnly: boolean;
  locked: ReadonlySet<string>;
  scope?: AgentWriteScope;
  close: () => void;
  copy: (text: string) => Promise<boolean>;
};

export function AgentResumeDialog({ item, target, job, readOnly, locked, scope, close, copy }: Props) {
  const { source } = target;
  const operation = source?.operationId;
  const [receipt, setReceipt] = useState<AgentOperationStatus>();
  const [copied, setCopied] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!operation) return;
    let stale = false;
    setReceipt(undefined);
    void agentOperationStatus(operation).then(result => {
      if (!stale) setReceipt(result);
    }).catch(error => {
      recordDiagnostic("agent.resumeReceipt", error);
      if (!stale) setReceipt({ state: "unknown", terminal: false });
    });
    return () => { stale = true; };
  }, [operation, attempt]);

  const blocked = readOnly || locked.has(item.id) || agentScopeInfo(item.doc, scope)?.valid === false;
  const instructions = !blocked && !job ? [
    t("以当前已核验副本为起点，只画后续内容。禁止重放旧操作、复用旧 streamId 或 seq。",
      "Continue only from the verified copy. Never replay operations or reuse a previous streamId or seq."),
    agentHandoff(item, readOnly, locked, scope, true),
    t("每次写入用全新 operationId。pixelpen_live_stream 首次空 begin 后用新 streamId 和返回的 nextSeq。回执丢失用 pixelpen_live_control 的 status 按 operationId 查询。结果未知时停止，重新核实画面。",
      "Use a fresh operationId per write. After the empty pixelpen_live_stream begin, use the new streamId and returned nextSeq. For a missing receipt query pixelpen_live_control with action=status and the operationId. Stop and verify the image if unknown."),
  ].join("\n") : "";
  const matched = receipt && matchesArchive(target, receipt);

  return <Dialog title={t("续画副本", "Continuation copy")} icon={History} close={close} className="pp-agent-resume-dialog">
    <div className="dialog-form">
      <div className="pp-resume-destination">
        <strong>{item.doc.name}</strong>
        <span>{t("帧", "Frame")} {item.activeFrame + 1} · {item.doc.layers[item.activeLayer]?.name} · {item.doc.width}×{item.doc.height}
          {source && <> · {t("已接收", "Accepted")} {source.opCount} {t("项操作", "operations")}</>}</span>
      </div>
      {job ? <strong role="status">{t("已授权续画", "Continuation approved")}</strong>
        : <p>{blocked ? t("请先解除只读或检查写入范围。", "Check read-only access and the write scope.")
          : t("将续画指令交给 Agent，确认新标签和作画范围后继续。", "Send the instructions to your Agent, then approve the new tab and drawing scope.")}</p>}
      {receipt && !matched && receipt.state !== "unknown" && <p role="status">
        {t("上次回执与草稿尚未匹配，请先核对画面。", "The receipt does not match the draft yet. Check the image before continuing.")}
      </p>}
      <details className="pp-resume-details">
        <summary>{t("标签与归档详情", "Tab and archive details")}</summary>
        <div className="pp-resume-source">
          <code dir="ltr">tabId {item.id} · r{item.revision}</code>
          {job && <code dir="ltr">streamId {job.streamId} · nextSeq {job.nextSeq}</code>}
          <span>{t("来源档案", "Archive")} · {t("版本", "Slot")} {target.version} · <code>{target.fingerprint}</code></span>
          {source && <span>{t("原标签", "Source tab")} <bdi>{source.sourceTabId}</bdi> · r{source.baseRevision} · seq {source.acceptedSeq}</span>}
          <span role="status">{!operation ? t("仅有已核验的画面。", "Only the verified image is available.")
            : !receipt ? t("正在核对归档回执…", "Checking the archived step…")
            : matched ? t("已核对归档回执", "Archived step confirmed")
            : receipt.state === "unknown" ? t("未找到旧回执，已核验草稿内容。", "Receipt unavailable. Draft contents verified.")
            : t("回执尚未匹配。", "Receipt pending or mismatched.")}</span>
          {operation && <code dir="ltr">operationId {operation}</code>}
          {operation && receipt && !matched && <button type="button" className="secondary" onClick={() => setAttempt(n => n + 1)}>
            {t("重新查询回执", "Check receipt again")}
          </button>}
        </div>
      </details>
      <div className="dialog-footer">
        <button data-initial-focus type="button" className="secondary" onClick={close}>{t("关闭", "Close")}</button>
        {instructions && <button type="button" className="primary" onClick={async () => {
          if (await copy(instructions)) setCopied(instructions);
        }}><Copy size={14} />{copied === instructions ? t("已复制", "Copied") : t("复制续画指令", "Copy instructions")}</button>}
      </div>
    </div>
  </Dialog>;
}
