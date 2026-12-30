import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy, RefreshCw, Undo2 } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { trackSubscription } from "../app/subscription";
import { beginMcpCheck, changeMcpClient, discoverMcpClients, type McpClient, type McpClientInfo } from "../core/bridge";
import { label } from "../ui";
import { VisualSelect } from "./ui/Controls";
import "./mcpClients.css";

const names: Record<McpClient, string> = {
  codex: "Codex", antigravity: "Antigravity", dshDesktop: "DeepSeek Harness", dshWeb: "DeepSeek Harness",
};

function status(r: McpClientInfo) {
  if (r.receipt?.outcome === "verified") return label("已验证", "Verified");
  if (r.receipt?.outcome === "unknownClient") return label("来源未知", "Unknown source");
  if (r.receipt) return label("需复核", "Check needed");
  if (!r.installed && !r.hasConfig && (r.entry === "missing" || r.entry === "unsupported")) return label("未检测到", "Not found");
  switch (r.entry) {
    case "ready": return r.canUndo ? label("待重连", "Reconnect") : label("已配置", "Configured");
    case "outdated": return label("旧路径", "Old path");
    case "disabled": return label("已停用", "Disabled");
    case "conflict": return label("配置冲突", "Conflict");
    case "invalid": return label("格式异常", "Invalid file");
    case "unsupported": return label("需手动配置", "Manual setup");
    case "inaccessible": return label("无法读取", "Unreadable");
    case "missing": return r.installed ? label("未配置", "Not set up")
      : r.hasConfig ? label("仅发现配置", "Config only") : label("未检测到", "Not found");
  }
}

function guidance(r: McpClientInfo) {
  if (r.receipt) {
    const time = new Date(r.receipt.atMs).toLocaleTimeString();
    switch (r.receipt.outcome) {
      case "verified": return label(`${time} 收到只读查询。回到助手描述想画的图，或在「作画设置」指定已有标签。`,
        `Read-only request received at ${time}. Describe your drawing in the assistant or select an existing tab in Drawing.`);
      case "unknownClient": return label("已收到验证请求，助手未提供可识别的客户端名称。", "The request arrived without a recognizable client name.");
      case "differentClient": return label("其他客户端发来了验证请求，请在选中的客户端重试。", "The reply came from another client. Retry in the selected one.");
      case "differentVersion": return label("MCP 与桌面版版本不同，请重连后再验证。", "MCP and desktop versions differ. Reconnect and retry.");
    }
  }
  switch (r.entry) {
    case "ready": return r.client === "codex"
      ? label("在 Codex 设置中重连 PixelPen，或重启 Codex。", "Reconnect PixelPen in Codex settings or restart Codex.")
      : r.client === "antigravity" ? label("在 MCP Servers 中重启 PixelPen。", "Restart PixelPen in MCP Servers.")
      : label("重新加载所选 DSH 配置，或重启对应客户端。", "Reload the selected DSH profile or restart that client.");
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
  reachable: boolean;
};

type CheckRequest = { client: McpClient; revision: string; id: string; copied?: boolean };

export function McpClients({ onManual, onCopyText, executable, reachable }: Props) {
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
      `请只调用一次 pixelpen_live_status，参数为 ${args}。告诉我是否连通和返回的版本号。不要修改工程。`,
      `Call pixelpen_live_status once with ${args}. Report connectivity and versions. Do not modify the project.`,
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
  return <section className="pp-mcp-clients" aria-busy={busy} aria-label={label("本机客户端", "Local clients")}>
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
      const updating = r.canConfigure && r.entry === "outdated";
      const available = !!program && (!updating || !!r.previousCommand);
      const help = r.canConfigure && !available
        ? label("暂时无法获取程序路径，请稍后重试。", "Executable path unavailable. Try again shortly.") : guidance(r);
      const toggle = () => expand(open ? null : r.client);
      return <div className="pp-mcp-client" key={r.client} data-client={r.client}>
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
          <span className="pp-mcp-status" role="status" data-state={r.entry} data-receipt={r.receipt?.outcome}>
            {request ? label("等待验证", "Waiting") : status(r)}
          </span>
          {r.entry === "ready"
            ? <button type="button" className="pp-panel-btn" disabled={busy || !reachable}
                onClick={() => void verify(r)}>{probing === r.client ? label("自检中…", "Checking…") :
                  request || r.receipt ? label("重新验证", "Verify again") : label("验证连接", "Verify")}</button>
            : r.canConfigure
              ? <button type="button" className="pp-panel-btn is-accent" disabled={busy || !available}
                  onClick={() => updating ? expand(r.client) : void refresh(r, "configure")}>
                  {r.entry === "outdated" ? label("更新路径", "Update path") : label("一键配置", "Set up")}
                </button>
              : <button type="button" className="pp-panel-btn" disabled={busy} onClick={() => onManual(r.client)}>
                  {label("手动配置", "Manual setup")}
                </button>}
        </div>
        {open && <div className="pp-mcp-info" ref={detail}>
          <code className="mono" dir="ltr">{r.configPath}</code>
          {updating && available && <div className="pp-mcp-move">
            <span>{label("原程序", "From")}</span><code className="mono" dir="ltr">{r.previousCommand}</code>
            <span>{label("新程序", "To")}</span><code className="mono" dir="ltr">{program}</code>
          </div>}
          {request ? <span role="status" className="pp-mcp-instructions">
            {label(`本机自检通过。请在 5 分钟内将指令发给 ${name}。`, `Local check passed. Send the prompt to ${name} within 5 minutes.`)}
          </span> : help && <span>{help}</span>}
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
