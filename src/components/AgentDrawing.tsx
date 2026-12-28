import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Pencil, Pin } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { tabTitle } from "../native";
import { IconButton, label } from "../ui";
import { agentDisplay, decodeStrokes, drawingDuration, startDrawing, streamDrawing, STREAM_IDLE_MS } from "../core/agentDrawing";
export type { AgentDisplay } from "../core/agentDrawing";
import type { AgentDrawing, DrawingOutcome, DrawingSpeed, StreamDrawing } from "../core/agentDrawing";
import type { DocTab } from "../core/workspace";
import type { CompositeFrameOptions } from "../core/compositor";
import type { PixelDocument } from "../core/types";
import type { AgentRequest } from "../core/bridge";
import { clearRecoverySnapshot, saveAgentDraft } from "../core/bridge";
import { withRebasedAttachments } from "../core/metadata/assetPaths";

const speedKey = "pixelpen.agentDrawingSpeed";

function initialSpeed(): DrawingSpeed {
  try {
    const value = localStorage.getItem(speedKey);
    if (value === "instant" || value === "slow" || value === "normal" || value === "fast") return value;
  } catch { /* Web storage may be unavailable. */ }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "normal";
}

type StreamEvents = {
  closed?: (job: StreamDrawing) => void;
  idle: (job: StreamDrawing) => void;
  interrupted: (job: StreamDrawing) => void;
  error: (error: unknown, tabId: string) => void;
};

export function interruptDrawing(job: AgentDrawing | undefined) {
  if (!job) return;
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
  const pendingDiscards = useRef(new Set<Promise<void | string>>());
  const [drawings, publish] = useState(() => new Map(jobs.current));
  // Menus can outlive a render. Save the displayed step, even when the next
  // step already owns cancellation while its archive is still being published.
  const displayed = useRef(drawings);
  useLayoutEffect(() => { displayed.current = drawings; }, [drawings]);
  function displayedDraft(job: StreamDrawing) {
    const shown = displayed.current.get(job.target.id);
    if (shown?.kind === "stream" && shown.streamId === job.streamId && shown.info.opCount) return shown.strokes.preview;
  }

  function publishJob(id: string) {
    // Another tab may still be publishing its staged archive. Only expose the
    // requested tab, never a provisional job from a different write queue.
    const job = jobs.current.get(id);
    publish(old => {
      if (old.get(id) === job) return old;
      const next = new Map(old);
      if (job) next.set(id, job);
      else next.delete(id);
      return next;
    });
  }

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

  // Frame and layer navigation only change the editor's view. A real edit
  // invalidates the stream and keeps its last accepted draft in recovery.
  useEffect(() => {
    for (const job of jobs.current.values()) {
      if (job.kind !== "stream") continue;
      const item = tabs.find(t => t.id === job.target.id);
      if (!item || item.revision !== job.target.revision) job.interrupt();
    }
  }, [tabs]);

  async function acceptStep(item: DocTab, name: string, previous: StreamDrawing | undefined,
    candidate: PixelDocument, count: number, check: () => void, metadata?: string) {
    const { id, revision, activeFrame, activeLayer } = item;
    if (jobs.current.get(id) !== previous) throw new Error("CANCELLED: Stream is no longer current.");
    const tip = metadata ? JSON.parse(metadata) : null;
    let timer: ReturnType<typeof setTimeout>;
    let publishing = false, interrupted = false;
    const target = previous?.target ?? { id, revision, activeFrame, activeLayer };
    const job: StreamDrawing = streamDrawing(target, name, previous, candidate, count, tip, reason => {
      clearTimeout(timer);
      if (jobs.current.get(id) !== job) return;
      jobs.current.delete(id);
      handlers.current.closed?.(job);
      publishJob(id);
      if (reason === "interrupt" && job.info.opCount) {
        if (publishing) interrupted = true;
        else handlers.current.interrupted(job);
      }
      if (reason === "cancel") {
        // Also ordered behind a possible in-flight first stroke.
        const discard = clearRecoverySnapshot(job.recoveryId).catch(error => {
          if (job.info.opCount) handlers.current.interrupted(job);
          handlers.current.error(label("作画已停止，草稿清理失败 · ", "Drawing stopped. Could not remove draft · ") + String(error), id);
          return String(error);
        });
        pendingDiscards.current.add(discard);
        return discard.finally(() => pendingDiscards.current.delete(discard));
      }
    }, item.doc);
    if (count) {
      let rejected = false;
      try {
        // A recovery archive can outlive its source tab and all session metadata.
        await saveAgentDraft(job.recoveryId, withRebasedAttachments(candidate, item.path, null), () => {
          rejected = true;
          check();
          if (jobs.current.get(id) !== previous) throw new Error("CANCELLED: Stream ended during save.");
          rejected = false;
          // Transfer ownership synchronously with acceptance. A user interrupt
          // during the final rename belongs to this step, not the previous one.
          publishing = true;
          jobs.current.set(id, job);
        });
      } catch (error) {
        if (rejected) throw error;
        if (jobs.current.get(id) !== (publishing ? job : previous)) {
          if (interrupted && previous?.info.opCount) handlers.current.interrupted(previous);
          previous?.retire();
          throw new Error("CANCELLED: Stream closed during save. Do not retry.");
        }
        if (publishing) {
          if (previous) jobs.current.set(id, previous);
          else jobs.current.delete(id);
          publishJob(id);
        }
        handlers.current.error(label("Agent 草稿保存失败，本段未接收 · ", "Draft save failed. Step rejected · ") + String(error), id);
        throw new Error("DRAFT_SAVE_FAILED: Step not accepted. " + String(error));
      }
      publishing = false;
      previous?.retire();
      if (interrupted) handlers.current.interrupted(job);
      if (jobs.current.get(id) !== job) throw new Error("CANCELLED: Stream closed during save. Do not retry.");
    } else {
      jobs.current.set(id, job);
    }
    timer = setTimeout(() => handlers.current.idle(job), STREAM_IDLE_MS);
    if (!previous) markSeen(id);
    publishJob(id);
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
    publishJob(id);
    try {
      return await job.finished;
    } finally {
      jobs.current.delete(id);
      publishJob(id);
    }
  }

  function forget(id: string) {
    const job = jobs.current.get(id);
    interruptDrawing(job);
    markSeen(id);
    assign(old => old === id ? null : old);
  }
  // A menu may outlive a step. Only act on the same job, even after another append.
  function current(id: string, expected?: AgentDrawing) {
    const latest = jobs.current.get(id);
    if (!expected || latest === expected || (latest?.kind === "stream" && expected.kind === "stream"
      && latest.streamId === expected.streamId)) return latest;
  }
  return {
    speed, changeSpeed, assigned, assign, unseen, drawings, displayedDraft, play, forget, acceptStep, current,
    cancel: (id: string, expected: AgentDrawing) => { void current(id, expected)?.cancel(); },
    interrupt: (id: string, expected?: AgentDrawing) => interruptDrawing(current(id, expected)),
    interruptAll: () => { for (const job of jobs.current.values()) interruptDrawing(job); },
    waitForDiscards: async () => (await Promise.all(pendingDiscards.current)).every(error => error === undefined),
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
    label("按需选读 pixelpen_art_guide。用户指定的画风、色板和范围优先。仅评图时不启动绘画。参照同屏资产，精修保护其他区域、帧和图层。整帧默认 32 色以内，保留必要外线与遮挡线。人物按需查 character、style、light，核对同向素体、比例、锚点、承重脚、肩肘腕和髋膝踝。手势看掌心朝向和接触，步态看地面脚位如何投到画面，装备转向时重看可见面。道具只对成对结构查对称，再按光向受光。用剪影、灰度、原色原大和实际背景复查。",
      "Choose relevant pixelpen_art_guide topics. Follow the requested style, palette and scope. For critique only, do not start drawing. Match comparable assets and protect other areas, layers and frames. Default to at most 32 visible colors per composite frame. Keep useful outlines and overlap lines. For figures consult character, style and light as needed. Check same-view pose, proportions, pivot, support and joints. Read gestures from palm orientation and contact. Project foot placement from the ground plane. Check which faces of turning gear are visible. Check symmetry only for paired parts of props, then shade by light direction. Review silhouette, grayscale and native-size color on actual backgrounds."),
    readOnly
      ? label("本次会话只读，请只给出建议。", "This session is read-only. Only suggest changes.")
      : label("需要作画时使用 pixelpen_live_stream 边生成边画。立即用 tabId 和 expectedRevision 发 begin，每画好一小段就 append，始终使用返回的 tabId、streamId 和 seq=nextSeq。用 pixelpen_live_preview 携带两个 ID 查看草稿，完成后 finish。仅在 autosave.kind 为 project 时报告已写回原工程。遇到 CANCELLED 就停止。",
        "When drawing, use pixelpen_live_stream. Begin immediately with tabId and expectedRevision. Append each small group as you generate it. Use returned tabId, streamId and seq=nextSeq. Check the draft via pixelpen_live_preview with both IDs, then finish. Only report a project file save when autosave.kind is project. Stop on CANCELLED."),
  ].join("\n");
}

const idleProgress = () => 0;
const idleSubscription = () => () => {};

export function useAgentDisplay(job: AgentDrawing | undefined, doc: PixelDocument, mode: "thumbnail" | "live" = "thumbnail") {
  const playback = job?.kind === "playback" ? job : undefined;
  const progress = useSyncExternalStore(
    (mode === "live" ? playback?.subscribe : playback?.subscribeThumbnails) ?? idleSubscription,
    (mode === "live" ? playback?.progress : playback?.thumbnailProgress) ?? idleProgress,
  );
  return useMemo(() => job ? agentDisplay(job, doc) : null, [job, progress, doc]);
}

export function useAgentFrame(job: AgentDrawing | undefined, doc: PixelDocument | null, index: number, variant: string | null,
  refs?: CompositeFrameOptions["referenceImages"]) {
  const playback = job?.kind === "playback" ? job : undefined;
  const progress = useSyncExternalStore(playback?.subscribe ?? idleSubscription, playback?.progress ?? idleProgress);
  const frame = job && doc?.frames[index] ? job.strokes.frameIndex(doc.frames[index].id) : -1;
  return useMemo(() => {
    if (!job || !doc || frame < 0 || doc.width !== job.strokes.preview.width || doc.height !== job.strokes.preview.height) return null;
    return { pixels: job.strokes.render(frame, variant, refs), cursor: job.strokes.tip(frame), doc: job.strokes.preview, frame };
  }, [job, progress, frame, variant, refs, doc?.width, doc?.height]);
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

export type DrawingAction = { text: string; icon: LucideIcon; action: () => void; disabled?: boolean };

export function DrawingActions({ actions }: { actions: DrawingAction[] }) {
  return <div className="doc-agent-actions">
    {actions.map(({ text, icon, action, disabled }) =>
      <IconButton key={icon.displayName ?? text} icon={icon} title={text} click={action} disabled={disabled} />)}
  </div>;
}
