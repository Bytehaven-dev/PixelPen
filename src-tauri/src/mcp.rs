use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent_ops::{self, AgentOp, CreateProjectSpec, ImageImportMode};
use crate::agent_preview::{self, PreviewOptions};
use crate::exporters::bmfont::{export_bmfont, BmfontExportOptions};
use crate::exporters::ExportOptions;
use crate::lint::{self, Rules};
use crate::live_bridge;
use crate::macro_runner;
use crate::project_io::{open_project, write_project, FileResult};
use crate::schema::{
    EngineOptions, ExportProfile, ExportTarget, LayerSplit, MacroDef, PackingLayout, PackingOptions,
};
use crate::style_pipeline::{self, StylePipelineOptions};
use crate::sync::{run_profile, run_profiles, sync_workspace};

const SUPPORTED_PROTOCOL_VERSION: &str = "2024-11-05";

const AGENT_GUIDE_MD: &str = r#"# PixelPen AI Agent Workflow Guide

PixelPen provides a lossless `.pxp` pixel-art & game-asset authoring engine directly over MCP.

## Recommended Loop
1. **Create or Import**: Call `pixelpen_create_project` (or `pixelpen_import_asset` with `mode: "smart-slice"` / `"grid"` for AI-generated sprite sheets).
2. **Author with Palette Grids & Primitives**: Call `pixelpen_apply_ops` (or `pixelpen_live_apply_ops` when the user has PixelPen desktop open so edits appear live with `Ctrl+Z` undo!).
   - Prefer `drawGrid` with a clean `legend` (`.` = skip/transparent, single characters mapped to `#rrggbb` or `@paletteIndex`).
   - Use `outline`, `dropShadow`, `cleanup`, `quantizeToPalette`, `setTags`, `upsertBox`, `upsertSocket`, and `setPivot` to finish production metadata.
3. **Visually Verify**: Call `pixelpen_render_preview` with `grid: true, overlays: true` (and `contactSheet: true` for animations). It returns a native `image/png` directly so you can inspect exact `(x, y)` coordinates and fix mistakes in one pass.
4. **Validate & Auto-Fix**: Call `pixelpen_validate` with `autoFix: true` to quantize off-palette pixels, clamp out-of-bounds hitboxes, and verify sync freshness.
5. **Export to Engine**: Call `pixelpen_export` or `pixelpen_batch_sync` targeting Godot 4, Unity 2D, Unreal Paper2D, Tiled, LDtk, Aseprite JSON, PNG Sheet, GIF, APNG, or WebP.
"#;

/// Starts the embedded JSON-RPC 2.0 stdio MCP Server (`PixelPen --mcp`).
/// stdout is reserved exclusively for newline-delimited JSON-RPC messages; logs go to stderr.
pub fn run_stdio() -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_io(BufReader::new(stdin.lock()), stdout.lock())
}

pub fn run_io<R: BufRead, W: Write>(mut reader: R, mut writer: W) -> i32 {
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(err) => {
                let _ = writeln!(io::stderr(), "[pixelpen-mcp] stdin error: {err}");
                return 1;
            }
        };
        if bytes == 0 {
            return 0;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Support optional Content-Length framed LSP/MCP transports cleanly if a client sends them
        let payload = if trimmed.to_ascii_lowercase().starts_with("content-length:") {
            let len: usize = trimmed
                .split_once(':')
                .and_then(|(_, v)| v.trim().parse().ok())
                .unwrap_or(0);
            loop {
                let mut hdr = String::new();
                if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr.trim().is_empty() {
                    break;
                }
            }
            let mut buf = vec![0u8; len];
            if len == 0 || reader.read_exact(&mut buf).is_err() {
                continue;
            }
            String::from_utf8_lossy(&buf).into_owned()
        } else {
            trimmed.to_string()
        };

        let request: Value = match serde_json::from_str(&payload) {
            Ok(v) => v,
            Err(err) => {
                let resp = jsonrpc_error(Value::Null, -32700, format!("Parse error: {err}"));
                if write_json_line(&mut writer, &resp).is_err() {
                    return 1;
                }
                continue;
            }
        };

        if let Some(response) = handle_jsonrpc_message(&request) {
            if write_json_line(&mut writer, &response).is_err() {
                return 1;
            }
        }
    }
}

fn write_json_line(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

pub fn handle_jsonrpc_message(msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return id.map(|req_id| jsonrpc_error(req_id, -32600, "Missing JSON-RPC method".into()));
    };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);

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
                "instructions": "PixelPen headless pixel-art studio & game-asset pipeline. Use pixelpen_schema to inspect all AgentOp drawing primitives, pixelpen_apply_ops / pixelpen_live_apply_ops to edit sprites, and pixelpen_render_preview to visually inspect rendered PNG output."
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            Ok(dispatch_tool(name, args))
        }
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
                    "name": "PixelPen AI Agent Workflow Guide",
                    "description": "Best practices for palette ASCII grids, visual preview loops, validation, and engine export.",
                    "mimeType": "text/markdown"
                }
            ]
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
            match uri {
                "pixelpen://schema" => Ok(json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": serde_json::to_string_pretty(&agent_ops::schema_json()).unwrap_or_default()
                    }]
                })),
                "pixelpen://guide" => Ok(json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "text/markdown",
                        "text": AGENT_GUIDE_MD
                    }]
                })),
                _ => Err((-32602, format!("Unknown resource URI: {uri:?}"))),
            }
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

fn tool_ok_json(value: &Value) -> Value {
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
        }],
        "isError": false
    })
}

fn tool_err(message: impl Into<String>) -> Value {
    let msg = message.into();
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string_pretty(&json!({"ok": false, "error": msg})).unwrap_or(msg)
        }],
        "isError": true
    })
}

fn dispatch_tool(name: &str, args: Value) -> Value {
    let outcome: FileResult<Value> = match name {
        "pixelpen_schema" => Ok(tool_ok_json(&agent_ops::schema_json())),
        "pixelpen_create_project" => handle_create_project(args),
        "pixelpen_import_asset" => handle_import_asset(args),
        "pixelpen_inspect" => handle_inspect(args),
        "pixelpen_apply_ops" => handle_apply_ops(args),
        "pixelpen_render_preview" => handle_render_preview(args),
        "pixelpen_validate" => handle_validate(args),
        "pixelpen_run_macro" => handle_run_macro(args),
        "pixelpen_export" => handle_export(args),
        "pixelpen_export_bmfont" => handle_export_bmfont(args),
        "pixelpen_unify_assets" => handle_unify_assets(args),
        "pixelpen_batch_sync" => handle_batch_sync(args),
        "pixelpen_live_status" => live_bridge::client_get_status().map(|v| tool_ok_json(&v)),
        "pixelpen_live_apply_ops" => handle_live_apply_ops(args),
        _ => return tool_err(format!("Unknown PixelPen MCP tool: {name:?}")),
    };
    match outcome {
        Ok(val) => val,
        Err(err) => tool_err(err.to_string()),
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
    let project = agent_ops::create_project(parsed.spec)?;
    if let Some(dir) = parsed
        .output_path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
    {
        std::fs::create_dir_all(dir)?;
    }
    write_project(&parsed.output_path, &project)?;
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
        _ => None,
    };
    let project = agent_ops::import_image_project(&parsed.input_path, parsed.mode, cell_size)?;
    if let Some(dir) = parsed
        .output_path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
    {
        std::fs::create_dir_all(dir)?;
    }
    write_project(&parsed.output_path, &project)?;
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
    }
    let parsed: Args = serde_json::from_value(args)?;
    let info = lint::inspect_with_options(&parsed.path, parsed.deep, parsed.ascii_frame)?;
    Ok(tool_ok_json(&info))
}

fn handle_apply_ops(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        ops: Vec<AgentOp>,
        #[serde(default)]
        output_path: Option<PathBuf>,
        #[serde(default)]
        dry_run: bool,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let mut project = open_project(&parsed.path)?;
    let report = agent_ops::apply_ops(&mut project, &parsed.ops, parsed.dry_run)?;
    let dst = parsed.output_path.unwrap_or(parsed.path);
    if !parsed.dry_run {
        if let Some(dir) = dst.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        write_project(&dst, &project)?;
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
        #[serde(flatten)]
        options: PreviewOptions,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let project = open_project(&parsed.path)?;
    let rendered = agent_preview::render_preview(&project, &parsed.options)?;
    if let Some(ref out_path) = parsed.output_path {
        if let Some(dir) = out_path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(out_path, &rendered.png_bytes)?;
    }
    let summary = json!({
        "ok": true,
        "outputPath": parsed.output_path,
        "width": rendered.width,
        "height": rendered.height,
        "scale": rendered.scale,
        "frames": rendered.frames,
        "bytes": rendered.png_bytes.len()
    });
    // Return BOTH structured metadata AND native MCP image content so multimodal models see the pixels directly.
    Ok(json!({
        "content": [
            { "type": "text", "text": serde_json::to_string_pretty(&summary)? },
            { "type": "image", "data": rendered.png_base64(), "mimeType": "image/png" }
        ],
        "isError": false
    }))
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

fn handle_run_macro(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        path: PathBuf,
        #[serde(rename = "macro")]
        definition: MacroDef,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let mut entries = Vec::new();
    let mut all_ok = true;
    for file_path in lint::project_paths(&parsed.path)? {
        let res = open_project(&file_path).and_then(|mut project| {
            macro_runner::execute(&mut project, &parsed.definition, Some(&file_path), true)
        });
        match res {
            Ok(exports) => {
                let ok = exports.iter().all(|e| e.success);
                all_ok &= ok;
                entries.push(json!({"path": file_path, "success": ok, "exports": exports}));
            }
            Err(err) => {
                all_ok = false;
                entries.push(json!({"path": file_path, "success": false, "error": err.to_string()}));
            }
        }
    }
    Ok(tool_ok_json(&json!({ "ok": all_ok, "entries": entries })))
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
    let options = ExportOptions::default();
    let results = if parsed.all_profiles {
        run_profiles(
            &project,
            &project.manifest.export_profiles,
            Some(&parsed.path),
            &options,
        )
    } else if let Some(name) = parsed.profile {
        let profile = project
            .manifest
            .export_profiles
            .iter()
            .find(|p| p.id == name || p.name == name)
            .ok_or_else(|| format!("找不到名为 {name:?} 的导出预设。"))?;
        vec![run_profile(&project, profile, Some(&parsed.path), &options)]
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
        crate::atlas::validate_options(&packing)?;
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
        vec![run_profile(&project, &temp, Some(&parsed.path), &options)]
    } else {
        return Err("请提供 allProfiles=true、profile 名称，或 target + outputDir。".into());
    };
    let ok = results.iter().all(|r| r.success);
    Ok(tool_ok_json(&json!({ "ok": ok, "results": results })))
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
    let res = export_bmfont(&project, &parsed.output_dir, &parsed.options)?;
    Ok(tool_ok_json(&serde_json::to_value(res)?))
}

fn handle_unify_assets(args: Value) -> FileResult<Value> {
    let options: StylePipelineOptions = serde_json::from_value(args)?;
    let report = style_pipeline::run_pipeline(&options)?;
    Ok(tool_ok_json(&serde_json::to_value(report)?))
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
    Ok(tool_ok_json(&serde_json::to_value(report)?))
}

fn handle_live_apply_ops(args: Value) -> FileResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        ops: Vec<AgentOp>,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        tab_id: Option<String>,
        #[serde(default)]
        dry_run: bool,
        #[serde(default)]
        label: Option<String>,
    }
    let parsed: Args = serde_json::from_value(args)?;
    let resp = live_bridge::client_apply_ops(
        parsed.path,
        parsed.tab_id,
        &parsed.ops,
        parsed.dry_run,
        parsed.label,
    )?;
    Ok(tool_ok_json(&resp))
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "pixelpen_schema",
            "description": "Return PixelPen's complete machine-readable JSON Schema (all 30+ AgentOp pixel/layer/frame/metadata/FX mutations, Lint rules, Macro steps, and export targets).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "pixelpen_create_project",
            "description": "Create a new lossless .pxp pixel-art project with explicit dimensions, FPS, initial frame count, layers, and optional hex palette.",
            "inputSchema": {
                "type": "object",
                "required": ["outputPath", "width", "height"],
                "properties": {
                    "outputPath": { "type": "string", "description": "Destination .pxp file path." },
                    "name": { "type": "string", "description": "Project display name." },
                    "width": { "type": "integer", "minimum": 1, "maximum": 1024 },
                    "height": { "type": "integer", "minimum": 1, "maximum": 1024 },
                    "fps": { "type": "integer", "minimum": 1, "maximum": 120, "default": 8 },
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
            "description": "Inspect a .pxp project's structure (layers, frames, tags, export profiles, memory). Set deep=true for per-frame bboxes, color stats, stray 1px counts, and frame diffs; pass asciiFrame to get a compact ASCII palette map.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "deep": { "type": "boolean", "default": false },
                    "asciiFrame": { "type": "integer", "minimum": 0 }
                }
            }
        },
        {
            "name": "pixelpen_apply_ops",
            "description": "Atomically apply an array of AgentOp mutations to a .pxp file on disk: drawGrid (palette ASCII grid), setPixels, drawLine, drawRect, drawEllipse, floodFill, shiftCel, flipCel, outline, dropShadow, quantizeToPalette, remapPalette, addLayer/addFrame, setTags, upsertBox/upsertSocket/setPivot, etc. Supports dryRun.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "ops"],
                "properties": {
                    "path": { "type": "string" },
                    "outputPath": { "type": "string", "description": "Optional separate .pxp path to save to instead of overwriting path." },
                    "dryRun": { "type": "boolean", "default": false },
                    "ops": { "type": "array", "items": { "type": "object" } }
                }
            }
        },
        {
            "name": "pixelpen_render_preview",
            "description": "Render a crisp nearest-neighbor upscaled PNG preview (single frame or contact sheet) with optional pixel coordinate grid, axis numbers, and Hitbox/Pivot/Socket overlays. Returns a native image/png directly for visual verification.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "outputPath": { "type": "string", "description": "Optional path to also save the rendered PNG." },
                    "frame": { "type": "integer", "minimum": 0 },
                    "contactSheet": { "type": "boolean", "default": false },
                    "scale": { "type": "integer", "minimum": 1, "maximum": 16 },
                    "grid": { "type": "boolean", "default": false },
                    "overlays": { "type": "boolean", "default": false },
                    "checker": { "type": "string", "enum": ["dark", "light", "none"], "default": "dark" },
                    "columns": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "pixelpen_validate",
            "description": "Lint a .pxp project or workspace folder against asset rules (canvas size, atlas memory, palette-only, required tags, hitbox bounds, sync freshness). Returns suggestedOp hints and supports autoFix=true.",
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
                            "requireFreshSync": { "type": "boolean" }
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
                    "macro": { "type": "object", "required": ["steps"], "properties": { "steps": { "type": "array", "items": { "type": "object" } } } }
                }
            }
        },
        {
            "name": "pixelpen_export",
            "description": "Export a .pxp project to Godot 4, Unity 2D, Unreal Paper2D, Tiled, LDtk, Aseprite JSON, PNG Sheet/Sequence, GIF, APNG, or WebP.",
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
                    "padding": { "type": "integer", "default": 1 }
                }
            }
        },
        {
            "name": "pixelpen_unify_assets",
            "description": "Batch AI asset style-unification pipeline: import/smart-slice raw PNGs, pixelate downsample, quantize to master palette with alpha snap, cleanup stray pixels, add optional unified outline & auto-trim, and output cohesive .pxp (+ PNG) files.",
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
                    "outlineMode": { "type": "string", "enum": ["solid", "selOut"], "default": "solid" },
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
                    "changedOnly": { "type": "boolean", "default": true }
                }
            }
        },
        {
            "name": "pixelpen_live_status",
            "description": "Query the currently running PixelPen desktop GUI window (active tab, open file paths, active frame/layer, dirty flags) over the authenticated local live bridge.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "pixelpen_live_apply_ops",
            "description": "Apply AgentOp mutations directly into an open tab in the running PixelPen desktop GUI so the user sees changes live and can undo them with Ctrl+Z.",
            "inputSchema": {
                "type": "object",
                "required": ["ops"],
                "properties": {
                    "ops": { "type": "array", "items": { "type": "object" } },
                    "path": { "type": "string", "description": "Optional open .pxp file path (defaults to currently active tab)." },
                    "tabId": { "type": "string", "description": "Optional tab ID from pixelpen_live_status." },
                    "dryRun": { "type": "boolean", "default": false },
                    "label": { "type": "string", "description": "Undo history entry label shown to the user." }
                }
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_initialize_list_create_draw_preview_and_validate_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let pxp = dir.path().join("slime.pxp");
        let preview = dir.path().join("slime_preview.png");

        let init = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" }
        }))
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "pixelpen");

        let tools = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        }))
        .unwrap();
        assert!(tools["result"]["tools"].as_array().unwrap().len() >= 12);

        let created = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_create_project",
                "arguments": {
                    "outputPath": pxp,
                    "name": "Slime",
                    "width": 16,
                    "height": 16,
                    "frames": 2,
                    "palette": ["#181425", "#38b764", "#a7f070", "#ffffff"]
                }
            }
        }))
        .unwrap();
        assert_eq!(created["result"]["isError"], false);

        let drawn = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_apply_ops",
                "arguments": {
                    "path": pxp,
                    "ops": [
                        {
                            "op": "drawGrid",
                            "frame": 0,
                            "x": 4,
                            "y": 6,
                            "legend": { ".": null, "#": "@0", "G": "@1", "H": "@2", "W": "@3" },
                            "rows": [
                                "..####..",
                                ".#GGGG#.",
                                "#GGHHGG#",
                                "#GWGGWG#",
                                "#GGGGGG#",
                                ".######."
                            ]
                        },
                        {
                            "op": "setTags",
                            "tags": [{ "name": "idle", "from": 0, "to": 1 }]
                        },
                        {
                            "op": "upsertBox",
                            "kind": "hitbox",
                            "name": "body",
                            "fromFrame": 0,
                            "toFrame": 1,
                            "rect": { "x": 4, "y": 6, "w": 8, "h": 6 }
                        }
                    ]
                }
            }
        }))
        .unwrap();
        assert_eq!(drawn["result"]["isError"], false, "drawn failed: {drawn}");

        let rendered = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_render_preview",
                "arguments": {
                    "path": pxp,
                    "outputPath": preview,
                    "scale": 8,
                    "grid": true,
                    "overlays": true
                }
            }
        }))
        .unwrap();
        assert_eq!(rendered["result"]["isError"], false);
        assert_eq!(rendered["result"]["content"][1]["type"], "image");
        assert_eq!(rendered["result"]["content"][1]["mimeType"], "image/png");
        assert!(preview.is_file());

        let validated = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_validate",
                "arguments": {
                    "path": pxp,
                    "rules": {
                        "enforcePaletteOnly": true,
                        "requiredTags": ["idle"],
                        "forbidOutOfBoundsHitbox": true
                    }
                }
            }
        }))
        .unwrap();
        let val_text = validated["result"]["content"][0]["text"].as_str().unwrap();
        let val_json: Value = serde_json::from_str(val_text).unwrap();
        assert_eq!(val_json["ok"], true);
    }
}
