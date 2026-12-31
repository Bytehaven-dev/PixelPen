import { isTauri } from "@tauri-apps/api/core";
import type * as Bridge from "../core/bridge";
import type { RecoverySnapshot } from "../core/bridge";
import { recordDiagnostic } from "../core/diagnostics";
import { AppError, toAppError, type Result } from "../core/errors";
import { withRebasedAttachments } from "../core/metadata/assetPaths";
import { pointCopy, sessionWithPending, type PendingRecovery } from "../core/restorePoints";
import { restoreView, sessionTab, sessionTabs, type SessionTab } from "../core/session";
import type { NoticeOptions } from "../core/statusBar";
import type { PixelDocument } from "../core/types";
import { isTabDirty, type DocTab, type WorkspaceState } from "../core/workspace";
import type { FileJob, Label, Tab } from "./files";
import type { Answer, CloseState, Modal } from "./model";

type SnapshotBridge = Pick<typeof Bridge, "inspectRecoverySnapshot" | "inspectRecoverySnapshots" | "sameRecoveryVersions"
  | "rememberRecoveryVersions" | "tryClearRecoverySnapshot" | "saveRecoverySnapshot" | "tryOpenRecoverySnapshot">;
type Ref<T> = { current: T };
type Context = {
  workspace: Ref<WorkspaceState>;
  recoveryWrites: Ref<Map<string, number>>;
  closeState: Ref<CloseState>;
  tab: Tab;
  label: Label;
  bridge: SnapshotBridge;
  tell: (message: string | AppError, error?: boolean, options?: NoticeOptions) => void;
  resolveIssues: (id: string, ...sources: ("recovery" | "recoveryCleanup")[]) => void;
};
type RecoveryContext = Context & {
  currentDoc: (item: DocTab) => PixelDocument;
  patchTab: (id: string, update: (item: DocTab) => DocTab) => void;
  setRecoverySnapshots: (update: (rows: PendingRecovery[]) => PendingRecovery[]) => void;
  rememberSession: () => void;
  runtime: boolean;
};

// A timer and an Agent fallback can queue the same revision from different renders.
// Share ownership across those renders for the lifetime of the workspace's revision map.
const pendingAttempts = new WeakMap<Map<string, number>, Map<string, symbol>>();

export function createRecovery(ctx: RecoveryContext) {
  const { workspace, tab, recoveryWrites, closeState, bridge, tell, resolveIssues, currentDoc, patchTab, setRecoverySnapshots } = ctx;

  async function clearRecovery(id: string, onFailure?: (error: unknown) => void) {
    pendingAttempts.get(recoveryWrites.current)?.delete(id);
    recoveryWrites.current.delete(id);
    resolveIssues(id, "recovery", "recoveryCleanup");
    if (!ctx.runtime) return;
    const result = await bridge.tryClearRecoverySnapshot(id);
    if (result.ok) return;
    if (onFailure) onFailure(result.error);
    else tell(result.error, true, { tabId: tab(id) ? id : null, source: "recoveryCleanup" });
  }

  async function saveTabRecovery(item: DocTab): Promise<Result<void>> {
    const writes = recoveryWrites.current;
    const attempts = pendingAttempts.get(writes) ?? new Map<string, symbol>();
    pendingAttempts.set(writes, attempts);
    const attempt = Symbol();
    attempts.set(item.id, attempt);
    writes.set(item.id, item.revision);
    const ownsWrite = () => recoveryWrites.current === writes && attempts.get(item.id) === attempt
      && writes.get(item.id) === item.revision;
    try {
      // Each rotated version can predate a Save As or outlive the session's old path.
      const archive = item.recovery?.archive;
      const fingerprint = await bridge.saveRecoverySnapshot(archive?.docId ?? item.id, withRebasedAttachments(currentDoc(item), item.path, null));
      if (!ownsWrite()) {
        // A newer save or cleanup already owns the archive. Do not release an Agent draft on this receipt.
        return { ok: false, error: new AppError("REVISION_CONFLICT", "Recovery write was superseded.") };
      }
      if (archive && fingerprint) patchTab(item.id, value => value.recovery?.archive?.docId === archive.docId
        ? { ...value, recovery: { ...value.recovery, archive: { ...archive, version: 0, fingerprint } } } : value);
      resolveIssues(item.id, "recovery");
      return { ok: true, value: undefined };
    } catch (error) {
      if (ownsWrite()) writes.delete(item.id);
      return { ok: false, error: toAppError(error, "IO") };
    } finally {
      if (attempts.get(item.id) === attempt) attempts.delete(item.id);
    }
  }

  async function inspect(item: DocTab, archive: RecoverySnapshot) {
    try { return await bridge.inspectRecoverySnapshot(archive.docId); }
    catch (error) {
      recordDiagnostic("recovery.inspect", error, item.id);
      // A failed scan is inconclusive. Only a successful empty scan means the archive is absent.
      return null;
    }
  }

  async function retainedCopy(item: DocTab, archive: RecoverySnapshot, active: boolean): Promise<PendingRecovery> {
    const latest = await inspect(item, archive);
    return { ...archive, ...latest, previous: latest?.previous, fingerprint: latest?.fingerprint, unverified: !latest,
      name: item.doc.name, session: sessionTab(item, active) };
  }

  async function refreshRecovery(rows: RecoverySnapshot[]) {
    const targets = rows.filter(row => !row.path);
    if (!targets.length) return true;
    let latest: Map<string, RecoverySnapshot> | undefined;
    try {
      const rows = await bridge.inspectRecoverySnapshots(targets.map(row => row.docId));
      latest = new Map(rows.map(row => [row.docId, row]));
    } catch (error) {
      // RecoveryDialog supplies the retry hint when rows are unverified.
      recordDiagnostic("recovery.refresh", error, null);
    }
    const changed = new Set<RecoverySnapshot>();
    for (const row of targets) {
      const fresh = latest?.get(row.docId);
      if (!fresh || !bridge.sameRecoveryVersions(row, fresh)) changed.add(row);
      else bridge.rememberRecoveryVersions(row, fresh);
    }
    if (!changed.size) return true;
    // Preserve the session and source path. Never replace a newly arrived draft
    // with the result of an older scan for the same ID.
    setRecoverySnapshots(old => old.flatMap(row => {
      if (!changed.has(row)) return [row];
      if (!latest) return [{ ...row, unverified: true }];
      const fresh = latest.get(row.docId);
      // A successful scan with no surviving slot is conclusive. A failed
      // scan must keep the row available for a later retry.
      return fresh ? [{ ...row, ...fresh, previous: fresh.previous, unverified: false }] : [];
    }));
    return false;
  }

  function returnToPending(row: PendingRecovery) {
    setRecoverySnapshots(old => [row, ...old.filter(other => other.docId !== row.docId)]);
    ctx.rememberSession();
  }

  function recoveryTick() {
    if (closeState.current.finalizing) return;
    ctx.rememberSession();
    for (const item of workspace.current.tabs) {
      // Keep the reviewed count stable. The Keep action flushes any new edits itself.
      if (item.recovery?.archive && (closeState.current.closing === item.id || closeState.current.quitting)) continue;
      if ((!isTabDirty(item) && !item.diskConflict) || recoveryWrites.current.get(item.id) === item.revision) continue;
      void saveTabRecovery(item).then(result => {
        if (result.ok || result.error.code === "REVISION_CONFLICT" || result.error.kind === "cancelled") return;
        const current = tab(item.id);
        if (current && (isTabDirty(current) || current.diskConflict) && !recoveryWrites.current.has(item.id)) {
          tell(result.error, true, { tabId: item.id, source: "recovery" });
        }
      });
    }
  }

  return { saveTabRecovery, clearRecovery, inspect, retainedCopy, refreshRecovery, returnToPending, recoveryTick };
}

export function recoverySession(workspace: WorkspaceState, last: SessionTab[], pending: PendingRecovery[],
  enabled: boolean, failed: boolean, exiting: boolean, kept: PendingRecovery[]) {
  const current = exiting ? [] : sessionTabs(enabled ? workspace
    : { ...workspace, tabs: workspace.tabs.filter(item => item.recovery?.archive) });
  return sessionWithPending(current, last, [...pending, ...kept], failed);
}

type RestoreContext = {
  bridge: Pick<SnapshotBridge, "tryClearRecoverySnapshot" | "tryOpenRecoverySnapshot">;
  recoverySnapshots: PendingRecovery[];
  lastSession: SessionTab[];
  label: Label;
  recoveryError: (error: unknown) => string;
  openFile: (path: string, relocatedFrom?: string, options?: { allowPreview: boolean }) => Promise<Result<string | undefined>>;
  addDocument: (doc: PixelDocument, path: null, dirty: true, ownedId?: string, version?: string, snapshot?: RecoverySnapshot) => Result<string>;
  tab: (id?: string) => DocTab | undefined;
  patchTab: RecoveryContext["patchTab"];
  setRecoverySnapshots: RecoveryContext["setRecoverySnapshots"];
  switchDocument: (id: string) => void;
  forgetAgentArchive: (id: string) => void;
  tell: (message: string) => void;
  setModal: (value: null) => void;
};

export function createRestore(ctx: RestoreContext) {
  const { bridge, recoverySnapshots, lastSession, label, recoveryError, openFile, addDocument, tab,
    patchTab, setRecoverySnapshots, switchDocument, forgetAgentArchive, tell, setModal } = ctx;
  return async function recover(ids: string[], discard: boolean, versions: Record<string, number>) {
    let activeId: string | undefined;
    const errors = new Map<string, string>();
    if (discard) {
      const [first, ...rest] = recoverySnapshots.filter(item => ids.includes(item.docId) && !item.path);
      if (first) {
        const cleared = await bridge.tryClearRecoverySnapshot(first.docId, first, rest.map(reviewed => ({ docId: reviewed.docId, reviewed })));
        if (!cleared.ok) {
          recordDiagnostic("recovery.discard", cleared.error, null);
          for (const id of ids) errors.set(id, recoveryError(cleared.error));
          return errors;
        }
      }
      for (const id of ids) if (id.startsWith("agent-")) forgetAgentArchive(id);
      const discarded = new Set(ids);
      setRecoverySnapshots(previous => previous.filter(item => !discarded.has(item.docId)));
      setModal(null);
      return errors;
    }
    for (const id of ids) {
      const snapshot = recoverySnapshots.find(item => item.docId === id);
      if (!snapshot) continue;
      const newest = snapshot.version ?? 0;
      const version = versions[id] ?? newest;
      // An older version is a branch. Its saves, autosave rotation and closing
      // must never write to or clear the newer recovery archives.
      const earlier = !snapshot.path && version !== newest;
      let keepSource = earlier;
      function failed(error: unknown) {
        recordDiagnostic("recovery.open", error, null);
        errors.set(id, [snapshot?.name, recoveryError(error)].filter(Boolean).join(" · "));
      }
      try {
        let result: Result<string | undefined>;
        let recoveredName: string | undefined;
        if (snapshot.path) {
          result = await openFile(snapshot.path, undefined, { allowPreview: false });
        } else {
          const loaded = await bridge.tryOpenRecoverySnapshot(id, version, !keepSource, snapshot);
          if (!loaded.ok) { failed(loaded.error); continue; }
          const { doc: recovered, ownedId, fingerprint } = loaded.value;
          const draftLabel = label(" · Agent 草稿", " · Agent draft");
          const suffix = (id.startsWith("agent-") && !recovered.name.endsWith(draftLabel) ? draftLabel : "")
            + (keepSource ? label(" · 较早 ", " · Earlier ") + version : "");
          if (!ownedId) keepSource = true;
          result = addDocument(pointCopy(recovered, suffix, snapshot.sourcePath), null, true, ownedId, undefined,
            fingerprint ? { ...snapshot, fingerprint } : snapshot);
          recoveredName = recovered.name;
        }
        if (!result.ok) { failed(result.error); continue; }
        // A parallel open may have changed the active tab while this file was being read.
        const opened = result.value && tab(result.value);
        if (!opened) { failed(new AppError("BUSY", "")); continue; }
        const saved = snapshot.session ?? lastSession.find(item => item.id === id);
        if (saved) {
          patchTab(opened.id, item => restoreView(item, saved, earlier ? "snapshot" : "session"));
          if (saved.active) activeId = opened.id;
        }
        if (!keepSource) {
          setRecoverySnapshots(previous => previous.filter(row => row.docId !== snapshot.docId || row.path !== snapshot.path));
        }
        if (recoveredName !== undefined) tell(label("已恢复为未保存副本 · ", "Recovered as an unsaved copy · ") + recoveredName);
      } catch (error) {
        failed(error);
      }
    }
    if (activeId && tab(activeId)) switchDocument(activeId);
    if (!errors.size) setModal(null);
    return errors;
  };
}

export type CloseApproval = { item: DocTab; keep?: PendingRecovery; discard?: RecoverySnapshot; cleanup?: boolean };
type QuitApproval = CloseApproval & {
  pendingKeep?: { archive: RecoverySnapshot; reviewed: RecoverySnapshot | null | undefined };
};

function failedRecoveryRow<T>(rows: readonly T[], archiveId: (row: T) => string, cause: AppError) {
  const docId = (cause.details as { docId?: string } | undefined)?.docId;
  // Older native errors may name only the archive file. Match complete storage
  // IDs so "b" cannot receive the error for "agent-b".
  const ids = docId ? new Set([docId]) : new Set(Array.from(
    cause.message.matchAll(/(?:^|[\\/\s"'(])([\w-]+)\.pxp\.bak(?:\.[12])?(?![\w.-])/g), match => match[1]));
  if (!ids.size) return rows.length === 1 ? rows[0] : undefined;
  const matches = rows.filter(row => ids.has(archiveId(row)));
  return ids.size === 1 && matches.length === 1 ? matches[0] : undefined;
}

type CloseContext = Context & Pick<ReturnType<typeof createRecovery>, "inspect" | "retainedCopy" | "saveTabRecovery"> & {
  fileQueues: Ref<Map<string, FileJob>>;
  settle: () => boolean;
  blocked: () => boolean;
  allowClose: (item: DocTab) => Promise<boolean>;
  tabTitle: (item: DocTab) => string;
  setModal: (value: Extract<Modal, { kind: "confirm" }>) => void;
  saveDocument: (id: string, as: boolean) => Promise<boolean>;
  waitForDiscards: () => Promise<boolean>;
  setFinalizing: (value: boolean) => void;
  nativeDialogRef: Ref<boolean>;
  writingPaths: Ref<Set<string>>;
  settingsWrites: Ref<Promise<void | string>>;
  retrySettings: () => void;
  confirmPreferences: (message: string) => Promise<boolean>;
  finish: (kept: PendingRecovery[]) => void;
};

export function createCloseFlow(ctx: CloseContext) {
  const { workspace, tab, closeState, recoveryWrites, bridge, label, tell, resolveIssues, settle, fileQueues,
    tabTitle, setModal, inspect, saveTabRecovery, retainedCopy, saveDocument, setFinalizing,
    settingsWrites, nativeDialogRef, writingPaths } = ctx;

  async function settleForClose(id: string) {
    // A new stroke, floating selection or another file job can arrive at any
    // await. Re-read the tail and settle input after the last job completes.
    for (;;) {
      if (id === workspace.current.activeTabId && !settle()) return;
      const pending = fileQueues.current.get(id);
      if (!pending) return tab(id);
      const write = pending.write;
      // Job errors are reported by the submitting UI. Never ask to discard after a failed write.
      await Promise.allSettled([pending]);
      if (write?.failed) return;
    }
  }

  function stillApproved(item?: DocTab) {
    if (!item || fileQueues.current.has(item.id)) return false;
    const current = tab(item.id);
    return current?.revision === item.revision && current.path === item.path
      && current.diskVersion === item.diskVersion && current.diskConflict === item.diskConflict;
  }

  async function keepSnapshot(current: DocTab, archive: RecoverySnapshot, write: boolean): Promise<CloseApproval | undefined> {
    const { id } = current;
    if (write) {
      const saved = await saveTabRecovery(current);
      if (!saved.ok) {
        tell(saved.error, true, { tabId: id, source: "recovery" });
        return;
      }
    }
    const keep = await retainedCopy(current, archive, id === workspace.current.activeTabId);
    // A matching editor revision alone says nothing about a replaced .bak.
    const expected = tab(id)?.recovery?.archive?.fingerprint;
    if (keep.unverified || (expected && keep.fingerprint !== expected)) {
      tell(label("恢复版本已变化或无法核实，已保留标签。请另存当前副本。",
        "Recovery changed or could not be verified. Keeping this tab open. Save the current copy separately."), true, { tabId: id });
      return;
    }
    return { item: current, keep };
  }

  async function protect(id: string, nextPrompt?: () => { index: number; total: number }): Promise<QuitApproval | undefined> {
    const current = await settleForClose(id);
    if (!current || ctx.blocked()) return;
    if (!await ctx.allowClose(current) || !stillApproved(current)) return;
    if (!isTabDirty(current) && !current.diskConflict) return { item: current };
    const archive = current.recovery?.archive;
    const latest = archive && await inspect(current, archive);
    if (!stillApproved(current) || ctx.blocked()) return;
    // A failed directory read must never authorize deleting an unknown number of versions.
    const versions = archive ? (latest ? 1 + (latest.previous?.length ?? 0) : 0) : undefined;
    const answer = await new Promise<Answer>((resolve) => setModal({
      kind: "confirm", tabId: id, name: tabTitle(current), path: current.path, conflict: current.diskConflict, progress: nextPrompt?.(), resolve,
      recovery: current.recovery && { sourcePath: current.recovery.sourcePath, versions },
    }));
    if (answer === "cancel") return;
    if (id === workspace.current.activeTabId && !settle()) return;
    if (!stillApproved(current)) {
      tell(label("确认期间工程已变化，已保留标签。", "The project changed during confirmation. Keeping this tab open."));
      return;
    }
    if (answer === "keep" && archive) {
      // An unreadable listing is not proof of a missing archive. Do not rotate
      // an unchanged copy just because the version count is unavailable.
      const write = latest === undefined || recoveryWrites.current.get(id) !== current.revision;
      // Rotation can evict the oldest copy. Another tab or the preferences
      // prompt can still cancel the quit, even with scheduled backups off.
      if (write && nextPrompt) return { item: current, pendingKeep: { archive, reviewed: latest } };
      return keepSnapshot(current, archive, write);
    }
    if (answer === "discard") {
      if (archive && !latest) return;
      // Browser-only tabs have no native recovery store to clean up.
      if (!archive && typeof window !== "undefined" && !isTauri()) return { item: current };
      return { item: current, discard: latest ?? undefined, cleanup: true };
    }
    if (!await saveDocument(id, !!current.diskConflict)) return;
    const saved = await settleForClose(id);
    if (!saved) return;
    if (isTabDirty(saved) || saved.diskConflict) {
      tell(label("保存期间又收到更改，标签仍保持打开。", "Changes arrived while saving; keeping tab open."));
      return;
    }
    return { item: saved };
  }

  async function closeOne(id: string) {
    const approved = await protect(id);
    if (!approved || (id === workspace.current.activeTabId && !settle())) return;
    if (approved.cleanup && stillApproved(approved.item)) {
      // Do not remove an unsaved tab until the discard succeeds, including ordinary backups.
      closeState.current.finalizing = true;
      setFinalizing(true);
      try {
        const cleared = await bridge.tryClearRecoverySnapshot(approved.discard?.docId ?? id, approved.discard);
        if (!cleared.ok) {
          tell(cleared.error, true, { tabId: id, source: "recoveryCleanup" });
          return;
        }
        recoveryWrites.current.delete(id);
      } finally {
        closeState.current.finalizing = false;
        setFinalizing(false);
      }
    }
    if (stillApproved(approved.item)) return approved;
    tell(label("关闭期间又收到更改，已保留标签。", "Changes arrived while closing. Keeping this tab open."));
  }

  async function protectAll() {
    // A discarded stream can still be removing its archive after the tab closed.
    if (!await ctx.waitForDiscards()) return;
    const approved = new Map<string, QuitApproval>();
    let answered = 0;
    function nextPrompt() {
      // A queued save may already have resolved a tab without a prompt.
      const remaining = workspace.current.tabs.filter(item => !approved.has(item.id) && (isTabDirty(item) || item.diskConflict)).length;
      const total = answered + remaining;
      return { index: ++answered, total };
    }
    for (const item of workspace.current.tabs) {
      const latest = await protect(item.id, nextPrompt);
      if (!latest) return;
      approved.set(item.id, latest);
    }
    if (!settle()) return;
    if (workspace.current.tabs.some(item => !stillApproved(approved.get(item.id)?.item))) {
      tell(label("关闭期间又收到更改，工程仍保持打开。", "Changes arrived while closing. Keeping projects open."));
      return;
    }
    return Array.from(approved.values());
  }

  async function finishSession(approvals: readonly QuitApproval[]) {
    function changed() {
      if (!settle()) return true;
      if (!nativeDialogRef.current && !writingPaths.current.size && approvals.length === workspace.current.tabs.length
        && approvals.every(({ item }) => stillApproved(item))) return false;
      tell(label("关闭期间工程已变化，已保留工作区。", "The workspace changed and was kept open."));
      return true;
    }
    if (changed()) return false;
    // endQuit (in the caller's finally block) owns clearing finalizing so it can
    // tell whether archive removal had suspended recoveryTick and resume backups.
    closeState.current.finalizing = true;
    setFinalizing(true);
    // A cancelled quit must keep the whole recovery history, including older
    // versions that a fresh autosave cannot recreate.
    let retried = false;
    async function confirmPreferences() {
      for (;;) {
        const pending = settingsWrites.current;
        const error = await pending;
        if (pending !== settingsWrites.current) continue;
        if (changed()) return false;
        if (!error) return true;
        if (!retried) {
          retried = true;
          ctx.retrySettings();
          continue;
        }
        if (!await ctx.confirmPreferences(error)) return false;
        if (pending === settingsWrites.current) return !changed();
      }
    }
    if (!await confirmPreferences()) return false;
    let approvedSettings = settingsWrites.current;
    const tabs: CloseApproval[] = [];
    for (const approval of approvals) {
      const { item, pendingKeep } = approval;
      if (!pendingKeep) { tabs.push(approval); continue; }
      const { archive, reviewed } = pendingKeep;
      const current = await inspect(item, archive);
      if (changed()) return false;
      if (current === null || (reviewed ? !bridge.sameRecoveryVersions(reviewed, current) : current !== undefined)) {
        tell(new AppError("RECOVERY_CHANGED", ""), true, { tabId: item.id, source: "recovery" });
        return false;
      }
      if (settingsWrites.current !== approvedSettings) {
        if (!await confirmPreferences()) return false;
        approvedSettings = settingsWrites.current;
      }
      const saved = await keepSnapshot(item, archive, true);
      if (!saved || changed()) return false;
      tabs.push(saved);
    }
    const kept = tabs.flatMap(row => row.keep ? [row.keep] : []);
    // A previously approved copy can disappear while the next tab is prompting.
    const checked = tabs.flatMap(({ item, keep, discard }) => {
      const row = keep ?? discard;
      return row ? [{ item, row, keep }] : [];
    });
    if (kept.length || checked.length > 1) {
      let latest: RecoverySnapshot[];
      try { latest = await bridge.inspectRecoverySnapshots(checked.map(({ row }) => row.docId)); }
      catch (error) {
        const cause = toAppError(error, "IO");
        const failed = failedRecoveryRow(checked, entry => entry.row.docId, cause);
        tell(cause, true, { tabId: failed?.item.id ?? null, source: failed?.keep ? "recovery" : "recoveryCleanup" });
        return false;
      }
      const stale = checked.find(({ row }) => !bridge.sameRecoveryVersions(row, latest.find(entry => entry.docId === row.docId)));
      if (stale) {
        tell(new AppError("RECOVERY_CHANGED", ""), true, { tabId: stale.item.id, source: stale.keep ? "recovery" : "recoveryCleanup" });
        return false;
      }
    }
    if (settingsWrites.current !== approvedSettings && !await confirmPreferences()) return false;
    if (changed()) return false;
    const removals = tabs.filter(row => !row.keep);
    const [first, ...rest] = removals;
    if (first) {
      const cleared = await bridge.tryClearRecoverySnapshot(first.discard?.docId ?? first.item.id, first.discard,
        rest.map(({ item, discard }) => ({ docId: discard?.docId ?? item.id, reviewed: discard })));
      if (!cleared.ok) {
        const cause = cleared.error;
        const failed = failedRecoveryRow(removals, row => row.discard?.docId ?? row.item.id, cause);
        // Retry an ordinary backup on a failed quit, but never rotate any
        // reverted history out of a user-reviewed batch.
        if (failed && !removals.some(row => row.discard)) recoveryWrites.current.delete(failed.item.id);
        tell(cause, true, { tabId: failed?.item.id ?? null, source: "recoveryCleanup" });
        return false;
      }
      for (const { item } of removals) {
        recoveryWrites.current.delete(item.id);
        resolveIssues(item.id, "recoveryCleanup");
      }
    }
    if (changed()) return false;
    ctx.finish(kept);
    return true;
  }

  return { stillApproved, closeOne, protectAll, finishSession };
}
