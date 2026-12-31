use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Instant;

use crate::project_io::operation::Operation;

mod runtime;
mod pool;
mod output;
mod catalog;
mod local;
mod cache;
mod wire;
mod tasks;
mod elicitation;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent_ops::{self, AgentOp, CreateProjectSpec, ImageImportMode};
use crate::agent_preview::{self, PreviewOptions};
use crate::exporters::bmfont::{export_bmfont, BmfontExportOptions};
use crate::lint::{self, Rules};
use crate::{art_guide, live_bridge};
use crate::macro_runner;
use crate::project_io::{error, open_project, AppError, FileResult, ProjectTarget};
use crate::schema::{
    EngineOptions, ExportProfile, ExportTarget, LayerSplit, MacroDef, PackingLayout, PackingOptions,
};
use crate::style_pipeline::{self, StylePipelineOptions};
use crate::sync::{output_guard::SourceFile, run_mcp_profiles, sync_workspace};

use catalog::TOOLS_CATALOG;
#[cfg(test)]
use catalog::{annotate_tools, tool_definitions};
static SCHEMA_JSON: LazyLock<Value> = LazyLock::new(agent_ops::schema_json);
static SCHEMA_PRETTY: LazyLock<String> = LazyLock::new(|| {
    serde_json::to_string_pretty(&*SCHEMA_JSON).unwrap_or_default()
});

pub(crate) const SUPPORTED_PROTOCOL_VERSION: &str = "2025-11-25";
pub(crate) const MODERN_PROTOCOL_VERSION: &str = "2026-07-28";

const INSTRUCTIONS: &str = concat!(
    "Start live work with pixelpen_live_status (lang: zh or en). For art, read its complete artGuide.guide overview. ",
    "No local skill or extra overview call required. Use pixelpen_art_guide only for relevant topics before ",
    "pixelpen_live_inspect, e.g. topics [character, style, light] with includeOverview=false for figures. ",
    "Reuse matching topics for the same server, guideVersion and language in this conversation. ",
    "For connection checks stop after status. If connectionNotice is present, report both versions and recommend reconnecting before using new features. ",
    "Follow the requested style, palette and scope. ",
    "For critique only, inspect existing art without starting a drawing or changing the project. ",
    "Match comparable assets at display size. Preserve intentional features and protect unrelated areas, layers and frames. ",
    "Default to at most 32 visible colors per composite frame unless the brief or palette dictates otherwise. ",
    "Share ramps and keep useful outlines and overlap lines. For figures check same-view pose, proportions, pivot, support, ",
    "shoulder-elbow-wrist and hip-knee-ankle. Read gestures from palm orientation and contact. Project foot placement ",
    "from the ground plane and check which faces of gear are visible as it turns. ",
    "For props check symmetry of paired parts and light each side separately. ",
    "Respect readOnly and locked tabs. Never create or open a project just to connect, verify or critique. Errors carry a stable code field alongside the message. ",
    "Pin the requested tabId, else session.agentTabId, else the original active tab. Never change focus. Do not substitute another target if the requested one is unavailable. ",
    "For a clear drawing request with no target and no open tabs use pixelpen_live_create with intent firstDrawing. If tabs exist, only create another when the user explicitly requests a new project (intent newProject, expectedTabIds from session.tabs). ",
    "Use the user's project type, size, animation timing and atlas settings first. Choose suitable missing values when clear, otherwise ask. Never invent a disk path. Only use pixelpen_live_open for a requested existing .pxp. ",
    "After create or open, check pixelpen_live_status and pixelpen_live_inspect with the returned tabId. Verify write access, frame, layer and revision before drawing. ",
    "When asked to draw or refine, immediately after inspection begin pixelpen_live_stream with tabId and expectedRevision. Begin may first add layers, frames, tags or palette setup before strokes. ",
    "Use a single brush for simple work. For collaboration check tab.brushPolicy, begin with brushes and no ops, then have one coordinator append ordered batches in a shared stream. Respect stopped brushes. ",
    "Append strokes as generated, never replay a precomputed drawing. Send heartbeat while thinking so the stream does not expire. Inspect drafts via pixelpen_live_preview with tabId and streamId, ",
    "using view silhouette for pose, grayscale for values and color at scale 1 before finish. Use pixelpen_live_compare for a before/after image and change regions. ",
    "Check actual draft colors with pixelpen_live_inspect(tabId, streamId, deep=true) via project.frameDiagnostics[].uniqueColors. ",
    "A stream can require per-step confirmation or scoped approval. Multi-brush finish always requests whole-draft review. The user decides whether to apply and save. Respect changed locks, scope and manual takeover. ",
    "Only report saving to the original file when finish returns autosave.kind=project. A draft or recovery is a separate copy. ",
    "Before each live write choose a new operationId (e.g. UUID). After disconnect or timeout query pixelpen_live_control action=status. ",
    "Do not replay unknown outcomes. cancelRequest withdraws one unclaimed operation. stopStream retains the accepted draft. ",
    "Disk tools accept local.<unique-id> within this MCP process only. Query these IDs through the same control tool. ",
    "Stop on CANCELLED. Reinspect on conflict. Reserve pixelpen_live_apply_ops for structure or explicit batches. ",
    "For files use pixelpen_inspect, pixelpen_render_preview and pixelpen_apply_ops. See pixelpen_schema. ",
    "Tool results may carry structuredContent mirroring content[0].text, and every tool declares a title, ",
    "annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint) and an object outputSchema. ",
    "Add _meta.progressToken to tools/call params for notifications/progress; cancel an in-flight call with ",
    "notifications/cancelled and its requestId. Discover per-topic guides via resources/templates/list: ",
    "pixelpen://guide/{topic} and pixelpen://guide-en/{topic}."
);

/// Type-tagged JSON-RPC request id so `1` and `"1"` never collide in the in-flight table.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum RequestIdKey {
    String(String),
    Number(String),
    Null,
    Other(String),
}

impl RequestIdKey {
    fn from_value(value: &Value) -> Self {
        match value {
            Value::String(text) => Self::String(text.clone()),
            Value::Number(number) => Self::Number(number.to_string()),
            Value::Null => Self::Null,
            other => Self::Other(other.to_string()),
        }
    }
}

struct ToolCall {
    id: Value,
    modern: bool,
    task: Option<tasks::Task>,
    key: RequestIdKey,
    flag: AtomicBool,
    live: Option<live_bridge::ClientConnection>,
    operation: Arc<Operation>,
    local_id: Option<String>,
    received: Instant,
    progress: Option<Value>,
}

impl ToolCall {
    fn cancel(&self) {
        self.operation.cancel();
        self.flag.store(true, Ordering::Release);
        if let Some(connection) = &self.live {
            connection.cancel();
        }
    }
}

type InFlight = Arc<Mutex<HashMap<RequestIdKey, Arc<ToolCall>>>>;
type DispatchFn = dyn Fn(&str, Value, &ToolCall) -> Value + Send + Sync + 'static;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Shutdown still needs the outstanding handles to withdraw the work.
    mutex.lock().unwrap_or_else(|poisoned| {
        crate::diagnostics::record("mcp.shutdown.lock");
        poisoned.into_inner()
    })
}

/// Starts the embedded JSON-RPC 2.0 stdio MCP Server (`PixelPen --mcp`).
/// stdout is reserved exclusively for newline-delimited JSON-RPC messages; logs go to stderr.
pub fn run_stdio() -> i32 {
    runtime::serve_stdio(Arc::new(dispatch_request))
}

fn dispatch_request(name: &str, args: Value, call: &ToolCall) -> Value {
    dispatch_call(name, args, Some(&call.flag), call.live.as_ref())
}

#[cfg(test)]
pub fn run_io<R: BufRead, W: Write + Send + 'static>(reader: R, writer: W) -> i32 {
    run_io_with_calls(reader, writer, dispatch_request)
}

/// Shared implementation of [`run_io`]. Tests inject their own dispatch to hold a tool call
/// open with channels/barriers without adding test-only tools to the production catalog.
#[cfg(test)]
fn run_io_with_dispatch<R, W, F>(reader: R, writer: W, dispatch: F) -> i32
where
    R: BufRead,
    W: Write + Send + 'static,
    F: Fn(&str, Value, &AtomicBool) -> Value + Send + Sync + 'static,
{
    run_io_with_calls(reader, writer, move |name, args, call| dispatch(name, args, &call.flag))
}

#[cfg(test)]
fn run_io_with_calls<R, W, F>(mut reader: R, writer: W, dispatch: F) -> i32
where
    R: BufRead,
    W: Write + Send + 'static,
    F: Fn(&str, Value, &ToolCall) -> Value + Send + Sync + 'static,
{
    runtime::serve(|_| runtime::next_request(&mut reader), writer, Arc::new(dispatch))
}

fn progress_notification(token: &Value, progress: u64, total: Option<u64>) -> Value {
    let mut params = json!({ "progressToken": token, "progress": progress });
    if let Some(total) = total {
        params["total"] = json!(total);
    }
    json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": params })
}

fn structured_error(payload: &Value) -> Value {
    let mut result = tool_ok_json(payload);
    result["isError"] = Value::Bool(true);
    result
}

fn busy(stage: &str) -> Value {
    structured_error(&json!({
        "ok":false, "code":"BUSY", "stage":stage, "retryAfterMs":100,
        "error":"BUSY: MCP capacity reached. No work was admitted.", "admitted":false
    }))
}

// Serde can also decode structs from positional arrays. Check the named
// arguments before scheduling so the worker sees the same autoFix/dryRun
// fields that determined its read or write lane.
fn tool_call_name(params: &Value) -> Result<&str, &'static str> {
    if params.get("arguments").is_some_and(|args| !args.is_object()) {
        return Err("Expected a tool arguments object.");
    }
    params.get("name").and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .ok_or("Expected a tool name.")
}

pub fn handle_jsonrpc_message(msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return id.map(|req_id| jsonrpc_error(req_id, -32600, "Missing JSON-RPC method".into()));
    };
    let params = &msg["params"];

    // Notifications (no id) require no response per JSON-RPC 2.0
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let req_id = id.unwrap_or(Value::Null);
    let modern = match wire::modern(method, params, &req_id) {
        Ok(value) => value,
        Err(error) => return Some(error),
    };

    let result = match method {
        "server/discover" => Ok(wire::discovery()),
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(SUPPORTED_PROTOCOL_VERSION);
            let negotiated = if matches!(requested, "2024-11-05" | "2025-03-26" | "2025-06-18" | SUPPORTED_PROTOCOL_VERSION) {
                requested
            } else {
                SUPPORTED_PROTOCOL_VERSION
            };
            Ok(json!({
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false }
                },
                "serverInfo": if negotiated == SUPPORTED_PROTOCOL_VERSION {wire::description()} else {wire::identity()},
                "instructions": INSTRUCTIONS
            }))
        }
        "ping" if !modern => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": TOOLS_CATALOG.clone() })),
        "tools/call" => wire::tool_name(params, modern).map(|name| {
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            // This single-message helper owns no form state. Only the stdio
            // session can safely correlate replies or start interactive calls.
            if params.get("requestState").is_some() || params.get("inputResponses").is_some()
                || (name == "pixelpen_live_create" && args.get("askUser").is_some_and(|v| v != false))
            {
                return tool_err("INVALID_ARGS: Use the MCP stdio session for interactive canvas creation.");
            }
            if modern && let Some(hint) = catalog::argument_error(name, &args) {
                return tool_err(hint);
            }
            dispatch_tool(name, args, None)
        }).map_err(|error| (-32602, error.into())),
        "resources/list" => Ok(json!({
            "resources": [
                {
                    "uri": "pixelpen://schema",
                    "name": "PixelPen Agent Schema",
                    "description": "Complete JSON schema for AgentOp mutations, Lint rules, Macro steps, and export targets.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "pixelpen://guide",
                    "name": "PixelPen Pixel Art Workshop",
                    "description": "Pixel art overview with offline links and topic keys for pixelpen_art_guide.",
                    "mimeType": "text/markdown"
                },
                {
                    "uri": "pixelpen://diagnostics",
                    "name": "PixelPen MCP Diagnostics",
                    "description": "Current process queue depths, capacity, cancellations, busy responses and timing. Excludes file paths and payloads.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "pixelpen://guide-en",
                    "name": "PixelPen Pixel Art Workshop (English)",
                    "description": "Condensed English art guide overview.",
                    "mimeType": "text/markdown"
                }
            ]
        })),
        "resources/templates/list" => Ok(json!({
            "resourceTemplates": [
                {
                    "uriTemplate": "pixelpen://guide/{topic}",
                    "name": "PixelPen Pixel Art Workshop Topic",
                    "description": "One offline art guide topic by key, matching the pixelpen_art_guide topic values: overview, character, style, light, motion, materials, nature, projection, scenes.",
                    "mimeType": "text/markdown"
                },
                {
                    "uriTemplate": "pixelpen://guide-en/{topic}",
                    "name": "PixelPen Pixel Art Workshop Topic (English)",
                    "description": "Condensed English edition of one art guide topic by key: overview, character, style, light, motion, materials, nature, projection, scenes.",
                    "mimeType": "text/markdown"
                }
            ]
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
            read_resource(uri)
        }
        _ => Err((-32601, format!("Method not found: {method}"))),
    };

    Some(match result {
        Ok(mut value) => {
            if modern {
                wire::complete(&mut value);
                if method == "server/discover" {
                    value["_meta"]["io.modelcontextprotocol/serverInfo"] = wire::description();
                } else if method == "tools/list" {
                    wire::tools(&mut value, true);
                }
                cache::annotate(method, params, &mut value);
            }
            json!({ "jsonrpc": "2.0", "id": req_id, "result": value })
        }
        Err((code, message)) => jsonrpc_error(req_id, code, message),
    })
}

fn jsonrpc_error(id: Value, code: i32, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn resource_contents(uri: &str, mime_type: &str, text: &str) -> Value {
    json!({
        "contents": [{
            "uri": uri,
            "mimeType": mime_type,
            "text": text
        }]
    })
}

/// Resolves the three exact resources plus the `pixelpen://guide/{topic}` and
/// `pixelpen://guide-en/{topic}` templates. Unknown or empty topics are JSON-RPC -32602.
fn read_resource(uri: &str) -> Result<Value, (i32, String)> {
    match uri {
        // The stdio session supplies its own live snapshot before this
        // stateless handler. A direct in-process call has no running pools.
        "pixelpen://diagnostics" => Ok(resource_contents(
            uri, "application/json", r#"{"scope":"mcp","groups":[],"active":false}"#,
        )),
        "pixelpen://schema" => Ok(resource_contents(
            uri,
            "application/json",
            &SCHEMA_PRETTY,
        )),
        "pixelpen://guide" => Ok(resource_contents(uri, "text/markdown", art_guide::SKILL)),
        "pixelpen://guide-en" => Ok(resource_contents(uri, "text/markdown", art_guide::EN_SKILL)),
        _ => {
            let (topic, lang) = if let Some(topic) = uri.strip_prefix("pixelpen://guide/") {
                (topic, art_guide::GuideLang::Zh)
            } else if let Some(topic) = uri.strip_prefix("pixelpen://guide-en/") {
                (topic, art_guide::GuideLang::En)
            } else {
                return Err((-32602, format!("Unknown resource URI: {uri:?}")));
            };
            if topic.is_empty() {
                return Err((-32602, format!("Missing guide topic in resource URI: {uri:?}")));
            }
            let Some((_, text)) = art_guide::lookup(Some(topic), lang) else {
                return Err((
                    -32602,
                    format!(
                        "Unknown guide topic {topic:?}. Choose one of: {}",
                        art_guide::TOPICS
                            .iter()
                            .map(|(key, _)| *key)
                            .collect::<Vec<_>>()
                            .join(", ")
                    ),
                ));
            };
            Ok(resource_contents(uri, "text/markdown", text))
        }
    }
}

fn tool_ok_json(value: &Value) -> Value {
    let mut result = json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
        }],
        "isError": false
    });
    // 2025-06-18 structured output: only JSON object results get structuredContent, and it is
    // the exact object the text block serialises.
    if value.is_object() {
        result["structuredContent"] = value.clone();
    }
    result
}

fn tool_ok_owned(value: Value) -> Value {
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
    let mut result = json!({
        "content": [{
            "type": "text",
            "text": text
        }],
        "isError": false
    });
    if value.is_object() {
        result["structuredContent"] = value;
    }
    result
}

fn tool_err(message: impl Into<String>) -> Value {
    structured_error(&crate::agent_errors::coded(&message.into()))
}

fn failure_payload(err: &AppError, fallback: &str) -> Value {
    // Preserve all fields from the desktop, including operation receipts. File
    // errors carry their own type and may have arbitrary localized display text.
    let mut payload = if let Some(live) = err.downcast_ref::<live_bridge::LiveClientError>() {
        live.0.clone()
    } else {
        json!({"ok":false, "code":error::classify(err), "error":err.to_string()})
    };
    crate::agent_errors::normalize_code(&mut payload, fallback);
    payload
}

/// The original report and its ordering remain available to clients handling
/// partial success. Promote only failure fields, never a row's path or files.
fn summarize_failures(report: &mut Value, rows: &str, fallback: &str) -> bool {
    let mut first = None;
    if let Some(items) = report[rows].as_array_mut() {
        for (index, item) in items.iter_mut().enumerate() {
            if item["success"] != false && item["status"] != "failed" {
                continue;
            }
            if !item["error"].is_string() {
                item["error"] = json!("A batch item failed. Check the item report.");
            }
            crate::agent_errors::normalize_code(item, fallback);
            first.get_or_insert(index);
        }
    }
    let Some(index) = first else { return false };
    for field in ["code", "error", "details", "retryable"] {
        if let Some(value) = report[rows][index].get(field) {
            report[field] = value.clone();
        }
    }
    true
}

fn batch_result(mut report: Value, rows: &str, fallback: &str) -> Value {
    if summarize_failures(&mut report, rows, fallback) {
        report["ok"] = json!(false);
        structured_error(&report)
    } else {
        tool_ok_json(&report)
    }
}

fn is_cancelled(cancelled: Option<&AtomicBool>) -> bool {
    cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

fn dispatch_tool(name: &str, args: Value, cancelled: Option<&AtomicBool>) -> Value {
    dispatch_call(name, args, cancelled, None)
}

fn valid_control(args: &Value) -> bool {
    let Some(fields) = args.as_object() else { return false };
    match args["action"].as_str() {
        Some("status" | "cancelRequest") => fields.len() == 2 &&
            args["operationId"].as_str().is_some_and(|id| local::valid_id(id) && !id.starts_with(local::PREFIX)),
        Some("stopStream") => fields.len() == 3 && ["tabId", "streamId"].iter().all(|k|
            args[*k].as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= 256)),
        _ => false,
    }
}

fn dispatch_call(name: &str, args: Value, cancelled: Option<&AtomicBool>, connection: Option<&live_bridge::ClientConnection>) -> Value {
    if matches!(name, "pixelpen_live_stream" | "pixelpen_live_apply_ops" | "pixelpen_live_create" | "pixelpen_live_open") {
        if args.get("operationId").is_some_and(|v| !v.as_str().is_some_and(|id|
            local::valid_id(id) && !id.starts_with(local::PREFIX))) {
            return tool_err("INVALID_ARGS: Use a unique 1-96 character ASCII operationId containing letters, digits, dots, underscores or hyphens. The local. prefix is reserved.");
        }
        if args.get("approvalTimeoutMs").is_some_and(|v|
            !v.as_u64().is_some_and(|ms| (1..=180_000).contains(&ms))) {
            return tool_err("INVALID_ARGS: approvalTimeoutMs must be an integer in 1..180000.");
        }
    }
    let outcome: FileResult<Value> = match name {
        "pixelpen_schema" => Ok(json!({
            "content": [{ "type": "text", "text": SCHEMA_PRETTY.as_str() }],
            "isError": false,
            "structuredContent": SCHEMA_JSON.clone()
        })),
        "pixelpen_art_guide" => match art_guide::tool_response(&args) {
            Ok(guide) => Ok(tool_ok_owned(guide)),
            Err(message) => return tool_err(message),
        },
        "pixelpen_create_project" => handle_create_project(args),
        "pixelpen_import_asset" => handle_import_asset(args),
        "pixelpen_inspect" => handle_inspect(args),
        "pixelpen_apply_ops" => handle_apply_ops(args),
        "pixelpen_render_preview" => handle_render_preview(args),
        "pixelpen_validate" => handle_validate(args),
        "pixelpen_run_macro" => handle_run_macro(args, cancelled),
        "pixelpen_export" => handle_export(args),
        "pixelpen_export_bmfont" => handle_export_bmfont(args),
        "pixelpen_unify_assets" => handle_unify_assets(args),
        "pixelpen_batch_sync" => handle_batch_sync(args),
        "pixelpen_live_control" => {
            if !valid_control(&args) {
                return tool_err("INVALID_ARGS: Use status or cancelRequest with operationId, or stopStream with tabId and streamId.");
            }
            live_bridge::client_request_live("/control", &args, connection).map(tool_ok_owned)
        }
        "pixelpen_live_status" => {
            let lang = match art_guide::GuideLang::from_tool_args(&args) {
                Ok(lang) => lang,
                Err(message) => return tool_err(message),
            };
            // Enrich only the MCP result. The desktop's internal /status polling stays lightweight.
            live_bridge::client_request_live("/status", &args, connection).map(|mut status| {
                status["mcpVersion"] = json!(env!("CARGO_PKG_VERSION"));
                // Covers the opposite pairing: an older desktop with a newer client MCP.
                live_bridge::add_version_notice(&mut status, Some(env!("CARGO_PKG_VERSION")));
                status["artGuide"] = json!({
                    "topic": "overview",
                    "lang": lang.code(),
                    "guideVersion": art_guide::guide_version(),
                    "guide": lang.overview(),
                    "tool": "pixelpen_art_guide",
                    "instruction": match lang {
                        art_guide::GuideLang::Zh => "作画前阅读此总览。需要专题时，在 pixelpen_live_inspect 前用 topic 读单篇，或用 topics 配合 includeOverview=false 读 1 至 3 篇。仅验连时到此为止。",
                        art_guide::GuideLang::En => "Read this overview for drawing. If needed before pixelpen_live_inspect, use topic for one section or topics with includeOverview=false for 1–3 sections. Stop here for connection checks.",
                    }
                });
                tool_ok_owned(status)
            })
        }
        "pixelpen_live_inspect" => live_bridge::client_request_live("/inspect", &args, connection).map(tool_ok_owned),
        "pixelpen_live_stream" => live_bridge::client_request_live("/stream", &args, connection).map(|mut reply| {
            if args["action"] == "begin" && reply["streamId"].is_string() {
                reply["artDirection"] = json!(art_guide::DRAWING_CUE);
            }
            tool_ok_owned(reply)
        }),
        "pixelpen_live_apply_ops" => live_bridge::client_request_live("/apply-ops", &args, connection).map(tool_ok_owned),
        "pixelpen_live_preview" => live_bridge::client_request_live("/preview", &args, connection)
            .and_then(|reply| live_image_result(reply, "Missing live preview PNG")),
        "pixelpen_live_create" => live_bridge::client_request_live("/create", &args, connection).map(tool_ok_owned),
        "pixelpen_live_open" => live_bridge::client_request_live("/open", &args, connection).map(tool_ok_owned),
        "pixelpen_live_compare" => live_bridge::client_request_live("/compare", &args, connection)
            .and_then(|reply| live_image_result(reply, "Missing live compare PNG")),
        _ => return tool_err(format!("NOT_FOUND: Unknown PixelPen MCP tool: {name:?}")),
    };
    match outcome {
        Ok(val) => val,
        Err(err) => structured_error(&failure_payload(&err, "INVALID_INPUT")),
    }
}

fn handle_create_project(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        output_path: PathBuf,
        #[serde(flatten)]
        spec: CreateProjectSpec,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let target = ProjectTarget::capture(&parsed.output_path)?;
    let project = agent_ops::create_project(parsed.spec)?;
    if let Some(dir) = parsed
        .output_path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
    {
        crate::project_io::operation::checkpoint()?;
        std::fs::create_dir_all(dir)?;
    }
    live_bridge::check_agent_output(&parsed.output_path)?;
    target.write(&project)?;
    Ok(tool_ok_json(&json!({
        "ok": true,
        "outputPath": parsed.output_path,
        "name": project.manifest.name,
        "width": project.manifest.width,
        "height": project.manifest.height,
        "fps": project.manifest.fps,
        "frameCount": project.manifest.frames.len(),
        "layerCount": project.manifest.layers.len(),
        "palette": project.manifest.palette
    })))
}

fn handle_import_asset(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        input_path: PathBuf,
        output_path: PathBuf,
        #[serde(default = "default_auto_mode")]
        mode: ImageImportMode,
        #[serde(default)]
        cell_w: Option<u32>,
        #[serde(default)]
        cell_h: Option<u32>,
    }
    fn default_auto_mode() -> ImageImportMode {
        ImageImportMode::Auto
    }
    let parsed: Args = serde_json::from_value(args)?;
    let cell_size = match (parsed.cell_w, parsed.cell_h) {
        (Some(w), Some(h)) => Some((w, h)),
        (None, None) => None,
        _ => return Err(error::Kind::InvalidArgs.error("请同时提供格宽和格高。 / Provide both cellW and cellH together.")),
    };
    let target = ProjectTarget::capture(&parsed.output_path)?;
    let project = agent_ops::import_image_project(&parsed.input_path, parsed.mode, cell_size)?;
    if let Some(dir) = parsed
        .output_path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
    {
        crate::project_io::operation::checkpoint()?;
        std::fs::create_dir_all(dir)?;
    }
    live_bridge::check_agent_output(&parsed.output_path)?;
    target.write(&project)?;
    Ok(tool_ok_json(&json!({
        "ok": true,
        "inputPath": parsed.input_path,
        "outputPath": parsed.output_path,
        "width": project.manifest.width,
        "height": project.manifest.height,
        "frameCount": project.manifest.frames.len(),
        "layerCount": project.manifest.layers.len()
    })))
}

fn handle_inspect(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(default)]
        deep: bool,
        #[serde(default)]
        ascii_frame: Option<usize>,
        region: Option<agent_preview::PixelRegion>,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let info = lint::inspect_file(&parsed.path, parsed.deep, parsed.ascii_frame, parsed.region.as_ref())?;
    Ok(tool_ok_json(&info))
}

fn handle_apply_ops(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Args {
        path: PathBuf,
        ops: Vec<AgentOp>,
        #[serde(default)]
        output_path: Option<PathBuf>,
        #[serde(default)]
        dry_run: bool,
    }
    let parsed: Args = serde_json::from_value(args)?;
    if parsed.ops.is_empty() {
        return Err(error::Kind::InvalidArgs.error("ops 数组不能为空。"));
    }
    let dst = parsed.output_path.as_deref().unwrap_or(&parsed.path);
    let target = (!parsed.dry_run).then(|| ProjectTarget::capture(dst)).transpose()?;
    let mut project = open_project(&parsed.path)?;
    let report = agent_ops::apply_ops(&mut project, &parsed.ops, parsed.dry_run)?;
    if let Some(target) = target {
        if let Some(dir) = dst.parent().filter(|d| !d.as_os_str().is_empty()) {
            crate::project_io::operation::checkpoint()?;
            std::fs::create_dir_all(dir)?;
        }
        live_bridge::check_agent_output(dst)?;
        target.write_from(&parsed.path, &mut project)?;
    }
    Ok(tool_ok_json(&json!({
        "ok": true,
        "path": dst,
        "report": report
    })))
}

fn handle_render_preview(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(default)]
        output_path: Option<PathBuf>,
        #[serde(default)]
        ops: Vec<AgentOp>,
        #[serde(flatten)]
        options: PreviewOptions,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let project = open_project(&parsed.path)?;
    let (rendered, report) = agent_preview::preview_plan(&project, &parsed.options, &parsed.ops)?;
    if let Some(ref out_path) = parsed.output_path {
        if !out_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("png")) {
            return Err(error::Kind::InvalidArgs.error("outputPath must end in .png"));
        }
        let source = SourceFile::open(&parsed.path)?;
        source.check_output(out_path)?;
        if let Some(dir) = out_path.parent().filter(|d| !d.as_os_str().is_empty()) {
            crate::project_io::operation::checkpoint()?;
            std::fs::create_dir_all(dir)?;
        }
        crate::project_io::atomic_write(out_path, |file| {
            file.write_all(&rendered.png_bytes)?;
            source.check_output(out_path)?;
            Ok(())
        })?;
    }
    let summary = json!({
        "ok": true,
        "outputPath": parsed.output_path,
        "width": rendered.width,
        "height": rendered.height,
        "scale": rendered.scale,
        "frames": rendered.frames,
        "view": parsed.options.view,
        "region": parsed.options.region,
        "onionSkin": parsed.options.onion_skin,
        "bytes": rendered.png_bytes.len(),
        "report": report
    });
    image_result(summary, Value::String(rendered.png_base64()))
}

fn live_image_result(mut reply: Value, missing: &str) -> FileResult<Value> {
    let png = reply.as_object_mut().and_then(|obj| obj.remove("pngBase64"));
    match png.filter(Value::is_string) {
        Some(png) => image_result(reply, png),
        None => Ok(structured_error(&crate::agent_errors::envelope(missing, "INVALID_RESPONSE"))),
    }
}

fn image_result(summary: Value, png: Value) -> FileResult<Value> {
    let text = serde_json::to_string_pretty(&summary)?;
    let mut result = json!({
        "content": [
            { "type": "text", "text": text },
            { "type": "image", "data": png, "mimeType": "image/png" }
        ],
        "isError": false
    });
    // The summary is an object, so structuredContent mirrors content[0].text exactly.
    if summary.is_object() {
        result["structuredContent"] = summary;
    }
    Ok(result)
}

fn handle_validate(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(default)]
        rules: Rules,
        #[serde(default)]
        auto_fix: bool,
    }
    let parsed: Args = serde_json::from_value(args)?;
    if parsed.auto_fix {
        live_bridge::check_agent_output(&parsed.path)?;
        let (projects, fixes) = lint::validate_and_fix(&parsed.path, &parsed.rules)?;
        let passed = !projects
            .iter()
            .any(|p| !p.violations.is_empty() || p.truncated);
        Ok(tool_ok_json(&json!({
            "ok": passed,
            "projects": projects,
            "fixes": fixes
        })))
    } else {
        let projects = lint::validate(&parsed.path, &parsed.rules)?;
        let passed = !projects
            .iter()
            .any(|p| !p.violations.is_empty() || p.truncated);
        Ok(tool_ok_json(&json!({
            "ok": passed,
            "projects": projects
        })))
    }
}

fn handle_run_macro(args: Value, cancelled: Option<&AtomicBool>) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(rename = "macro")]
        definition: MacroDef,
    }
    let parsed: Args = serde_json::from_value(args)?;
    if is_cancelled(cancelled) {
        return Err(error::Kind::Cancelled.error("CANCELLED: macro cancelled before execution"));
    }
    live_bridge::check_agent_output(&parsed.path)?;
    let results = macro_runner::execute_path(&parsed.path, &parsed.definition)?;
    let mut entries = Vec::new();
    for (file_path, res) in results {
        // Best-effort cancellation: stop assembling the report as soon as the client cancelled.
        // The worker sees the same flag and stays silent, so this is never sent as a response.
        if is_cancelled(cancelled) {
            return Err(error::Kind::Cancelled.error("CANCELLED: macro cancelled"));
        }
        let mut entry = match res {
            Ok(exports) => {
                let mut entry = json!({"exports": exports});
                let failed = summarize_failures(&mut entry, "exports", "EXPORT_FAILED");
                entry["success"] = json!(!failed);
                entry
            }
            Err(err) => {
                let mut entry = failure_payload(&err, "INVALID_INPUT");
                entry["success"] = json!(false);
                entry
            }
        };
        entry["path"] = json!(file_path);
        entries.push(entry);
    }
    Ok(batch_result(json!({"ok":true, "entries":entries}), "entries", "BATCH_FAILED"))
}

fn handle_export(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(default)]
        all_profiles: bool,
        #[serde(default)]
        profile: Option<String>,
        #[serde(default)]
        target: Option<ExportTarget>,
        #[serde(default)]
        output_dir: Option<String>,
        #[serde(default)]
        base_name: Option<String>,
        #[serde(default)]
        scale: Option<u32>,
        #[serde(default)]
        trim: bool,
        #[serde(default)]
        dedup: bool,
        #[serde(default)]
        padding: Option<u32>,
        #[serde(default)]
        extrude: Option<u32>,
        #[serde(default)]
        pot: bool,
        #[serde(default)]
        columns: Option<u32>,
        #[serde(default)]
        layout: Option<PackingLayout>,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let project = open_project(&parsed.path)?;
    // As in the CLI, a saved profile owns its output plan. Silently dropping
    // a supplied destination or selecting every profile can overwrite files
    // outside the requested export.
    let temporary = parsed.target.is_some() || parsed.output_dir.is_some()
        || parsed.base_name.is_some() || parsed.scale.is_some() || parsed.trim
        || parsed.dedup || parsed.padding.is_some() || parsed.extrude.is_some()
        || parsed.pot || parsed.columns.is_some() || parsed.layout.is_some();
    if (parsed.all_profiles && parsed.profile.is_some())
        || (temporary && (parsed.all_profiles || parsed.profile.is_some()))
    {
        return Err(error::Kind::InvalidArgs.error(
            "Choose allProfiles=true, one saved profile, or target + outputDir with temporary export options.",
        ));
    }
    let results = if parsed.all_profiles {
        if project.manifest.export_profiles.is_empty() {
            return Ok(tool_err("NOT_FOUND: The project has no saved export profiles."));
        }
        run_mcp_profiles(&project, &project.manifest.export_profiles, &parsed.path)?
    } else if let Some(name) = parsed.profile {
        let mut matches = project
            .manifest
            .export_profiles
            .iter()
            .filter(|p| p.id == name || p.name == name);
        let Some(profile) = matches.next() else {
            let message = format!("找不到名为 {name:?} 的导出预设。");
            return Ok(structured_error(&crate::agent_errors::envelope(&message, "NOT_FOUND")));
        };
        if matches.next().is_some() {
            return Err(error::Kind::InvalidArgs.error("More than one export profile matches. Use a unique profile ID."));
        }
        run_mcp_profiles(&project, std::slice::from_ref(profile), &parsed.path)?
    } else if let (Some(target), Some(output_dir)) = (parsed.target, parsed.output_dir) {
        let mut packing = PackingOptions {
            layout: parsed.layout.unwrap_or(PackingLayout::Packed),
            pot: parsed.pot,
            square: None,
            columns: parsed.columns,
            trim: parsed.trim,
            padding: parsed.padding.unwrap_or(1),
            extrude: parsed.extrude.unwrap_or(0),
            dedup: parsed.dedup,
            layer_split: LayerSplit::Merged,
            scale: parsed.scale.unwrap_or(1),
        };
        if matches!(
            target,
            ExportTarget::TiledTsx
                | ExportTarget::GodotTileset
                | ExportTarget::TiledTmx
                | ExportTarget::GodotTilemap
                | ExportTarget::LdtkJson
        ) {
            packing.layout = PackingLayout::Grid;
            if parsed.extrude.is_none() {
                packing.extrude = 1;
            }
        }
        crate::atlas::validate_options(&packing).map_err(|msg| error::Kind::InvalidArgs.error(msg))?;
        let temp = ExportProfile {
            id: "mcp".into(),
            name: "MCP export".into(),
            target,
            output_dir,
            base_name: parsed.base_name.unwrap_or_default(),
            packing_options: packing,
            engine_options: EngineOptions::default(),
            auto_sync_on_save: false,
        };
        run_mcp_profiles(&project, &[temp], &parsed.path)?
    } else {
        return Err(error::Kind::InvalidArgs.error("请提供 allProfiles=true、profile 名称，或 target + outputDir。"));
    };
    Ok(batch_result(json!({"ok":true, "results":results}), "results", "EXPORT_FAILED"))
}

fn handle_export_bmfont(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        output_dir: PathBuf,
        #[serde(flatten)]
        options: BmfontExportOptions,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let project = open_project(&parsed.path)?;
    let source = SourceFile::open(&parsed.path)?;
    let (_, png, fnt) = crate::exporters::bmfont::font_names(&parsed.options.font_name);
    for name in [png, fnt] {
        source.check_output(&parsed.output_dir.join(name))?;
    }
    let res = export_bmfont(&project, &parsed.output_dir, &parsed.options)?;
    Ok(tool_ok_json(&serde_json::to_value(res)?))
}

fn handle_unify_assets(args: Value) -> FileResult<Value> {
    let color_omitted = args.get("outlineColor").is_none();
    let mut options: StylePipelineOptions = serde_json::from_value(args)?;
    if color_omitted && options.outline_mode == crate::schema::OutlineMode::SelOut {
        options.outline_color = Some(style_pipeline::SEL_OUT_COLOR.to_owned());
    }
    let report = style_pipeline::run_pipeline(&options)?;
    Ok(batch_result(serde_json::to_value(report)?, "entries", "BATCH_FAILED"))
}

fn handle_batch_sync(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        root: PathBuf,
        #[serde(default)]
        all_profiles: bool,
        #[serde(default)]
        changed_only: bool,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let report = sync_workspace(Path::new(&parsed.root), parsed.changed_only, parsed.all_profiles)?;
    Ok(batch_result(serde_json::to_value(report)?, "entries", "BATCH_FAILED"))
}

#[cfg(test)]
mod tests;
