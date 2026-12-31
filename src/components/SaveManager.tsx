import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronLeft, ChevronRight, FilePlus2, RefreshCw, Save } from "lucide-react";
import { FrameThumbnail } from "../Artwork";
import { FILE_MISSING, openProjectFile } from "../core/bridge";
import { diskConflict, redirectedProject, type Review, type WriteResult } from "../app/files";
import { toAppError, type Result } from "../core/errors";
import { reportError } from "../core/statusBar";
import type { Locale } from "../core/settings";
import type { SaveRequest, StatusIssue, SyncOutcome } from "../core/statusBar";
import type { PixelDocument } from "../core/types";
import { canBatchSave, isTabDirty } from "../core/workspace";
import type { DocTab } from "../core/workspace";
import { basename } from "../native";
import { Dialog } from "../ui";
import { ComparisonFrame } from "./ComparisonFrame";
import { confirmationEvents, useConfirmFocus } from "./confirmation";
import "./panels.css";
import "./saveManager.css";

type Props = {
  tabs: readonly DocTab[];
  initialId: string;
  review: boolean;
  issues: readonly StatusIssue[];
  save: (id: string, request: SaveRequest, review?: Review, batchRevision?: number, pending?: DocTab[]) => Promise<WriteResult>;
  syncSaved: (saved: DocTab[], selected: readonly DocTab[], firstSavePaths: ReadonlyMap<string, string>) => Promise<SyncOutcome[]>;
  reload: (id: string, path: string, review: Review) => Promise<Result<void>>;
  onClose: () => void;
  locale: Locale;
};
type Version = { id: string; version?: string; doc?: PixelDocument; error?: string };
const title = (tab: DocTab) => tab.path ? basename(tab.path) : tab.doc.name;

export default function SaveManager({ tabs, initialId, review, issues, save, syncSaved, reload, onClose, locale }: Props) {
  const t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const [chosen, setChosen] = useState(() => new Set(review ? [] : tabs.filter((tab) => tab.path && canBatchSave(tab)).map((tab) => tab.id)));
  const [selected, setSelected] = useState(initialId);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [info, setInfo] = useState("");
  const [disk, setDisk] = useState<Version>();
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState<number>();
  const [confirm, setConfirm] = useState<Review>();
  const focus = useConfirmFocus(!!confirm);
  const [working, setWorking] = useState(false);
  const job = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const current = tabs.find((tab) => tab.id === selected) ?? tabs[0];
  const conflictPath = current?.diskConflict ? current.path : null;
  const ready = tabs.filter(canBatchSave);
  const batch = ready.filter((item) => chosen.has(item.id));
  const conflicts = tabs.filter((item) => item.diskConflict).length;
  const autoSync = batch.filter((item) => item.doc.exportProfiles.some((profile) => profile.autoSyncOnSave)).length;
  // Rows reflect unresolved issues across visits. The footer counts only this operation.
  const writeErrors = new Map<string, StatusIssue>();
  const syncErrors = new Map<string, string[]>();
  for (const issue of issues) {
    if (!issue.tabId) continue;
    if (issue.source === "save") writeErrors.set(issue.tabId, issue);
    if (issue.source === "sync") {
      const names = syncErrors.get(issue.tabId) ?? [];
      const name = issue.profileName || issue.profileId || t("未命名预设", "Unnamed profile");
      names.push(issue.batchPeers?.length && issue.text ? name + " · " + issue.text : name);
      syncErrors.set(issue.tabId, names);
    }
  }
  const status = [
    !working && conflicts ? t("待核对 ", "Needs review ") + conflicts : "",
    info,
  ].filter(Boolean).join(" · ");
  const syncWarning = !working && autoSync ? t(`所选 ${autoSync} 个工程会自动同步，可能覆盖导出文件。`,
    `Auto-sync may overwrite exports for ${autoSync} selected project${autoSync === 1 ? "" : "s"}.`) : "";
  const blocked = working || !!confirm;
  const preview = current?.diskConflict && disk?.id === current.id ? disk : undefined;

  useLayoutEffect(() => {
    list.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  useEffect(() => {
    setDisk(undefined);
    setPage(undefined);
    if (!conflictPath) return;
    let stopped = false;
    void openProjectFile(conflictPath).then(({ doc, diskVersion, destination }) => {
      if (stopped) return;
      if (redirectedProject(conflictPath, destination)) {
        setDisk({ id: selected, error: t("此路径已指向其他文件。请重新打开文件或将当前工程另存为副本。",
          "This path now points to a different file. Reopen it or save a copy of this project.") });
      } else setDisk({ id: selected, version: diskVersion, doc });
    }).catch((error) => {
      if (stopped) return;
      const failure = toAppError(error, "IO");
      // FILE_MISSING is also the native compare-and-create version for an absent file.
      if (failure.code === "FILE_MISSING") setDisk({ id: selected, version: FILE_MISSING });
      else reportError(failure, { scope: "inline", source: "reload", tabId: selected,
        inline: error => setDisk({ id: selected, error }) });
    });
    return () => { stopped = true; };
  }, [selected, conflictPath, refresh]);

  function refreshDisk() {
    setConfirm(undefined);
    setDisk(undefined);
    setRefresh((n) => n + 1);
  }

  function close() {
    if (job.current) return;
    if (confirm) setConfirm(undefined);
    else onClose();
  }

  async function apply(items: DocTab[], mode: "batch" | "copy" | "overwrite" | "reload", review?: Review) {
    if (job.current || !items.length) return;
    job.current = true;
    setWorking(true);
    setConfirm(undefined);
    let completed = 0, attemptedProfiles = 0, failedProfiles = 0;
    const pending: DocTab[] | undefined = mode === "batch" && autoSync > 1 ? [] : undefined;
    const firstSavePaths = new Map<string, string>();
    function countSync(results: SyncOutcome[]) {
      attemptedProfiles += results.length;
      failedProfiles += results.filter(profile => !profile.success).length;
    }
    try {
      for (const [index, item] of items.entries()) {
        const id = item.id;
        setInfo(t("处理中 ", "Working ") + (index + 1) + "/" + items.length + " · " + title(item));
        let issue = "";
        const request: SaveRequest = { as: mode === "copy" };
        const inline = (error: unknown) => reportError(error, { scope: "inline", tabId: id,
          source: mode === "reload" ? "reload" : "save", inline: text => { issue = text; } });
        let success = false;
        if (mode === "reload" && review) {
          const result = await reload(id, review.path, review);
          success = result.ok;
          if (!result.ok) {
            if (diskConflict(result.error)) refreshDisk();
            inline(result.error);
          }
        } else {
          const result = await save(id, request, review, mode === "batch" ? item.revision : undefined, pending);
          if (!result.ok) {
            // A failed first write still reserves its relative outputs. Cancellation reserves nothing.
            if (pending && !item.path && request.path && result.error.code !== "CANCELLED") firstSavePaths.set(id, request.path);
            if (result.review && id === selected) refreshDisk();
            // Persistent save failures come from writeErrors, including the original retry path.
            if (result.review || result.error.severity === "info") inline(result.error);
          } else if (!result.value.saved) issue = t("已取消或内容有变化", "Canceled or changed");
          else {
            success = true;
            countSync(result.value.sync);
          }
        }
        if (success) {
          completed++;
          setChosen((prev) => { const next = new Set(prev); next.delete(id); return next; });
        }
        setNotes((prev) => ({ ...prev, [id]: issue }));
      }
      if (pending?.length) {
        setInfo(t("正在核对并同步导出预设…", "Checking and syncing export profiles…"));
        countSync(await syncSaved(pending, items, firstSavePaths));
      }
      if (mode === "reload") setInfo(completed ? t("已加载磁盘版本", "Reloaded from disk") : "");
      else setInfo(t("工程已保存 ", "Projects saved ") + completed + "/" + items.length
        + (failedProfiles ? t(" · 预设同步失败 ", " · Profile sync failures ") + failedProfiles + "/" + attemptedProfiles : ""));
    } catch (error) {
      reportError(error, { scope: "inline", source: "save", tabId: selected, inline: setInfo });
    } finally {
      job.current = false;
      setWorking(false);
    }
  }

  function picture(doc: PixelDocument, caption: string, frame: number) {
    return <figure>
      <div className="save-art checker checker-slate"><ComparisonFrame doc={doc} index={frame} maxSide={196} /></div>
      <figcaption>{caption}</figcaption>
      <small>{doc.width}×{doc.height} · {frame < doc.frames.length && (frame + 1) + "/"}{doc.frames.length} {t("帧", doc.frames.length === 1 ? "frame" : "frames")}</small>
    </figure>;
  }

  function detail(item: DocTab) {
    const count = Math.max(item.doc.frames.length, preview?.doc?.frames.length ?? 0);
    const frame = Math.min(page ?? item.activeFrame, count - 1);
    const checked = preview?.version && item.path
      ? { path: item.path, revision: item.revision, version: preview.version } : undefined;
    const missing = preview?.version === FILE_MISSING;
    const error = writeErrors.get(item.id);
    const failed = syncErrors.get(item.id);
    const problem = notes[item.id] || (error && [error.save?.as && error.save.path, error.text].filter(Boolean).join(" · "));
    return <section className="save-detail">
      <div className="save-title">
        <b title={title(item)}>{title(item)}</b>
        {item.diskConflict && <button className="pp-icon" disabled={blocked} onClick={refreshDisk}
          aria-label={t("刷新磁盘版本", "Refresh disk version")}><RefreshCw /></button>}
      </div>
      <span className="save-path" title={item.path ?? item.recovery?.sourcePath}>{item.path ?? (item.recovery?.sourcePath
        ? t("另存副本 · 来源 ", "Save a copy · Source ") + item.recovery.sourcePath
        : t("首次保存时选择路径", "Choose a path on first save"))}</span>
      <div className="save-versions">
        {picture(item.doc, t("编辑器", "Editor"), frame)}
        {item.diskConflict && (preview?.doc ? picture(preview.doc, t("磁盘", "Disk"), frame)
          : <div className="save-unavailable">{missing ? t("原文件已移动或删除", "File moved or deleted")
            : preview?.error ?? t("正在读取磁盘版本…", "Reading from disk…")}</div>)}
      </div>
      {count > 1 && <div className="save-frames">
        <button className="pp-icon" disabled={blocked || frame <= 0} aria-label={t("上一帧", "Previous frame")}
          onClick={() => setPage(frame - 1)}><ChevronLeft /></button>
        <input type="range" min={0} max={count - 1} step={1} value={frame} disabled={blocked} aria-label={t("对比帧", "Preview frame")}
          onChange={(e) => setPage(e.target.valueAsNumber)} />
        <button className="pp-icon" disabled={blocked || frame >= count - 1} aria-label={t("下一帧", "Next frame")}
          onClick={() => setPage(frame + 1)}><ChevronRight /></button>
      </div>}
      {item.diskConflict && !confirm && <p className="save-warning">
        {t("批量保存将跳过此工程。", "Batch save skips this file.")}
        {preview?.doc && (item.history.redoDepth > 0
          ? t("重新加载会替换当前内容并清除可重做的步骤。另存为可保留两个版本。", " Reload replaces your edits and clears redo history. Save As keeps both versions.")
          : t("重新加载会替换当前内容，另存为可保留两个版本。", " Reload replaces your edits. Save As keeps both versions."))}
      </p>}
      {problem && <p role="alert" className="save-warning">{problem}</p>}
      {failed && <p className="save-warning">{t("同步失败 · ", "Sync failed · ")}{failed.join(t("、", ", "))}</p>}
      {confirm ? <div className="save-confirm" role="alertdialog" aria-label={t("确认写入磁盘", "Confirm write")} {...confirmationEvents}>
        <span>{missing ? t("在原路径重新创建工程？", "Recreate the original file?")
          : t("用编辑器版本覆盖磁盘文件？此操作无法撤销。", "Replace the disk file with your edits? This cannot be undone.")}</span>
        <div className="save-tools">
          <button ref={focus.cancel} className="pp-button" onClick={close}>{t("取消", "Cancel")}</button>
          <button className={missing ? "primary" : "danger"} onClick={() => void apply([item], "overwrite", confirm)}>
            {missing ? t("确认创建", "Recreate file") : t("确认覆盖", "Confirm overwrite")}
          </button>
        </div>
      </div> : <div className="save-tools">
        <button className="pp-button" disabled={blocked} onClick={() => void apply([item], "copy")}>
          <FilePlus2 />{t("另存为…", "Save as…")}
        </button>
        {item.diskConflict && <>
          <button className="pp-button" disabled={blocked || !preview?.doc || !checked}
            onClick={() => void apply([item], "reload", checked)}>{t("重新加载", "Reload")}</button>
          <button ref={focus.trigger} className="pp-button" disabled={blocked || !checked}
            onClick={() => setConfirm(checked)}>{missing ? t("重新创建…", "Recreate…") : t("覆盖磁盘…", "Overwrite…")}</button>
        </>}
      </div>}
    </section>;
  }

  return <Dialog title={review && conflicts ? t("核对磁盘版本", "Review disk version") : t("批量保存", "Save multiple projects")}
    icon={Save} close={close} closeDisabled={working} className="pp-dialog save-manager">
    <div className="save-layout">
      <section className="save-browser">
        <div className="save-title">
          <b>{t("打开的工程", "Open projects")} · {tabs.length}</b>
          <button className="pp-button" disabled={blocked || !ready.length}
            onClick={() => setChosen(new Set(ready.length === batch.length ? [] : ready.map((item) => item.id)))}>
            {batch.length && ready.length === batch.length ? t("取消全选", "Clear") : t("全选可保存项", "Select eligible")}
          </button>
        </div>
        <div className="save-rows" ref={list}>
          {tabs.map((item) => {
            const available = canBatchSave(item);
            const dirty = isTabDirty(item);
            const failed = syncErrors.get(item.id)?.length;
            const warning = !!(item.diskConflict || notes[item.id] || writeErrors.has(item.id) || failed);
            const file = !item.path ? t("未选择路径", "No path yet") : dirty ? t("未保存", "Unsaved") : t("已保存", "Saved");
            const name = title(item);
            const folder = item.recovery?.sourcePath ? t("来源 · ", "Source · ") + item.recovery.sourcePath
              : item.path && tabs.some(other => other.id !== item.id && title(other) === name)
              ? item.path.slice(0, -name.length) : "";
            return <div key={item.id} className="save-row" data-active={selected === item.id} data-warning={warning}>
              <input type="checkbox" disabled={blocked || !available}
                aria-label={t("选择保存 ", "Save ") + (item.recovery?.sourcePath ? name + " · " + folder : folder + name)}
                checked={available && chosen.has(item.id)}
                onChange={() => setChosen((prev) => {
                  const next = new Set(prev);
                  if (next.has(item.id)) next.delete(item.id);
                  else next.add(item.id);
                  return next;
                })} />
              <button className="save-pick" disabled={blocked} aria-pressed={selected === item.id}
                title={item.path ?? item.recovery?.sourcePath ?? name} onClick={() => setSelected(item.id)}>
                <span className="checker checker-slate"><FrameThumbnail doc={item.doc} index={item.activeFrame} maxSide={40} /></span>
                <span className="save-caption">
                  <b>{name}</b>
                  {folder && <small className="save-folder"><bdi dir="ltr">{folder}</bdi></small>}
                  <small>{item.diskConflict ? t("磁盘版本已变化", "Changed on disk")
                    : writeErrors.has(item.id) ? t("保存失败", "Save failed")
                    : notes[item.id] || (failed ? file + t(` · ${failed} 个预设同步失败`, ` · Sync failed (${failed})`) : file)}</small>
                </span>
                {warning ? <AlertTriangle size={15} /> : !dirty && item.path && <Check size={15} />}
              </button>
            </div>;
          })}
        </div>
      </section>
      {current && detail(current)}
    </div>
    <div className="save-footer">
      {(status || syncWarning) && <span role="status">{status}{status && syncWarning && <br />}{syncWarning}</span>}
      <button className="pp-button" disabled={blocked} onClick={close}>{t("关闭", "Close")}</button>
      <button className="primary" disabled={blocked || !batch.length} onClick={() => void apply(batch, "batch")}>
        {t("保存所选", "Save selected")} · {batch.length}
      </button>
    </div>
  </Dialog>;
}
