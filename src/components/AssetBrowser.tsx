import { useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { Folder, FolderOpen, Image, LocateFixed, RefreshCw, Star, Upload } from "lucide-react";
import { SearchField } from "../ui";
import { recordDiagnostic } from "../core/diagnostics";
import type { WorkspaceAsset, SyncChoice, BatchSyncReport } from "../core/bridge";
import type { Locale } from "../core/settings";
import { bookmarkKey, filterAssets, initialFilter, parentDirectory, pathKey, readStars } from "../core/projectAssets";
import type { AssetFilter } from "../core/projectAssets";
import { SyncReview } from "./SyncReview";
import { AssetThumbnail } from "./AssetThumbnail";
import { VisualSelect } from "./ui/Controls";
import "./assetBrowser.css";

export type AssetBrowserProps = {
  rootDir: string | null;
  assets: readonly WorkspaceAsset[];
  query: string;
  activePath?: string | null;
  dirtyPaths: string[];
  activity: "idle" | "scanning" | "syncing";
  message?: string;
  error?: string;
  onQueryChange: (query: string) => void;
  onOpenDirectory: () => void;
  onUseCurrentFolder: () => void;
  onRefresh: () => void;
  onSync: (choices: SyncChoice[], changedOnly: boolean) => Promise<BatchSyncReport | undefined>;
  onOpenProject: (path: string) => void;
  locale?: Locale;
};

const PAGE = 60;

export function AssetBrowser(props: AssetBrowserProps & { search: RefObject<HTMLInputElement | null> }) {
  const { assets, dirtyPaths, query, search, rootDir, activePath, activity, locale = "zh-CN" } = props;
  const english = locale === "en-US";
  const text = (zh: string, en: string) => english ? en : zh;
  const [filter, setFilter] = useState(initialFilter);
  const [limit, setLimit] = useState(PAGE);
  const [stars, setStars] = useState(() => {
    try { return readStars(localStorage.getItem(bookmarkKey)); }
    catch (error) { recordDiagnostic("favorites.read", error, null); return new Set<string>(); }
  });
  const [starError, setStarError] = useState(false);
  const [checked, setChecked] = useState(new Set<string>());
  const [review, setReview] = useState<Set<string>>();
  const list = useRef<HTMLUListElement>(null);
  // Canvas redraws supply new tab arrays even when the list of unsaved projects hasn't changed.
  const dirtyKey = dirtyPaths.map(pathKey).join("\0");
  const dirty = useMemo(() => new Set(dirtyKey ? dirtyKey.split("\0") : []), [dirtyKey]);
  const shown = useMemo(() => filterAssets(assets, query, filter, stars, dirty, locale),
    [assets, query, filter, stars, dirty, locale]);
  const eligible = useMemo(() => shown.filter((a) => a.kind === "pxp" && !a.error &&
    a.profiles?.length && !dirty.has(pathKey(a.path))), [shown, dirty]);
  // A scan can return distinct paths with the same case-folded key. Only review the exact checked rows.
  const chosen = useMemo(() => eligible.filter((asset) => checked.has(asset.path)), [eligible, checked]);
  const excluded = checked.size - chosen.length;
  const allChosen = eligible.length > 0 && chosen.length === eligible.length;
  const busy = activity !== "idle";
  const status = activity === "syncing" ? text("正在同步工程…", "Syncing projects…")
    : activity === "scanning" ? text("正在扫描目录…", "Scanning folder…") : props.message;
  const stateLabels = {
    synced: text("已同步", "Synced"), stale: text("待同步", "Pending"), unconfigured: text("无预设", "No profiles"),
    error: text("读取失败", "Unreadable"), dirty: text("未保存", "Unsaved"),
  };
  const currentDir = parentDirectory(activePath);
  function resetRange() {
    setLimit(PAGE);
    list.current?.scrollTo({ top: 0 });
  }
  function update(patch: Partial<AssetFilter>) {
    setFilter((prev) => ({ ...prev, ...patch }));
    resetRange();
  }
  function searchFor(value: string) {
    props.onQueryChange(value);
    resetRange();
  }
  function toggleStar(key: string) {
    const next = new Set(stars);
    if (next.has(key)) next.delete(key); else next.add(key);
    setStars(next);
    try { localStorage.setItem(bookmarkKey, JSON.stringify([...next])); setStarError(false); }
    catch (error) { recordDiagnostic("favorites.write", error, null); setStarError(true); }
  }
  const open = text("打开项目目录", "Open project folder");
  const refresh = text("刷新项目资产", "Refresh project assets");
  const onlyStars = text("只看收藏", "Favorites only");
  const keyword = text("搜索文件、路径、预设或引擎", "Search files, paths, profiles or engines");

  return <>
    {status && <p className="pp-hub-state" role="status">{status}</p>}
    {props.error && <p className="pp-hub-state pp-error" role="alert">{props.error}</p>}
    {starError && <p className="pp-hub-state pp-error">{text("收藏暂时无法保存在本机。", "Could not save favorites locally.")}</p>}
    {review ? <SyncReview assets={assets} paths={review} english={english} dirty={dirty} busy={busy}
      onBack={() => setReview(undefined)} onSync={props.onSync} /> : <>
      <div className="pp-hub-actions">
        <button type="button" className="pp-button pp-hub-open-btn" disabled={busy} onClick={props.onOpenDirectory} aria-label={open}>
          <FolderOpen size={14} />{text("打开目录", "Open folder")}</button>
        <button type="button" className="pp-button pp-hub-open-btn" disabled={busy || !currentDir}
          onClick={props.onUseCurrentFolder} data-tip={currentDir ?? text("先保存或打开一个工程", "Save or open a project first")}>
          <LocateFixed size={14} />{text("当前工程目录", "Project folder")}</button>
        <button type="button" className={"pp-icon" + (activity === "scanning" ? " is-spinning" : "")}
          disabled={busy || !rootDir} onClick={props.onRefresh} data-tip={refresh} aria-label={refresh}><RefreshCw /></button>
      </div>
      {rootDir ? <>
        <div className="pp-hub-path" data-tip={rootDir}><Folder size={12} /><span className="pp-ellipsis">{rootDir}</span></div>
        <SearchField inputRef={search} inputClass="pp-hub-search" value={query} placeholder={keyword} onChange={searchFor} />
        <div className="asset-filters">
          <VisualSelect size="xs" ariaLabel={text("资产类型", "File type")} value={filter.kind} onChange={(kind) => update({ kind })}
            options={[{ value: "all", label: text("全部类型", "All types") }, { value: "pxp", label: "PXP" },
              { value: "png", label: "PNG" }, { value: "aseprite", label: "Aseprite" }]} />
          <VisualSelect size="xs" ariaLabel={text("同步状态", "Sync status")} value={filter.status} onChange={(status) => update({ status })}
            options={[{ value: "all", label: text("全部状态", "Any status") }, ...Object.entries(stateLabels)
              .map(([value, label]) => ({ value: value as AssetFilter["status"], label }))]} />
          <VisualSelect size="xs" align="right" ariaLabel={text("资产排序", "Sort assets")} value={filter.order}
            onChange={(order) => setFilter((prev) => ({ ...prev, order }))}
            options={[{ value: "name", label: text("路径", "Path") }, { value: "modified", label: text("最新", "Recent") },
              { value: "frames", label: text("帧数", "Frames") }]} />
          <button type="button" className="pp-icon asset-star" aria-label={onlyStars} data-tip={onlyStars} aria-pressed={filter.starred}
            onClick={() => update({ starred: !filter.starred })}><Star /></button>
        </div>
        <div className="asset-count">
          <span>{text(`${shown.length} 项 · ${eligible.length} 个可同步工程`, `${shown.length} ${shown.length === 1 ? "item" : "items"} · ${eligible.length} syncable`)}</span>
          <button type="button" className="text-button" onClick={() => { update(initialFilter); props.onQueryChange(""); }}>{text("重置筛选", "Reset filters")}</button>
        </div>
        {excluded > 0 && <div className="asset-count" role="status">
          <span>{text(`已排除 ${excluded} 个隐藏或不可用的勾选项`, `${excluded} excluded (hidden or unavailable)`)}</span>
          <button type="button" className="text-button" disabled={busy} onClick={() => setChecked(new Set())}>
            {text("清空选择", "Clear all")}</button>
        </div>}
        <ul className="pp-hub-list asset-rows" aria-label={text("资产列表", "Assets")} aria-busy={busy} ref={list}>
          {shown.slice(0, limit).map((asset) => {
            const key = pathKey(asset.path), starred = stars.has(key);
            const state = asset.error ? "error" : dirty.has(key) ? "dirty" : asset.kind === "pxp" ? asset.syncStatus : null;
            const selectable = !asset.error && !!asset.profiles?.length && state !== "dirty" && asset.kind === "pxp";
            const starLabel = starred ? text("取消收藏", "Unstar") : text("收藏", "Star");
            const folder = parentDirectory(asset.relativePath);
            const importHint = asset.kind === "pxp" ? "" : text("导入为新工程", "Import as a new project");
            const selected = selectable && checked.has(asset.path);
            return <li key={asset.path} data-selected={selected || undefined}>
              <input type="checkbox" disabled={busy || !selectable} checked={selected}
                aria-label={text("选择 ", "Select ") + asset.relativePath} onChange={() => setChecked((old) => {
                  const next = new Set(old);
                  if (!next.delete(asset.path)) next.add(asset.path);
                  return next;
                })} />
              <button type="button" className="pp-asset" onClick={() => props.onOpenProject(asset.path)}
                aria-current={activePath && pathKey(activePath) === key ? "true" : undefined}
                aria-description={importHint || asset.relativePath}
                data-tip={[asset.relativePath, asset.error || importHint].filter(Boolean).join(" · ")}>
                <span className="pp-hub-thumb checker checker-slate" aria-hidden="true">
                  {asset.thumbnailPng?.length ? <AssetThumbnail png={asset.thumbnailPng} /> : <Image size={14} />}
                </span>
                <span className="pp-asset-details">
                  <span className="pp-ellipsis pp-asset-name">{asset.name}</span>
                  {folder && <small className="pp-ellipsis">{folder}</small>}
                  <span className="pp-asset-meta">
                    {!!asset.width && <span>{asset.width}×{asset.height}</span>}
                    {!!asset.frameCount && <span>{asset.frameCount}{text(" 帧", " fr")}</span>}
                    {!!asset.tagCount && <span>{asset.tagCount}{text(" 标签", " tags")}</span>}
                  </span>
                </span>
                {state ? <span className="asset-state" data-state={state} data-tip={asset.error ?? stateLabels[state]}>{stateLabels[state]}</span>
                  : importHint && <span className="asset-state">{text("导入副本", "Import copy")}</span>}
              </button>
              <button type="button" className="pp-icon asset-star" aria-label={starLabel + " " + asset.relativePath}
                data-tip={starLabel} aria-pressed={starred} onClick={() => toggleStar(key)}><Star /></button>
            </li>;
          })}
          {shown.length > limit && <li><button className="pp-button" type="button" onClick={() => setLimit(limit + PAGE)}>
            {text("显示更多", "Show more")}</button></li>}
          {!shown.length && !busy && <li className="asset-none">{assets.length ? text("没有匹配的资产", "No matching assets")
            : text("目录中没有可用的 PXP、PNG 或 Aseprite 文件。", "No PXP, PNG or Aseprite files found.")}</li>}
        </ul>
        <div className="asset-footer">
          <button type="button" className="pp-button" disabled={busy || !eligible.length}
            onClick={() => setChecked(old => {
              const next = new Set(old);
              for (const { path } of eligible) {
                if (allChosen) next.delete(path); else next.add(path);
              }
              return next;
            })}>
            {allChosen ? text("取消全选", "Deselect matches") : text("全选可同步", "Select all")}</button>
          <button type="button" className="primary" disabled={busy || !chosen.length} onClick={() =>
            setReview(new Set(chosen.map((a) => a.path)))}>
            <Upload size={13} />{text("预览所选", "Review selected")} ({chosen.length})
          </button>
        </div>
      </> : <div className="pp-hub-empty">
        <div className="pp-hub-empty-card">
          <span className="pp-hub-empty-icon"><FolderOpen size={18} /></span>
          <strong>{text("尚未选择项目目录", "Choose a project folder")}</strong>
        </div>
      </div>}
    </>}
  </>;
}
