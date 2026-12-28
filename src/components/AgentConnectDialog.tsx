import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Copy, Cpu, Download, Play, RefreshCw, Wifi, WifiOff } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import * as bridge from "../core/bridge";
import type { AgentConnectInfo } from "../core/bridge";
import artGuide from "../../plugins/agent-skill/SKILL.md?raw";
import { downloadBlob } from "../Artwork";
import { tabTitle } from "../native";
import { Dialog, label } from "../ui";
import type { DocTab } from "../core/workspace";
import type { AgentDrawing, DrawingSpeed } from "../core/agentDrawing";
import { agentHandoff, DrawingActions, DrawingBadge } from "./AgentDrawing";
import type { DrawingAction } from "./AgentDrawing";
import { SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";

type ClientTab = "antigravity" | "claude" | "cursor" | "codex" | "cli";

export type AgentConnectDialogProps = {
  onClose: () => void;
  onDemo: () => void;
  drawings: ReadonlyMap<string, AgentDrawing>;
  onReveal: (id: string) => void;
  drawingActions: (id: string, job: AgentDrawing) => DrawingAction[];
  active?: DocTab;
  tabs: readonly DocTab[];
  assigned: string | null;
  onAssign: (id: string | null) => void;
  speed: DrawingSpeed;
  onChangeSpeed: (speed: DrawingSpeed) => void;
  readOnly: boolean;
  onReadOnlyChange: (checked: boolean) => void;
};

function dirname(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return ".";
  return fullPath.slice(0, idx);
}

export function AgentConnectDialog({
  onClose, onDemo, active, tabs, drawings, onReveal, drawingActions, assigned, onAssign, speed, onChangeSpeed, readOnly, onReadOnlyChange,
}: AgentConnectDialogProps) {
  const [info, setInfo] = useState<AgentConnectInfo | null>(null);
  const [tab, setTab] = useState<ClientTab>("codex");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [skillFormat, setSkillFormat] = useState("zip");
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const checkingRef = useRef(false);
  const runtime = isTauri();

  const refreshInfo = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    if (!runtime) {
      setInfo({
        executablePath: "PixelPen.exe",
        liveBridgeActive: false,
        liveBridgePort: null,
        sessionFilePath: "%APPDATA%/com.pixel-pen.studio/live-session.json",
        version: __APP_VERSION__,
        platform: "windows",
        skillMarkdown: artGuide,
      });
      setCheckedAt(Date.now());
      checkingRef.current = false;
      setChecking(false);
      return;
    }
    try {
      const next = await bridge.agentConnectInfo();
      setInfo(next);
      setCheckedAt(Date.now());
      setConnectionError(null);
    } catch (err) {
      setConnectionError((err instanceof Error ? err.message : String(err)) || label("检查连接失败。", "Connection check failed."));
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, [runtime]);

  useEffect(() => {
    void refreshInfo();
    if (!runtime) return;
    const timer = window.setInterval(() => void refreshInfo(), 5000);
    return () => window.clearInterval(timer);
  }, [refreshInfo, runtime]);

  const exePath = info?.executablePath ?? "PixelPen.exe";
  const live = info?.liveBridgeActive && !connectionError;
  const exeJson = exePath.replace(/\\/g, "/");
  const exeDir = dirname(exePath);
  const isWin = (info?.platform ?? "windows").toLowerCase().includes("win");

  const target = assigned ? tabs.find(item => item.id === assigned) : active;
  const layer = target?.doc.layers[target.activeLayer];

  const snippet = useMemo(() => {
    if (tab === "codex") {
      return `[mcp_servers.pixelpen]\ncommand = ${JSON.stringify(exeJson)}\nargs = ["--mcp"]`;
    }
    if (tab === "cli") {
      const quoted = isWin ? "& '" + exePath.replaceAll("'", "''") + "'" : "'" + exePath.replaceAll("'", "'\\''") + "'";
      const commands = ["live-status", "live-inspect", "live-preview --out preview.png", "schema"]
        .map((command) => quoted + " --cli " + command + (isWin ? " | Out-Host" : "")).join("\n");
      const targetArgs = target ? " --tab-id " + target.id + " --expected-revision " + target.revision : "";
      return commands + "\n# " + quoted + " --cli live-stream" + targetArgs;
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
  }, [tab, exeJson, exePath, isWin, target]);

  const pathCommand = isWin
    ? `$p = [Environment]::GetEnvironmentVariable("Path","User"); if ($p -notlike "*${exeDir}*") { [Environment]::SetEnvironmentVariable("Path","$p;${exeDir}","User") }`
    : `echo 'export PATH="$PATH:${exeDir}"' >> ~/.zshrc && source ~/.zshrc`;

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatusMsg(null);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
    } catch {
      setStatusMsg(label("剪贴板写入失败，请手动选中复制。", "Could not write clipboard; please copy manually."));
    }
  }

  async function exportSkill(bundle = false) {
    if (!info) return;
    setStatusMsg(null);
    try {
      if (bundle) {
        const filename = "pixelpen-studio.zip";
        if (runtime) {
          const path = await save({ defaultPath: filename, filters: [{ name: "ZIP", extensions: ["zip"] }] });
          if (!path) return;
          await bridge.exportSkillArchive(path);
        } else {
          const { skillArchive } = await import("../core/skillArchive");
          downloadBlob(skillArchive(), filename);
        }
        setStatusMsg(label("已导出完整技能包，解压后查看 INSTALL.md", "Skill package exported. Extract it and see INSTALL.md."));
      } else if (runtime) {
        const chosen = await save({
          defaultPath: "SKILL.md",
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });
        if (!chosen) return;
        const savedPath = await bridge.exportSkillFile(chosen);
        setStatusMsg(label(`已导出 Skill 至 ${savedPath}`, `Exported SKILL.md to ${savedPath}`));
      } else {
        downloadBlob(new Blob([info.skillMarkdown], { type: "text/markdown" }), "SKILL.md");
        setStatusMsg(label("已下载 SKILL.md", "Downloaded SKILL.md"));
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Dialog
      title={label("AI Agent 与 MCP 连接中心", "AI Agent & MCP Connection Hub")}
      icon={Cpu}
      close={onClose}
      className="pp-agent-dialog"
    >
      <div className="pp-agent-hub">
        <div className="pp-agent-body">
          <div className="pp-agent-status-card">
            <div className="pp-agent-section-head">
              <div className={"pp-agent-badge" + (live ? " is-live" : connectionError ? " is-unknown" : "")} role="status">
                {live ? <Wifi size={15} aria-hidden /> : <WifiOff size={15} aria-hidden />}
                {live ? label("本地实时连接已就绪", "Live bridge ready")
                  : connectionError ? label("连接状态未知", "Connection status unknown")
                  : !info ? label("正在检查连接…", "Checking connection…")
                  : runtime ? label("无法连接本地服务", "Desktop bridge unavailable")
                  : label("浏览器模式 · 实时作画请使用桌面版", "Browser mode · Live drawing requires the desktop app")}
              </div>
              <div className="pp-agent-status-actions">
                {live && <button type="button" className="secondary" onClick={onDemo} disabled={readOnly}
                  data-tip={label("在 32×32 新草稿中试画《星糖药水》（CC BY 4.0）", "Try Starlight Potion (CC BY 4.0) in a new 32×32 draft.")}>
                  <Play aria-hidden />{label("在新标签试画", "Try in new tab")}
                </button>}
                <button type="button" className={"icon-button pp-agent-refresh" + (checking ? " is-spinning" : "")}
                  onClick={() => void refreshInfo()} disabled={checking}
                  aria-label={label("刷新 Agent 连接状态", "Refresh Agent connection status")}
                  data-tip={label("刷新连接状态", "Refresh connection status")}>
                  <RefreshCw size={14} aria-hidden />
                </button>
              </div>
            </div>
            {connectionError && <p className="pp-agent-status-error" role="alert">
              {checkedAt && <>{label("上次检查成功", "Last successful check")} {new Date(checkedAt).toLocaleTimeString()} · </>}
              {connectionError}
            </p>}
            {(info?.liveBridgeActive || drawings.size > 0) && <>
              {drawings.size > 0 && <div className="pp-agent-jobs">
                {tabs.map(item => {
                  const job = drawings.get(item.id);
                  if (!job) return null;
                  return <div className="pp-agent-job" key={item.id} role="group" aria-label={tabTitle(item)}>
                    <button type="button" className="pp-agent-job-open"
                      data-tip={label("查看作画标签", "View drawing tab")} onClick={() => onReveal(item.id)}>
                      <span>{tabTitle(item)}</span>
                      <DrawingBadge job={job} assigned={false} unseen={false} />
                      <ChevronRight size={14} aria-hidden />
                    </button>
                    <DrawingActions actions={drawingActions(item.id, job)} />
                  </div>;
                })}
              </div>}
              <div className="pp-agent-target-row">
                <span>{label("作画标签", "Drawing tab")}</span>
                <VisualSelect value={assigned ?? ""} ariaLabel={label("作画标签", "Drawing tab")}
                  onChange={id => onAssign(id || null)}
                  options={[{ value: "", label: label("跟随当前标签", "Follow active tab") },
                    ...tabs.map(item => ({ value: item.id, label: tabTitle(item), description: item.path ?? label("未保存", "Unsaved") }))]} />
                <button type="button" className="secondary" disabled={!target}
                  onClick={() => target && void copyText("context", agentHandoff(target, readOnly))}>
                  {copiedKey === "context" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "context" ? label("已复制", "Copied") : label("复制画布上下文", "Copy canvas context")}
                </button>
              </div>
              {target && layer && <div className="pp-agent-target" title={target.path ?? target.doc.name}>
                {tabTitle(target)} · {target.doc.width}×{target.doc.height} · {label("第 " + (target.activeFrame + 1) + " 帧", "Frame " + (target.activeFrame + 1))} · {layer.name} · r{target.revision}
              </div>}
              <div className="pp-agent-target-row">
                <span>{label("批量回放速度", "Batch replay")}</span>
                <SegmentedControl<DrawingSpeed> size="sm" fullWidth value={speed} onChange={onChangeSpeed}
                  ariaLabel={label("回放速度", "Replay speed")}
                  options={[
                    { value: "instant", label: label("即时", "Instant") }, { value: "slow", label: "0.5×" },
                    { value: "normal", label: "1×" }, { value: "fast", label: "2×" },
                  ]} />
              </div>
              <p className="pp-agent-hint">{label("已有工程无冲突且无其他待保存改动时，正常完成后自动保存。中断草稿见「工程还原点 → 待恢复」。",
                "Files auto-save on completion if free of conflicts and other edits. Recover drafts in Restore points → Pending recovery.")}</p>
              <ToggleSwitch checked={readOnly} onChange={onReadOnlyChange}
                label={label("本次会话只读", "Read-only live session")}
                hint={drawings.size
                  ? label("开启后停止所有作画，保留已暂存的实时草稿。", "Stops all drawing and keeps autosaved live drafts.")
                  : label("允许查看和模拟，禁止写入所有标签。磁盘操作不受影响。", "Allow previews and block live edits on all tabs. Disk operations are unaffected.")} />
            </>}
          </div>

          <div className="pp-agent-section">
            <div className="pp-agent-section-head">
              <span>{label("MCP 客户端配置", "MCP client configuration")}</span>
              <button type="button" className="pp-panel-btn" disabled={!info} onClick={() => void copyText("snippet", snippet)}>
                {copiedKey === "snippet" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "snippet" ? label("已复制", "Copied") : label("复制配置", "Copy config")}</span>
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
                { value: "claude", label: "Claude Code" },
                { value: "cursor", label: "Cursor" },
                { value: "cli", label: "CLI" },
              ]}
              onChange={(v) => setTab(v as ClientTab)}
            />
            <pre className="pp-agent-code mono"><code>{snippet}</code></pre>
          </div>

          <details className="pp-agent-advanced">
            <summary>{label("终端与连接信息", "Terminal and connection details")}</summary>
            {info && <div className="pp-agent-runtime mono">
              {!connectionError && <span>{live ? `127.0.0.1:${info.liveBridgePort}` : label("本地桥接未启动", "Live bridge inactive")}</span>}
              <span>v{info.version}</span>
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
        </div>

        <div className="dialog-footer">
          {statusMsg && <p className="pp-agent-feedback" role="status">{statusMsg}</p>}
          <div className="pp-skill-format">
            <VisualSelect value={skillFormat} ariaLabel={label("绘画指导获取方式", "Art guide format")} onChange={setSkillFormat}
              options={[
                { value: "zip", label: label("完整技能包 · ZIP", "Full skill · ZIP"),
                  description: label("含八篇专题、安装说明和许可", "Includes eight topics, installation notes and license") },
                { value: "md", label: label("主指导 · SKILL.md", "Guide · SKILL.md") },
                { value: "copy", label: label("复制到剪贴板", "Copy to clipboard"), description: "SKILL.md · CC BY-SA 4.0" },
              ]} />
          </div>
          {skillFormat === "copy" ? <button type="button" className="secondary" disabled={!info}
            onClick={() => info && void copyText("skill", info.skillMarkdown)}>
            {copiedKey === "skill" ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey === "skill" ? label("已复制", "Copied") : label("复制绘画指导", "Copy art guide")}
          </button> : <button type="button" className="secondary" disabled={!info}
            onClick={() => void exportSkill(skillFormat === "zip")}>
            <Download size={14} />{skillFormat === "zip" ? label("导出完整技能包", "Export skill ZIP") : label("导出 SKILL.md", "Export SKILL.md")}
          </button>}
          <span className="spacer" />
          <button type="button" className="primary" onClick={onClose}>{label("完成", "Done")}</button>
        </div>
      </div>
    </Dialog>
  );
}

export default AgentConnectDialog;
