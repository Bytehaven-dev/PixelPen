use std::collections::hash_map::RandomState;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agent_ops::{self, AgentOp};
use crate::agent_preview::{self, PixelRegion, PreviewOptions};
use crate::lint;
use crate::project_io::{
    copy_request_body, decode_project_packet, encode_project_packet, file_time_ns, project_response,
    run_file, unpack_agent_snapshot, FileResult,
};
#[cfg(test)]
use crate::schema::Project;

mod cancellation;
mod create;
mod runtime;
pub(crate) use cancellation::WriteClients;
mod delta;
mod stream_cache;
pub(crate) mod stream;

const MAX_HTTP_BODY: usize = 16 * 1024 * 1024;
const LIVE_OP_TIMEOUT_SECS: u64 = 12;
const MAX_DRAW_MS: u32 = 12_000;
/// In-memory Agent audit ring capacity (the newest entries are kept).
const AGENT_AUDIT_CAPACITY: usize = 200;
/// `/status` exposes only the newest few audit lines.
const RECENT_AUDIT_LIMIT: usize = 10;

fn edit_timeout_secs(endpoint: &str) -> u64 {
    if matches!(endpoint, "/apply-ops" | "/apply-ops-checked") {
        LIVE_OP_TIMEOUT_SECS + u64::from(MAX_DRAW_MS / 1000)
    } else {
        LIVE_OP_TIMEOUT_SECS
    }
}

fn edit_budget_ms(endpoint: &str, approval_ms: Option<u64>, review: bool) -> u64 {
    let requested = approval_ms.unwrap_or(if review { 120_000 } else { 0 });
    (edit_timeout_secs(endpoint) * 1000).max(requested.min(180_000))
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brushes: Option<Value>,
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
    /// Set by the frontend for a tab the Agent must treat as read-only.
    #[serde(default)]
    pub agent_locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_scope: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brush_policy: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionSnapshot {
    #[serde(default)]
    pub review_mode: bool,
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

// The empty marker is unique to this bridge. Do not rewrite the shared
// discovery file (another window may have become the active bridge). An
// ordinary CLI/MCP file edit must not send a request to an unscoped desktop.
fn scope_marker(path: &Path, disc: &SessionDiscovery) -> PathBuf {
    path.with_extension(format!("scope-{}-{}-{}", disc.pid, disc.port, disc.started_at_ms))
}

fn publish_scope_marker(path: &Path, disc: &SessionDiscovery, enabled: bool) {
    let marker = scope_marker(path, disc);
    if enabled {
        let _ = fs::File::create_new(marker);
    } else {
        let _ = fs::remove_file(marker);
    }
}

/// One finished Agent request. `None` fields serialize as `null` on purpose.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuditEntry {
    pub at_ms: u64,
    pub tab_id: Option<String>,
    pub label: Option<String>,
    pub source: String,
    pub op_count: usize,
    pub result: String,
    pub revision: Option<u64>,
    pub error_code: Option<String>,
}

impl AgentAuditEntry {
    fn from_meta(
        at_ms: u64,
        meta: &AuditMeta,
        result: &str,
        tab_id: Option<String>,
        revision: Option<u64>,
        error_code: Option<String>,
    ) -> Self {
        Self {
            at_ms,
            tab_id: tab_id.or_else(|| meta.tab_id.clone()),
            label: meta.label.clone(),
            source: meta.source.to_string(),
            op_count: meta.op_count,
            result: result.to_string(),
            revision,
            error_code,
        }
    }

    fn ok(
        at_ms: u64,
        meta: &AuditMeta,
        tab_id: Option<String>,
        revision: Option<u64>,
    ) -> Self {
        Self::from_meta(at_ms, meta, "ok", tab_id, revision, None)
    }

    fn error(
        at_ms: u64,
        meta: &AuditMeta,
        tab_id: Option<String>,
        revision: Option<u64>,
        message: &str,
    ) -> Self {
        let (code, _) = crate::agent_errors::split_code(message);
        Self::from_meta(
            at_ms,
            meta,
            "error",
            tab_id,
            revision,
            Some(code.unwrap_or("ERROR").to_string()),
        )
    }
}

/// Bounded in-memory ring: `record` pushes the newest entry at the back.
struct AuditRing {
    runtime: runtime::Runtime,
    last_status_check: Option<StatusCheck>,
    entries: VecDeque<AgentAuditEntry>,
    /// Terminal GUI confirmation receipts keyed by requestId. GUI requests do
    /// not always carry an operationId, so the runtime receipt alone cannot
    /// make a late duplicate confirmation idempotent.
    confirmations: HashMap<String, Value>,
    confirmation_order: VecDeque<String>,
    capacity: usize,
}

impl AuditRing {
    fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            entries: VecDeque::with_capacity(capacity),
            runtime: runtime::Runtime::default(),
            last_status_check: None,
            confirmations: HashMap::new(),
            confirmation_order: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    fn record(&mut self, entry: AgentAuditEntry) {
        self.entries.push_back(entry);
        while self.entries.len() > self.capacity {
            self.entries.pop_front();
        }
    }

    /// Newest first, at most `limit` entries.
    fn recent(&self, limit: usize) -> Vec<AgentAuditEntry> {
        self.entries.iter().rev().take(limit).cloned().collect()
    }

    /// Reserve a requestId before applying its confirmation. Reserving while
    /// holding the pending and audit locks makes concurrent duplicate calls
    /// observe the same in-flight terminal state instead of racing removal.
    fn reserve_confirmation(&mut self, request_id: &str) -> bool {
        if self.confirmations.contains_key(request_id) {
            return false;
        }
        self.confirmations.insert(request_id.to_owned(), Value::Null);
        self.confirmation_order.push_back(request_id.to_owned());
        self.trim_confirmations();
        true
    }

    fn complete_confirmation(&mut self, request_id: &str, reply: &Value) {
        if self.confirmations.contains_key(request_id) {
            self.confirmations.insert(request_id.to_owned(), json!({ "ok": true, "reply": reply }));
        }
    }

    fn fail_confirmation(&mut self, request_id: &str, error: &str) {
        if self.confirmations.contains_key(request_id) {
            self.confirmations.insert(request_id.to_owned(), json!({ "ok": false, "error": error }));
        }
    }

    /// A null marker means another caller is still applying the terminal
    /// transition. Once it is complete, replay the same success or failure.
    fn confirmation_result(&self, request_id: &str) -> Option<Result<(), String>> {
        let value = self.confirmations.get(request_id)?;
        if value.is_null() || value["ok"] == true {
            Some(Ok(()))
        } else {
            Some(Err(value["error"].as_str().unwrap_or("实时请求已完成。").to_owned()))
        }
    }

    fn trim_confirmations(&mut self) {
        while self.confirmation_order.len() > self.capacity {
            if let Some(id) = self.confirmation_order.pop_front() {
                self.confirmations.remove(&id);
            }
        }
    }
}

#[track_caller]
fn live_lock<T>(lock: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>, &'static str> {
    match lock.lock() {
        Ok(guard) => Ok(guard),
        Err(poisoned) => {
            // The bridge stores live admission state, pending senders, audit
            // receipts and watched paths in these mutexes. Returning the
            // poison error makes the watcher and cancellation paths silently
            // skip their work, which can strand a request or lose its receipt.
            // Keep the value that was protected by the lock, clear the flag so
            // recovery is logged once, and let the normal state transition
            // enforce its own invariants.
            crate::diagnostics::record("live_bridge.lock_poisoned");
            let guard = poisoned.into_inner();
            lock.clear_poison();
            Ok(guard)
        }
    }
}

fn audit_record(audit: &Mutex<AuditRing>, entry: AgentAuditEntry) {
    if let Ok(mut ring) = live_lock(audit) {
        ring.record(entry);
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentOpRequestPayload {
    request_id: String,
    caller_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation_id: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    structural: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stop_stream: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    check_write: bool,
    path: Option<String>,
    tab_id: Option<String>,
    read_only: bool,
    expected_revision: Option<u64>,
    label: Option<String>,
    duration_ms: Option<u32>,
    expires_at_ms: u64,
    stream_id: Option<String>,
    step: Option<stream::Step>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    compare: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    open: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    create: Option<create::CreateArgs>,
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
    operation_id: Option<String>,
    approval_timeout_ms: Option<u64>,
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
#[serde(rename_all = "camelCase")]
struct CompareArgs {
    #[serde(default)]
    baseline_path: Option<String>,
    #[serde(flatten)]
    options: PreviewOptions,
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
    Compare(CompareArgs),
    Open,
    Create(create::CreateArgs),
    Apply(ApplyArgs),
    Stream(stream::Args),
}

fn parse_request(endpoint: &str, body: &[u8]) -> FileResult<(LiveRequest, LiveAction)> {
    let mut target: LiveRequest = serde_json::from_slice(body)?;
    if target.operation_id.is_some() || target.approval_timeout_ms.is_some() {
        if !matches!(endpoint, "/stream" | "/apply-ops" | "/apply-ops-checked" | "/create" | "/open") {
            return Err("operationId and approvalTimeoutMs require a live edit, creation or open request.".into());
        }
        if target.operation_id.as_deref().is_some_and(|id| !runtime::valid_id(id))
            || target.approval_timeout_ms.is_some_and(|ms| !(1..=180_000).contains(&ms))
        {
            return Err("Invalid operationId or approvalTimeoutMs.".into());
        }
    }
    if target.tab_id.as_ref().is_some_and(|s| s.trim().is_empty() || s.len()>256)
        || target.path.as_ref().is_some_and(|s| s.trim().is_empty())
    {
        return Err("tabId 和 path 不能为空，tabId 最长 256 字节。".into());
    }
    if target.expected_revision.is_some() && target.tab_id.is_none() {
        return Err("expectedRevision 必须同时指定 tabId，请先调用 pixelpen_live_inspect。".into());
    }
    if let Some(id) = &target.stream_id {
        if !matches!(endpoint, "/stream" | "/preview" | "/inspect" | "/compare") || target.tab_id.is_none() || id.trim().is_empty() || id.len()>256 {
            return Err("streamId requires a tabId and a stream, preview or inspect request.".into());
        }
    }
    let mut args = std::mem::take(&mut target.options);
    let action = match endpoint {
        "/stream" => {
            let step = stream::parse(Value::Object(args), target.stream_id.is_some())?;
            if step.collaborative_begin() && (target.tab_id.is_none() || target.expected_revision.is_none()) {
                return Err(crate::project_io::Kind::InvalidArgs.error(
                    "A brush plan requires an explicit tabId and expectedRevision.",
                ));
            }
            LiveAction::Stream(step)
        }
        "/inspect" => LiveAction::Inspect(serde_json::from_value(Value::Object(args))?),
        "/preview" => {
            let ops = args.remove("ops").map(serde_json::from_value).transpose()?.unwrap_or_default();
            LiveAction::Preview(serde_json::from_value(Value::Object(args))?, ops)
        }
        "/compare" => LiveAction::Compare(serde_json::from_value(Value::Object(args))?),
        "/create" => {
            if target.path.is_some() || target.tab_id.is_some() || target.expected_revision.is_some() {
                return Err("INVALID_ARGS: live_create creates an unsaved tab. Do not pass a path, tabId or revision.".into());
            }
            let spec: create::CreateArgs = serde_json::from_value(Value::Object(args))?;
            LiveAction::Create(spec.validate()?)
        }
        "/open" => {
            let path = target
                .path
                .clone()
                .filter(|p| !p.trim().is_empty())
                .ok_or("INVALID_ARGS: open 需要 path（要打开的 .pxp 文件路径）。")?;
            if target.tab_id.is_some() || target.expected_revision.is_some() {
                return Err("INVALID_ARGS: open 不接受 tabId 或 expectedRevision。".into());
            }
            if !args.is_empty() {
                return Err("INVALID_ARGS: open 仅接受 path。".into());
            }
            if !path.to_ascii_lowercase().ends_with(".pxp") {
                return Err("INVALID_ARGS: live_open 仅支持 .pxp 工程文件。".into());
            }
            // Resolve in the desktop's working directory for both the path
            // displayed during approval and the path handed to the editor.
            if !Path::new(&path).is_file() {
                return Err(format!("NOT_FOUND: 找不到工程文件：{path}").into());
            }
            let resolved = crate::project_io::project_path(Path::new(&path))?;
            if !crate::project_io::has_extension(&resolved, crate::schema::PROJECT_EXTENSION) {
                return Err("INVALID_ARGS: live_open requires a .pxp project.".into());
            }
            target.path = Some(resolved.to_str().ok_or("INVALID_ARGS: Invalid project path.")?.to_owned());
            LiveAction::Open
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

/// True when the request may change document/project state. Read-only requests
/// (`/inspect`, `/preview`, `/compare`, `/open`, dry-run `/apply-ops`, and the
/// stream control messages cancel/interrupt/heartbeat) are always allowed.
fn is_write_action(action: &LiveAction) -> bool {
    match action {
        LiveAction::Create(_) => true,
        LiveAction::Apply(args) => !args.dry_run,
        LiveAction::Stream(args) => args.is_write(),
        LiveAction::Inspect(_)
        | LiveAction::Preview(..)
        | LiveAction::Compare(_)
        | LiveAction::Open => false,
    }
}

/// Rust-side session and per-tab guard. The explicit `tabId` wins; without one,
/// a path-only request is left to the frontend (which can match a precise tab
/// by path), while a request without a target resolves `agentTabId` first and
/// then the active tab from the snapshot.
fn read_only_violation(
    action: &LiveAction,
    request: &LiveRequest,
    snapshot: &LiveSessionSnapshot,
) -> Option<String> {
    if !is_write_action(action) {
        return None;
    }
    if snapshot.read_only {
        return Some("READ_ONLY: 本次会话只读，Agent 不能修改工程。".into());
    }
    if matches!(action, LiveAction::Create(_)) {
        return None; // A separate new tab does not edit the assigned or active tab.
    }
    let target = match request.tab_id.as_deref() {
        Some(id) => id.to_string(),
        None if request.path.is_some() => return None,
        None => snapshot
            .agent_tab_id
            .clone()
            .or_else(|| snapshot.active_tab_id.clone())?,
    };
    let locked = snapshot
        .tabs
        .iter()
        .any(|tab| tab.id == target && tab.agent_locked);
    locked.then(|| format!("READ_ONLY: 标签 {target} 已被锁定为只读，Agent 不能修改它。"))
}

/// Audit metadata captured when an Agent write request is accepted. The final
/// audit line is recorded when the request's result is known.
#[derive(Debug, Clone)]
struct AuditMeta {
    source: &'static str,
    tab_id: Option<String>,
    label: Option<String>,
    op_count: usize,
}

impl AuditMeta {
    /// Only `stream` / `apply` / `open` / `create` / `compare` are audited; `/inspect` and
    /// `/preview` stay read-only and unaudited.
    fn from_action(action: &LiveAction, tab_id: Option<String>) -> Option<Self> {
        let meta = match action {
            LiveAction::Stream(args) => AuditMeta {
                source: "stream",
                tab_id,
                label: args.label.clone(),
                op_count: args.ops.len(),
            },
            LiveAction::Apply(args) => AuditMeta {
                source: "apply",
                tab_id,
                label: args.label.clone(),
                op_count: args.ops.len(),
            },
            LiveAction::Open | LiveAction::Create(_) => AuditMeta {
                source: if matches!(action, LiveAction::Open) { "open" } else { "create" },
                tab_id,
                label: None,
                op_count: 0,
            },
            LiveAction::Compare(_) => AuditMeta {
                source: "compare",
                tab_id,
                label: None,
                op_count: 0,
            },
            LiveAction::Inspect(_) | LiveAction::Preview(..) => return None,
        };
        Some(meta)
    }
}

struct PendingOpEntry {
    action: Option<LiveAction>,
    deadline: Instant,
    awaiting_commit: Option<Value>,
    /// A single immutable project backs recovery, optional full IPC retry and
    /// cache promotion. Staging never consumes the unconfirmed candidate.
    draft_candidate: Option<stream_cache::DraftCandidate>,
    tx: mpsc::Sender<Result<Value, String>>,
    /// `None` for read-only requests that are not part of the audit log.
    meta: Option<AuditMeta>,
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
    audit: Arc<Mutex<AuditRing>>,
    /// Confirmed previous project per active (tabId, streamId), used by compact
    /// append requests. Mutated only by complete/confirm/stage commands.
    stream_cache: Arc<Mutex<stream_cache::StreamCache>>,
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
        // Remove the discovery file only while it still belongs to this process.
        if let Some(disc) = &self.discovery {
            publish_scope_marker(&self.discovery_path, disc, false);
            let still_ours = read_discovery_file(&self.discovery_path)
                .is_some_and(|current| current.pid == disc.pid && current.port == disc.port);
            if still_ours {
                let _ = fs::remove_file(&self.discovery_path);
            }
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

fn read_discovery_file(path: &Path) -> Option<SessionDiscovery> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

/// The desktop's live bridge discovery file.
pub fn read_discovery() -> Option<SessionDiscovery> {
    read_discovery_file(&session_discovery_path())
}

fn write_discovery_file(path: &Path, disc: &SessionDiscovery) -> std::io::Result<()> {
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(disc).map_err(std::io::Error::other)?;
    fs::write(path, bytes)?;
    restrict_discovery_permissions(path);
    Ok(())
}

/// Publishes this process's discovery file. Best effort: discovery failures
/// never stop the bridge from serving the editor.
fn write_discovery(main_path: &Path, disc: &SessionDiscovery) {
    let _ = write_discovery_file(main_path, disc);
}

#[cfg(unix)]
fn restrict_discovery_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

/// Tighten a discovery file to the current user only. Failures are ignored.
#[cfg(windows)]
fn restrict_discovery_permissions(path: &Path) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let user = std::env::var("USERNAME")
        .ok()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| {
            std::env::var("USER")
                .ok()
                .filter(|name| !name.trim().is_empty())
        });
    let Some(user) = user else { return };
    let grant = format!("{}:F", user.trim());
    // icacls <file> /inheritance:r /grant:r "<USERNAME>:F"
    let _ = Command::new("icacls")
        .arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(&grant)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(not(any(unix, windows)))]
fn restrict_discovery_permissions(_path: &Path) {}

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
        let audit: Arc<Mutex<AuditRing>> =
            Arc::new(Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY)));
        let stream_cache = Arc::new(Mutex::new(stream_cache::StreamCache::default()));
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
                // Publish both the shared "last started" main file and this
                // process's own instance file, each restricted to the current user.
                write_discovery(&discovery_path, &discovery);

                local_session = Some(discovery);
                let app_http = app.clone();
                let snap_http = Arc::clone(&snapshot);
                let pending_http = Arc::clone(&pending);
                let shutdown_http = Arc::clone(&shutdown);
                let counter_http = Arc::clone(&req_counter);
                let audit_http = Arc::clone(&audit);

                thread::spawn(move || {
                    runtime::serve(listener, shutdown_http, move |stream| {
                        handle_http_client(
                            stream, &token, &app_http, &snap_http, &pending_http,
                            &counter_http, &audit_http,
                        );
                    });
                });
            }
        }

        // 2. Start safe external `.pxp` disk change watcher
        let app_watch = app;
        let watched_bg = Arc::clone(&watched);
        let shutdown_bg = Arc::clone(&shutdown);
        let pending_bg = Arc::clone(&pending);
        let audit_bg = Arc::clone(&audit);
        thread::spawn(move || {
            while !shutdown_bg.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(1200));
                reap_orphaned_requests(&pending_bg, &audit_bg, Instant::now());
                let mut changed = Vec::new();
                if let Ok(mut guard) = live_lock(&watched_bg) {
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
            audit,
            stream_cache,
            shutdown,
            discovery_path,
            discovery: local_session,
        }
    }
}

/// GUI targets are resolved once. A path and an explicit id must still agree
/// in the editor, which owns document identity and the final version check.
fn pin_target(target: &mut LiveRequest, snapshot: &LiveSessionSnapshot) {
    if target.tab_id.is_some() {
        return;
    }
    target.tab_id = match &target.path {
        Some(path) => snapshot
            .tabs
            .iter()
            .find(|t| {
                t.path.as_deref().is_some_and(|actual| {
                    actual == path
                        || cfg!(windows)
                            && actual.replace('/', "\\").to_lowercase()
                                == path.replace('/', "\\").to_lowercase()
                })
            })
            .map(|t| t.id.clone()),
        None => snapshot.agent_tab_id.clone().or_else(|| snapshot.active_tab_id.clone()),
    };
}

fn client_reply_timeout_secs(endpoint: &str, body: Option<&[u8]>) -> u64 {
    if !matches!(endpoint, "/stream" | "/apply-ops" | "/apply-ops-checked" | "/create" | "/open") {
        return reply_timeout_secs(endpoint);
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Budget {
        action: Option<String>,
        approval_timeout_ms: Option<u64>,
    }
    let Ok(budget) = serde_json::from_slice::<Budget>(body.unwrap_or_default()) else {
        return reply_timeout_secs(endpoint);
    };
    let review = matches!(endpoint, "/create" | "/open") || matches!(budget.action.as_deref(), Some("begin" | "finish"));
    let edit = edit_budget_ms(endpoint, budget.approval_timeout_ms, review).div_ceil(1000);
    edit + (reply_timeout_secs(endpoint) - edit_timeout_secs(endpoint))
}

#[tauri::command]
pub(crate) fn agent_phase(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    stage: runtime::Phase,
    tab_id: Option<String>,
) -> Result<(), Value> {
    let mut ring = live_lock(&bridge.audit).map_err(crate::agent_errors::coded)?;
    ring.runtime.phase(&request_id, stage, tab_id.as_deref());
    Ok(())
}

#[tauri::command]
pub(crate) fn agent_operation_status(
    bridge: State<'_, LiveBridge>,
    operation_id: String,
) -> Result<Value, String> {
    if !runtime::valid_id(&operation_id) {
        return Err("INVALID_ARGS: Invalid operationId.".into());
    }
    let ring = live_lock(&bridge.audit)?;
    Ok(ring.runtime.lookup(&operation_id))
}

#[tauri::command]
pub(crate) fn agent_diagnostics(bridge: State<'_, LiveBridge>) -> Result<Value, String> {
    Ok(live_lock(&bridge.audit)?.runtime.snapshot(AGENT_AUDIT_CAPACITY))
}

#[tauri::command]
pub(crate) async fn export_agent_diagnostics(
    bridge: State<'_, LiveBridge>,
    path: PathBuf,
) -> Result<(), String> {
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")) {
        return Err("请选择 JSON 文件。".to_string());
    }
    let mut snapshot = agent_diagnostics(bridge)?;
    // A rejected caller can supply arbitrary tab text. Export opaque local
    // aliases only, consistent across all rows in this report.
    let mut aliases = HashMap::new();
    for section in ["tabs", "active", "recent"] {
        if let Some(rows) = snapshot[section].as_array_mut() {
            for row in rows {
                if let Some(tab) = row["tabId"].as_str() {
                    let next = aliases.len() + 1;
                    let index = aliases.entry(tab.to_owned()).or_insert(next);
                    row["tabId"] = json!(format!("tab-{index}"));
                }
            }
        }
    }
    run_file(move || {
        crate::project_io::atomic_write(&path, |file| {
            let report =
                json!({"version":env!("CARGO_PKG_VERSION"), "capturedAtMs":now_ms(), "diagnostics":snapshot});
            serde_json::to_writer_pretty(file, &report)?;
            Ok(())
        })
    })
    .await
}

fn finish_request(audit: &Mutex<AuditRing>, id: &str, outcome: Result<&Value, &str>) {
    if let Ok(mut ring) = live_lock(audit) {
        ring.runtime.complete(id, outcome);
    }
}

fn execution_phase(bridge: &LiveBridge, id: &str, phase: runtime::Phase, tab: &str) {
    if let Ok(mut ring) = live_lock(&bridge.audit) {
        ring.runtime.phase(id, phase, Some(tab));
    }
}

// The same lock order as check_agent_write. A client cannot revoke an operation
// after the GUI's irreversible claim, nor claim an already withdrawn operation.
fn withdraw(
    app: &AppHandle,
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    find: impl FnOnce(&runtime::Runtime) -> Option<String>,
) -> bool {
    let withdrawn = {
        let Ok(mut entries) = live_lock(pending) else { return false };
        let Ok(mut ring) = live_lock(audit) else { return false };
        let Some(id) = find(&ring.runtime) else { return false };
        let Some(entry) = entries.remove(&id) else { return false };
        let error = "CANCELLED: Request withdrawn before acceptance.";
        ring.runtime.complete(&id, Err(error));
        if let Some(meta) = &entry.meta {
            ring.record(AgentAuditEntry::error(now_ms(), meta, None, None, error));
        }
        (id, entry.tx, error)
    };
    let (id, tx, error) = withdrawn;
    let _ = app.emit("pixelpen://agent-op-cancelled", json!({"requestId":id, "cancelRequest":true}));
    let _ = tx.send(Err(error.to_owned()));
    true
}

fn write_result(writer: &mut TcpStream, value: &Value) {
    let status = if value["ok"] == true {
        200
    } else if value["code"] == "BUSY" {
        503
    } else {
        400
    };
    write_http_json(writer, status, value);
}

// The reply deadline can expire after a commit was claimed. Keep its receipt
// open for a late acknowledgement. If the editor itself disappeared, release
// the permit after the grace period without ever reporting a safe retry.
fn reap_orphaned_requests(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    now: Instant,
) {
    let Ok(mut entries) = live_lock(pending) else { return };
    if entries.is_empty() {
        return;
    }
    entries.retain(|id, entry| {
        if now.saturating_duration_since(entry.deadline) < Duration::from_secs(300) {
            return true;
        }
        let Ok(mut ring) = live_lock(audit) else { return true };
        let reason = if ring.runtime.claimed(id) {
            "UNKNOWN: No acknowledgement from the editor. Inspect the draft before continuing."
        } else {
            cancellation::TIMEOUT
        };
        ring.runtime.complete(id, Err(reason));
        if let Some(meta) = &entry.meta {
            ring.record(AgentAuditEntry::error(now_ms(), meta, None, None, reason));
        }
        let _ = entry.tx.send(Err(reason.into()));
        false
    });
}

struct ClientLease<'a> {
    id: &'a str,
    clients: &'a WriteClients,
    pending: &'a Mutex<HashMap<String, PendingOpEntry>>,
    audit: &'a Mutex<AuditRing>,
}

impl Drop for ClientLease<'_> {
    fn drop(&mut self) {
        self.clients.remove(self.id);
        if !thread::panicking() {
            return;
        }
        let Ok(mut entries) = live_lock(self.pending) else { return };
        let Ok(mut ring) = live_lock(self.audit) else { return };
        if ring.runtime.claimed(self.id) {
            return;
        }
        let reason = "INTERNAL: Interrupted before accepting the request.";
        ring.runtime.complete(self.id, Err(reason));
        if let Some(entry) = entries.remove(self.id)
            && let Some(meta) = entry.meta
        {
            ring.record(AgentAuditEntry::error(now_ms(), &meta, None, None, reason));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_http_client(
    stream: TcpStream,
    expected_token: &str,
    app: &AppHandle,
    snapshot: &Arc<Mutex<LiveSessionSnapshot>>,
    pending: &Arc<Mutex<HashMap<String, PendingOpEntry>>>,
    counter: &Arc<AtomicU64>,
    audit: &Arc<Mutex<AuditRing>>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut writer = stream;
    // A failed lock is never an empty, unlocked or writable desktop snapshot.
    macro_rules! state {
        ($lock:expr) => {
            match live_lock($lock) {
                Ok(guard) => guard,
                Err(error) => {
                    let _ = writer.set_nonblocking(false);
                    write_http_json(&mut writer, 500, &crate::agent_errors::coded(error));
                    return;
                }
            }
        };
    }

    let mut req_line = String::new();
    if reader.by_ref().take(4096).read_line(&mut req_line).unwrap_or(0) == 0 || !req_line.ends_with('\n') {
        return;
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_http_json(&mut writer, 400, &crate::agent_errors::envelope("Bad request", "INVALID_ARGS"));
        return;
    }
    let (method, path) = (parts[0], parts[1]);

    let mut content_length = 0usize;
    let mut auth_header = String::new();
    let mut mcp = McpStatusHeaders::default();
    let mut has_origin = false;
    let mut remaining_headers = 16 * 1024u64;
    loop {
        let mut line = String::new();
        if reader.by_ref().take(remaining_headers).read_line(&mut line).unwrap_or(0) == 0
            || !line.ends_with('\n')
        {
            write_http_json(&mut writer, 400, &runtime::invalid("Invalid or oversized request headers."));
            return;
        }
        remaining_headers -= line.len() as u64;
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
            } else {
                mcp.read(&key, val);
            }
        }
    }

    // Block browser cross-origin / DNS-rebinding attempts unconditionally.
    if has_origin {
        write_http_json(
            &mut writer,
            403,
            &crate::agent_errors::envelope("Origin header rejected", "FORBIDDEN"),
        );
        return;
    }
    let supplied_token = auth_header.strip_prefix("Bearer ").unwrap_or("");
    if !constant_time_eq(supplied_token, expected_token) {
        write_http_json(&mut writer, 401, &crate::agent_errors::envelope("Unauthorized", "UNAUTHORIZED"));
        return;
    }
    if content_length > MAX_HTTP_BODY {
        write_http_json(
            &mut writer,
            413,
            &crate::agent_errors::envelope("Request body too large", "PAYLOAD_TOO_LARGE"),
        );
        return;
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        write_http_json(
            &mut writer,
            400,
            &crate::agent_errors::envelope("Truncated request body", "INVALID_ARGS"),
        );
        return;
    }

    let stop_stream = method == "POST" && path == "/control";
    let path = if stop_stream {
        let ctrl = match runtime::Control::parse(&body) {
            Ok(ctrl) => ctrl,
            Err(error) => {
                write_result(&mut writer, &error);
                return;
            }
        };
        if let Some(op) = ctrl.operation_id {
            let cancelled = ctrl.action == "cancelRequest"
                && withdraw(app, pending, audit, |runtime| runtime.operation_request(&op));
            let mut receipt = state!(audit).runtime.lookup(&op);
            receipt["ok"] = json!(true);
            if ctrl.action == "cancelRequest" {
                receipt["cancelled"] = json!(cancelled);
            }
            write_result(&mut writer, &receipt);
            return;
        }
        // Interrupt is a separate, non-destructive control. Forward it to the
        // editor for an exact tab/stream check even if no step is in flight.
        body = json!({"action":"interrupt","tabId":ctrl.tab_id,"streamId":ctrl.stream_id})
            .to_string()
            .into_bytes();
        "/stream"
    } else {
        path
    };

    match (method, path) {
        ("GET", "/status") => {
            let mut snap = state!(snapshot).clone();
            let now = now_ms();
            for job in snap.tabs.iter_mut().filter_map(|tab| tab.drawing.as_mut()) {
                if let Some(duration) = job.duration_ms {
                    let elapsed = now.saturating_sub(job.started_at_ms);
                    job.percent =
                        Some((elapsed.saturating_mul(100) / u64::from(duration.max(1))).min(99) as u32);
                }
            }
            // Snapshot guard is already released; take the audit lock only briefly.
            let (recent, diagnostics) = {
                let mut ring = state!(audit);
                ring.last_status_check = Some(StatusCheck { at_ms: now, mcp_version: mcp.version.clone() });
                (ring.recent(RECENT_AUDIT_LIMIT), ring.runtime.snapshot(RECENT_AUDIT_LIMIT))
            };
            if let Some((id, version, family)) = mcp.receipt() {
                crate::mcp_clients::observe(app, &id.to_string(), version, family);
            }
            write_http_json(
                &mut writer,
                200,
                &json!({
                    "ok": true,
                    "pid": std::process::id(),
                    "version": env!("CARGO_PKG_VERSION"),
                    "session": snap,
                    "recentAudit": recent,
                    "diagnostics": diagnostics
                }),
            );
        }
        (
            "POST",
            "/apply-ops" | "/apply-ops-checked" | "/inspect" | "/preview" | "/compare" | "/open" | "/create" | "/stream",
        ) => {
            let (mut parsed, action) = match parse_request(path, &body) {
                Ok(v) => v,
                Err(err) => {
                    write_http_json(&mut writer, 400, &runtime::invalid(&err.to_string()));
                    return;
                }
            };
            let (read_only, label, duration_ms, step) = match &action {
                LiveAction::Apply(args) => (args.dry_run, args.label.clone(), args.duration_ms, None),
                LiveAction::Stream(args) => (false, args.label.clone(), None, Some(args.step())),
                // Both may publish a tab, so monitor disconnects and claim
                // before publication. Opening alone never changes pixels.
                LiveAction::Open | LiveAction::Create(_) => (false, None, None, None),
                _ => (true, None, None, None),
            };
            let structural = matches!(&action, LiveAction::Stream(args) if args.has_structure());
            let compare = matches!(&action, LiveAction::Compare(_));
            let open = matches!(&action, LiveAction::Open);
            let create = match &action {
                LiveAction::Create(spec) => Some(spec.clone()),
                _ => None,
            };
            let lane = if stop_stream {
                runtime::Lane::Stop
            } else if read_only {
                runtime::Lane::Read
            } else {
                runtime::Lane::Write
            };
            let endpoint = match &action {
                LiveAction::Stream(_) if stop_stream => "stop",
                LiveAction::Stream(_) => "stream",
                LiveAction::Apply(_) => "apply",
                LiveAction::Inspect(_) => "inspect",
                LiveAction::Preview(..) => "preview",
                LiveAction::Compare(_) => "compare",
                LiveAction::Open => "open",
                LiveAction::Create(_) => "create",
            };
            let key = state!(audit).runtime.key();
            let signature = if let Some(op) = parsed.operation_id.as_deref() {
                let signature = key.hash_one((path, &body));
                let previous = state!(audit).runtime.replay(op, signature);
                if let Some(reply) = previous {
                    write_result(&mut writer, &reply);
                    return;
                }
                signature
            } else {
                0
            };
            let bytes = body.len();
            drop(body);
            let (review, violation) = {
                let snap = state!(snapshot);
                if !open && create.is_none() {
                    pin_target(&mut parsed, &snap);
                }
                (
                    open || create.is_some() || matches!(&action, LiveAction::Stream(args)
                        if args.collaborative_begin() || (snap.review_mode && args.review_point())),
                    read_only_violation(&action, &parsed, &snap).or_else(|| {
                        create.as_ref().is_some_and(|spec| !spec.matches(&snap)).then(||
                            "TARGET_MISMATCH: Open tabs changed. Check live_status before choosing a target.".into())
                    }),
                )
            };
            let meta = AuditMeta::from_action(&action, parsed.tab_id.clone());
            if let Some(message) = violation {
                if let Some(meta) = &meta {
                    audit_record(audit, AgentAuditEntry::error(now_ms(), meta, None, None, &message));
                }
                write_http_json(&mut writer, 400, &crate::agent_errors::coded(&message));
                return;
            }
            let request_id = format!("req-{}-{}", std::process::id(), counter.fetch_add(1, Ordering::Relaxed));
            let admission = runtime::Admission {
                operation: parsed.operation_id.clone(),
                tab: parsed.tab_id.clone(),
                stream: parsed.stream_id.clone(),
                lane,
                endpoint,
                bytes,
                signature,
            };
            let timeout = edit_budget_ms(path, parsed.approval_timeout_ms, review);
            let (tx, rx) = mpsc::channel();
            let deadline = Instant::now() + Duration::from_millis(timeout);
            let clients = app.state::<WriteClients>();
            if clients.register(&request_id, &writer, deadline).is_err() {
                write_http_json(
                    &mut writer,
                    500,
                    &crate::agent_errors::envelope("Cannot monitor live client.", "INTERNAL"),
                );
                return;
            }
            let _lease = ClientLease { id: &request_id, clients: &clients, pending, audit };
            // Publish admission and cancellation ownership together. A control
            // observing a request in the registry can always find its sender.
            let allowed = {
                let mut entries = state!(pending);
                let mut ring = state!(audit);
                let result = ring.runtime.admit(&request_id, admission);
                if result.is_ok() {
                    entries.insert(
                        request_id.clone(),
                        PendingOpEntry {
                            action: Some(action),
                            deadline,
                            awaiting_commit: None,
                            draft_candidate: None,
                            tx,
                            meta: meta.clone(),
                        },
                    );
                }
                result
            };
            if let Err(reply) = allowed {
                let _ = writer.set_nonblocking(false);
                if reply["code"] == "BUSY"
                    && let Some(meta) = &meta
                {
                    audit_record(
                        audit,
                        AgentAuditEntry::error(now_ms(), meta, None, None, "BUSY: Live admission limit."),
                    );
                }
                write_result(&mut writer, &reply);
                return;
            }
            if stop_stream && let (Some(tab), Some(stream)) = (&parsed.tab_id, &parsed.stream_id) {
                withdraw(app, pending, audit, |runtime| runtime.stream_request(tab, stream));
                // If the user stopped a stream during an atomic publish, wait
                // for its actual result. No later write can enter this tab.
                while state!(audit).runtime.publishing(tab, stream) {
                    if clients.check(&request_id, false).is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
            }
            let emit_result = app.emit(
                "pixelpen://agent-op-request",
                AgentOpRequestPayload {
                    request_id: request_id.clone(),
                    caller_id: format!("desktop-{}", std::process::id()),
                    operation_id: parsed.operation_id.clone(),
                    structural,
                    stop_stream,
                    check_write: !read_only,
                    path: parsed.path,
                    stream_id: parsed.stream_id,
                    step,
                    tab_id: parsed.tab_id,
                    read_only,
                    expected_revision: parsed.expected_revision,
                    duration_ms,
                    expires_at_ms: now_ms()
                        + deadline.saturating_duration_since(Instant::now()).as_millis() as u64,
                    label,
                    compare,
                    open,
                    create,
                },
            );
            if let Err(err) = emit_result {
                let _ = writer.set_nonblocking(false);
                finish_request(audit, &request_id, Err("INTERNAL: Cannot reach editor."));
                if let Ok(mut guard) = live_lock(pending) {
                    guard.remove(&request_id);
                }
                if let Some(meta) = &meta {
                    audit_record(
                        audit,
                        AgentAuditEntry::error(
                            now_ms(),
                            meta,
                            None,
                            None,
                            &format!("INTERNAL: Failed to reach GUI window: {err}"),
                        ),
                    );
                }
                write_http_json(
                    &mut writer,
                    500,
                    &crate::agent_errors::envelope(&format!("Failed to reach GUI window: {err}"), "INTERNAL"),
                );
                return;
            }
            // Time spent waiting for a publishing step or dispatching the
            // editor event counts against the same absolute request budget.
            let reply_deadline = deadline
                + Duration::from_secs(reply_timeout_secs(path) - edit_timeout_secs(path));
            let remaining = || reply_deadline.saturating_duration_since(Instant::now());
            let outcome = clients.wait(&request_id, &rx, remaining());
            let _ = writer.set_nonblocking(false);
            let result = match outcome {
                Ok(result) => result,
                Err(reason) => {
                    // A claimed write may still be rotating a recovery archive.
                    // Leave its completion channel and permit for the real result.
                    let (removed, claimed) = {
                        let mut guard = state!(pending);
                        let claimed = state!(audit).runtime.claimed(&request_id);
                        (!claimed && guard.remove(&request_id).is_some(), claimed)
                    };
                    if removed {
                        finish_request(audit, &request_id, Err(reason));
                        if !read_only {
                            let _ = app.emit("pixelpen://agent-op-cancelled", &request_id);
                        }
                        if let Some(meta) = &meta {
                            audit_record(audit, AgentAuditEntry::error(now_ms(), meta, None, None, reason));
                        }
                    }
                    if reason != cancellation::TIMEOUT {
                        return;
                    }
                    // A withdrawal or editor reply can take the sender while
                    // the timeout waits for the pending lock. Honor its result
                    // within the original reply window, outside both locks.
                    if !removed && let Ok(result) = rx.recv_timeout(remaining()) {
                        result
                    } else if claimed {
                        Ok(crate::agent_errors::coded(
                            "PENDING: Commit is in progress. Query the result before retrying.",
                        ))
                    } else {
                        let mut response = crate::agent_errors::envelope(
                            "GUI timeout. Inspect the tab revision before retrying any write.",
                            "TIMEOUT",
                        );
                        if let Some(operation) = &parsed.operation_id {
                            response["operationId"] = json!(operation);
                        }
                        write_http_json(&mut writer, 504, &response);
                        return;
                    }
                }
            };
            let mut report = match result {
                Ok(report) => {
                    // The GUI finalizes structured rejections. PENDING leaves
                    // the claimed operation open for its real acknowledgement.
                    if report["ok"] == true {
                        finish_request(audit, &request_id, Ok(&report));
                    }
                    report
                }
                Err(error) => {
                    finish_request(audit, &request_id, Err(&error));
                    crate::agent_errors::coded(&error)
                }
            };
            if let Some(operation) = &parsed.operation_id {
                report["operationId"] = json!(operation);
            }
            write_result(&mut writer, &report);
        }
        _ => {
            write_http_json(&mut writer, 404, &crate::agent_errors::envelope("Unknown endpoint", "NOT_FOUND"));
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
        503 => "Service Unavailable",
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

// A status read is evidence of a request, never a persistent client connection.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusCheck {
    at_ms: u64,
    mcp_version: Option<String>,
}

fn status_version(value: &str) -> Option<String> {
    (!value.is_empty() && value.len() <= 48 && value.starts_with(|c: char| c.is_ascii_digit())
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'+')))
        .then(|| value.to_owned())
}

fn verification_id(value: &str) -> Option<uuid::Uuid> {
    if value.len() != 36 {
        return None;
    }
    let id = uuid::Uuid::try_parse(value).ok()?;
    (id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122).then_some(id)
}

// Request-local only. Never include the challenge in status, audit or diagnostics.
#[derive(Default)]
struct McpStatusHeaders {
    version: Option<String>,
    id: Option<uuid::Uuid>,
    family: Option<&'static str>,
    invalid: bool,
}

impl McpStatusHeaders {
    fn read(&mut self, key: &str, value: &str) {
        match key {
            "x-pixelpen-mcp-version" => {
                self.invalid |= self.version.is_some();
                self.version = status_version(value);
                self.invalid |= self.version.is_none();
            }
            "x-pixelpen-mcp-verification" => {
                self.invalid |= self.id.is_some();
                self.id = verification_id(value);
                self.invalid |= self.id.is_none();
            }
            "x-pixelpen-mcp-family" => {
                self.invalid |= self.family.is_some();
                self.family = Some(match value {
                    "codex" => "codex",
                    "antigravity" => "antigravity",
                    "dsh" => "dsh",
                    _ => "",
                });
            }
            _ => {}
        }
    }

    fn receipt(&self) -> Option<(uuid::Uuid, &str, &'static str)> {
        if self.invalid {
            return None;
        }
        Some((self.id?, self.version.as_deref()?, self.family.unwrap_or_default()))
    }
}

fn discovery_state(local: Option<&SessionDiscovery>, path: &Path) -> &'static str {
    let Some(ours) = local else { return "inactive" };
    let Some(current) = read_discovery_file(path) else { return "unavailable" };
    if current.pid != ours.pid {
        return "otherWindow";
    }
    if current.port != ours.port || current.started_at_ms != ours.started_at_ms || current.token != ours.token {
        return "unavailable";
    }
    "current"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConnectInfo {
    pub executable_path: String,
    pub live_bridge_active: bool,
    pub live_bridge_port: Option<u16>,
    pub discovery_state: &'static str,
    last_status_check: Option<StatusCheck>,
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
        discovery_state: discovery_state(bridge.discovery.as_ref(), &bridge.discovery_path),
        last_status_check: live_lock(&bridge.audit).ok().and_then(|ring| ring.last_status_check.clone()),
        session_file_path: bridge.discovery_path.to_string_lossy().into_owned(),
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        skill_markdown: crate::art_guide::SKILL.into(),
    }
}

/// Newest-first view of the in-memory Agent audit ring (at most 200 entries).
#[tauri::command]
pub(crate) fn agent_audit_log(bridge: State<'_, LiveBridge>) -> Result<Vec<AgentAuditEntry>, String> {
    Ok(live_lock(&bridge.audit)?.recent(AGENT_AUDIT_CAPACITY))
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
pub(crate) fn export_skill_file(path: PathBuf, lang: Option<crate::art_guide::GuideLang>) -> Result<String, String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        return Err("Skill 文件须以 .md 结尾。".into());
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let guide = lang.unwrap_or(crate::art_guide::GuideLang::Zh).overview();
    crate::project_io::atomic_write(&path, |out| {
        out.write_all(guide.as_bytes())?;
        Ok(())
    }).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn update_live_session_state(
    bridge: State<'_, LiveBridge>,
    active_tab_id: Option<String>,
    agent_tab_id: Option<String>,
    tabs: Vec<LiveTabSummary>,
    read_only: bool,
    review_mode: Option<bool>,
) -> Result<(), Value> {
    let mut guard = live_lock(&bridge.snapshot).map_err(crate::agent_errors::coded)?;
    let scoped =
        |tabs: &[LiveTabSummary]| tabs.iter().any(|tab| tab.write_scope.is_some() && tab.path.is_some());
    let enabled = scoped(&tabs);
    if enabled != scoped(&guard.tabs)
        && let Some(disc) = &bridge.discovery
    {
        publish_scope_marker(&bridge.discovery_path, disc, enabled);
    }
    *guard = LiveSessionSnapshot {
        review_mode: review_mode.unwrap_or(false),
        active_tab_id,
        agent_tab_id,
        tabs,
        updated_at_ms: now_ms(),
        read_only,
    };
    Ok(())
}

#[tauri::command]
pub(crate) fn watch_open_paths(bridge: State<'_, LiveBridge>, paths: Vec<String>) -> Result<(), Value> {
    let mut guard = live_lock(&bridge.watched).map_err(crate::agent_errors::coded)?;
    let next_set: HashMap<PathBuf, WatchedFile> = paths
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| {
            let pb = PathBuf::from(p);
            let existing = guard.get(&pb).copied().unwrap_or_else(|| WatchedFile::new(&pb));
            (pb, existing)
        })
        .collect();
    *guard = next_set;
    Ok(())
}

#[tauri::command]
pub(crate) fn mark_self_saved_path(bridge: State<'_, LiveBridge>, path: String) -> Result<(), Value> {
    let pb = PathBuf::from(path);
    let stamp = WatchedFile::new(&pb);
    let mut guard = live_lock(&bridge.watched).map_err(crate::agent_errors::coded)?;
    guard.insert(pb, stamp);
    Ok(())
}

/// Only the first terminal reply can remove the sender and publish a receipt.
/// The GUI can retry a lost IPC acknowledgement without a second audit line.
fn reject_gui_request(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    request_id: &str,
    error: String,
    code: Option<String>,
    retryable: Option<bool>,
    details: Option<Value>,
) -> Result<(), &'static str> {
    let structured = code.is_some() || retryable.is_some() || details.is_some();
    let mut body = json!({"ok": false, "error": &error});
    if let Some(explicit) = code {
        body["code"] = json!(explicit);
    }
    if let Some(flag) = retryable {
        body["retryable"] = json!(flag);
    }
    if let Some(detail) = details.filter(Value::is_object) {
        body["details"] = detail;
    }
    crate::agent_errors::normalize_code(&mut body, "ERROR");
    let summary = format!("{}: rejected", body["code"].as_str().unwrap_or("ERROR"));
    let entry = {
        let mut entries = live_lock(pending)?;
        let mut ring = live_lock(audit)?;
        let Some(entry) = entries.remove(request_id) else { return Ok(()) };
        ring.runtime.complete(request_id, Err(&summary));
        if let Some(meta) = &entry.meta {
            let revision =
                entry.awaiting_commit.as_ref().and_then(|reply| reply.get("revision")).and_then(Value::as_u64);
            ring.record(AgentAuditEntry::error(now_ms(), meta, None, revision, &summary));
        }
        entry
    };
    // Legacy requests use a text error. Structured clients receive the exact
    // message separately from the canonical code, without a synthetic prefix.
    let _ = entry.tx.send(if structured { Ok(body) } else { Err(error) });
    Ok(())
}

#[cfg(test)]
fn reject_pending_entry(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    request_id: &str,
    error: String,
) {
    reject_gui_request(pending, audit, request_id, error, None, None, None).unwrap();
}
// Async Live commands run in the Tauri executor. Catch failures there too,
// since the synchronous invoke handler has returned before the future runs.
fn live_ipc<T>(invoke: impl FnOnce() -> Result<T, String>) -> Result<T, Value> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(invoke)) {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(error)) => Err(crate::agent_errors::coded(&error)),
        Err(_) => {
            crate::diagnostics::record("live_bridge.command");
            Err(crate::agent_errors::envelope("Agent command could not complete.", "INTERNAL"))
        }
    }
}

#[tauri::command]
pub(crate) fn check_agent_write(
    bridge: State<'_, LiveBridge>,
    clients: State<'_, WriteClients>,
    request_id: String,
    commit: bool,
) -> Result<(), Value> {
    live_ipc(|| check_agent_write_inner(bridge, clients, request_id, commit))
}

fn check_agent_write_inner(
    bridge: State<'_, LiveBridge>,
    clients: State<'_, WriteClients>,
    request_id: String,
    commit: bool,
) -> Result<(), String> {
    let pending = live_lock(&bridge.pending)?;
    if !pending.contains_key(&request_id) {
        return Err("CANCELLED: The live request is no longer pending.".into());
    }
    clients.check(&request_id, commit).map_err(str::to_owned)?;
    if commit {
        live_lock(&bridge.audit)?.runtime.claim(&request_id);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn reject_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    error: String,
    code: Option<String>,
    retryable: Option<bool>,
    details: Option<Value>,
) -> Result<(), Value> {
    reject_gui_request(&bridge.pending, &bridge.audit, &request_id, error, code, retryable, details)
        .map_err(crate::agent_errors::coded)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotInfo {
    accepted_seq: Option<u32>,
    request_id: String,
    tab_id: String,
    revision: u64,
    path: Option<PathBuf>,
    // Read-only compare packets from earlier clients omit the playback flag.
    #[serde(default)]
    animate: bool,
    #[serde(default)]
    stream_delta: bool,
    // Only the editor IPC header sets permissions. Public request arguments
    // cannot replace the captured mask, even on a cached stream append.
    write_scope: Option<agent_ops::WriteScope>,
    brush_plan: Option<Vec<agent_ops::BrushSpec>>,
}

/// Audits a request whose reply is sent straight back through the pending
/// channel (for example a dry-run `/apply-ops`). Read-only requests carry no
/// `AuditMeta`, so they never reach the audit ring.
fn record_completed_outcome(
    audit: &Mutex<AuditRing>,
    meta: &Option<AuditMeta>,
    outcome: &Result<Value, String>,
    at_ms: u64,
) {
    let Some(meta) = meta else { return };
    match outcome {
        Ok(reply) => {
            let tab_id = reply.get("tabId").and_then(Value::as_str).map(str::to_owned);
            let revision = reply.get("revision").and_then(Value::as_u64);
            audit_record(audit, AgentAuditEntry::ok(at_ms, meta, tab_id, revision));
        }
        Err(error) => {
            audit_record(audit, AgentAuditEntry::error(at_ms, meta, None, None, error));
        }
    }
}

struct PreparedAgentRequest {
    snapshot: SnapshotInfo,
    action: LiveAction,
    deadline: Instant,
    project: stream_cache::Input,
}

/// Resolves the editor's IPC body to the pending action and its base project.
/// Compact stream requests read the confirmed cache; a miss returns before the
/// pending action is consumed so the editor can retry the same requestId with a
/// full PXP1 body. Full requests retain the existing decode and gzip paths.
fn prepare_agent_request(
    bytes: &[u8],
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    stream_cache: &Mutex<stream_cache::StreamCache>,
) -> Result<PreparedAgentRequest, String> {
    let lock = || live_lock(pending).map_err(str::to_owned);
    let expired = "EXPIRED: 找不到对应的实时代理操作请求（可能已超时）。";
    // A compact append references the confirmed base cached for (tabId, streamId).
    // Cache miss returns before consuming the pending action, allowing one full retry.
    if let Some(compact) =
        stream_cache::parse_stream_base_request(bytes).map_err(|e| e.to_string())?
    {
        let cached = {
            let pending = lock()?;
            let entry = pending.get(&compact.request_id).ok_or(expired)?;
            if !matches!(&entry.action, Some(LiveAction::Stream(args)) if !args.has_structure()) {
                return Err("INVALID_ARGS: 紧凑流式请求只能用于 stream append。".into());
            }
            if entry
                .meta
                .as_ref()
                .and_then(|meta| meta.tab_id.as_deref())
                .is_some_and(|tab| tab != compact.tab_id)
            {
                return Err("INVALID_ARGS: 紧凑流式请求的 tabId 与待处理请求不一致。".into());
            }
            if Instant::now() >= entry.deadline {
                return Err("EXPIRED: Agent request timed out.".into());
            }
            // Lock order is always pending -> stream cache. Confirmations
            // and staging drop the pending guard before taking the cache.
            live_lock(stream_cache)?
                .lookup(&compact)
        };
        let Some(base) = cached else {
            return Err("STREAM_CACHE_MISS: 尚未缓存该流的已确认工程，请回退完整快照。".into());
        };
        let (action, deadline) = {
            let mut pending = lock()?;
            let entry = pending.get_mut(&compact.request_id).ok_or(expired)?;
            (entry.action.take().ok_or(expired)?, entry.deadline)
        };
        if Instant::now() >= deadline {
            return Err("EXPIRED: Agent request timed out.".into());
        }
        let snapshot = SnapshotInfo {
            accepted_seq: None,
            request_id: compact.request_id,
            tab_id: compact.tab_id,
            revision: compact.revision,
            path: compact.path.map(PathBuf::from),
            animate: compact.animate,
            stream_delta: compact.stream_delta,
            write_scope: compact.write_scope,
            brush_plan: compact.brush_plan,
        };
        return Ok(PreparedAgentRequest {
            snapshot,
            action,
            deadline,
            project: stream_cache::Input::Raster(base),
        });
    }

    let (decoded, header) = decode_project_packet(bytes).map_err(|e| e.to_string())?;
    let snapshot: SnapshotInfo = serde_json::from_str(&header.ok_or("缺少画布快照信息。")?)
        .map_err(|e| e.to_string())?;
    let id = snapshot.request_id.clone();
    let (action, deadline) = lock()?
        .get_mut(&id)
        .and_then(|entry| Some((entry.action.take()?, entry.deadline)))
        .ok_or(expired)?;
    if Instant::now() >= deadline {
        return Err("EXPIRED: Agent request timed out.".into());
    }
    // Full retries share the same raster path, including all scope checks.
    let project = if snapshot.stream_delta && matches!(&action, LiveAction::Stream(args) if !args.has_structure()) {
        stream_cache::Input::Raster(Arc::new(stream_cache::share(decoded)))
    } else {
        stream_cache::Input::Full(Box::new(decoded.into_owned()))
    };
    Ok(PreparedAgentRequest {
        snapshot,
        action,
        deadline,
        project,
    })
}

/// One full reply after a damaged raster delta. The pending action was already
/// consumed, so it must never go back through prepare_agent_request.
fn full_draft_packet(
    request: delta::FullCandidateRequest,
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
) -> Result<Vec<u8>, String> {
    let (project, tip) = {
        let mut entries = live_lock(pending)?;
        let entry = entries.get_mut(&request.request_id).ok_or("EXPIRED: No pending draft.")?;
        if Instant::now() >= entry.deadline {
            return Err("EXPIRED: Agent request timed out.".into());
        }
        let reply = entry.awaiting_commit.as_ref().ok_or("EXPIRED: No pending draft.")?;
        if reply["tabId"] != request.tab_id || reply["revision"] != request.revision {
            return Err("TARGET_MISMATCH: Draft target or revision changed.".into());
        }
        let draft = entry.draft_candidate.as_mut().filter(|draft| draft.may_fetch_full)
            .ok_or("EXPIRED: No pending draft retry.")?;
        draft.may_fetch_full = false;
        (Arc::clone(&draft.project), draft.tip.clone())
    };
    encode_project_packet(&project, tip.as_deref()).map_err(|e| e.to_string())
}

/// Full and compact requests bind to the same editor-approved brush plan.
/// The candidate stays private until the editor accepts its entire archive.
fn render_stream_step(
    project: stream_cache::Input,
    mut args: stream::Args,
    deadline: Instant,
    scope: Option<agent_ops::WriteScope>,
    plan: Option<&[agent_ops::BrushSpec]>,
) -> FileResult<(Vec<u8>, stream_cache::DraftCandidate, Option<usize>)> {
    let mut tip = agent_ops::StrokeTrace::tip_only().until(deadline).with_scope(scope);
    let manifest = match &project {
        stream_cache::Input::Raster(base) => &base.manifest,
        stream_cache::Input::Full(owned) => &owned.manifest,
    };
    tip.bind_brushes(manifest, &mut args.ops, args.batches.as_deref(), plan)?;
    let (candidate, report, original) = match project {
        stream_cache::Input::Raster(base) => {
            let (next, report) = agent_ops::plan_stream_strokes((*base).clone(), &args.ops, &mut tip)?;
            (next, report, Some(base))
        }
        stream_cache::Input::Full(owned) => {
            let (next, report) = agent_ops::plan_with_strokes(*owned, &args.ops, &mut tip)?;
            (stream_cache::share(next), report, None)
        }
    };
    let cursor = tip.packet_metadata();
    let packet = match original {
        Some(base) => delta::encode(&base.cel_store, &candidate, cursor.as_deref())
            .or_else(|_| encode_project_packet(&candidate, cursor.as_deref()))?,
        None => encode_project_packet(&candidate, cursor.as_deref())?,
    };
    Ok((packet, stream_cache::DraftCandidate::new(candidate, cursor), report.clipped_writes))
}

/// Reads use the committed in-memory document, or a particular draft when streamId is provided.
/// Writes remain pending until the editor has accepted the undoable change.
#[tauri::command]
pub(crate) async fn complete_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, Value> {
    live_ipc(|| complete_agent_op_request_inner(bridge, request))
}

fn complete_agent_op_request_inner(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, String> {
    let bytes = unpack_agent_snapshot(copy_request_body(request)?).map_err(|e| e.to_string())?;
    if let Some(body) = bytes.strip_prefix(b"PXC1") {
        let retry = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        return full_draft_packet(retry, &bridge.pending).map(Response::new);
    }
    let PreparedAgentRequest {
        snapshot,
        action,
        deadline,
        project,
    } = prepare_agent_request(&bytes, &bridge.pending, &bridge.stream_cache)?;
    drop(bytes);
    let id = snapshot.request_id.clone();
    execution_phase(&bridge, &id, runtime::Phase::Executing, &snapshot.tab_id);
    let lock = || live_lock(&bridge.pending);
    let expired = "EXPIRED: 找不到对应的实时代理操作请求（可能已超时）。";
    let result: FileResult<(Value, Option<Response>, Option<stream_cache::DraftCandidate>)> = (|| {
        let mut reply = json!({"ok": true, "tabId": snapshot.tab_id, "revision": snapshot.revision});
        if let Some(seq) = snapshot.accepted_seq {
            reply["acceptedSeq"] = json!(seq);
        }
        match action {
            LiveAction::Compare(_) => {
                return Err("INVALID_ARGS: 对比请求须使用对比通道。".into());
            }
            LiveAction::Open | LiveAction::Create(_) => {
                return Err("INVALID_ARGS: 工程标签请求由编辑器直接确认。".into());
            }
            LiveAction::Inspect(args) => {
                let project = project.owned()?;
                reply["project"] = lint::inspect_project(&project, snapshot.path.as_deref(),
                    args.deep, args.ascii_frame, args.region.as_ref())?;
                if let Some(scope) = &snapshot.write_scope {
                    reply["writeScope"] = scope.describe(&project, args.region.as_ref());
                }
            }
            LiveAction::Preview(options, ops) => {
                let project = project.owned()?;
                let (image, report) = agent_preview::preview_plan_with_trace(
                    &project, &options, &ops, agent_ops::StrokeTrace::default().until(deadline).with_scope(snapshot.write_scope),
                )?;
                if image.png_bytes.len() > 11 * 1024 * 1024 {
                    return Err("预览 PNG 过大，请减小 scale 或仅预览单帧。".into());
                }
                reply["width"] = json!(image.width);
                reply["height"] = json!(image.height);
                reply["frames"] = json!(image.frames);
                reply["scale"] = json!(image.scale);
                reply["view"] = json!(options.view);
                reply["region"] = json!(options.region);
                reply["onionSkin"] = json!(options.onion_skin);
                reply["pngBase64"] = json!(image.png_base64());
                reply["report"] = json!(report);
            }
            LiveAction::Stream(args) => {
                let (packet, draft, clipped) = render_stream_step(
                    project, args, deadline, snapshot.write_scope, snapshot.brush_plan.as_deref(),
                )?;
                if let Some(clipped) = clipped {
                    reply["clippedWrites"] = json!(clipped);
                }
                return Ok((reply, Some(Response::new(packet)), Some(draft)));
            }
            LiveAction::Apply(args) => {
                let project = project.owned()?;
                let mut trace = agent_ops::StrokeTrace::new(
                    snapshot.animate && !args.dry_run && args.duration_ms != Some(0),
                ).until(deadline).with_scope(snapshot.write_scope);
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
                    return Ok((reply, Some(packet), None));
                }
                reply["changed"] = json!(false);
            }
        }
        if serde_json::to_vec(&reply)?.len() > MAX_HTTP_BODY {
            return Err("PAYLOAD_TOO_LARGE: 返回结果过大，请缩小请求范围。".into());
        }
        Ok((reply, None, None))
    })();
    let mut pending = lock()?;
    match result {
        Ok((reply, Some(packet), draft_candidate)) => {
            let entry = pending.get_mut(&id).ok_or(expired)?;
            if draft_candidate.is_some() {
                execution_phase(&bridge, &id, runtime::Phase::Archiving, &snapshot.tab_id);
            }
            entry.awaiting_commit = Some(reply);
            entry.draft_candidate = draft_candidate;
            Ok(packet)
        }
        result => {
            let entry = pending.remove(&id).ok_or(expired)?;
            drop(pending);
            let wire = match result {
                Ok((reply, _, _)) => {
                    let outcome = Ok(reply);
                    record_completed_outcome(&bridge.audit, &entry.meta, &outcome, now_ms());
                    finish_request(&bridge.audit, &id, outcome.as_ref().map_err(String::as_str));
                    outcome
                }
                Err(error) => {
                    let (body, summary) = native_failure(&error);
                    finish_request(&bridge.audit, &id, Err(&summary));
                    if let Some(meta) = &entry.meta {
                        audit_record(&bridge.audit, AgentAuditEntry::error(now_ms(), meta, None, None, &summary));
                    }
                    Ok(body)
                }
            };
            let _ = entry.tx.send(wire);
            Ok(Response::new(Vec::new()))
        }
    }
}

// Keep the machine code and human message independent. Only the audit
// adapter needs a normalized code prefix for old and new producers alike.
fn native_failure(error: &crate::project_io::AppError) -> (Value, String) {
    let fallback = crate::project_io::error::classify(error).unwrap_or("ERROR");
    let body = crate::agent_errors::envelope(&error.to_string(), fallback);
    let summary = format!("{}: rejected", body["code"].as_str().unwrap_or("ERROR"));
    (body, summary)
}

/// Compare requests are read-only for the document but still audited. A single
/// audit line is emitted for the final outcome (never for both the command and
/// the frontend's reject callback).
fn record_compare_audit(
    audit: &Mutex<AuditRing>,
    tab_id: Option<String>,
    revision: Option<u64>,
    error: Option<&str>,
) {
    let entry = AgentAuditEntry {
        at_ms: now_ms(),
        tab_id,
        label: None,
        source: "compare".to_string(),
        op_count: 0,
        result: if error.is_some() { "error" } else { "ok" }.to_string(),
        revision,
        error_code: error
            .map(|message| crate::agent_errors::split_code(message).0.unwrap_or("ERROR").to_string()),
    };
    audit_record(audit, entry);
}

/// Fails a compare request whose snapshot is already known: removes the pending
/// entry, records exactly one audit line, and forwards the error to the waiting
/// HTTP client (exactly what the frontend's reject callback used to send). A
/// later reject callback therefore finds nothing and can neither send nor
/// record a second time.
fn fail_compare_request(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    id: &str,
    tab_id: Option<String>,
    revision: Option<u64>,
    message: &str,
) -> Result<Response, String> {
    let entry = live_lock(pending)?.remove(id);
    if let Some(entry) = entry {
        record_compare_audit(audit, tab_id, revision, Some(message));
        finish_request(audit, id, Err(message));
        let _ = entry.tx.send(Err(message.to_string()));
    }
    Err(message.to_string())
}

/// Side-by-side comparison. The IPC body is `[u32 LE current_len][current PXP1][baseline PXP1?]`;
/// a `baselinePath` in the request loads the baseline from disk instead.
#[tauri::command]
pub(crate) async fn complete_agent_compare_request(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, Value> {
    live_ipc(|| complete_agent_compare_request_inner(bridge, request))
}

fn complete_agent_compare_request_inner(
    bridge: State<'_, LiveBridge>,
    request: Request<'_>,
) -> Result<Response, String> {
    let raw = crate::project_io::unpack_snapshot_stream(copy_request_body(request)?)
        .map_err(|e| e.to_string())?;
    if raw.len() < 4 {
        return Err("INVALID_ARGS: 对比快照无效。".into());
    }
    let current_len = u32::from_le_bytes(raw[..4].try_into().map_err(|_| "INVALID_ARGS: Invalid comparison header.")?) as usize;
    if 4 + current_len > raw.len() {
        return Err("INVALID_ARGS: 对比快照长度无效。".into());
    }
    let current_bytes = &raw[4..4 + current_len];
    let baseline_bytes = &raw[4 + current_len..];
    let (decoded, header) = decode_project_packet(current_bytes).map_err(|e| e.to_string())?;
    let snapshot: SnapshotInfo = serde_json::from_str(&header.ok_or("缺少画布快照信息。")?)
        .map_err(|e| e.to_string())?;
    // From here on the snapshot identifies the audited tab/revision.
    execution_phase(&bridge, &snapshot.request_id, runtime::Phase::Executing, &snapshot.tab_id);
    let audit_tab = Some(snapshot.tab_id.clone());
    let audit_revision = Some(snapshot.revision);
    let id = snapshot.request_id;
    let lock = || live_lock(&bridge.pending).map_err(str::to_owned);
    let expired = "EXPIRED: 找不到对应的实时代理操作请求（可能已超时）。";
    let taken = match lock() {
        Ok(mut guard) => guard
            .get_mut(&id)
            .and_then(|entry| Some((entry.action.take()?, entry.deadline))),
        Err(error) => {
            record_compare_audit(&bridge.audit, audit_tab, audit_revision, Some(&error));
            return Err(error);
        }
    };
    let Some((action, deadline)) = taken else {
        return fail_compare_request(
            &bridge.pending,
            &bridge.audit,
            &id,
            audit_tab,
            audit_revision,
            expired,
        );
    };
    if Instant::now() >= deadline {
        return fail_compare_request(
            &bridge.pending,
            &bridge.audit,
            &id,
            audit_tab,
            audit_revision,
            "EXPIRED: Agent request timed out.",
        );
    }
    let LiveAction::Compare(args) = action else {
        return fail_compare_request(
            &bridge.pending,
            &bridge.audit,
            &id,
            audit_tab,
            audit_revision,
            "INVALID_ARGS: 不是对比请求。",
        );
    };
    let project = decoded.into_owned();
    let result: FileResult<Value> = (|| {
        let (baseline, source) = match &args.baseline_path {
            Some(path) => (
                crate::project_io::open_project(Path::new(path))?,
                agent_preview::BaselineSource::ExternalFile,
            ),
            None if !baseline_bytes.is_empty() => {
                let (base, _) = decode_project_packet(baseline_bytes)?;
                (base.into_owned(), agent_preview::BaselineSource::Tab)
            }
            None => return Err(
                "NO_BASELINE: 没有可用的上一版本。请先完成一次 Agent 编辑，或提供 baselinePath。".into(),
            ),
        };
        let (image, report) = agent_preview::compare_preview(&project, &baseline, source, &args.options)?;
        if image.png_bytes.len() > 11 * 1024 * 1024 {
            return Err("PAYLOAD_TOO_LARGE: 预览 PNG 过大，请减小 scale 或仅对比单帧。".into());
        }
        let reply = json!({
            "ok": true,
            "tabId": snapshot.tab_id,
            "revision": snapshot.revision,
            "acceptedSeq": snapshot.accepted_seq,
            "width": image.width,
            "height": image.height,
            "frames": image.frames,
            "scale": image.scale,
            "view": args.options.view,
            "region": args.options.region,
            "baselinePath": args.baseline_path,
            "pngBase64": image.png_base64(),
            "report": report,
        });
        if serde_json::to_vec(&reply)?.len() > MAX_HTTP_BODY {
            return Err("PAYLOAD_TOO_LARGE: 返回结果过大，请缩小请求范围。".into());
        }
        Ok(reply)
    })();
    drop(raw);
    let entry = match lock() {
        Ok(mut pending) => pending.remove(&id),
        Err(error) => {
            record_compare_audit(&bridge.audit, audit_tab, audit_revision, Some(&error));
            return Err(error);
        }
    };
    let Some(entry) = entry else {
        return fail_compare_request(
            &bridge.pending,
            &bridge.audit,
            &id,
            audit_tab,
            audit_revision,
            expired,
        );
    };
    let reply = match result {
        Ok(reply) => {
            record_compare_audit(&bridge.audit, audit_tab, audit_revision, None);
            finish_request(&bridge.audit, &id, Ok(&reply));
            reply
        }
        Err(error) => {
            let (body, summary) = native_failure(&error);
            record_compare_audit(&bridge.audit, audit_tab, audit_revision, Some(&summary));
            finish_request(&bridge.audit, &id, Err(&summary));
            body
        }
    };
    let _ = entry.tx.send(Ok(reply));
    Ok(Response::new(Vec::new()))
}

/// Confirms a stream step, `/open` or `/create`. The reply carries `tabId`/`revision`;
/// per-step `opCount` still comes from the request's own audit metadata (the
/// editor's reply reports a cumulative count).
#[cfg(test)]
fn confirm_stream_entry(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    request_id: &str,
    reply: Value,
) -> Result<(), String> {
    confirm_stream_entry_with_cache(pending, audit, None, request_id, reply)
}

fn confirm_stream_entry_with_cache(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    stream_cache: Option<&Mutex<stream_cache::StreamCache>>,
    request_id: &str,
    mut reply: Value,
) -> Result<(), String> {
    let entry = {
        let mut guard = live_lock(pending)?;
        let mut ring = live_lock(audit)?;
        if let Some(result) = ring.confirmation_result(request_id) {
            return result;
        }
        let entry = guard.remove(request_id).ok_or("实时请求已过期。")?;
        // Mark the request before releasing the pending lock. A second
        // confirmation then sees the terminal reservation even if the first
        // call is still applying its cache and waking the HTTP sender.
        ring.reserve_confirmation(request_id);
        entry
    };
    if let Some(clipped) = entry.awaiting_commit.as_ref().and_then(|v| v.get("clippedWrites")) {
        reply["clippedWrites"] = clipped.clone();
    }
    // Advance the compact-request cache before waking the HTTP client so its
    // next append can only observe the base this confirmation accepted. The
    // pending guard has already been released.
    if let Some(cache) = stream_cache {
        if let Ok(mut cache) = live_lock(cache) {
            let fallback_tab = entry.meta.as_ref().and_then(|meta| meta.tab_id.as_deref());
            stream_cache::apply_confirmation(&mut cache, &reply, fallback_tab, entry.draft_candidate.map(|d| d.project));
        }
    }
    finish_request(audit, request_id, Ok(&reply));
    if let Some(meta) = &entry.meta {
        let tab_id = reply.get("tabId").and_then(Value::as_str).map(str::to_owned);
        let revision = reply.get("revision").and_then(Value::as_u64);
        audit_record(audit, AgentAuditEntry::ok(now_ms(), meta, tab_id, revision));
    }
    if let Ok(mut ring) = live_lock(audit) {
        ring.complete_confirmation(request_id, &reply);
    }
    // State was already applied, a disconnected recipient cannot undo it.
    let _ = entry.tx.send(Ok(reply));
    Ok(())
}

/// Control messages don't serialize a project. For a drawing step the editor only
/// acknowledges after accepting the new draft and checking ownership a second time.
#[tauri::command]
pub(crate) fn confirm_agent_stream(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    reply: Value,
) -> Result<Value, Value> {
    live_ipc(|| confirm_agent_stream_inner(bridge, request_id, reply))
}

fn confirm_agent_stream_inner(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    reply: Value,
) -> Result<Value, String> {
    let clipped = live_lock(&bridge.pending)?
        .get(&request_id).and_then(|e| e.awaiting_commit.as_ref())
        .and_then(|v| v.get("clippedWrites")).cloned();
    let mut receipt = json!({});
    for key in ["brushes", "nextSeq"] {
        if let Some(value) = reply.get(key) {
            receipt[key] = value.clone();
        }
    }
    confirm_stream_entry_with_cache(
        &bridge.pending,
        &bridge.audit,
        Some(&bridge.stream_cache),
        &request_id,
        reply,
    )?;
    if let Some(count) = clipped {
        receipt["clippedWrites"] = count;
    }
    Ok(receipt)
}

/// Commits a pending canvas edit. The confirmed revision is the new revision
/// reported to the Agent; `previousRevision` is derived from the editor reply.
fn confirm_op_entry(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    request_id: &str,
    revision: u64,
    playback: &str,
) -> Result<(), String> {
    let entry = {
        let mut guard = live_lock(pending)?;
        let mut ring = live_lock(audit)?;
        if let Some(result) = ring.confirmation_result(request_id) {
            return result;
        }
        let entry = guard.remove(request_id).ok_or("实时请求已过期。")?;
        ring.reserve_confirmation(request_id);
        entry
    };
    let committed_tab = entry
        .awaiting_commit
        .as_ref()
        .and_then(|reply| reply.get("tabId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut reply = match entry.awaiting_commit {
        Some(reply) => reply,
        None => {
            let error = "没有等待确认的画布编辑。";
            if let Some(meta) = &entry.meta {
                audit_record(
                    audit,
                    AgentAuditEntry::error(now_ms(), meta, None, None, &format!("ERROR: {error}")),
                );
            }
            finish_request(audit, request_id, Err(&format!("ERROR: {error}")));
            if let Ok(mut ring) = live_lock(audit) {
                ring.fail_confirmation(request_id, error);
            }
            return Err(error.into());
        }
    };
    reply["changed"] = json!(reply["revision"].as_u64() != Some(revision));
    reply["playback"] = json!(playback);
    reply["previousRevision"] = reply["revision"].take();
    reply["revision"] = json!(revision);
    finish_request(audit, request_id, Ok(&reply));
    if let Some(meta) = &entry.meta {
        audit_record(audit, AgentAuditEntry::ok(now_ms(), meta, committed_tab, Some(revision)));
    }
    if let Ok(mut ring) = live_lock(audit) {
        ring.complete_confirmation(request_id, &reply);
    }
    let _ = entry.tx.send(Ok(reply));
    Ok(())
}

#[tauri::command]
pub(crate) fn confirm_agent_op_request(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    revision: u64,
    playback: String,
) -> Result<(), Value> {
    live_ipc(|| confirm_agent_op_request_inner(bridge, request_id, revision, playback))
}

fn confirm_agent_op_request_inner(
    bridge: State<'_, LiveBridge>,
    request_id: String,
    revision: u64,
    playback: String,
) -> Result<(), String> {
    confirm_op_entry(&bridge.pending, &bridge.audit, &request_id, revision, &playback)
}

fn candidate_for_stage(
    pending: &Mutex<HashMap<String, PendingOpEntry>>,
    request_id: &str,
) -> Result<Arc<stream_cache::StreamProject>, String> {
    let entries = live_lock(pending)?;
    let entry = entries.get(request_id).ok_or("EXPIRED: 找不到对应的实时代理操作请求（可能已超时）。")?;
    if Instant::now() >= entry.deadline {
        return Err("EXPIRED: Agent request timed out.".into());
    }
    entry.draft_candidate.as_ref().map(|draft| Arc::clone(&draft.project))
        .ok_or_else(|| "EXPIRED: 没有等待暂存的 Agent 草稿候选。".into())
}

/// Stages the candidate computed for a pending stream step. The editor's
/// synchronous ownership check still runs before `resolve_agent_snapshot`
/// publishes the archive, preserving DRAFT_SAVE_FAILED and cancellation rules.
#[tauri::command]
pub(crate) async fn stage_agent_draft(
    app: AppHandle,
    bridge: State<'_, LiveBridge>,
    stages: State<'_, crate::recovery::AgentStages>,
    request_id: String,
    doc_id: String,
) -> Result<(), Value> {
    let candidate = live_ipc(|| candidate_for_stage(&bridge.pending, &request_id))?;
    let stages = stages.inner().clone();
    run_file::<_, crate::project_io::CommandError>(move || crate::recovery::stage_agent_project(&app, &stages, &doc_id, &candidate))
        .await.map_err(|error| json!(error))
}

// ---------------------------------------------------------------------------
// Local Client Helpers used by `--mcp` (or external tools) to talk to the running GUI
// ---------------------------------------------------------------------------

pub fn client_get_status() -> FileResult<Value> {
    let disc = read_discovery().ok_or(
        "DESKTOP_UNAVAILABLE: 未检测到运行中的 PixelPen 桌面窗口（live-session.json 不存在）。",
    )?;
    http_request(&disc, "GET", "/status", None)
}

/// An offline Agent command cannot safely merge edits into a scoped live
/// document (its unsaved base and selection belong to the editor). It may
/// still read the source or write a separate output. Directory commands must
/// fail before their first write when the set contains a protected project.
pub(crate) fn check_agent_output(path: &Path) -> FileResult<()> {
    let file = session_discovery_path();
    let Some(disc) = read_discovery_file(&file) else { return Ok(()); };
    if !scope_marker(&file, &disc).is_file() { return Ok(()); }
    let status = match http_request(&disc, "GET", "/status", None) {
        Ok(status) => status,
        // A stale discovery file after an unclean exit is not an active tab.
        Err(error) if error.downcast_ref::<LiveClientError>()
            .is_some_and(|reply| reply.0["code"] == "DESKTOP_UNAVAILABLE") => return Ok(()),
        Err(error) => return Err(error),
    };
    check_scoped_paths(path, &status)
}

fn check_scoped_paths(path: &Path, status: &Value) -> FileResult<()> {
    let key = |p: &Path| -> FileResult<PathBuf> {
        let full = p.canonicalize().or_else(|_| std::path::absolute(p))?;
        #[cfg(windows)]
        let full = PathBuf::from(full.to_string_lossy().to_lowercase());
        Ok(full)
    };
    // A scope marker requires a usable session snapshot before an offline write.
    let invalid = "INVALID_RESPONSE: Cannot verify open project write scopes.";
    let tabs = status["session"]["tabs"].as_array().ok_or(invalid)?;
    for tab in tabs {
        let file = tab.get("path").ok_or(invalid)?;
        if file.is_null() {
            continue; // An unsaved tab has no original file to protect.
        }
        let open = file.as_str().filter(|p| !p.trim().is_empty()).ok_or(invalid)?;
        if !tab["writeScope"].is_null() && key(Path::new(open))?.starts_with(key(path)?) {
            return Err("WRITE_SCOPE: An open project has a limited write scope. Use live-stream or live-apply-ops, or write a separate copy.".into());
        }
    }
    Ok(())
}

pub fn client_request(endpoint: &str, args: &Value) -> FileResult<Value> {
    client_request_live(endpoint, args, None)
}

// Each live HTTP exchange owns a separate socket. Shutdown is the fast path;
// the reader also checks for withdrawal while waiting for a silent peer.
#[derive(Default)]
pub(crate) struct ClientConnection {
    socket: Mutex<ClientSocket>,
    family: &'static str,
}

#[derive(Default)]
enum ClientSocket {
    #[default]
    Waiting,
    Connected(TcpStream),
    Cancelled,
}

impl ClientConnection {
    pub(crate) fn for_mcp(family: &'static str) -> Self {
        Self { family, ..Self::default() }
    }

    pub(crate) fn waiting(&self) -> bool {
        live_lock(&self.socket).is_ok_and(|socket| matches!(*socket, ClientSocket::Waiting))
    }

    pub(crate) fn connected(&self) -> bool {
        live_lock(&self.socket).is_ok_and(|socket| matches!(*socket, ClientSocket::Connected(_)))
    }

    fn attach(&self, stream: &TcpStream) -> FileResult<()> {
        let mut socket = live_lock(&self.socket)?;
        if !matches!(*socket, ClientSocket::Waiting) {
            return Err("CANCELLED: Live request withdrawn.".into());
        }
        *socket = ClientSocket::Connected(stream.try_clone()?);
        Ok(())
    }

    pub(crate) fn cancel(&self) {
        // On poison this is destructive cleanup only. Never inspect a
        // poisoned connection as usable or allow it to accept another write.
        let mut socket = self.socket.lock().unwrap_or_else(|poison| {
            crate::diagnostics::record("live_bridge.cancel_poisoned");
            let socket = poison.into_inner();
            self.socket.clear_poison();
            socket
        });
        if let ClientSocket::Connected(stream) = std::mem::replace(&mut *socket, ClientSocket::Cancelled) {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

pub(crate) fn client_request_live(endpoint: &str, args: &Value, connection: Option<&ClientConnection>) -> FileResult<Value> {
    let verification = match (endpoint, args.get("verificationId")) {
        ("/status", Some(value)) => Some(value.as_str().and_then(verification_id)
            .ok_or("INVALID_ARGS: verificationId must be a hyphenated UUID v4.")?),
        _ => None,
    };
    let disc = read_discovery().ok_or("DESKTOP_UNAVAILABLE: 未检测到运行中的 PixelPen 桌面窗口。")?;
    if endpoint == "/status" {
        let result = http_exchange(&disc, "GET", endpoint, None, connection, verification);
        if let Some(connection) = connection {
            connection.cancel();
        }
        return result;
    }
    // Older desktops ignore unknown fields. Never send a guarded edit to their write endpoint.
    let endpoint = if endpoint == "/apply-ops" && (args.get("expectedRevision").is_some() || args.get("durationMs").is_some()) {
        "/apply-ops-checked"
    } else {
        endpoint
    };
    let payload = serde_json::to_vec(args)?;
    if payload.len() > MAX_HTTP_BODY {
        return Err("PAYLOAD_TOO_LARGE: 请求超过 16 MiB。".into());
    }
    let result = http_exchange(&disc, "POST", endpoint, Some(&payload), connection, None);
    // Do not keep a duplicate socket alive after a timeout or a failed read.
    if let Some(connection) = connection {
        connection.cancel();
    }
    result
}

/// The caller and the running desktop can be different versions. Reject a
/// misspelled write scope here even when an older desktop would ignore it.
/// Keep the target of a possible write in case its acknowledgement is lost.
fn validate_local_request(path: &str, body: Option<&[u8]>) -> FileResult<Option<LiveRequest>> {
    if path == "/open" {
        // Resolve a relative file in the desktop, not the MCP process.
        return Ok(Some(serde_json::from_slice(body.unwrap_or_default())?));
    }
    if matches!(path, "/stream" | "/apply-ops" | "/apply-ops-checked" | "/create") {
        let (request, action) = parse_request(path, body.unwrap_or_default())?;
        // All stream steps have receipts. Even a legacy cancel allowed on a
        // locked tab may have discarded the draft before losing its reply.
        return Ok((path == "/stream" || is_write_action(&action)).then_some(request));
    }
    Ok(None)
}

/// Keep the original message for CLI clients and the complete error object
/// (including code, retryAfterMs and commit state) for the MCP transport.
#[derive(Debug)]
pub(crate) struct LiveClientError(pub(crate) Value);

impl std::fmt::Display for LiveClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0["error"].as_str().unwrap_or("实时桥接请求失败。"))
    }
}

impl std::error::Error for LiveClientError {}

// This is a client-side failure after sending the request. A missing reply
// cannot establish whether the editor already committed the write.
fn client_reply_error(write: Option<&LiveRequest>, code: &str, reason: &str) -> crate::project_io::AppError {
    let mut message = format!("{code}: {reason}");
    let mut payload = json!({"ok": false, "code": code});
    if let Some(request) = write {
        payload["retrySafe"] = json!(false);
        message.push_str(" 写入结果尚不确定，请勿自动重复提交。");
        if let Some(id) = &request.operation_id {
            payload["operationId"] = json!(id);
            message.push_str("请用原 operationId 查询操作状态。");
        } else {
            message.push_str("请先检查目标标签的版本和草稿。");
        }
    }
    payload["error"] = Value::String(message);
    crate::project_io::AppError::external(LiveClientError(payload))
}

fn parse_http_response(response: &[u8], write: Option<&LiveRequest>) -> FileResult<Value> {
    let invalid = |reason: &str| client_reply_error(write, "INVALID_RESPONSE", reason);
    let split = response
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| invalid("来自 PixelPen 实时桥接的响应格式无效。"))?;
    let body_slice = &response[split + 4..];
    let headers = std::str::from_utf8(&response[..split])
        .map_err(|_| invalid("来自 PixelPen 实时桥接的响应头无效。"))?;
    let mut lines = headers.lines();
    let mut status = lines.next().unwrap_or_default().split_ascii_whitespace();
    let (Some("HTTP/1.0" | "HTTP/1.1"), Some(code)) = (status.next(), status.next()) else {
        return Err(invalid("来自 PixelPen 实时桥接的响应状态行无效。"));
    };
    let status = code.parse::<u16>().ok().filter(|n| code.len() == 3 && (100..600).contains(n))
        .ok_or_else(|| invalid("来自 PixelPen 实时桥接的响应状态码无效。"))?;
    for line in lines {
        if let Some((name, length)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("Content-Length")
            && length.trim().parse::<usize>().ok() != Some(body_slice.len())
        {
            return Err(invalid("PixelPen 实时桥接的响应正文与声明长度不符。"));
        }
    }
    let mut parsed: Value = serde_json::from_slice(body_slice)
        .map_err(|error| invalid(&format!("PixelPen 实时桥接返回的 JSON 无效（{error}）。")))?;
    if parsed.get("ok") == Some(&Value::Bool(false)) {
        if parsed["error"].as_str().is_none() {
            parsed["error"] = json!("实时桥接请求失败。");
        }
        crate::agent_errors::normalize_code(&mut parsed, "ERROR");
        return Err(crate::project_io::AppError::external(LiveClientError(parsed)));
    }
    if parsed.get("ok") != Some(&Value::Bool(true)) || !(200..300).contains(&status) {
        return Err(invalid("PixelPen 实时桥接未返回有效的成功回执。"));
    }
    // Earlier desktops may omit identifiers. An echoed identifier must
    // still match the submitted write before it can advance a stream.
    if let Some(request) = write {
        for (field, expected) in [
            ("operationId", request.operation_id.as_deref()),
            ("tabId", request.tab_id.as_deref()),
            ("streamId", request.stream_id.as_deref()),
        ] {
            if let Some(expected) = expected
                && parsed.get(field).is_some_and(|value| value.as_str() != Some(expected))
            {
                return Err(invalid("PixelPen 实时桥接回执与写入请求不匹配。"));
            }
        }
    }
    Ok(parsed)
}

fn http_request(
    disc: &SessionDiscovery,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
) -> FileResult<Value> {
    http_exchange(disc, method, path, body, None, None)
}

fn mcp_status_headers(
    method: &str,
    path: &str,
    connection: Option<&ClientConnection>,
    verification: Option<uuid::Uuid>,
) -> String {
    // CLI and internal scope probes have no stdio MCP connection.
    let ("GET", "/status", Some(client)) = (method, path, connection) else { return String::new() };
    let version = concat!("X-PixelPen-MCP-Version: ", env!("CARGO_PKG_VERSION"), "\r\n");
    match verification {
        Some(id) => format!("{version}X-PixelPen-MCP-Verification: {id}\r\nX-PixelPen-MCP-Family: {}\r\n", client.family),
        None => version.to_owned(),
    }
}

fn http_exchange(
    disc: &SessionDiscovery,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    connection: Option<&ClientConnection>,
    verification: Option<uuid::Uuid>,
) -> FileResult<Value> {
    let write = validate_local_request(path, body)?;
    let endpoint = std::net::SocketAddr::from(([127, 0, 0, 1], disc.port));
    let mut stream = TcpStream::connect_timeout(&endpoint, Duration::from_secs(2)).map_err(|error| {
        crate::project_io::AppError::external(LiveClientError(crate::agent_errors::envelope(
            &format!("DESKTOP_UNAVAILABLE: 无法连接到运行中的 PixelPen 窗口（端口 {}）：{error}", disc.port),
            "DESKTOP_UNAVAILABLE",
        )))
    })?;
    let _ = stream.set_nodelay(true);
    let scope_query = if connection.is_none() && path == "/status" {
        crate::project_io::operation::watch_scope_query(&stream)?
    } else { None };
    if let Some(connection) = connection {
        connection.attach(&stream)?;
    }
    // The editor may explicitly enable a longer begin/finish review. Its
    // absolute edit deadline remains authoritative even with a slower reader.
    let reply_timeout = Duration::from_secs(client_reply_timeout_secs(path, body) + 3);
    // Winsock shutdown on a duplicate handle may leave the original recv
    // blocked until the peer replies. During approval that peer is itself
    // waiting for our disconnect. Bound each wait, not the review window.
    let poll = cfg!(windows) && (connection.is_some() || scope_query.is_some());
    let read_wait = if poll { Duration::from_millis(100) } else { reply_timeout };
    stream.set_read_timeout(Some(read_wait))?;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let body_bytes = body.unwrap_or(&[]);
    let status_headers = mcp_status_headers(method, path, connection, verification);
    let header = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n{status_headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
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
    let mut reader = stream.take((MAX_HTTP_BODY + 8192) as u64);
    let mut last_progress = Instant::now();
    let check_withdrawn = || -> FileResult<()> {
        if connection.is_some_and(|client| !client.connected())
            || (scope_query.is_some() && crate::project_io::operation::stopped())
        {
            return Err("CANCELLED: Live request withdrawn.".into());
        }
        Ok(())
    };
    check_withdrawn()?;
    loop {
        let before = response.len();
        let read = reader.read_to_end(&mut response);
        // Withdrawal can wake the read with EOF, a timeout or another socket error.
        check_withdrawn()?;
        match read {
            Ok(_) => break,
            Err(error) if matches!(error.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {
                if poll && response.len() != before {
                    last_progress = Instant::now();
                } else if !poll || last_progress.elapsed() >= reply_timeout {
                    return Err(client_reply_error(
                        write.as_ref(), "TIMEOUT", &format!("等待 PixelPen 实时桥接响应超时（{error}）。"),
                    ));
                }
            }
            Err(error) if write.is_some() => {
                return Err(client_reply_error(
                    write.as_ref(), "IO", &format!("读取 PixelPen 实时桥接响应失败（{error}）。"),
                ));
            }
            Err(error) => return Err(error.into()),
        }
    }
    parse_http_response(&response, write.as_ref())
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

    // -----------------------------------------------------------------------
    // Test helpers: isolated env, mock HTTP server, discovery fixtures
    // -----------------------------------------------------------------------

    use serde::Serialize;
    use std::ffi::OsString;
    use std::net::Shutdown;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::MutexGuard;
    use std::thread::JoinHandle;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    /// Serializes tests that touch `PIXELPEN_LIVE_SESSION_FILE` and restores
    /// the outer value on drop.
    struct EnvGuard {
        _lock: MutexGuard<'static, ()>,
        previous_session_file: Option<OsString>,
    }

    impl EnvGuard {
        fn new() -> Self {
            let lock = ENV_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let previous_session_file = std::env::var_os("PIXELPEN_LIVE_SESSION_FILE");
            // Every test starts from a clean slate; Drop restores the outer state.
            unsafe { std::env::remove_var("PIXELPEN_LIVE_SESSION_FILE") };
            Self {
                _lock: lock,
                previous_session_file,
            }
        }

        fn use_session_file(&self, path: &Path) {
            unsafe { std::env::set_var("PIXELPEN_LIVE_SESSION_FILE", path) };
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            unsafe {
                match &self.previous_session_file {
                    Some(value) => std::env::set_var("PIXELPEN_LIVE_SESSION_FILE", value),
                    None => std::env::remove_var("PIXELPEN_LIVE_SESSION_FILE"),
                }
            }
        }
    }

    fn discovery(pid: u32, port: u16, token: &str, started_at_ms: u64) -> SessionDiscovery {
        SessionDiscovery {
            pid,
            port,
            token: token.to_string(),
            version: "test-1.0".to_string(),
            started_at_ms,
        }
    }

    #[test]
    fn hub_distinguishes_an_active_listener_from_the_default_window() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("session.json");
        let local = discovery(12, 9080, "local", 100);
        assert_eq!(discovery_state(None, &path), "inactive");
        assert_eq!(discovery_state(Some(&local), &path), "unavailable");
        write_json(&path, &local);
        assert_eq!(discovery_state(Some(&local), &path), "current");
        write_json(&path, &discovery(13, 9081, "other", 101));
        assert_eq!(discovery_state(Some(&local), &path), "otherWindow");
        for stale in [discovery(12, 9080, "local", 99), discovery(12, 9080, "stale", 100),
            discovery(12, 9081, "local", 100)] {
            write_json(&path, &stale);
            assert_eq!(discovery_state(Some(&local), &path), "unavailable");
        }
        fs::write(&path, b"{").unwrap();
        assert_eq!(discovery_state(Some(&local), &path), "unavailable");
    }

    #[test]
    fn hub_versions_are_bounded_informational_labels() {
        assert_eq!(status_version("1.7.1-rc.1+build").as_deref(), Some("1.7.1-rc.1+build"));
        for invalid in ["", "unknown", "1.7.1\nextra", "7 1", &"9".repeat(49)] {
            assert_eq!(status_version(invalid), None);
        }
    }

    #[test]
    fn verification_requires_an_explicit_mcp_status_request() {
        let id = uuid::Uuid::new_v4();
        let client = ClientConnection::for_mcp("dsh");
        assert!(mcp_status_headers("GET", "/status", None, Some(id)).is_empty());
        assert!(mcp_status_headers("POST", "/inspect", Some(&client), Some(id)).is_empty());
        let ordinary = mcp_status_headers("GET", "/status", Some(&client), None);
        assert_eq!(ordinary, concat!("X-PixelPen-MCP-Version: ", env!("CARGO_PKG_VERSION"), "\r\n"));

        let mut received = McpStatusHeaders::default();
        for line in mcp_status_headers("GET", "/status", Some(&client), Some(id)).lines() {
            let (key, value) = line.split_once(": ").unwrap();
            received.read(&key.to_ascii_lowercase(), value);
        }
        assert_eq!(received.receipt(), Some((id, env!("CARGO_PKG_VERSION"), "dsh")));
        received.read("x-pixelpen-mcp-verification", &id.to_string());
        assert!(received.receipt().is_none());
    }

    #[test]
    fn poisoned_client_connection_is_cancelled_and_unpoisoned() {
        let client = ClientConnection::for_mcp("test");
        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = client.socket.lock().unwrap();
            panic!("injected client cancellation failure");
        }));
        assert!(panic_result.is_err());

        client.cancel();
        assert!(!client.waiting());
        assert!(!client.connected());
        assert!(!client.socket.is_poisoned());
    }

    #[test]
    fn verification_requires_uuid_v4_and_version_and_filters_family() {
        for invalid in [
            "123e4567-e89b-12d3-a456-426614174000", "123e4567-e89b-42d3-7456-426614174000",
            "123e4567e89b42d3a456426614174000", "123e4567-e89b-42d3-a456-426614174000\n",
        ] {
            assert!(verification_id(invalid).is_none());
        }
        let mut received = McpStatusHeaders::default();
        received.read("x-pixelpen-mcp-verification", "123E4567-E89B-42D3-A456-426614174000");
        assert!(received.receipt().is_none());
        received.read("x-pixelpen-mcp-version", "1.7.1");
        received.read("x-pixelpen-mcp-family", "unrecognized user-supplied name");
        assert_eq!(received.receipt().unwrap().2, "");
    }

    fn write_json(path: &Path, value: &impl Serialize) {
        if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }

    fn free_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        port
    }

    #[derive(Debug, Clone)]
    struct MockRequest {
        method: String,
        path: String,
        auth: String,
        body: String,
    }

    enum MockReply {
        Json(u16, Value),
        Disconnect,
    }

    /// Minimal real TCP HTTP/1.1 mock. Every accepted connection is served on
    /// its own worker thread; `Drop` stops the accept loop and joins it.
    struct MockServer {
        port: u16,
        hits: Arc<AtomicUsize>,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl MockServer {
        fn start<F>(responder: F) -> Self
        where
            F: Fn(&MockRequest) -> MockReply + Send + Sync + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock listener");
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let hits = Arc::new(AtomicUsize::new(0));
            let stop = Arc::new(AtomicBool::new(false));
            let hits_bg = Arc::clone(&hits);
            let stop_bg = Arc::clone(&stop);
            let responder = Arc::new(responder);
            let thread = thread::spawn(move || {
                let mut workers: Vec<JoinHandle<()>> = Vec::new();
                while !stop_bg.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            hits_bg.fetch_add(1, Ordering::SeqCst);
                            let responder = Arc::clone(&responder);
                            workers.push(thread::spawn(move || {
                                let _ = serve_mock_client(stream, &*responder);
                            }));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(_) => thread::sleep(Duration::from_millis(2)),
                    }
                }
                for worker in workers {
                    let _ = worker.join();
                }
            });
            Self {
                port,
                hits,
                stop,
                thread: Some(thread),
            }
        }

        fn hits(&self) -> usize {
            self.hits.load(Ordering::SeqCst)
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn serve_mock_client<F>(stream: TcpStream, responder: &F) -> std::io::Result<()>
    where
        F: Fn(&MockRequest) -> MockReply,
    {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
        let mut writer = stream.try_clone()?;
        let mut reader = BufReader::new(stream);
        let mut request_line = String::new();
        if reader.read_line(&mut request_line)? == 0 {
            return Ok(());
        }
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let mut content_length = 0usize;
        let mut auth = String::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            let header = line.trim();
            if header.is_empty() {
                break;
            }
            if let Some((key, value)) = header.split_once(':') {
                match key.trim().to_ascii_lowercase().as_str() {
                    "content-length" => content_length = value.trim().parse().unwrap_or(0),
                    "authorization" => auth = value.trim().to_string(),
                    _ => {}
                }
            }
        }
        let mut body = vec![0u8; content_length];
        if content_length > 0 {
            reader.read_exact(&mut body)?;
        }
        let request = MockRequest {
            method,
            path,
            auth,
            body: String::from_utf8_lossy(&body).into_owned(),
        };
        match responder(&request) {
            MockReply::Json(status, value) => {
                let payload = serde_json::to_vec(&value).unwrap();
                let reason = match status {
                    200 => "OK",
                    400 => "Bad Request",
                    500 => "Internal Server Error",
                    _ => "Status",
                };
                let head = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                writer.write_all(head.as_bytes())?;
                writer.write_all(&payload)?;
                writer.flush()?;
                // The mock client reads to EOF. Signal it before dropping the
                // duplicated socket handles, then let the peer close its side.
                writer.shutdown(std::net::Shutdown::Write)?;
                let _ = reader.read(&mut [0; 1]);
            }
            MockReply::Disconnect => {
                let _ = writer.shutdown(Shutdown::Both);
            }
        }
        Ok(())
    }

    fn status_server(pid: u32, version: &'static str) -> impl Fn(&MockRequest) -> MockReply + Send + Sync + 'static {
        move |request| {
            if request.method == "GET" && request.path == "/status" {
                MockReply::Json(
                    200,
                    json!({"ok": true, "pid": pid, "version": version, "session": {}}),
                )
            } else {
                MockReply::Json(
                    404,
                    json!({"ok": false, "code": "NOT_FOUND", "error": "NOT_FOUND: unexpected request"}),
                )
            }
        }
    }

    // -----------------------------------------------------------------------
    // Single-instance client requests and streaming
    // -----------------------------------------------------------------------

    fn stream_op() -> Value {
        json!({"op":"setPixels","pixels":[{"x":0,"y":1,"color":"#aaaaaa"}]})
    }

    #[test]
    fn client_get_status_reads_the_single_discovery_without_tokens() {
        let env = EnvGuard::new();
        let dir = tempfile::tempdir().unwrap();
        let main_path = dir.path().join("live-session.json");
        let server = MockServer::start(status_server(111, "ver-main"));
        let disc = discovery(111, server.port, "SECRET-main-token", 500);
        write_json(&main_path, &disc);
        env.use_session_file(&main_path);

        let reply = client_get_status().expect("status succeeds");
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["pid"], 111);
        assert_eq!(reply["session"], json!({}));
        assert!(reply.get("instances").is_none(), "single-instance status has no instance list");
        let serialized = serde_json::to_string(&reply).unwrap();
        assert!(!serialized.contains("SECRET-main-token"));
        assert!(!serialized.to_ascii_lowercase().contains("token"));
        assert_eq!(server.hits(), 1);
    }

    #[test]
    fn client_request_uses_the_discovered_bridge_and_surfaces_errors() {
        for disconnect in [false, true] {
            let env = EnvGuard::new();
            let dir = tempfile::tempdir().unwrap();
            let main_path = dir.path().join("live-session.json");
            let server = MockServer::start(move |request: &MockRequest| {
                assert_eq!(request.auth, "Bearer SECRET-live");
                if disconnect {
                    MockReply::Disconnect
                } else {
                    MockReply::Json(
                        200,
                        json!({"ok": false, "code": "BUSY", "error": "BUSY: Editor is busy."}),
                    )
                }
            });
            write_json(&main_path, &discovery(111, server.port, "SECRET-live", 500));
            env.use_session_file(&main_path);

            let error = client_request("/inspect", &json!({})).unwrap_err().to_string();
            if disconnect {
                assert!(error.contains("INVALID_RESPONSE"), "{error}");
            } else {
                assert_eq!(error, "BUSY: Editor is busy.");
            }
            assert!(!error.contains("SECRET"));
            assert_eq!(server.hits(), 1);
        }
    }

    fn stream_server() -> impl Fn(&MockRequest) -> MockReply + Send + Sync + 'static {
        |request| {
            if request.path != "/stream" {
                return MockReply::Json(
                    404,
                    json!({"ok": false, "code": "NOT_FOUND", "error": "NOT_FOUND: unexpected request"}),
                );
            }
            let Ok(body) = serde_json::from_str::<Value>(&request.body) else {
                return MockReply::Json(
                    400,
                    json!({"ok": false, "code": "INVALID_ARGS", "error": "INVALID_ARGS: bad body"}),
                );
            };
            match body["action"].as_str().unwrap_or("") {
                "begin" => MockReply::Json(
                    200,
                    json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "nextSeq": 1}),
                ),
                "append" => MockReply::Json(
                    200,
                    json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "nextSeq": 2}),
                ),
                "finish" => MockReply::Json(
                    200,
                    json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "revision": 1, "changed": true}),
                ),
                "interrupt" => MockReply::Json(
                    200,
                    json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1"}),
                ),
                _ => MockReply::Json(
                    400,
                    json!({"ok": false, "code": "INVALID_ARGS", "error": "INVALID_ARGS: unknown action"}),
                ),
            }
        }
    }

    #[test]
    fn stream_run_uses_the_single_discovered_bridge() {
        let env = EnvGuard::new();
        let dir = tempfile::tempdir().unwrap();
        let main_path = dir.path().join("live-session.json");
        let live = MockServer::start(stream_server());
        write_json(&main_path, &discovery(111, live.port, "SECRET-live", 500));
        env.use_session_file(&main_path);

        let input = format!("[{}]", stream_op());
        let reply = stream::run(
            json!({"tabId": "tab-1", "expectedRevision": 0, "label": "Draw"}),
            input.as_bytes(),
        )
        .expect("stream completes against the discovered bridge");
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["revision"], 1);
        assert_eq!(live.hits(), 3);
    }

    #[test]
    fn stream_client_begin_pins_a_given_discovery_for_the_demo() {
        let server = MockServer::start(stream_server());
        let disc = discovery(111, server.port, "SECRET-demo", 0);
        let mut client = stream::Client::begin(
            &disc,
            json!({"tabId": "tab-1", "expectedRevision": 0, "label": "Demo"}),
        )
        .unwrap();
        client.append(stream_op()).unwrap();
        client.finish().unwrap();
        assert_eq!(server.hits(), 3);
    }

    // -----------------------------------------------------------------------
    // P2-4: per-tab read-only precheck
    // -----------------------------------------------------------------------

    fn parse_for(endpoint: &str, body: Value) -> (LiveRequest, LiveAction) {
        parse_request(endpoint, &serde_json::to_vec(&body).unwrap()).expect("valid request")
    }

    fn locked_snapshot() -> LiveSessionSnapshot {
        let tab = |id: &str, locked: bool| LiveTabSummary {
            id: id.to_string(),
            agent_locked: locked,
            ..Default::default()
        };
        LiveSessionSnapshot {
            active_tab_id: Some("tab-locked".into()),
            review_mode: false,
            agent_tab_id: Some("tab-agent".into()),
            tabs: vec![
                tab("tab-locked", true),
                tab("tab-agent", false),
                tab("tab-free", false),
            ],
            updated_at_ms: 1,
            read_only: false,
        }
    }

    #[test]
    fn live_create_requires_intent_valid_geometry_and_no_file_target() {
        let base = json!({"intent":"firstDrawing","kind":"sprite","width":32,"height":16});
        for change in [
            json!({"intent":"verify"}), json!({"width":0}), json!({"height":1025}),
            json!({"kind":"animation"}), json!({"kind":"animation","frames":513}),
            json!({"kind":"animation","frames":8,"fps":0}), json!({"tileSize":16}),
            json!({"kind":"material3d","tileSize":7}), json!({"kind":"material3d","fps":8}),
            json!({"frames":1}), json!({"path":"x.pxp"}), json!({"outputPath":"x.pxp"}),
            json!({"tabId":"existing"}), json!({"name":"  "}), json!({"expectedTabIds":["a"]}),
            json!({"intent":"newProject","expectedTabIds":["a","a"]}), json!({"operationId":"a b"}),
        ] {
            let mut input = base.clone();
            input.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            assert!(parse_request("/create", &serde_json::to_vec(&input).unwrap()).is_err(), "{input}");
        }
        for field in ["intent", "kind", "width", "height"] {
            let mut input = base.clone();
            input.as_object_mut().unwrap().remove(field);
            assert!(parse_request("/create", &serde_json::to_vec(&input).unwrap()).is_err());
        }
        for body in [
            json!({"intent":"firstDrawing","kind":"animation","width":64,"height":64,"frames":6,"fps":12}),
            json!({"intent":"firstDrawing","kind":"material3d","width":96,"height":64,"tileSize":32}),
            json!({"intent":"firstDrawing","kind":"material3d","width":128,"height":128}),
        ] {
            let (_, LiveAction::Create(spec)) = parse_for("/create", body.clone()) else { panic!() };
            assert_eq!(serde_json::to_value(spec).unwrap()["kind"], body["kind"]);
        }
    }

    #[test]
    fn live_create_checks_the_workspace_not_the_active_tab() {
        let body = json!({"intent":"firstDrawing","kind":"sprite","width":32,"height":32,"operationId":"new-1"});
        let (req, action) = parse_for("/create", body);
        let LiveAction::Create(spec) = &action else { panic!() };
        let mut session = locked_snapshot();
        assert!(!spec.matches(&session));
        assert!(is_write_action(&action));
        assert_eq!(AuditMeta::from_action(&action, None).unwrap().source, "create");
        let (_, LiveAction::Create(explicit)) = parse_for("/create", json!({
            "intent":"newProject","kind":"sprite","width":32,"height":32,
            "expectedTabIds":["tab-free","tab-locked","tab-agent"]
        })) else { panic!() };
        assert!(explicit.matches(&session));
        session.agent_tab_id = None;
        assert!(read_only_violation(&action, &req, &session).is_none());
        session.read_only = true;
        assert!(read_only_violation(&action, &req, &session).is_some());
        session.tabs.clear();
        assert!(!spec.matches(&session));
        session.active_tab_id = None;
        assert!(spec.matches(&session));
        assert!(!explicit.matches(&session));
        for endpoint in ["/create", "/open"] {
            assert_eq!(client_reply_timeout_secs(endpoint, Some(b"{}")), 120);
        }
    }

    #[test]
    fn read_only_precheck_blocks_writes_to_locked_tabs() {
        let snapshot = locked_snapshot();
        let op = stream_op();
        let blocked = |endpoint: &str, body: Value| -> bool {
            let (request, action) = parse_for(endpoint, body);
            read_only_violation(&action, &request, &snapshot).is_some()
        };

        // Explicit tabId wins; the error is READ_ONLY-coded for the HTTP envelope.
        let (request, action) =
            parse_for("/apply-ops", json!({"tabId": "tab-locked", "ops": [op.clone()]}));
        let message = read_only_violation(&action, &request, &snapshot).expect("locked tab blocks writes");
        assert!(message.starts_with("READ_ONLY: "), "{message}");
        assert!(blocked(
            "/apply-ops",
            json!({"tabId": "tab-locked", "ops": [op.clone()]})
        ));
        // Dry runs and unprotected tabs pass.
        assert!(!blocked(
            "/apply-ops",
            json!({"tabId": "tab-locked", "dryRun": true, "ops": [op.clone()]})
        ));
        assert!(!blocked(
            "/apply-ops",
            json!({"tabId": "tab-free", "ops": [op.clone()]})
        ));
        // No tabId and no path: agentTabId first, then the active tab.
        assert!(!blocked("/apply-ops", json!({"ops": [op.clone()]})));
        let mut active_locked = snapshot.clone();
        active_locked.agent_tab_id = None;
        let (request, action) = parse_for("/apply-ops", json!({"ops": [op.clone()]}));
        assert!(read_only_violation(&action, &request, &active_locked).is_some());
        // Path-only requests defer to the frontend's precise path match.
        let (request, action) =
            parse_for("/apply-ops", json!({"path": "C:/projects/a.pxp", "ops": [op.clone()]}));
        assert!(read_only_violation(&action, &request, &snapshot).is_none());

        // Stream writes are blocked on a locked tab, explicit or default target.
        assert!(blocked("/stream", json!({"tabId": "tab-locked", "action": "begin"})));
        assert!(blocked(
            "/stream",
            json!({"tabId": "tab-locked", "streamId": "s-1", "action": "append", "seq": 1, "ops": [stream_op()]})
        ));
        assert!(blocked(
            "/stream",
            json!({"tabId": "tab-locked", "streamId": "s-1", "action": "finish", "seq": 2})
        ));
        assert!(!blocked("/stream", json!({"tabId": "tab-free", "action": "begin"})));
        let (request, action) = parse_for("/stream", json!({"action": "begin"}));
        assert!(read_only_violation(&action, &request, &snapshot).is_none());
        let (request, action) = parse_for("/stream", json!({"action": "begin"}));
        assert!(read_only_violation(&action, &request, &active_locked).is_some());

        // Read-only endpoints and stream control messages are always allowed.
        for (endpoint, body) in [
            ("/inspect", json!({"tabId": "tab-locked"})),
            ("/preview", json!({"tabId": "tab-locked"})),
            ("/compare", json!({"tabId": "tab-locked"})),
            (
                "/stream",
                json!({"tabId": "tab-locked", "streamId": "s-1", "action": "cancel"}),
            ),
            (
                "/stream",
                json!({"tabId": "tab-locked", "streamId": "s-1", "action": "interrupt"}),
            ),
            (
                "/stream",
                json!({"tabId": "tab-locked", "streamId": "s-1", "action": "heartbeat"}),
            ),
        ] {
            assert!(!blocked(endpoint, body), "{endpoint} must stay allowed");
        }

        // /open is read-only even though it targets a path, not a tab.
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("a.pxp");
        fs::write(&project, b"pxp").unwrap();
        assert!(!blocked("/open", json!({"path": project.to_string_lossy()})));
    }

    #[test]
    fn live_session_state_round_trips_agent_locked_camel_case() {
        let snapshot = locked_snapshot();
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["tabs"][0]["agentLocked"], true);
        assert_eq!(value["tabs"][1]["agentLocked"], false);
        let decoded: LiveSessionSnapshot = serde_json::from_value(value).unwrap();
        assert!(decoded.tabs[0].agent_locked);
        // An older frontend that omits the field still deserializes (default false).
        let legacy = json!({
            "activeTabId": "tab-1", "agentTabId": null, "updatedAtMs": 1, "readOnly": false,
            "tabs": [{
                "id": "tab-1", "name": "n", "tabTitle": "t", "path": null, "width": 1, "height": 1,
                "frameCount": 1, "layerCount": 1, "activeFrame": 0, "activeLayer": 0,
                "dirty": false, "revision": 0, "activeLayerId": "l", "drawing": null
            }]
        });
        let decoded: LiveSessionSnapshot = serde_json::from_value(legacy).unwrap();
        assert!(!decoded.tabs[0].agent_locked);
    }

    // -----------------------------------------------------------------------
    // P2-4: audit ring, audit entry points and /status recentAudit data
    // -----------------------------------------------------------------------

    fn audit_meta(
        source: &'static str,
        tab_id: Option<&str>,
        label: Option<&str>,
        op_count: usize,
    ) -> AuditMeta {
        AuditMeta {
            source,
            tab_id: tab_id.map(str::to_owned),
            label: label.map(str::to_owned),
            op_count,
        }
    }

    fn entry_for(index: u64) -> AgentAuditEntry {
        AgentAuditEntry {
            at_ms: index,
            tab_id: Some(format!("tab-{index}")),
            label: None,
            source: "stream".into(),
            op_count: index as usize,
            result: "ok".into(),
            revision: Some(index),
            error_code: None,
        }
    }

    fn pending_entry(
        meta: Option<AuditMeta>,
        awaiting_commit: Option<Value>,
    ) -> (PendingOpEntry, mpsc::Receiver<Result<Value, String>>) {
        let (tx, rx) = mpsc::channel();
        (
            PendingOpEntry {
                action: None,
                deadline: Instant::now() + Duration::from_secs(60),
                awaiting_commit,
                draft_candidate: None,
                tx,
                meta,
            },
            rx,
        )
    }

    #[test]
    fn poisoned_live_lock_preserves_the_protected_value() {
        let state = Mutex::new(HashMap::from([(String::from("kept"), 7u8)]));
        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut guard = state.lock().unwrap();
            guard.insert("updated".into(), 9);
            panic!("injected live state failure");
        }));
        assert!(panic_result.is_err());

        let guard = live_lock(&state).expect("poisoned live state is recoverable");
        assert_eq!(guard.get("kept"), Some(&7));
        assert_eq!(guard.get("updated"), Some(&9));
        drop(guard);
        assert!(!state.is_poisoned());
    }

    #[test]
    fn poisoned_watch_registry_keeps_entries_for_the_next_scan() {
        let path = PathBuf::from("watch-target.pxp");
        let watched = Mutex::new(HashMap::from([(path.clone(), WatchedFile::new(&path))]));
        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = watched.lock().unwrap();
            panic!("injected watcher failure");
        }));
        assert!(panic_result.is_err());

        let mut guard = live_lock(&watched).expect("poisoned watcher state is recoverable");
        assert!(guard.get_mut(&path).is_some_and(|watch| watch.observe(None)));
        drop(guard);
        assert!(live_lock(&watched).unwrap().contains_key(&path));
    }

    #[test]
    fn poisoned_pending_and_audit_locks_still_complete_once() {
        let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 1)), None);
        let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
        let audit = Mutex::new(AuditRing::new(8));
        for result in [
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = pending.lock().unwrap();
                panic!("injected pending failure");
            })),
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = audit.lock().unwrap();
                panic!("injected audit failure");
            })),
        ] {
            assert!(result.is_err());
        }

        reject_gui_request(
            &pending,
            &audit,
            "r",
            "rejected after lock recovery".into(),
            None,
            None,
            None,
        )
        .expect("poisoned pending and audit state are recoverable");
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
            "rejected after lock recovery"
        );
        assert!(live_lock(&pending).unwrap().is_empty());
        assert_eq!(live_lock(&audit).unwrap().recent(8).len(), 1);

        // A frontend retry cannot create a second sender reply or audit line.
        reject_pending_entry(&pending, &audit, "r", "retry after completion".into());
        assert!(rx.try_recv().is_err());
        assert_eq!(live_lock(&audit).unwrap().recent(8).len(), 1);
    }

    #[test]
    fn poisoned_audit_lock_still_publishes_the_operation_receipt() {
        let mut ring = AuditRing::new(8);
        ring.runtime
            .admit(
                "r",
                runtime::Admission {
                    operation: Some("op".into()),
                    tab: Some("target".into()),
                    stream: None,
                    lane: runtime::Lane::Write,
                    endpoint: "apply",
                    bytes: 12,
                    signature: 4,
                },
            )
            .unwrap();
        let audit = Mutex::new(ring);
        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = audit.lock().unwrap();
            panic!("injected audit receipt failure");
        }));
        assert!(panic_result.is_err());

        finish_request(&audit, "r", Err("TIMEOUT: editor did not reply"));
        let guard = live_lock(&audit).unwrap();
        assert_eq!(guard.runtime.lookup("op")["state"], "expired");
        drop(guard);
        finish_request(&audit, "r", Err("CANCELLED: duplicate completion"));
        assert_eq!(live_lock(&audit).unwrap().runtime.lookup("op")["state"], "expired");
    }

    #[test]
    fn command_panics_and_expected_rejections_have_distinct_envelopes() {
        let failed = live_ipc::<()>(|| panic!("injected failure")).unwrap_err();
        assert_eq!(failed["code"], "INTERNAL");
        assert!(!failed.to_string().contains("injected"));
        assert_eq!(live_ipc::<()>(|| Err("EXPIRED: Too late.".into())).unwrap_err()["code"], "EXPIRED");
        assert_eq!(live_ipc(|| Ok(123)), Ok(123));
    }

    #[test]
    fn structured_rejection_keeps_original_text_and_has_one_terminal_outcome() {
        let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 3)), None);
        let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
        let audit = Mutex::new(AuditRing::new(8));
        let message = "工程版本已变化，请重新确认。";
        for _ in 0..2 {
            reject_gui_request(
                &pending,
                &audit,
                "r",
                message.into(),
                Some("REVISION_CONFLICT".into()),
                Some(false),
                Some(json!({"revision": 9})),
            )
            .unwrap();
        }
        let reply = rx.try_recv().unwrap().unwrap();
        assert_eq!(
            reply,
            json!({"ok":false, "code":"REVISION_CONFLICT", "error":message,
            "retryable":false, "details":{"revision":9}})
        );
        assert!(rx.try_recv().is_err());
        let logged = audit.lock().unwrap().recent(8);
        assert_eq!(logged.len(), 1);
        assert_eq!(logged[0].error_code.as_deref(), Some("REVISION_CONFLICT"));
    }

    #[test]
    fn lost_gui_ack_releases_admission_only_after_grace_and_never_claims_safe_retry() {
        let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 1)), None);
        let deadline = entry.deadline;
        let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
        let mut ring = AuditRing::new(8);
        ring.runtime
            .admit(
                "r",
                runtime::Admission {
                    operation: Some("op".into()),
                    tab: Some("target".into()),
                    stream: Some("s".into()),
                    lane: runtime::Lane::Write,
                    endpoint: "stream",
                    bytes: 12,
                    signature: 9,
                },
            )
            .unwrap();
        ring.runtime.claim("r");
        let audit = Mutex::new(ring);
        reap_orphaned_requests(&pending, &audit, deadline + Duration::from_secs(60));
        assert!(rx.try_recv().is_err());
        assert_eq!(audit.lock().unwrap().runtime.lookup("op")["state"], "committing");
        reap_orphaned_requests(&pending, &audit, deadline + Duration::from_secs(301));
        assert!(rx.try_recv().unwrap().unwrap_err().starts_with("UNKNOWN:"));
        let receipt = audit.lock().unwrap().runtime.lookup("op");
        assert_eq!(receipt["state"], "unknown");
        assert_eq!(receipt["retrySafe"], false);
        assert_eq!(audit.lock().unwrap().recent(8).len(), 1);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn audit_ring_keeps_the_newest_200_entries_newest_first() {
        let mut ring = AuditRing::new(AGENT_AUDIT_CAPACITY);
        assert_eq!(AGENT_AUDIT_CAPACITY, 200);
        for index in 0..205u64 {
            ring.record(entry_for(index));
        }
        let recent = ring.recent(AGENT_AUDIT_CAPACITY);
        assert_eq!(recent.len(), 200);
        assert_eq!(recent.first().unwrap().at_ms, 204);
        assert_eq!(recent.last().unwrap().at_ms, 5, "oldest entries must be evicted");
        let top = ring.recent(RECENT_AUDIT_LIMIT);
        assert_eq!(top.len(), 10);
        assert_eq!(
            top.iter().map(|entry| entry.at_ms).collect::<Vec<_>>(),
            vec![204, 203, 202, 201, 200, 199, 198, 197, 196, 195]
        );
        // The command helper (agent_audit_log) reads the same ring newest-first.
        let command_view = ring.recent(AGENT_AUDIT_CAPACITY);
        assert_eq!(command_view.first().unwrap().at_ms, 204);
        assert_eq!(command_view.len(), 200);

        // Serialized shape is camelCase with explicit nulls for absent optional data.
        let value = serde_json::to_value(AgentAuditEntry {
            at_ms: 7,
            tab_id: None,
            label: None,
            source: "open".into(),
            op_count: 0,
            result: "error".into(),
            revision: None,
            error_code: Some("READ_ONLY".into()),
        })
        .unwrap();
        assert_eq!(
            value,
            json!({
                "atMs": 7, "tabId": null, "label": null, "source": "open", "opCount": 0,
                "result": "error", "revision": null, "errorCode": "READ_ONLY"
            })
        );
    }

    #[test]
    fn confirm_stream_records_open_and_stream_replies_with_meta_op_count() {
        let pending = Mutex::new(HashMap::new());
        let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));

        // /open: the reply has no streamId and reports its own tabId/revision.
        let (entry, rx) = pending_entry(Some(audit_meta("open", None, None, 0)), None);
        pending.lock().unwrap().insert("open-1".to_string(), entry);
        confirm_stream_entry(
            &pending,
            &audit,
            "open-1",
            json!({"ok": true, "tabId": "tab-9", "revision": 3, "created": true}),
        )
        .unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());

        // /stream: per-step opCount comes from the request metadata, never the
        // editor's cumulative opCount in the reply.
        let (entry, rx) = pending_entry(
            Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 4)),
            None,
        );
        pending.lock().unwrap().insert("stream-1".to_string(), entry);
        confirm_stream_entry(
            &pending,
            &audit,
            "stream-1",
            json!({"ok": true, "action": "append", "tabId": "tab-7", "revision": 12, "opCount": 99}),
        )
        .unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());
        // A reply without tabId falls back to the request's target tab.
        let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("tab-2"), None, 1)), None);
        pending.lock().unwrap().insert("stream-2".to_string(), entry);
        confirm_stream_entry(&pending, &audit, "stream-2", json!({"ok": true, "revision": 13}))
            .unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());
        assert!(pending.lock().unwrap().is_empty());

        let log = audit.lock().unwrap().recent(10);
        assert_eq!(log.len(), 3);
        assert_eq!(
            (
                log[2].source.as_str(),
                log[2].result.as_str(),
                log[2].tab_id.as_deref(),
                log[2].revision,
                log[2].op_count,
                log[2].error_code.as_deref()
            ),
            ("open", "ok", Some("tab-9"), Some(3), 0, None)
        );
        assert_eq!(
            (
                log[1].source.as_str(),
                log[1].tab_id.as_deref(),
                log[1].op_count,
                log[1].label.as_deref(),
                log[1].revision,
                log[1].error_code.as_deref()
            ),
            ("stream", Some("tab-7"), 4, Some("Draw"), Some(12), None)
        );
        assert_eq!(log[0].tab_id.as_deref(), Some("tab-2"));
        assert_eq!(log[0].revision, Some(13));
        assert_eq!(log[0].op_count, 1);
        assert!(log[0].error_code.is_none());
    }

    #[test]
    fn confirm_and_reject_record_apply_audits() {
        let pending = Mutex::new(HashMap::new());
        let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));

        let (entry, rx) = pending_entry(
            Some(audit_meta("apply", Some("tab-meta"), Some("Strokes"), 3)),
            Some(json!({"ok": true, "tabId": "tab-reply", "revision": 5})),
        );
        pending.lock().unwrap().insert("apply-1".to_string(), entry);
        confirm_op_entry(&pending, &audit, "apply-1", 6, "instant").unwrap();
        let reply = rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        assert_eq!(reply["revision"], 6);
        assert_eq!(reply["previousRevision"], 5);
        assert_eq!(reply["changed"], true);
        assert_eq!(reply["playback"], "instant");
        assert!(pending.lock().unwrap().is_empty());
        // A delayed frontend retry must be idempotent after the commit has
        // already consumed the pending sender.
        let audit_count = audit.lock().unwrap().recent(10).len();
        confirm_op_entry(&pending, &audit, "apply-1", 6, "instant").unwrap();
        assert!(rx.try_recv().is_err());
        assert_eq!(audit.lock().unwrap().recent(10).len(), audit_count);

        let (entry, rx) = pending_entry(
            Some(audit_meta("apply", Some("tab-meta"), Some("Strokes"), 2)),
            Some(json!({"ok": true, "tabId": "tab-reply", "revision": 8})),
        );
        pending.lock().unwrap().insert("apply-2".to_string(), entry);
        reject_pending_entry(
            &pending,
            &audit,
            "apply-2",
            "REVISION_CONFLICT: Expected 8, got 9.".into(),
        );
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
            "REVISION_CONFLICT: Expected 8, got 9."
        );
        assert!(pending.lock().unwrap().is_empty());

        // Confirming without an awaiting commit removes the entry and records an error.
        let (entry, rx) = pending_entry(Some(audit_meta("apply", Some("tab-meta"), None, 1)), None);
        pending.lock().unwrap().insert("apply-3".to_string(), entry);
        assert_eq!(
            confirm_op_entry(&pending, &audit, "apply-3", 2, "instant").unwrap_err(),
            "没有等待确认的画布编辑。"
        );
        assert_eq!(
            confirm_op_entry(&pending, &audit, "apply-3", 2, "instant").unwrap_err(),
            "没有等待确认的画布编辑。"
        );
        assert!(rx.try_recv().is_err());
        // Unknown and already-consumed requests do not add audit lines.
        assert!(confirm_stream_entry(&pending, &audit, "missing", json!({"ok": true})).is_err());
        assert_eq!(pending.lock().unwrap().len(), 0);

        let log = audit.lock().unwrap().recent(10);
        assert_eq!(log.len(), 3);
        assert_eq!(
            (
                log[2].source.as_str(),
                log[2].result.as_str(),
                log[2].tab_id.as_deref(),
                log[2].revision,
                log[2].op_count,
                log[2].label.as_deref(),
                log[2].error_code.as_deref()
            ),
            ("apply", "ok", Some("tab-reply"), Some(6), 3, Some("Strokes"), None)
        );
        assert_eq!(
            (
                log[1].result.as_str(),
                log[1].error_code.as_deref(),
                log[1].revision,
                log[1].tab_id.as_deref(),
                log[1].op_count,
                log[1].label.as_deref()
            ),
            ("error", Some("REVISION_CONFLICT"), Some(8), Some("tab-meta"), 2, Some("Strokes"))
        );
        assert_eq!(
            (
                log[0].result.as_str(),
                log[0].error_code.as_deref(),
                log[0].revision,
                log[0].tab_id.as_deref()
            ),
            ("error", Some("ERROR"), None, Some("tab-meta"))
        );
    }

    #[test]
    fn completed_outcomes_and_compare_results_are_audited() {
        let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
        // Dry-run apply replies travel straight through the pending channel and
        // are audited once; inspect/preview carry no metadata and are skipped.
        record_completed_outcome(
            &audit,
            &Some(audit_meta("apply", Some("tab-1"), Some("Dry"), 2)),
            &Ok(json!({"ok": true, "tabId": "tab-2", "revision": 4, "changed": false})),
            100,
        );
        record_completed_outcome(&audit, &None, &Ok(json!({"ok": true})), 101);
        record_completed_outcome(
            &audit,
            &Some(audit_meta("apply", Some("tab-1"), None, 2)),
            &Err("PAYLOAD_TOO_LARGE: too big".to_string()),
            102,
        );
        record_compare_audit(&audit, Some("tab-c".into()), Some(9), None);
        record_compare_audit(&audit, Some("tab-c".into()), Some(9), Some("NO_BASELINE: missing"));
        record_compare_audit(&audit, Some("tab-c".into()), Some(9), Some("plain failure"));

        let log = audit.lock().unwrap().recent(10);
        assert_eq!(log.len(), 5);
        assert_eq!(
            (
                log[4].source.as_str(),
                log[4].result.as_str(),
                log[4].tab_id.as_deref(),
                log[4].revision,
                log[4].op_count,
                log[4].label.as_deref(),
                log[4].error_code.as_deref()
            ),
            ("apply", "ok", Some("tab-2"), Some(4), 2, Some("Dry"), None)
        );
        assert_eq!(
            (
                log[3].result.as_str(),
                log[3].error_code.as_deref(),
                log[3].revision,
                log[3].tab_id.as_deref(),
                log[3].op_count
            ),
            ("error", Some("PAYLOAD_TOO_LARGE"), None, Some("tab-1"), 2)
        );
        assert_eq!(
            (
                log[2].source.as_str(),
                log[2].result.as_str(),
                log[2].tab_id.as_deref(),
                log[2].revision,
                log[2].op_count,
                log[2].error_code.as_deref()
            ),
            ("compare", "ok", Some("tab-c"), Some(9), 0, None)
        );
        assert_eq!(
            (log[1].source.as_str(), log[1].result.as_str(), log[1].error_code.as_deref(), log[1].op_count, log[1].revision),
            ("compare", "error", Some("NO_BASELINE"), 0, Some(9))
        );
        assert_eq!(
            (log[0].result.as_str(), log[0].error_code.as_deref()),
            ("error", Some("ERROR"))
        );
    }

    #[test]
    fn failed_compare_is_audited_once_and_reaches_the_http_client() {
        let pending = Mutex::new(HashMap::new());
        let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
        let (entry, rx) = pending_entry(Some(audit_meta("compare", Some("tab-meta"), None, 0)), None);
        pending.lock().unwrap().insert("compare-1".to_string(), entry);

        let message = "NO_BASELINE: 没有可用的上一版本。";
        let error = match fail_compare_request(
            &pending,
            &audit,
            "compare-1",
            Some("tab-c".into()),
            Some(9),
            message,
        ) {
            Err(error) => error,
            Ok(_) => panic!("a failed compare must return an error"),
        };
        assert_eq!(error, message);
        // The waiting HTTP client receives the same coded error the frontend's
        // reject callback used to deliver.
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
            message
        );
        assert!(pending.lock().unwrap().is_empty());

        // The frontend's catch block still calls reject; the entry is gone, so it
        // can neither send another reply nor record a duplicate audit line.
        reject_pending_entry(&pending, &audit, "compare-1", message.into());
        assert!(rx.try_recv().is_err());
        let log = audit.lock().unwrap().recent(10);
        assert_eq!(log.len(), 1);
        assert_eq!(
            (
                log[0].source.as_str(),
                log[0].result.as_str(),
                log[0].tab_id.as_deref(),
                log[0].revision,
                log[0].op_count,
                log[0].error_code.as_deref(),
                log[0].label.as_deref()
            ),
            ("compare", "error", Some("tab-c"), Some(9), 0, Some("NO_BASELINE"), None)
        );
    }

    // -----------------------------------------------------------------------
    // Single discovery file: startup publishes it, Drop removes only its own
    // -----------------------------------------------------------------------

    fn bridge_for_drop(main_path: &Path, disc: SessionDiscovery) -> LiveBridge {
        LiveBridge {
            snapshot: Arc::new(Mutex::new(LiveSessionSnapshot::default())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            watched: Arc::new(Mutex::new(HashMap::new())),
            audit: Arc::new(Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY))),
            stream_cache: Arc::new(Mutex::new(stream_cache::StreamCache::default())),
            shutdown: Arc::new(AtomicBool::new(false)),
            discovery_path: main_path.to_path_buf(),
            discovery: Some(disc),
        }
    }

    #[test]
    fn discovery_file_is_written_and_drop_only_removes_our_own() {
        let dir = tempfile::tempdir().unwrap();
        let main_path = dir.path().join("live-session.json");
        let ours = discovery(std::process::id(), free_port(), "SECRET-ours", 500);
        let other = discovery(std::process::id().wrapping_add(1), free_port(), "SECRET-other", 900);
        write_discovery(&main_path, &ours);
        let main_raw = read_discovery_file(&main_path).unwrap();
        assert_eq!(
            (main_raw.pid, main_raw.port, main_raw.started_at_ms),
            (ours.pid, ours.port, ours.started_at_ms)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&main_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Another process replaced the discovery file: Drop must leave it alone.
        write_json(&main_path, &other);
        drop(bridge_for_drop(&main_path, ours.clone()));
        assert!(main_path.is_file(), "another process's discovery file must be preserved");
        assert_eq!(read_discovery_file(&main_path).unwrap().pid, other.pid);

        // When the file still names our pid and port, Drop removes it.
        let second = discovery(std::process::id(), free_port(), "SECRET-second", 700);
        write_discovery(&main_path, &second);
        drop(bridge_for_drop(&main_path, second.clone()));
        assert!(!main_path.exists());

        // A same-pid file that names a different port belongs to someone
        // else (for example a restarted process); it must not be deleted either.
        let renamed = discovery(second.pid, second.port.wrapping_add(1), "SECRET-main", 800);
        write_json(&main_path, &renamed);
        let late = discovery(std::process::id(), free_port(), "SECRET-late", 900);
        drop(bridge_for_drop(&main_path, late.clone()));
        assert!(main_path.is_file(), "pid alone must not claim the discovery file");
        assert_eq!(read_discovery_file(&main_path).unwrap().port, renamed.port);
    }

    // -----------------------------------------------------------------------
    // P2-3: confirmed stream base cache, draft staging and large-canvas timing
    // -----------------------------------------------------------------------

    fn cached_candidate(name: &str) -> Project {
        agent_ops::create_project(agent_ops::CreateProjectSpec {
            name: name.into(),
            width: 8,
            height: 8,
            fps: 8,
            frames: 1,
            palette: None,
            layers: None,
            export_profiles: Vec::new(),
        })
        .unwrap()
    }

    fn pending_stream_entry(action: LiveAction) -> PendingOpEntry {
        let (tx, _rx) = mpsc::channel();
        PendingOpEntry {
            action: Some(action),
            deadline: Instant::now() + Duration::from_secs(60),
            awaiting_commit: None,
            draft_candidate: None,
            tx,
            meta: Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 1)),
        }
    }

    fn append_action() -> LiveAction {
        parse_for(
            "/stream",
            json!({"tabId":"tab-1","streamId":"s-1","action":"append","seq":1,"ops":[stream_op()]}),
        )
        .1
    }

    fn compact_append(request_id: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "format": "pixelpen-stream-base-v1",
            "requestId": request_id,
            "tabId": "tab-1",
            "path": null,
            "revision": 0,
            "animate": false,
            "streamDelta": true,
            "streamId": "s-1"
        }))
        .unwrap()
    }

    #[test]
    fn brush_begin_requires_tab_revision_and_stop_uses_write_protection() {
        let mut begin = json!({"action":"begin","brushes":[
            {"id":"A","frame":0,"layer":"x"}, {"id":"B","frame":1,"layer":"x"}
        ]});
        let parse = |value: &Value| parse_request("/stream", &serde_json::to_vec(value).unwrap());
        assert!(parse(&begin).is_err());
        begin["tabId"] = json!("tab-locked");
        assert!(parse(&begin).is_err());
        begin["expectedRevision"] = json!(0);
        assert!(parse(&begin).is_ok());
        let (target, action) = parse(&json!({"action":"stopBrush","tabId":"tab-locked",
            "streamId":"s","brushId":"A"})).unwrap();
        assert!(read_only_violation(&action, &target, &locked_snapshot()).is_some());
    }

    fn brush_action(batches: Value) -> LiveAction {
        parse_for("/stream", json!({"action":"append","tabId":"tab-1","streamId":"s-1","seq":1,"batches":batches})).1
    }

    #[test]
    fn brush_full_and_compact_candidates_share_ordered_tips_and_identical_pixels() {
        let base = cached_candidate("brush");
        let layer = &base.manifest.layers[0].id;
        let cel = &base.manifest.frames[0].cels[layer];
        let plan = json!([
            {"id":"right","frame":0,"layer":layer,"bounds":{"x":4,"y":0,"w":4,"h":8}},
            {"id":"left","frame":0,"layer":layer,"bounds":{"x":0,"y":0,"w":4,"h":8}}
        ]);
        let groups = json!([
            {"brushId":"right","ops":[{"op":"floodFill","x":6,"y":1,"color":"#ff0000"},
                {"op":"clearRect","x":5,"y":1,"w":1,"h":1}]},
            {"brushId":"left","ops":[{"op":"setPixels","pixels":[{"x":2,"y":0,"color":"#0000ff"}],"mirrorY":true}]}
        ]);
        let pending = Mutex::new(HashMap::new());
        let cache = Mutex::new(stream_cache::StreamCache::default());
        let shared = Arc::new(stream_cache::share(base.clone()));
        cache.lock().unwrap().store("tab-1","s-1",shared.clone());
        for mode in ["full","delta","cached"] {
            pending.lock().unwrap().insert(mode.to_string(), pending_stream_entry(brush_action(groups.clone())));
            let mut header: Value = serde_json::from_slice(&compact_append(mode)).unwrap();
            header["brushPlan"] = plan.clone();
            header["streamDelta"] = json!(mode != "full");
            let bytes = if mode == "cached" {
                serde_json::to_vec(&header).unwrap()
            } else {
                encode_project_packet(&base, Some(&header.to_string())).unwrap()
            };
            let r = prepare_agent_request(&bytes, &pending, &cache).unwrap();
            let LiveAction::Stream(args) = r.action else { panic!() };
            let (packet, draft, _) = render_stream_step(r.project, args, r.deadline,
                r.snapshot.write_scope, r.snapshot.brush_plan.as_deref()).unwrap();
            let tip: Value = serde_json::from_str(draft.tip.as_ref().unwrap()).unwrap();
            assert_eq!(tip, json!({"x":2,"y":7,"cel":cel,"tips":[
                {"id":"right","x":5,"y":1,"cel":cel},{"id":"left","x":2,"y":7,"cel":cel}
            ]}));
            if mode == "full" {
                assert_eq!(decode_project_packet(&packet).unwrap().1, draft.tip);
            } else {
                assert_eq!(&packet[..4], b"PXD1");
                let n = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
                let delta: Value = serde_json::from_slice(&packet[8..8+n]).unwrap();
                assert_eq!(delta["tip"], draft.tip.as_deref().unwrap());
            }
            for (i,pixel) in draft.project.cel_store[cel].chunks_exact(4).enumerate() {
                let expected = match (i%8,i/8) {
                    (5,1) => [0;4], (4..=7,_) => [255,0,0,255],
                    (2,0|7) => [0,0,255,255], _ => [0;4],
                };
                assert_eq!(pixel, expected, "{mode} pixel {i}");
            }
        }
        assert!(shared.cel_store[cel].iter().all(|&v| v == 0));
    }

    #[test]
    fn brush_eight_pens_publish_eight_true_tips_and_one_receipt() {
        let project = cached_candidate("brush");
        let layer = &project.manifest.layers[0].id;
        let specs: Vec<Value> = (0..8).map(|i| json!({
            "id":format!("p{i}"),"frame":0,"layer":layer,"bounds":{"x":i,"y":0,"w":1,"h":8}
        })).collect();
        let plan = serde_json::from_value::<Vec<agent_ops::BrushSpec>>(json!(specs)).unwrap();
        let batches: Vec<Value> = (0..8).map(|i| json!({
            "brushId":format!("p{i}"),"ops":[{"op":"floodFill","x":i,"y":0,"color":"#00ff00"}]
        })).collect();
        let LiveAction::Stream(args) = brush_action(json!(batches)) else { panic!() };
        let (_, draft, _) = render_stream_step(stream_cache::Input::Full(Box::new(project)), args,
            Instant::now()+Duration::from_secs(5), None, Some(&plan)).unwrap();
        let tip: Value = serde_json::from_str(draft.tip.as_ref().unwrap()).unwrap();
        assert_eq!(tip["tips"].as_array().unwrap().len(), 8);
        for i in 0..8 {
            assert_eq!(tip["tips"][i]["x"], i);
            assert_eq!(tip["tips"][i]["y"], 7);
        }
        let mut rt = runtime::Runtime::default();
        rt.admit("r", runtime::Admission {
            tab:Some("t".into()),stream:Some("s".into()),operation:Some("op".into()),
            lane:runtime::Lane::Write,endpoint:"stream",bytes:64,signature:1,
        }).unwrap();
        let reply = json!({"action":"append","nextSeq":2,"opCount":8,"brushes":specs});
        rt.complete("r", Ok(&reply));
        assert_eq!(rt.lookup("op")["brushes"], reply["brushes"]);
        assert_eq!(rt.replay("op",1).unwrap()["nextSeq"], 2);
        let tab = LiveTabSummary {
            brush_policy:Some(json!({"limit":8})),
            drawing:Some(serde_json::from_value(json!({
                "mode":"stream","startedAtMs":1,"label":"test","brushes":specs
            })).unwrap()),
            ..Default::default()
        };
        assert_eq!(json!(tab)["drawing"]["brushes"], reply["brushes"]);
        assert_eq!(json!(tab)["brushPolicy"]["limit"], 8);
        assert!(json!(LiveTabSummary::default()).get("brushPolicy").is_none());
    }

    #[test]
    fn brush_rejects_outside_geometry_and_mirrors_without_mutating_base() {
        let base = Arc::new(stream_cache::share(cached_candidate("brush")));
        let layer = &base.manifest.layers[0].id;
        let plan: Vec<agent_ops::BrushSpec> = serde_json::from_value(json!([
            {"id":"A","frame":0,"layer":layer,"bounds":{"x":0,"y":0,"w":4,"h":8}},
            {"id":"B","frame":0,"layer":layer,"bounds":{"x":4,"y":0,"w":4,"h":8}}
        ])).unwrap();
        for op in [
            json!({"op":"drawLine","x0":4,"y0":1,"x1":6,"y1":2,"color":"#ff0000","thickness":2}),
            json!({"op":"drawEllipse","cx":6,"cy":1,"rx":2,"ry":1,"color":"#ff0000"}),
            json!({"op":"drawRect","x":4,"y":0,"w":5,"h":1,"color":"#ff0000"}),
            json!({"op":"clearRect","x":4,"y":0,"w":1,"h":1,"mirrorX":true}),
            json!({"op":"setPixels","pixels":[{"x":-1,"y":0,"color":"#ff0000"}]}),
            json!({"op":"drawGrid","x":7,"rows":["00"]}),
            json!({"op":"floodFill","x":5,"y":3,"color":"#ff0000","mirrorX":true}),
        ] {
            let LiveAction::Stream(args) = brush_action(json!([
                {"brushId":"A","ops":[{"op":"drawRect","x":0,"y":0,"w":1,"h":1,"color":"#ff0000"}]},
                {"brushId":"B","ops":[op]}
            ])) else { panic!() };
            let error = render_stream_step(stream_cache::Input::Raster(base.clone()), args,
                Instant::now()+Duration::from_secs(5), None, Some(&plan)).err().unwrap();
            assert!(error.to_string().starts_with("WRITE_SCOPE:"), "{op}: {error}");
            assert!(base.cel_store.values().all(|pixels| pixels.iter().all(|&v| v == 0)));
        }
    }

    #[test]
    fn compact_stream_miss_keeps_pending_and_full_retry_decodes_the_snapshot() {
        let pending = Mutex::new(HashMap::from([(
            "req-1".to_string(),
            pending_stream_entry(append_action()),
        )]));
        let cache = Mutex::new(stream_cache::StreamCache::default());
        let compact = compact_append("req-1");
        let error = prepare_agent_request(&compact, &pending, &cache).err().unwrap();
        assert!(error.starts_with("STREAM_CACHE_MISS:"), "{error}");
        // The action is still pending for the editor's single full retry.
        assert!(pending.lock().unwrap().get("req-1").unwrap().action.is_some());

        let project = cached_candidate("full-base");
        let header = json!({
            "requestId": "req-1", "tabId": "tab-1", "revision": 0,
            "animate": false, "streamDelta": true
        })
        .to_string();
        let packet = encode_project_packet(&project, Some(&header)).unwrap();
        let prepared = prepare_agent_request(&packet, &pending, &cache).unwrap();
        assert!(matches!(prepared.action, LiveAction::Stream(_)));
        let stream_cache::Input::Raster(base) = prepared.project else { panic!("expected shared base") };
        assert_eq!(base.manifest.name, "full-base");
        assert_eq!(base.cel_store.len(), project.cel_store.len());
        assert!(pending.lock().unwrap().get("req-1").unwrap().action.is_none());
    }

    #[test]
    fn compact_stream_hit_uses_the_confirmed_cache_and_consumes_the_action() {
        let pending = Mutex::new(HashMap::from([(
            "req-2".to_string(),
            pending_stream_entry(append_action()),
        )]));
        let cache = Mutex::new(stream_cache::StreamCache::default());
        cache
            .lock()
            .unwrap()
            .store("tab-1", "s-1", stream_cache::share(cached_candidate("cached-base")).into());
        let prepared = prepare_agent_request(&compact_append("req-2"), &pending, &cache).unwrap();
        assert!(matches!(prepared.action, LiveAction::Stream(_)));
        let stream_cache::Input::Raster(base) = prepared.project else { panic!("expected shared base") };
        assert_eq!(base.manifest.name, "cached-base");
        assert!(Arc::ptr_eq(&base, &cache.lock().unwrap().get("tab-1", "s-1").unwrap()));
        assert_eq!(prepared.snapshot.request_id, "req-2");
        assert!(pending.lock().unwrap().get("req-2").unwrap().action.is_none());
    }

    #[test]
    fn confirmed_stream_cache_advances_only_for_accepted_steps() {
        let pending = Mutex::new(HashMap::new());
        let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
        let cache = Mutex::new(stream_cache::StreamCache::default());

        let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 1)), None);
        entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("begin")), None));
        pending.lock().unwrap().insert("req-begin".into(), entry);
        confirm_stream_entry_with_cache(
            &pending,
            &audit,
            Some(&cache),
            "req-begin",
            json!({"ok": true, "action": "begin", "tabId": "tab-1", "streamId": "s-1", "revision": 0}),
        )
        .unwrap();
        assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

        // A rejected append must not promote its candidate; the unconfirmed
        // base stays available for the client's retry.
        let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 1)), None);
        entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("rejected")), None));
        pending.lock().unwrap().insert("req-rejected".into(), entry);
        reject_pending_entry(&pending, &audit, "req-rejected", "DRAFT_SAVE_FAILED: test".into());
        assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

        // A heartbeat confirmation does not replace the accepted base.
        let (entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 0)), None);
        pending.lock().unwrap().insert("req-heartbeat".into(), entry);
        confirm_stream_entry_with_cache(
            &pending,
            &audit,
            Some(&cache),
            "req-heartbeat",
            json!({"ok": true, "action": "heartbeat", "tabId": "tab-1", "streamId": "s-1"}),
        )
        .unwrap();
        assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

        let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 1)), None);
        entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("append")), None));
        pending.lock().unwrap().insert("req-append".into(), entry);
        let staged = candidate_for_stage(&pending, "req-append").unwrap();
        assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");
        confirm_stream_entry_with_cache(
            &pending,
            &audit,
            Some(&cache),
            "req-append",
            json!({"ok": true, "action": "append", "tabId": "tab-1", "streamId": "s-1", "revision": 0, "nextSeq": 2}),
        )
        .unwrap();
        assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "append");
        let mut header: Value = serde_json::from_slice(&compact_append("req-next")).unwrap();
        header["seq"] = json!(2);
        let request = serde_json::from_value(header).unwrap();
        let confirmed = cache.lock().unwrap().lookup(&request).unwrap();
        assert!(Arc::ptr_eq(&staged, &confirmed));

        let (entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 0)), None);
        pending.lock().unwrap().insert("req-finish".into(), entry);
        confirm_stream_entry_with_cache(
            &pending,
            &audit,
            Some(&cache),
            "req-finish",
            json!({"ok": true, "action": "finish", "tabId": "tab-1", "streamId": "s-1", "revision": 1}),
        )
        .unwrap();
        assert!(cache.lock().unwrap().get("tab-1", "s-1").is_none());
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn damaged_delta_retrieves_only_the_pending_candidate_once() {
        let mut entry = pending_stream_entry(append_action());
        entry.action = None;
        let tip = r#"{"cel":"cel-1","x":1,"y":1}"#;
        entry.awaiting_commit = Some(json!({"tabId":"tab-1","revision":5}));
        entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("unchanged")), Some(tip.into())));
        let entries = Mutex::new(HashMap::from([("r".to_owned(), entry)]));
        let get = |tab: &str, revision| full_draft_packet(delta::FullCandidateRequest {
            request_id: "r".into(), tab_id: tab.into(), revision,
        }, &entries);
        assert!(get("tab-2", 5).is_err());
        assert!(get("tab-1", 6).is_err());
        let packet = get("tab-1", 5).unwrap();
        let (draft, cursor) = decode_project_packet(&packet).unwrap();
        assert_eq!(draft.manifest.name, "unchanged");
        assert_eq!(cursor.as_deref(), Some(tip));
        assert!(get("tab-1", 5).is_err());
        let mut guard = entries.lock().unwrap();
        let pending = guard.get_mut("r").unwrap();
        assert!(pending.action.is_none());
        let candidate = pending.draft_candidate.as_mut().unwrap();
        assert_eq!(candidate.project.manifest.name, "unchanged");
        candidate.may_fetch_full = true;
        pending.deadline = Instant::now();
        drop(guard);
        assert!(get("tab-1", 5).is_err());
        entries.lock().unwrap().remove("r");
        assert!(get("tab-1", 5).is_err());
    }

    #[test]
    fn large_canvas_stream_step_encode_decode_and_delta_benchmark() {
        let project = agent_ops::create_project(agent_ops::CreateProjectSpec {
            name: "perf".into(),
            width: 512,
            height: 512,
            fps: 8,
            frames: 4,
            palette: Some(vec!["#ff0000".into(), "#00ff00".into(), "#0000ff".into()]),
            layers: Some(vec!["Ink".into(), "Top".into()]),
            export_profiles: Vec::new(),
        })
        .unwrap();
        let full_start = Instant::now();
        let packet = encode_project_packet(&project, Some("{\"requestId\":\"bench\"}")).unwrap();
        let full_encode = full_start.elapsed();
        let decode_start = Instant::now();
        let (decoded, header) = decode_project_packet(&packet).unwrap();
        let decode = decode_start.elapsed();
        assert!(header.is_some());
        let original: crate::schema::CelStore<Vec<u8>> = decoded
            .cel_store
            .iter()
            .map(|(id, bytes)| (id.clone(), bytes.to_vec()))
            .collect();
        let base = decoded.into_owned();
        let ops: Vec<AgentOp> = serde_json::from_value(json!([
            {"op":"drawLine","frame":0,"layer":"layer-1","x0":1,"y0":1,"x1":20,"y1":5,"color":"#ff0000","thickness":2}
        ]))
        .unwrap();
        let mut trace = agent_ops::StrokeTrace::tip_only();
        let (candidate, _) = agent_ops::plan_with_strokes(base, &ops, &mut trace).unwrap();
        let delta_start = Instant::now();
        let delta = delta::encode(&original, &candidate, trace.packet_metadata().as_deref()).unwrap();
        let delta_encode = delta_start.elapsed();
        eprintln!(
            "[agent-perf] 512x512 4 frames x 2 layers: full PXP1 encode {full_encode:?} ({} bytes), Rust decode {decode:?}, PXD1 delta encode {delta_encode:?} ({} bytes)",
            packet.len(),
            delta.len()
        );
        assert!(
            delta.len() * 16 < packet.len(),
            "stream delta should stay far below the full snapshot: {} vs {}",
            delta.len(),
            packet.len()
        );
        assert!(delta.len() < 64 * 1024, "unexpectedly large delta: {}", delta.len());
    }
}
