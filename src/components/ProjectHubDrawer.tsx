import { useEffect, useRef } from "react";
import { Folder, FolderOpen, Image, RefreshCw, Search, Upload, X } from "lucide-react";
import type { WorkspaceAsset } from "../core/bridge";
import type { Locale } from "../core/settings";
import "./panels.css";

export type ProjectHubDrawerProps = {
  open: boolean;
  rootDir: string | null;
  assets: readonly WorkspaceAsset[];
  query: string;
  activePath?: string | null;
  activity?: "idle" | "scanning" | "syncing";
  message?: string;
  error?: string;
  onQueryChange: (query: string) => void;
  onOpenDirectory: () => void;
  onRefresh: () => void;
  onSyncAll: () => void;
  onOpenProject: (path: string) => void;
  onClose: () => void;
  locale?: Locale;
};

function AssetThumbnail({ png }: { png: number[] }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const image = ref.current!;
    const url = URL.createObjectURL(new Blob([Uint8Array.from(png)], { type: "image/png" }));
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [png]);
  return <img ref={ref} width={34} height={34} alt="" loading="lazy" decoding="async" />;
}

export function ProjectHubDrawer({
  open, rootDir, assets, query, activePath, activity = "idle", message, error,
  onQueryChange, onOpenDirectory, onRefresh, onSyncAll, onOpenProject, onClose, locale = "zh-CN",
}: ProjectHubDrawerProps) {
  const english = locale === "en-US";
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  useEffect(() => {
    if (!open) return;
    const element = panel.current;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (rootDir) search.current?.focus({ preventScroll: true });
    else element?.focus({ preventScroll: true });
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open], .popup, .pp-select-popover, .pp-palette-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      latestClose.current();
    };
    window.addEventListener("keydown", onWindowKey, true);
    return () => {
      window.removeEventListener("keydown", onWindowKey, true);
      if (element?.contains(document.activeElement) || document.activeElement === document.body) {
        trigger.current?.focus({ preventScroll: true });
      }
    };
  }, [open, rootDir]);

  const title = english ? "Project assets" : "项目资产";
  const openLabel = english ? "Open project folder" : "打开项目目录";
  const refreshLabel = english ? "Refresh project assets" : "刷新项目资产";
  const syncLabel = english ? "Sync all projects" : "全部批量同步";
  const searchLabel = english ? "Search file names…" : "搜索文件名…";
  const clearLabel = english ? "Clear search" : "清空搜索";
  const closeLabel = english ? "Close project assets" : "关闭项目资产";
  const syncing = activity === "syncing";
  const scanning = activity === "scanning";
  const busy = syncing || scanning;
  const needle = query.trim().toLocaleLowerCase(locale);
  const shown = needle ? assets.filter((asset) => asset.name.toLocaleLowerCase(locale).includes(needle)) : assets;
  const stateLabel = english
    ? { synced: "Synced", stale: "Sync out of date", unconfigured: "Sync unconfigured" }
    : { synced: "已同步", stale: "同步已过期", unconfigured: "未配置同步" };
  const status = syncing ? (english ? "Syncing projects…" : "正在批量同步…") :
    scanning ? (english ? "Scanning folder…" : "正在扫描目录…") : message;

  return <aside
    ref={panel}
    tabIndex={-1}
    className="pp-project-hub"
    aria-label={title}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}
  >
    <header className="pp-panel-head pp-hub-head">
      <div className="pp-hub-title">
        <span className="pp-hub-badge" aria-hidden="true">
          <FolderOpen size={13} />
        </span>
        <h2>{title}</h2>
        {rootDir && <span className="pp-hub-count mono">{shown.length}</span>}
      </div>
      <button type="button" className="pp-icon" aria-label={closeLabel} data-tip={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div className="pp-hub-actions">
      <button type="button" className="pp-button pp-hub-open-btn" disabled={busy} onClick={onOpenDirectory} data-tip={openLabel} aria-label={openLabel}>
        <FolderOpen aria-hidden="true" /><span>{english ? "Open folder" : "打开目录"}</span>
      </button>
      <button
        type="button"
        className={"pp-icon" + (scanning ? " is-spinning" : "")}
        disabled={busy || !rootDir}
        onClick={onRefresh}
        data-tip={refreshLabel}
        aria-label={refreshLabel}
      >
        <RefreshCw aria-hidden="true" />
      </button>
      <button
        type="button"
        className="pp-icon"
        disabled={busy || !rootDir}
        onClick={onSyncAll}
        data-tip={syncLabel}
        aria-label={syncLabel}
      >
        <Upload aria-hidden="true" />
      </button>
    </div>
    {rootDir && (
      <div className="pp-hub-path" data-tip={rootDir}>
        <Folder size={12} aria-hidden="true" />
        <span className="pp-ellipsis">{rootDir}</span>
      </div>
    )}
    <div className="pp-hub-search-wrap" data-disabled={!rootDir || undefined}>
      <Search size={13} aria-hidden="true" />
      <input
        ref={search}
        type="text"
        className="pp-hub-search"
        value={query}
        placeholder={searchLabel}
        aria-label={searchLabel}
        disabled={!rootDir}
        onChange={(event) => onQueryChange(event.currentTarget.value)}
      />
      {query && (
        <button
          type="button"
          className="pp-hub-search-clear"
          aria-label={clearLabel}
          data-tip={clearLabel}
          onClick={() => {
            onQueryChange("");
            search.current?.focus({ preventScroll: true });
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </div>
    {status && <p className="pp-hub-state" role="status">{status}</p>}
    {error && <p className="pp-hub-state pp-error" role="alert">{error}</p>}
    {shown.length > 0 && (
      <ul className="pp-hub-list" aria-label={english ? "Assets" : "资产列表"} aria-busy={busy}>
        {shown.map((asset) => {
          const syncStatus = asset.syncStatus || "unconfigured";
          const syncTip = stateLabel[syncStatus];
          return <li key={asset.path}>
            <button
              type="button"
              className="pp-asset"
              onClick={() => onOpenProject(asset.path)}
              aria-current={activePath === asset.path ? "true" : undefined}
              data-tip={asset.error ? `${asset.relativePath} · ${asset.error}` : asset.relativePath}
            >
              <span className="pp-hub-thumb checker checker-slate" aria-hidden="true">
                {asset.thumbnailPng?.length ? <AssetThumbnail png={asset.thumbnailPng} /> : <Image size={14} />}
              </span>
              <span className="pp-asset-details">
                <span className="pp-ellipsis pp-asset-name">{asset.name}</span>
                <span className="pp-asset-meta">
                  {asset.width !== undefined && asset.height !== undefined && <span>{asset.width}×{asset.height}</span>}
                  {asset.frameCount !== undefined && <span>{asset.frameCount}{english ? " fr" : " 帧"}</span>}
                  {!!asset.tagCount && <span>{asset.tagCount}{english ? " tags" : " 标签"}</span>}
                </span>
              </span>
              <span className="pp-sync-dot" data-status={syncStatus} role="img" aria-label={syncTip} data-tip={syncTip} />
            </button>
          </li>;
        })}
      </ul>
    )}
    {!busy && !error && shown.length === 0 && (
      <div className="pp-hub-empty">
        <div className="pp-hub-empty-card">
          <span className="pp-hub-empty-icon" aria-hidden="true">
            {rootDir ? <Search size={18} /> : <FolderOpen size={18} />}
          </span>
          <strong>
            {rootDir
              ? needle ? (english ? "No matching assets" : "没有匹配的资产") : (english ? "No supported assets" : "目录中暂无资产")
              : (english ? "No project folder open" : "尚未选择项目目录")}
          </strong>
          <p>
            {rootDir
              ? needle
                ? (english ? "Try a shorter keyword or clear the filter." : "试试更短的关键词，或清空搜索条件。")
                : (english ? "Add .pxp or .png sprite files in this folder and refresh." : "在该目录中放入 .pxp 或 .png 精灵文件后刷新查看。")
              : (english ? "Open a folder to browse, search, and batch-sync sprite assets." : "打开工程目录，即可快速浏览、搜索并批量同步精灵资产。")}
          </p>
          {!rootDir && (
            <button type="button" className="primary pp-hub-empty-cta" disabled={busy} onClick={onOpenDirectory}>
              <FolderOpen size={13} aria-hidden="true" />
              <span>{english ? "Choose folder" : "选择项目目录"}</span>
            </button>
          )}
        </div>
      </div>
    )}
  </aside>;
}

export default ProjectHubDrawer;
