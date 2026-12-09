import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Folder, FolderOpen, Image, RefreshCw, Search, ShieldCheck, Upload, X } from "lucide-react";
import type { WorkspaceAsset } from "../core/bridge";
import { defaultLintRules } from "../core/lint";
import type { FileLintFindings, LintRules, LintViolation } from "../core/lint";
import type { Locale } from "../core/settings";
import { ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";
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
  onLintCurrent?: (rules: LintRules) => FileLintFindings | null;
  onLintWorkspace?: (rules: LintRules) => Promise<FileLintFindings[]>;
  onJumpViolation?: (path: string, violation: LintViolation) => void;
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
  onQueryChange, onOpenDirectory, onRefresh, onSyncAll, onOpenProject,
  onLintCurrent, onLintWorkspace, onJumpViolation, onClose, locale = "zh-CN",
}: ProjectHubDrawerProps) {
  const english = locale === "en-US";
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const [hubTab, setHubTab] = useState<"assets" | "lint">("assets");
  const [rules, setRules] = useState<LintRules>(defaultLintRules);
  const [tagsText, setTagsText] = useState("");
  const [lintBusy, setLintBusy] = useState(false);
  const [lintError, setLintError] = useState<string | null>(null);
  const [lintResults, setLintResults] = useState<FileLintFindings[] | null>(null);

  useEffect(() => {
    if (!open) return;
    const element = panel.current;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (hubTab === "assets" && rootDir) search.current?.focus({ preventScroll: true });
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
  }, [open, rootDir, hubTab]);

  const parsedRules = (): LintRules => ({
    ...rules,
    requiredTags: tagsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
  });

  function runCurrentLint() {
    if (!onLintCurrent) return;
    setLintError(null);
    const finding = onLintCurrent(parsedRules());
    setLintResults(finding ? [finding] : []);
  }

  async function runWorkspaceLint() {
    if (!onLintWorkspace || !rootDir || lintBusy) return;
    setLintBusy(true);
    setLintError(null);
    try {
      setLintResults(await onLintWorkspace(parsedRules()));
    } catch (err) {
      setLintError(err instanceof Error ? err.message : String(err));
    } finally {
      setLintBusy(false);
    }
  }

  const totalViolations = lintResults ? lintResults.reduce((sum, item) => sum + item.violations.length, 0) : 0;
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
  const ruleLabel = (rule: string) => {
    const map: Record<string, [string, string]> = {
      maxCanvasSide: ["尺寸超限", "Canvas size"],
      maxAtlasMemoryKb: ["显存超预算", "Atlas VRAM"],
      requiredTags: ["缺少标签", "Missing tag"],
      forbidOutOfBoundsHitbox: ["判定框越界", "OOB hitbox"],
      requireFreshSync: ["同步过期", "Stale sync"],
      enforcePaletteOnly: ["色板越界", "Off-palette"],
      projectRead: ["读取失败", "Read error"],
    };
    const pair = map[rule];
    return pair ? (english ? pair[1] : pair[0]) : rule;
  };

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
          {hubTab === "lint" ? <ShieldCheck size={13} /> : <FolderOpen size={13} />}
        </span>
        <h2>{title}</h2>
        {hubTab === "assets" && rootDir && <span className="pp-hub-count mono">{shown.length}</span>}
        {hubTab === "lint" && lintResults !== null && (
          <span className={"pp-hub-count mono" + (totalViolations > 0 ? " is-warn" : " is-ok")}>{totalViolations}</span>
        )}
      </div>
      <button type="button" className="pp-icon" aria-label={closeLabel} data-tip={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </header>
    <SegmentedControl
      fullWidth
      size="sm"
      ariaLabel={title}
      value={hubTab}
      options={[
        { value: "assets", label: english ? "Assets" : "资产列表", icon: <FolderOpen size={12} /> },
        {
          value: "lint",
          label: lintResults !== null
            ? (english ? `Lint (${totalViolations})` : `质检 (${totalViolations})`)
            : (english ? "Asset lint" : "资产质检"),
          icon: <ShieldCheck size={12} />,
        },
      ]}
      onChange={setHubTab}
    />
    {hubTab === "assets" ? <>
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
    </> : (
      <div className="pp-lint-pane">
        <div className="pp-lint-rules">
          <div className="pp-lint-num-row">
            <ScrubNumber compact label={english ? "Max side" : "最大边长"} unit="px"
              value={rules.maxCanvasSide ?? 256} min={8} max={1024}
              onChange={(maxCanvasSide) => setRules((r) => ({ ...r, maxCanvasSide }))} />
            <ScrubNumber compact label={english ? "VRAM" : "图集预算"} unit="KB"
              value={rules.maxAtlasMemoryKb ?? 512} min={4} max={65536}
              onChange={(maxAtlasMemoryKb) => setRules((r) => ({ ...r, maxAtlasMemoryKb }))} />
          </div>
          <input
            type="text"
            className="pp-lint-tags"
            value={tagsText}
            placeholder={english ? "Required tags (e.g. idle, walk)" : "必填标签（逗号分隔，如 idle, walk）"}
            aria-label={english ? "Required tags" : "必填动画标签"}
            onChange={(e) => setTagsText(e.currentTarget.value)}
          />
          <ToggleSwitch checked={rules.forbidOutOfBoundsHitbox}
            label={english ? "Forbid out-of-bounds hitboxes" : "禁止判定框超出画布"}
            onChange={(forbidOutOfBoundsHitbox) => setRules((r) => ({ ...r, forbidOutOfBoundsHitbox }))} />
          <ToggleSwitch checked={rules.enforcePaletteOnly}
            label={english ? "Enforce palette colors only" : "严格限制在调色板内"}
            onChange={(enforcePaletteOnly) => setRules((r) => ({ ...r, enforcePaletteOnly }))} />
          <ToggleSwitch checked={rules.requireFreshSync}
            label={english ? "Require fresh engine sync" : "要求引擎同步为最新"}
            onChange={(requireFreshSync) => setRules((r) => ({ ...r, requireFreshSync }))} />
        </div>
        <div className="pp-lint-actions">
          <button type="button" className="primary pp-lint-run" disabled={!onLintCurrent || lintBusy} onClick={runCurrentLint}>
            <ShieldCheck size={13} aria-hidden="true" />
            <span>{english ? "Lint current" : "检查当前工程"}</span>
          </button>
          {onLintWorkspace && (
            <button type="button" className="pp-button" disabled={!rootDir || lintBusy} onClick={() => void runWorkspaceLint()}>
              {lintBusy ? (english ? "Scanning…" : "检查中…") : (english ? "Lint folder" : "检查整个目录")}
            </button>
          )}
        </div>
        {lintError && <p className="pp-hub-state pp-error" role="alert">{lintError}</p>}
        {lintResults !== null && (
          <div className="pp-lint-results">
            {totalViolations === 0 ? (
              <div className="pp-lint-pass">
                <CheckCircle2 size={20} aria-hidden="true" />
                <strong>{english ? "All checks passed" : "全部质检通过"}</strong>
                <span>{english ? `${lintResults.length} project(s) checked · 0 issues` : `已检查 ${lintResults.length} 个工程 · 0 项问题`}</span>
              </div>
            ) : (
              <ul className="pp-hub-list" aria-label={english ? "Lint violations" : "质检问题列表"}>
                {lintResults.flatMap((file) => {
                  const fileName = file.path.split(/[\\/]/).at(-1) ?? file.path;
                  return file.violations.map((v, idx) => (
                    <li key={`${file.path}:${idx}`}>
                      <button
                        type="button"
                        className="pp-lint-item"
                        onClick={() => onJumpViolation?.(file.path, v)}
                      >
                        <div className="pp-lint-item-head">
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span className="pp-lint-badge">{ruleLabel(v.rule)}</span>
                          <span className="pp-ellipsis pp-lint-file">{fileName}</span>
                        </div>
                        <p className="pp-lint-msg">{v.message}</p>
                        {(v.frame !== undefined || v.layer || v.x !== undefined) && (
                          <div className="pp-lint-loc mono">
                            {v.frame !== undefined && <span>F{v.frame + 1}</span>}
                            {v.layer && <span>{v.layer}</span>}
                            {v.x !== undefined && v.y !== undefined && <span>({v.x},{v.y})</span>}
                          </div>
                        )}
                      </button>
                    </li>
                  ));
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    )}
  </aside>;
}

export default ProjectHubDrawer;
