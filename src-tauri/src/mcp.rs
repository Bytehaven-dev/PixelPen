use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use crate::project_io::operation::Operation;

mod runtime;
mod pool;
mod output;
mod local;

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

const SUPPORTED_PROTOCOL_VERSION: &str = "2025-06-18";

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

    let result = match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(SUPPORTED_PROTOCOL_VERSION);
            let negotiated = if matches!(requested, "2024-11-05" | "2025-03-26" | "2025-06-18") {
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
                "serverInfo": {
                    "name": "pixelpen",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "instructions": concat!(
                    "Start live work with pixelpen_live_status (lang: zh or en). For art, read its complete artGuide.guide overview. ",
                    "No local skill or extra overview call required. Use pixelpen_art_guide only for relevant topics before ",
                    "pixelpen_live_inspect, e.g. topics [character, style, light] with includeOverview=false for figures. ",
                    "Reuse matching topics for the same server, guideVersion and language in this conversation. ",
                    "For connection checks stop after status. ",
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
                    "Protocol 2025-06-18: tool results may carry structuredContent mirroring content[0].text, and every tool declares a title, ",
                    "annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint) and an object outputSchema. ",
                    "Add _meta.progressToken to tools/call params for notifications/progress; cancel an in-flight call with ",
                    "notifications/cancelled and its requestId. Discover per-topic guides via resources/templates/list: ",
                    "pixelpen://guide/{topic} and pixelpen://guide-en/{topic}."
                )
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": annotate_tools(tool_definitions()) })),
        "tools/call" => tool_call_name(params).map(|name| {
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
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
        Ok(value) => json!({ "jsonrpc": "2.0", "id": req_id, "result": value }),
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
            &serde_json::to_string_pretty(&agent_ops::schema_json()).unwrap_or_default(),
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
        "pixelpen_schema" => Ok(tool_ok_json(&agent_ops::schema_json())),
        "pixelpen_art_guide" => match art_guide::tool_response(&args) {
            Ok(guide) => Ok(tool_ok_json(&guide)),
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
            live_bridge::client_request_live("/control", &args, connection).map(|v| tool_ok_json(&v))
        }
        "pixelpen_live_status" => {
            let lang = match art_guide::GuideLang::from_tool_args(&args) {
                Ok(lang) => lang,
                Err(message) => return tool_err(message),
            };
            // Enrich only the MCP result. The desktop's internal /status polling stays lightweight.
            live_bridge::client_request_live("/status", &args, connection).map(|mut status| {
                status["mcpVersion"] = json!(env!("CARGO_PKG_VERSION"));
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
                tool_ok_json(&status)
            })
        }
        "pixelpen_live_inspect" => live_bridge::client_request_live("/inspect", &args, connection).map(|v| tool_ok_json(&v)),
        "pixelpen_live_stream" => live_bridge::client_request_live("/stream", &args, connection).map(|mut reply| {
            if args["action"] == "begin" && reply["streamId"].is_string() {
                reply["artDirection"] = json!(art_guide::DRAWING_CUE);
            }
            tool_ok_json(&reply)
        }),
        "pixelpen_live_apply_ops" => live_bridge::client_request_live("/apply-ops", &args, connection).map(|v| tool_ok_json(&v)),
        "pixelpen_live_preview" => live_bridge::client_request_live("/preview", &args, connection)
            .and_then(|reply| live_image_result(reply, "Missing live preview PNG")),
        "pixelpen_live_create" => live_bridge::client_request_live("/create", &args, connection).map(|v| tool_ok_json(&v)),
        "pixelpen_live_open" => live_bridge::client_request_live("/open", &args, connection).map(|v| tool_ok_json(&v)),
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

fn tool_definitions() -> Value {
    let unsigned = json!({ "type":"integer", "minimum":0, "maximum":u32::MAX });
    let macro_step = json!({ "type":"object", "oneOf":[
        { "required":["kind","mode","connectivity","inner","thickness","color"], "properties":{
            "kind":{"const":"outline"}, "mode":{"enum":["solid","selOut"]},
            "connectivity":{"enum":[4,8]}, "inner":{"type":"boolean"}, "thickness":{"enum":[1,2]},
            "color":{"type":"string","pattern":"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"}
        }},
        { "required":["kind","maxIslandSize"], "properties":{"kind":{"const":"cleanup"},"maxIslandSize":unsigned} },
        { "required":["kind","margin"], "properties":{"kind":{"const":"autoTrim"},"margin":unsigned} },
        { "required":["kind","bevel"], "properties":{"kind":{"const":"generateNormals"},"bevel":{"type":"integer","minimum":1,"maximum":16}} },
        { "required":["kind"], "properties":{"kind":{"const":"syncAllProfiles"}} }
    ]});
    let region = json!({
        "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
        "description":"Exact region of up to 4096 pixels. Specify a raster layer ID for raw RGBA, otherwise composite. Returns drawGrid-compatible rows and legend.",
        "properties":{
            "x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},
            "w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1},
            "frame":{"type":"integer","minimum":0},"layer":{"type":"string"}
        }
    });
    let preview = json!({
        "view": { "type":"string", "enum":["color", "grayscale", "silhouette"], "default":"color",
            "description":"Preview only. Check value groups in grayscale or the composite alpha silhouette for pose. Use a transparent subject for silhouette. No effect on pixels or visualDiff." },
        "frame": { "type": "integer", "minimum": 0 },
        "contactSheet": { "type": "boolean", "default": false },
        "scale": { "type": "integer", "minimum": 1, "maximum": 16 },
        "grid": { "type": "boolean", "default": false },
        "overlays": { "type": "boolean", "default": false },
        "checker": { "type": "string", "enum": ["dark", "light", "none"], "default": "dark" },
        "columns": { "type": "integer", "minimum": 1 },
        "region": { "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
            "description":"Crop the render to this rectangle of canvas pixels before scaling. Default scale follows the region, making close-ups cheap. visualDiff still compares the full frame.",
            "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},"w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}} },
        "onionSkin": { "type":"string", "enum":["previous","next","both"],
            "description":"Animation motion check: blend the adjacent frame at reduced alpha under the current frame. Not allowed with contactSheet." },
        "ops": { "type":"array", "items":{"type":"object"}, "description":"Optional AgentOp batch to simulate on a copy before rendering. Never committed." }
    });
    let inspect = json!({
        "deep": { "type": "boolean", "default": false },
        "asciiFrame": { "type": "integer", "minimum": 0 },
        "region": region
    });
    let disk = |mut props: Value| {
        props["path"] = json!({"type":"string"});
        json!({"type":"object","required":["path"],"properties":props})
    };
    let live = |mut props: Value, required: &[&str]| {
        props["tabId"] = json!({"type":"string","description":"Tab ID from live_status or live_inspect. Omit both tabId and path for session.agentTabId if assigned, otherwise the active tab."});
        props["path"] = json!({"type":"string","description":"Path of an open tab."});
        props["expectedRevision"] = json!({"type":"integer","minimum":0,"description":"Requires tabId. Reject if the inspected document has changed."});
        json!({"type":"object","additionalProperties":false,"required":required,"properties":props})
    };
    let with_draft = |mut props: Value| {
        props["streamId"] = json!({"type":"string","description":"Read an in-progress drawing using streamId and tabId from begin. Omit for committed pixels."});
        props
    };
    let mut disk_preview = preview.clone();
    disk_preview["outputPath"] = json!({"type":"string","description":"Optional .png path."});
    let operation_id = json!({
        "type":"string", "minLength":1, "maxLength":96, "pattern":"^[a-zA-Z0-9._-]+$",
        "description":"Generate a unique ID (UUID recommended) before each write. Retain it for status checks. The local. prefix is reserved for disk tools."
    });
    let brush_id = json!({"type":"string","minLength":1,"maxLength":32,"pattern":"^[A-Za-z0-9_-]+$"});
    let brushes = json!({
        "type":"array","minItems":2,"maxItems":agent_ops::MAX_BRUSHES,
        "description":"Optional on begin only. Supply tabId and expectedRevision, omit ops. Check live_status tab.brushPolicy first (default limit 3, user limit 1..8). Unique IDs. Use distinct frames, distinct raster layer IDs or disjoint rectangles on a shared frame and layer. Keep a single brush for simple tasks.",
        "items":{"type":"object","additionalProperties":false,"required":["id","frame","layer"],"properties":{
            "id":brush_id,
            "name":{"type":"string","minLength":1,"maxLength":32,"description":"Short user-facing task name in the user's language. Omit to display the layer and target."},
            "frame":{"type":"integer","minimum":0,"description":"Zero-based frame index."},
            "layer":{"type":"string","minLength":1,"description":"Exact raster layer ID from live_inspect."},
            "bounds":{"type":"object","additionalProperties":false,"required":["x","y","w","h"],
                "description":"Canvas coordinates. Omit for the whole layer. Each brush remains subject to the current writeScope.",
                "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},
                              "w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}}}
        }}
    });
    let batches = json!({
        "type":"array","minItems":1,"maxItems":agent_ops::MAX_BRUSHES,
        "description":"Collaborative append only. One coordinator sends ordered groups of active brush IDs, each at most once per step. Omit top-level ops. Maximum 256 total raster ops. Omit frame and layer inside groups. Bounds include mirror destinations. Crossing them rejects the whole step. Flood fill stays inside the brush rectangle. All groups share one draft and one seq=nextSeq.",
        "items":{"type":"object","additionalProperties":false,"required":["brushId","ops"],"properties":{
            "brushId":brush_id,
            "name":{"type":"string","minLength":1,"maxLength":32,"description":"When this brush changes task, send its new short task name with the first strokes. Keep its brushId and target. Omit to retain the current name."},
            "ops":{"type":"array","minItems":1,"maxItems":256,"items":{"type":"object","required":["op"],
                "properties":{"frame":false,"layer":false,"op":{"type":"string","enum":[
                    "drawGrid","setPixels","drawLine","drawRect","drawEllipse","floodFill","clearRect"]}}}}
        }}
    });
    let mut tools = json!([
        {
            "name": "pixelpen_art_guide",
            "description": concat!(
                "PixelPen's built-in art skill requires no installation. ",
                "For live drawing, refinement or critique, read status.artGuide.guide from pixelpen_live_status before pixelpen_live_inspect or pixelpen_live_stream begin. ",
                "Fetch extra references only as needed. Use topic for one or topics with includeOverview=false for several. ",
                "Offline or if the overview is missing, use {} for the overview or topics to include references in one call. ",
                "Choose character for poses and gestures, style for references and costume, light for color and shading, motion for timing and turns, materials for props and icons, nature for effects, projection for perspective and foot placement, or scenes for tiles and UI."
            ),
            "inputSchema": {
                "type":"object", "additionalProperties":false, "not":{"required":["topic","topics"]},
                "if":{"required":["includeOverview"]}, "then":{"required":["topics"]},
                "properties": {
                    // Keep selector defaults server-side. Clients may inject them into incompatible calls.
                    "topic": { "type":"string",
                        "enum": art_guide::TOPICS.iter().map(|(key, _)| *key).collect::<Vec<_>>(),
                        "description":"Read one topic only. Omitting both topic and topics returns the overview." },
                    "topics": { "type":"array", "minItems":1, "maxItems":3, "uniqueItems":true,
                        "items": { "type":"string", "enum": art_guide::TOPICS.iter().skip(1).map(|(key, _)| *key).collect::<Vec<_>>() },
                        "description":"Read 1 to 3 distinct references in order. Omit topic and leave overview out of this list." },
                    "includeOverview": { "type":"boolean",
                        "description":"Only with topics. Defaults to true. Use false to fetch just the references when status.artGuide.guide already supplies the overview." },
                    "lang": { "type":"string", "enum":["zh","en"], "default":"zh",
                        "description":"Use zh for the full Chinese edition or en for the condensed English edition." },
                    "knownCacheKey": { "type":"string", "minLength":1, "not":{"pattern":r"[\s\u0000-\u001f\u007f-\u009f]"},
                        "description":"Only pass a previous cacheKey if you still have the corresponding text in this chat. A match returns notModified=true without text. guideVersion identifies the whole catalog." }
                }
            }
        },
        {
            "name": "pixelpen_schema",
            "description": "Return PixelPen's complete machine-readable JSON Schema (all 30+ AgentOp pixel/layer/frame/metadata/FX mutations, Lint rules, Macro steps, and export targets).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "pixelpen_create_project",
            "description": "Write a .pxp project to a requested disk path. For a new unsaved desktop drawing use pixelpen_live_create instead.",
            "inputSchema": {
                "type": "object",
                "required": ["outputPath", "width", "height"],
                "properties": {
                    "outputPath": { "type": "string", "description": "Destination .pxp file path." },
                    "name": { "type": "string", "description": "Project display name." },
                    "width": { "type": "integer", "minimum": 1, "maximum": 1024 },
                    "height": { "type": "integer", "minimum": 1, "maximum": 1024 },
                    "fps": { "type": "integer", "minimum": 1, "maximum": agent_ops::MAX_DEFAULT_FPS, "default": 8 },
                    "frames": { "type": "integer", "minimum": 1, "maximum": 512, "default": 1 },
                    "palette": { "type": "array", "items": { "type": "string" } },
                    "layers": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "pixelpen_import_asset",
            "description": "Import a PNG, sprite sheet (fixed grid or smart-slice auto-detect), animated GIF, or Aseprite (.ase/.aseprite) file into a .pxp project.",
            "inputSchema": {
                "type": "object",
                "required": ["inputPath", "outputPath"],
                "properties": {
                    "inputPath": { "type": "string" },
                    "outputPath": { "type": "string" },
                    "mode": { "type": "string", "enum": ["auto", "single", "grid", "smart-slice"], "default": "auto" },
                    "cellW": { "type": "integer", "minimum": 1 },
                    "cellH": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "pixelpen_inspect",
            "description": "Inspect a saved .pxp project including layers, active frame, palette and pivot. Use region for exact pixels, deep for frame diagnostics.",
            "inputSchema": disk(inspect.clone())
        },
        {
            "name": "pixelpen_apply_ops",
            "description": "Atomically apply an array of AgentOp mutations to a .pxp file on disk: drawGrid (palette ASCII grid), setPixels, drawLine, drawRect, drawEllipse, floodFill, clearRect (all with optional mirrorX/mirrorY), shiftCel, flipCel, rotateCel, copyCel, shiftRegion, flipRegion, copyRegion, outline, dropShadow, cleanup/autoTrim/generateNormals (optional frame/layer scope), quantizeToPalette, remapPalette, addLayer/addFrame, moveLayer/duplicateLayer, setTags, upsertBox/upsertSocket/removeSocket/setPivot, upsertExportProfile/removeExportProfile, etc. Supports dryRun.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["path", "ops"],
                "properties": {
                    "path": { "type": "string" },
                    "outputPath": { "type": "string", "description": "Optional separate .pxp path to save to instead of overwriting path." },
                    "dryRun": { "type": "boolean", "default": false },
                    "ops": { "type": "array", "minItems": 1, "items": { "type": "object" },
                        "description": "Use only the fields listed for each op in pixelpen_schema. Unknown fields are rejected. cleanup applies to all writable raster cels." }
                }
            }
        },
        {
            "name": "pixelpen_render_preview",
            "description": "Render a saved project or simulate candidate ops on a copy. Returns a nearest-neighbor PNG with optional grid, overlays or contact sheet.",
            "inputSchema": disk(disk_preview)
        },
        {
            "name": "pixelpen_validate",
            "description": "Lint a .pxp project or workspace folder against asset rules (canvas size, atlas memory, palette-only, visible color budget, isolated pixels, required tags, hitbox/pivot/socket bounds, sync freshness). Returns suggestedOp hints and supports autoFix=true.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "autoFix": { "type": "boolean", "default": false },
                    "rules": {
                        "type": "object",
                        "properties": {
                            "maxCanvasSide": { "type": "integer", "minimum": 1 },
                            "maxAtlasMemoryKb": { "type": "integer", "minimum": 1 },
                            "enforcePaletteOnly": { "type": "boolean" },
                            "requiredTags": { "type": "array", "items": { "type": "string" } },
                            "forbidOutOfBoundsHitbox": { "type": "boolean" },
                            "requireFreshSync": { "type": "boolean" },
                            "maxUniqueColors": { "type": "integer", "minimum": 1, "description": "Visible distinct RGBA colors allowed per composite frame, ignoring fully transparent pixels." },
                            "maxIsolatedPixels": { "type": "integer", "minimum": 1, "description": "Eight-neighbor isolated visible pixels allowed per composite frame." },
                            "pivotInBounds": { "type": "boolean" },
                            "socketFrameBounds": { "type": "boolean" }
                        }
                    }
                }
            }
        },
        {
            "name": "pixelpen_run_macro",
            "description": "Execute a PixelPen macro pipeline (outline, cleanup, autoTrim, generateNormals, syncAllProfiles) across a .pxp file or folder.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "macro"],
                "properties": {
                    "path": { "type": "string" },
                    "macro": { "type": "object", "required": ["steps"], "properties": {
                        "name": { "type": "string", "default": "" },
                        "steps": { "type": "array", "minItems": 1, "items": macro_step }
                    }}
                }
            }
        },
        {
            "name": "pixelpen_export",
            "description": "Export a .pxp project to Godot 4, Unity 2D, Unreal Paper2D, Tiled, LDtk, Aseprite JSON, PNG Sheet/Sequence, GIF, APNG, or WebP. Choose allProfiles=true, a unique saved profile name or ID, or target + outputDir. Only the last mode accepts temporary export options.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "allProfiles": { "type": "boolean", "default": false },
                    "profile": { "type": "string" },
                    "target": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "baseName": { "type": "string" },
                    "scale": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "trim": { "type": "boolean" },
                    "dedup": { "type": "boolean" },
                    "padding": { "type": "integer", "minimum": 0 },
                    "extrude": { "type": "integer", "minimum": 0 },
                    "pot": { "type": "boolean" },
                    "columns": { "type": "integer", "minimum": 1 },
                    "layout": { "type": "string", "enum": ["packed", "grid", "stripH", "stripV"] }
                }
            }
        },
        {
            "name": "pixelpen_export_bmfont",
            "description": "Export frames 0..N-1 of a .pxp project mapped to a charset string as a standard AngelCode BMFont (.fnt + lossless .png atlas) for Godot FontFile / Unity TMP.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "outputDir", "fontName", "charset"],
                "properties": {
                    "path": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "fontName": { "type": "string" },
                    "charset": { "type": "string" },
                    "autoAdvance": { "type": "boolean", "default": true },
                    "letterSpacing": { "type": "integer", "default": 1 },
                    "spaceAdvance": { "type": "integer", "default": 4 },
                    "overwrite": { "type": "boolean", "default": false, "description": "Replace an existing font pair only with explicit approval." },
                    "padding": { "type": "integer", "default": 1 }
                }
            }
        },
        {
            "name": "pixelpen_unify_assets",
            "description": "Batch process PNG, GIF, Aseprite or PXP assets with optional slicing, downsampling, palette mapping, alpha snapping, cleanup, outlining and trimming. Writes new PXP files and optional PNG sheets. Duplicate names, input collisions and existing targets stop the batch before writing.",
            "inputSchema": {
                "type": "object",
                "required": ["inputPath", "outputDir"],
                "properties": {
                    "inputPath": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "targetSide": { "type": "integer", "minimum": 4, "maximum": 1024 },
                    "smartSlice": { "type": "boolean", "default": false },
                    "palette": { "type": "array", "items": { "type": "string" } },
                    "paletteFrom": { "type": "string" },
                    "snapAlpha": { "type": "boolean", "default": true },
                    "cleanupMaxIsland": { "type": "integer", "default": 1 },
                    "outlineColor": { "type": "string" },
                    "outlineMode": { "type": "string", "enum": ["solid", "selOut"], "default": "solid",
                        "description": "selOut enables adaptive outlines even when outlineColor is omitted." },
                    "autoTrimMargin": { "type": "integer", "minimum": 0 },
                    "exportPng": { "type": "boolean", "default": true }
                }
            }
        },
        {
            "name": "pixelpen_batch_sync",
            "description": "Batch export/sync all .pxp projects in a workspace directory (optionally changedOnly=true).",
            "inputSchema": {
                "type": "object",
                "required": ["root"],
                "properties": {
                    "root": { "type": "string" },
                    "allProfiles": { "type": "boolean", "default": false },
                    "changedOnly": { "type": "boolean", "default": false }
                }
            }
        },
        {
            "name": "pixelpen_live_status",
            "description": "Start live work here. Includes the full built-in overview in artGuide.guide. Call pixelpen_art_guide only for relevant topics. Query the running desktop GUI (active tab, open paths, assigned agentTabId, drawing progress, frame/layer, dirty flags). Check tab.brushPolicy.maxBrushes and suggestedBrushes before planning. Check tab.drawing.brushes for stopped brushes. Optional tab.writeScope limits writes to selected pixels, zero-based frames and one layerId. Use only raster strokes there. Never edit a scoped project via disk tools.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "lang": {
                        "type": "string", "enum": ["zh", "en"], "default": "zh",
                        "description": "Language of the embedded art guide overview. Use en for the English edition."
                    },
                    "verificationId": {
                        "type": "string",
                        "pattern": "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
                        "description": "Only when explicitly verifying this client, pass the one-time UUID v4 copied from PixelPen's connection hub. Otherwise omit it."
                    }
                }
            }
        },
        {
            "name": "pixelpen_live_inspect",
            "description": "Inspect an open tab including unsaved edits. For art read pixelpen_live_status.artGuide.guide first, then use pixelpen_art_guide for topics as needed. Returns tabId, revision, project structure and optional exact pixels. Use project.activeLayerId and explicit frame for edits unless writeScope restricts the target. Then use writeScope.layerId and frames, request region for regionMask (1=selected), and stop on valid=false or WRITE_SCOPE. For draft color counts supply tabId, streamId and deep=true. Read project.frameDiagnostics[].uniqueColors (distinct visible RGBA values after compositing).",
            "inputSchema": live(with_draft(inspect), &[])
        },
        {
            "name": "pixelpen_live_preview",
            "description": "See unsaved art or a stream draft as PNG. Use view silhouette for pose, grayscale for light and color at scale 1 for the final check. Optionally simulate ops without editing, saving or creating history.",
            "inputSchema": live(with_draft(preview), &[])
        },
        {
            "name": "pixelpen_live_create",
            "description": "Create one unsaved desktop tab, without a file path. Check pixelpen_live_status first. Only for a clear drawing request on an empty welcome screen or an explicit new project. Never for connection checks or critique. Prefer the user's settings, choose suitable missing values or ask if uncertain. On TARGET_MISMATCH check the tabs again, never automatically create another. Inspect the returned tabId and revision before drawing. The user chooses the path on first save.",
            "inputSchema": {
                "type":"object","additionalProperties":false,"required":["intent","kind","width","height"],
                "properties": {
                    "intent":{"type":"string","enum":["firstDrawing","newProject"],"description":"firstDrawing only with no tabs. newProject only if the user explicitly requested a new project."},
                    "expectedTabIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"uniqueItems":true,"default":[],"description":"All session.tabs[].id from live_status. Omit only when empty. Any change cancels creation."},
                    "kind":{"type":"string","enum":["sprite","animation","material3d"]},
                    "name":{"type":"string","minLength":1,"maxLength":128,"description":"Short display name, without a file path."},
                    "width":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_SIDE},
                    "height":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_SIDE},
                    "frames":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_FRAMES,"description":"Required for animation only."},
                    "fps":{"type":"integer","minimum":1,"maximum":agent_ops::MAX_DEFAULT_FPS,"default":8,"description":"2D projects only."},
                    "tileSize":{"type":"integer","minimum":0,"maximum":crate::schema::MAX_SIDE,"description":"material3d only. Omit or use 0 for a seamless tile. For an atlas choose a square cell size dividing both dimensions."}
                },
                "allOf":[
                    {"if":{"properties":{"intent":{"const":"firstDrawing"}}},"then":{"properties":{"expectedTabIds":{"maxItems":0}}}},
                    {"if":{"properties":{"kind":{"const":"animation"}}},"then":{"required":["frames"]},"else":{"properties":{"frames":false}}},
                    {"if":{"properties":{"kind":{"const":"material3d"}}},"then":{"properties":{"fps":false}},"else":{"properties":{"tileSize":false}}}
                ]
            }
        },
        {
            "name": "pixelpen_live_open",
            "description": "Open a requested existing .pxp in the desktop app. May require approval of the path. Already open tabs are reused without switching or reloading. Returns tabId, revision and created (false for reuse). Inspect this tabId before any edit. Never guess a path or open a project just to connect.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["path"],
                "properties": { "path": { "type": "string", "description": "Absolute or desktop-resolvable path of a .pxp file on disk." } }
            }
        },
        {
            "name": "pixelpen_live_compare",
            "description": "See exactly what changed as a side-by-side before/after PNG (baseline left, current right) plus a visualDiff report with changed regions, dominant color transitions and visible color counts. Baseline is the tab's previous committed Agent revision, the pre-stream document when streamId is given, or baselinePath on disk.",
            "inputSchema": live(with_draft(json!({
                "baselinePath": { "type":"string", "description":"Optional .pxp file used as the baseline instead of the previous revision." },
                "frame": { "type": "integer", "minimum": 0 },
                "view": { "type":"string", "enum":["color", "grayscale", "silhouette"], "default":"color" },
                "scale": { "type": "integer", "minimum": 1, "maximum": 16 },
                "grid": { "type": "boolean", "default": false },
                "overlays": { "type": "boolean", "default": false },
                "checker": { "type": "string", "enum": ["dark", "light", "none"], "default": "dark" },
                "region": { "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
                    "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},"w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}} }
            })), &[])
        },
        {
            "name": "pixelpen_live_stream",
            "description": "Draw or refine live. First read pixelpen_live_status.artGuide.guide, request optional pixelpen_art_guide topics, then pixelpen_live_inspect. Follow the brief. Begin with tabId and expectedRevision. Append small groups as generated, preserving tabId, streamId and seq=nextSeq. Use ops for single-brush work. For collaboration check tab.brushPolicy, begin with brushes and no ops, then append batches through one coordinator. stopBrush keeps accepted strokes and nextSeq. Multi-brush finish always requests whole-draft review, even after all brushes stop. The user chooses whether to apply changes and whether to save to an eligible original. Heartbeat keeps the draft active. Inspect the draft using both IDs. Respect step confirmations, scoped approval and final review. Never widen scope or resume a revoked grant. Accepted strokes save a separate recovery draft. Applied changes form one undo step. Check autosave.kind (project, recovery, draft, none, discarded) and autosave.error. Only project confirms original-file saving. Use live_control stopStream to retain the accepted draft. Legacy cancel may discard it. Stop on CANCELLED. Query an uncertain operationId with live_control before taking any further action. Never automatically replay an unknown outcome.",
            "inputSchema": live(json!({
                "action": { "type":"string", "enum":["begin","append","finish","cancel","heartbeat","stopBrush"] },
                "brushes": brushes,
                "batches": batches,
                "brushId":{"type":"string","minLength":1,"maxLength":32,"pattern":"^[A-Za-z0-9_-]+$",
                    "description":"stopBrush only. Supply tabId, streamId and brushId without seq or ops. Keeps this brush's strokes. Do not append to a stopped brush. Finish can still be used after all brushes stop."},
                "label": { "type":"string", "description":"Optional title at begin only." },
                "streamId": { "type":"string", "description":"Required after begin." },
                "seq": { "type":"integer", "minimum":1, "description":"Required on append/finish. Copy the preceding nextSeq." },
                "ops": { "type":"array", "minItems":1, "maxItems":256, "items":{"type":"object"},
                    "description":"Single brush only. Optional for begin, required for single-brush append. begin accepts setup ops addLayer, updateLayer, addFrame, updateFrame, setTags and setPalette before drawing ops. Drawing ops: drawLine, drawGrid, setPixels, drawRect, drawEllipse, floodFill, clearRect. heartbeat takes no ops or seq." }
            }), &["action"])
        },
        {
            "name": "pixelpen_live_apply_ops",
            "description": "Submit an explicitly requested batch or structural edit. For real-time drawing use pixelpen_live_stream. Pin tabId and expectedRevision from live_inspect. Respect confirmation and write scope. Returns playback, changed and confirmed tab revision. A tab edit alone does not confirm a disk save. Use operationId to check uncertain outcomes via live_control. Never automatically replay cancelled or unknown writes.",
            "inputSchema": live(json!({
                "ops": { "type": "array", "minItems":1, "items": { "type": "object" } },
                "dryRun": { "type": "boolean", "default": false },
                "durationMs": { "type": "integer", "minimum": 0, "maximum": 12000, "description": "Optional stroke playback time in milliseconds. Omit for desktop speed, 0 for immediate. No effect on dry runs." },
                "label": { "type": "string", "description": "Drawing task and undo history label." }
            }), &["ops"])
        },
        {
            "name": "pixelpen_live_control",
            "description": "Query status with operationId before acting after a lost response. cancelRequest attempts to withdraw one operation before acceptance. A committing unit can finish. Check state, terminal, committed units and autosave before proceeding. stopStream requires tabId and streamId and preserves the accepted draft without applying it. Use local. IDs only for disk operations on this MCP process. Unknown outcomes must not be replayed automatically.",
            "inputSchema": {
                "type":"object", "additionalProperties":false, "required":["action"],
                "properties":{
                    "action":{"type":"string","enum":["status","cancelRequest","stopStream"]},
                    "operationId":operation_id,
                    "tabId":{"type":"string","minLength":1,"maxLength":256},
                    "streamId":{"type":"string","minLength":1,"maxLength":256}
                },
                "oneOf":[
                    {"properties":{"action":{"enum":["status","cancelRequest"]},"tabId":false,"streamId":false},"required":["operationId"]},
                    {"properties":{"action":{"const":"stopStream"},"operationId":false},"required":["tabId","streamId"]}
                ]
            }
        }
    ]);
    for tool in tools.as_array_mut().expect("MCP catalog") {
        let name = tool["name"].as_str().unwrap_or_default();
        if matches!(name, "pixelpen_live_apply_ops" | "pixelpen_live_stream" | "pixelpen_live_create" | "pixelpen_live_open") {
            let props = &mut tool["inputSchema"]["properties"];
            props["operationId"] = operation_id.clone();
            props["operationId"]["not"] = json!({"pattern":"^local[.]"});
            props["approvalTimeoutMs"] = json!({
                "type":"integer","minimum":1,"maximum":180000,
                "description":"Optional review window in milliseconds. The desktop enforces its absolute deadline and still requires approval."
            });
        } else if !name.starts_with("pixelpen_live_") && !matches!(name, "pixelpen_schema" | "pixelpen_art_guide") {
            tool["inputSchema"]["properties"]["operationId"] = json!({
                "type":"string","minLength":7,"maxLength":96,"pattern":"^local[.][a-zA-Z0-9._-]+$",
                "description":"Optional local.<unique-id>. Query status or cancelRequest with pixelpen_live_control on this MCP process. Reusing the same ID and arguments returns its receipt. After restart inspect the files before proceeding."
            });
        }
    }
    tools
}

/// Declaration order mirrors `tool_definitions()` so reviewers can diff the two lists.
struct ToolAnnotation {
    name: &'static str,
    title: &'static str,
    read_only: bool,
    destructive: bool,
    idempotent: bool,
}

/// MCP 2025-06-18 tool annotations, table-driven so every advertised tool gets a complete,
/// consistent set. Write-side idempotency is chosen by effect:
/// - generators that rebuild the same outputs from the same project (export, bmfont, batch
///   sync, validate/autoFix) are idempotent;
/// - mutators (apply_ops, run_macro, live_stream, live_apply_ops) and project creators are
///   not; they change state or refuse to run twice;
/// - live_open reuses an already-open tab, so it is idempotent.
const TOOL_ANNOTATIONS: &[ToolAnnotation] = &[
    // Read-only tools.
    ToolAnnotation { name: "pixelpen_art_guide", title: "PixelPen Art Guide", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_schema", title: "PixelPen Agent Schema", read_only: true, destructive: false, idempotent: true },
    // Project writers.
    ToolAnnotation { name: "pixelpen_create_project", title: "Create PixelPen Project", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_import_asset", title: "Import Asset into PixelPen", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_inspect", title: "Inspect PixelPen Project", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_apply_ops", title: "Apply PixelPen Ops", read_only: false, destructive: true, idempotent: false },
    // An optional outputPath can replace an existing PNG. Hints apply to the whole tool.
    ToolAnnotation { name: "pixelpen_render_preview", title: "Render PixelPen Preview", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_validate", title: "Validate PixelPen Assets", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_run_macro", title: "Run PixelPen Macro", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_export", title: "Export PixelPen Project", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_export_bmfont", title: "Export PixelPen BMFont", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_unify_assets", title: "Unify PixelPen Assets", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_batch_sync", title: "Batch Sync PixelPen Workspace", read_only: false, destructive: true, idempotent: true },
    // Live bridge tools.
    ToolAnnotation { name: "pixelpen_live_status", title: "PixelPen Live Status", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_inspect", title: "Inspect Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_preview", title: "Preview Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_create", title: "Create Unsaved PixelPen Tab", read_only: false, destructive: false, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_open", title: "Open Project in PixelPen", read_only: false, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_compare", title: "Compare Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_stream", title: "Stream Live PixelPen Drawing", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_apply_ops", title: "Apply Live PixelPen Ops", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_control", title: "Check or Stop a PixelPen Operation", read_only: false, destructive: false, idempotent: true },
];

/// Adds top-level `title`, complete `annotations` and `outputSchema` to every tool in the
/// catalog. Unknown or malformed entries never panic: named unknowns get a readable title
/// and the conservative write-side profile (not read-only, destructive, not idempotent).
fn annotate_tools(mut tools: Value) -> Value {
    if let Some(array) = tools.as_array_mut() {
        for tool in array {
            let Some(name) = tool.get("name").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let Some(object) = tool.as_object_mut() else {
                continue;
            };
            let known = TOOL_ANNOTATIONS.iter().find(|entry| entry.name == name);
            let title = known
                .map(|entry| entry.title.to_owned())
                .unwrap_or_else(|| humanize_tool_name(&name));
            let (read_only, destructive, idempotent) = known
                .map(|entry| (entry.read_only, entry.destructive, entry.idempotent))
                .unwrap_or((false, true, false));
            object.insert(
                "annotations".to_owned(),
                json!({
                    "title": title,
                    "readOnlyHint": read_only,
                    "destructiveHint": destructive,
                    "idempotentHint": idempotent,
                    "openWorldHint": false
                }),
            );
            object.insert("title".to_owned(), Value::String(title));
            object.insert("outputSchema".to_owned(), json!({ "type": "object" }));
        }
    }
    tools
}

/// `pixelpen_custom_magic_tool` -> `Custom Magic Tool`; falls back to the raw name.
fn humanize_tool_name(name: &str) -> String {
    let base = name.strip_prefix("pixelpen_").unwrap_or(name);
    let mut title = String::new();
    for part in base.split(['_', '-']).filter(|part| !part.is_empty()) {
        if !title.is_empty() {
            title.push(' ');
        }
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            title.extend(first.to_uppercase());
            title.push_str(chars.as_str());
        }
    }
    if title.is_empty() {
        name.to_owned()
    } else {
        title
    }
}

#[cfg(test)]
mod tests;
