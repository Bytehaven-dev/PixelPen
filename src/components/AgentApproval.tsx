import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Dialog, label } from "../ui";
import { confirmationEvents, useConfirmationGuard } from "./confirmation";
import type { AgentAuthorization } from "../core/agentAuthorization";
import type { BrushSpec } from "../core/agentBrushes";
import { AgentScopeReview, type ScopeReview } from "./AgentScopeReview";
import "./agentApproval.css";

export type AgentDecision = boolean | "save" | "keep" | "discard";
export type AgentWritePrompt = {
  id: string;
  tabId: string;
  source: "stream" | "apply";
  streamId?: string;
  action: string;
  tabName: string;
  path: string | null;
  label: string | null;
  count: number | null;
  revision: number | null;
  deadline: number;
  grant?: AgentAuthorization;
  brushPlan?: readonly BrushSpec[];
  review?: ScopeReview;
  resolve: (accept: AgentDecision) => void;
};

function actionName(action: string) {
  switch (action) {
    case "begin": return label("开始流式作画", "Start live drawing");
    case "append": return label("追加笔画", "Add strokes");
    case "finish": return label("完成流式作画", "Finish live drawing");
    case "cancel": return label("取消流式作画", "Cancel live drawing");
    case "interrupt": return label("中断流式作画", "Interrupt live drawing");
    case "apply": return label("批量操作", "Apply operations");
    default: return action;
  }
}

function RemainingTime({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="pp-approval-time">{Math.max(0, Math.ceil((deadline - now) / 1000))} s</span>;
}

export function AgentApproval({ prompt, choices, select, hide, answer }: {
  prompt: AgentWritePrompt;
  choices: AgentWritePrompt[];
  select: (id: string) => void;
  hide: () => void;
  answer: (accept: AgentDecision, id: string) => void;
}) {
  const [save, setSave] = useState(false);
  const [discard, setDiscard] = useState(false);
  const guard = useConfirmationGuard(true);
  const disposal = useConfirmationGuard(discard);
  const tabs = useRef<HTMLDivElement>(null);
  const decline = () => discard ? setDiscard(false) : answer(prompt.review ? "keep" : false, prompt.id);
  return <Dialog title={prompt.review ? label("审阅 Agent 草稿", "Review Agent draft")
    : prompt.grant && !prompt.grant.group?.confirmEach ? label("授权本次作画", "Authorize this drawing") : label("允许 Agent 写入？", "Allow Agent write?")}
    icon={AlertTriangle} close={decline} className={"pp-agent-confirm" + (prompt.grant ? " pp-approval-scoped" : "")
      + (prompt.grant?.group ? " pp-approval-group" : "")}>
    <div className="dialog-form">
      {choices.length > 1 && <div className="pp-approval-tabs" ref={tabs} role="tablist"
        aria-label={label("待确认的标签", "Tabs awaiting approval")} {...confirmationEvents}>
        {choices.map((item, i) => <button key={item.id} type="button" role="tab" className="pp-button"
          title={item.path ?? item.tabName} aria-selected={prompt.id === item.id} onClick={() => select(item.id)}
          onKeyDown={event => {
            const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!offset) return;
            event.preventDefault();
            tabs.current?.querySelectorAll<HTMLButtonElement>("button")[(i + choices.length + offset) % choices.length]?.focus();
          }}>
          <bdi>{item.tabName}</bdi><RemainingTime deadline={item.deadline} />
        </button>)}
      </div>}
      <dl className="pp-agent-confirm-grid">
        <dt>{label("标签", "Tab")}</dt><dd><bdi>{prompt.tabName}</bdi></dd>
        <dt>{label("操作", "Operation")}</dt>
        <dd title={prompt.source === "stream" ? "stream · " + prompt.action : prompt.action}>
          {actionName(prompt.action)}
          {!!prompt.count && <> · {label(prompt.count + (prompt.grant?.group ? " 条指令" : " 笔"),
            prompt.count + (prompt.count === 1 ? " op" : " ops"))}</>}
        </dd>
        {(prompt.label || prompt.grant) && <><dt>{label("说明", "Label")}</dt><dd><bdi>{prompt.label || "—"}</bdi></dd></>}
        <dt>{label("目标", "Target")}</dt>
        <dd className="pp-agent-confirm-path"><bdi dir="ltr">{prompt.path ?? label("未保存的标签", "Unsaved tab")}</bdi></dd>
        <dt>{label("版本", "Revision")}</dt><dd>r{prompt.revision}</dd>
        <dt>{label("剩余时间", "Time left")}</dt><dd><RemainingTime deadline={prompt.deadline} /></dd>
      </dl>
      {prompt.grant && <AgentScopeReview grant={prompt.grant} review={prompt.review} brushPlan={prompt.brushPlan} />}
      {prompt.review && <div className="pp-approval-save">
        {prompt.review.canSave && <label><input type="checkbox" checked={save} disabled={discard}
          onChange={event => setSave(event.target.checked)} />
          {label("应用时写回原工程", "Save to the original project when applying")}</label>}
        <span>{save ? label("文件版本冲突时保留恢复副本。撤销不回滚磁盘文件。", "Conflicts keep a backup. Undo does not revert the file.")
          : label("应用到标签并保留恢复副本，原文件不变。", "Apply to the tab with a backup. Keep the original file unchanged.")}</span>
      </div>}
      <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
        {discard ? <>
          <strong role="alert">{label("丢弃本次草稿？原图不变。", "Discard this draft? The original stays intact.")}</strong>
          <button type="button" className="secondary" autoFocus onClick={decline}>{label("取消", "Cancel")}</button>
          <button type="button" className="danger" disabled={disposal.guarded} onClick={() => answer("discard", prompt.id)}>
            {label("确认丢弃", "Confirm discard")}
          </button>
        </> : <>
        <button type="button" className="pp-button pp-approval-hide" onClick={hide}>{label("收起", "Minimize")}</button>
        {prompt.review && <button className="pp-button" type="button" disabled={guard.guarded}
          onClick={() => setDiscard(true)}>{label("丢弃…", "Discard…")}</button>}
        <button type="button" className="secondary" data-initial-focus onKeyDown={guard.onCancelKeyDown} onClick={decline}>
          {prompt.review ? label("保留草稿", "Keep draft") : label("拒绝", "Decline")}
        </button>
        <button type="button" className="primary" disabled={guard.guarded} onClick={() => answer(save ? "save" : true, prompt.id)}>
          {prompt.review ? label("应用并结束", "Apply and finish") : prompt.grant && !prompt.grant.group?.confirmEach
            ? label("仅本次范围内允许", "Allow in this scope once") : label("允许写入", "Allow write")}
        </button>
        </>}
      </div>
    </div>
  </Dialog>;
}
