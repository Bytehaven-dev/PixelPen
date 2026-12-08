import { useEffect, useRef } from "react";
import { FolderOpen, Image, RefreshCw, Upload, X } from "lucide-react";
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
  return <img ref={ref} width={32} height={32} alt="" loading="lazy" decoding="async" />;
}

export function ProjectHubDrawer({
  open, rootDir, assets, query, activePath, activity = "idle", message, error,
  onQueryChange, onOpenDirectory, onRefresh, onSyncAll, onOpenProject, onClose, locale = "zh-CN",
}: ProjectHubDrawerProps) {
  const english = locale === "en-US";
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const element = panel.current;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    search.current?.focus({ preventScroll: true });
    return () => {
      if (element?.contains(document.activeElement) || document.activeElement === document.body) {
        trigger.current?.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;
  const title = english ? "Project assets" : "项目资产";
  const openLabel = english ? "Open project folder" : "打开项目目录";
  const refreshLabel = english ? "Refresh project assets" : "刷新项目资产";
  const syncLabel = english ? "Sync all projects" : "全部批量同步";
  const searchLabel = english ? "Search file names" : "搜索文件名";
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

  return <aside ref={panel} className="pp-project-hub" aria-label={title} onKeyDown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }}>
    <header className="pp-panel-head">
      <h2>{title}</h2>
      <button type="button" className="pp-icon" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div className="pp-hub-actions">
      <button type="button" className="pp-button" disabled={busy} onClick={onOpenDirectory} title={openLabel} aria-label={openLabel}>
        <FolderOpen aria-hidden="true" />{english ? "Folder" : "打开目录"}
      </button>
      <button type="button" className="pp-icon" disabled={busy || !rootDir} onClick={onRefresh} title={refreshLabel} aria-label={refreshLabel}>
        <RefreshCw aria-hidden="true" />
      </button>
      <button type="button" className="pp-icon" disabled={busy || !rootDir} onClick={onSyncAll} title={syncLabel} aria-label={syncLabel}>
        <Upload aria-hidden="true" />
      </button>
    </div>
    {rootDir && <div className="pp-hub-path pp-ellipsis" title={rootDir}>{rootDir}</div>}
    <input ref={search} type="search" className="pp-hub-search" value={query} placeholder={searchLabel}
      aria-label={searchLabel} onChange={(event) => onQueryChange(event.currentTarget.value)} />
    {status && <p className="pp-hub-state" role="status">{status}</p>}
    {error && <p className="pp-hub-state pp-error" role="alert">{error}</p>}
    <ul className="pp-hub-list" aria-label={english ? "Assets" : "资产列表"} aria-busy={busy}>
      {shown.map((asset) => {
        const syncStatus = asset.syncStatus || "unconfigured";
        const syncLabel = stateLabel[syncStatus];
        return <li key={asset.path}>
          <button type="button" className="pp-asset" onClick={() => onOpenProject(asset.path)}
            aria-current={activePath === asset.path ? "true" : undefined}
            title={asset.error ? `${asset.relativePath} · ${asset.error}` : asset.relativePath}>
            <span className="pp-hub-thumb checker checker-dark" aria-hidden="true">
              {asset.thumbnailPng?.length ? <AssetThumbnail png={asset.thumbnailPng} /> : <Image size={14} />}
            </span>
            <span className="pp-asset-details">
              <span className="pp-ellipsis">{asset.name}</span>
              <span className="pp-asset-meta">
                {asset.width !== undefined && asset.height !== undefined && <span>{asset.width}×{asset.height}</span>}
                {asset.frameCount !== undefined && <span>{asset.frameCount}{english ? " fr" : " 帧"}</span>}
                {!!asset.tagCount && <span>{asset.tagCount}{english ? " tags" : " 标签"}</span>}
              </span>
            </span>
            <span className="pp-sync-dot" data-status={syncStatus} role="img" aria-label={syncLabel} title={syncLabel} />
          </button>
        </li>;
      })}
    </ul>
    {!busy && !error && shown.length === 0 && <p className="pp-hub-state">
      {rootDir
        ? needle ? (english ? "No matching files" : "没有匹配的文件") : (english ? "No supported assets found" : "未找到支持的资产")
        : (english ? "Choose a project folder" : "请选择项目目录")}
    </p>}
  </aside>;
}

export default ProjectHubDrawer;
