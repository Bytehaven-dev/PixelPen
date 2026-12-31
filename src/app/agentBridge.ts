import { agentFailure, canSaveAgentProject, isAgentInterruption, needsAgentWriteConfirmation, resolveAgentTarget, validateStream } from "../core/agentDrawing";
import type { AgentFailure, StreamDrawing, StreamSave } from "../core/agentDrawing";
import { authorizationBoundary, prepareAuthorization, prepareBrushAuthorization, reviewTargetValid, verifyAuthorization } from "../core/agentAuthorization";
import { validateBrushStep, type AgentBrush, type BrushSpec } from "../core/agentBrushes";
import { reviewedBrushes, reviewBrushSelection } from "../core/agentBrushReview";
import { sanitizeBrushLimit } from "../core/agentBrushPolicy";
import type { AgentAuthorization } from "../core/agentAuthorization";
import { agentScopeInfo, type AgentWriteScope } from "../core/agentWriteScope";
import type { AgentReview } from "../core/agentCompare";
import type { AgentPhase } from "../core/agentRuntime";
import { forgetAgentArchive } from "../core/agentRecovery";
import { AppError, toAppError, type Result } from "../core/errors";
import { archiveUpgradeReasons } from "../core/fileReview";
import { recordDiagnostic } from "../core/diagnostics";
import { isTabDirty, markSaved, type DocTab, type WorkspaceState } from "../core/workspace";
import type { AgentRequest } from "../core/bridge";
import { buildAgentProject, creationLabel, matchesCreationTarget } from "../core/agentProjects";
import type { PixelDocument } from "../core/types";
import type { NoticeOptions } from "../core/statusBar";
import type { AgentDecision, AgentWritePrompt } from "../components/AgentApproval";
import type { useAgentDrawings } from "../components/AgentDrawing";
import type { CloseState } from "./model";

type Ref<T> = { readonly current: T };
type Finished = { revision: number; autosave: StreamSave; brushes?: ReturnType<typeof reviewedBrushes> };
type AgentTransport = Pick<typeof import("../core/bridge"), "confirmAgentRequest" | "completeAgentCompareRequest"
  | "tryCompleteAgentOpRequest" | "checkAgentWrite" | "confirmAgentStream" | "confirmAgentOpRequest"
  | "rejectAgentOpRequest" | "markSelfSavedPath" | "tryClearRecoverySnapshot">;

type AgentBridgeContext = {
  bridge: AgentTransport;
  agent: Pick<ReturnType<typeof useAgentDrawings>, "current" | "accepted" | "assigned" | "acceptStep" | "play" | "playbackSpeed">;
  workspace: Ref<WorkspaceState>;
  closeState: Ref<CloseState>;
  fileQueues: Ref<ReadonlyMap<string, { liveWrite?: boolean }>>;
  agentReadOnlyRef: Ref<boolean>;
  agentConfirmWritesRef: Ref<boolean>;
  brushLimitRef?: Ref<number>;
  agentLockedRef: Ref<ReadonlySet<string>>;
  agentScopesRef: Ref<ReadonlyMap<string, AgentWriteScope>>;
  agentPolicyEpoch: Ref<ReadonlyMap<string, number>>;
  scopedApprovalRef: Ref<boolean>;
  resumeTargets: Ref<ReadonlyMap<string, unknown>>;
  agentReviews: Ref<ReadonlyMap<string, AgentReview>>;
  draftsDuringScan: Ref<Set<string> | null>;
  waitingForDemoInk: Ref<Set<string>>;
  frameRange: readonly string[];
  tab(id: string): DocTab | undefined;
  pathKey(path: string): string;
  currentDoc(tab: DocTab): PixelDocument;
  tabTitle(tab: DocTab): string;
  manualEditPending(id: string): boolean;
  setPlaying(value: boolean): void;
  freshDocument: typeof import("./model").freshDocument;
  openFile(path: string): Promise<Result<{ doc: PixelDocument; destination?: string; diskVersion?: string }>>;
  addAgentTab(doc: PixelDocument, path: string | null, diskVersion?: string):
    Promise<Result<{ id: string; revision: number; point: symbol }>>;
  /** Remove a tab that this request published and that the user has not touched. */
  removeAgentTab?(id: string, revision: number): Promise<boolean> | boolean;
  agentWorkspaceEpoch: Ref<number>;
  enqueueFile<T>(id: string, task: () => Promise<T>, target?: undefined, liveWrite?: boolean): Promise<T>;
  agentPhase(requestId: string, stage: AgentPhase, tabId?: string): void;
  askAgentWriteConfirmation(detail: Omit<AgentWritePrompt, "id" | "resolve" | "deadline">,
    deadline: number, signal?: AbortSignal): Promise<AgentDecision>;
  commitAgentDrawing(snapshot: DocTab, doc: PixelDocument, name: string, target?: StreamDrawing["target"]): Result<number>;
  persistProject(id: string, path: string, doc: PixelDocument, version: string): Promise<Result<string>>;
  flagConflict(id: string, path: string): void;
  updateWorkspace(update: (state: WorkspaceState) => WorkspaceState): void;
  patchTab(id: string, update: (tab: DocTab) => DocTab): void;
  clearRecovery(id: string, onFailure: (error: unknown) => void): Promise<void> | void;
  saveTabRecovery(item: DocTab): Promise<Result<void>>;
  retainAgentDraft(job: StreamDrawing): void;
  resolveIssues(id: string, source: "agent"): void;
  label(zh: string, en: string): string;
  shortcutTitle(text: string, command: "save" | "undo"): string;
  tell(text: string, error?: boolean, options?: NoticeOptions): void;
  errorMessage(error: unknown): string;
  now(): number;
};

export type AgentRequestOutcome =
  | { status: "ok" }
  | { status: "answeredByNative" }
  | { status: "pending"; code: "PENDING"; severity: "info"; error: AppError; delivery: "undelivered" }
  | { status: "cancelled" | "rejected"; code: string; severity: AppError["severity"]; error: AppError;
      delivery: "delivered" | "undelivered" };

// The edit and any save have already finished. Keep one confirmation in flight
// and let the native request remain authoritative when the IPC reply is late.
// A timeout here must never trigger a second confirmation or a rejection, since
// the original call may still commit the already-published edit.
async function confirmCommitted(
  tabId: string,
  send: () => Promise<unknown>,
  lateFailure?: (cause: unknown) => void | Promise<void>,
): Promise<AgentFailure | "pendingNative" | undefined> {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    let settled = false;
    const confirmation = Promise.resolve().then(send).then(
      value => { settled = true; return value; },
      cause => { settled = true; throw cause; },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        confirmation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AppError("TIMEOUT", "Agent commit confirmation timed out.")), 500);
        }),
      ]);
      return;
    } catch (cause) {
      if (!settled && cause instanceof AppError && cause.code === "TIMEOUT") {
        recordDiagnostic("agent.confirm.pending", cause, tabId);
        // Keep observing the original call so a late transport failure remains
        // visible in diagnostics without creating an unhandled rejection.
        void confirmation.catch(late => {
          recordDiagnostic("agent.confirm.late", late, tabId);
          try { void lateFailure?.(late); }
          catch (failure) { recordDiagnostic("agent.confirm.late_reject", failure, tabId); }
        });
        return "pendingNative";
      }
      failure = cause;
      if (!attempt) recordDiagnostic("agent.confirm.retry", cause, tabId);
    } finally {
      clearTimeout(timer);
    }
  }
  const message = toAppError(failure).message || "Check the committed edit before retrying.";
  return { ok: false, error: new AppError("UNKNOWN", message, { cause: failure, retryable: false }) };
}

// A lost reply can follow a successful native reject. Only resend the same
// rejection, never the operation. Bound even a transport that stops responding.
async function sendRejection(bridge: AgentTransport, requestId: string, error: AppError, tabId?: string) {
  const info = { code: error.code, retryable: error.retryable, details: error.details };
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const context = attempt ? "agent.reject.undelivered" : "agent.reject.retry";
    try {
      const delivered = await Promise.race([
        bridge.rejectAgentOpRequest(requestId, error.message, info).then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 500);
        }),
      ]);
      if (delivered) return "delivered" as const;
      recordDiagnostic(context, new AppError("TIMEOUT", "Agent rejection timed out."), tabId ?? null);
    } catch (cause) {
      recordDiagnostic(context, cause, tabId ?? null);
    } finally {
      clearTimeout(timer);
    }
  }
  return "undelivered" as const;
}

/** The editor owns the refs. Resolve the tab and capture its permissions before
 * entering the per-tab queue, then recheck them at every publication boundary. */
export function createAgentBridge(ctx: AgentBridgeContext) {
  const { bridge, agent, workspace, closeState, tab, label, currentDoc, pathKey, now } = ctx;
  const closing = (id: string) => closeState.current.quitting || closeState.current.finalizing || closeState.current.closing === id;
  const scope = (id: string) => ctx.agentScopesRef.current.get(id)?.mask;
  const report = (text: string, error: boolean, options: NoticeOptions) => {
    try { ctx.tell(text, error, options); }
    catch (cause) { recordDiagnostic("agent.report", cause, options.tabId); }
  };

  // On failure leave the independent archive in place until the project or
  // tab recovery really is durable. Never queue a second save behind ourselves.
  async function saveCommitted(snapshot: DocTab, committed: DocTab, job: StreamDrawing, writeProject: boolean): Promise<StreamSave> {
    const { id, path, diskVersion } = snapshot;
    const { revision } = committed;
    let problem: AppError | undefined;
    if (writeProject && path && diskVersion) {
      const point = committed.history.point;
      try {
        const saved = await ctx.persistProject(id, path, currentDoc(committed), diskVersion);
        if (saved.ok) {
          ctx.updateWorkspace(state => markSaved(state, id, { doc: committed.doc, revision, point, path, diskVersion: saved.value }));
          void bridge.markSelfSavedPath(path).catch(error => recordDiagnostic("agent.save.mark", error, id));
          return { kind: "project" };
        }
        problem = saved.error;
      } catch (error) {
        problem = toAppError(error, "IO");
      }
      const upgrade = archiveUpgradeReasons(problem, label);
      if (upgrade) {
        problem = new AppError("CONFLICT", label(
          `需升级至 PXP v2（${upgrade.join("、")}）。已保留 v1 原件，请手动保存。`,
          `PXP v2 required (${upgrade.join(", ")}). The v1 file was kept. Save manually to review.`));
      }
      recordDiagnostic("agent.save.project", problem, id);
      if (problem.code === "FILE_CHANGED" || problem.code === "FILE_MISSING") ctx.flagConflict(id, path);
    }

    const recoveryId = committed.recovery?.archive?.docId ?? id;
    if (tab(id)?.revision !== revision) {
      return { kind: "draft", recoveryId: job.recoveryId, error: label("保存时工程已变化", "Project changed while saving") };
    }
    const retainDraft = (error: unknown): StreamSave => {
      recordDiagnostic("agent.save.recovery", error, id);
      const reasons = new Set([problem && ctx.errorMessage(problem), ctx.errorMessage(error)]);
      return { kind: "draft", recoveryId: job.recoveryId, error: [...reasons].filter(Boolean).join(" · ") };
    };
    try {
      ctx.draftsDuringScan.current?.add(recoveryId);
      const saved = await ctx.saveTabRecovery(committed);
      if (!saved.ok) return retainDraft(saved.error);
      ctx.patchTab(id, item => item.revision === revision ? { ...item, agentRecoveryRevision: revision } : item);
      return { kind: "recovery", recoveryId, error: problem && ctx.errorMessage(problem) };
    } catch (error) {
      return retainDraft(error);
    }
  }

  async function finishAgentStream(snapshot: DocTab, job: StreamDrawing, idle = false, decision: AgentDecision = true,
    expired?: () => AgentFailure | undefined): Promise<Result<Finished>> {
    const { id, path, diskVersion } = snapshot;
    if (!job.info.opCount) {
      job.retire();
      return { ok: true, value: { revision: snapshot.revision, autosave: { kind: "none" } } };
    }
    if (ctx.manualEditPending(id)) {
      job.interrupt();
      return agentFailure("BUSY", "Finish the manual edit before applying Agent strokes.");
    }
    if (job.target.writeScope !== scope(id)) {
      job.interrupt();
      return agentFailure("WRITE_SCOPE", "Drawing scope changed. Draft retained.");
    }
    const grant = job.target.authorization;
    let brushes: Finished["brushes"];
    if (typeof decision === "object") {
      const excluded = decision.excludedBrushIds;
      if (!grant?.group || !job.info.brushes || !excluded.length || excluded.length >= grant.group.brushes.length) {
        return agentFailure("WRITE_SCOPE", "Choose at least one brush in the final review.");
      }
      const result = reviewBrushSelection(grant, job.strokes.preview, excluded);
      if (!result.ok) return result;
      brushes = reviewedBrushes(job.info.brushes, result.value, excluded);
      const epoch = ctx.agentPolicyEpoch.current.get(id);
      const recheck = () => {
        const current = tab(id);
        if (!current || closing(id) || agent.current(id) !== job || ctx.manualEditPending(id)
          || ctx.agentReadOnlyRef.current || ctx.agentLockedRef.current.has(id)
          || ctx.agentPolicyEpoch.current.get(id) !== epoch || job.target.writeScope !== scope(id)) {
          return agentFailure("CANCELLED", "The review target or permissions changed.");
        }
        return expired?.() ?? verifyAuthorization(grant, current, grant.callerId);
      };
      // Replace the recovery fallback before any project write. Use the normal
      // staged publication, never the renderer cache of the unfiltered draft.
      const accepted = await agent.acceptStep(snapshot, job.info.label, job, result.value, 0, recheck,
        undefined, undefined, undefined, undefined, undefined, undefined, brushes);
      if (!accepted.ok) return accepted;
      job = accepted.value;
      const invalid = recheck();
      if (invalid) { job.interrupt(); return invalid; }
    }
    const saveApproved = decision === "save" || (typeof decision === "object" && decision.save);
    const writeProject = canSaveAgentProject(snapshot, idle)
      && (!grant || (grant.canSave && saveApproved && grant.path === path && grant.diskVersion === diskVersion));
    let commit: Result<number>;
    try {
      commit = ctx.commitAgentDrawing(snapshot, job.strokes.preview, job.info.label, job.target);
    } catch (error) {
      job.interrupt();
      return { ok: false, error: toAppError(error, "INTERNAL") };
    }
    if (!commit.ok) {
      job.interrupt();
      return commit;
    }
    const revision = commit.value;
    const changed = revision !== snapshot.revision;
    let autosave: StreamSave = { kind: "none" };
    let cleanupFailed = false;
    let retain = true;
    try {
      job.retire();
      const committed = tab(id);
      if (changed) {
        autosave = committed && committed.revision === revision
          ? await saveCommitted(snapshot, committed, job, writeProject)
          : { kind: "draft", recoveryId: job.recoveryId, error: label("保存时工程已变化", "Project changed while saving") };
      }
      if (autosave.kind !== "draft") {
        // Both cleanups can fail independently. Never misreport a successful
        // project write as failed, or erase the draft listing on a failed delete.
        const tabCleanupFailure = (cause: unknown) => {
          cleanupFailed = true;
          recordDiagnostic("agent.finish.tabCleanup", cause, id);
        };
        const clearTab = async () => {
          const latest = tab(id);
          if (autosave.kind === "project" && latest && !isTabDirty(latest)) {
            await ctx.clearRecovery(id, tabCleanupFailure);
          }
        };
        const tabCleanup = clearTab().catch(tabCleanupFailure);
        try {
          const deleted = await bridge.tryClearRecoverySnapshot(job.recoveryId);
          if (deleted.ok) {
            retain = false;
            forgetAgentArchive(job.recoveryId);
          } else {
            cleanupFailed = true;
            recordDiagnostic("agent.finish.cleanup", deleted.error, id);
          }
        } catch (error) {
          cleanupFailed = true;
          recordDiagnostic("agent.finish.cleanup", error, id);
        }
        await tabCleanup;
      }
    } finally {
      if (retain) ctx.retainAgentDraft(job);
    }

    // One report, after recovery and cleanup. A display failure cannot turn an
    // applied edit into a retryable rejection or prevent the final confirmation.
    if (autosave.error || autosave.kind === "draft") {
      const retained = autosave.kind === "draft"
        ? label("工程未写入，已保留 Agent 草稿", "Project not saved. Agent draft retained")
        : label("工程未写入，已保留恢复副本", "Project not saved. Recovery copy retained");
      report([retained, autosave.error].filter(Boolean).join(" · "), true, { tabId: id, source: "save" });
    } else if (cleanupFailed) {
      report(label("作画已结束，部分恢复副本未能清理，可在恢复列表中查看。",
        "Drawing finished. Some recovery copies could not be removed. Check Recovery."), true, { tabId: id, source: "recoveryCleanup" });
    } else if (changed && workspace.current.activeTabId === id && tab(id)?.revision === revision) {
      report(idle ? ctx.shortcutTitle(label("作画已结束，进度已暂存，可撤销", "Drawing ended after inactivity. Progress backed up. Undo"), "undo")
        : autosave.kind === "project" ? ctx.shortcutTitle(label("Agent 作画已保存，可撤销", "Drawing saved. Undo"), "undo")
          : ctx.shortcutTitle(label("已暂存恢复副本，保存工程", "Recovery copy retained. Save project"), "save"), false, { tabId: id });
    }
    return { ok: true, value: { revision, autosave, brushes } };
  }

  function keepAgentStream(expected: StreamDrawing, idle = false) {
    const id = expected.target.id;
    const reportFailure = (error: unknown) => {
      const failure = toAppError(error);
      // editDocument already reported the reason for a refused edit.
      if (isAgentInterruption(failure) || failure.code === "EDIT_REJECTED") return;
      recordDiagnostic("agent.finish.local", failure, id);
      report(ctx.errorMessage(failure), true, { tabId: id, source: "agent" });
    };
    void ctx.enqueueFile(id, async () => {
      const item = tab(id);
      const current = agent.current(id, expected);
      if (!item || !current || (idle && current !== expected) || ctx.agentReadOnlyRef.current || closing(id)) return;
      const checked = validateStream(current, expected.streamId, item);
      if (!checked.ok) return;
      const job = checked.value;
      // Idle expiry cannot grant the approval required for a finish.
      if (idle && (job.target.requiresConfirmation || ctx.agentConfirmWritesRef.current)) {
        job.interrupt();
        return;
      }
      const grant = job.target.authorization;
      if (!grant) return finishAgentStream(item, job, idle);
      // Local "Apply and finish" requires the same scope and review as a remote finish.
      if (idle || !job.info.opCount || verifyAuthorization(grant, item, grant.callerId)
        || !reviewTargetValid(grant, job.strokes.preview)) {
        job.interrupt();
        return;
      }
      const deadline = now() + 120_000;
      const answer = await ctx.askAgentWriteConfirmation({
        tabId: id, tabName: ctx.tabTitle(item), source: "stream", action: "finish", streamId: job.streamId, path: item.path,
        label: job.info.label, count: job.info.opCount, revision: item.revision, grant, brushPlan: job.info.brushes,
        phase: "reviewing",
        review: { after: job.strokes.preview, canSave: grant.canSave && canSaveAgentProject(item, false) },
      }, deadline);
      const latest = tab(id);
      if (agent.current(id) !== job) return;
      if (!latest || !answer || answer === "keep" || now() >= deadline || ctx.agentReadOnlyRef.current
        || ctx.agentLockedRef.current.has(id) || closing(id) || verifyAuthorization(grant, latest, grant.callerId)
        || job.target.writeScope !== scope(id)) {
        job.interrupt();
        return;
      }
      if (answer === "discard") { await job.cancel(); return; }
      return finishAgentStream(latest, job, false, answer, () => now() >= deadline
        ? agentFailure("EXPIRED", "The review timed out.") : undefined);
    }).then(result => {
      if (result && !result.ok) reportFailure(result.error);
    }, reportFailure);
  }

  async function dispatch(payload: AgentRequest, signal?: AbortSignal): Promise<AgentFailure | "answeredByNative" | "pendingNative" | undefined> {
    const { requestId, path, tabId, expectedRevision, readOnly, step, streamId } = payload;
    const target = payload.open || payload.create ? undefined
      : resolveAgentTarget(workspace.current.tabs, workspace.current.activeTabId, agent.assigned, payload, pathKey);
    const phase = (stage: AgentPhase) => ctx.agentPhase(requestId, stage, target?.id);
    const deadline = payload.expiresAtMs - 250;
    const checkDeadline = (job?: StreamDrawing) => {
      if (signal?.aborted) {
        // Explicit withdrawal leaves the previous sequence usable. A client
        // disconnect during approval stops the drawing and retains its draft.
        if (signal.reason !== "cancelRequest") job?.interrupt();
        return agentFailure("CANCELLED", "Live request withdrawn.");
      }
      if (now() >= deadline) {
        job?.interrupt();
        return agentFailure("EXPIRED", "Refresh with live_inspect before retrying.");
      }
    };
    // Only bound work that cannot itself publish a document or archive. Late
    // replies must never resume the caller or win a race with a newer request.
    // Keep the real queue lock through publication, save and cleanup.
    async function beforeCommit<T>(run: () => Promise<Result<T>>, job?: StreamDrawing): Promise<Result<T>> {
      const blocked = checkDeadline(job);
      if (blocked) return blocked;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let withdraw: (() => void) | undefined;
      const stopped = new Promise<AgentFailure>(resolve => {
        withdraw = () => resolve(checkDeadline(job) ?? agentFailure("CANCELLED", "Live request withdrawn."));
        signal?.addEventListener("abort", withdraw, { once: true });
        timer = setTimeout(() => {
          job?.interrupt();
          resolve(agentFailure("EXPIRED", "Live request expired before publication."));
        }, Math.max(0, deadline - now()));
      });
      try {
        return await Promise.race([run(), stopped]);
      } catch (error) {
        return { ok: false, error: toAppError(error) };
      } finally {
        clearTimeout(timer);
        if (withdraw) signal?.removeEventListener("abort", withdraw);
      }
    }
    const checkNativeWrite = (commit: boolean, job?: StreamDrawing) => beforeCommit(async () => {
      await bridge.checkAgentWrite(requestId, commit);
      return { ok: true, value: undefined };
    }, job);
    if (payload.create || payload.open) {
      const spec = payload.create;
      const file = path ?? null;
      if (spec ? payload.open || file !== null : !file?.trim()) {
        return agentFailure("INVALID_ARGS", "Use create for an unsaved tab or open for a .pxp path.");
      }
      const source = spec ? "create" : "open";
      const key = file && pathKey(file);
      const existing = () => key ? workspace.current.tabs.find(item => item.path && pathKey(item.path) === key) : undefined;
      const reply = (item: DocTab, created: boolean) => {
        const receipt = { tabId: item.id, path: item.path, revision: item.revision, created };
        return confirmCommitted(item.id, () => bridge.confirmAgentRequest(requestId, receipt), async cause => {
          await sendRejection(bridge, requestId, toAppError(cause), item.id);
        });
      };
      const epoch = ctx.agentWorkspaceEpoch.current;
      const confirm = ctx.agentConfirmWritesRef.current;
      const check = () => {
        const expired = checkDeadline();
        if (expired) return expired;
        if (closeState.current.quitting || closeState.current.finalizing || closeState.current.closing) {
          return agentFailure("BUSY", "The workspace is closing.");
        }
        if (spec && ctx.agentReadOnlyRef.current) return agentFailure("READ_ONLY", "Live creation is disabled.");
        if (ctx.agentWorkspaceEpoch.current !== epoch || (!confirm && ctx.agentConfirmWritesRef.current)) {
          return agentFailure("CANCELLED", "Workspace permissions changed.");
        }
        if (spec && (!matchesCreationTarget(spec, workspace.current.tabs)
          || (spec.intent === "firstDrawing" && (workspace.current.activeTabId || agent.assigned)))) {
          return agentFailure("TARGET_MISMATCH", "Open tabs changed. Check live_status before choosing a target.");
        }
      };
      const blocked = check();
      if (blocked) return blocked;
      const open = existing();
      if (open) return reply(open, false);
      const name = spec?.name || (file ? file.split(/[\\/]/).at(-1) : null) || label("未命名", "Untitled");
      if (confirm) {
        const ready = await checkNativeWrite(false);
        if (!ready.ok) return ready;
        const changed = check();
        if (changed) return changed;
        const nowOpen = existing();
        if (nowOpen) return reply(nowOpen, false);
        phase("confirming");
        const answer = await ctx.askAgentWriteConfirmation({
          source, action: source, tabId: null, tabName: name, path: file, revision: null, count: null,
          label: spec ? creationLabel(spec, label) : null, phase: "confirming",
        }, deadline, signal);
        const stopped = check();
        if (stopped) return stopped;
        if (answer !== true) return agentFailure("CANCELLED", "User declined the tab request.");
      }
      const reused = existing();
      if (reused) return reply(reused, false);
      phase("executing");
      let doc: PixelDocument;
      let diskVersion: string | undefined;
      if (spec) {
        const built = buildAgentProject(spec, name, ctx.freshDocument);
        if (!built.ok) return built;
        doc = built.value;
      } else {
        const read = await beforeCommit(() => ctx.openFile(file!));
        if (!read.ok) return read;
        if (read.value.destination && pathKey(read.value.destination) !== key) {
          return agentFailure("TARGET_MISMATCH", "The selected file changed. Check its path before opening.");
        }
        ({ doc, diskVersion } = read.value);
      }
      // Claim only after approval and loading. Recheck the actual workspace
      // after the last await. No tab is published by an expired or late read.
      const ready = check();
      if (ready) return ready;
      const claim = await checkNativeWrite(true);
      if (!claim.ok) return claim;
      const stale = check();
      if (stale) return stale;
      const raced = existing();
      if (raced) return reply(raced, false);
      const added = await ctx.addAgentTab(doc, file, diskVersion);
      if (!added.ok) return added;
      const initial = added.value;
      const opened = tab(initial.id);
      if (!opened) return agentFailure("UNKNOWN", "Check live_status for the new tab before retrying.");
      // Publication itself can cross the request deadline. Remove only the
      // untouched tab created by this request, so a user edit is never rolled
      // back by a late response.
      const publishedExpired = checkDeadline();
      const publishedClosed = closeState.current.quitting || closeState.current.finalizing || !!closeState.current.closing;
      const publishedChanged = ctx.agentWorkspaceEpoch.current !== epoch
        || (!confirm && ctx.agentConfirmWritesRef.current)
        || (spec && ctx.agentReadOnlyRef.current);
      const publishedStale = publishedExpired
        ?? (publishedClosed ? agentFailure("BUSY", "The workspace is closing.") : undefined)
        ?? (publishedChanged ? agentFailure("CANCELLED", "Workspace permissions changed.") : undefined);
      if (publishedStale) {
        const untouched = opened.revision === initial.revision && opened.path === file
          && opened.history.point === initial.point;
        const removed = untouched && await ctx.removeAgentTab?.(initial.id, initial.revision);
        if (removed === false) {
          recordDiagnostic("agent.create.late_tab", publishedStale.error, opened.id);
        }
        return publishedStale;
      }
      return reply(opened, true);
    }
    const mismatch = () => agentFailure("TARGET_MISMATCH", "Verify the tabId and path in live_status.");
    if (!target) return tabId && path ? mismatch() : agentFailure("TAB_NOT_FOUND", "Check live_status for open documents.");
    const { id } = target;
    const writeScope = scope(id);
    const policyAtStart = ctx.agentPolicyEpoch.current.get(id);
    // The timeline range belongs to the active tab at dispatch. A queued begin
    // must neither lose that selection nor borrow another project's frame IDs.
    const selectedFrames = id === workspace.current.activeTabId ? ctx.frameRange : [];
    const checkedTab = (revision?: number | null): Result<DocTab> => {
      if (closing(id)) return agentFailure("BUSY", "Closing project.");
      const item = tab(id);
      if (!item || (path && (!item.path || pathKey(item.path) !== pathKey(path)))) return mismatch();
      if (revision != null && item.revision !== revision) {
        // A stale caller must not stop a healthy stream. A real edit can
        // precede React's effect that normally retires the invalidated job.
        const owner = streamId && !readOnly && agent.current(id);
        if (owner && owner.kind === "stream" && owner.streamId === streamId && owner.target.revision !== item.revision) owner.interrupt();
        return agentFailure("REVISION_CONFLICT", "Expected " + revision + ", got " + item.revision + ". Refresh with live_inspect.",
          { expected: revision, actual: item.revision });
      }
      return { ok: true, value: item };
    };

    if (readOnly) {
      // Readers observe only an immutable, published step, even during a review
      // or while the next archive owns cancellation during its final rename.
      const blocked = checkDeadline();
      if (blocked) return blocked;
      const checked = checkedTab(expectedRevision);
      if (!checked.ok) return checked;
      const item = checked.value;
      const accepted = streamId ? validateStream(agent.accepted(id), streamId, item) : undefined;
      if (accepted && !accepted.ok) return accepted;
      const job = accepted?.value;
      const snapshot = job ? { ...item, acceptedSeq: job.nextSeq - 1,
        activeFrame: job.target.activeFrame, activeLayer: job.target.activeLayer } : item;
      const base = currentDoc(snapshot);
      const frozen = job?.info.opCount ? job.strokes.preview : base;
      phase("executing");
      if (payload.compare) {
        const baseline = job ? base : ctx.agentReviews.current.get(id)?.before ?? null;
        await bridge.completeAgentCompareRequest(payload, frozen, baseline, snapshot);
      } else {
        const read = await bridge.tryCompleteAgentOpRequest(payload, frozen, snapshot, false,
          authorizationBoundary(job?.target.authorization)?.mask ?? writeScope, checkDeadline);
        if (!read.ok) return read;
      }
      return;
    }

    if (step && (!Number.isSafeInteger(step.count) || step.count < 0 || step.count > 256
      || (step.action === "append" && step.count === 0)
      || (step.action !== "begin" && step.action !== "append" && step.count !== 0))) {
      return agentFailure("INVALID_ARGS", "Invalid stream operation count.");
    }

    if (payload.stopStream) {
      // Stop can overtake a withdrawn write without borrowing its grant.
      if (!streamId || step?.action !== "interrupt") return agentFailure("INVALID_ARGS", "Expected a stream to stop.");
      const blocked = checkDeadline();
      if (blocked) return blocked;
      const checked = checkedTab();
      if (!checked.ok) return checked;
      const item = checked.value;
      const result = validateStream(agent.current(id), streamId, item);
      if (!result.ok) return result;
      const job = result.value;
      if (agent.accepted(id) !== job) return agentFailure("BUSY", "A step is being published.");
      if (payload.checkWrite) {
        const claimed = await checkNativeWrite(true);
        if (!claimed.ok) return claimed;
      }
      const expired = checkDeadline();
      if (expired) return expired;
      if (agent.current(id) !== job) return agentFailure("CANCELLED", "Stream no longer current.");
      job.interrupt();
      await bridge.confirmAgentStream(requestId, {
        action: "interrupt", streamId, tabId: id, nextSeq: null, opCount: job.info.opCount,
        previousRevision: item.revision, revision: item.revision, changed: false,
        autosave: job.info.opCount ? { kind: "draft", recoveryId: job.recoveryId } : { kind: "none" },
      });
      return;
    }

    // Native acknowledgement can reach a second writer before the Tauri tail
    // settles. Serialize those tails but refuse to wait behind a local save.
    const tail = ctx.fileQueues.current.get(id);
    if (payload.checkWrite && tail && !tail.liveWrite) return agentFailure("BUSY", "A file or drawing operation is pending on this tab.");
    if (closing(id)) return agentFailure("BUSY", "Closing project.");
    phase("queued");
    return ctx.enqueueFile(id, async () => {
      const checked = checkedTab(expectedRevision);
      if (!checked.ok) return checked;
      const item = checked.value;
      const current = agent.current(id);
      const validated = streamId ? validateStream(current, streamId, item, step?.seq) : undefined;
      if (validated && !validated.ok) return validated;
      const previous = validated?.value;
      if (current && !previous) return agentFailure("BUSY", "This tab is already drawing.");
      const confirmEnabled = ctx.agentConfirmWritesRef.current;
      const resumed = ctx.resumeTargets.current.has(id);
      if (resumed && (!step || (step.action === "begin" && (step.count || streamId || step.seq != null)))) {
        return agentFailure("WRITE_SCOPE", "Continue from the verified copy with a new empty begin. Do not replay earlier operations.");
      }
      const startingScoped = step?.action === "begin" && (resumed || (confirmEnabled && ctx.scopedApprovalRef.current));
      let grant: AgentAuthorization | undefined = previous?.target.authorization;
      let brushes: AgentBrush[] | undefined;
      let brushPlan: BrushSpec[] | undefined;
      const grouping = step?.brushes != null || step?.batches != null || step?.action === "stopBrush" || !!previous?.info.brushes;
      if (step && grouping) {
        if (!tabId || (step.action === "begin" && expectedRevision == null)) {
          return agentFailure("WRITE_SCOPE", "Use an explicit tabId and start with the inspected revision.");
        }
        let boundary = grant?.group?.boundary ?? ctx.agentScopesRef.current.get(id);
        if (startingScoped && !boundary && target.selection) {
          const prepared = prepareAuthorization(target, payload.callerId, undefined, selectedFrames);
          if (!prepared.ok) return prepared;
          boundary = prepared.value.scope;
        }
        const next = validateBrushStep(item.doc, step, previous?.info.brushes, sanitizeBrushLimit(ctx.brushLimitRef?.current), boundary?.mask);
        if (!next.ok) return next;
        brushes = next.value;
        if (!brushes?.length) return agentFailure("WRITE_SCOPE", "Start a brush group before using brush commands.");
        if (step.action === "begin") {
          if (startingScoped && !boundary && selectedFrames.length && brushes.some(b => !selectedFrames.includes(b.frameId))) {
            return agentFailure("WRITE_SCOPE", "Use only the selected frames.");
          }
          const prepared = prepareBrushAuthorization(item, payload.callerId, brushes, boundary, confirmEnabled && !startingScoped,
            !resumed && canSaveAgentProject(item, false));
          if (!prepared.ok) return prepared;
          grant = prepared.value;
        }
        if (!grant?.group) return agentFailure("WRITE_SCOPE", "This stream has no brush group.");
        if (step.batches) {
          brushPlan = [];
          for (const batch of step.batches) {
            const target = grant.group.brushes.find(b => b.id === batch.brushId);
            if (!target) return agentFailure("WRITE_SCOPE", "Unknown brush.");
            const { id, frame, layer, bounds } = target;
            const name = brushes.find(b => b.id === id)?.name;
            brushPlan.push({ id, name, frame, layer, bounds });
          }
        }
      } else if (startingScoped) {
        if (!tabId || expectedRevision == null) return agentFailure("WRITE_SCOPE", "Begin with tabId and expectedRevision from live_inspect.");
        const prepared = prepareAuthorization(target, payload.callerId, ctx.agentScopesRef.current.get(id),
          selectedFrames, !resumed && canSaveAgentProject(target, false));
        if (!prepared.ok) return prepared;
        grant = prepared.value;
      }
      if (grant && payload.structural) return agentFailure("WRITE_SCOPE", "Only raster strokes are allowed in a scoped stream.");
      const review = grant && previous && step?.action === "finish" ? {
        after: previous.strokes.preview,
        canSave: grant.canSave && canSaveAgentProject(item, false),
      } : undefined;
      const confirmWrite = grant ? startingScoped || !!review || (!!grant.group &&
        ((step?.action === "begin" && confirmEnabled) || (step?.action === "append" && grant.group.confirmEach)))
        : (confirmEnabled || !!previous?.target.requiresConfirmation) && needsAgentWriteConfirmation(payload);
      const checkWrite = (live: DocTab) => {
        if (brushes && step?.action === "begin" && brushes.length > sanitizeBrushLimit(ctx.brushLimitRef?.current)) {
          return agentFailure("LIMIT_EXCEEDED", "The brush limit changed. Check live_status and start again.");
        }
        if (ctx.agentReadOnlyRef.current) return agentFailure("READ_ONLY", "Live editing is disabled in the Agent hub.");
        if (ctx.agentLockedRef.current.has(id)) return agentFailure("READ_ONLY", "This tab is locked for Agent edits.");
        if (scope(id) !== writeScope || (previous && previous.target.writeScope !== writeScope)) {
          previous?.interrupt();
          return agentFailure("WRITE_SCOPE", "Drawing scope changed. Inspect the tab again.");
        }
        if (ctx.agentPolicyEpoch.current.get(id) !== policyAtStart) {
          return agentFailure("CANCELLED", "Permission changed. Inspect the tab again.");
        }
        // Empty begins skip the native raster check. A stale scope would start
        // a stream that cannot draw and blocks the user from resetting it.
        if (!previous && writeScope && !agentScopeInfo(live.doc, ctx.agentScopesRef.current.get(id))?.valid) {
          return agentFailure("WRITE_SCOPE", "Target changed or locked. Reset the write scope in the Agent hub.");
        }
        if (grant) {
          const invalid = verifyAuthorization(grant, live, payload.callerId);
          if (invalid) {
            if (grant.callerId === payload.callerId) previous?.interrupt();
            return invalid;
          }
          if (review && !reviewTargetValid(grant, review.after)) {
            return agentFailure("WRITE_SCOPE", "Frame identity changed during review.");
          }
        }
        // Live requests never settle a pointer operation on the user's behalf.
        if (step?.action !== "cancel" && step?.action !== "interrupt" && step?.action !== "heartbeat" && ctx.manualEditPending(id)) {
          return agentFailure("BUSY", "Finish the manual edit before applying Agent strokes.");
        }
      };
      let decision: AgentDecision = true;
      let approvedRevision = expectedRevision;
      if (confirmWrite) {
        const blocked = checkWrite(item) ?? checkDeadline(previous);
        if (blocked) return blocked;
        approvedRevision = item.revision;
        if (payload.checkWrite) {
          const ready = await checkNativeWrite(false, previous);
          if (!ready.ok) return ready;
          const expired = checkDeadline(previous);
          if (expired) return expired;
          const verified = checkedTab(approvedRevision);
          if (!verified.ok) return verified;
          const denied = checkWrite(verified.value);
          if (denied) return denied;
          if (agent.current(id) !== current) return agentFailure("CANCELLED", "Drawing changed before confirmation.");
        }
        phase(review ? "reviewing" : "confirming");
        decision = await ctx.askAgentWriteConfirmation({
          tabId: id, source: step ? "stream" : "apply", streamId: previous?.streamId, action: step?.action ?? "apply",
          tabName: ctx.tabTitle(item), path: item.path, label: payload.label?.trim() || previous?.info.label || null,
          count: step?.action === "finish" ? previous?.info.opCount ?? 0 : step ? step.count : null,
          revision: approvedRevision, grant, review, brushPlan: brushPlan ?? brushes,
          phase: review ? "reviewing" : "confirming",
        }, deadline, signal);
      }
      const expired = checkDeadline(confirmWrite ? previous : undefined);
      if (expired) return expired;
      if (grouping && agent.current(id) !== current) return agentFailure("CANCELLED", "Brush group changed during confirmation.");
      if (!decision) {
        previous?.interrupt();
        return agentFailure("CANCELLED", "User declined the Agent write.");
      }
      phase("executing");
      const confirmed = checkedTab(approvedRevision);
      if (!confirmed.ok) return confirmed;
      const latest = confirmed.value;
      // Pin implicit frame/layer targets through the queue and approval dialog.
      // Keep the latest attachment paths if a queued Save As rebased them.
      const snapshot = (!step || step.action === "begin") && latest.revision === target.revision
        ? { ...latest, activeFrame: target.activeFrame, activeLayer: target.activeLayer } : latest;
      // Compare with the observed value, never a property read back after an
      // asynchronous native claim or a delayed archive write.
      const snapshotRevision = snapshot.revision;
      if (agent.current(id) !== current) return agentFailure("CANCELLED", "Stream closed during this step.");
      if (previous && streamId) {
        const valid = validateStream(previous, streamId, snapshot, step?.seq);
        if (!valid.ok) return valid;
      }
      const denied = checkWrite(snapshot);
      if (denied) return denied;
      const beforeDoc = previous?.info.opCount ? previous.strokes.preview
        : previous ? currentDoc({ ...snapshot, activeFrame: previous.target.activeFrame, activeLayer: previous.target.activeLayer })
          : currentDoc(snapshot);
      if (id === workspace.current.activeTabId) ctx.setPlaying(false);
      const checkSnapshot = () => {
        const expired = checkDeadline(confirmWrite ? previous : undefined);
        if (expired) return expired;
        const live = checkedTab(snapshotRevision);
        if (!live.ok) return live;
        if (agent.current(id) !== current) return agentFailure("CANCELLED", "Stream closed during this step.");
        return checkWrite(live.value);
      };
      const claim = payload.checkWrite ? async () => {
        const blocked = checkSnapshot();
        if (blocked) return blocked;
        const claimed = await checkNativeWrite(true, confirmWrite ? previous : undefined);
        if (!claimed.ok) return claimed;
        phase("committing");
      } : undefined;

      if (step) {
        const { action, count } = step;
        const closingStep = action === "cancel" || action === "finish" || action === "interrupt";
        let revision = snapshot.revision;
        let autosave: StreamSave = { kind: "none" };
        let reviewed: Finished["brushes"];
        let job = previous;
        if (!count && claim) {
          const blocked = (await claim()) ?? checkSnapshot();
          if (blocked) return blocked;
        }
        if (closingStep) {
          if (!job) return agentFailure("CANCELLED", "No matching stream.");
          if (action === "finish" && decision !== "keep" && decision !== "discard") {
            const finished = await finishAgentStream(snapshot, job, false, decision, () => checkDeadline());
            if (!finished.ok) return finished;
            ({ revision, autosave, brushes: reviewed } = finished.value);
          } else if (decision !== "discard" && (action === "interrupt" || confirmWrite || grant)) {
            job.interrupt();
            if (job.info.opCount) autosave = { kind: "draft", recoveryId: job.recoveryId };
          } else {
            const error = await job.cancel();
            if (error) return agentFailure("DRAFT_CLEAR_FAILED", error);
            autosave = { kind: "discarded" };
          }
        } else if (action === "heartbeat" || action === "stopBrush") {
          if (!job) return agentFailure("CANCELLED", "No matching stream.");
          const accepted = await agent.acceptStep(snapshot, job.info.label, job, job.strokes.preview, 0, checkSnapshot,
            undefined, undefined, undefined, undefined, undefined, undefined, brushes);
          if (!accepted.ok) return accepted;
          job = accepted.value;
        } else {
          const response = count ? await beforeCommit(() => bridge.tryCompleteAgentOpRequest(payload, beforeDoc, snapshot, false,
            authorizationBoundary(grant)?.mask ?? writeScope, checkSnapshot, brushPlan), confirmWrite ? previous : undefined) : undefined;
          if (response && !response.ok) return response;
          const result = response?.value;
          // An empty write reply means Rust already sent the outcome. Never
          // advance the sequence, confirm twice or claim the editor applied it.
          if (count && !result) return "answeredByNative" as const;
          const blocked = checkSnapshot();
          if (blocked) return blocked;
          const name = previous?.info.label ?? (payload.label?.trim() || label("Agent 实时作画", "Agent live drawing"));
          if (count) phase("archiving");
          const accepted = await agent.acceptStep(snapshot, name, previous, result?.candidate ?? beforeDoc, count, checkSnapshot,
            result?.strokes, requestId, writeScope, claim,
            { requiresConfirmation: confirmWrite || !!grant?.group, authorization: grant }, payload.operationId, brushes);
          if (!accepted.ok) return accepted;
          job = accepted.value;
          if (resumed && action === "begin" && workspace.current.activeTabId === id) {
            report(label("已授权续画 · ", "Continuation approved · ") + ctx.tabTitle(snapshot) + " · nextSeq " + job.nextSeq, false, { tabId: id });
          }
          if (count) {
            ctx.waitingForDemoInk.current.delete(id);
            ctx.resolveIssues(id, "agent");
            autosave = { kind: "draft", recoveryId: job.recoveryId };
          }
        }
        // The native operation ledger also retains the brushes array. A lost
        // finish reply must not turn rejected work into an apparent full apply.
        if (action === "finish" && job.info.brushes && !reviewed) {
          const applied = decision !== "keep" && decision !== "discard";
          reviewed = reviewedBrushes(job.info.brushes, job.strokes.preview, applied ? [] : job.info.brushes.map(b => b.id));
        }
        const reply: Parameters<AgentTransport["confirmAgentStream"]>[1] = {
          action, streamId: job.streamId, tabId: id, nextSeq: closingStep ? null : job.nextSeq,
          ...(job.info.brushes && { brushes: reviewed ?? job.info.brushes }),
          opCount: job.info.opCount, previousRevision: snapshot.revision, revision, changed: revision !== snapshot.revision, autosave,
        };
        if (action === "finish") return confirmCommitted(id, () => bridge.confirmAgentStream(requestId, reply), async cause => {
          await sendRejection(bridge, requestId, toAppError(cause), id);
        });
        const receipt = await bridge.confirmAgentStream(requestId, reply);
        if (grant && count && grant.clippedWrites !== null) {
          grant.clippedWrites = receipt?.clippedWrites == null ? null : grant.clippedWrites + receipt.clippedWrites;
        }
        return;
      }

      const response = await beforeCommit(() => bridge.tryCompleteAgentOpRequest(payload, beforeDoc, snapshot,
        agent.playbackSpeed !== "instant", writeScope, checkSnapshot));
      if (!response.ok) return response;
      const result = response.value;
      if (!result) return "answeredByNative" as const;
      const blocked = checkSnapshot();
      if (blocked) return blocked;
      const playback = await agent.play(id, payload, beforeDoc, result.candidate, result.strokes, signal);
      if (typeof playback !== "string") return playback;
      if (playback === "cancelled") {
        if (workspace.current.activeTabId === id) report(label("已取消本次 Agent 作画", "Agent drawing cancelled"), false, { tabId: id });
        return agentFailure("CANCELLED", "Drawing cancelled. No changes applied. Do not retry.");
      }
      const refused = (claim && await claim()) ?? checkSnapshot();
      if (refused) return refused;
      const commit = ctx.commitAgentDrawing(snapshot, result.candidate, payload.label || label("AI Agent 编辑", "AI Agent edit"));
      if (!commit.ok) return commit;
      const revision = commit.value;
      if (revision !== snapshotRevision && workspace.current.activeTabId === id) {
        report(ctx.shortcutTitle(label("Agent 作画完成，可撤销", "Agent finished drawing. Undo"), "undo"), false, { tabId: id });
      }
      return confirmCommitted(id, () => bridge.confirmAgentOpRequest(requestId, revision, playback), async cause => {
        await sendRejection(bridge, requestId, toAppError(cause), id);
      });
    }, undefined, true);
  }

  async function handleAgentOpRequest(payload: AgentRequest, signal?: AbortSignal): Promise<AgentRequestOutcome> {
    let failure: AgentFailure | "answeredByNative" | "pendingNative" | undefined;
    try {
      failure = await dispatch(payload, signal);
    } catch (cause) {
      // Unexpected exceptions and native IPC rejections share the same wire path.
      failure = { ok: false, error: toAppError(cause, "ERROR") };
    }
    if (!failure) return { status: "ok" };
    if (failure === "answeredByNative") return { status: failure };
    if (failure === "pendingNative") {
      const error = new AppError("PENDING", "Agent commit is still being confirmed by PixelPen.", { retryable: true });
      return { status: "pending", code: "PENDING", severity: "info", error, delivery: "undelivered" };
    }
    const { error } = failure;
    const severity = isAgentInterruption(error) ? "info" : error.severity;
    if (severity !== "info") recordDiagnostic("agent.request", error, payload.tabId ?? null);
    const delivery = await sendRejection(bridge, payload.requestId, error, payload.tabId ?? undefined);
    return { status: error.code === "CANCELLED" ? "cancelled" : "rejected", code: error.code, severity, error, delivery };
  }

  return { handleAgentOpRequest, keepAgentStream, finishAgentStream };
}
