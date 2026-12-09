import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Cpu, Download, Terminal, Wifi, WifiOff } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import * as bridge from "../core/bridge";
import type { AgentConnectInfo } from "../core/bridge";
import { downloadBlob } from "../Artwork";
import { Dialog, label } from "../ui";
import { SegmentedControl } from "./ui/Controls";

type ClientTab = "antigravity" | "claude" | "cursor" | "codex" | "cli";

export type AgentConnectDialogProps = {
  onClose: () => void;
};

function dirname(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return ".";
  return fullPath.slice(0, idx);
}

export function AgentConnectDialog({ onClose }: AgentConnectDialogProps) {
  const [info, setInfo] = useState<AgentConnectInfo | null>(null);
  const [tab, setTab] = useState<ClientTab>("antigravity");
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
        version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.1.0",
        platform: "windows",
        skillMarkdown: "# PixelPen AI Agent Skill\nRun `PixelPen --mcp` to connect.",
      });
      return;
    }
    void bridge.agentConnectInfo().then(setInfo).catch(() => {});
  }, [runtime]);

  const exePath = info?.executablePath ?? "PixelPen.exe";
  const exeJson = exePath.replace(/\\/g, "/");
  const exeDir = dirname(exePath);
  const isWin = (info?.platform ?? "windows").toLowerCase().includes("win");

  const snippet = useMemo(() => {
    if (tab === "codex") {
      return `[mcp_servers.pixelpen]\ncommand = "${exeJson}"\nargs = ["--mcp"]`;
    }
    if (tab === "cli") {
      return [
        `# 1. 查看所有 AI 原语与 JSON Schema`,
        `"${exePath}" --cli schema`,
        ``,
        `# 2. 创建 32x32 精灵工程并渲染带坐标尺预览图`,
        `"${exePath}" --cli new hero.pxp --width 32 --height 32 --frames 4`,
        `"${exePath}" --cli render-preview hero.pxp --out preview.png --contact-sheet --grid --overlays`,
      ].join("\n");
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
  }, [tab, exeJson, exePath]);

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
            <div className={"pp-agent-badge" + (info?.liveBridgeActive ? " is-live" : "")}>
              {info?.liveBridgeActive ? <Wifi size={14} aria-hidden="true" /> : <WifiOff size={14} aria-hidden="true" />}
              <span>
                {info?.liveBridgeActive
                  ? label(`本地实时桥接运行中 · 127.0.0.1:${info.liveBridgePort}`, `Live Bridge Active · 127.0.0.1:${info.liveBridgePort}`)
                  : label("浏览器预览模式（桌面端自动启动实时桥接）", "Browser preview (Live Bridge runs automatically on desktop)")}
              </span>
            </div>
            <p className="pp-agent-desc">
              {label(
                "PixelPen 单二进制内置 14 个 MCP 工具与无头 CLI：AI 可直接创建/绘制/预览/质检/导出像素工程，也能实时操作当前画布并支持 Ctrl+Z 撤销。",
                "PixelPen embeds 14 MCP tools and a headless JSON CLI in one binary: AI agents can draw, visually inspect, lint/auto-fix, export, and edit your open canvas live with Ctrl+Z undo.",
              )}
            </p>
          </div>

          <div className="pp-agent-section">
            <div className="pp-agent-section-head">
              <span>{label("选择客户端一键复制配置", "Copy config for your AI client")}</span>
              <button type="button" className="pp-panel-btn" onClick={() => void copyText("snippet", snippet)}>
                {copiedKey === "snippet" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "snippet" ? label("已复制", "Copied") : label("复制配置", "Copy config")}</span>
              </button>
            </div>
            <SegmentedControl
              fullWidth
              size="xs"
              ariaLabel={label("AI 客户端类型", "AI client")}
              value={tab}
              options={[
                { value: "antigravity", label: "Antigravity" },
                { value: "claude", label: "Claude Code" },
                { value: "cursor", label: "Cursor" },
                { value: "codex", label: "Codex" },
                { value: "cli", label: "CLI" },
              ]}
              onChange={(v) => setTab(v as ClientTab)}
            />
            <pre className="pp-agent-code mono"><code>{snippet}</code></pre>
          </div>

          <div className="pp-agent-section">
            <div className="pp-agent-section-head">
              <span><Terminal size={12} aria-hidden="true" /> {label("终端 PATH 快捷注册命令", "Add PixelPen CLI to User PATH")}</span>
              <button type="button" className="pp-panel-btn" onClick={() => void copyText("path", pathCommand)}>
                {copiedKey === "path" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "path" ? label("已复制", "Copied") : label("复制命令", "Copy command")}</span>
              </button>
            </div>
            <pre className="pp-agent-code is-compact mono"><code>{pathCommand}</code></pre>
          </div>
        </div>

        <div className="pp-agent-actions-bar">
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
          <span className="pp-agent-status-inline" title={statusMsg ?? undefined}>{statusMsg ?? ""}</span>
          <button type="button" className="primary" onClick={onClose}>{label("完成", "Done")}</button>
        </div>
      </div>
    </Dialog>
  );
}

export default AgentConnectDialog;
