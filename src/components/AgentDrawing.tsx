import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Pencil, Pin, SkipForward, Square } from "lucide-react";
import { tabTitle } from "../native";
import { IconButton, label } from "../ui";
import { decodeStrokes, drawingDuration, startDrawing, streamDrawing, STREAM_IDLE_MS } from "../core/agentDrawing";
import type { AgentDrawing, DrawingOutcome, DrawingSpeed, StreamDrawing } from "../core/agentDrawing";
import type { DocTab } from "../core/workspace";
import type { CompositeFrameOptions } from "../core/compositor";
import type { PixelDocument } from "../core/types";
import type { AgentRequest } from "../core/bridge";
import { clearRecoverySnapshot, saveRecoverySnapshot } from "../core/bridge";

const speedKey = "pixelpen.agentDrawingSpeed";

function initialSpeed(): DrawingSpeed {
  try {
    const value = localStorage.getItem(speedKey);
    if (value === "instant" || value === "slow" || value === "normal" || value === "fast") return value;
  } catch { /* Web storage may be unavailable. */ }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "normal";
}

type StreamEvents = {
  idle: (job: StreamDrawing) => void;
  interrupted: (job: StreamDrawing) => void;
  error: (error: unknown) => void;
};

function interrupt(job: AgentDrawing) {
  if (job.kind === "stream") job.interrupt();
  else job.cancel();
}

export function useAgentDrawings(activeId: string | null, tabs: readonly DocTab[], events: StreamEvents) {
  const handlers = useRef(events);
  handlers.current = events;
  const [speed, setSpeed] = useState(initialSpeed);
  const [assigned, assign] = useState<string | null>(null);
  const [unseen, setUnseen] = useState<Set<string>>(() => new Set());
  const jobs = useRef(new Map<string, AgentDrawing>());
  const [drawings, publish] = useState(() => new Map(jobs.current));

  function markSeen(id: string) {
    setUnseen(old => {
      if (!old.has(id)) return old;
      const next = new Set(old);
      next.delete(id);
      return next;
    });
  }
  useEffect(() => { if (activeId) markSeen(activeId); }, [activeId]);
  useEffect(() => {
    const current = jobs.current;
    return () => { for (const job of current.values()) job.kind === "stream" ? job.retire() : job.cancel(); };
  }, []);

  // Only edits or navigation inside the target make its draft stale. Switching
  // projects does not affect it. A stale draft stays available in recovery.
  useEffect(() => {
    for (const job of jobs.current.values()) {
      if (job.kind !== "stream") continue;
      const item = tabs.find(t => t.id === job.target.id);
      if (!item || item.revision !== job.target.revision || item.activeFrame !== job.target.activeFrame ||
        item.activeLayer !== job.target.activeLayer) job.interrupt();
    }
  }, [tabs]);

  async function acceptStep(item: DocTab, name: string, previous: StreamDrawing | undefined,
    candidate: PixelDocument, count: number, check: () => void, metadata?: string) {
    const { id, revision, activeFrame, activeLayer } = item;
    if (jobs.current.get(id) !== previous) throw new Error("CANCELLED: Stream is no longer current.");
    const tip = metadata ? JSON.parse(metadata) : null;
    let timer: ReturnType<typeof setTimeout>;
    const job: StreamDrawing = streamDrawing({ id, revision, activeFrame, activeLayer }, name, previous, candidate, count, tip, reason => {
      clearTimeout(timer);
      if (jobs.current.get(id) !== job) return;
      jobs.current.delete(id);
      publish(new Map(jobs.current));
      if (reason === "interrupt" && job.info.opCount) handlers.current.interrupted(job);
      if (reason === "cancel") {
        // Also ordered behind a possible in-flight first stroke.
        return clearRecoverySnapshot(job.recoveryId).catch(error => {
          if (job.info.opCount) handlers.current.interrupted(job);
          handlers.current.error(label("作画已停止，草稿清理失败 · ", "Drawing stopped. Could not remove draft · ") + String(error));
          return String(error);
        });
      }
    });
    // Reuse the atomic PXP writer and its per-ID queue. Never rotate a user's
    // ordinary recovery records with transient ink, even if the tab is dirty.
    if (count) {
      try {
        await saveRecoverySnapshot(job.recoveryId, candidate);
      } catch (error) {
        handlers.current.error(label("Agent 草稿保存失败，本段未接收 · ", "Draft save failed. Step rejected · ") + String(error));
        throw new Error("DRAFT_SAVE_FAILED: Step not accepted. " + String(error));
      }
      try {
        check();
        if (jobs.current.get(id) !== previous) throw new Error("CANCELLED: Stream ended during save.");
      } catch (error) {
        // Never resurrect a cancelled stream or accept an expired request.
        if (!previous?.info.opCount) await clearRecoverySnapshot(job.recoveryId);
        else if (jobs.current.get(id) === previous) await saveRecoverySnapshot(job.recoveryId, previous.strokes.preview);
        throw error;
      }
    }
    timer = setTimeout(() => handlers.current.idle(job), STREAM_IDLE_MS);
    jobs.current.set(id, job);
    // Disarm the previous expiry timer after swapping in the new immutable state.
    previous?.retire();
    if (!previous) markSeen(id);
    publish(new Map(jobs.current));
    return job;
  }

  function changeSpeed(value: DrawingSpeed) {
    setSpeed(value);
    try { localStorage.setItem(speedKey, value); } catch { /* Keep the session value. */ }
  }

  async function play(id: string, request: AgentRequest, before: PixelDocument, after: PixelDocument,
    metadata?: string): Promise<DrawingOutcome | "instant"> {
    if (!metadata || speed === "instant") return "instant";
    const strokes = decodeStrokes(metadata, before, after);
    const duration = drawingDuration(strokes.length, speed, request.durationMs);
    if (!duration) return "instant";
    if (Date.now() + duration >= request.expiresAtMs - 400) throw new Error("BUSY: Retry after the current drawing finishes.");
    const job = startDrawing(strokes, duration, request.label?.trim() || label("Agent 作画", "Agent drawing"));
    jobs.current.set(id, job);
    markSeen(id);
    publish(new Map(jobs.current));
    try {
      return await job.finished;
    } finally {
      jobs.current.delete(id);
      publish(new Map(jobs.current));
    }
  }

  function forget(id: string) {
    const job = jobs.current.get(id);
    if (job) interrupt(job);
    markSeen(id);
    assign(old => old === id ? null : old);
  }
  return {
    speed, changeSpeed, assigned, assign, unseen, drawings, play, forget, acceptStep,
    current: (id: string) => jobs.current.get(id),
    interrupt: (id: string) => { const job = jobs.current.get(id); if (job) interrupt(job); },
    interruptAll: () => { for (const job of jobs.current.values()) interrupt(job); },
    completed: (id: string) => setUnseen(old => new Set(old).add(id)),
  };
}

export function agentHandoff(item: DocTab, readOnly: boolean) {
  const context = JSON.stringify({
    tabId: item.id, expectedRevision: item.revision, frame: item.activeFrame, layer: item.doc.layers[item.activeLayer]?.id,
  });
  return [
    label("PixelPen 指定作画标签", "PixelPen drawing target") + " " + JSON.stringify(tabTitle(item)) + " " + context,
    label("先用 pixelpen_live_status 核对可写状态和目标，再用 pixelpen_live_inspect 获取版本。全程绑定此 tabId，帧号从 0 开始。",
      "Check the target and write access via pixelpen_live_status, then get the revision via pixelpen_live_inspect. Keep this tabId. Frames are zero-based."),
    label("按 pixelpen_art_guide 指导，用户指定的画风、色板和范围优先。整帧默认 32 色以内，保留必要外线和遮挡线，避免逐件圈边。人物查 character、style 和 light。按同屏参照选画法、服饰及 2、3、3.5 或 3.5+ 头身。核对同向素体、锚点、承重脚、肩肘腕和髋膝踝。区分披风和下摆，按脚形定鞋，检查眼睛大小与发束层次，先用姿态传情，按需画表情。道具查 materials，先搭对称结构再按光向精修。用剪影、灰度和原色原大复查。",
      "Use pixelpen_art_guide and the requested style, palette and scope. Default to 32 visible colors or fewer per frame. Keep useful contours and overlap lines without outlining every part. For characters use character, style and light. Match rendering, costume and proportions (2, 3, 3.5 or more heads). Check pose, pivot, support, joints, eyes and layered hair. Separate cape and hem, fit shoes to the feet and express mood through pose before facial details. For props use materials to build symmetric forms before shading. Review silhouette, grayscale and native-size color."),
    readOnly
      ? label("本次会话只读，请只给出建议。", "This session is read-only. Only suggest changes.")
      : label("使用 pixelpen_live_stream 边生成边画。立即用 tabId 和 expectedRevision 发 begin，每画好一小段就 append，始终使用返回的 tabId、streamId 和 seq=nextSeq。用 pixelpen_live_preview 携带两个 ID 查看草稿，完成后 finish。仅在 autosave.kind 为 project 时报告已写回原工程。遇到 CANCELLED 就停止。",
        "Use pixelpen_live_stream. Begin immediately with tabId and expectedRevision. Append each small group as you generate it. Use returned tabId, streamId and seq=nextSeq. Check the draft via pixelpen_live_preview with streamId, then finish. Only report a project file save when autosave.kind is project. Stop on CANCELLED."),
  ].join("\n");
}

const idleProgress = () => 0;
const idleSubscription = () => () => {};

export function useAgentFrame(job: AgentDrawing | undefined, doc: PixelDocument, index: number, variant: string | null,
  refs?: CompositeFrameOptions["referenceImages"]) {
  const playback = job?.kind === "playback" ? job : undefined;
  const progress = useSyncExternalStore(playback?.subscribe ?? idleSubscription, playback?.progress ?? idleProgress);
  const frame = job?.strokes.frameIndex(doc.frames[index].id) ?? -1;
  return useMemo(() => {
    if (!job || frame < 0 || doc.width !== job.strokes.preview.width || doc.height !== job.strokes.preview.height) return null;
    return { pixels: job.strokes.render(frame, variant, refs), cursor: job.strokes.tip(frame) };
  }, [job, progress, frame, variant, refs, doc.width, doc.height]);
}

export function DrawingBadge({ job, assigned, unseen }: { job?: AgentDrawing; assigned: boolean; unseen: boolean }) {
  if (job?.kind === "stream") {
    const count = job.info.opCount;
    const tip = count ? job.info.label + label(" · 草稿已实时保存", " · Draft autosaved") : job.info.label;
    return <span className="doc-agent" data-tip={tip} role="status" data-stream-count={count}
      aria-label={label("Agent 正在实时作画", "Agent drawing live")}>
      <Pencil size={12} aria-hidden />{label("实时作画", "Live")}<b>{count ? label(count + " 笔", String(count)) : label("等待落笔", "Ready")}</b>
    </span>;
  }
  if (job) return <DrawingProgress job={job} />;
  if (unseen) return <span className="doc-agent"><Check size={12} />{label("已画好", "Drawn")}</span>;
  if (!assigned) return null;
  const hint = label("已指定为 Agent 作画标签", "Assigned to Agent");
  return <Pin size={12} className="doc-pin" data-tip={hint} aria-label={hint} />;
}

function DrawingProgress({ job }: { job: Extract<AgentDrawing, { kind: "playback" }> }) {
  const percent = Math.floor(useSyncExternalStore(job.subscribe, job.progress) * 100);
  return <span className="doc-agent" data-tip={job.info.label} role="progressbar" aria-valuenow={percent}
    aria-label={label("Agent 正在作画", "Agent drawing")}>
    <Pencil size={12} aria-hidden />{label("正在作画", "Drawing")}<b>{percent}%</b>
  </span>;
}

export function DrawingActions({ job, onKeep }: { job: AgentDrawing; onKeep: () => void }) {
  return <div className="doc-agent-actions">
    {job.kind === "stream"
      ? <IconButton icon={Check} title={label("保留已画部分并结束", "Keep current strokes and finish")} click={onKeep} />
      : <IconButton icon={SkipForward} title={label("立即完成作画", "Finish drawing now")} click={job.skip} />}
    <IconButton icon={Square} title={label("取消本次作画，保留原图", "Cancel drawing and keep original")} click={job.cancel} />
  </div>;
}
