import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Dialog, label } from "../ui";
import { confirmationEvents, useConfirmationGuard } from "./confirmation";
import type { AgentAuthorization } from "../core/agentAuthorization";
import { reviewBrushSelection } from "../core/agentBrushReview";
import type { BrushSpec } from "../core/agentBrushes";
import type { AgentPhase } from "../core/agentRuntime";
import { AgentScopeReview, type ScopeReview } from "./AgentScopeReview";
import "./agentApproval.css";

export type AgentDecision = boolean | "save" | "keep" | "discard"
  | { excludedBrushIds: readonly string[]; save: boolean };

// Switching pending tabs or minimizing a review unmounts its dialog. Keep
// only the IDs for that exact prompt, never a filtered copy or a save consent.
const reviewChoices = new WeakMap<ScopeReview, readonly string[]>();
export type AgentWritePrompt = {
  id: string;
  tabId: string | null;
  source: "stream" | "apply" | "open" | "create";
  streamId?: string;
  action: string;
  tabName: string;
  path: string | null;
  label: string | null;
  count: number | null;
  revision: number | null;
  phase: AgentPhase;
  deadline: number;
  grant?: AgentAuthorization;
  brushPlan?: readonly BrushSpec[];
  review?: ScopeReview;
  resolve: (accept: AgentDecision) => void;
};

function actionName(action: string) {
  switch (action) {
    case "create": return label("新建未保存的工程", "Create an unsaved project");
    case "open": return label("打开已有工程", "Open an existing project");
    case "begin": return label("开始流式作画", "Start live drawing");
    case "append": return label("追加笔画", "Add strokes");
    case "finish": return label("完成流式作画", "Finish live drawing");
    case "cancel": return label("取消流式作画", "Cancel live drawing");
    case "interrupt": return label("中断流式作画", "Interrupt live drawing");
    case "apply": return label("批量操作", "Apply operations");
    default: return action;
  }
}

function phaseName(phase: AgentPhase) {
  switch (phase) {
    case "queued": return label("排队中", "Queued");
    case "confirming": return label("等待允许", "Awaiting approval");
    case "reviewing": return label("等待审阅", "In review");
    case "executing": return label("执行中", "Running");
    case "archiving": return label("保存草稿", "Saving draft");
    case "committing": return label("提交中", "Committing");
  }
}

function phaseHint(phase: AgentPhase) {
  switch (phase) {
    case "queued": return label("等待前面的 Agent 请求完成。", "Waiting for earlier Agent requests to finish.");
    case "confirming": return label("等待你允许本次写入。", "Waiting for your approval for this write.");
    case "reviewing": return label("请检查草稿和写入范围，再决定是否应用。", "Review the draft and write scope before applying.");
    case "executing": return label("Agent 正在执行这一步。", "Agent is applying this step.");
    case "archiving": return label("正在保存可恢复的草稿。", "Saving a recoverable draft.");
    case "committing": return label("正在提交已确认的更改。", "Committing the approved change.");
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
  const [excluded, setExcluded] = useState<readonly string[]>(() => (prompt.review && reviewChoices.get(prompt.review)) ?? []);
  const result = useMemo(() => prompt.review && prompt.grant?.group && excluded.length
    ? reviewBrushSelection(prompt.grant, prompt.review.after, excluded) : undefined, [prompt.review, prompt.grant, excluded]);
  const preview = useMemo(() => prompt.review && result?.ok
    ? { ...prompt.review, after: result.value } : prompt.review, [prompt.review, result]);
  const empty = !!prompt.grant?.group && excluded.length === prompt.grant.group.brushes.length;
  function toggleBrush(id: string) {
    if (!prompt.review || !prompt.grant?.group || discard) return;
    const next = excluded.includes(id) ? excluded.filter(item => item !== id) : [...excluded, id];
    reviewChoices.set(prompt.review, next);
    setExcluded(next);
  }
  const guard = useConfirmationGuard(true);
  const disposal = useConfirmationGuard(discard);
  const tabs = useRef<HTMLDivElement>(null);
  const decline = () => discard ? setDiscard(false) : answer(prompt.review ? "keep" : false, prompt.id);
  return <Dialog title={prompt.source === "create" ? label("允许 Agent 新建工程？", "Allow Agent to create a project?")
    : prompt.source === "open" ? label("允许 Agent 打开工程？", "Allow Agent to open this project?")
    : prompt.review ? label("审阅 Agent 草稿", "Review Agent draft")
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
          <bdi>{item.tabName}</bdi><span className="pp-approval-tab-stage">{phaseName(item.phase)}</span>
          <RemainingTime deadline={item.deadline} />
        </button>)}
      </div>}
      <div className="pp-approval-phase" data-phase={prompt.phase} role="status" aria-live="polite">
        <strong>{label("当前阶段", "Current stage")} · {phaseName(prompt.phase)}</strong>
        <span>{phaseHint(prompt.phase)}</span>
      </div>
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
        {prompt.revision !== null && <><dt>{label("版本", "Revision")}</dt><dd>r{prompt.revision}</dd></>}
        <dt>{label("剩余时间", "Time left")}</dt><dd><RemainingTime deadline={prompt.deadline} /></dd>
      </dl>
      {prompt.grant && <AgentScopeReview grant={prompt.grant} review={preview} brushPlan={prompt.brushPlan}
        excluded={excluded} toggleBrush={discard ? undefined : toggleBrush} />}
      {result && !result.ok ? <strong role="alert">{label("无法安全分离这些画笔。当前显示完整草稿，请恢复画笔或保留草稿。",
        "These brushes cannot be safely separated. Showing the full draft. Restore the brushes or keep the draft.")}</strong>
        : empty ? <span role="status">{label("未采用任何画笔。请恢复画笔、保留草稿或丢弃。",
          "No brushes selected. Restore a brush, keep the draft or discard it.")}</span>
        : !!excluded.length && <span role="status">{label("仅应用所选画笔。保留草稿会保留全部笔迹。",
          "Only selected brushes will apply. Keeping the draft retains all strokes.")}</span>}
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
        {choices.every(item => item.tabId !== null) &&
          <button type="button" className="pp-button pp-approval-hide" onClick={hide}>{label("收起", "Minimize")}</button>}
        {prompt.review && <button className="pp-button" type="button" disabled={guard.guarded}
          onClick={() => setDiscard(true)}>{label("丢弃…", "Discard…")}</button>}
        <button type="button" className="secondary" data-initial-focus onKeyDown={guard.onCancelKeyDown} onClick={decline}>
          {prompt.review ? label("保留草稿", "Keep draft") : label("拒绝", "Decline")}
        </button>
        <button type="button" className="primary" disabled={guard.guarded || empty || result?.ok === false}
          onClick={() => answer(excluded.length ? { excludedBrushIds: excluded, save } : save ? "save" : true, prompt.id)}>
          {prompt.source === "open" ? label("允许打开", "Allow open")
            : prompt.source === "create" ? label("允许新建", "Allow creation")
            : prompt.review ? label("应用并结束", "Apply and finish") : prompt.grant && !prompt.grant.group?.confirmEach
            ? label("仅本次范围内允许", "Allow in this scope once") : label("允许写入", "Allow write")}
        </button>
        </>}
      </div>
    </div>
  </Dialog>;
}
