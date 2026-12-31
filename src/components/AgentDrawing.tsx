import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Pencil, Pin, Scan } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { tabTitle } from "../native";
import { IconButton, label } from "../ui";
import { agentDisplay, agentFailure, agentWriteRejection, decodeStrokes, drawingDuration, isAgentInterruption,
  startDrawing, streamDrawing, STREAM_IDLE_MS } from "../core/agentDrawing";
export type { AgentDisplay } from "../core/agentDrawing";
import type { AgentDrawing, AgentFailure, DrawingOutcome, DrawingSpeed, StreamDrawing } from "../core/agentDrawing";
import { AppError, toAppError, type Result } from "../core/errors";
import { recordDiagnostic } from "../core/diagnostics";
import { agentScopeInfo } from "../core/agentWriteScope";
import { authorizationBoundary, authorizationTargetValid } from "../core/agentAuthorization";
import { acceptBrushTips, stopAgentBrush, validBrushTip, type AgentBrush } from "../core/agentBrushes";
import type { AgentWriteMask, AgentWriteScope } from "../core/agentWriteScope";
import type { DocTab } from "../core/workspace";
import type { CompositeFrameOptions } from "../core/compositor";
import type { PixelDocument } from "../core/types";
import type { AgentRequest } from "../core/bridge";
import { tryClearRecoverySnapshot, saveAgentDraft, saveAgentDraftFromRequest } from "../core/bridge";
import { forgetAgentArchive, recordAgentArchive } from "../core/agentRecovery";
import { withRebasedAttachments } from "../core/metadata/assetPaths";

const speedKey = "pixelpen.agentDrawingSpeed";
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

function initialSpeed(): DrawingSpeed | undefined {
  try {
    const value = localStorage.getItem(speedKey);
    if (value === "instant" || value === "slow" || value === "normal" || value === "fast") return value;
  } catch (error) { recordDiagnostic("agent.speed.load", error, null); }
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
  const [selectedSpeed, setSelectedSpeed] = useState(initialSpeed);
  const [reduced, setReduced] = useState(() => !selectedSpeed && window.matchMedia(reducedMotionQuery).matches);
  const speed: DrawingSpeed = selectedSpeed ?? (reduced ? "instant" : "normal");
  // An earlier render's request can still be waiting for approval or preparing strokes.
  const playbackSpeed = useRef(speed);
  useLayoutEffect(() => { playbackSpeed.current = speed; }, [speed]);
  const [assigned, assign] = useState<string | null>(null);
  const [unseen, setUnseen] = useState<Set<string>>(() => new Set());
  // A short acknowledgement belongs to a specific committed revision. The
  // project list keeps its independent unread marker until the tab is visited.
  const [completedTabs, setCompletedTabs] = useState(() => new Map<string, { revision: number; until: number }>());
  useEffect(() => {
    if (!completedTabs.size) return;
    const earliest = Math.min(...Array.from(completedTabs.values(), item => item.until));
    const timer = setTimeout(() => {
      const now = performance.now();
      setCompletedTabs(old => new Map([...old].filter(([, item]) => item.until > now)));
    }, Math.max(0, Math.ceil(earliest - performance.now())));
    return () => clearTimeout(timer);
  }, [completedTabs]);
  function clearCompletion(id: string) {
    setCompletedTabs(old => {
      if (!old.has(id)) return old;
      const next = new Map(old);
      next.delete(id);
      return next;
    });
  }
  const jobs = useRef(new Map<string, AgentDrawing>());
  useEffect(() => {
    if (selectedSpeed) return;
    const motion = window.matchMedia(reducedMotionQuery);
    const sync = () => {
      setReduced(motion.matches);
      if (!motion.matches) return;
      for (const job of jobs.current.values()) if (job.kind === "playback") job.skip();
    };
    motion.addEventListener("change", sync);
    sync();
    return () => motion.removeEventListener("change", sync);
  }, [selectedSpeed]);
  // The owner may already be publishing an archive. Read requests can only
  // observe the last immutable step that finished publishing successfully.
  const acceptedSteps = useRef(new Map<string, StreamDrawing>());
  const latestTabs = useRef(tabs);
  useLayoutEffect(() => { latestTabs.current = tabs; }, [tabs]);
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
      if (!item || item.revision !== job.target.revision
        || (job.target.authorization && !authorizationTargetValid(job.target.authorization, item))) job.interrupt();
    }
  }, [tabs]);

  function prepareStep(item: DocTab, name: string, previous: StreamDrawing | undefined,
    candidate: PixelDocument, count: number, tip: Parameters<typeof streamDrawing>[5], brushes?: AgentBrush[],
    writeScope?: AgentWriteMask, approval?: Pick<StreamDrawing["target"], "requiresConfirmation" | "authorization">) {
    const { id, revision, activeFrame, activeLayer } = item;
    let timer: ReturnType<typeof setTimeout>;
    const pending = { publishing: false, interrupted: false };
    const target = previous?.target ?? { id, revision, activeFrame, activeLayer, writeScope, ...approval };
    const job: StreamDrawing = streamDrawing(target, name, previous, candidate, count, tip, reason => {
      clearTimeout(timer);
      if (jobs.current.get(id) !== job) return;
      jobs.current.delete(id);
      acceptedSteps.current.delete(id);
      handlers.current.closed?.(job);
      publishJob(id);
      if (reason === "interrupt" && job.info.opCount) {
        if (pending.publishing) pending.interrupted = true;
        else handlers.current.interrupted(job);
      }
      if (reason === "cancel") {
        // Also ordered behind a possible in-flight first stroke.
        const discardFailed = (error: unknown) => {
          if (job.info.opCount) handlers.current.interrupted(job);
          const failure = new AppError("DRAFT_CLEAR_FAILED",
            label("作画已停止，草稿清理失败。", "Drawing stopped. Could not remove the draft."), { cause: error });
          handlers.current.error(failure, id);
          return toAppError(error).message || failure.message;
        };
        const discard = tryClearRecoverySnapshot(job.recoveryId).then(result => {
          if (!result.ok) return discardFailed(result.error);
          forgetAgentArchive(job.recoveryId);
        }, discardFailed);
        pendingDiscards.current.add(discard);
        return discard.finally(() => pendingDiscards.current.delete(discard));
      }
    }, item.doc, brushes);
    return { job, pending, arm: () => { timer = setTimeout(() => handlers.current.idle(job), STREAM_IDLE_MS); } };
  }

  function publishStep(step: ReturnType<typeof prepareStep>, previous?: StreamDrawing) {
    const { job } = step, { id } = job.target;
    jobs.current.set(id, job);
    previous?.retire();
    acceptedSteps.current.set(id, job);
    step.arm();
    if (!previous) { markSeen(id); clearCompletion(id); }
    publishJob(id);
  }

  function stopBrush(id: string, streamId: string, brushId: string): boolean {
    const previous = acceptedSteps.current.get(id);
    // Once the final rename has started, ownership belongs to the staged step.
    // Earlier work still has to prove that its original job is current.
    if (!previous?.info.brushes || previous.streamId !== streamId || jobs.current.get(id) !== previous) return false;
    const item = latestTabs.current.find(t => t.id === id);
    if (!item || item.revision !== previous.target.revision
      || (previous.target.authorization && !authorizationTargetValid(previous.target.authorization, item))) return false;
    const brushes = stopAgentBrush(previous.info.brushes, brushId);
    if (!brushes) return false;
    if (brushes !== previous.info.brushes) {
      publishStep(prepareStep(item, previous.info.label, previous, previous.strokes.preview, 0, null, brushes), previous);
    }
    return true;
  }

  async function acceptStep(item: DocTab, name: string, previous: StreamDrawing | undefined,
    candidate: PixelDocument, count: number, check: () => AgentFailure | undefined, metadata?: string, requestId?: string, writeScope?: AgentWriteMask,
    claim?: () => Promise<AgentFailure | undefined>, approval?: Pick<StreamDrawing["target"], "requiresConfirmation" | "authorization">,
    operationId?: string, brushes?: AgentBrush[]): Promise<Result<StreamDrawing>> {
    const { id } = item;
    if (jobs.current.get(id) !== previous) return agentFailure("CANCELLED", "Stream is no longer current.");
    let tip: Parameters<typeof streamDrawing>[5];
    try {
      tip = metadata ? JSON.parse(metadata) : null;
    } catch (error) {
      return { ok: false, error: toAppError(error, "INVALID_RESPONSE") };
    }
    if (tip !== null && (typeof tip?.cel !== "string" || !tip.cel || !Number.isInteger(tip.x) || !Number.isInteger(tip.y)
      || tip.x < 0 || tip.x >= candidate.width || tip.y < 0 || tip.y >= candidate.height)) {
      return agentFailure("INVALID_RESPONSE", "Invalid stream pen position.");
    }
    const planned = brushes ?? previous?.info.brushes;
    if (planned) {
      if (count && !brushes) return agentFailure("INVALID_RESPONSE", "Missing brush batch state.");
      const updated = acceptBrushTips(candidate, previous?.info.brushes, planned, tip,
        authorizationBoundary(previous?.target.authorization)?.mask ?? previous?.target.writeScope ?? writeScope);
      if (!updated.ok) return updated;
      brushes = updated.value;
      if (tip) tip = { x: tip.x, y: tip.y, cel: tip.cel };
    }
    const step = prepareStep(item, name, previous, candidate, count, tip, brushes, writeScope, approval);
    const { job, pending } = step;
    // An edited final review replaces the archive without adding a stroke or
    // advancing nextSeq. A heartbeat or a single stop keeps the same preview.
    if (count || (previous && candidate !== previous.strokes.preview)) {
      let rejected: AgentFailure | undefined;
      let digest: string | void;
      // A recovery archive can outlive its source tab and all session metadata.
      const accept = () => {
        rejected = check();
        if (!rejected && jobs.current.get(id) !== previous) {
          rejected = agentFailure("CANCELLED", "Stream ended during save.");
        }
        if (rejected) return false;
        // Transfer ownership synchronously with acceptance. A user interrupt
        // during the final rename belongs to this step, not the previous one.
        pending.publishing = true;
        jobs.current.set(id, job);
        return true;
      };
      // An archive may take time to stage. Withdrawn requests must discard
      // that stage without replacing the last accepted draft or its sequence.
      const acceptDraft = claim ? async () => {
        rejected = await claim();
        return rejected ? false : accept();
      } : accept;
      try {
        const draft = withRebasedAttachments(candidate, item.path, null);
        // Rust already computed and staged this candidate for the request. Any
        // attachment rebase changed the document, so only then re-encode it.
        if (requestId && draft === candidate && typeof saveAgentDraftFromRequest === "function") {
          digest = await saveAgentDraftFromRequest(requestId, job.recoveryId, acceptDraft);
        } else {
          digest = await saveAgentDraft(job.recoveryId, draft, acceptDraft);
        }
      } catch (error) {
        if (rejected) {
          // The native stage failed to roll back. The prior accepted step still owns the stream.
          recordDiagnostic("agent.draft.rollback", error, id);
          return rejected;
        }
        if (jobs.current.get(id) !== (pending.publishing ? job : previous)) {
          if (pending.interrupted && previous?.info.opCount) handlers.current.interrupted(previous);
          previous?.retire();
          recordDiagnostic("agent.draft.closed", error, id);
          return agentFailure("CANCELLED", "Stream closed during save. Do not retry.");
        }
        if (pending.publishing) {
          if (previous) jobs.current.set(id, previous);
          else jobs.current.delete(id);
          publishJob(id);
        }
        const cause = toAppError(error);
        if (isAgentInterruption(cause)) return { ok: false, error: cause };
        const failure = cause.code === "DRAFT_SAVE_FAILED" ? cause
          : new AppError("DRAFT_SAVE_FAILED", "DRAFT_SAVE_FAILED: Step not accepted. " + cause.message,
          { cause, details: { causeCode: cause.code } });
        handlers.current.error(failure, id);
        return { ok: false, error: failure };
      }
      if (rejected) return rejected;
      pending.publishing = false;
      recordAgentArchive(job, operationId, digest);
      if (pending.interrupted) handlers.current.interrupted(job);
      if (jobs.current.get(id) !== job) {
        previous?.retire();
        return agentFailure("CANCELLED", "Stream closed during save. Do not retry.");
      }
    }
    publishStep(step, previous);
    return { ok: true, value: job };
  }

  function changeSpeed(value: DrawingSpeed) {
    setSelectedSpeed(value);
    try { localStorage.setItem(speedKey, value); } catch (error) { recordDiagnostic("agent.speed.save", error, null); }
  }

  async function play(id: string, request: AgentRequest, before: PixelDocument, after: PixelDocument,
    metadata?: string, signal?: AbortSignal): Promise<DrawingOutcome | "instant" | AgentFailure> {
    if (signal?.aborted) return agentFailure("CANCELLED", "Drawing withdrawn before playback.");
    if (jobs.current.has(id)) return agentFailure("BUSY", "This tab is already drawing.");
    const currentSpeed = playbackSpeed.current;
    if (!metadata || currentSpeed === "instant") return "instant";
    let strokes: ReturnType<typeof decodeStrokes>;
    try {
      strokes = decodeStrokes(metadata, before, after);
    } catch (error) {
      return { ok: false, error: toAppError(error, "INVALID_RESPONSE") };
    }
    const duration = drawingDuration(strokes.length, currentSpeed, request.durationMs);
    if (!duration) return "instant";
    if (Date.now() + duration >= request.expiresAtMs - 400) {
      return agentFailure("BUSY", "Retry after the current drawing finishes.", { reason: "playbackDeadline", duration });
    }
    const job = startDrawing(strokes, duration, request.label?.trim() || label("Agent 作画", "Agent drawing"));
    const cancel = () => job.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    jobs.current.set(id, job);
    markSeen(id);
    clearCompletion(id);
    publishJob(id);
    try {
      return await job.finished;
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (jobs.current.get(id) === job) {
        jobs.current.delete(id);
        publishJob(id);
      }
    }
  }

  function forget(id: string) {
    const job = jobs.current.get(id);
    interruptDrawing(job);
    markSeen(id);
    clearCompletion(id);
    assign(old => old === id ? null : old);
  }
  // A menu may follow ordinary appends, but a stop invalidates earlier
  // whole-group actions even when the stream ID and op count are unchanged.
  function current(id: string, expected?: AgentDrawing) {
    const latest = jobs.current.get(id);
    if (!expected || latest === expected) return latest;
    if (latest?.kind !== "stream" || expected.kind !== "stream" || latest.streamId !== expected.streamId) return;
    const prior = expected.info.brushes;
    if (latest.info.brushes?.some((b, i) => b.stopped !== prior?.[i]?.stopped)) return;
    return latest;
  }
  return {
    speed, changeSpeed, assigned, assign, unseen, drawings, displayedDraft, play, forget, acceptStep, stopBrush, current,
    get playbackSpeed() { return playbackSpeed.current; },
    accepted: (id: string) => acceptedSteps.current.get(id),
    cancel: (id: string, expected: AgentDrawing) => { void current(id, expected)?.cancel(); },
    interrupt: (id: string, expected?: AgentDrawing) => interruptDrawing(current(id, expected)),
    interruptAll: () => { for (const job of jobs.current.values()) interruptDrawing(job); },
    waitForDiscards: async () => (await Promise.all(pendingDiscards.current)).every(error => error === undefined),
    completedTabs,
    completed: (id: string, revision: number, background: boolean) => {
      const until = performance.now() + 3000;
      setCompletedTabs(old => new Map(old).set(id, { revision, until }));
      if (background) setUnseen(old => new Set(old).add(id));
    },
  };
}

export function agentHandoff(item: DocTab, readOnly: boolean, lockedTabs: ReadonlySet<string>, scope?: AgentWriteScope, scopedApproval = false) {
  const writeScope = scope && agentScopeInfo(item.doc, scope);
  const context = JSON.stringify({
    tabId: item.id, expectedRevision: item.revision, frame: item.activeFrame, layer: item.doc.layers[item.activeLayer]?.id,
    writeScope,
  });
  const lang = label("zh", "en");
  const status = `pixelpen_live_status(${JSON.stringify({ lang })})`;
  const light = JSON.stringify({ lang, topic: "light" });
  const figure = JSON.stringify({ lang, topics: ["character", "style", "light"], includeOverview: false });
  const guidance = [
    label(`先用 ${status} 核对权限，读 artGuide.guide 完整总览，无需再取。全程绑定此 tabId，不切换焦点。目标不符即停。`,
      `First call ${status} to check permissions and read the full overview in artGuide.guide. Keep this tabId and focus unchanged. Stop on a target mismatch.`),
    label(`只在需要专题时调用 pixelpen_art_guide。光影用 ${light}，人物用 ${figure}。可复用本会话同服务、同 guideVersion、同语言已读的对应专题。`,
      `Call pixelpen_art_guide only as needed. Use ${light} for shading or ${figure} for figures. Reuse matching topics from this chat for the same server, guideVersion and language.`),
    label("旧版先查 tools/list，不支持 lang 就省略。状态缺总览时，指导工具用 {} 或单个 topic。",
      'On older servers check tools/list. If status lacks the overview, request {"lang":"en"} or one topic. Omit unsupported lang and use {} for the default overview.'),
  ];
  const inspect = label("再用 pixelpen_live_inspect 核对此 tabId 的 revision、帧（从 0 开始）和图层。",
    "Then use pixelpen_live_inspect with this tabId to check the revision, zero-based frame and layer.");
  if (agentWriteRejection(item.id, readOnly, lockedTabs) || writeScope?.valid === false) {
    return [
      label("PixelPen 只读评审", "PixelPen read-only review") + " " + JSON.stringify(tabTitle(item)) + " " + context,
      readOnly ? label("本次会话只读。", "This session is read-only.")
        : writeScope?.valid === false ? label("写入范围失效，请先重新设置。", "The write scope needs to be set again.")
        : label("此标签已锁定 Agent 写入。", "Agent writes are locked for this tab."),
      ...guidance, inspect,
      label("用 pixelpen_live_preview 查看原画，只给评审意见，不新建或修改任何内容。",
        "View the original with pixelpen_live_preview and give feedback only. No writes or new tabs."),
    ].join("\n");
  }
  return [
    label("PixelPen 指定作画标签", "PixelPen drawing target") + " " + JSON.stringify(tabTitle(item)) + " " + context,
    ...guidance,
    label("遵循指定画风、色板和范围，保护其他区域、帧和图层。评图只给意见，不写入。",
      "Respect the requested style, palette and scope. Protect other areas, frames and layers. Critique is read-only."),
    label("作画时参考该标签 brushPolicy 的 suggestedBrushes，不超过 maxBrushes。简单任务或没有 brushPolicy 时用单笔。",
      "For drawing, check this tab’s brushPolicy. Use suggestedBrushes up to maxBrushes. Use one brush for simple work or when brushPolicy is absent."),
    inspect + (writeScope ? label("用 region 查看 regionMask，1 为选中。", " Request a region to check regionMask (1 selected).") : ""),
    label("作画或精修且可写时，立即发 pixelpen_live_stream begin，带 tabId，expectedRevision 用刚读的 revision。",
      "To draw or refine with write access, immediately send pixelpen_live_stream begin with tabId and the inspected revision as expectedRevision."),
    scopedApproval ? label("单笔发空 begin 等待授权。用返回的 tabId、streamId 再 inspect 核对 writeScope，仅在授权帧、图层和选区画像素。范围变化即停，finish 后等待审阅。",
      "For one brush, send an empty begin for approval. Inspect again with tabId and streamId to verify writeScope. Use only authorized raster strokes. Stop on scope changes. Await review after finish.")
    : writeScope ? label("单笔仅画像素，每笔从 writeScope.frames 和 layerId 指定 frame、layer。选区外自动裁掉，禁止结构修改和直接覆盖工程。",
      "For one brush, specify frame and layer from writeScope.frames and layerId on every raster stroke. Ink is clipped. No structural edits or direct file overwrite.")
    : label("单笔可在 begin 中先带 addLayer、addFrame、setTags 等结构准备。",
      "For one brush, optional setup ops such as addLayer, addFrame or setTags precede strokes in begin."),
    label("逐段生成即 append，沿用 tabId、streamId 和 seq=nextSeq。用 heartbeat 保活，带两个 ID 用 pixelpen_live_preview 看草稿（region 看局部），pixelpen_live_compare 对比后 finish。仅 autosave.kind=project 表示已写回原工程。遇 CANCELLED 或 WRITE_SCOPE 即停。",
      "Append as generated with tabId, streamId and seq=nextSeq. Use heartbeat during pauses. Check pixelpen_live_preview with both IDs (region for details) and pixelpen_live_compare before finish. Only autosave.kind=project confirms a file save. Stop on CANCELLED or WRITE_SCOPE."),
    label("多笔由一个协调者顺序写同一条流。begin 加 brushes 数组，不带 ops。每笔指定 id、简短任务名 name、frame、layer，同帧同层用不相交的 bounds={x,y,w,h}。范围内发 batches=[{brushId,ops}]，组内像素操作省略 frame、layer。换任务首组发 {brushId,name,ops}，保持 ID 和范围。跳过 stopped 的笔，保留已画内容。用下一序号 finish，等待整组审阅。按 brushes[].applied 核对采用结果，opCount 只计已接收指令，未采用的笔不要自动重画。",
      "For multiple brushes, one coordinator writes a single stream in order. Add brushes to begin without ops. Give each an id, short task name, frame and layer. Use disjoint bounds={x,y,w,h} on the same frame and layer. Send batches=[{brushId,ops}] within scope. Omit frame and layer from raster ops. For a new task send {brushId,name,ops} with its first strokes, keeping ID and scope. Skip stopped brushes and keep their work. Finish with the next sequence and await group review. Check brushes[].applied. opCount counts received operations. Never automatically redraw excluded brushes."),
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
    const preview = job.strokes.preview;
    const brushes = job.kind === "stream" ? job.info.brushes?.filter(b => b.frame === frame && b.tip && validBrushTip(preview, b, b.tip)) : undefined;
    return { pixels: job.strokes.render(frame, variant, refs), cursor: brushes ? null : job.strokes.tip(frame),
      doc: preview, frame, ...(brushes && { brushes }) };
  }, [job, progress, frame, variant, refs, doc?.width, doc?.height]);
}

type BadgeProps = { job?: AgentDrawing; assigned: boolean; unseen: boolean; limited?: boolean };
export function DrawingBadge({ limited, ...activity }: BadgeProps) {
  const hint = label("已限定 Agent 写入范围", "Agent edits limited to a selection");
  return <>
    {limited && <Scan className="doc-pin" size={12} data-tip={hint} aria-label={hint} />}
    <DrawingActivity {...activity} />
  </>;
}

function DrawingActivity({ job, assigned, unseen }: BadgeProps) {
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

export type DrawingAction = {
  text: string; icon: LucideIcon; action: () => void; disabled?: boolean;
  button?: { kind: "finish" | "stop" | "discard"; caption: string };
};

export function DrawingActions({ actions }: { actions: DrawingAction[] }) {
  return <div className="doc-agent-actions" role="group" aria-label={label("Agent 作画操作", "Agent drawing actions")}
    data-draft={actions.some(item => item.button) || undefined}>
    {actions.map(({ text, icon, action, disabled, button }) =>
      <IconButton key={button?.kind ?? icon.displayName ?? text} icon={icon} title={text} click={action} disabled={disabled}
        className={button && "draft-" + button.kind}>
        {button && <span>{button.caption}</span>}
      </IconButton>)}
  </div>;
}
