import type { SyncResult, SaveAsTarget, QueuedFileJob } from "./model";
import type * as Bridge from "../core/bridge";
import { recordDiagnostic } from "../core/diagnostics";
import { AppError, toAppError, type Result } from "../core/errors";
import { runImportQueue } from "../core/fileImportQueue";
import { archiveUpgradeReasons, type FileChoice } from "../core/fileReview";
import { spriteBaseView } from "../core/material3d/maps";
import { withRebasedAttachments } from "../core/metadata/assetPaths";
import { planSaveSync, type SaveSyncPlan } from "../core/profileSync";
import { pathKey } from "../core/projectAssets";
import type { ProjectWriteResult, SaveRequest, StatusIssue, SyncOutcome } from "../core/statusBar";
import type { ExportProfile, PixelDocument } from "../core/types";
import { canBatchSave, isTabDirty, markSaved, type DocTab, type WorkspaceState } from "../core/workspace";

export type Label = (zh: string, en: string) => string;
export type Tab = (id: string) => DocTab | undefined;
export type Review = { path: string; revision: number; version: string };
export type WriteResult = Result<ProjectWriteResult> & { review?: boolean };
type WriteState = { failed?: boolean; upgrade?: boolean };
export type FileJob<T = unknown> = QueuedFileJob<T> & { liveWrite?: boolean; write?: WriteState };
export type EnqueueFile = <T>(id: string, execute: () => Promise<T>, saveAs?: SaveAsTarget,
  liveWrite?: boolean, write?: WriteState) => Promise<T>;

// Rejection belongs to the original caller. It must not poison later, independent jobs.
export function queueFile<T>(queue: Map<string, FileJob>, id: string, execute: () => Promise<T>,
  saveAs?: SaveAsTarget, liveWrite = false, write?: WriteState) {
  const previous = queue.get(id);
  const start = () => execute();
  const next: FileJob<T> = previous ? previous.then(start, start) : Promise.resolve().then(start);
  if (liveWrite) next.liveWrite = true;
  next.saveAs = saveAs ?? previous?.saveAs;
  next.write = write ?? previous?.write;
  queue.set(id, next);
  return next.finally(() => {
    const tail = queue.get(id);
    if (tail === next) queue.delete(id);
    else if (tail) {
      // Already queued dependents kept the reference. Future commands must not inherit it.
      if (saveAs && tail.saveAs === saveAs) delete tail.saveAs;
      if (write && tail.write === write) delete tail.write;
    }
  });
}

export function diskConflict(error: AppError) {
  return error.code === "FILE_CHANGED" || error.code === "FILE_MISSING";
}

/** A directory link can be replaced after opening a tab. A stamp belongs to its resolved path. */
export function redirectedProject(path: string, destination?: string) {
  return destination !== undefined && pathKey(destination) !== pathKey(path);
}

export async function importFiles(paths: readonly string[], open: (path: string) => Promise<Result<unknown>>,
  report: (path: string, error: AppError) => void) {
  const failures = await runImportQueue(paths, open);
  // Keep one retry per failed path and avoid emitting a separate toast per file.
  for (const { path, error } of failures) report(path, toAppError(error, "IO"));
}

type FileContext = {
  tab: Tab;
  enqueueFile: EnqueueFile;
  label: Label;
  currentDoc: (tab: DocTab) => PixelDocument;
  drawing: (id: string) => boolean;
};

type UpgradeActions = {
  reviewUpgrade: (path: string, reasons: string[]) => Promise<FileChoice>;
  chooseCopy: (path: string, request: SaveRequest) => Promise<Result<Bridge.SaveTarget> | undefined>;
};

type SavedProject = Bridge.SaveTarget & { doc: PixelDocument };
type SaveContext = UpgradeActions & {
  label: Label;
  writingPaths: Set<string>;
  check: (path: string) => Result<string>;
  current: () => boolean;
  persist: (path: string, doc: PixelDocument, version?: string, approveUpgrade?: boolean) => Promise<Result<string>>;
  committed?: (saved: SavedProject) => void;
};

/** Only manual saves can retry an upgrade. Each approval belongs to one immutable
 * document and disk stamp. A copy never inherits the overwrite permission. */
export async function saveWithReview(ctx: SaveContext, request: SaveRequest, source: string | null,
  doc: PixelDocument, path: string, version?: string): Promise<Result<SavedProject | undefined>> {
  const cancelled = { ok: true, value: undefined } as const;
  const changed = () => ({ ok: false, error: new AppError("REVISION_CONFLICT",
    ctx.label("工程已变化，请重新保存。", "The project changed. Save it again.")) } as const);
  async function attempt(target: string, stamp?: string, approveUpgrade = false): Promise<Result<SavedProject>> {
    request.path = target;
    const checked = ctx.check(target);
    if (!checked.ok) return checked;
    const rebased = withRebasedAttachments(doc, source, target);
    ctx.writingPaths.add(checked.value);
    try {
      const saved = await ctx.persist(target, rebased, stamp, approveUpgrade);
      if (!saved.ok) return saved;
      const value = { path: target, doc: rebased, diskVersion: saved.value };
      ctx.committed?.(value);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: toAppError(error, "IO") };
    } finally {
      ctx.writingPaths.delete(checked.value);
    }
  }
  const first = await attempt(path, version);
  if (first.ok) return first;
  const reasons = archiveUpgradeReasons(first.error, ctx.label);
  if (!reasons) return first;
  if (!ctx.current()) return changed();
  const choice = await ctx.reviewUpgrade(path, reasons);
  if (choice === "overwrite") return ctx.current() ? attempt(path, version, true) : changed();
  if (choice !== "copy") return cancelled;
  if (!ctx.current()) return changed();
  request.as = true;
  const copy = await ctx.chooseCopy(path, request);
  if (!copy) return cancelled;
  if (!copy.ok) return copy;
  // No stamp means create-only, even if another writer races the picker.
  return ctx.current() ? attempt(copy.value.path) : changed();
}

type WriteContext = FileContext & UpgradeActions & {
  queue: Map<string, FileJob>;
  batchTargets?: ReadonlyMap<string, SaveAsTarget | undefined>;
  writingPaths: Set<string>;
  choose: (original: DocTab, request: SaveRequest) => Promise<Result<Bridge.SaveTarget> | undefined>;
  checkWritePath: (path: string, owner: string) => Result<string>;
  persistProject: (id: string, path: string, doc: PixelDocument, version?: string, approveUpgrade?: boolean) => Promise<Result<string>>;
  updateWorkspace: (update: (state: WorkspaceState) => WorkspaceState) => void;
  flagConflict: (id: string, path: string) => void;
  onSaved: (snapshot: DocTab, path: string, notify: boolean) => Promise<void>;
  syncDocument: (snapshot: DocTab, path: string, automatic: boolean) => Promise<SyncOutcome[]>;
  failedSync: (snapshot: DocTab, error: AppError) => SyncOutcome[];
};

export function createProjectWriter(ctx: WriteContext) {
  const { tab, enqueueFile, label } = ctx;
  return async function write(id: string, request: SaveRequest, reviewed?: Review, batchRevision?: number,
    pending?: DocTab[]): Promise<WriteResult> {
    const prior = (batchRevision === undefined ? undefined : ctx.batchTargets?.get(id)) ?? ctx.queue.get(id)?.saveAs;
    const priorWrite = ctx.queue.get(id)?.write;
    const initialPath = tab(id)?.path;
    request.as ||= (!initialPath && !prior) || (!!request.path && (!initialPath || pathKey(request.path) !== pathKey(initialPath)));
    const saveAs: SaveAsTarget | undefined = request.as ? {} : undefined;
    const write: WriteState = {};
    const skipped: WriteResult = { ok: true, value: { saved: false } };
    async function execute(): Promise<WriteResult> {
      const original = tab(id);
      if (!original || (batchRevision !== undefined && (!canBatchSave(original) || original.revision !== batchRevision))) return skipped;
      // A queued Ctrl+S must never fall back to the old path after a failed Save As.
      if (!saveAs && prior && (!prior.committedPath || original.path !== prior.committedPath)) return skipped;
      if (!saveAs && priorWrite?.upgrade && priorWrite.failed) {
        write.upgrade = true;
        return skipped;
      }
      if (ctx.drawing(id)) return { ok: false, error: new AppError("BUSY", label(
        "草稿已暂存。保存工程前，请先选择「应用并结束」。", "Draft backed up. Choose Apply and finish before saving the project.")) };
      const picked = request.as ? await ctx.choose(original, request) : undefined;
      if (picked && !picked.ok) return picked;
      const target = request.as ? picked?.value : original;
      if (!target?.path) return skipped;
      const destination = target.path;
      const snapshot = tab(id);
      if (!snapshot || (batchRevision !== undefined && snapshot.revision !== batchRevision)) return skipped;
      const same = !!snapshot.path && pathKey(snapshot.path) === pathKey(destination);
      if (reviewed && (!same || reviewed.path !== destination || reviewed.revision !== snapshot.revision)) {
        return { ok: false, error: new AppError("REVISION_CONFLICT", label("工程已变化，请重新核对。", "The project changed. Review it again.")) };
      }
      if (same && snapshot.diskConflict && !reviewed) return { ok: false, review: true, error: new AppError("FILE_CHANGED", "") };
      const written = await saveWithReview({
        label, writingPaths: ctx.writingPaths, chooseCopy: ctx.chooseCopy,
        check: path => ctx.checkWritePath(path, id),
        persist: (path, doc, stamp, approved) => ctx.persistProject(id, path, doc, stamp, approved),
        current() {
          const item = tab(id);
          return !!item && item.revision === snapshot.revision && item.path === snapshot.path
            && item.diskVersion === snapshot.diskVersion && item.diskConflict === snapshot.diskConflict && !ctx.drawing(id);
        },
        reviewUpgrade(path, reasons) {
          write.upgrade = true;
          return ctx.reviewUpgrade(path, reasons);
        },
        committed(saved) {
          ctx.updateWorkspace(state => markSaved(state, id, { ...saved, revision: snapshot.revision, point: snapshot.history.point }));
          if (saveAs) saveAs.committedPath = saved.path;
        },
      }, request, snapshot.path, ctx.currentDoc(snapshot), destination,
      same ? reviewed?.version ?? snapshot.diskVersion : target.diskVersion);
      if (!written.ok) {
        const review = same && request.path === destination && diskConflict(written.error);
        if (review) ctx.flagConflict(id, destination);
        return { ...written, review };
      }
      if (!written.value) return skipped;
      const { doc, path, diskVersion } = written.value;
      const autoSync = doc.exportProfiles.some(profile => profile.autoSyncOnSave);
      await ctx.onSaved(snapshot, path, request.as && !autoSync);
      const saved = { ...snapshot, doc, path, diskVersion };
      let sync: SyncOutcome[] = [];
      // The project is durable. A profile failure must never turn it into a failed write.
      if (autoSync && pending) pending.push(saved);
      else if (autoSync) {
        try { sync = await ctx.syncDocument(saved, path, true); }
        catch (error) { sync = ctx.failedSync(saved, toAppError(error, "IO")); }
      }
      return { ok: true, value: { saved: true, sync } };
    }
    try {
      return await enqueueFile(id, async () => {
        const result = await execute().catch((error): WriteResult => ({ ok: false, error: toAppError(error, "IO") }));
        write.failed = !result.ok || !result.value.saved;
        return result;
      }, saveAs, false, write);
    } catch (error) {
      return { ok: false, error: toAppError(error, "IO") };
    }
  };
}

export type EditDocument = (apply: (doc: PixelDocument) => PixelDocument, id: string, title: string,
  beforeUpdate: undefined, onError: (message: string) => void) => boolean;

export function replaceDocument(edit: EditDocument, id: string, next: PixelDocument, title: string, fallback: string): Result<void> {
  let reason = fallback;
  return edit(() => next, id, title, undefined, message => { reason = message; })
    ? { ok: true, value: undefined }
    : { ok: false, error: new AppError("EDIT_REJECTED", reason) };
}

type ReloadContext = Pick<FileContext, "enqueueFile" | "tab" | "drawing" | "label"> & {
  bridge: Pick<typeof Bridge, "openProjectFile" | "inspectProjectTarget">;
  settle: (id: string) => boolean;
  flagConflict: (id: string, path: string) => void;
  editDocument: EditDocument;
  onReload: (item: DocTab, path: string, version?: string) => void;
};

export function createDiskReader(ctx: ReloadContext) {
  const { tab, label, bridge } = ctx;
  return async function reload(id: string, path: string, review?: Review): Promise<Result<void>> {
    const done = { ok: true, value: undefined } as const;
    const changed = { ok: false, error: new AppError("FILE_CHANGED", "") } as const;
    // Undo can return to a clean saved point. Recording a reload there would
    // silently discard the user's redo branch before they could review it.
    const blocked = (item: DocTab) => !review && (isTabDirty(item) || item.history.redoDepth > 0 || item.diskConflict || ctx.drawing(id));
    try {
      return await ctx.enqueueFile(id, async () => {
        const current = tab(id);
        if (!current?.path || pathKey(current.path) !== pathKey(path)) return review ? changed : done;
        if (blocked(current)) {
          // Ignore late self-save notifications, even if this tab has fresh edits.
          if (current.diskConflict) return done;
          const target = current.diskVersion ? await bridge.inspectProjectTarget(path) : undefined;
          if (!target || redirectedProject(path, target.path) || target.diskVersion !== current.diskVersion) ctx.flagConflict(id, path);
          return done;
        }
        const { doc, diskVersion, destination } = await bridge.openProjectFile(path);
        if (redirectedProject(path, destination)) {
          ctx.flagConflict(id, path);
          return review ? changed : done;
        }
        if (!review && diskVersion && diskVersion === current.diskVersion) return done;
        const settled = ctx.settle(id);
        const latest = tab(id);
        if (!latest || !settled || latest.path !== current.path || latest.diskVersion !== current.diskVersion
          || latest.revision !== current.revision || blocked(latest) || ctx.drawing(id)
          || (review && (review.version !== diskVersion || latest.revision !== review.revision))) {
          ctx.flagConflict(id, path);
          return review ? changed : done;
        }
        const applied = replaceDocument(ctx.editDocument, id, doc, label("从磁盘重新加载", "Reload from disk"),
          label("无法应用磁盘版本。", "Failed to load the disk version."));
        if (!applied.ok) {
          ctx.flagConflict(id, path);
          return applied;
        }
        const after = tab(id);
        if (!after) return changed;
        ctx.onReload(after, path, diskVersion);
        return done;
      });
    } catch (cause) {
      const error = toAppError(cause, "IO");
      ctx.flagConflict(id, path);
      return { ok: false, error };
    }
  };
}

type SyncContext = FileContext & {
  bridge: Pick<typeof Bridge, "publishSyncProfile" | "previewSyncProfile" | "publishExportProfile">;
  syncNative: (doc: PixelDocument, path: string | null, headers?: Record<string, string>) => Promise<Result<SyncResult[]>>;
  errorMessage: (error: unknown) => string;
  setRunning: (id: string, running: boolean) => void;
  recordSync: (snapshot: DocTab, doc: PixelDocument, results: SyncOutcome[]) => void;
  onSynced: (latest: DocTab, path: string | null, automatic: boolean, results: SyncResult[]) => void;
};

export function createProfileSync(ctx: SyncContext) {
  const { enqueueFile, currentDoc, bridge, tab, label } = ctx;
  function failed(profile: ExportProfile, error: unknown): SyncResult {
    return { profileId: profile.id, profileName: profile.name, success: false, elapsedMs: 0, files: [], error: ctx.errorMessage(error) };
  }

  function nativeResult(result: SyncResult) {
    // Keep the stable native cancellation marker so the summary can distinguish
    // a preset that never started from one cancelled during execution. The UI
    // renders both through the cancellation code and never exposes this text.
    return result.success || result.code === "CANCELLED" ? result : { ...result, error: ctx.errorMessage(result) };
  }

  function failedSync(snapshot: DocTab, error: AppError, plan?: SaveSyncPlan) {
    recordDiagnostic("files.sync", error, snapshot.id);
    ctx.setRunning(snapshot.id, false);
    const results = snapshot.doc.exportProfiles.filter(p => p.autoSyncOnSave)
      .map(p => ({ ...failed(p, error), batchPeers: plan?.peers, batchOutputs: plan?.published, firstSavePaths: plan?.firstSavePaths }));
    ctx.recordSync(snapshot, snapshot.doc, results);
    return results;
  }

  async function syncDocument(snapshot: DocTab, path: string | null, automatic: boolean, only?: string, plan?: SaveSyncPlan) {
    const doc = spriteBaseView(currentDoc(snapshot));
    const profiles = doc.exportProfiles.filter(profile => automatic ? profile.autoSyncOnSave : only === undefined || profile.id === only);
    if (!profiles.length) return [];
    ctx.setRunning(snapshot.id, true);
    let results: SyncResult[] = [];
    if (plan) {
      for (const profile of profiles) {
        const job = plan.jobs.get(profile.id);
        if (job?.error || !job?.outputs.length) {
          results.push(failed(profile, job?.error || label("请重新核对输出。", "Review the outputs again.")));
          continue;
        }
        const index = job.keys.findIndex(key => plan.published.has(key));
        if (index >= 0) {
          results.push(failed(profile, label("输出路径冲突", "Output conflict") + " · " + job.outputs[index].path
            + " · " + plan.published.get(job.keys[index]) + " ↔ " + job.label));
          continue;
        }
        try {
          const result = await bridge.publishSyncProfile(doc, path, profile, job.outputs);
          if (result?.profileId !== profile.id || typeof result.success !== "boolean" || !Array.isArray(result.files)) {
            results.push(failed(profile, label("导出预设不匹配。", "Unexpected export profile.")));
            continue;
          }
          if (result.success) for (const key of job.keys) plan.published.set(key, job.label);
          results.push(nativeResult(result));
        } catch (error) {
          recordDiagnostic("files.publish", error, snapshot.id);
          results.push(failed(profile, error));
        }
      }
    } else {
      const headers: Record<string, string> = { "x-pixelpen-all-profiles": "1" };
      if (only !== undefined) headers["x-pixelpen-retry-index"] = String(doc.exportProfiles.indexOf(profiles[0]));
      try {
        const reply = await ctx.syncNative(doc, path, automatic ? undefined : headers);
        if (!reply.ok) results = profiles.map(profile => failed(profile, reply.error));
        else if (!Array.isArray(reply.value) || reply.value.length !== profiles.length
          || !profiles.every(p => reply.value.some(result => result?.profileId === p.id
            && typeof result.success === "boolean" && Array.isArray(result.files)))) {
          results = profiles.map(p => failed(p, new AppError("INVALID_RESPONSE", label("导出预设不匹配。", "Unexpected export profile."))));
        } else results = reply.value.map(nativeResult);
      } catch (error) {
        recordDiagnostic("files.sync", error, snapshot.id);
        results = profiles.map(profile => failed(profile, error));
      }
    }
    const latest = tab(snapshot.id);
    if (!latest) return results;
    ctx.recordSync(snapshot, doc, plan ? results.map(result => ({ ...result, batchPeers: plan.peers,
      batchOutputs: plan.published, firstSavePaths: plan.firstSavePaths })) : results);
    ctx.onSynced(latest, path, automatic, results);
    return results;
  }

  async function syncSavedBatch(items: DocTab[], selected: readonly DocTab[], firstSavePaths: ReadonlyMap<string, string>) {
    const results: SyncOutcome[] = [];
    // Failed saves reserve their output names but never publish.
    const saved = new Map(items.map(snapshot => [snapshot.id, snapshot]));
    const sources = selected.map(item => saved.get(item.id) ?? item)
      .filter(item => item.doc.exportProfiles.some(profile => profile.autoSyncOnSave));
    const batch = sources.length > 1 ? await planSaveSync(sources, bridge.previewSyncProfile, undefined, label, undefined, firstSavePaths) : undefined;
    if (batch && !batch.ok) return items.flatMap(item => failedSync(item, batch.error));
    const plans = batch?.value;
    for (const snapshot of items) {
      const plan = plans?.get(snapshot.id);
      try {
        results.push(...await enqueueFile(snapshot.id, async () => {
          const current = tab(snapshot.id);
          if (!current || current.path !== snapshot.path || current.diskVersion !== snapshot.diskVersion
            || current.savedDoc !== snapshot.doc || current.diskConflict) {
            return failedSync(snapshot, new AppError("CONFLICT", label("工程已变化，请重新核对输出。", "Project changed. Review the outputs again.")), plan);
          }
          return syncDocument(snapshot, snapshot.path, true, undefined, plan);
        }));
      } catch (error) { results.push(...failedSync(snapshot, toAppError(error, "IO"), plan)); }
    }
    return results;
  }

  async function syncProfiles(item: DocTab, profileId?: string, retry?: StatusIssue): Promise<Result<SyncResult[]>> {
    const valid = () => {
      const current = tab(item.id);
      return !!current && item.revision === current.revision && item.path === current.path
        && (profileId === undefined || (item.diskVersion === current.diskVersion && !current.diskConflict && !ctx.drawing(current.id)));
    };
    const changed = { ok: false, error: new AppError("CONFLICT",
      label("同步目标已变化，请重新检查预设。", "Sync target changed. Review the profile again.")) } as const;
    try {
      return await enqueueFile<Result<SyncResult[]>>(item.id, async () => {
        if (!valid()) return changed;
        if (profileId !== undefined && (!profileId.trim() || item.doc.exportProfiles.filter(p => p.id === profileId).length !== 1)) {
          return { ok: false, error: new AppError("INVALID_INPUT", label("重试目标无效，请检查导出预设。", "Invalid retry target. Check the export profiles.")) };
        }
        let plan: SaveSyncPlan | undefined;
        if (retry?.batchPeers?.length) {
          const guards = [];
          for (const id of retry.batchPeers) {
            const peer = tab(id);
            if (!peer || peer.diskConflict || (peer.path && !peer.savedDoc)) return { ok: false, error: new AppError("CONFLICT",
              label("无法核对同批工程，请重新检查输出。", "Cannot verify the other projects in this batch. Review the outputs again.")) };
            guards.push({ id, path: peer.path, doc: !peer.savedDoc || isTabDirty(peer) ? currentDoc(peer) : peer.savedDoc,
              revision: peer.revision, savedDoc: peer.savedDoc });
          }
          const batch = await planSaveSync([{ ...item, doc: currentDoc(item) }, ...guards],
            bridge.previewSyncProfile, item.id, label, retry.batchOutputs, retry.firstSavePaths);
          if (!batch.ok) return batch;
          plan = batch.value.get(item.id);
          if (!valid() || !plan) return changed;
          for (const guard of guards) {
            const peer = tab(guard.id);
            if (!peer || peer.diskConflict || peer.path !== guard.path || peer.savedDoc !== guard.savedDoc || peer.revision !== guard.revision) {
              return { ok: false, error: new AppError("CONFLICT", label("同批工程已变化，请重新检查输出。", "Another project changed. Review the outputs again.")) };
            }
          }
        }
        return { ok: true, value: await syncDocument(item, item.path, false, profileId, plan) };
      });
    } catch (error) { return { ok: false, error: toAppError(error, "IO") }; }
  }

  async function publish(active: DocTab, profile: ExportProfile, options: Bridge.OneOffExport,
    approved: Bridge.PlannedOutput[], source: PixelDocument): Promise<Result<SyncResult>> {
    try {
      return await enqueueFile<Result<SyncResult>>(active.id, async () => {
        const item = tab(active.id);
        if (!item || item.revision !== active.revision || item.path !== active.path) {
          return { ok: false, error: new AppError("CONFLICT", label("工程已变化，请重新预览。", "Project changed. Preview the output again.")) };
        }
        const result = await bridge.publishExportProfile(source, active.path, profile, options, approved);
        if (result?.success === false) return { ok: false, error: toAppError(result, "IO") };
        if (result?.success !== true || result.profileId !== profile.id || !Array.isArray(result.files)) {
          return { ok: false, error: new AppError("INVALID_RESPONSE", label("导出预设不匹配。", "Unexpected export profile.")) };
        }
        return { ok: true, value: result };
      });
    } catch (error) { return { ok: false, error: toAppError(error, "IO") }; }
  }

  return { syncDocument, syncSavedBatch, syncProfiles, failedSync, publish };
}
