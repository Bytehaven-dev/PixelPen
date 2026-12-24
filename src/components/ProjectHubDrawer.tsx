import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderOpen, ShieldCheck, X } from "lucide-react";
import { AssetBrowser } from "./AssetBrowser";
import type { AssetBrowserProps } from "./AssetBrowser";
import { defaultLintRules } from "../core/lint";
import type { FileLintFindings, LintRules, LintViolation } from "../core/lint";
import { ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";
import "./panels.css";

export type ProjectHubDrawerProps = AssetBrowserProps & {
  open: boolean;
  onLintCurrent?: (rules: LintRules) => FileLintFindings | null;
  onLintWorkspace?: (rules: LintRules) => Promise<FileLintFindings[]>;
  onJumpViolation?: (path: string, violation: LintViolation) => void;
  onClose: () => void;
};

export function ProjectHubDrawer(props: ProjectHubDrawerProps) {
  const { open, rootDir, assets, onLintCurrent, onLintWorkspace, onJumpViolation, onClose, locale = "zh-CN" } = props;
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
    if (hubTab === "assets" && search.current) search.current.focus({ preventScroll: true });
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
  const closeLabel = english ? "Close project assets" : "关闭项目资产";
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
        {hubTab === "assets" && rootDir && <span className="pp-hub-count mono">{assets.length}</span>}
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
    <div hidden={hubTab !== "assets"} className="asset-browser">
      <AssetBrowser key={rootDir ?? ""} {...props} search={search} />
    </div>
    {hubTab === "lint" && (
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
