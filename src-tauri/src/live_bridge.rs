use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Emitter, State};

use crate::agent_ops::{self, AgentOp, ApplyOpsReport};
use crate::project_io::{copy_request_body, decode_project_packet, project_response, FileResult};

const MAX_HTTP_BODY: usize = 16 * 1024 * 1024;
const LIVE_OP_TIMEOUT_SECS: u64 = 12;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTabSummary {
    pub id: String,
    pub name: String,
    pub path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub layer_count: usize,
    pub active_frame: usize,
    pub active_layer: usize,
    pub dirty: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionSnapshot {
    pub active_tab_id: Option<String>,
    pub tabs: Vec<LiveTabSummary>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDiscovery {
    pub pid: u32,
    pub port: u16,
    pub token: String,
    pub version: String,
    pub started_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentOpRequestPayload {
    request_id: String,
    path: Option<String>,
    tab_id: Option<String>,
    dry_run: bool,
    label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalFileChangedPayload {
    path: String,
    modified_ms: u64,
}

struct PendingOpEntry {
    ops: Vec<AgentOp>,
    dry_run: bool,
    tx: mpsc::Sender<Result<ApplyOpsReport, String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    modified_ms: u64,
    len: u64,
}

pub struct LiveBridge {
    snapshot: Arc<Mutex<LiveSessionSnapshot>>,
    pending: Arc<Mutex<HashMap<String, PendingOpEntry>>>,
    watched: Arc<Mutex<HashMap<PathBuf, Option<FileStamp>>>>,
    shutdown: Arc<AtomicBool>,
    discovery_path: PathBuf,
    port: Option<u16>,
}

impl Drop for LiveBridge {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        let _ = fs::remove_file(&self.discovery_path);
    }
}

pub fn session_discovery_path() -> PathBuf {
    if let Some(custom) = std::env::var_os("PIXELPEN_LIVE_SESSION_FILE") {
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join("Library/Application Support"))
        .unwrap_or_else(std::env::temp_dir);
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("com.pixel-pen.studio").join("live-session.json")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_token() -> String {
    let mut out = String::with_capacity(64);
    for round in 0..4u64 {
        let state = RandomState::new();
        let mut hasher = state.build_hasher();
        hasher.write_u64(now_ms());
        hasher.write_u32(std::process::id());
        hasher.write_u64(round.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let word = hasher.finish();
        out.push_str(&format!("{word:016x}"));
    }
    out
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn read_file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(FileStamp {
        modified_ms,
        len: meta.len(),
    })
}

impl LiveBridge {
    /// Starts the localhost-only authenticated live bridge and external file watcher threads.
    pub fn start(app: AppHandle) -> Self {
        let snapshot = Arc::new(Mutex::new(LiveSessionSnapshot::default()));
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let watched: Arc<Mutex<HashMap<PathBuf, Option<FileStamp>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let req_counter = Arc::new(AtomicU64::new(1));
        let discovery_path = session_discovery_path();
        let mut bound_port = None;

        // 1. Start authenticated localhost HTTP bridge
        if let Ok(listener) = TcpListener::bind("127.0.0.1:0") {
            let _ = listener.set_nonblocking(true);
            if let Ok(local_addr) = listener.local_addr() {
                bound_port = Some(local_addr.port());
                let token = generate_token();
                let discovery = SessionDiscovery {
                    pid: std::process::id(),
                    port: local_addr.port(),
                    token: token.clone(),
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    started_at_ms: now_ms(),
                };
                if let Some(parent) = discovery_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if let Ok(bytes) = serde_json::to_vec_pretty(&discovery) {
                    let _ = fs::write(&discovery_path, bytes);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(
                            &discovery_path,
                            fs::Permissions::from_mode(0o600),
                        );
                    }
                }

                let app_http = app.clone();
                let snap_http = Arc::clone(&snapshot);
                let pending_http = Arc::clone(&pending);
                let shutdown_http = Arc::clone(&shutdown);
                let counter_http = Arc::clone(&req_counter);

                thread::spawn(move || {
                    while !shutdown_http.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((stream, _)) => {
                                let app_c = app_http.clone();
                                let snap_c = Arc::clone(&snap_http);
                                let pending_c = Arc::clone(&pending_http);
                                let counter_c = Arc::clone(&counter_http);
                                let token_c = token.clone();
                                thread::spawn(move || {
                                    handle_http_client(
                                        stream, &token_c, &app_c, &snap_c, &pending_c, &counter_c,
                                    );
                                });
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(60));
                            }
                            Err(_) => {
                                thread::sleep(Duration::from_millis(120));
                            }
                        }
                    }
                });
            }
        }

        // 2. Start safe external `.pxp` disk change watcher
        let app_watch = app;
        let watched_bg = Arc::clone(&watched);
        let shutdown_bg = Arc::clone(&shutdown);
        thread::spawn(move || {
            while !shutdown_bg.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(1200));
                let mut changed = Vec::new();
                if let Ok(mut guard) = watched_bg.lock() {
                    for (path, stamp) in guard.iter_mut() {
                        let current = read_file_stamp(path);
                        if current.is_some() && current != *stamp {
                            let prev_was_known = stamp.is_some();
                            *stamp = current;
                            if prev_was_known {
                                changed.push((
                                    path.to_string_lossy().into_owned(),
                                    current.map(|s| s.modified_ms).unwrap_or_else(now_ms),
                                ));
                            }
                        }
                    }
                }
                for (path, modified_ms) in changed {
                    let _ = app_watch.emit(
                        "pixelpen://external-file-changed",
                        ExternalFileChangedPayload { path, modified_ms },
                    );
                }
            }
        });

        Self {
            snapshot,
            pending,
            watched,
            shutdown,
            discovery_path,
            port: bound_port,
        }
    }
}

fn handle_http_client(
    stream: TcpStream,
    expected_token: &str,
    app: &AppHandle,
    snapshot: &Arc<Mutex<LiveSessionSnapshot>>,
    pending: &Arc<Mutex<HashMap<String, PendingOpEntry>>>,
    counter: &Arc<AtomicU64>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut writer = stream;

    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        write_http_json(&mut writer, 400, &json!({"ok": false, "error": "Bad request"}));
        return;
    }
    let (method, path) = (parts[0], parts[1]);

    let mut content_length = 0usize;
    let mut auth_header = String::new();
    let mut has_origin = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            } else if key == "authorization" {
                auth_header = val.to_string();
            } else if key == "origin" {
                has_origin = true;
            }
        }
    }

    // Block browser cross-origin / DNS-rebinding attempts unconditionally.
    if has_origin {
        write_http_json(&mut writer, 403, &json!({"ok": false, "error": "Origin header rejected"}));
        return;
    }
    let supplied_token = auth_header.strip_prefix("Bearer ").unwrap_or("");
    if !constant_time_eq(supplied_token, expected_token) {
        write_http_json(&mut writer, 401, &json!({"ok": false, "error": "Unauthorized"}));
        return;
    }
    if content_length > MAX_HTTP_BODY {
        write_http_json(&mut writer, 413, &json!({"ok": false, "error": "Request body too large"}));
        return;
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        write_http_json(&mut writer, 400, &json!({"ok": false, "error": "Truncated request body"}));
        return;
    }

    match (method, path) {
        ("GET", "/status") => {
            let snap = snapshot
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            write_http_json(
                &mut writer,
                200,
                &json!({
                    "ok": true,
                    "pid": std::process::id(),
                    "version": env!("CARGO_PKG_VERSION"),
                    "session": snap
                }),
            );
        }
        ("POST", "/apply-ops") => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct LiveApplyBody {
                #[serde(default)]
                path: Option<String>,
                #[serde(default)]
                tab_id: Option<String>,
                ops: Vec<AgentOp>,
                #[serde(default)]
                dry_run: bool,
                #[serde(default)]
                label: Option<String>,
            }
            let parsed: LiveApplyBody = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(err) => {
                    write_http_json(
                        &mut writer,
                        400,
                        &json!({"ok": false, "error": format!("Invalid apply-ops JSON: {err}")}),
                    );
                    return;
                }
            };
            let request_id = format!(
                "req-{}-{}",
                std::process::id(),
                counter.fetch_add(1, Ordering::Relaxed)
            );
            let (tx, rx) = mpsc::channel();
            if let Ok(mut guard) = pending.lock() {
                guard.insert(
                    request_id.clone(),
                    PendingOpEntry {
                        ops: parsed.ops,
                        dry_run: parsed.dry_run,
                        tx,
                    },
                );
            }
            let emit_result = app.emit(
                "pixelpen://agent-op-request",
                AgentOpRequestPayload {
                    request_id: request_id.clone(),
                    path: parsed.path,
                    tab_id: parsed.tab_id,
                    dry_run: parsed.dry_run,
                    label: parsed.label,
                },
            );
            if let Err(err) = emit_result {
                if let Ok(mut guard) = pending.lock() {
                    guard.remove(&request_id);
                }
                write_http_json(
                    &mut writer,
                    500,
                    &json!({"ok": false, "error": format!("Failed to reach GUI window: {err}")}),
                );
                return;
            }
            match rx.recv_timeout(Duration::from_secs(LIVE_OP_TIMEOUT_SECS)) {
                Ok(Ok(report)) => {
                    write_http_json(&mut writer, 200, &json!({"ok": true, "report": report}));
                }
                Ok(Err(error)) => {
                    write_http_json(&mut writer, 400, &json!({"ok": false, "error": error}));
                }
                Err(_) => {
                    if let Ok(mut guard) = pending.lock() {
                        guard.remove(&request_id);
                    }
                    write_http_json(
                        &mut writer,
                        504,
                        &json!({"ok": false, "error": "GUI window did not respond in time"}),
                    );
                }
            }
        }
        _ => {
            write_http_json(&mut writer, 404, &json!({"ok": false, "error": "Unknown endpoint"}));
        }
    }
}

fn write_http_json(writer: &mut impl Write, status: u16, value: &Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    };
    let payload = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = writer.write_all(header.as_bytes());
    let _ = writer.write_all(&payload);
    let _ = writer.flush();
}

// ---------------------------------------------------------------------------
// Tauri Commands invoked by the Frontend GUI
// ---------------------------------------------------------------------------

const EMBEDDED_SKILL_MD: &str = include_str!("../../plugins/agent-skill/SKILL.md");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConnectInfo {
    pub executable_path: String,
    pub live_bridge_active: bool,
    pub live_bridge_port: Option<u16>,
    pub session_file_path: String,
    pub version: String,
    pub platform: String,
    pub skill_markdown: String,
}

#[tauri::command]
pub(crate) fn agent_connect_info(bridge: State<'_, LiveBridge>) -> AgentConnectInfo {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "PixelPen".into());
    AgentConnectInfo {
        executable_path: exe,
        live_bridge_active: bridge.port.is_some(),
        live_bridge_port: bridge.port,
        session_file_path: bridge.discovery_path.to_string_lossy().into_owned(),
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        skill_markdown: EMBEDDED_SKILL_MD.into(),
    }
}

#[tauri::command]
pub(crate) fn export_skill_file(path: PathBuf) -> Result<String, String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        return Err("Skill 文件须以 .md 结尾。".into());
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, EMBEDDED_SKILL_MD).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn update_live_session_state(
    bridge: State<'_, LiveBridge>,
    active_tab_id: Option<String>,
    tabs: Vec<LiveTabSummary>,
) {
    if let Ok(mut guard) = bridge.snapshot.lock() {
        *guard = LiveSessionSnapshot {
            active_tab_id,
            tabs,
            updated_at_ms: now_ms(),
        };
    }
}

#[tauri::command]
pub(crate) fn watch_open_paths(bridge: State<'_, LiveBridge>, paths: Vec<String>) {
    if let Ok(mut guard) = bridge.watched.lock() {
        let next_set: HashMap<PathBuf, Option<FileStamp>> = paths
            .into_iter()
            .filter(|p| !p.trim().is_empty())
            .map(|p| {
                let pb = PathBuf::from(p);
                let existing = guard
                    .get(&pb)
                    .copied()
                    .unwrap_or_else(|| read_file_stamp(&pb));
                (pb, existing)
            })
            .collect();
        *guard = next_set;
    }
}

#[tauri::command]
pub(crate) fn mark_self_saved_path(bridge: State<'_, LiveBridge>, path: String) {
    let pb = PathBuf::from(path);
    let stamp = read_file_stamp(&pb);
    if let Ok(mut guard) = bridge.watched.lock() {
        guard.insert(pb, stamp);
    }
}

#[tauri::command]
pub(crate) fn reject_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    error: String,
) {
    if let Ok(mut guard) = bridge.pending.lock() {
        if let Some(entry) = guard.remove(&request_id) {
            let _ = entry.tx.send(Err(error));
        }
    }
}

/// Receives the live tab's `PXP1` binary packet from the frontend (with header `X-Request-Id`
/// passed inside the packet's `destination` field), executes the queued `AgentOp` batch in Rust,
/// replies to the waiting MCP/HTTP agent, and returns the updated `PXP1` packet to the frontend
/// so the GUI can push a single undoable HistoryStack entry (`Ctrl+Z`).
#[tauri::command]
pub(crate) async fn complete_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, String> {
    let bytes = copy_request_body(request)?;
    let (decoded, req_id_opt) = decode_project_packet(&bytes).map_err(|e| e.to_string())?;
    let request_id = req_id_opt.ok_or("缺少实时桥接请求 ID。")?;
    let entry = bridge
        .pending
        .lock()
        .map_err(|_| "实时桥接状态锁异常。")?
        .remove(&request_id)
        .ok_or("找不到对应的实时代理操作请求（可能已超时）。")?;

    let mut project = decoded.into_owned();
    match agent_ops::apply_ops(&mut project, &entry.ops, entry.dry_run) {
        Ok(report) => {
            let _ = entry.tx.send(Ok(report));
            project_response(&project).map_err(|e| e.to_string())
        }
        Err(err) => {
            let msg = err.to_string();
            let _ = entry.tx.send(Err(msg.clone()));
            Err(msg)
        }
    }
}

// ---------------------------------------------------------------------------
// Local Client Helpers used by `--mcp` (or external tools) to talk to the running GUI
// ---------------------------------------------------------------------------

pub fn read_discovery() -> Option<SessionDiscovery> {
    let raw = fs::read(session_discovery_path()).ok()?;
    serde_json::from_slice(&raw).ok()
}

pub fn client_get_status() -> FileResult<Value> {
    let disc = read_discovery().ok_or("未检测到运行中的 PixelPen 桌面窗口（live-session.json 不存在）。")?;
    http_request(&disc, "GET", "/status", None)
}

pub fn client_apply_ops(
    path: Option<String>,
    tab_id: Option<String>,
    ops: &[AgentOp],
    dry_run: bool,
    label: Option<String>,
) -> FileResult<Value> {
    let disc = read_discovery().ok_or("未检测到运行中的 PixelPen 桌面窗口。")?;
    let payload = serde_json::to_vec(&json!({
        "path": path,
        "tabId": tab_id,
        "ops": ops,
        "dryRun": dry_run,
        "label": label
    }))?;
    http_request(&disc, "POST", "/apply-ops", Some(&payload))
}

fn http_request(
    disc: &SessionDiscovery,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
) -> FileResult<Value> {
    let mut stream = TcpStream::connect(("127.0.0.1", disc.port))
        .map_err(|e| format!("无法连接到运行中的 PixelPen 窗口（端口 {}）：{e}", disc.port))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(LIVE_OP_TIMEOUT_SECS + 3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let body_bytes = body.unwrap_or(&[]);
    let header = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        disc.port,
        disc.token,
        body_bytes.len()
    );
    stream.write_all(header.as_bytes())?;
    if !body_bytes.is_empty() {
        stream.write_all(body_bytes)?;
    }
    stream.flush()?;

    let mut response = Vec::new();
    stream.take((MAX_HTTP_BODY + 8192) as u64).read_to_end(&mut response)?;
    let split = response
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("来自 PixelPen 实时桥接的响应格式无效。")?;
    let body_slice = &response[split + 4..];
    let parsed: Value = serde_json::from_slice(body_slice)?;
    if parsed.get("ok") == Some(&Value::Bool(false)) {
        let msg = parsed["error"]
            .as_str()
            .unwrap_or("实时桥接请求失败。");
        return Err(msg.into());
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_generation_and_constant_time_compare_work() {
        let a = generate_token();
        let b = generate_token();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert!(constant_time_eq(&a, &a));
        assert!(!constant_time_eq(&a, &b));
    }
}
