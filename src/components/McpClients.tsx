import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy, RefreshCw, Undo2 } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { trackSubscription } from "../app/subscription";
import { beginMcpCheck, changeMcpClient, discoverMcpClients, type McpClient, type McpClientInfo, type McpStatusCheck } from "../core/bridge";
import { label } from "../ui";
import { VisualSelect } from "./ui/Controls";
import "./mcpClients.css";

const names: Record<McpClient, string> = {
  codex: "Codex", antigravity: "Antigravity", dshDesktop: "DeepSeek Harness", dshWeb: "DeepSeek Harness",
};

function timeOf(atMs: number) {
  const date = new Date(atMs);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString() : date.toLocaleString();
}

function report(check: McpStatusCheck) {
  const version = check.mcpVersion ? `MCP v${check.mcpVersion}` : label("未上报 MCP 版本", "MCP version unknown");
  return `${version} · ${timeOf(check.atMs)}`;
}

function configStatus(r: McpClientInfo) {
  if (!r.installed && !r.hasConfig && (r.entry === "missing" || r.entry === "unsupported")) return label("未检测到", "Not found");
  switch (r.entry) {
    case "outdated": return label("配置指向旧路径", "Old path in config");
    case "disabled": return label("已停用", "Disabled");
    case "conflict": return label("配置冲突", "Conflict");
    case "invalid": return label("格式异常", "Invalid file");
    case "unsupported": return label("需手动配置", "Manual setup");
    case "inaccessible": return label("无法读取", "Unreadable");
    case "missing": return r.installed ? label("未配置", "Not set up") : label("仅发现配置", "Config only");
    case "ready": return label("待验证", "Not verified");
  }
}

type ClientStatus = { text: string; tone?: "warning" | "verified"; reconnect?: boolean };

function status(r: McpClientInfo, desktopVersion: string | undefined, reachable: boolean, waiting: boolean): ClientStatus {
  if (r.entry !== "ready") return { text: configStatus(r) };
  // lastSeen is ordered by the bridge. Wall clock timestamps are only for display.
  const version = r.lastSeen?.mcpVersion;
  const pending = label("等待验证", "Waiting");
  if (version && desktopVersion && version !== desktopVersion) {
    const stable = /^\d+\.\d+\.\d+$/;
    const older = stable.test(version) && stable.test(desktopVersion)
      && version.localeCompare(desktopVersion, "en", { numeric: true }) < 0;
    const text = older ? label("旧版 MCP", "Older MCP version") : label("MCP 版本不同", "MCP version mismatch");
    return { text: waiting ? `${text} · ${pending}` : text, tone: "warning", reconnect: true };
  }
  if (waiting) return { text: pending };
  switch (r.receipt?.outcome) {
    case "unknownClient": return { text: label("来源未知", "Unknown source"), tone: "warning" };
    case "differentClient": return { text: label("需复核", "Check needed"), tone: "warning" };
    case "differentVersion":
      if (!r.lastSeen) {
        return { text: label("验证版本不同", "Version mismatch on check"), tone: "warning", reconnect: true };
      }
  }
  // Matching traffic alone does not verify a client or a particular DSH profile.
  if (version && version === desktopVersion && reachable) {
    return r.receipt?.outcome === "verified"
      ? { text: label("已验证 · 版本匹配", "Verified · Version matches"), tone: "verified" }
      : { text: label("版本匹配 · 待验证", "Version matches · Not verified") };
  }
  return { text: configStatus(r) };
}

function reconnect(client: McpClient) {
  if (client === "codex") return label("在 Codex 设置中重连 PixelPen 后再验证。",
    "Reconnect PixelPen in Codex settings, then verify again.");
  if (client === "antigravity") return label("在 MCP Servers 中重启 PixelPen 后再验证。",
    "Restart PixelPen in MCP Servers, then verify again.");
  return label("重新加载所选 DSH 配置后再验证。", "Reload the selected DSH profile, then verify again.");
}

function guidance(r: McpClientInfo, state: ClientStatus) {
  switch (r.entry) {
    case "ready":
      if (state.reconnect) return label("路径正确。", "The path is correct. ") + reconnect(r.client);
      if (r.receipt?.outcome === "unknownClient") return label("未识别出客户端，请在所选客户端重试。", "Client not recognized. Retry in the selected client.");
      if (r.receipt?.outcome === "differentClient") return label("其他客户端发来了验证请求，请在所选客户端重试。", "Another client replied. Retry in the selected client.");
      if ((r.staleProcessCount ?? 0) > 0) return reconnect(r.client);
      if (state.tone === "verified") return label("回到助手描述想画的图，或在「作画设置」指定已有标签。",
        "Describe your drawing in the assistant or select an existing tab in Drawing.");
      return r.canUndo || !r.lastSeen?.mcpVersion ? reconnect(r.client) : "";
    case "disabled": return label("请在客户端启用 PixelPen。", "Enable PixelPen in the client.");
    case "conflict": return label("已有自定义启动项，请在客户端核对命令和参数。", "Review the existing command and arguments in the client.");
    case "invalid": return label("请先修正配置文件的格式。", "Fix the configuration file before retrying.");
    case "unsupported": return label("请在客户端确认配置位置并手动添加。", "Check the location in your client and configure manually.");
    case "inaccessible": return label("请检查配置文件的访问权限。", "Check file permissions.");
    default: return r.canConfigure ? "" : r.installed || r.hasConfig
      ? label("请从固定安装位置运行 PixelPen。", "Run PixelPen from its permanent location.")
      : label("安装后重新检测，或使用手动配置。", "Scan after installation or configure manually.");
  }
}

function errorText(e: unknown) {
  switch (e) {
    case "changed": return label("配置已变化，请重新检测。", "Configuration changed. Scan again.");
    case "unverified": return label("已写入，但未能确认当前内容，请重新检测。", "Written, but read-back failed. Scan again.");
    case "probeFailed": return label("本机 MCP 自检失败，请检查程序路径。", "Local MCP check failed. Check the executable path.");
    case "access": return label("无法写入，请检查权限或关闭占用配置的程序。", "Check permissions or close the program using this file.");
    case "unsafeFile": case "blocked": return label("无法自动修改，请使用手动配置。", "Use manual setup for this file.");
    default: return label("检测失败，请重试或使用手动配置。", "Scan failed. Retry or configure manually.");
  }
}

type Props = {
  onManual: (client: McpClient) => void;
  onCopyText: (text: string) => Promise<boolean>;
  executable: string;
  desktopVersion?: string;
  lastStatusCheck?: McpStatusCheck | null;
  reachable: boolean;
};

type CheckRequest = { client: McpClient; revision: string; id: string; copied?: boolean };

export function McpClients({ onManual, onCopyText, executable, desktopVersion, lastStatusCheck, reachable }: Props) {
  const [rows, setRows] = useState<McpClientInfo[]>([]);
  const [busy, setBusy] = useState(true);
  const [expanded, expand] = useState<McpClient | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [check, setCheck] = useState<CheckRequest | null>(null);
  const [probing, setProbing] = useState<McpClient | null>(null);
  const [profile, setProfile] = useState<"dshDesktop" | "dshWeb">("dshDesktop");
  const active = useRef(false);
  const detail = useRef<HTMLDivElement>(null);
  const pendingRefresh = useRef(false);

  function discardRows() {
    setRows([]);
    setCheck(null);
  }

  function release() {
    active.current = false;
    setBusy(false);
    if (pendingRefresh.current) {
      pendingRefresh.current = false;
      void refresh();
    }
  }

  async function verify(row: McpClientInfo) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setProbing(row.client);
    expand(row.client);
    setError("");
    setNotice("");
    setCheck(null);
    try {
      const id = await beginMcpCheck(row);
      setRows(prev => prev.map(r => r.client === row.client ? { ...r, receipt: null } : r));
      setCheck({ client: row.client, revision: row.revision, id });
    } catch (e) {
      setError(errorText(e));
      if (e === "changed" || e === "unverified") discardRows();
    } finally {
      setProbing(null);
      release();
    }
  }

  async function copyCheck(request: CheckRequest) {
    const args = JSON.stringify({ verificationId: request.id });
    const copied = await onCopyText(label(
      `请只调用一次 pixelpen_live_status，参数为 ${args}。报告是否连通、桌面版本 version 和 MCP 版本 mcpVersion。缺失时写明未上报，不要修改工程。`,
      `Call only pixelpen_live_status once with ${args}. Report connectivity, desktop version (version) and MCP version (mcpVersion). Mark missing values as unknown. Do not modify the project.`,
    ));
    if (copied) setCheck(c => c?.id === request.id ? { ...c, copied } : c);
  }

  async function refresh(row?: McpClientInfo, action?: "configure" | "undo") {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = row && action ? await changeMcpClient(row, action) : await discoverMcpClients();
      if (!Array.isArray(next)) {
        discardRows();
        setError(errorText(null));
        return;
      }
      setRows(next);
      setCheck(c => c && next.some(r => r.client === c.client && r.entry === "ready" && r.revision === c.revision && !r.receipt) ? c : null);
      if (row) {
        expand(action === "undo" ? null : row.client);
        if (action === "undo") setNotice(label("已撤销本次配置，请重连客户端。", "Setup undone. Reconnect your client."));
      }
    } catch (e) {
      setError(errorText(e));
      if (e === "changed" || e === "unverified") discardRows();
    } finally {
      release();
    }
  }
  useEffect(() => {
    void refresh();
    let mounted = true;
    const releaseEvent = trackSubscription("agent.clientCheck", listen("pixelpen://mcp-client-check", () => {
      if (!mounted) return;
      if (active.current) pendingRefresh.current = true;
      else void refresh();
    }));
    return () => { mounted = false; releaseEvent(); };
  }, []);
  const requestId = check?.id;
  useEffect(() => {
    if (expanded && !busy) detail.current?.scrollIntoView({ block: "nearest" });
  }, [expanded, busy, requestId]);
  useEffect(() => {
    if (!requestId) return;
    const timer = setTimeout(() => {
      setCheck(null);
      setError(label("验证指令已过期，请重新验证。", "Check expired. Verify again."));
    }, 300000);
    return () => clearTimeout(timer);
  }, [requestId]);

  // The dialog can still have a placeholder while the client scan has finished.
  // Show the same separators as the command written by the desktop process.
  const program = executable.startsWith("/") ? executable
    : /^[a-z]:[\\/]/i.test(executable) ? executable.replaceAll("\\", "/") : null;
  const hasWeb = rows.some(r => r.client === "dshWeb");
  const visible = rows.filter(r => !hasWeb || !r.client.startsWith("dsh") || r.client === profile);
  // Legacy MCPs and CLI queries may not identify a client. Never infer one from the visible rows.
  const mismatch = lastStatusCheck?.mcpVersion && desktopVersion && lastStatusCheck.mcpVersion !== desktopVersion;
  return <section className="pp-mcp-clients" aria-busy={busy} aria-label={label("本机客户端", "Local clients")}>
    {lastStatusCheck && <div className="pp-mcp-global" role="status" data-warning={!!mismatch || !lastStatusCheck.mcpVersion}>
      <span>{label("全局最近查询", "Latest request across clients")} · {report(lastStatusCheck)}</span>
      {mismatch ? <span>{label("版本不同，请核对启动路径并重连。", "Version mismatch. Check the path and reconnect.")}</span>
        : !lastStatusCheck.mcpVersion && <span>{label("请在对应客户端验证。", "Verify in the client you used.")}</span>}
    </div>}
    <div className="pp-agent-section-head">
      <span>{label("本机客户端", "Local clients")}</span>
      <button type="button" className="pp-panel-btn" disabled={busy} onClick={() => void refresh()}>
        <RefreshCw size={13} aria-hidden />{busy ? label("检测中…", "Scanning…") : label("重新检测", "Scan again")}
      </button>
    </div>
    {visible.length > 0 && <div className="pp-mcp-list">{visible.map(r => {
      const open = expanded === r.client;
      const request = check?.client === r.client ? check : null;
      const name = names[r.client];
      const state = status(r, desktopVersion, reachable, !!request || probing === r.client);
      const stale = r.staleProcessCount ?? 0;
      const reply = r.entry === "ready" ? r.receipt : null;
      const updating = r.canConfigure && r.entry === "outdated";
      const available = !!program && (!updating || !!r.previousCommand);
      const help = r.canConfigure && !available
        ? label("暂时无法获取程序路径，请稍后重试。", "Executable path unavailable. Try again shortly.") : guidance(r, state);
      const showHint = state.reconnect || (r.entry === "ready" && stale > 0 && !reply);
      const toggle = () => expand(open ? null : r.client);
      return <div className="pp-mcp-client" key={r.client} data-client={r.client} role="group" aria-label={name}>
        <div className="pp-mcp-line">
          <div className="pp-mcp-title">
            <button type="button" className="pp-mcp-name" aria-expanded={open} onClick={toggle}>
              <ChevronRight size={14} aria-hidden /><span>{name}</span>
            </button>
            {hasWeb && r.client.startsWith("dsh") && <VisualSelect
              ariaLabel={label("DeepSeek Harness 配置", "DeepSeek Harness profile")} value={profile} disabled={busy}
              options={[{ value: "dshDesktop", label: label("桌面版", "Desktop") }, { value: "dshWeb", label: "Web" }]}
              onChange={value => { setProfile(value); expand(null); setNotice(""); }}
            />}
          </div>
          <span className="pp-mcp-status" role="status" data-state={r.entry} data-tone={state.tone}>
            {state.text}
          </span>
          {r.entry === "ready"
            ? <button type="button" className="pp-panel-btn" disabled={busy || !reachable}
                onClick={() => void verify(r)}>{probing === r.client ? label("自检中…", "Checking…") :
                  request || r.receipt || state.reconnect ? label("重新验证", "Verify again") : label("验证连接", "Verify")}</button>
            : r.canConfigure
              ? <button type="button" className="pp-panel-btn is-accent" disabled={busy || !available}
                  onClick={() => updating ? expand(r.client) : void refresh(r, "configure")}>
                  {r.entry === "outdated" ? label("更新路径", "Update path") : label("一键配置", "Set up")}
                </button>
              : <button type="button" className="pp-panel-btn" disabled={busy} onClick={() => onManual(r.client)}>
                  {label("手动配置", "Manual setup")}
                </button>}
          {(r.lastSeen || reply || stale > 0) && <div className="pp-mcp-observed">
            {r.lastSeen ? <span>{r.client.startsWith("dsh") ? label("DSH 最近通信", "Last DSH activity")
              : label("最近通信", "Last activity")} · {report(r.lastSeen)}</span>
              : reply && <span>{label("验证回复", "Check reply")} · {timeOf(reply.atMs)}</span>}
            {stale > 0 && <span className="pp-mcp-stale">{label(`检测到 ${stale} 个旧 MCP 进程`,
              `${stale} old MCP ${stale === 1 ? "process" : "processes"} detected`)}</span>}
          </div>}
          {showHint && <span className="pp-mcp-reconnect">{help}</span>}
        </div>
        {open && <div className="pp-mcp-info" ref={detail}>
          <code className="mono" dir="ltr">{r.configPath}</code>
          {updating && available && <div className="pp-mcp-move">
            <span>{label("原程序", "From")}</span><code className="mono" dir="ltr">{r.previousCommand}</code>
            <span>{label("新程序", "To")}</span><code className="mono" dir="ltr">{program}</code>
          </div>}
          {request ? <span role="status" className="pp-mcp-instructions">
            {label(`本机自检通过。请在 5 分钟内将指令发给 ${name}。`, `Local check passed. Send the prompt to ${name} within 5 minutes.`)}
          </span> : !showHint && help && <span>{help}</span>}
          <div className="pp-mcp-actions">
            {request && <button type="button" className="pp-panel-btn is-accent" onClick={() => void copyCheck(request)}>
              {request.copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {request.copied ? label("已复制", "Copied") : label("复制验证指令", "Copy check prompt")}
            </button>}
            {updating && available && <button type="button" className="pp-panel-btn is-accent pp-mcp-confirm"
              disabled={busy} onClick={() => void refresh(r, "configure")}>{label("确认更新路径", "Confirm update")}</button>}
            <button type="button" className="pp-panel-btn" onClick={() => onManual(r.client)}>
              {label("查看配置片段", "View snippet")}
            </button>
            {r.canUndo && <button type="button" className="pp-panel-btn" disabled={busy} onClick={() => void refresh(r, "undo")}>
              <Undo2 size={13} aria-hidden />{label("撤销本次配置", "Undo setup")}
            </button>}
          </div>
        </div>}
      </div>;
    })}</div>}
    {error && <span className="pp-agent-status-error" role="alert">{error}</span>}
    {notice && <span className="pp-mcp-notice" role="status"><Check size={14} aria-hidden />{notice}</span>}
  </section>;
}
