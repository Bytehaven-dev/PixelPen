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
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Emitter, State};

use crate::agent_ops::{self, AgentOp};
use crate::agent_preview::{self, PixelRegion, PreviewOptions};
use crate::lint;
use crate::project_io::{
    copy_request_body, decode_project_packet, encode_project_packet, file_time_ns, project_response,
    unpack_agent_snapshot, FileResult,
};

mod delta;
pub(crate) mod stream;

const MAX_HTTP_BODY: usize = 16 * 1024 * 1024;
const LIVE_OP_TIMEOUT_SECS: u64 = 12;
const MAX_DRAW_MS: u32 = 12_000;

fn edit_timeout_secs(endpoint: &str) -> u64 {
    if matches!(endpoint, "/apply-ops" | "/apply-ops-checked") {
        LIVE_OP_TIMEOUT_SECS + u64::from(MAX_DRAW_MS / 1000)
    } else {
        LIVE_OP_TIMEOUT_SECS
    }
}

// Keep the original deadline for accepting new edits. A stream finish may
// already have committed and still be flushing the project or recovery file.
// Leave a separate bounded window for that acknowledgement on both sockets.
fn reply_timeout_secs(endpoint: &str) -> u64 {
    let grace = if endpoint == "/stream" { LIVE_OP_TIMEOUT_SECS } else { 0 };
    edit_timeout_secs(endpoint) + grace
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDrawing {
    pub started_at_ms: u64,
    pub mode: String,
    pub duration_ms: Option<u32>,
    pub label: String,
    pub op_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_op_count: Option<u32>,
    pub percent: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTabSummary {
    pub id: String,
    pub name: String,
    pub tab_title: String,
    pub path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub layer_count: usize,
    pub active_frame: usize,
    pub active_layer: usize,
    pub dirty: bool,
    pub revision: u64,
    pub active_layer_id: String,
    pub drawing: Option<LiveDrawing>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionSnapshot {
    pub active_tab_id: Option<String>,
    pub agent_tab_id: Option<String>,
    pub tabs: Vec<LiveTabSummary>,
    pub updated_at_ms: u64,
    pub read_only: bool,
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
    read_only: bool,
    expected_revision: Option<u64>,
    label: Option<String>,
    duration_ms: Option<u32>,
    expires_at_ms: u64,
    stream_id: Option<String>,
    step: Option<stream::Step>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalFileChangedPayload {
    path: String,
    modified_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveRequest {
    stream_id: Option<String>,
    path: Option<String>,
    tab_id: Option<String>,
    expected_revision: Option<u64>,
    #[serde(flatten)]
    options: serde_json::Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectArgs {
    #[serde(default)]
    deep: bool,
    ascii_frame: Option<usize>,
    region: Option<PixelRegion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyArgs {
    ops: Vec<AgentOp>,
    #[serde(default)]
    dry_run: bool,
    label: Option<String>,
    duration_ms: Option<u32>,
}

enum LiveAction {
    Inspect(InspectArgs),
    Preview(PreviewOptions, Vec<AgentOp>),
    Apply(ApplyArgs),
    Stream(stream::Args),
}

fn parse_request(endpoint: &str, body: &[u8]) -> FileResult<(LiveRequest, LiveAction)> {
    let mut target: LiveRequest = serde_json::from_slice(body)?;
    if target.tab_id.as_ref().is_some_and(|s| s.trim().is_empty())
        || target.path.as_ref().is_some_and(|s| s.trim().is_empty())
    {
        return Err("tabId 和 path 不能是空字符串。".into());
    }
    if target.expected_revision.is_some() && target.tab_id.is_none() {
        return Err("expectedRevision 必须同时指定 tabId，请先调用 pixelpen_live_inspect。".into());
    }
    if let Some(id) = &target.stream_id {
        if !matches!(endpoint, "/stream" | "/preview" | "/inspect") || target.tab_id.is_none() || id.trim().is_empty() {
            return Err("streamId requires a tabId and a stream, preview or inspect request.".into());
        }
    }
    let mut args = std::mem::take(&mut target.options);
    let action = match endpoint {
        "/stream" => LiveAction::Stream(stream::parse(Value::Object(args), target.stream_id.is_some())?),
        "/inspect" => LiveAction::Inspect(serde_json::from_value(Value::Object(args))?),
        "/preview" => {
            let ops = args.remove("ops").map(serde_json::from_value).transpose()?.unwrap_or_default();
            LiveAction::Preview(serde_json::from_value(Value::Object(args))?, ops)
        }
        "/apply-ops" | "/apply-ops-checked" => {
            let apply: ApplyArgs = serde_json::from_value(Value::Object(args))?;
            if apply.duration_ms.is_some_and(|d| d > MAX_DRAW_MS) {
                return Err("durationMs 必须在 0..12000 范围内。".into());
            }
            if apply.ops.is_empty() {
                return Err("ops 数组不能为空。".into());
            }
            LiveAction::Apply(apply)
        }
        _ => return Err("Unknown live operation".into()),
    };
    Ok((target, action))
}

struct PendingOpEntry {
    action: Option<LiveAction>,
    deadline: Instant,
    awaiting_commit: Option<Value>,
    tx: mpsc::Sender<Result<Value, String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    modified_ns: i128,
    len: u64,
}

#[derive(Clone, Copy)]
struct WatchedFile {
    stamp: Option<FileStamp>,
    missing_once: bool,
}

impl WatchedFile {
    fn new(path: &Path) -> Self {
        let stamp = read_file_stamp(path);
        Self { stamp, missing_once: stamp.is_none() }
    }

    fn observe(&mut self, current: Option<FileStamp>) -> bool {
        // Replacement by another editor may briefly remove the old name.
        // Report a sustained disappearance once, then watch for its return.
        if current.is_none() && self.stamp.is_some() && !self.missing_once {
            self.missing_once = true;
            return false;
        }
        let changed = current != self.stamp || (self.missing_once && current.is_none());
        self.stamp = current;
        self.missing_once = false;
        changed
    }
}

pub struct LiveBridge {
    snapshot: Arc<Mutex<LiveSessionSnapshot>>,
    pending: Arc<Mutex<HashMap<String, PendingOpEntry>>>,
    watched: Arc<Mutex<HashMap<PathBuf, WatchedFile>>>,
    shutdown: Arc<AtomicBool>,
    discovery_path: PathBuf,
    discovery: Option<SessionDiscovery>,
}

impl Drop for LiveBridge {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        // Wake the blocking listener. There is no polling delay between pen strokes.
        if let Some(disc) = &self.discovery {
            let _ = TcpStream::connect(("127.0.0.1", disc.port));
        }
        // A later window may already own the shared discovery file.
        if read_discovery().is_some_and(|disc| disc.pid == std::process::id()) {
            let _ = fs::remove_file(&self.discovery_path);
        }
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
    let modified_ns = meta.modified().map(file_time_ns).unwrap_or(0);
    Some(FileStamp {
        modified_ns,
        len: meta.len(),
    })
}

impl LiveBridge {
    /// Starts the localhost-only authenticated live bridge and external file watcher threads.
    pub fn start(app: AppHandle) -> Self {
        let snapshot = Arc::new(Mutex::new(LiveSessionSnapshot::default()));
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let watched: Arc<Mutex<HashMap<PathBuf, WatchedFile>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let req_counter = Arc::new(AtomicU64::new(1));
        let discovery_path = session_discovery_path();
        let mut local_session = None;

        // 1. Start authenticated localhost HTTP bridge
        if let Ok(listener) = TcpListener::bind("127.0.0.1:0") {
            if let Ok(local_addr) = listener.local_addr() {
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

                local_session = Some(discovery);
                let app_http = app.clone();
                let snap_http = Arc::clone(&snapshot);
                let pending_http = Arc::clone(&pending);
                let shutdown_http = Arc::clone(&shutdown);
                let counter_http = Arc::clone(&req_counter);

                thread::spawn(move || {
                    while !shutdown_http.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((stream, _)) => {
                                if shutdown_http.load(Ordering::Relaxed) { break; }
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
                    for (path, watch) in guard.iter_mut() {
                        let current = read_file_stamp(path);
                        if watch.observe(current) {
                            changed.push((
                                path.to_string_lossy().into_owned(),
                                current.map(|s| (s.modified_ns.max(0) / 1_000_000) as u64).unwrap_or_else(now_ms),
                            ));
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
            discovery: local_session,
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
            let mut snap = snapshot
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let now = now_ms();
            for job in snap.tabs.iter_mut().filter_map(|tab| tab.drawing.as_mut()) {
                if let Some(duration) = job.duration_ms {
                    let elapsed = now.saturating_sub(job.started_at_ms);
                    job.percent = Some((elapsed.saturating_mul(100) / u64::from(duration.max(1))).min(99) as u32);
                }
            }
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
        ("POST", "/apply-ops" | "/apply-ops-checked" | "/inspect" | "/preview" | "/stream") => {
            let (parsed, action) = match parse_request(path, &body) {
                Ok(v) => v,
                Err(err) => {
                    write_http_json(&mut writer, 400, &json!({"ok": false, "error": err.to_string()}));
                    return;
                }
            };
            let (read_only, label, duration_ms, step) = match &action {
                LiveAction::Apply(args) => (args.dry_run, args.label.clone(), args.duration_ms, None),
                LiveAction::Stream(args) => (false, args.label.clone(), None, Some(args.step())),
                _ => (true, None, None, None),
            };
            let timeout = edit_timeout_secs(path);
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
                        action: Some(action),
                        deadline: Instant::now() + Duration::from_secs(timeout),
                        awaiting_commit: None,
                        tx,
                    },
                );
            }
            let emit_result = app.emit(
                "pixelpen://agent-op-request",
                AgentOpRequestPayload {
                    request_id: request_id.clone(),
                    path: parsed.path,
                    stream_id: parsed.stream_id,
                    step,
                    tab_id: parsed.tab_id,
                    read_only,
                    expected_revision: parsed.expected_revision,
                    duration_ms,
                    expires_at_ms: now_ms() + timeout * 1000,
                    label,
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
            match rx.recv_timeout(Duration::from_secs(reply_timeout_secs(path))) {
                Ok(Ok(report)) => {
                    write_http_json(&mut writer, 200, &report);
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
                        &json!({"ok": false, "error": "GUI timeout. Inspect the tab revision before retrying any write."}),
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
        live_bridge_active: bridge.discovery.is_some(),
        live_bridge_port: bridge.discovery.as_ref().map(|disc| disc.port),
        session_file_path: bridge.discovery_path.to_string_lossy().into_owned(),
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        skill_markdown: crate::art_guide::SKILL.into(),
    }
}

/// Run the bundled example through this window's normal authenticated live endpoint.
/// The frontend creates a new unsaved tab first. Never route a demo by focus.
#[tauri::command]
pub(crate) async fn agent_drawing_demo(
    bridge: State<'_, LiveBridge>,
    tab_id: String,
    label: String,
) -> Result<(), String> {
    let disc = bridge.discovery.clone().ok_or("Live bridge unavailable")?;
    crate::project_io::run_file(move || {
        let demo: Value = serde_json::from_str(include_str!("../../examples/live-drawing.json"))?;
        let mut client = stream::Client::begin(&disc, json!({
            "tabId":tab_id, "expectedRevision":0, "label":label
        }))?;
        let mut draw = || -> FileResult<()> {
            for op in demo["ops"].as_array().ok_or("Missing demo operations")? {
                // Only the example simulates a producer. Real streams are never paced.
                if let Some(rows) = op["rows"].as_array() {
                    for (index, row) in rows.iter().enumerate() {
                        let mut line = op.clone();
                        line["rows"] = json!([row]);
                        line["y"] = json!(op["y"].as_i64().unwrap_or_default() + index as i64);
                        client.append(line)?;
                        thread::sleep(Duration::from_millis(125));
                    }
                } else {
                    client.append(op.clone())?;
                    thread::sleep(Duration::from_millis(230));
                }
            }
            client.finish()?;
            Ok(())
        };
        let result = draw();
        // A failed demo is an interruption, not a request to discard accepted strokes.
        if result.is_err() { let _ = client.interrupt(); }
        result
    }).await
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
    fs::write(&path, crate::art_guide::SKILL).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn update_live_session_state(
    bridge: State<'_, LiveBridge>,
    active_tab_id: Option<String>,
    agent_tab_id: Option<String>,
    tabs: Vec<LiveTabSummary>,
    read_only: bool,
) {
    if let Ok(mut guard) = bridge.snapshot.lock() {
        *guard = LiveSessionSnapshot {
            active_tab_id,
            agent_tab_id,
            tabs,
            updated_at_ms: now_ms(),
            read_only,
        };
    }
}

#[tauri::command]
pub(crate) fn watch_open_paths(bridge: State<'_, LiveBridge>, paths: Vec<String>) {
    if let Ok(mut guard) = bridge.watched.lock() {
        let next_set: HashMap<PathBuf, WatchedFile> = paths
            .into_iter()
            .filter(|p| !p.trim().is_empty())
            .map(|p| {
                let pb = PathBuf::from(p);
                let existing = guard
                    .get(&pb)
                    .copied()
                    .unwrap_or_else(|| WatchedFile::new(&pb));
                (pb, existing)
            })
            .collect();
        *guard = next_set;
    }
}

#[tauri::command]
pub(crate) fn mark_self_saved_path(bridge: State<'_, LiveBridge>, path: String) {
    let pb = PathBuf::from(path);
    let stamp = WatchedFile::new(&pb);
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotInfo {
    request_id: String,
    tab_id: String,
    revision: u64,
    path: Option<PathBuf>,
    animate: bool,
    #[serde(default)]
    stream_delta: bool,
}

/// Reads use the committed in-memory document, or a particular draft when streamId is provided.
/// Writes remain pending until the editor has accepted the undoable change.
#[tauri::command]
pub(crate) async fn complete_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, String> {
    let bytes = unpack_agent_snapshot(copy_request_body(request)?).map_err(|e| e.to_string())?;
    let (decoded, header) = decode_project_packet(&bytes).map_err(|e| e.to_string())?;
    let snapshot: SnapshotInfo = serde_json::from_str(&header.ok_or("缺少画布快照信息。")?)
        .map_err(|e| e.to_string())?;
    let id = snapshot.request_id;
    let lock = || bridge.pending.lock().map_err(|_| "实时桥接状态锁异常。");
    let expired = "找不到对应的实时代理操作请求（可能已超时）。";
    let (action, deadline) = lock()?.get_mut(&id)
        .and_then(|entry| Some((entry.action.take()?, entry.deadline))).ok_or(expired)?;
    if Instant::now() >= deadline {
        return Err("EXPIRED: Agent request timed out.".into());
    }
    // Only stream::parse's raster-only operations can use the compact reply.
    let (project, original) = if snapshot.stream_delta && matches!(action, LiveAction::Stream(_)) {
        let cels = decoded.cel_store.clone();
        (decoded.into_owned(), Some(cels))
    } else {
        let project = decoded.into_owned();
        drop(bytes);
        (project, None)
    };
    let result: FileResult<(Value, Option<Response>)> = (|| {
        let mut reply = json!({"ok": true, "tabId": snapshot.tab_id, "revision": snapshot.revision});
        match action {
            LiveAction::Inspect(args) => {
                reply["project"] = lint::inspect_project(&project, snapshot.path.as_deref(),
                    args.deep, args.ascii_frame, args.region.as_ref())?;
            }
            LiveAction::Preview(options, ops) => {
                let (image, report) = agent_preview::preview_plan_with_trace(
                    &project, &options, &ops, agent_ops::StrokeTrace::default().until(deadline),
                )?;
                if image.png_bytes.len() > 11 * 1024 * 1024 {
                    return Err("预览 PNG 过大，请减小 scale 或仅预览单帧。".into());
                }
                reply["width"] = json!(image.width);
                reply["height"] = json!(image.height);
                reply["frames"] = json!(image.frames);
                reply["scale"] = json!(image.scale);
                reply["view"] = json!(options.view);
                reply["pngBase64"] = json!(image.png_base64());
                reply["report"] = json!(report);
            }
            LiveAction::Stream(args) => {
                let mut tip = agent_ops::StrokeTrace::tip_only().until(deadline);
                let (candidate, _) = agent_ops::plan_with_strokes(project, &args.ops, &mut tip)?;
                let cursor = tip.packet_metadata();
                let packet = match original {
                    Some(base) => delta::encode(&base, &candidate, cursor.as_deref())?,
                    None => encode_project_packet(&candidate, cursor.as_deref())?,
                };
                return Ok((reply, Some(Response::new(packet))));
            }
            LiveAction::Apply(args) => {
                let mut trace = agent_ops::StrokeTrace::new(
                    snapshot.animate && !args.dry_run && args.duration_ms != Some(0),
                ).until(deadline);
                let (candidate, mut report) = agent_ops::plan_with_strokes(project, &args.ops, &mut trace)?;
                report.dry_run = args.dry_run;
                reply["report"] = json!(report);
                if !args.dry_run {
                    // Playback is transient IPC metadata. Never write it into a saved .pxp.
                    let packet = match trace.packet_metadata() {
                        Some(trace) => encode_project_packet(&candidate, Some(&trace))
                            .map(Response::new)
                            .or_else(|_| project_response(&candidate))?,
                        None => project_response(&candidate)?,
                    };
                    return Ok((reply, Some(packet)));
                }
                reply["changed"] = json!(false);
            }
        }
        if serde_json::to_vec(&reply)?.len() > MAX_HTTP_BODY {
            return Err("返回结果过大，请缩小请求范围。".into());
        }
        Ok((reply, None))
    })();
    let mut pending = lock()?;
    match result {
        Ok((reply, Some(packet))) => {
            pending.get_mut(&id).ok_or(expired)?.awaiting_commit = Some(reply);
            Ok(packet)
        }
        result => {
            let entry = pending.remove(&id).ok_or(expired)?;
            let _ = entry.tx.send(result.map(|(reply, _)| reply).map_err(|e| e.to_string()));
            Ok(Response::new(Vec::new()))
        }
    }
}

/// Control messages don't serialize a project. For a drawing step the editor only
/// acknowledges after accepting the new draft and checking ownership a second time.
#[tauri::command]
pub(crate) fn confirm_agent_stream(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    reply: Value,
) -> Result<(), String> {
    let mut pending = bridge.pending.lock().map_err(|_| "实时桥接状态锁异常。")?;
    let entry = pending.remove(&request_id).ok_or("实时请求已过期。")?;
    entry.tx.send(Ok(reply)).map_err(|_| "实时请求已断开。".into())
}

#[tauri::command]
pub(crate) fn confirm_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    revision: u64,
    playback: String,
) -> Result<(), String> {
    let mut pending = bridge.pending.lock().map_err(|_| "实时桥接状态锁异常。")?;
    let entry = pending.remove(&request_id).ok_or("实时请求已过期。")?;
    let mut reply = entry.awaiting_commit.ok_or("没有等待确认的画布编辑。")?;
    reply["changed"] = json!(reply["revision"].as_u64() != Some(revision));
    reply["playback"] = json!(playback);
    reply["previousRevision"] = reply["revision"].take();
    reply["revision"] = json!(revision);
    entry.tx.send(Ok(reply)).map_err(|_| "实时请求已断开。".into())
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

pub fn client_request(endpoint: &str, args: &Value) -> FileResult<Value> {
    let disc = read_discovery().ok_or("未检测到运行中的 PixelPen 桌面窗口。")?;
    // Older desktops ignore unknown fields. Never send a guarded edit to their write endpoint.
    let endpoint = if endpoint == "/apply-ops" && (args.get("expectedRevision").is_some() || args.get("durationMs").is_some()) {
        "/apply-ops-checked"
    } else {
        endpoint
    };
    let payload = serde_json::to_vec(args)?;
    if payload.len() > MAX_HTTP_BODY {
        return Err("请求超过 16 MiB。".into());
    }
    http_request(&disc, "POST", endpoint, Some(&payload))
}

fn http_request(
    disc: &SessionDiscovery,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
) -> FileResult<Value> {
    // The caller and the running desktop can be different versions. Reject a
    // misspelled write scope here even when an older desktop would ignore it.
    if matches!(path, "/stream" | "/apply-ops" | "/apply-ops-checked") {
        parse_request(path, body.unwrap_or_default())?;
    }
    let mut stream = TcpStream::connect(("127.0.0.1", disc.port))
        .map_err(|e| format!("无法连接到运行中的 PixelPen 窗口（端口 {}）：{e}", disc.port))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(reply_timeout_secs(path) + 3)));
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
    fn stream_has_a_bounded_save_window_without_extending_edit_validity() {
        assert_eq!(edit_timeout_secs("/stream"), LIVE_OP_TIMEOUT_SECS);
        assert_eq!(reply_timeout_secs("/stream"), LIVE_OP_TIMEOUT_SECS * 2);
        for path in ["/inspect", "/preview", "/apply-ops", "/apply-ops-checked"] {
            assert_eq!(reply_timeout_secs(path), edit_timeout_secs(path));
        }
    }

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
