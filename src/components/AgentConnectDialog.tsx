import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Copy, Cpu, Download, Lock, Play, RefreshCw, Unlock, Wifi, WifiOff } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import * as bridge from "../core/bridge";
import type { AgentConnectInfo } from "../core/bridge";
import { agentDiagnostics, exportAgentDiagnostics } from "../core/agentRuntime";
import type { AgentDiagnostics, AgentPhase } from "../core/agentRuntime";
import { loadArtGuideMarkdown } from "../core/skillGuideRaw";
import { getLocale } from "../core/i18n";
import { downloadBlob } from "../Artwork";
import { recordDiagnostic } from "../core/diagnostics";
import { DiagnosticExport } from "./DiagnosticExport";
import { Dialog, label } from "../ui";
import type { DocTab } from "../core/workspace";
import type { AgentDrawing, DrawingSpeed } from "../core/agentDrawing";
import type { AgentWriteScope } from "../core/agentWriteScope";
import { agentScopeInfo } from "../core/agentWriteScope";
import { AgentWriteScopeControl } from "./AgentWriteScopeControl";
import { AgentBrushControls, type BrushSelection } from "./AgentBrushControls";
import { AgentBrushLimit } from "./AgentBrushLimit";
import { McpClients } from "./McpClients";
import { agentHandoff, DrawingActions, DrawingBadge } from "./AgentDrawing";
import type { DrawingAction } from "./AgentDrawing";
import { SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";

type ClientTab = "antigravity" | "claude" | "cursor" | "codex" | "dsh" | "cli";
type HubSection = "drawing" | "setup" | "audit";

export type AgentConnectDialogProps = {
  onClose: () => void;
  onDemo: () => void;
  onCopyText: (text: string) => Promise<boolean>;
  drawings: ReadonlyMap<string, AgentDrawing>;
  onReveal: (id: string) => void;
  drawingActions: (id: string, job: AgentDrawing) => DrawingAction[];
  onStopBrush?: (tabId: string, streamId: string, brushId: string) => string | undefined;
  brushSelection?: (tabId: string, streamId: string) => BrushSelection;
  brushLimit?: number;
  onBrushLimitChange?: (value: number) => void;
  active?: DocTab;
  tabs: readonly DocTab[];
  displayTabName: (item: DocTab) => string;
  assigned: string | null;
  onAssign: (id: string | null) => void;
  speed: DrawingSpeed;
  onChangeSpeed: (speed: DrawingSpeed) => void;
  readOnly: boolean;
  onReadOnlyChange: (checked: boolean) => void;
  agentLockedTabs: ReadonlySet<string>;
  onToggleTabLock: (id: string, locked: boolean) => void;
  writeScopes: ReadonlyMap<string, AgentWriteScope>;
  selectedFrameIds: readonly string[];
  onWriteScopeChange: (id: string, scope: AgentWriteScope | null) => void;
  agentConfirmWrites: boolean;
  onAgentConfirmWritesChange: (checked: boolean) => void;
  scopedApproval: boolean;
  onScopedApprovalChange: (checked: boolean) => void;
  requiresScopedApproval?: (id: string) => boolean;
};

function dirname(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return ".";
  return fullPath.slice(0, idx);
}

function setupHint(client: ClientTab, windows: boolean) {
  if (client === "cli") return windows ? "PowerShell" : label("终端", "Terminal");
  if (client === "dsh") return label("DSH · 将此项合并到所选配置档的 cordis.patch.yml", "DSH · Merge this entry into the selected profile’s cordis.patch.yml");
  if (client === "codex") return label("~/.codex/config.toml · 已有 PixelPen 时只更新程序路径", "~/.codex/config.toml · For an existing entry, update only its executable path.");
  const path = client === "claude" ? ".mcp.json" : ".cursor/mcp.json";
  const location = client === "antigravity"
    ? label("用户目录下的 .gemini/config/mcp_config.json", "~/.gemini/config/mcp_config.json")
    : label("项目根目录下的 ", "Project root · ") + path;
  return label(`${location} · 已有 mcpServers 时只合并 pixelpen 项`,
    `${location} · Merge only pixelpen into an existing mcpServers section.`);
}

function verificationPrompt(target?: DocTab) {
  return [
    label("请只调用一次 pixelpen_live_status 检查连接，不做任何修改。调用失败时停止并说明。",
      "Call only pixelpen_live_status once to check connectivity. Make no changes. Stop and report any failure."),
    target ? label(`在 session.tabs 中查找 id=${JSON.stringify(target.id)}，报告工程名、帧号（activeFrame + 1）、activeLayerId 和 revision。找不到该标签时请说明。`,
      `Find id=${JSON.stringify(target.id)} in session.tabs. Report its project name, frame (activeFrame + 1), activeLayerId and revision, or say if the tab is missing.`)
      : label("列出 session.tabs 中的标签，若为空请说明。", "List the tabs in session.tabs or report an empty list."),
    label("分别报告桌面版本 version 和 MCP 版本 mcpVersion。缺失时写明未上报，版本不一致时提醒我检查启动路径。",
      "Report desktop version (version) and MCP version (mcpVersion) separately. Mark missing fields as unknown. If they differ, flag the executable path."),
  ].join(" ");
}

function auditStatus(code?: string | null): string | undefined {
  switch (code) {
    case "CANCELLED": return label("已取消", "Cancelled");
    case "BUSY": return label("正忙", "Busy");
    case "PENDING": return label("处理中", "Pending");
    case "EXPIRED": return label("已过期", "Expired");
    case "READ_ONLY": return label("只读", "Read-only");
    case "WRITE_SCOPE": return label("超出范围", "Outside scope");
    case "REVISION_CONFLICT": return label("版本已变化", "Revision changed");
    case "TAB_NOT_FOUND": case "TARGET_MISMATCH": return label("目标已变化", "Target changed");
    case "OUT_OF_ORDER": return label("步骤不匹配", "Step mismatch");
    case "EDIT_REJECTED": return label("未应用", "Not applied");
    default: return undefined;
  }
}

function auditSourceName(source: bridge.AgentAuditEntry["source"]): string {
  switch (source) {
    case "stream": return label("流式作画", "stream");
    case "apply": return label("批量应用", "apply");
    case "open": return label("打开工程", "open");
    case "create": return label("新建工程", "create");
    case "compare": return label("对比预览", "compare");
    default: return String(source);
  }
}

function phaseName(phase: AgentPhase) {
  switch (phase) {
    case "queued": return label("排队中", "Queued");
    case "confirming": return label("等待允许", "Awaiting approval");
    case "reviewing": return label("等待审阅", "In review");
    case "executing": return label("执行中", "Running");
    case "archiving": return label("保存草稿", "Saving draft");
    case "committing": return label("提交中", "Committing");
  }
}

export function AgentConnectDialog({
  onClose, onDemo, onCopyText, active, tabs, displayTabName, drawings, onReveal, drawingActions, assigned, onAssign, speed, onChangeSpeed, readOnly, onReadOnlyChange,
  agentLockedTabs, onToggleTabLock, agentConfirmWrites, onAgentConfirmWritesChange,
  scopedApproval, onScopedApprovalChange, requiresScopedApproval,
  writeScopes, selectedFrameIds, onWriteScopeChange, onStopBrush, brushSelection, brushLimit, onBrushLimitChange,
}: AgentConnectDialogProps) {
  const [info, setInfo] = useState<AgentConnectInfo | null>(null);
  const [audit, setAudit] = useState<bridge.AgentAuditEntry[]>([]);
  const [auditFailed, setAuditFailed] = useState(false);
  const [metrics, setMetrics] = useState<AgentDiagnostics | null>(null);
  const [tab, setTab] = useState<ClientTab>("codex");
  const manual = useRef<HTMLDetailsElement>(null);

  function showManual(client: ClientTab) {
    setTab(client);
    if (!manual.current) return;
    manual.current.open = true;
    manual.current.querySelector("summary")?.focus({ preventScroll: true });
    requestAnimationFrame(() => manual.current?.scrollIntoView({ block: "start" }));
  }
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyRequest = useRef(0);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [skillFormat, setSkillFormat] = useState("zip");
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const checkingRef = useRef(false);
  const refreshQueued = useRef(false);
  const auditCheckingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const runtime = isTauri();
  const [section, setSection] = useState<HubSection>(() => runtime && (tabs.length || drawings.size) ? "drawing" : "setup");
  const [switchedSection, setSwitchedSection] = useState(false);

  const refreshInfo = useCallback(async (mode: "refresh" | "poll" = "refresh") => {
    if (mode === "refresh") setChecking(true);
    if (checkingRef.current) {
      // The poll may already have read connection state and be waiting on diagnostics.
      if (mode === "refresh") refreshQueued.current = true;
      return;
    }
    checkingRef.current = true;
    try {
      const next = runtime ? await bridge.agentConnectInfo() : {
        executablePath: "PixelPen.exe",
        liveBridgeActive: false,
        liveBridgePort: null,
        sessionFilePath: "%APPDATA%/com.pixel-pen.studio/live-session.json",
        version: __APP_VERSION__,
        platform: "windows",
        skillMarkdown: await loadArtGuideMarkdown("zh"),
      };
      if (!mountedRef.current) return;
      setInfo(next);
      setCheckedAt(Date.now());
      setConnectionError(null);
      if (!next.liveBridgeActive) {
        setMetrics(null);
        return;
      }
      // Use the existing hub refresh period. A failed diagnostics read
      // never changes the live connection indicator.
      const diag = await agentDiagnostics().catch(error => {
        recordDiagnostic("agent.metrics", error, null);
        return null;
      });
      if (!mountedRef.current) return;
      setMetrics(diag);
    } catch (err) {
      if (!mountedRef.current) return;
      setMetrics(null);
      setConnectionError((err instanceof Error ? err.message : String(err)) || label("检查连接失败。", "Connection check failed."));
    } finally {
      checkingRef.current = false;
      if (mountedRef.current && refreshQueued.current) {
        refreshQueued.current = false;
        void refreshInfo();
      } else if (mountedRef.current) setChecking(false);
    }
  }, [runtime]);

  // Audit failures are independent from the connection status shown above.
  const refreshAudit = useCallback(async () => {
    if (!runtime) {
      setAudit([]);
      return;
    }
    if (auditCheckingRef.current) return;
    auditCheckingRef.current = true;
    try {
      const entries = await bridge.agentAuditLog();
      if (!mountedRef.current) return;
      setAudit(Array.isArray(entries) ? entries : []);
      setAuditFailed(false);
    } catch (error) {
      recordDiagnostic("agent.audit", error, null);
      if (mountedRef.current) setAuditFailed(true);
    } finally {
      auditCheckingRef.current = false;
    }
  }, [runtime]);

  async function saveDiagnostics() {
    try {
      const path = await save({
        title: label("导出 Agent 诊断", "Export Agent diagnostics"),
        defaultPath: "PixelPen-Agent-" + Date.now() + ".json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      await exportAgentDiagnostics(path);
      setStatusMsg(label("已导出诊断记录", "Diagnostics exported"));
    } catch (error) {
      recordDiagnostic("agent.exportDiagnostics", error, null);
      setStatusMsg(label("诊断导出失败，请换一个可写位置重试。", "Could not export diagnostics. Retry in a writable folder."));
    }
  }

  useEffect(() => {
    void refreshInfo();
    if (!runtime) return;
    const timer = window.setInterval(() => void refreshInfo("poll"), 5000);
    return () => window.clearInterval(timer);
  }, [refreshInfo, runtime]);

  useEffect(() => {
    if (section !== "audit") return;
    void refreshAudit();
    const timer = window.setInterval(() => void refreshAudit(), 5000);
    return () => window.clearInterval(timer);
  }, [section, refreshAudit]);

  const exePath = info?.executablePath ?? "PixelPen.exe";
  const live = info?.liveBridgeActive && !connectionError;
  const otherWindow = live && info?.discoveryState === "otherWindow";
  const notFound = live && info?.discoveryState === "unavailable";
  const reachable = live && !otherWindow && !notFound;
  const lastCheck = reachable && info?.lastStatusCheck;
  const mismatch = lastCheck && lastCheck.mcpVersion && lastCheck.mcpVersion !== info?.version;
  const exeJson = exePath.replace(/\\/g, "/");
  const exeDir = dirname(exePath);
  const isWin = (info?.platform ?? "windows").toLowerCase().includes("win");

  const target = assigned ? tabs.find(item => item.id === assigned) : active;
  const layer = target?.doc.layers[target.activeLayer];
  const locked = !!target && agentLockedTabs.has(target.id);
  const scope = target && writeScopes.get(target.id);
  const canDraw = !!target && !readOnly && !locked && agentScopeInfo(target.doc, scope)?.valid !== false;
  const targetDetails = target && layer
    ? [target.path ?? target.recovery?.sourcePath ?? displayTabName(target), `${target.doc.width}×${target.doc.height}`, layer.name, `r${target.revision}`].join(" · ")
    : undefined;
  useLayoutEffect(() => {
    // A previous clipboard write can finish after the drawing target or instructions changed.
    copyRequest.current++;
    setCopiedKey(null);
  }, [section, tab, skillFormat, exePath, target?.id, target?.revision, target?.activeFrame, target?.activeLayer,
    readOnly, locked, scope, agentConfirmWrites, scopedApproval]);
  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  const snippet = useMemo(() => {
    if (tab === "codex") {
      return `[mcp_servers.pixelpen]\ncommand = ${JSON.stringify(exeJson)}\nargs = ["--mcp"]`;
    }
    if (tab === "dsh") {
      return [
        "- insert:", "    - id: mcp-server-pixelpen", "      name: '@deepseek-ai/dsh-mcp-manager/server'",
        "      config:", "        serverName: pixelpen", "        transport: stdio",
        `        command: ${JSON.stringify(exeJson)}`, "        args: ['--mcp']",
      ].join("\n");
    }
    if (tab === "cli") {
      const quoted = isWin ? "& '" + exePath.replaceAll("'", "''") + "'" : "'" + exePath.replaceAll("'", "'\\''") + "'";
      const command = (verb: string) => quoted + " --cli " + verb + (isWin ? " | Out-Host" : "");
      const commands = [command("live-status")];
      if (target) {
        const request = JSON.stringify({ tabId: target.id });
        commands.push((isWin ? "'" : "printf '%s' '") + request + "' | " + command("live-inspect --request -"));
      } else commands.push("# " + command("live-inspect"));
      commands.push("# " + command("schema"));
      if (canDraw) commands.push("# " + command("live-preview --out preview.png"),
        "# " + quoted + " --cli live-stream --tab-id " + target.id + " --expected-revision " + target.revision);
      return commands.join("\n");
    }
    return JSON.stringify(
      {
        mcpServers: {
          pixelpen: {
            command: exeJson,
            args: ["--mcp"],
          },
        },
      },
      null,
      2,
    );
  }, [tab, exeJson, exePath, isWin, target, canDraw]);

  const pathCommand = isWin
    ? `$p = [Environment]::GetEnvironmentVariable("Path","User"); if ($p -notlike "*${exeDir}*") { [Environment]::SetEnvironmentVariable("Path","$p;${exeDir}","User") }`
    : `echo 'export PATH="$PATH:${exeDir}"' >> ~/.zshrc && source ~/.zshrc`;

  async function copyText(key: string, text: string) {
    const request = ++copyRequest.current;
    setStatusMsg(null);
    setCopiedKey(null);
    const copied = await onCopyText(text);
    if (mountedRef.current && request === copyRequest.current) setCopiedKey(copied ? key : null);
  }

  async function exportSkill(bundle = false) {
    if (!info) return;
    const lang = getLocale() === "en-US" ? "en" : "zh";
    setStatusMsg(null);
    try {
      if (bundle) {
        const filename = "pixelpen-studio.zip";
        if (runtime) {
          const path = await save({ defaultPath: filename, filters: [{ name: "ZIP", extensions: ["zip"] }] });
          if (!path) return;
          await bridge.exportSkillArchive(path, lang);
        } else {
          const { skillArchive } = await import("../core/skillArchive");
          downloadBlob(skillArchive(lang), filename);
        }
        setStatusMsg(label("已导出完整技能包，解压后查看 INSTALL.md", "Skill package exported. Extract it and see INSTALL.md."));
      } else if (runtime) {
        const chosen = await save({
          defaultPath: "SKILL.md",
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });
        if (!chosen) return;
        const savedPath = await bridge.exportSkillFile(chosen, lang);
        setStatusMsg(label(`已导出 Skill 至 ${savedPath}`, `Exported SKILL.md to ${savedPath}`));
      } else {
        const text = lang === "en" ? await loadArtGuideMarkdown("en") : info.skillMarkdown || await loadArtGuideMarkdown("zh");
        downloadBlob(new Blob([text], { type: "text/markdown" }), "SKILL.md");
        setStatusMsg(label("已下载 SKILL.md", "Downloaded SKILL.md"));
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  const liveStages = section !== "setup" && !!metrics?.tabs?.length && <div className="pp-live-stages">
    {metrics.tabs.map(row => {
      const item = tabs.find(t => t.id === row.tabId);
      if (!item) return null;
      const stages = new Set(metrics.active.filter(job => job.tabId === item.id).map(job => phaseName(job.phase)));
      return <div key={row.tabId} className="pp-live-stage">
        <strong>{displayTabName(item)}</strong>
        <span>{Array.from(stages).join(" · ")}</span>
        <span className="mono">{label(row.inFlight + " 项", row.inFlight + " active")}</span>
      </div>;
    })}
  </div>;

  return (
    <Dialog
      title={label("Agent 连接中心", "Agent Connection Hub")}
      icon={Cpu}
      close={onClose}
      className="pp-agent-dialog"
    >
      <div className="pp-agent-hub">
        <div className="pp-agent-top">
          <div className="pp-agent-section-head pp-agent-status-actions">
            <div className="pp-agent-local">
              <div className={"pp-agent-badge" + (reachable ? " is-live" : connectionError || live ? " is-unknown" : "")} role="status">
                {reachable ? <Wifi size={15} aria-hidden /> : <WifiOff size={15} aria-hidden />}
                {otherWindow ? label("默认连接指向其他窗口", "Another window is the default")
                  : notFound ? label("找不到当前窗口的连接信息", "Window discovery unavailable")
                  : live ? label("本地服务已就绪", "Local bridge ready")
                  : connectionError ? label("本地服务状态未知", "Local bridge status unknown")
                  : !info ? label("正在检查本地服务…", "Checking local bridge…")
                  : runtime ? label("无法连接本地服务", "Desktop bridge unavailable")
                  : label("浏览器模式 · 实时作画请使用桌面版", "Browser mode · Live drawing requires the desktop app")}
              </div>
              {runtime && info?.version && <span className="pp-agent-version mono">v{info.version}</span>}
              <button type="button" className={"icon-button pp-agent-refresh" + (checking ? " is-spinning" : "")}
                onClick={() => void refreshInfo()} disabled={checking}
                aria-label={label("刷新 Agent 连接状态", "Refresh Agent connection status")}
                data-tip={label("刷新本地服务状态", "Refresh local bridge status")}>
                <RefreshCw size={14} aria-hidden />
              </button>
            </div>
            {live && <button type="button" className="secondary" onClick={onDemo} disabled={readOnly}
              aria-label={label("在新标签试画内置示例", "Built-in demo · Try in new tab")}
              data-tip={label("在 32×32 新草稿中演示《星糖药水》（CC BY 4.0），无需外部助手。", "Run Starlight Potion (CC BY 4.0) in a new 32×32 draft without an external assistant.")}>
              <Play aria-hidden />{label("试画内置示例", "Built-in demo")}
            </button>}
          </div>
          {connectionError && <p className="pp-agent-status-error" role="alert">
            {checkedAt && <>{label("上次检查成功", "Last successful check")} {new Date(checkedAt).toLocaleTimeString()} · </>}
            {connectionError}
          </p>}
          {runtime && <SegmentedControl<HubSection> className="pp-agent-nav" size="md" fullWidth
            ariaLabel={label("连接中心", "Connection hub")} value={section}
            onChange={next => { setSwitchedSection(true); setSection(next); }}
            options={[
              { value: "drawing", label: label("作画设置", "Drawing") },
              { value: "setup", label: label("客户端配置", "Client setup") },
              { value: "audit", label: label("操作记录", "Activity") },
            ]} />}
        </div>

        <div className="pp-agent-body" key={section} data-switched={switchedSection || undefined}>
          {section === "audit" && liveStages}
          {section === "drawing" && <div className="pp-agent-status-card">
            {(info?.liveBridgeActive || drawings.size > 0) && <>
              {drawings.size > 0 && <div className="pp-agent-jobs">
                {tabs.map(item => {
                  const job = drawings.get(item.id);
                  if (!job) return null;
                  return <div className="pp-agent-job" key={item.id} role="group" aria-label={displayTabName(item)}>
                    <button type="button" className="pp-agent-job-open"
                      data-tip={label("查看作画标签", "View drawing tab")} onClick={() => onReveal(item.id)}>
                      <span>{displayTabName(item)}</span>
                      <DrawingBadge job={job} assigned={false} unseen={false} />
                      <ChevronRight size={14} aria-hidden />
                    </button>
                    {job.kind === "stream" && job.info.brushes && onStopBrush &&
                      <AgentBrushControls key={job.streamId} brushes={job.info.brushes} layers={item.doc.layers}
                        selection={brushSelection?.(item.id, job.streamId)}
                        onStop={brushId => onStopBrush(item.id, job.streamId, brushId)} />}
                    <DrawingActions actions={drawingActions(item.id, job)} />
                  </div>;
                })}
              </div>}
              {/* Keep brush actions above polling results so a retry stays on the same row. */}
              {liveStages}
              {!tabs.length && !readOnly && <div className="pp-agent-target" style={{ whiteSpace: "normal" }}>
                {label("告诉已连接的助手想画什么，它可以新建画布并读取内置绘画指导，无需安装技能。续画请先打开工程。",
                  "Your connected assistant can start a canvas and read the built-in guide without installing a skill. Describe your drawing or open an existing project to continue.")}
              </div>}
              {tabs.length > 0 && <div className="pp-agent-target-row">
                <span>{label("作画标签", "Drawing tab")}</span>
                <VisualSelect size="md" value={assigned ?? ""} ariaLabel={label("作画标签", "Drawing tab")}
                  onChange={id => onAssign(id || null)}
                  options={[{ value: "", label: label("跟随当前标签", "Follow active tab") },
                    ...tabs.map(item => ({ value: item.id, label: displayTabName(item) }))]} />
                <button type="button" className="secondary" disabled={!target}
                  data-tip={!target ? undefined : canDraw ? label("随作画或精修要求发给助手，提示它先读内置指导", "Send with your drawing or refinement request to use the built-in guide")
                    : label("提示助手先读内置指导，只评图、不修改", "Ask the assistant to read the built-in guide and give feedback only")}
                  onClick={() => target && void copyText("context", agentHandoff(target, readOnly, agentLockedTabs, scope,
                    requiresScopedApproval?.(target.id) || agentConfirmWrites && scopedApproval))}>
                  {copiedKey === "context" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "context" ? label("已复制", "Copied")
                    : target && !canDraw ? label("复制评审指令", "Copy review instructions")
                    : label("复制画布上下文", "Copy canvas context")}
                </button>
              </div>}
              {target && layer && <div className="pp-agent-target" title={targetDetails}>
                {!assigned && <>{displayTabName(target)} · </>}
                {label("第 " + (target.activeFrame + 1) + " 帧", "Frame " + (target.activeFrame + 1))} · {layer.name}
              </div>}
              {target && <AgentWriteScopeControl key={target.id} target={target} active={target === active}
                range={selectedFrameIds} scope={scope} busy={drawings.has(target.id)} onChange={onWriteScopeChange} />}
                {brushLimit !== undefined && onBrushLimitChange &&
                  <AgentBrushLimit value={brushLimit} onChange={onBrushLimitChange} />}
              <div className="pp-agent-target-row">
                <span>{label("批量回放速度", "Batch replay")}</span>
                <SegmentedControl<DrawingSpeed> size="md" fullWidth value={speed} onChange={onChangeSpeed}
                  ariaLabel={label("回放速度", "Replay speed")}
                  options={[
                    { value: "instant", label: label("即时", "Instant") }, { value: "slow", label: "0.5×" },
                    { value: "normal", label: "1×" }, { value: "fast", label: "2×" },
                  ]} />
              </div>
            </>}
            <div className="pp-agent-toggles">
              <ToggleSwitch checked={readOnly} onChange={onReadOnlyChange}
                label={label("本次会话只读", "Read-only live session")} />
              <ToggleSwitch checked={agentConfirmWrites} onChange={onAgentConfirmWritesChange}
                label={label("写入前确认", "Confirm Agent writes")} />
            </div>
            {agentConfirmWrites && <>
              <div className="pp-agent-target-row">
                <span>{label("作画授权", "Approval")}</span>
                <SegmentedControl<"step" | "scope"> size="md" fullWidth value={scopedApproval ? "scope" : "step"}
                  onChange={mode => onScopedApprovalChange(mode === "scope")} ariaLabel={label("作画授权", "Drawing approval")}
                  options={[{ value: "step", label: label("逐步确认", "Each step") },
                    { value: "scope", label: label("仅本次范围内允许", "One scoped stream") }]} />
              </div>
              {scopedApproval && <div className="pp-agent-target" style={{ whiteSpace: "normal" }}>
                {label("开始时授权帧、图层和选区，结束时审阅。未框选时需明确同意整帧。仅允许像素笔画，批量操作单独确认。",
                  "Approve frames, layer and selection at start. Without a selection, approve whole frames. Review at finish. Raster only. Batches ask separately.")}
              </div>}
            </>}
            {drawings.size > 0 && !readOnly && <p className="pp-agent-interrupt">
              {label("开启只读会停止作画，保留已暂存的草稿。", "Read-only mode stops drawing and keeps autosaved drafts.")}
            </p>}
            {tabs.length > 0 && <div className="pp-agent-permissions">
              <div className="pp-agent-permissions-head">{label("标签写入权限", "Tab write access")}</div>
              <div className="pp-agent-lock-list">
                {tabs.map(item => {
                  const locked = agentLockedTabs.has(item.id);
                  const name = displayTabName(item);
                  const path = item.path ?? item.recovery?.sourcePath;
                  return <div className={"pp-agent-lock-row" + (locked ? " is-locked" : "")} key={item.id}>
                    <span className="pp-agent-lock-name" title={path ?? name}>{name}</span>
                    <button type="button" role="switch" aria-checked={locked}
                      aria-label={label("切换「" + name + "」的 Agent 写入锁定", "Toggle Agent write lock for " + name)}
                      aria-description={path}
                      data-tip={locked ? label("点击解除此标签的写入锁定", "Click to remove this tab's write lock") : drawings.has(item.id)
                        ? label("锁定将中断此标签的作画", "Locking stops drawing on this tab")
                        : label("锁定此标签的 Agent 写入", "Lock Agent writes on this tab")}
                      className={"pp-agent-lock-toggle" + (locked ? " is-locked" : "")}
                      onClick={() => onToggleTabLock(item.id, !locked)}>
                      {locked ? <Lock size={12} aria-hidden /> : <Unlock size={12} aria-hidden />}
                      <span>{locked ? label("已锁定", "Locked") : writeScopes.has(item.id) ? label("范围受限", "Limited")
                        : readOnly ? label("未锁定", "Unlocked") : label("可写入", "Writable")}</span>
                    </button>
                  </div>;
                })}
              </div>
            </div>}
          </div>}

          {section === "setup" && <div className={"pp-agent-section pp-agent-setup" + (reachable && !lastCheck ? " is-compact" : "")} role="region"
            aria-label={label("MCP 客户端配置", "MCP client configuration")}>
            {runtime && info && <div className="pp-agent-program">
              <span>{label("当前程序", "Executable")}</span>
              <code className="mono" dir="ltr">{exePath}</code>
              <button type="button" className="icon-button" onClick={() => void copyText("exe", exePath)}
                aria-label={label("复制程序路径", "Copy executable path")} data-tip={label("复制程序路径", "Copy executable path")}>
                {copiedKey === "exe" ? <Check aria-hidden /> : <Copy aria-hidden />}
              </button>
            </div>}
            {runtime && <McpClients onManual={client => showManual(client === "codex" || client === "antigravity" ? client : "dsh")}
              executable={exePath} reachable={!!reachable}
              onCopyText={onCopyText} />}
            <details className="pp-mcp-manual" ref={manual} open={!runtime}>
              <summary>{label("手动配置与其他客户端", "Manual setup and other clients")}</summary>
              <div className="pp-mcp-manual-content">
                <div className="pp-agent-section-head">
                  <span>{tab === "cli" ? label("终端命令", "Terminal commands") : label("MCP 配置", "MCP configuration")}</span>
                  <button type="button" className="pp-panel-btn" disabled={!info} onClick={() => void copyText("snippet", snippet)}>
                    {copiedKey === "snippet" ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === "snippet" ? label("已复制", "Copied") : tab === "cli" ? label("复制命令", "Copy commands") : label("复制配置", "Copy config")}</span>
                  </button>
                </div>
                <SegmentedControl
                  fullWidth
                  size="md"
                  ariaLabel={label("AI 客户端类型", "AI client")}
                  value={tab}
                  options={[
                    { value: "codex", label: "Codex" },
                    { value: "antigravity", label: "Antigravity" },
                    { value: "dsh", label: "DSH" },
                    { value: "claude", label: "Claude Code" },
                    { value: "cursor", label: "Cursor" },
                    { value: "cli", label: "CLI" },
                  ]}
                  onChange={(v) => setTab(v as ClientTab)}
                />
                <p className="pp-agent-hint">{setupHint(tab, isWin)}</p>
                {tab === "cli" ? <pre className="pp-agent-code mono"><code>{snippet}</code></pre> : <>
                  <details className="pp-agent-config-preview">
                    <summary>{label("查看配置", "View configuration")}</summary>
                    <pre className="pp-agent-code mono"><code>{snippet}</code></pre>
                  </details>
                  <p className="pp-agent-reconnect">{otherWindow || notFound
                    ? label("请重新打开要连接的 PixelPen 窗口，再刷新状态。", "Reopen the intended PixelPen window, then refresh the status.")
                    : label("保存后重连 MCP 或重启客户端。端口自动分配，无需填写。", "Reconnect MCP or restart the client after saving. The port is automatic.")}</p>
                </>}
              </div>
            </details>
            {reachable && <div className="pp-agent-setup-row">
              {lastCheck && <span className={mismatch ? "pp-agent-interrupt" : undefined} role="status">
                {label("上次查询", "Last status request")} {new Date(lastCheck.atMs).toLocaleTimeString()}
                {" · "}{lastCheck.mcpVersion ? `MCP v${lastCheck.mcpVersion}` : label("未上报 MCP 版本", "MCP version unknown")}
                {mismatch && label(" · 版本不同，请核对启动路径", " · Version mismatch. Check the executable path.")}
              </span>}
              <button type="button" className="pp-panel-btn" onClick={() => void copyText("verify", verificationPrompt(target))}>
                {copiedKey === "verify" ? <Check aria-hidden /> : <Copy aria-hidden />}
                {copiedKey === "verify" ? label("已复制", "Copied") : label("复制只读检查", "Copy read-only check")}
              </button>
            </div>}
            <details className="pp-agent-advanced">
              <summary>{label("终端与连接信息", "Terminal and connection details")}</summary>
              {info && <div className="pp-agent-runtime mono">
                {!connectionError && <span>{live ? `127.0.0.1:${info.liveBridgePort}` : label("本地桥接未启动", "Live bridge inactive")}</span>}
                {!runtime && <span>v{info.version}</span>}
                {checkedAt && !connectionError && <span>{label("检查于", "Checked")} {new Date(checkedAt).toLocaleTimeString()}</span>}
              </div>}
              {info && <p className="mono pp-agent-session-path">{info.sessionFilePath}</p>}
              <div className="pp-agent-section-head">
                <span>{label("将命令行工具添加到 PATH", "Add PixelPen CLI to PATH")}</span>
                <button type="button" className="pp-panel-btn" disabled={!info} onClick={() => void copyText("path", pathCommand)}>
                  {copiedKey === "path" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "path" ? label("已复制", "Copied") : label("复制命令", "Copy command")}</span>
                </button>
              </div>
              <pre className="pp-agent-code is-compact mono"><code>{pathCommand}</code></pre>
            </details>
          </div>}

          {section === "audit" && <div className="pp-agent-section pp-agent-audit">
            <div className="pp-agent-section-head">
              <span>{label("最近操作", "Recent activity")}</span>
              <span className="spacer" />
              <button type="button" className="pp-panel-btn" disabled={!runtime} onClick={() => void saveDiagnostics()}>
                <Download size={12} aria-hidden /><span>{label("导出 Agent 诊断", "Export Agent diagnostics")}</span>
              </button>
              <button type="button" className="pp-panel-btn" disabled={!runtime} onClick={() => { void refreshAudit(); void refreshInfo(); }}>
                <RefreshCw size={12} aria-hidden /><span>{label("刷新记录", "Refresh log")}</span>
              </button>
            </div>
            <DiagnosticExport />
            {auditFailed && <p role="status">{label("无法刷新操作记录，请稍后重试。", "Could not refresh activity. Try again later.")}</p>}
            {audit.length === 0
              ? !auditFailed && <p className="pp-agent-audit-empty">{label("暂无操作记录", "No activity yet")}</p>
              : <ul className="pp-agent-audit-list" aria-label={label("最近 Agent 操作", "Recent Agent activity")}>
                {audit.slice(0, 12).map((entry, index) => {
                  const open = entry.tabId ? tabs.find(item => item.id === entry.tabId) : undefined;
                  const tabName = open ? displayTabName(open) : label("未指定标签", "No tab");
                  const entryLabel = entry.label?.trim() || null;
                  const sub = entryLabel && open && tabName !== entryLabel ? tabName : null;
                  const status = entry.result === "error" ? auditStatus(entry.errorCode) : undefined;
                  const failure = entry.result === "error" && !status;
                  return <li key={entry.atMs + ":" + index} className={"pp-agent-audit-row" + (failure ? " is-error" : "")}>
                    <span className="pp-agent-audit-when">
                      <span className="pp-agent-audit-time mono">{new Date(entry.atMs).toLocaleTimeString()}</span>
                      <span className="pp-agent-audit-source">{auditSourceName(entry.source)}</span>
                    </span>
                    <span className="pp-agent-audit-main">
                      <span className="pp-agent-audit-title" title={entry.tabId ?? entryLabel ?? undefined}>{entryLabel ?? tabName}</span>
                      {sub && <span className="pp-agent-audit-sub" title={entry.tabId ?? undefined}>{sub}</span>}
                    </span>
                    <span className="pp-agent-audit-meta">
                      <span className="pp-agent-audit-numbers mono">
                        <span>{label(entry.opCount + " 笔", entry.opCount + " ops")}</span>
                        {entry.revision != null && <span>r{entry.revision}</span>}
                      </span>
                      <span className={"pp-agent-audit-result" + (status ? "" : failure ? " is-error" : " is-ok")}
                        title={entry.errorCode ?? undefined}>
                        {status ?? (failure ? label("失败", "Error") : label("成功", "OK"))}
                        {failure && entry.errorCode && <span className="mono"> {entry.errorCode}</span>}
                      </span>
                    </span>
                  </li>;
                })}
              </ul>}
          </div>}
        </div>

        <div className="dialog-footer">
          {statusMsg && <p className="pp-agent-feedback" role="status">{statusMsg}</p>}
          <div className="pp-skill-format">
            <VisualSelect value={skillFormat} ariaLabel={label("绘画指导获取方式", "Art guide format")} onChange={setSkillFormat}
              options={[
                { value: "zip", label: label("完整技能包 · ZIP", "Full skill · ZIP"),
                  description: label("含八篇专题、安装说明和许可", "Includes eight topics, installation notes and license") },
                { value: "md", label: label("主指导 · SKILL.md", "Guide · SKILL.md") },
                { value: "copy", label: label("复制到剪贴板", "Copy to clipboard"), description: label("SKILL.md · CC BY-SA 4.0", "English SKILL.md · CC BY-SA 4.0") },
              ]} />
          </div>
          {skillFormat === "copy" ? <button type="button" className="secondary" disabled={!info}
            onClick={() => {
              if (!info) return;
              const en = getLocale() === "en-US";
              void (en ? loadArtGuideMarkdown("en") : Promise.resolve(info.skillMarkdown || loadArtGuideMarkdown("zh")))
                .then(text => copyText("skill", text));
            }}>
            {copiedKey === "skill" ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey === "skill" ? label("已复制", "Copied") : label("复制绘画指导", "Copy art guide")}
          </button> : <button type="button" className="secondary" disabled={!info}
            aria-label={skillFormat === "zip" ? label("导出完整技能包", "Export skill ZIP") : label("导出 SKILL.md", "Export SKILL.md")}
            onClick={() => void exportSkill(skillFormat === "zip")}>
            <Download size={14} />{label("导出", "Export")}
          </button>}
          <span className="spacer" />
          <button type="button" className="primary" onClick={onClose}>{label("完成", "Done")}</button>
        </div>
      </div>
    </Dialog>
  );
}

export default AgentConnectDialog;
