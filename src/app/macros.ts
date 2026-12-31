import type * as Bridge from "../core/bridge";
import { recordDiagnostic } from "../core/diagnostics";
import { AppError, toAppError, type Result } from "../core/errors";
import type { ErrorCode } from "../core/errorCodes";
import { reuseMacroResult } from "../core/macroResult";
import { generatesNormals, normalMacroReview, previewAction, writesFiles,
  type FolderMacroOutcome, type FolderMacroReport, type NormalMacroApproval } from "../core/macros";
import { matchesFolderPlan, pathKey } from "../core/projectAssets";
import type { PixelDocument } from "../core/types";
import { isTabDirty, markSaved, type DocTab, type WorkspaceState } from "../core/workspace";
import { diskConflict, replaceDocument, type EditDocument, type EnqueueFile, type Label, type Tab } from "./files";
import type { matchesEditTarget } from "./model";

type MacroContext = {
  bridge: Pick<typeof Bridge, "previewFolderMacro" | "runMacro" | "runFolderMacroFile" | "openProjectFile" | "markSelfSavedPath">;
  tab: Tab;
  workspace: { current: WorkspaceState };
  updateWorkspace: (update: (state: WorkspaceState) => WorkspaceState) => void;
  currentDoc: (item: DocTab) => PixelDocument;
  matchesEditTarget: typeof matchesEditTarget;
  busy: (id: string) => boolean;
  enqueueFile: EnqueueFile;
  editDocument: EditDocument;
  recordMacroSync: (definition: Bridge.MacroDef, item: DocTab, doc: PixelDocument) => void;
  invalidateMacroSync?: (id: string) => void;
  flagConflict: (id: string, path: string) => void;
  resolveReload: (id: string) => void;
  label: Label;
  errorMessage: (error: unknown) => string;
};

const done = { ok: true, value: undefined } as const;
function failure(code: ErrorCode, message: string) {
  return { ok: false, error: new AppError(code, message) } as const;
}

export function createMacroRunner(ctx: MacroContext) {
  const { bridge, tab, workspace, currentDoc, enqueueFile, label, errorMessage } = ctx;

  // A failed profile's files are rollback failures. Only successful rows
  // establish that the new contents are on disk.
  function publicationDetails(reports: unknown) {
    if (!Array.isArray(reports) || !reports.length || !reports.every(row =>
      row && typeof row.profileName === "string" && typeof row.profileId === "string"
      && typeof row.success === "boolean" && Array.isArray(row.files)
      && row.files.every((file: unknown) => typeof file === "string"))) return;
    const lines = new Set<string>();
    for (const row of reports) {
      const name = row.profileName || row.profileId;
      if (!row.success) {
        const reason = errorMessage({ code: row.code || "EXPORT_FAILED" });
        lines.add(label("预设导出失败 · ", "Profile export failed · ") + name + " · " + reason);
      }
      for (const file of row.files) {
        lines.add((row.success ? label("已写入 · ", "Written · ") : label("回滚未确认，请核对 · ", "Check rollback · "))
          + name + " · " + file);
      }
    }
    return [...lines].join("\n");
  }

  function fromNative(cause: unknown, id?: string) {
    const error = toAppError(cause, "IO");
    if (error.kind !== "cancelled") recordDiagnostic("macro.run", error, id ?? null);
    return failure(error.code, errorMessage(error));
  }

  async function runCurrent(item: DocTab | undefined, source: PixelDocument | null, definition: Bridge.MacroDef,
    preview?: PixelDocument, approval?: NormalMacroApproval): Promise<Result<void>> {
    if (!item) return failure("TAB_NOT_FOUND", label("请先打开工程。", "Open a project first."));
    const sync = writesFiles(definition);
    const unchanged = (current: DocTab) => ctx.matchesEditTarget(current, item) && current.doc === item.doc
      && current.path === item.path && current.diskVersion === item.diskVersion && !(sync && current.diskConflict)
      && !ctx.busy(item.id);
    try {
      return await enqueueFile<Result<void>>(item.id, async () => {
        if (approval?.signal?.aborted) return failure("CANCELLED", label("已取消", "Canceled"));
        const snapshot = tab(item.id);
        if (!snapshot) return failure("TAB_NOT_FOUND", label("工程已关闭。", "The project was closed."));
        if (workspace.current.activeTabId !== item.id || !unchanged(snapshot)
          || (approval?.source !== source && normalMacroReview(snapshot.doc, definition))) {
          return failure("REVISION_CONFLICT", label("工程已修改，请重新预览。", "The project changed. Preview again."));
        }
        const hasOutputs = sync && snapshot.doc.exportProfiles.length > 0;
        let next: PixelDocument;
        try {
          next = preview && !sync ? preview
            : await bridge.runMacro(currentDoc(snapshot), definition, snapshot.path ?? undefined);
        } catch (cause) {
          const error = toAppError(cause, "IO");
          if (hasOutputs && error.kind !== "cancelled") {
            ctx.invalidateMacroSync?.(item.id);
            const details = publicationDetails(error.details);
            if (details) {
              recordDiagnostic("macro.publish", error, item.id);
              const text = label("动作结果未应用到工程，请核对输出。", "Action results were not applied to the project. Check the outputs.");
              return { ok: false, error: new AppError(error.code, text + "\n" + details, { cause, details: error.details }) };
            }
          }
          return fromNative(error, item.id);
        }
        // A published sync must still be reflected in the original tab's undo history.
        const published = hasOutputs;
        if (!published && approval?.signal?.aborted) return failure("CANCELLED", label("已取消", "Canceled"));
        const live = tab(item.id);
        if (!live || !unchanged(live) || (!published && generatesNormals(definition) && workspace.current.activeTabId !== item.id)) {
          if (published) ctx.invalidateMacroSync?.(item.id);
          return failure("REVISION_CONFLICT", published
            ? label("预设已同步，但工程已变化，未应用动作结果。", "Profiles synced, but the project changed. Action results were not applied.")
            : label("宏执行期间工程已修改。", "The project changed while the macro was running."));
        }
        if (previewAction(definition).steps.length) {
          const applied = replaceDocument(ctx.editDocument, item.id, next, definition.name || label("动作宏", "Macro"),
            label("无法应用动作结果。", "Could not apply the action."));
          if (!applied.ok) {
            if (!published) return applied;
            ctx.invalidateMacroSync?.(item.id);
            return failure(applied.error.code, label("预设已同步，但动作结果未应用。", "Profiles synced, but the action was not applied.")
              + " " + applied.error.message);
          }
        }
        const applied = tab(item.id);
        if (applied) ctx.recordMacroSync(definition, applied, next);
        return done;
      });
    } catch (error) { return fromNative(error, item.id); }
  }

  async function reviewFolder(root: string, definition: Bridge.MacroDef, approved?: Bridge.FolderSource[]): Promise<Result<Bridge.FolderMacroEntry[]>> {
    try {
      const entries = await bridge.previewFolderMacro(root, definition, approved);
      const open = new Map(workspace.current.tabs.filter(item => item.path).map(item => [pathKey(item.path!), item]));
      const syncOnly = !previewAction(definition).steps.length;
      const value = entries.map(entry => {
        if (entry.error) return { ...entry, error: errorMessage(entry.error) };
        const loaded = open.get(pathKey(entry.path));
        const error = loaded && ctx.busy(loaded.id) ? label("正在编辑工程", "Editing in progress")
          : loaded && isTabDirty(loaded) ? label("有未保存更改", "Unsaved changes")
          : loaded && (loaded.diskConflict || loaded.diskVersion !== entry.diskVersion) ? errorMessage(new AppError("FILE_CHANGED", ""))
          : syncOnly && !entry.outputs.length ? label("无导出预设", "No export profiles") : null;
        return error ? { ...entry, error } : entry;
      });
      return { ok: true, value };
    } catch (error) { return fromNative(error); }
  }

  async function reload(loaded: DocTab, path: string, version: string, title: string): Promise<Result<void>> {
    const saved = await bridge.openProjectFile(path);
    const live = tab(loaded.id);
    if (saved.diskVersion !== version || !live || live.revision !== loaded.revision || live.path !== loaded.path
      || live.diskVersion !== loaded.diskVersion || live.diskConflict || isTabDirty(live) || ctx.busy(loaded.id)) {
      return failure("FILE_CHANGED", errorMessage(new AppError("FILE_CHANGED", "")));
    }
    const next = reuseMacroResult(currentDoc(loaded), saved.doc);
    const edited = replaceDocument(ctx.editDocument, loaded.id, next, title, label("无法载入宏结果", "Could not load macro result"));
    if (!edited.ok) return edited;
    const after = tab(loaded.id);
    if (!after) return failure("TAB_NOT_FOUND", label("工程已关闭。", "The project was closed."));
    ctx.updateWorkspace(state => markSaved(state, loaded.id, { doc: next, revision: after.revision, path, diskVersion: version }));
    ctx.resolveReload(loaded.id);
    void bridge.markSelfSavedPath(path).catch(error => recordDiagnostic("macro.markSaved", error, loaded.id));
    return done;
  }

  async function runFolder(root: string, definition: Bridge.MacroDef, reviewed: Bridge.FolderMacroEntry[],
    signal: AbortSignal): Promise<Result<FolderMacroReport>> {
    const checked = await reviewFolder(root, definition, reviewed.map(({ path, diskVersion }) => ({ path, diskVersion })));
    if (!checked.ok) return checked;
    if (!matchesFolderPlan(reviewed, checked.value)) {
      return failure("CONFLICT", label("批处理范围或输出已变化，请重新预览。", "Batch scope or outputs changed. Review again."));
    }
    const modifies = previewAction(definition).steps.length > 0;
    const entries: FolderMacroOutcome[] = checked.value.map(({ path, relativePath }) => ({
      path, relativePath, status: "notRun", original: "unchanged",
    }));
    for (const [index, entry] of checked.value.entries()) {
      if (signal.aborted) break;
      const { path, diskVersion: reviewedVersion } = entry;
      const outcome = entries[index];
      const id = workspace.current.tabs.find(item => item.path && pathKey(item.path) === pathKey(path))?.id;
      let syncUnconfirmed = false;
      async function applyFile(): Promise<Result<void>> {
        if (signal.aborted) return done;
        const loaded = id ? tab(id) : undefined;
        if (id && (!loaded?.path || pathKey(loaded.path) !== pathKey(path))) {
          return failure("FILE_CHANGED", errorMessage(new AppError("FILE_CHANGED", "")));
        }
        if (loaded && ctx.busy(loaded.id)) return failure("BUSY", label("正在编辑工程", "Editing in progress"));
        if (loaded && isTabDirty(loaded)) return failure("CONFLICT", label("工程有未保存更改", "Project has unsaved changes"));
        if (loaded && (loaded.diskConflict || loaded.diskVersion !== reviewedVersion)) {
          return failure("FILE_CHANGED", errorMessage(new AppError("FILE_CHANGED", "")));
        }
        if (modifies) outcome.original = "unknown";
        // A lost reply or a failed reload can follow a successful publication.
        // In that case the previous tab revision no longer certifies the files.
        syncUnconfirmed = !!loaded && writesFiles(definition) && entry.outputs.length > 0;
        const reply = await bridge.runFolderMacroFile(entry, definition);
        const { diskVersion, error } = reply;
        const saved = modifies && diskVersion !== reviewedVersion;
        // Keep the confirmed disk result and any export error even if reloading fails.
        outcome.original = saved ? "saved" : "unchanged";
        if (error) {
          const details = publicationDetails(reply.reports);
          outcome.error = details || label("导出失败 · ", "Export failed · ") + errorMessage(error);
        }
        if (saved && loaded) {
          const result = await reload(loaded, path, diskVersion, definition.name);
          if (!result.ok) return result;
        }
        if (loaded && !error) {
          const applied = tab(loaded.id);
          if (applied?.savedDoc && applied.diskVersion === diskVersion && !isTabDirty(applied) && !applied.diskConflict) {
            ctx.recordMacroSync(definition, applied, applied.savedDoc);
            syncUnconfirmed = false;
          }
        }
        outcome.status = error ? "failed" : "success";
        return done;
      }
      const result = await (id ? enqueueFile(id, applyFile) : applyFile()).catch(error => fromNative(error, id));
      if (id && syncUnconfirmed) ctx.invalidateMacroSync?.(id);
      if (!result.ok) {
        if (id && (outcome.original === "saved" || diskConflict(result.error))) ctx.flagConflict(id, path);
        outcome.status = "failed";
        outcome.error = [outcome.error, result.error.message].filter(Boolean).join("\n");
      }
    }
    const processed = entries.filter(item => item.status !== "notRun").length;
    const text = (processed < entries.length ? label("已停止，已处理 ", "Stopped. Processed ") : label("已处理 ", "Processed "))
      + processed + "/" + entries.length;
    return { ok: true, value: { text, entries } };
  }

  return { runCurrent, reviewFolder, runFolder };
}
