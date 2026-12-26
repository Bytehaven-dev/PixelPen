import { useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Copy, Cpu, Download, Play, Wifi, WifiOff } from "lucide-react";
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
import { agentHandoff, DrawingBadge } from "./AgentDrawing";
import { SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";

type ClientTab = "antigravity" | "claude" | "cursor" | "codex" | "cli";

export type AgentConnectDialogProps = {
  onClose: () => void;
  onDemo: () => void;
  drawings: ReadonlyMap<string, AgentDrawing>;
  onReveal: (id: string) => void;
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
  onClose, onDemo, active, tabs, drawings, onReveal, assigned, onAssign, speed, onChangeSpeed, readOnly, onReadOnlyChange,
}: AgentConnectDialogProps) {
  const [info, setInfo] = useState<AgentConnectInfo | null>(null);
  const [tab, setTab] = useState<ClientTab>("codex");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const runtime = isTauri();

  useEffect(() => {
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
      return;
    }
    void bridge.agentConnectInfo().then(setInfo).catch((err) => setStatusMsg(String(err)));
  }, [runtime]);

  const exePath = info?.executablePath ?? "PixelPen.exe";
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
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
    } catch {
      setStatusMsg(label("剪贴板写入失败，请手动选中复制。", "Could not write clipboard; please copy manually."));
    }
  }

  async function exportSkill() {
    if (!info) return;
    setStatusMsg(null);
    try {
      if (runtime) {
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
              <div className={"pp-agent-badge" + (info?.liveBridgeActive ? " is-live" : "")} role="status">
                {info?.liveBridgeActive ? <Wifi size={15} aria-hidden /> : <WifiOff size={15} aria-hidden />}
                {info?.liveBridgeActive
                  ? label("本地实时连接已就绪", "Live bridge ready")
                  : !info && !statusMsg ? label("正在检查连接…", "Checking connection…")
                  : runtime ? label("无法连接本地服务", "Desktop bridge unavailable")
                  : label("浏览器模式 · 实时作画请使用桌面版", "Browser mode · Live drawing requires the desktop app")}
              </div>
              {info?.liveBridgeActive && <button type="button" className="secondary" onClick={onDemo} disabled={readOnly}
                data-tip={label("在 32×32 新草稿中模拟逐条发送绘图指令，不会修改当前工程", "Try live drawing in a new 32×32 draft. Existing projects stay unchanged.")}>
                <Play aria-hidden />{label("在新标签试画", "Try in new tab")}
              </button>}
            </div>
            {info?.liveBridgeActive && <>
              {drawings.size > 0 && <div className="pp-agent-jobs">
                {tabs.map(item => drawings.has(item.id) && <button type="button" key={item.id}
                  data-tip={label("查看作画标签", "View drawing tab")} onClick={() => onReveal(item.id)}>
                  <span>{tabTitle(item)}</span>
                  <DrawingBadge job={drawings.get(item.id)} assigned={false} unseen={false} />
                  <ChevronRight size={14} aria-hidden />
                </button>)}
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
              <p className="pp-agent-hint">{label("每段笔画实时保存到本地草稿，切换标签后继续。完成时自动保存无冲突、无其他待保存更改的工程。中断草稿可从工程还原点恢复。",
                "Live strokes are saved locally across tabs. Clean projects save automatically on completion. Find interrupted drafts in Restore points.")}</p>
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
              <button type="button" className="pp-panel-btn" onClick={() => void copyText("snippet", snippet)}>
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
            {info?.liveBridgeActive && <p className="mono">127.0.0.1:{info.liveBridgePort}</p>}
            <div className="pp-agent-section-head">
              <span>{label("将命令行工具添加到 PATH", "Add PixelPen CLI to PATH")}</span>
              <button type="button" className="pp-panel-btn" onClick={() => void copyText("path", pathCommand)}>
                {copiedKey === "path" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "path" ? label("已复制", "Copied") : label("复制命令", "Copy command")}</span>
              </button>
            </div>
            <pre className="pp-agent-code is-compact mono"><code>{pathCommand}</code></pre>
          </details>
        </div>

        <div className="dialog-footer">
          {statusMsg && <p className="pp-agent-feedback" role="status">{statusMsg}</p>}
          <button
            type="button"
            className="secondary"
            onClick={() => info && void copyText("skill", info.skillMarkdown)}
          >
            {copiedKey === "skill" ? <Check size={14} /> : <Copy size={14} />}
            <span>{copiedKey === "skill" ? label("已复制 SKILL.md", "Copied SKILL.md") : label("复制 Agent Skill", "Copy SKILL.md")}</span>
          </button>
          <button type="button" className="secondary" onClick={() => void exportSkill()}>
            <Download size={14} />
            <span>{label("导出 SKILL.md", "Export SKILL.md")}</span>
          </button>
          <span className="spacer" />
          <button type="button" className="primary" onClick={onClose}>{label("完成", "Done")}</button>
        </div>
      </div>
    </Dialog>
  );
}

export default AgentConnectDialog;
