import { useSyncExternalStore } from "react";
import { Check, Clock, Pencil, Play } from "lucide-react";
import type { AgentDrawing } from "../core/agentDrawing";
import { label } from "../ui";

type AgentTabStatusProps = {
  title: string;
  job?: AgentDrawing;
  done: boolean;
  onReview?: () => void;
};

export function agentJobHint(job: AgentDrawing) {
  const saved = job.kind === "stream" && job.info.opCount > 0 && job.info.savedOpCount === job.info.opCount;
  return saved ? job.info.label + label(" · 草稿已实时保存", " · Draft autosaved") : job.info.label;
}

export function AgentTabStatus({ title, job, done, onReview }: AgentTabStatusProps) {
  if (onReview) {
    const review = label("查看待确认的写入 · ", "Review pending write · ") + title;
    return <button type="button" className="doc-agent-status pp-approval-badge" data-kind="pending"
      aria-label={review} aria-haspopup="dialog" data-tip={review} onClick={onReview}>
      <Clock className="doc-status-icon" size={12} aria-hidden />
      <span className="doc-status-label">{label("待确认", "Pending")}</span>
    </button>;
  }
  if (job?.kind === "stream") {
    const { opCount: count } = job.info;
    const unit = label("笔", count === 1 ? "stroke" : "strokes");
    const name = count
      ? label(`${title}，Agent 正在实时作画，已画 ${count} 笔`, `${title}, Agent drawing live, ${count} ${unit}`)
      : label(`${title}，Agent 等待落笔`, `${title}, Agent waiting for the first stroke`);
    const tip = agentJobHint(job);
    return <span className="doc-agent-status" data-kind="stream" data-stream-count={count}
      data-long-count={count >= 10_000 || undefined} data-tip={tip}
      role="status" aria-live="off" aria-label={name} aria-description={tip}>
      <Pencil className="doc-status-icon" size={12} aria-hidden />
      <span className="doc-status-label" aria-hidden>{count ? label("实时作画", "Live") : label("等待落笔", "Ready")}</span>
      {/* Keep the same target for the status bar's visibility observer from the first stroke on. */}
      <b className="doc-status-value" aria-hidden hidden={!count}>{count}</b>
      {!!count && <span className="doc-status-unit" aria-hidden>{unit}</span>}
    </span>;
  }
  if (job) return <PlaybackStatus job={job} title={title} />;
  if (!done) return null;
  const finished = label(`${title}，Agent 已画好`, `${title}, Agent finished drawing`);
  return <span className="doc-agent-status" data-kind="done" role="status" aria-label={finished} data-tip={finished}>
    <Check className="doc-status-icon" size={12} aria-hidden />
    <span className="doc-status-label" aria-hidden>{label("已画好", "Drawn")}</span>
  </span>;
}

function PlaybackStatus({ title, job }: { title: string; job: Extract<AgentDrawing, { kind: "playback" }> }) {
  // Reading the integer snapshot skips ticks that would leave the displayed percent unchanged.
  const readPercent = () => Math.floor(job.progress() * 100);
  const percent = useSyncExternalStore(job.subscribe, readPercent, readPercent);
  return <span className="doc-agent-status" data-kind="playback" data-tip={job.info.label}
    role="progressbar" aria-live="off" aria-label={label(`${title}，Agent 作画回放`, `${title}, Agent drawing playback`)}
    aria-description={job.info.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
    <Play className="doc-status-icon" size={12} aria-hidden />
    <span className="doc-status-label">{label("回放中", "Replay")}</span>
    <b className="doc-status-value">{percent}%</b>
    <span className="doc-status-progress" aria-hidden><i style={{ width: `${percent}%` }} /></span>
  </span>;
}
