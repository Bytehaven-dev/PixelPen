import { useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, BookmarkPlus, Check, CopyPlus, History, Pencil, Trash2, X } from "lucide-react";
import { createRestorePoint, deleteRestorePoint, listRestorePoints, renameRestorePoint } from "../core/bridge";
import type { RestorePoint } from "../core/bridge";
import { projectFolders } from "../core/projectHistory";
import { belongsToTab, filterPoints } from "../core/restorePoints";
import type { PixelDocument } from "../core/types";
import { basename } from "../native";
import { Dialog, SearchField, label as t } from "../ui";
import { RestorePreview, restoreDate, restoreError, useRestorePreview } from "./RestorePreview";

type Props = {
  doc: PixelDocument | null;
  tabId: string;
  path: string | null;
  pending: number;
  onRecover: () => void;
  onCopy: (doc: PixelDocument, sourcePath: string | null) => void;
  onClose: () => void;
};

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
}

export default function RestorePoints({ doc, tabId, path, pending, onRecover, onCopy, onClose }: Props) {
  const [points, setPoints] = useState<RestorePoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [local, setLocal] = useState(false);
  const [selected, select] = useState("");
  const [name, setName] = useState("");
  const [edited, setEdited] = useState<{ id: string; label: string }>();
  const [deleting, setDeleting] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const filtered = useMemo(() => filterPoints(points, query, local ? { id: tabId, path } : undefined), [points, query, local, tabId, path]);
  const point = filtered.find((item) => item.id === selected) ?? filtered[0];
  const preview = useRestorePreview(point?.id);
  const matches = point && belongsToTab(point, tabId, path);
  const blocked = working || deleting !== undefined || edited !== undefined;
  const project = path ? basename(path) : doc?.name;
  const total = useMemo(() => points.reduce((sum, item) => sum + item.bytes, 0), [points]);
  const folders = useMemo(() => projectFolders(points.flatMap(item => item.sourcePath ? [item.sourcePath] : [])), [points]);

  useEffect(() => {
    let stale = false;
    void listRestorePoints().then((items) => {
      if (stale) return;
      setPoints(items);
      select(items.find((item) => belongsToTab(item, tabId, path))?.id ?? "");
    }).catch((reason) => { if (!stale) setError(restoreError(reason)); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [tabId, path]);

  useEffect(() => {
    list.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [point?.id, query, local]);

  function close() {
    if (lock.current) return;
    if (edited !== undefined) setEdited(undefined);
    else if (deleting) setDeleting(undefined);
    else onClose();
  }

  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setError("");
    try { await action(); }
    catch (reason) { setError(restoreError(reason)); }
    finally { lock.current = false; setWorking(false); }
  }

  function create() {
    if (!doc || !name.trim() || blocked || loading) return;
    void run(async () => {
      const created = await createRestorePoint(doc, name.trim(), tabId, path);
      setPoints((items) => [created, ...items]);
      setName("");
      setQuery("");
      select(created.id);
    });
  }

  function rename() {
    if (!edited?.label.trim() || !point || edited.id !== point.id) return;
    const label = edited.label.trim();
    void run(async () => {
      await renameRestorePoint(edited.id, label);
      setPoints((items) => items.map((item) => item.id === point.id ? { ...item, label } : item));
      setEdited(undefined);
      select(point.id);
      setQuery("");
    });
  }

  function remove() {
    if (!point || deleting !== point.id) return;
    void run(async () => {
      await deleteRestorePoint(deleting);
      setPoints((items) => items.filter((item) => item.id !== point.id));
      setDeleting(undefined);
    });
  }

  return <Dialog className="pp-dialog restore-center" icon={Bookmark} title={t("工程还原点", "Restore points")} close={close} closeDisabled={working}>
    {doc && <div className="point-create">
      <b title={path ?? project}>{project}</b>
      <input maxLength={64} aria-label={t("还原点名称", "Restore point name")} placeholder={t("还原点名称", "Restore point name")}
        disabled={blocked} value={name} onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); create(); } }} />
      <button className="primary" disabled={blocked || loading || !name.trim()} onClick={create}><BookmarkPlus />{t("创建还原点", "Create point")}</button>
    </div>}
    <div className="restore-layout">
      <section className="restore-list">
        <SearchField ariaLabel={t("搜索还原点", "Search points")} placeholder={t("搜索名称或工程路径", "Search name or path")}
          value={query} disabled={blocked} onChange={setQuery} />
        <div className="restore-heading">
          <b>{t("本机", "Local")} · {filtered.length}</b>
          {doc && <label><input type="checkbox" checked={local} disabled={blocked} onChange={(e) => setLocal(e.target.checked)} />{t("仅当前工程", "Current only")}</label>}
        </div>
        <div className="restore-rows" ref={list}>
          {filtered.map((item) => <button className="point-item" key={item.id} disabled={blocked} aria-pressed={item.id === point?.id}
            title={item.sourcePath ?? item.projectName} onClick={() => {
              if (item === point) preview?.retry?.();
              select(item.id);
              setError("");
            }}>
            <Bookmark size={15} /><span>
              <b>{item.label}</b>
              <span>{item.sourcePath ? [folders.get(item.sourcePath), basename(item.sourcePath)].filter(Boolean).join(" · ") : item.projectName}</span>
              <small>{restoreDate(item.createdAtMs)}</small>
            </span>
          </button>)}
          {!point && <p className="restore-hint">{loading ? t("读取中…", "Loading…")
            : points.length ? t("没有匹配的还原点", "No matching points") : t("还没有还原点", "No restore points yet")}</p>}
        </div>
        <div className="restore-total">{t(`共 ${points.length} 个`, `${points.length} ${points.length === 1 ? "point" : "points"} total`)} · {size(total)}</div>
      </section>
      <section className="restore-detail">
        {point ? <>
          <div className="restore-heading">
            {edited?.id === point.id ? <>
              <input autoFocus maxLength={64} aria-label={t("新的还原点名称", "New restore point name")} disabled={working} value={edited.label}
                onFocus={(e) => e.currentTarget.select()} onChange={(e) => setEdited({ id: edited.id, label: e.target.value })}
                onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === "Enter") { e.preventDefault(); rename(); } }} />
              <button className="pp-icon" aria-label={t("保存名称", "Save name")} disabled={working || !edited.label.trim()} onClick={rename}><Check /></button>
              <button className="pp-icon" aria-label={t("取消改名", "Cancel rename")} disabled={working} onClick={close}><X /></button>
            </> : <>
              <b title={point.label}>{point.label}</b>
              <button className="pp-icon" disabled={blocked} title={t("重命名还原点", "Rename point")}
                aria-label={t("重命名还原点", "Rename point")} onClick={() => setEdited({ id: point.id, label: point.label })}><Pencil /></button>
              <small>{size(point.bytes)}</small>
            </>}
          </div>
          <span className="restore-path" title={point.sourcePath ?? undefined}>{point.sourcePath || point.projectName}</span>
          {preview?.doc ? <RestorePreview key={point.id} doc={preview.doc} current={matches && doc ? doc : undefined} title={t("还原点", "Restore point")} />
            : <div className="restore-empty">{preview?.error || t("正在载入预览…", "Loading preview…")}</div>}
          {preview?.doc?.exportProfiles.some((profile) => profile.autoSyncOnSave) &&
            <p className="restore-hint">{t("副本默认关闭自动同步。", "Auto-sync is off for the copy.")}</p>}
        </> : <>
          {doc && <RestorePreview doc={doc} title={t("当前工程", "Current project")} />}
          {!loading && !error && !points.length && <p className="restore-hint">{t("还原点保留全部图层、帧和调色板，保存或退出后仍可用。", "Restore points keep all layers, frames and palettes after saving or quitting.")}</p>}
        </>}
      </section>
    </div>
    {error && <p role="alert" className="restore-error">{error}</p>}
    <div className="restore-actions">
      {point && deleting === point.id ? <>
        <strong className="restore-error" role="alert">{t("永久删除还原点「", "Permanently delete “") + point.label + t("」？", "”?")}</strong>
        <button className="pp-button" disabled={working} onClick={close}>{t("取消", "Cancel")}</button>
        <button className="danger" disabled={working} onClick={remove}>{t("确认删除", "Delete point")}</button>
      </> : <>
        {pending > 0 && <button className="pp-button" disabled={blocked} onClick={onRecover}><History />{t("待恢复", "Pending recovery")} · {pending}</button>}
        {point && <button className="pp-button" disabled={blocked} onClick={() => setDeleting(point.id)}><Trash2 />{t("删除…", "Delete…")}</button>}
        <span role="status">{working && t("处理中…", "Working…")}</span>
        <button className="pp-button" disabled={working} onClick={close}>{t("关闭", "Close")}</button>
        <button className="primary" title={t("打开为未保存副本，原工程不变。", "Open an unsaved copy without changing the original.")}
          disabled={blocked || !preview?.doc} onClick={() => { if (point && preview?.doc) onCopy(preview.doc, point.sourcePath); }}>
          <CopyPlus />{t("打开为副本", "Open as copy")}
        </button>
      </>}
    </div>
  </Dialog>;
}
