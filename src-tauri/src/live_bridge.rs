use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::hash::BuildHasher;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::{Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agent_ops::{self, AgentOp};
use crate::agent_preview::{self, PixelRegion, PreviewOptions};
use crate::lint;
use crate::mcp_clients::{Observation, known_family};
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

/// Terminal state for an idempotent GUI confirmation receipt.
enum ConfirmationState {
    Pending,
    Ok,
    Err(String),
}

/// Bounded in-memory ring: `record` pushes the newest entry at the back.
struct AuditRing {
    runtime: runtime::Runtime,
    last_status_check: Option<Observation>,
    entries: VecDeque<AgentAuditEntry>,
    /// Terminal GUI confirmation receipts keyed by requestId. GUI requests do
    /// not always carry an operationId, so the runtime receipt alone cannot
    /// make a late duplicate confirmation idempotent.
    confirmations: HashMap<String, ConfirmationState>,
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

    // Status can come from a CLI or a legacy MCP without a family. Never
    // use this global history to infer the client for a verification.
    fn record_status(&mut self, seen: &Observation) {
        if self.last_status_check.as_ref().is_none_or(|old| old.received <= seen.received) {
            self.last_status_check = Some(seen.clone());
        }
    }

    fn recent_status(&self) -> Option<Observation> {
        self.last_status_check.as_ref().filter(|seen| seen.recent()).cloned()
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
        self.confirmations
            .insert(request_id.to_owned(), ConfirmationState::Pending);
        self.confirmation_order.push_back(request_id.to_owned());
        self.trim_confirmations();
        true
    }

    fn complete_confirmation(&mut self, request_id: &str) {
        if let Some(slot) = self.confirmations.get_mut(request_id) {
            *slot = ConfirmationState::Ok;
        }
    }

    fn fail_confirmation(&mut self, request_id: &str, error: &str) {
        if let Some(slot) = self.confirmations.get_mut(request_id) {
            *slot = ConfirmationState::Err(error.to_owned());
        }
    }

    /// `Pending` means another caller is still applying the terminal
    /// transition. Once it is complete, replay the same success or failure.
    fn confirmation_result(&self, request_id: &str) -> Option<Result<(), String>> {
        match self.confirmations.get(request_id)? {
            ConfirmationState::Pending | ConfirmationState::Ok => Some(Ok(())),
            ConfirmationState::Err(error) => Some(Err(error.clone())),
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

#[derive(Default)]
struct WatchRegistry {
    revision: u64,
    // A registered path without its first metadata sample is not polled yet.
    files: HashMap<PathBuf, Option<WatchedFile>>,
}

impl WatchRegistry {
    // Claim the update before dispatching blocking metadata reads. Retained
    // entries stay live so neither the poller nor a self-save loses its stamp.
    fn begin(&mut self, mut paths: HashSet<PathBuf>) -> (u64, HashSet<PathBuf>) {
        self.revision = self.revision.wrapping_add(1);
        self.files.retain(|path, state| state.is_some() && paths.remove(path));
        self.files.extend(paths.iter().cloned().map(|path| (path, None)));
        (self.revision, paths)
    }

    fn complete(&mut self, revision: u64, added: Vec<(PathBuf, WatchedFile)>) {
        if self.revision == revision {
            for (path, stamp) in added {
                if let Some(state) = self.files.get_mut(&path) {
                    state.get_or_insert(stamp);
                }
            }
        }
    }

    fn mark_saved(&mut self, path: &Path, stamp: WatchedFile) {
        // A late self-save must not restore a watch removed while reading the file.
        if let Some(state) = self.files.get_mut(path) {
            *state = Some(stamp);
        }
    }
}

/// Wakes `stop_stream` waiters as soon as an in-flight publish completes.
static PUBLISH_DONE: Condvar = Condvar::new();

struct LimitedCounter {
    count: usize,
    limit: usize,
}

impl Write for LimitedCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.count = self.count.saturating_add(buf.len());
        if self.count > self.limit {
            return Err(std::io::Error::other("HTTP body limit exceeded"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn fits_http_body(value: &Value) -> bool {
    let mut counter = LimitedCounter {
        count: 0,
        limit: MAX_HTTP_BODY,
    };
    serde_json::to_writer(&mut counter, value).is_ok()
}

pub struct LiveBridge {
    snapshot: Arc<Mutex<LiveSessionSnapshot>>,
    pending: Arc<Mutex<HashMap<String, PendingOpEntry>>>,
    watched: Arc<Mutex<WatchRegistry>>,
    audit: Arc<Mutex<AuditRing>>,
    /// Confirmed previous project per active (tabId, streamId), used by compact
    /// append requests. Mutated only by complete/confirm/stage commands.
    stream_cache: Arc<Mutex<stream_cache::StreamCache>>,
    watcher_wake: Arc<(Mutex<bool>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    discovery_path: PathBuf,
    discovery: Option<SessionDiscovery>,
}

impl Drop for LiveBridge {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        let (lock, condvar) = &*self.watcher_wake;
        if let Ok(mut stopped) = lock.lock() {
            *stopped = true;
            condvar.notify_all();
        }
        PUBLISH_DONE.notify_all();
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
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let bytes = serde_json::to_vec_pretty(disc).map_err(std::io::Error::other)?;
    // NamedTempFile uses 0o600 on Unix before any token bytes are written, and
    // atomic rename avoids exposing truncated JSON to concurrent MCP readers.
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    restrict_discovery_permissions(path);
    Ok(())
}

/// Publishes this process's discovery file. Best effort: discovery failures
/// never stop the bridge from serving the editor.
fn write_discovery(main_path: &Path, disc: &SessionDiscovery) {
    if write_discovery_file(main_path, disc).is_ok() {
        #[cfg(windows)]
        {
            let target = main_path.to_path_buf();
            let _ = thread::Builder::new()
                .name("live-acl".into())
                .spawn(move || restrict_discovery_permissions(&target));
        }
    }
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
    let icacls = std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32").join("icacls.exe"))
        .filter(|exe| exe.is_file())
        .unwrap_or_else(|| PathBuf::from("icacls.exe"));
    // icacls <file> /inheritance:r /grant:r "<USERNAME>:F"
    let _ = Command::new(icacls)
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
    format!(
        "{:x}{:x}",
        uuid::Uuid::new_v4().as_simple(),
        uuid::Uuid::new_v4().as_simple()
    )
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
        let watched = Arc::new(Mutex::new(WatchRegistry::default()));
        let audit: Arc<Mutex<AuditRing>> =
            Arc::new(Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY)));
        let stream_cache = Arc::new(Mutex::new(stream_cache::StreamCache::default()));
        let watcher_wake = Arc::new((Mutex::new(false), Condvar::new()));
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

                let _ = thread::Builder::new().name("live-accept".into()).spawn(move || {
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
        let wake_bg = Arc::clone(&watcher_wake);
        let pending_bg = Arc::clone(&pending);
        let audit_bg = Arc::clone(&audit);
        let _ = thread::Builder::new().name("live-watcher".into()).spawn(move || {
            let (lock, condvar) = &*wake_bg;
            while !shutdown_bg.load(Ordering::Relaxed) {
                if let Ok(guard) = lock.lock() {
                    if *guard {
                        break;
                    }
                    let _ = condvar.wait_timeout(guard, Duration::from_millis(1200));
                } else {
                    thread::sleep(Duration::from_millis(1200));
                }
                if shutdown_bg.load(Ordering::Relaxed) {
                    break;
                }
                reap_orphaned_requests(&pending_bg, &audit_bg, Instant::now());
                crate::mcp_clients::expire_checks(&app_watch);
                let paths: Vec<PathBuf> = live_lock(&watched_bg)
                    .map(|guard| {
                        guard.files.iter()
                            .filter(|(_, state)| state.is_some())
                            .map(|(path, _)| path.clone())
                            .collect()
                    })
                    .unwrap_or_default();
                if paths.is_empty() {
                    continue;
                }
                // Run filesystem metadata calls outside the watched mutex so
                // UI commands never block on slow disks or network shares.
                let stamps: Vec<(PathBuf, Option<FileStamp>)> = paths
                    .into_iter()
                    .map(|path| {
                        let current = read_file_stamp(&path);
                        (path, current)
                    })
                    .collect();
                let mut changed = Vec::new();
                if let Ok(mut guard) = live_lock(&watched_bg) {
                    for (path, current) in stamps {
                        if let Some(Some(watch)) = guard.files.get_mut(&path)
                            && watch.observe(current)
                        {
                            changed.push((
                                path.to_string_lossy().into_owned(),
                                current
                                    .map(|s| (s.modified_ns.max(0) / 1_000_000) as u64)
                                    .unwrap_or_else(now_ms),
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
            watcher_wake,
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

#[cfg(test)]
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
        PUBLISH_DONE.notify_all();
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
    let expired_ids: Vec<String> = entries
        .iter()
        .filter(|(_, entry)| now.saturating_duration_since(entry.deadline) >= Duration::from_secs(300))
        .map(|(id, _)| id.clone())
        .collect();
    if expired_ids.is_empty() {
        return;
    }
    let Ok(mut ring) = live_lock(audit) else { return };
    let at = now_ms();
    let mut notify = Vec::with_capacity(expired_ids.len());
    for id in expired_ids {
        let Some(entry) = entries.remove(&id) else {
            continue;
        };
        let reason = if ring.runtime.claimed(&id) {
            "UNKNOWN: No acknowledgement from the editor. Inspect the draft before continuing."
        } else {
            cancellation::TIMEOUT
        };
        ring.runtime.complete(&id, Err(reason));
        if let Some(meta) = &entry.meta {
            ring.record(AgentAuditEntry::error(at, meta, None, None, reason));
        }
        notify.push((entry.tx, reason));
    }
    drop(ring);
    drop(entries);
    PUBLISH_DONE.notify_all();
    for (tx, reason) in notify {
        let _ = tx.send(Err(reason.into()));
    }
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
    let _ = stream.set_nodelay(true);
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

    let mut content_length: Option<usize> = None;
    let mut auth_header = String::new();
    let mut mcp = McpHeaders::default();
    let mut has_origin = false;
    let mut remaining_headers = 16 * 1024u64;
    let mut line = String::new();
    loop {
        line.clear();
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
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("content-length") {
                let Ok(parsed) = val.parse::<usize>() else {
                    write_http_json(&mut writer, 400, &runtime::invalid("Invalid Content-Length header."));
                    return;
                };
                if content_length.replace(parsed).is_some() {
                    write_http_json(&mut writer, 400, &runtime::invalid("Duplicate Content-Length header."));
                    return;
                }
            } else if key.eq_ignore_ascii_case("authorization") {
                auth_header.clear();
                auth_header.push_str(val);
            } else if key.eq_ignore_ascii_case("origin") {
                has_origin = true;
            } else {
                mcp.read(&key.to_ascii_lowercase(), val);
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
    let content_length = content_length.unwrap_or(0);
    if content_length > MAX_HTTP_BODY {
        write_http_json(
            &mut writer,
            413,
            &crate::agent_errors::envelope("Request body too large", "PAYLOAD_TOO_LARGE"),
        );
        return;
    }

    // Timestamp after authentication, but publish only for a recognized request
    // with a complete body. A slow upload must not displace a later observation.
    let identity = mcp.identity(method == "GET" && path == "/status");
    let seen = Observation {
        received: Instant::now(),
        at_ms: now_ms(),
        mcp_version: if mcp.invalid { None } else { mcp.version },
    };
    let observe = |seen| {
        if let Some((family, id)) = identity {
            crate::mcp_clients::observe(app, family, seen, id);
        }
    };
    let mut body = Vec::with_capacity(content_length.min(64 * 1024));
    if content_length > 0 {
        let read_ok = reader
            .by_ref()
            .take(content_length as u64)
            .read_to_end(&mut body)
            .is_ok();
        if !read_ok || body.len() != content_length {
            write_http_json(
                &mut writer,
                400,
                &crate::agent_errors::envelope("Truncated request body", "INVALID_ARGS"),
            );
            return;
        }
    }
    // Release the duplicated socket handle and 8 KiB read buffer before waiting on the editor.
    drop(reader);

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
            observe(seen);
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
                ring.record_status(&seen);
                (ring.recent(RECENT_AUDIT_LIMIT), ring.runtime.snapshot(RECENT_AUDIT_LIMIT))
            };
            let mut status = json!({
                "ok": true,
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "session": snap,
                "recentAudit": recent,
                "diagnostics": diagnostics
            });
            // Send the hint even to an older MCP that forwards the desktop
            // response verbatim. A CLI request is not an outdated MCP.
            add_version_notice(&mut status, seen.mcp_version.as_deref());
            observe(seen);
            write_http_json(&mut writer, 200, &status);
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
            observe(seen);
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
            let signature = if let Some(op) = parsed.operation_id.as_deref() {
                let ring = state!(audit);
                let signature = ring.runtime.key().hash_one((path, &body));
                let previous = ring.runtime.replay(op, signature);
                drop(ring);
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
                clients.remove(&request_id);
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
                // on PUBLISH_DONE for its actual result. No later write can enter this tab.
                let mut aborted = None;
                loop {
                    let ring = state!(audit);
                    if !ring.runtime.publishing(tab, stream) {
                        break;
                    }
                    let _ = PUBLISH_DONE.wait_timeout(ring, Duration::from_millis(25));
                    if let Err(reason) = clients.check(&request_id, false) {
                        aborted = Some(reason);
                        break;
                    }
                }
                if let Some(reason) = aborted {
                    clients.remove(&request_id);
                    let _ = writer.set_nonblocking(false);
                    if let Ok(mut guard) = live_lock(pending) {
                        guard.remove(&request_id);
                    }
                    finish_request(audit, &request_id, Err(reason));
                    if let Some(meta) = &meta {
                        audit_record(audit, AgentAuditEntry::error(now_ms(), meta, None, None, reason));
                    }
                    if reason == cancellation::TIMEOUT {
                        write_http_json(
                            &mut writer,
                            504,
                            &crate::agent_errors::envelope(
                                "GUI timeout. Inspect the tab revision before retrying any write.",
                                "TIMEOUT",
                            ),
                        );
                    }
                    return;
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
                clients.remove(&request_id);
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
            clients.remove(&request_id);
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
    let mut response = Vec::with_capacity(144 + payload.len());
    let _ = write!(
        response,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    response.extend_from_slice(&payload);
    let _ = writer.write_all(&response);
    let _ = writer.flush();
}

// ---------------------------------------------------------------------------
// Tauri Commands invoked by the Frontend GUI
// ---------------------------------------------------------------------------

pub(crate) fn add_version_notice(status: &mut Value, mcp: Option<&str>) {
    let Some(mcp) = mcp else { return };
    let Some(desktop) = status["version"].as_str().and_then(status_version) else { return };
    if desktop != mcp {
        status["connectionNotice"] = json!({
            "code":"MCP_VERSION_MISMATCH", "desktopVersion":desktop, "mcpVersion":mcp,
            "action":"Check the executable path in PixelPen, reconnect the client MCP, refresh the tool list and verify both versions before using new features."
        });
    }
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
struct McpHeaders {
    version: Option<String>,
    id: Option<uuid::Uuid>,
    family: Option<&'static str>,
    invalid: bool,
}

impl McpHeaders {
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
                self.family = Some(known_family(value));
            }
            _ => {}
        }
    }

    fn identity(&self, status: bool) -> Option<(&'static str, Option<uuid::Uuid>)> {
        if self.invalid {
            return None;
        }
        let family = self.family.unwrap_or_default();
        let id = self.id.filter(|_| status && self.version.is_some());
        (!family.is_empty() || id.is_some()).then_some((family, id))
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
    last_status_check: Option<Observation>,
    pub session_file_path: String,
    pub version: String,
    pub platform: String,
    pub skill_markdown: String,
}

#[tauri::command]
pub(crate) async fn agent_connect_info(
    bridge: State<'_, LiveBridge>,
) -> Result<AgentConnectInfo, String> {
    let discovery = bridge.discovery.clone();
    let discovery_path = bridge.discovery_path.clone();
    let last_status_check = live_lock(&bridge.audit)
        .ok()
        .and_then(|ring| ring.recent_status());
    let session_file_path = discovery_path.to_string_lossy().into_owned();
    let live_bridge_active = discovery.is_some();
    let live_bridge_port = discovery.as_ref().map(|disc| disc.port);
    let (exe, state) = tauri::async_runtime::spawn_blocking(move || {
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "PixelPen".into());
        let state = discovery_state(discovery.as_ref(), &discovery_path);
        (exe, state)
    })
    .await
    .unwrap_or_else(|_| ("PixelPen".into(), "unavailable"));
    Ok(AgentConnectInfo {
        executable_path: exe,
        live_bridge_active,
        live_bridge_port,
        discovery_state: state,
        last_status_check,
        session_file_path,
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        skill_markdown: crate::art_guide::SKILL.into(),
    })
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
pub(crate) async fn export_skill_file(
    path: PathBuf,
    lang: Option<crate::art_guide::GuideLang>,
) -> Result<String, String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        return Err("Skill 文件须以 .md 结尾。".into());
    }
    run_file(move || {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let guide = lang.unwrap_or(crate::art_guide::GuideLang::Zh).overview();
        crate::project_io::atomic_write(&path, |out| {
            out.write_all(guide.as_bytes())?;
            Ok(())
        })?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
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
    let scoped =
        |tabs: &[LiveTabSummary]| tabs.iter().any(|tab| tab.write_scope.is_some() && tab.path.is_some());
    let enabled = scoped(&tabs);
    let marker_change = {
        let mut guard = live_lock(&bridge.snapshot).map_err(crate::agent_errors::coded)?;
        let changed = enabled != scoped(&guard.tabs);
        *guard = LiveSessionSnapshot {
            review_mode: review_mode.unwrap_or(false),
            active_tab_id,
            agent_tab_id,
            tabs,
            updated_at_ms: now_ms(),
            read_only,
        };
        changed
    };
    if marker_change
        && let Some(disc) = &bridge.discovery
    {
        publish_scope_marker(&bridge.discovery_path, disc, enabled);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn watch_open_paths(
    bridge: State<'_, LiveBridge>,
    paths: Vec<String>,
) -> Result<(), Value> {
    let watched = Arc::clone(&bridge.watched);
    let requested = paths
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .map(PathBuf::from)
        .collect();
    let (revision, missing) = live_lock(&watched)
        .map_err(crate::agent_errors::coded)?
        .begin(requested);
    if missing.is_empty() {
        return Ok(());
    }
    let task = tauri::async_runtime::spawn_blocking(move || {
        let added = missing
            .into_iter()
            .map(|pb| {
                let stamp = WatchedFile::new(&pb);
                (pb, stamp)
            })
            .collect();
        live_lock(&watched)
            .map_err(crate::agent_errors::coded)?
            .complete(revision, added);
        Ok(())
    })
    .await;
    match task {
        Ok(result) => result,
        Err(_) => {
            crate::diagnostics::record("live_bridge.watch_open_paths.join");
            Err(crate::agent_errors::envelope("Failed to update watched paths.", "INTERNAL"))
        }
    }
}

#[tauri::command]
pub(crate) async fn mark_self_saved_path(
    bridge: State<'_, LiveBridge>,
    path: String,
) -> Result<(), Value> {
    let watched = Arc::clone(&bridge.watched);
    let task = tauri::async_runtime::spawn_blocking(move || {
        let pb = PathBuf::from(path);
        let stamp = WatchedFile::new(&pb);
        let mut guard = live_lock(&watched).map_err(crate::agent_errors::coded)?;
        guard.mark_saved(&pb, stamp);
        Ok(())
    })
    .await;
    match task {
        Ok(result) => result,
        Err(_) => {
            crate::diagnostics::record("live_bridge.mark_self_saved.join");
            Err(crate::agent_errors::envelope("Failed to mark saved path.", "INTERNAL"))
        }
    }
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
        let (base, action, deadline) = {
            let mut pending = lock()?;
            let entry = pending.get_mut(&compact.request_id).ok_or(expired)?;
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
            let Some(base) = live_lock(stream_cache)?.lookup(&compact) else {
                return Err("STREAM_CACHE_MISS: 尚未缓存该流的已确认工程，请回退完整快照。".into());
            };
            (base, entry.action.take().ok_or(expired)?, entry.deadline)
        };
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
    let raw = copy_request_body(request)
        .map_err(|err| crate::agent_errors::coded(&String::from(err)))?;
    let pending = Arc::clone(&bridge.pending);
    let audit = Arc::clone(&bridge.audit);
    let stream_cache = Arc::clone(&bridge.stream_cache);
    let task = tauri::async_runtime::spawn_blocking(move || {
        live_ipc(|| complete_agent_op_request_inner(raw, &pending, &audit, &stream_cache))
    })
    .await;
    match task {
        Ok(result) => result,
        Err(_) => {
            crate::diagnostics::record("live_bridge.complete_op.join");
            Err(crate::agent_errors::envelope("Agent command could not complete.", "INTERNAL"))
        }
    }
}

fn complete_agent_op_request_inner(
    raw: Vec<u8>,
    pending_map: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
    stream_cache: &Mutex<stream_cache::StreamCache>,
) -> Result<Response, String> {
    let bytes = unpack_agent_snapshot(raw).map_err(|e| e.to_string())?;
    if let Some(body) = bytes.strip_prefix(b"PXC1") {
        let retry = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        return full_draft_packet(retry, pending_map).map(Response::new);
    }
    let PreparedAgentRequest {
        snapshot,
        action,
        deadline,
        project,
    } = prepare_agent_request(&bytes, pending_map, stream_cache)?;
    drop(bytes);
    let id = snapshot.request_id.clone();
    if let Ok(mut ring) = live_lock(audit) {
        ring.runtime.phase(&id, runtime::Phase::Executing, Some(&snapshot.tab_id));
    }
    let lock = || live_lock(pending_map);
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
                match &project {
                    stream_cache::Input::Raster(base) => {
                        reply["project"] = lint::inspect_project(
                            base.as_ref(),
                            snapshot.path.as_deref(),
                            args.deep,
                            args.ascii_frame,
                            args.region.as_ref(),
                        )?;
                        if let Some(scope) = &snapshot.write_scope {
                            reply["writeScope"] = scope.describe(base.as_ref(), args.region.as_ref());
                        }
                    }
                    stream_cache::Input::Full(owned) => {
                        reply["project"] = lint::inspect_project(
                            owned.as_ref(),
                            snapshot.path.as_deref(),
                            args.deep,
                            args.ascii_frame,
                            args.region.as_ref(),
                        )?;
                        if let Some(scope) = &snapshot.write_scope {
                            reply["writeScope"] = scope.describe(owned.as_ref(), args.region.as_ref());
                        }
                    }
                }
            }
            LiveAction::Preview(options, ops) => {
                let trace = agent_ops::StrokeTrace::default()
                    .until(deadline)
                    .with_scope(snapshot.write_scope);
                let (image, report) = match &project {
                    stream_cache::Input::Raster(base) => {
                        agent_preview::preview_plan_with_trace(base.as_ref(), &options, &ops, trace)?
                    }
                    stream_cache::Input::Full(owned) => {
                        agent_preview::preview_plan_with_trace(owned.as_ref(), &options, &ops, trace)?
                    }
                };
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
        if !fits_http_body(&reply) {
            return Err("PAYLOAD_TOO_LARGE: 返回结果过大，请缩小请求范围。".into());
        }
        Ok((reply, None, None))
    })();
    let mut pending = lock()?;
    match result {
        Ok((reply, Some(packet), draft_candidate)) => {
            let entry = pending.get_mut(&id).ok_or(expired)?;
            if draft_candidate.is_some()
                && let Ok(mut ring) = live_lock(audit)
            {
                ring.runtime.phase(&id, runtime::Phase::Archiving, Some(&snapshot.tab_id));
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
                    record_completed_outcome(audit, &entry.meta, &outcome, now_ms());
                    finish_request(audit, &id, outcome.as_ref().map_err(String::as_str));
                    outcome
                }
                Err(error) => {
                    let (body, summary) = native_failure(&error);
                    if let Ok(mut ring) = live_lock(audit) {
                        ring.runtime.complete(&id, Err(&summary));
                        if let Some(meta) = &entry.meta {
                            ring.record(AgentAuditEntry::error(now_ms(), meta, None, None, &summary));
                        }
                        PUBLISH_DONE.notify_all();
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
    let body = copy_request_body(request)
        .map_err(|err| crate::agent_errors::coded(&String::from(err)))?;
    let pending = Arc::clone(&bridge.pending);
    let audit = Arc::clone(&bridge.audit);
    let task = tauri::async_runtime::spawn_blocking(move || {
        live_ipc(|| complete_agent_compare_request_inner(body, &pending, &audit))
    })
    .await;
    match task {
        Ok(result) => result,
        Err(_) => {
            crate::diagnostics::record("live_bridge.complete_compare.join");
            Err(crate::agent_errors::envelope("Agent command could not complete.", "INTERNAL"))
        }
    }
}

fn complete_agent_compare_request_inner(
    body: Vec<u8>,
    pending_map: &Mutex<HashMap<String, PendingOpEntry>>,
    audit: &Mutex<AuditRing>,
) -> Result<Response, String> {
    let raw = crate::project_io::unpack_snapshot_stream(body)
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
    if let Ok(mut ring) = live_lock(audit) {
        ring.runtime.phase(&snapshot.request_id, runtime::Phase::Executing, Some(&snapshot.tab_id));
    }
    let audit_tab = Some(snapshot.tab_id.clone());
    let audit_revision = Some(snapshot.revision);
    let id = snapshot.request_id;
    let lock = || live_lock(pending_map).map_err(str::to_owned);
    let expired = "EXPIRED: 找不到对应的实时代理操作请求（可能已超时）。";
    let taken = match lock() {
        Ok(mut guard) => guard
            .get_mut(&id)
            .and_then(|entry| Some((entry.action.take()?, entry.deadline))),
        Err(error) => {
            record_compare_audit(audit, audit_tab, audit_revision, Some(&error));
            return Err(error);
        }
    };
    let Some((action, deadline)) = taken else {
        return fail_compare_request(
            pending_map,
            audit,
            &id,
            audit_tab,
            audit_revision,
            expired,
        );
    };
    if Instant::now() >= deadline {
        return fail_compare_request(
            pending_map,
            audit,
            &id,
            audit_tab,
            audit_revision,
            "EXPIRED: Agent request timed out.",
        );
    }
    let LiveAction::Compare(args) = action else {
        return fail_compare_request(
            pending_map,
            audit,
            &id,
            audit_tab,
            audit_revision,
            "INVALID_ARGS: 不是对比请求。",
        );
    };
    let result: FileResult<Value> = (|| {
        let (image, report) = match &args.baseline_path {
            Some(path) => {
                let baseline = crate::project_io::open_project(Path::new(path))?;
                agent_preview::compare_preview(
                    &decoded,
                    &baseline,
                    agent_preview::BaselineSource::ExternalFile,
                    &args.options,
                )?
            }
            None if !baseline_bytes.is_empty() => {
                let (base, _) = decode_project_packet(baseline_bytes)?;
                agent_preview::compare_preview(
                    &decoded,
                    &base,
                    agent_preview::BaselineSource::Tab,
                    &args.options,
                )?
            }
            None => {
                return Err(
                    "NO_BASELINE: 没有可用的上一版本。请先完成一次 Agent 编辑，或提供 baselinePath。".into(),
                );
            }
        };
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
        if !fits_http_body(&reply) {
            return Err("PAYLOAD_TOO_LARGE: 返回结果过大，请缩小请求范围。".into());
        }
        Ok(reply)
    })();
    drop(raw);
    let entry = match lock() {
        Ok(mut pending) => pending.remove(&id),
        Err(error) => {
            record_compare_audit(audit, audit_tab, audit_revision, Some(&error));
            return Err(error);
        }
    };
    let Some(entry) = entry else {
        return fail_compare_request(
            pending_map,
            audit,
            &id,
            audit_tab,
            audit_revision,
            expired,
        );
    };
    let reply = match result {
        Ok(reply) => {
            record_compare_audit(audit, audit_tab, audit_revision, None);
            finish_request(audit, &id, Ok(&reply));
            reply
        }
        Err(error) => {
            let (body, summary) = native_failure(&error);
            record_compare_audit(audit, audit_tab, audit_revision, Some(&summary));
            finish_request(audit, &id, Err(&summary));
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
    if let Ok(mut ring) = live_lock(audit) {
        ring.runtime.complete(request_id, Ok(&reply));
        if let Some(meta) = &entry.meta {
            let tab_id = reply.get("tabId").and_then(Value::as_str).map(str::to_owned);
            let revision = reply.get("revision").and_then(Value::as_u64);
            ring.record(AgentAuditEntry::ok(now_ms(), meta, tab_id, revision));
        }
        ring.complete_confirmation(request_id);
        PUBLISH_DONE.notify_all();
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
            let prefixed = format!("ERROR: {error}");
            if let Ok(mut ring) = live_lock(audit) {
                if let Some(meta) = &entry.meta {
                    ring.record(AgentAuditEntry::error(now_ms(), meta, None, None, &prefixed));
                }
                ring.runtime.complete(request_id, Err(&prefixed));
                ring.fail_confirmation(request_id, error);
                PUBLISH_DONE.notify_all();
            }
            return Err(error.into());
        }
    };
    reply["changed"] = json!(reply["revision"].as_u64() != Some(revision));
    reply["playback"] = json!(playback);
    reply["previousRevision"] = reply["revision"].take();
    reply["revision"] = json!(revision);
    if let Ok(mut ring) = live_lock(audit) {
        ring.runtime.complete(request_id, Ok(&reply));
        if let Some(meta) = &entry.meta {
            ring.record(AgentAuditEntry::ok(now_ms(), meta, committed_tab, Some(revision)));
        }
        ring.complete_confirmation(request_id);
        PUBLISH_DONE.notify_all();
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
        Self { family: known_family(family), ..Self::default() }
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
/// Returns `(write_request, reply_timeout_secs)` from a single parse so
/// `http_exchange` does not re-parse the JSON payload just to compute timeouts.
fn validate_local_request_with_timeout(
    path: &str,
    body: Option<&[u8]>,
) -> FileResult<(Option<LiveRequest>, u64)> {
    if path == "/open" {
        // Resolve a relative file in the desktop, not the MCP process.
        let req: LiveRequest = serde_json::from_slice(body.unwrap_or_default())?;
        let edit = edit_budget_ms(path, req.approval_timeout_ms, true).div_ceil(1000);
        let timeout = edit + (reply_timeout_secs(path) - edit_timeout_secs(path));
        return Ok((Some(req), timeout));
    }
    if matches!(path, "/stream" | "/apply-ops" | "/apply-ops-checked" | "/create") {
        let (request, action) = parse_request(path, body.unwrap_or_default())?;
        let review = matches!(path, "/create")
            || matches!(&action, LiveAction::Stream(args) if args.review_point());
        let edit = edit_budget_ms(path, request.approval_timeout_ms, review).div_ceil(1000);
        let timeout = edit + (reply_timeout_secs(path) - edit_timeout_secs(path));
        // All stream steps have receipts. Even a legacy cancel allowed on a
        // locked tab may have discarded the draft before losing its reply.
        let write = (path == "/stream" || is_write_action(&action)).then_some(request);
        return Ok((write, timeout));
    }
    Ok((None, reply_timeout_secs(path)))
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

fn mcp_headers(
    method: &str,
    path: &str,
    connection: Option<&ClientConnection>,
    verification: Option<uuid::Uuid>,
) -> String {
    // CLI and internal scope probes have no stdio MCP connection.
    let Some(client) = connection else { return String::new() };
    let mut headers = concat!("X-PixelPen-MCP-Version: ", env!("CARGO_PKG_VERSION"), "\r\n").to_owned();
    if !client.family.is_empty() {
        headers.push_str(&format!("X-PixelPen-MCP-Family: {}\r\n", client.family));
    }
    if let ("GET", "/status", Some(id)) = (method, path, verification) {
        headers.push_str(&format!("X-PixelPen-MCP-Verification: {id}\r\n"));
    }
    headers
}

fn http_exchange(
    disc: &SessionDiscovery,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    connection: Option<&ClientConnection>,
    verification: Option<uuid::Uuid>,
) -> FileResult<Value> {
    let (write, timeout_secs) = validate_local_request_with_timeout(path, body)?;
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
    let reply_timeout = Duration::from_secs(timeout_secs + 3);
    // Winsock shutdown on a duplicate handle may leave the original recv
    // blocked until the peer replies. During approval that peer is itself
    // waiting for our disconnect. Bound each wait, not the review window.
    let poll = cfg!(windows) && (connection.is_some() || scope_query.is_some());
    let read_wait = if poll { Duration::from_millis(100) } else { reply_timeout };
    stream.set_read_timeout(Some(read_wait))?;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let body_bytes = body.unwrap_or(&[]);
    let mcp_headers = mcp_headers(method, path, connection, verification);
    let header = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n{mcp_headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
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
mod tests;
