import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderOpen, ShieldCheck, X } from "lucide-react";
import { AssetBrowser } from "./AssetBrowser";
import type { AssetBrowserProps } from "./AssetBrowser";
import type { Result } from "../core/errors";
import { recordDiagnostic } from "../core/diagnostics";
import { defaultLintRules } from "../core/lint";
import { pathKey } from "../core/projectAssets";
import type { FileLintFindings, LintRules, LintViolation } from "../core/lint";
import { ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";
import "./panels.css";

type CurrentFinding = (FileLintFindings & { tabId: string }) | null | Extract<Result<never>, { ok: false }>;
export type HubLintDraft = Partial<Omit<LintRules, "requiredTags">> & { tagsText?: string };

export type ProjectHubDrawerProps = AssetBrowserProps & {
  open: boolean;
  lintDraft?: HubLintDraft;
  onLintDraftChange?: (patch: HubLintDraft) => void;
  lintTarget?: { id: string; revision: number; frame?: number; synced: boolean };
  onLintCurrent?: (rules: LintRules, signal: AbortSignal) => CurrentFinding | Promise<CurrentFinding>;
  onLintWorkspace?: (rules: LintRules) => Promise<FileLintFindings[]>;
  onJumpViolation?: (path: string, violation: LintViolation, tabId?: string) => void;
  onClose: () => void;
};

function lintMessage(issue: LintViolation, english: boolean) {
  // The same panel displays local and workspace results. Leave backend
  // diagnostics intact when they don't include the values needed to translate.
  if (english) {
    const { width, height, limit, actual, rule } = issue;
    if (rule === "requiredTags" && issue.tag) return `Add the animation tag “${issue.tag}”.`;
    if (rule === "maxCanvasSide" && width != null && height != null && limit != null)
      return `Canvas ${width}×${height} px exceeds the ${limit} px side limit.`;
    if (rule === "maxAtlasMemoryKb" && issue.actualBytes != null && issue.limitKb != null)
      return `Estimated atlas memory ${(issue.actualBytes / 1024).toFixed(1)} KB exceeds ${issue.limitKb} KB.`;
    if (rule === "forbidOutOfBoundsHitbox" && (issue.name || issue.hitboxId))
      return `Hitbox “${issue.name || issue.hitboxId}” extends beyond the canvas.`;
    if (rule === "pivotInBounds" && issue.pivot)
      return `Pivot (${issue.pivot.x}, ${issue.pivot.y}) is outside the canvas.`;
    if (rule === "socketFrameBounds" && (issue.name || issue.socketId)) {
      if (issue.frameKey !== undefined)
        return `Socket “${issue.name || issue.socketId}” has an invalid keyframe index ${JSON.stringify(issue.frameKey)}.`;
      if (issue.frame != null)
        return `Socket “${issue.name || issue.socketId}” has a keyframe outside the animation.`;
    }
    if (rule === "requireFreshSync") return "Project output is missing or out of date.";
    if (rule === "maxUniqueColors" && actual != null && limit != null)
      return `${actual} visible colors exceed the budget of ${limit}.`;
    if (rule === "maxIsolatedPixels" && actual != null && limit != null)
      return `${actual} isolated pixels exceed the limit of ${limit}.`;
  }
  if (issue.rule !== "enforcePaletteOnly") return issue.message;
  const color = issue.color ?? "";
  const base = english ? `${color} is outside the base palette.` : `${color} 不在主色板内。`;
  switch (issue.fixBlocked) {
    case "tileSource": return base + (english ? ` Edit tile #${issue.tileIndex} or add the color.` : `请编辑瓦片 #${issue.tileIndex} 或补色。`);
    case "locked": return base + (english ? " These pixels are used by a locked layer, material map or custom brush." : "锁定图层、材质贴图或自定义笔刷正在使用这些像素。");
    case "missingAlpha": return base + (english ? " No swatch matches its alpha." : "没有相同透明度的色块。");
    default: return base;
  }
}

export function ProjectHubDrawer(props: ProjectHubDrawerProps) {
  const { open, rootDir, assets, onLintCurrent, onLintWorkspace, onJumpViolation, onClose, locale = "zh-CN" } = props;
  const english = locale === "en-US";
  const search = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const [hubTab, setHubTab] = useState<"assets" | "lint">("assets");
  const [localDraft, setLocalDraft] = useState<HubLintDraft>({});
  const { tagsText = "", ...overrides } = props.lintDraft ?? localDraft;
  const rules = { ...defaultLintRules(), ...overrides };
  const changeRules = props.onLintDraftChange ?? ((patch: HubLintDraft) => setLocalDraft(prev => ({ ...prev, ...patch })));
  const [lintBusy, setLintBusy] = useState(false);
  const [lintError, setLintError] = useState<string | null>(null);
  const [findings, setLintResults] = useState<(FileLintFindings & { tabId?: string })[] | null>(null);
  const [checked, setChecked] = useState<{ rules: string; project?: string }>();
  const folderCheck = useRef<symbol | null>(null);
  const currentCheck = useRef<AbortController | null>(null);

  // Keep the user's rules and current-document checks, but retire even an unfinished folder check.
  useLayoutEffect(() => {
    if (!folderCheck.current) return;
    folderCheck.current = null;
    setChecked(undefined);
    setLintBusy(false);
    setLintResults(null);
    setLintError(null);
  }, [rootDir]);

  useLayoutEffect(() => {
    if (!open) return;
    const element = panel.current;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onDocumentKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Tab") {
        if (!element || event.ctrlKey || event.metaKey || event.altKey) return;
        const target = event.target;
        if (!(target instanceof HTMLElement) || (target !== document.body && !element.contains(target))) return;
        if (element.closest("[inert]") || document.querySelector("dialog[open], .popup:not([inert]), .pp-palette-backdrop")) return;
        const controls = [...element.querySelectorAll<HTMLElement>("button, input, select, textarea, summary, [tabindex]")]
          .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        // A check disables its button. Tab can arrive before or after the browser blurs it to the body.
        if (target === edge || target === element || target === document.body || target.matches(":disabled")) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
        return;
      }
      if (event.key !== "Escape" || event.repeat) return;
      if (document.querySelector("dialog[open], .popup:not([inert]), .pp-select-popover:not([inert]), .pp-palette-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      latestClose.current();
    };
    // Let the focused field or popup consume Escape before the drawer, then stop editor shortcuts.
    document.addEventListener("keydown", onDocumentKey);
    return () => {
      document.removeEventListener("keydown", onDocumentKey);
      if (element?.contains(document.activeElement) || document.activeElement === document.body) {
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const target = hubTab === "assets" && search.current ? search.current : panel.current;
    target?.focus({ preventScroll: true });
  }, [open, rootDir, hubTab]);

  const parsedRules = (): LintRules => ({
    ...rules,
    requiredTags: tagsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
  });

  // Hide stale results during render, including a folder scan that finishes after a rule edit.
  const rulesKey = JSON.stringify(parsedRules());
  const target = props.lintTarget;
  const projectKey = JSON.stringify([target?.id, target?.revision, props.activePath, rules.requireFreshSync && target?.synced,
    rules.maxAtlasMemoryKb && target?.frame]);
  const outdated = checked && (checked.rules !== rulesKey || (checked.project !== undefined && checked.project !== projectKey));
  const lintResults = outdated ? null : findings;

  useLayoutEffect(() => () => { currentCheck.current?.abort(); }, [open, hubTab, rulesKey, projectKey]);

  async function runCurrentLint() {
    if (!onLintCurrent || lintBusy) return;
    folderCheck.current = null;
    const request = currentCheck.current = new AbortController();
    setLintBusy(true);
    setChecked({ rules: rulesKey, project: projectKey });
    setLintError(null);
    setLintResults(null);
    try {
      const finding = await onLintCurrent(parsedRules(), request.signal);
      if (request.signal.aborted) return;
      if (finding && "error" in finding) {
        if (finding.error.kind !== "cancelled") setLintError(finding.error.message);
        return;
      }
      setLintResults(finding ? [finding] : null);
    } catch (err) {
      if (!request.signal.aborted) {
        recordDiagnostic("lint.current", err);
        setLintError(english ? "Project check failed. Check the project data and retry." : "工程检查失败，请检查工程数据后重试。");
      }
    } finally {
      if (currentCheck.current === request) {
        currentCheck.current = null;
        setLintBusy(false);
      }
    }
  }

  async function runWorkspaceLint() {
    if (!onLintWorkspace || !rootDir || lintBusy) return;
    const request = Symbol();
    folderCheck.current = request;
    setLintBusy(true);
    setLintError(null);
    setLintResults(null);
    try {
      const results = await onLintWorkspace(parsedRules());
      if (folderCheck.current === request) setLintResults(results);
    } catch (err) {
      if (folderCheck.current !== request) return;
      setLintResults(null);
      setLintError(err instanceof Error ? err.message : String(err));
    } finally {
      if (folderCheck.current === request) setLintBusy(false);
    }
  }

  const totalViolations = lintResults ? lintResults.reduce((sum, item) => sum + item.violations.length, 0) : 0;
  const folderPrefix = rootDir ? rootDir.replace(/[\\/]+$/, "") + "/" : "";
  const truncated = lintResults?.find(file => file.truncated);
  const countLabel = truncated ? `≥${totalViolations}` : totalViolations;
  const title = english ? "Project assets" : "项目资产";
  const closeLabel = english ? "Close project assets" : "关闭项目资产";
  const ruleLabel = (rule: string) => {
    const map: Record<string, [string, string]> = {
      maxCanvasSide: ["尺寸超限", "Canvas size"],
      maxAtlasMemoryKb: ["显存超预算", "Atlas VRAM"],
      requiredTags: ["缺少标签", "Missing tag"],
      forbidOutOfBoundsHitbox: ["判定框越界", "Hitbox bounds"],
      requireFreshSync: ["同步过期", "Stale sync"],
      enforcePaletteOnly: ["色板越界", "Off-palette"],
      maxUniqueColors: ["颜色超预算", "Color budget"],
      maxIsolatedPixels: ["孤点超限", "Isolated pixels"],
      pivotInBounds: ["锚点越界", "Pivot bounds"],
      socketFrameBounds: ["挂点帧越界", "Socket frame"],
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
  >
    <header className="pp-panel-head pp-hub-head">
      <div className="pp-hub-title">
        <span className="pp-hub-badge" aria-hidden="true">
          {hubTab === "lint" ? <ShieldCheck size={13} /> : <FolderOpen size={13} />}
        </span>
        <h2>{title}</h2>
        {hubTab === "assets" && rootDir && <span className="pp-hub-count mono">{assets.length}</span>}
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
            ? (english ? `Lint (${countLabel})` : `质检 (${countLabel})`)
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
              onChange={(maxCanvasSide) => changeRules({ maxCanvasSide })} />
            <ScrubNumber compact label={english ? "VRAM" : "图集预算"} unit="KB"
              value={rules.maxAtlasMemoryKb ?? 512} min={4} max={65536}
              onChange={(maxAtlasMemoryKb) => changeRules({ maxAtlasMemoryKb })} />
          </div>
          <input
            type="text"
            className="pp-lint-tags"
            value={tagsText}
            placeholder={english ? "Required tags (e.g. idle, walk)" : "必填标签（逗号分隔，如 idle, walk）"}
            aria-label={english ? "Required tags" : "必填动画标签"}
            onChange={(e) => changeRules({ tagsText: e.currentTarget.value })}
          />
          <ToggleSwitch checked={rules.forbidOutOfBoundsHitbox}
            label={english ? "Forbid out-of-bounds hitboxes" : "禁止判定框超出画布"}
            onChange={(forbidOutOfBoundsHitbox) => changeRules({ forbidOutOfBoundsHitbox })} />
          <ToggleSwitch checked={rules.pivotInBounds ?? false}
            label={english ? "Pivot must be inside the canvas" : "锚点须在画布范围内"}
            onChange={(pivotInBounds) => changeRules({ pivotInBounds })} />
          <ToggleSwitch checked={rules.socketFrameBounds ?? false}
            label={english ? "Socket keyframes must match frames" : "挂点关键帧须在帧范围内"}
            onChange={(socketFrameBounds) => changeRules({ socketFrameBounds })} />
          <ToggleSwitch checked={rules.enforcePaletteOnly}
            label={english ? "Enforce palette colors only" : "严格限制在调色板内"}
            onChange={(enforcePaletteOnly) => changeRules({ enforcePaletteOnly })} />
          {rules.enforcePaletteOnly && <small className="pp-lint-scope">{english
            ? "Checks source colors in all frames against the base palette, including hidden layers and placed tiles."
            : "对照主色板检查所有帧的源色，含隐藏层和已摆放的瓦片。"}</small>}
          <ToggleSwitch checked={rules.requireFreshSync}
            label={english ? "Require fresh engine sync" : "要求引擎同步为最新"}
            onChange={(requireFreshSync) => changeRules({ requireFreshSync })} />
        </div>
        <div className="pp-lint-actions">
          <button type="button" className="primary pp-lint-run" disabled={!onLintCurrent || lintBusy} onClick={runCurrentLint}>
            <ShieldCheck size={13} aria-hidden="true" />
            <span>{lintBusy && checked?.project ? (english ? "Checking…" : "检查中…") : (english ? "Lint current" : "检查当前工程")}</span>
          </button>
          {onLintWorkspace && (
            <button type="button" className="pp-button" disabled={!rootDir || lintBusy} onClick={() => {
              setChecked({ rules: rulesKey });
              setLintResults(null);
              void runWorkspaceLint();
            }}>
              {lintBusy && !checked?.project ? (english ? "Scanning…" : "检查中…") : (english ? "Lint folder" : "检查整个目录")}
            </button>
          )}
        </div>
        {outdated && findings && <p className="pp-hub-state" role="status">
          {english ? "Project or rules changed. Run lint again." : "工程或规则已变化，请重新检查。"}
        </p>}
        {!outdated && lintError && <p className="pp-hub-state pp-error" role="alert">{lintError}</p>}
        {lintResults !== null && (
          <div className="pp-lint-results">
            {checked?.project && target && lintResults[0] && <small className="pp-lint-scope pp-ellipsis" title={lintResults[0].path}>
              {english ? "Revision" : "版本"} {target.revision} · {lintResults[0].path.split(/[\\/]/).at(-1)}
            </small>}
            {!checked?.project && <small className="pp-lint-scope">{english
              ? "Folder checks exclude links, engine caches, .git, node_modules and target."
              : "目录检查跳过链接、引擎缓存、.git、node_modules 和 target。"}</small>}
            {truncated && <small className="pp-lint-scope">{english
              ? `At least ${totalViolations} issues. Showing up to ${truncated.violations.length} per project.`
              : `至少 ${totalViolations} 项问题，每个工程最多显示 ${truncated.violations.length} 项。`}</small>}
            {!lintResults.length ? (
              <p className="pp-hub-state">{english ? "No projects to check" : "没有可检查的工程"}</p>
            ) : totalViolations === 0 ? (
              <div className="pp-lint-pass">
                <CheckCircle2 size={20} aria-hidden="true" />
                <strong>{english
                  ? `No issues found · ${lintResults.length} ${lintResults.length === 1 ? "project" : "projects"} checked`
                  : `已检查 ${lintResults.length} 个工程，未发现问题`}</strong>
              </div>
            ) : (
              <ul className="pp-hub-list" aria-label={english ? "Lint violations" : "质检问题列表"}>
                {lintResults.flatMap((file) => {
                  const fileName = !file.tabId && folderPrefix && pathKey(file.path).startsWith(pathKey(folderPrefix))
                    ? file.path.slice(folderPrefix.length) : file.path.split(/[\\/]/).at(-1) ?? file.path;
                  return file.violations.map((v, idx) => (
                    <li key={`${file.path}:${idx}`}>
                      <button
                        type="button"
                        className="pp-lint-item"
                        aria-description={file.path}
                        data-tip={file.path}
                        onClick={() => onJumpViolation?.(file.path, v, file.tabId)}
                      >
                        <div className="pp-lint-item-head">
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span className="pp-lint-badge">{ruleLabel(v.rule)}</span>
                          <span className="pp-ellipsis pp-lint-file">{fileName}</span>
                        </div>
                        <p className="pp-lint-msg">{lintMessage(v, english)}</p>
                        {((v.frame !== undefined && v.frameKey === undefined) || v.layer || v.x !== undefined) && (
                          <div className="pp-lint-loc mono">
                            {v.frame !== undefined && v.frameKey === undefined && <span>F{v.frame + 1}</span>}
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
