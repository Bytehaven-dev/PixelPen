use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::agent_ops::{self, AgentOp, CreateProjectSpec, ImageImportMode};
use crate::agent_preview::{self, CheckerTheme, OnionSkin, PreviewOptions, PreviewView};
use crate::exporters::bmfont::{export_bmfont, BmfontExportOptions};
use crate::exporters::{ExportOptions, PaletteMode};
use crate::importers::{aseprite, extension, read_limited};
use crate::project_io::{open_project, FileResult, ProjectTarget};
use crate::schema::{
    BatchSyncStatus, EngineOptions, ExportProfile, ExportTarget, LayerSplit, MacroDef, OutlineMode,
    PackingLayout, PackingOptions, PROJECT_EXTENSION,
};
use crate::style_pipeline::{self, StylePipelineOptions};
use crate::sync::{output_guard::SourceFile, run_profile, run_profiles, sync_workspace, ExportResult};
use crate::{lint, live_bridge, macro_runner};

const USAGE: &str = "\
Usage: PixelPen --cli new <out.pxp> --width <w> --height <h> [--name <name>] [--fps <fps>] [--frames <n>] [--palette <#hex,...>] [--layers <a,b>]
       PixelPen --cli import-image <in.png|gif|ase|aseprite> --out <out.pxp> [--mode auto|single|grid|smart-slice] [--cell-w <w> --cell-h <h>]
       PixelPen --cli apply-ops <project.pxp> --ops <ops.json|-> [--out <out.pxp>] [--dry-run]
       PixelPen --cli render-preview <project.pxp> --out <preview.png> [--frame <idx> | --contact-sheet] [--scale <1-16>] [--grid] [--overlays] [--view color|grayscale|silhouette] [--checker dark|light|none] [--columns <n>] [--region <json>] [--onion-skin previous|next|both] [--base64] [--ops <ops.json|->]
       PixelPen --cli live-status
       PixelPen --cli live-inspect [--request <args.json|->]
       PixelPen --cli live-preview [--request <args.json|->] [--out <preview.png>]
       PixelPen --cli live-compare [--request <args.json|->] [--out <compare.png>]
       PixelPen --cli live-open --request <args.json|->
       PixelPen --cli live-apply-ops --request <args.json|->
       PixelPen --cli live-stream [--tab-id <id> [--expected-revision <n>]] [--label <text>] [--brushes <json>]
         Stream an AgentOp JSON array on stdin, or individual objects followed by {\"action\":\"finish\"}.
         With --brushes supply tab ID and revision, then stream {\"batches\":[...]} or {\"action\":\"stopBrush\",\"brushId\":\"...\"}.
         The CLI manages seq. Multi-brush finish always requests whole-draft review. The user chooses whether to save to an eligible original.
       PixelPen --cli export <project.pxp> (--all-profiles | --profile <name> | --target <target> --out <dir>)
       PixelPen --cli export-bmfont <project.pxp> --out <dir> --charset <chars> [--name <font>] [--monospace] [--spacing <px>] [--space-advance <px>] [--padding <px>] [--overwrite]
       PixelPen --cli unify-assets <input_file_or_dir> --out <dir> [--size <px>] [--palette <#hex,...> | --palette-from <ref.pxp>] [--smart-slice] [--no-snap-alpha] [--cleanup <n>] [--outline <#hex>] [--sel-out] [--trim <px>] [--no-png]
       PixelPen --cli batch-export <dir> [--all-profiles] [--changed-only]
       PixelPen --cli import-aseprite <in.aseprite> --out <out.pxp>
       PixelPen --cli validate <path> --rules <rules.json> [--fix]
       PixelPen --cli inspect <project.pxp> [--deep] [--ascii-frame <idx>] [--region <JSON>]
       PixelPen --cli run-macro <path> --macro <macro.json>
       PixelPen --cli schema
       PixelPen --mcp   (Start embedded stdio MCP Server for AI Agents)

Selections:
  --all-profiles
  --profile <saved name or ID>
  --target <target> --out <directory>

Targets: godot-spriteframes, godot-tileset, unity-2d, unreal-paper2d,
         aseprite-json, tiled-tsx, png-sheet, png-sequence, gif, apng, webp,
         tiled-tmx, godot-tilemap, ldtk-json

Temporary profile flags:
  --trim --dedup --extrude <px> --padding <px> --scale <1-8>
  --layout <packed|grid|stripH|stripV> --columns <count> --pot --square
  --layer-split <merged|byTopLevelLayer|byTag|bySlotItem> --ppu <number> --res-prefix <path>
  --allow-map-approximation  Allow map layers to approximate group opacity, blending and clipping.
  --omit-map-effects         Omit live effects on tiles and groups in editable map exports.
  --allow-single-cycle       Allow one cycle if repeats exceed the frame budget or Unity keyframe precision.
  --name <base name>

One-shot options:
  --palette-mode <diffuse|variants|lut> --variant <id>
  --aseprite-format <hash|array> --frame <zero-based index>
  --json-errors (Emit structured JSON error envelopes on failures)

Relative output directories are based on the project file's directory.
Outputs are reported as JSON. Exit 0 indicates success, 1 export failure, and 2 invalid arguments.
";

/// Keep the machine-readable signatures identical to the CLI help, including aliases.
pub(crate) fn command_signatures() -> Vec<&'static str> {
    USAGE
        .lines()
        .filter_map(|line| line.trim_start().trim_start_matches("Usage: ").strip_prefix("PixelPen --cli "))
        .collect()
}

enum Command {
    Help,
    Schema,
    Stream(Value),
    Live {
        endpoint: &'static str,
        request: Option<PathBuf>,
        output: Option<PathBuf>,
    },
    New {
        output: PathBuf,
        spec: CreateProjectSpec,
    },
    ImportImage {
        input: PathBuf,
        output: PathBuf,
        mode: ImageImportMode,
        cell_size: Option<(u32, u32)>,
    },
    ApplyOps {
        project: PathBuf,
        ops_source: String,
        output: Option<PathBuf>,
        dry_run: bool,
    },
    RenderPreview {
        project: PathBuf,
        output: Option<PathBuf>,
        options: PreviewOptions,
        include_base64: bool,
        ops_source: Option<PathBuf>,
    },
    ExportBmfont {
        project: PathBuf,
        output_dir: PathBuf,
        options: BmfontExportOptions,
    },
    UnifyAssets {
        options: StylePipelineOptions,
    },
    Export {
        project: PathBuf,
        selection: ProfileSelection,
        options: ExportOptions,
    },
    BatchExport {
        root: PathBuf,
        all_profiles: bool,
        changed_only: bool,
    },
    ImportAseprite {
        input: PathBuf,
        output: PathBuf,
    },
    Validate {
        path: PathBuf,
        rules: PathBuf,
        fix: bool,
    },
    Inspect {
        path: PathBuf,
        deep: bool,
        ascii_frame: Option<usize>,
        region: Option<agent_preview::PixelRegion>,
    },
    Macro {
        path: PathBuf,
        definition: PathBuf,
    },
}

enum ProfileSelection {
    All,
    Named(String),
    Temporary(ExportProfile),
}

fn takes_value(flag: &OsStr) -> bool {
    matches!(
        flag.to_str(),
        Some(
            "--width"
                | "--height"
                | "--name"
                | "--fps"
                | "--frames"
                | "--palette"
                | "--palette-from"
                | "--layers"
                | "--out"
                | "--mode"
                | "--cell-w"
                | "--cell-h"
                | "--ops"
                | "--frame"
                | "--scale"
                | "--columns"
                | "--view"
                | "--checker"
                | "--region"
                | "--onion-skin"
                | "--request"
                | "--tab-id"
                | "--expected-revision"
                | "--label"
                | "--brushes"
                | "--profile"
                | "--target"
                | "--palette-mode"
                | "--variant"
                | "--aseprite-format"
                | "--extrude"
                | "--padding"
                | "--layout"
                | "--layer-split"
                | "--ppu"
                | "--res-prefix"
                | "--charset"
                | "--spacing"
                | "--space-advance"
                | "--size"
                | "--cleanup"
                | "--outline"
                | "--trim"
                | "--rules"
                | "--ascii-frame"
                | "--macro"
        )
    )
}

fn strip_global_flag(args: Vec<OsString>, target: &str) -> (Vec<OsString>, bool) {
    let mut out = Vec::with_capacity(args.len());
    let mut found = false;
    let mut expect_value = false;
    for arg in args {
        if expect_value {
            out.push(arg);
            expect_value = false;
            continue;
        }
        if arg == target {
            found = true;
            continue;
        }
        expect_value = takes_value(&arg);
        out.push(arg);
    }
    (out, found)
}

pub fn run(
    args: impl IntoIterator<Item = OsString>,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
) -> i32 {
    let (raw_args, json_errors) = strip_global_flag(args.into_iter().collect(), "--json-errors");
    let command = match parse(raw_args) {
        Ok(command) => command,
        Err(error) => {
            if json_errors {
                let _ = write_report(
                    stdout,
                    stderr,
                    &json!({"ok": false, "success": false, "code": "invalid_args", "error": error, "hint": "Run `PixelPen --cli schema` for full command & op schemas."}),
                    true,
                );
            } else {
                let _ = writeln!(stderr, "{error}\n\n{USAGE}");
            }
            return 2;
        }
    };
    match command {
        Command::Help => i32::from(stdout.write_all(USAGE.as_bytes()).is_err()),
        Command::Schema => write_report(stdout, stderr, &agent_ops::schema_json(), false),
        Command::Export {
            project,
            selection,
            options,
        } => match execute(&project, selection, &options) {
            Ok(results) => write_report(
                stdout,
                stderr,
                &results,
                results.iter().any(|result| !result.success),
            ),
            Err(error) => {
                if json_errors {
                    let _ = write_report(
                        stdout,
                        stderr,
                        &json!({"ok": false, "success": false, "code": "export_failed", "error": error}),
                        true,
                    );
                } else {
                    let _ = writeln!(stderr, "{error}");
                }
                1
            }
        },
        workflow => {
            let (report, failed) = match execute_workflow(workflow) {
                Ok(result) => result,
                Err(error) => (
                    json!({"ok": false, "success": false, "code": "workflow_failed", "error": error.to_string()}),
                    true,
                ),
            };
            write_report(stdout, stderr, &report, failed)
        }
    }
}

fn write_report(
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    value: &impl serde::Serialize,
    failed: bool,
) -> i32 {
    if let Err(error) = serde_json::to_writer_pretty(&mut *stdout, value) {
        let _ = writeln!(stderr, "Could not write the CLI report: {error}");
        return 1;
    }
    if writeln!(stdout).and_then(|()| stdout.flush()).is_err() {
        return 1;
    }
    i32::from(failed)
}

// Stage both disk and live previews. A direct write truncates every hard link
// to the destination, which may include the original project.
fn write_preview(output: &Path, bytes: &[u8], input: Option<&Path>) -> FileResult<()> {
    let source = input.map(SourceFile::open).transpose()?;
    if let Some(source) = &source {
        source.check_output(output)?;
    }
    if let Some(parent) = output.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    crate::project_io::atomic_write(output, |file| {
        file.write_all(bytes)?;
        if let Some(source) = &source {
            source.check_output(output)?;
        }
        Ok(())
    })
}

fn execute_workflow(command: Command) -> FileResult<(Value, bool)> {
    match command {
        Command::Stream(request) => {
            let result = live_bridge::stream::run(request, std::io::stdin().lock())?;
            Ok((result, false))
        }
        Command::Live { endpoint, request, output } => {
            let mut reply = if endpoint == "/status" {
                live_bridge::client_get_status()?
            } else {
                let args = match request {
                    Some(path) => serde_json::from_slice(&read_agent_json(&path)?)?,
                    None => json!({}),
                };
                live_bridge::client_request(endpoint, &args)?
            };
            if let Some(path) = output {
                use base64::Engine;
                let png = reply.as_object_mut().and_then(|obj| obj.remove("pngBase64"))
                    .ok_or("Missing live preview PNG")?;
                let bytes = base64::engine::general_purpose::STANDARD.decode(png.as_str().ok_or("Invalid PNG")?)?;
                write_preview(&path, &bytes, None)?;
                reply["output"] = json!(path);
            }
            Ok((reply, false))
        }
        Command::New { output, spec } => {
            let target = ProjectTarget::capture(&output)?;
            let project = agent_ops::create_project(spec)?;
            if let Some(dir) = output.parent().filter(|dir| !dir.as_os_str().is_empty()) {
                std::fs::create_dir_all(dir)?;
            }
            live_bridge::check_agent_output(&output)?;
            target.write(&project)?;
            Ok((
                json!({
                    "success": true,
                    "output": output,
                    "name": project.manifest.name,
                    "width": project.manifest.width,
                    "height": project.manifest.height,
                    "fps": project.manifest.fps,
                    "frameCount": project.manifest.frames.len(),
                    "layerCount": project.manifest.layers.len(),
                    "paletteSize": project.manifest.palette.len()
                }),
                false,
            ))
        }
        Command::ImportImage {
            input,
            output,
            mode,
            cell_size,
        } => {
            let target = ProjectTarget::capture(&output)?;
            let project = agent_ops::import_image_project(&input, mode, cell_size)?;
            if let Some(dir) = output.parent().filter(|dir| !dir.as_os_str().is_empty()) {
                std::fs::create_dir_all(dir)?;
            }
            live_bridge::check_agent_output(&output)?;
            target.write(&project)?;
            Ok((
                json!({
                    "success": true,
                    "input": input,
                    "output": output,
                    "width": project.manifest.width,
                    "height": project.manifest.height,
                    "frameCount": project.manifest.frames.len(),
                    "layerCount": project.manifest.layers.len()
                }),
                false,
            ))
        }
        Command::ApplyOps {
            project: project_path,
            ops_source,
            output,
            dry_run,
        } => {
            let raw = read_agent_json(Path::new(&ops_source))?;
            let ops = parse_ops_json(&raw)?;
            if ops.is_empty() {
                return Err("ops 数组不能为空。".into());
            }
            let target_path = output.as_deref().unwrap_or(&project_path);
            let target = (!dry_run).then(|| ProjectTarget::capture(target_path)).transpose()?;
            let mut project = open_project(&project_path)?;
            let report = agent_ops::apply_ops(&mut project, &ops, dry_run)?;
            if let Some(target) = target {
                if let Some(dir) = target_path.parent().filter(|d| !d.as_os_str().is_empty()) {
                    std::fs::create_dir_all(dir)?;
                }
                live_bridge::check_agent_output(target_path)?;
                target.write_from(&project_path, &mut project)?;
            }
            Ok((
                json!({
                    "success": true,
                    "path": target_path,
                    "report": report
                }),
                false,
            ))
        }
        Command::RenderPreview {
            project: project_path,
            output,
            options,
            include_base64,
            ops_source,
        } => {
            let ops = match ops_source {
                Some(path) => parse_ops_json(&read_agent_json(&path)?)?,
                None => Vec::new(),
            };
            let project = open_project(&project_path)?;
            let (rendered, report) = agent_preview::preview_plan(&project, &options, &ops)?;
            if let Some(ref out_path) = output {
                write_preview(out_path, &rendered.png_bytes, Some(&project_path))?;
            }
            let mut value = json!({
                "success": true,
                "output": output,
                "width": rendered.width,
                "height": rendered.height,
                "scale": rendered.scale,
                "frames": rendered.frames,
                "view": options.view,
                "region": options.region,
                "onionSkin": options.onion_skin,
                "report": report,
                "bytes": rendered.png_bytes.len()
            });
            if include_base64 || output.is_none() {
                value["pngBase64"] = Value::String(rendered.png_base64());
            }
            Ok((value, false))
        }
        Command::ExportBmfont {
            project: project_path,
            output_dir,
            options,
        } => {
            let project = open_project(&project_path)?;
            let res = export_bmfont(&project, &output_dir, &options)?;
            Ok((serde_json::to_value(res)?, false))
        }
        Command::UnifyAssets { options } => {
            let report = style_pipeline::run_pipeline(&options)?;
            let failed = report.failed > 0;
            Ok((serde_json::to_value(report)?, failed))
        }
        Command::BatchExport {
            root,
            all_profiles,
            changed_only,
        } => {
            let report = sync_workspace(&root, changed_only, all_profiles)?;
            let failed = report
                .entries
                .iter()
                .any(|entry| entry.status == BatchSyncStatus::Failed);
            Ok((serde_json::to_value(report)?, failed))
        }
        Command::ImportAseprite { input, output } => {
            let target = ProjectTarget::capture(&output)?;
            let project = aseprite::import(&input)?;
            if let Some(dir) = output.parent().filter(|dir| !dir.as_os_str().is_empty()) {
                std::fs::create_dir_all(dir)?;
            }
            live_bridge::check_agent_output(&output)?;
            target.write(&project)?;
            Ok((
                json!({"success":true, "input":input, "output":output, "version":project.manifest.version,
                "frameCount":project.manifest.frames.len(), "layerCount":project.manifest.layers.len()}),
                false,
            ))
        }
        Command::Validate { path, rules, fix } => {
            let rules = lint::read_rules(&rules)?;
            if fix {
                live_bridge::check_agent_output(&path)?;
                let (projects, fixes) = lint::validate_and_fix(&path, &rules)?;
                let failed = projects
                    .iter()
                    .any(|project| !project.violations.is_empty() || project.truncated);
                Ok((
                    json!({"success": !failed, "projects": projects, "fixes": fixes}),
                    failed,
                ))
            } else {
                let projects = lint::validate(&path, &rules)?;
                let failed = projects
                    .iter()
                    .any(|project| !project.violations.is_empty() || project.truncated);
                Ok((json!({"success":!failed,"projects":projects}), failed))
            }
        }
        Command::Inspect {
            path,
            deep,
            ascii_frame,
            region,
        } => Ok((lint::inspect_file(&path, deep, ascii_frame, region.as_ref())?, false)),
        Command::Macro { path, definition } => {
            let definition: MacroDef =
                serde_json::from_slice(&read_limited(&definition, 1024 * 1024)?)?;
            let mut entries = Vec::new();
            let mut failed = false;
            live_bridge::check_agent_output(&path)?;
            for (path, result) in macro_runner::execute_path(&path, &definition)? {
                match result {
                    Ok(exports) => {
                        let success = exports.iter().all(|result| result.success);
                        failed |= !success;
                        entries.push(json!({"path":path,"success":success,"exports":exports}));
                    }
                    Err(error) => {
                        failed = true;
                        entries
                            .push(json!({"path":path,"success":false,"error":error.to_string()}));
                    }
                }
            }
            Ok((json!({"success":!failed,"entries":entries}), failed))
        }
        Command::Export { .. } | Command::Help | Command::Schema => {
            unreachable!("export, schema, and help are handled by run")
        }
    }
}

fn read_agent_json(source: &Path) -> FileResult<Vec<u8>> {
    const LIMIT: usize = 16 * 1024 * 1024;
    let mut bytes = if source == Path::new("-") {
        let mut buf = Vec::new();
        std::io::stdin().take((LIMIT + 1) as u64).read_to_end(&mut buf)?;
        if buf.len() > LIMIT {
            return Err("JSON exceeds 16 MiB".into());
        }
        buf
    } else {
        read_limited(source, LIMIT as u64)?
    };
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        bytes.drain(..3);
    }
    Ok(bytes)
}

fn parse_ops_json(raw: &[u8]) -> FileResult<Vec<AgentOp>> {
    let val: Value = serde_json::from_slice(raw)?;
    if val.is_array() {
        return Ok(serde_json::from_value(val)?);
    }
    if let Value::Object(mut fields) = val {
        // Playback metadata in the bundled live-drawing example is harmless.
        // Do not silently ignore a file destination, dry-run option or scope.
        if let Some(key) = fields.keys().find(|key| !matches!(key.as_str(), "ops" | "label" | "durationMs")) {
            return Err(format!("未知的操作文件字段 {key:?}。请用 --dry-run 或 --out 指定写入方式。").into());
        }
        if let Some(ops) = fields.remove("ops") {
            return Ok(serde_json::from_value(ops)?);
        }
    }
    Err("ops JSON 须为操作数组或包含 ops 数组字段的对象。".into())
}

fn execute(
    path: &Path,
    selection: ProfileSelection,
    options: &ExportOptions,
) -> Result<Vec<ExportResult>, String> {
    if !extension(path, PROJECT_EXTENSION) {
        return Err("The CLI export input must be a .pxp project.".into());
    }
    let project = open_project(path).map_err(|error| format!("{}: {error}", path.display()))?;
    let profiles = &project.manifest.export_profiles;
    let project_path = Some(path);
    match selection {
        ProfileSelection::All if profiles.is_empty() => {
            Err("The project has no saved export profiles.".into())
        }
        ProfileSelection::All => Ok(run_profiles(&project, profiles, project_path, options)),
        ProfileSelection::Named(value) => {
            let mut matches = profiles
                .iter()
                .filter(|profile| profile.id == value || profile.name == value);
            let profile = matches
                .next()
                .ok_or_else(|| format!("No export profile named {value:?}."))?;
            if matches.next().is_some() {
                return Err(format!(
                    "More than one export profile matches {value:?}; use its unique ID."
                ));
            }
            Ok(vec![run_profile(&project, profile, project_path, options)])
        }
        ProfileSelection::Temporary(profile) => {
            Ok(vec![run_profile(&project, &profile, project_path, options)])
        }
    }
}

fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, String> {
    let mut args: Vec<_> = args.into_iter().collect();
    if args.first().is_some_and(|arg| arg == "--cli") {
        args.remove(0);
    } else {
        let (stripped, _) = strip_global_flag(args, "--cli");
        args = stripped;
    }
    let mut args = args.into_iter();
    let verb = args.next().ok_or("Expected an export command.")?;
    if is_help(&verb) {
        return Ok(Command::Help);
    }
    if verb != "export" {
        return parse_workflow(&verb, args.collect());
    }
    let project = args.next().ok_or("Expected a .pxp project path.")?;
    if is_help(&project) {
        return Ok(Command::Help);
    }
    let project = PathBuf::from(project);

    let mut all = false;
    let mut name = None;
    let mut target = None;
    let mut output_dir = None;
    let mut overrides = ExportOptions::default();
    let mut packing = PackingOptions {
        layout: PackingLayout::Packed,
        pot: false,
        square: None,
        columns: None,
        trim: false,
        padding: 1,
        extrude: 0,
        dedup: false,
        layer_split: LayerSplit::Merged,
        scale: 1,
    };
    let mut engine = EngineOptions::default();
    let mut base_name = String::new();
    let mut seen = HashSet::new();
    let mut has_temporary_flags = false;
    while let Some(flag) = args.next() {
        if is_help(&flag) {
            return Ok(Command::Help);
        }
        let flag = flag
            .into_string()
            .map_err(|_| "CLI flag names must be valid Unicode.")?;
        if !seen.insert(flag.clone()) {
            return Err(format!("{flag} was specified twice."));
        }
        let mut value = || {
            args.next()
                .ok_or_else(|| format!("Expected a value after {flag}."))?
                .into_string()
                .map_err(|_| format!("The value after {flag} must be valid Unicode."))
        };
        match flag.as_str() {
            "--all-profiles" => all = true,
            "--profile" => name = Some(value()?),
            "--target" => target = Some(enum_value(&flag, value()?)?),
            "--out" => output_dir = Some(value()?),
            "--palette-mode" => overrides.palette_mode = enum_value(&flag, value()?)?,
            "--variant" => overrides.variant_id = Some(value()?),
            "--aseprite-format" => overrides.aseprite_format = enum_value(&flag, value()?)?,
            "--frame" => overrides.frame = Some(number(&flag, &value()?)? as usize),
            _ => {
                has_temporary_flags = true;
                match flag.as_str() {
                    "--trim" => packing.trim = true,
                    "--dedup" => packing.dedup = true,
                    "--pot" => packing.pot = true,
                    "--square" => packing.square = Some(true),
                    "--extrude" => packing.extrude = number(&flag, &value()?)?,
                    "--padding" => packing.padding = number(&flag, &value()?)?,
                    "--scale" => packing.scale = number(&flag, &value()?)?,
                    "--columns" => packing.columns = Some(number(&flag, &value()?)?),
                    "--layout" => packing.layout = enum_value(&flag, value()?)?,
                    "--layer-split" => packing.layer_split = enum_value(&flag, value()?)?,
                    "--ppu" => {
                        engine.ppu = Some(
                            value()?
                                .parse::<f64>()
                                .ok()
                                .filter(|ppu| ppu.is_finite() && *ppu > 0.0)
                                .ok_or("--ppu requires a positive number.")?,
                        )
                    }
                    "--res-prefix" => engine.res_prefix = Some(value()?),
                    "--allow-map-approximation" => engine.allow_map_approximation = Some(true),
                    "--omit-map-effects" => engine.omit_map_effects = Some(true),
                    "--allow-single-cycle" => engine.allow_single_cycle = Some(true),
                    "--name" => base_name = value()?,
                    _ => return Err(format!("Unknown export argument {flag:?}.")),
                }
            }
        }
    }

    if overrides.variant_id.is_some() && overrides.palette_mode != PaletteMode::Diffuse {
        return Err("--variant requires diffuse palette mode.".into());
    }
    let selection = match (all, name, target, output_dir, has_temporary_flags) {
        (true, None, None, None, false) => ProfileSelection::All,
        (false, Some(name), None, None, false) => ProfileSelection::Named(name),
        (false, None, Some(target), Some(output_dir), _) => {
            if matches!(target, ExportTarget::TiledTsx | ExportTarget::GodotTileset
                | ExportTarget::TiledTmx | ExportTarget::GodotTilemap | ExportTarget::LdtkJson) {
                packing.layout = PackingLayout::Grid;
                if !seen.contains("--extrude") {
                    packing.extrude = 1;
                }
            }
            crate::atlas::validate_options(&packing)?;
            if output_dir.trim().is_empty() {
                return Err("The --out directory is empty.".into());
            }
            ProfileSelection::Temporary(ExportProfile {
                id: "cli".into(), name: "CLI export".into(), target, output_dir, base_name,
                packing_options: packing, engine_options: engine, auto_sync_on_save: false,
            })
        }
        _ => return Err("Use exactly one selection: --all-profiles, --profile <name>, or --target <target> --out <directory>.".into()),
    };
    Ok(Command::Export {
        project,
        selection,
        options: overrides,
    })
}

fn parse_workflow(verb: &OsStr, args: Vec<OsString>) -> Result<Command, String> {
    if verb == "schema" {
        if !args.is_empty() {
            return Err("schema does not accept extra arguments.".into());
        }
        return Ok(Command::Schema);
    }
    if verb == "live-stream" {
        let mut request = json!({});
        let mut it = args.iter();
        while let Some(flag) = it.next() {
            if is_help(flag) { return Ok(Command::Help); }
            let value = it.next().and_then(|v| v.to_str()).ok_or("Missing live-stream argument.")?;
            match flag.to_str() {
                Some("--tab-id") => request["tabId"] = json!(value),
                Some("--expected-revision") => request["expectedRevision"] = json!(value.parse::<u64>()
                    .map_err(|_| "Expected an unsigned integer revision.")?),
                Some("--label") => request["label"] = json!(value),
                Some("--brushes") => request["brushes"] = serde_json::from_str(value)
                    .map_err(|_| "Expected a JSON brush array.")?,
                _ => return Err(format!("Unexpected live-stream flag: {flag:?}")),
            }
        }
        if request.get("brushes").is_some() && (!request["brushes"].is_array()
            || !request["tabId"].is_string() || !request["expectedRevision"].is_u64()) {
            return Err("--brushes requires a JSON array, --tab-id and --expected-revision.".into());
        }
        return Ok(Command::Stream(request));
    }
    let live = match verb.to_str() {
        Some("live-status") => Some("/status"),
        Some("live-inspect") => Some("/inspect"),
        Some("live-preview") => Some("/preview"),
        Some("live-compare") => Some("/compare"),
        Some("live-open") => Some("/open"),
        Some("live-apply-ops") => Some("/apply-ops"),
        _ => None,
    };
    if let Some(endpoint) = live {
        let mut request = None;
        let mut output = None;
        let mut it = args.iter();
        while let Some(flag) = it.next() {
            if is_help(flag) {
                return Ok(Command::Help);
            }
            if flag == "--request" && endpoint != "/status" && request.is_none() {
                request = Some(PathBuf::from(it.next().ok_or("Expected JSON file or - after --request.")?));
            } else if flag == "--out" && matches!(endpoint, "/preview" | "/compare") && output.is_none() {
                let path = PathBuf::from(it.next().ok_or("Expected .png path after --out.")?);
                if !extension(&path, "png") {
                    return Err("Expected .png output.".into());
                }
                output = Some(path);
            } else {
                return Err(format!("Unexpected {verb:?} flag: {flag:?}"));
            }
        }
        if matches!(endpoint, "/apply-ops" | "/open") && request.is_none() {
            return Err(format!("{verb:?} requires --request <args.json|->."));
        }
        return Ok(Command::Live { endpoint, request, output });
    }
    let known = matches!(
        verb.to_str(),
        Some(
            "new"
                | "import-image"
                | "apply-ops"
                | "render-preview"
                | "export-bmfont"
                | "unify-assets"
                | "batch-export"
                | "import-aseprite"
                | "validate"
                | "inspect"
                | "run-macro"
        )
    );
    if !known {
        return Err(format!("Unknown CLI command {verb:?}."));
    }
    if args.iter().any(|arg| is_help(arg)) {
        return Ok(Command::Help);
    }
    let (path, flags) = args
        .split_first()
        .ok_or("This command requires an input path.")?;
    if path.as_os_str().is_empty() || path.to_string_lossy().starts_with("--") {
        return Err("This command requires an input path before its flags.".into());
    }
    let path = PathBuf::from(path);
    let output = |name: &str| -> Result<PathBuf, String> {
        if flags.len() != 2
            || flags[0] != name
            || flags[1].is_empty()
            || flags[1].to_string_lossy().starts_with("--")
        {
            return Err(format!("Use {name} followed by a file path."));
        }
        Ok(PathBuf::from(&flags[1]))
    };
    Ok(match verb.to_str() {
        Some("new") => {
            if !extension(&path, PROJECT_EXTENSION) {
                return Err("new output path must end with .pxp.".into());
            }
            let mut width = None;
            let mut height = None;
            let mut name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("未命名精灵")
                .to_string();
            let mut fps = 8u32;
            let mut frames = 1usize;
            let mut palette = None;
            let mut layers = None;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let flag_str = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                let next_val = |it: &mut std::slice::Iter<'_, OsString>| -> Result<String, String> {
                    it.next()
                        .ok_or_else(|| format!("Expected a value after {flag_str}."))?
                        .to_str()
                        .map(|s| s.to_string())
                        .ok_or_else(|| format!("Value after {flag_str} must be valid Unicode."))
                };
                match flag_str {
                    "--width" => width = Some(number("--width", &next_val(&mut it)?)?),
                    "--height" => height = Some(number("--height", &next_val(&mut it)?)?),
                    "--name" => name = next_val(&mut it)?,
                    "--fps" => fps = number("--fps", &next_val(&mut it)?)?,
                    "--frames" => frames = number("--frames", &next_val(&mut it)?)? as usize,
                    "--palette" => {
                        let raw = next_val(&mut it)?;
                        palette = Some(
                            raw.split(',')
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .collect(),
                        );
                    }
                    "--layers" => {
                        let raw = next_val(&mut it)?;
                        layers = Some(
                            raw.split(',')
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .collect(),
                        );
                    }
                    _ => return Err(format!("Unknown new flag {flag_str:?}.")),
                }
            }
            let (Some(width), Some(height)) = (width, height) else {
                return Err("new requires --width <w> and --height <h>.".into());
            };
            Command::New {
                output: path,
                spec: CreateProjectSpec {
                    name,
                    width,
                    height,
                    fps,
                    frames,
                    palette,
                    layers,
                    export_profiles: Vec::new(),
                },
            }
        }
        Some("import-image") => {
            let mut out = None;
            let mut mode = ImageImportMode::Auto;
            let mut cell_w = None;
            let mut cell_h = None;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let flag_str = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                let next_os = it
                    .next()
                    .ok_or_else(|| format!("Expected a value after {flag_str}."))?;
                match flag_str {
                    "--out" => out = Some(PathBuf::from(next_os)),
                    "--mode" => {
                        let v = next_os.to_str().ok_or("--mode must be valid Unicode.")?;
                        mode = enum_value("--mode", v.to_string())?;
                    }
                    "--cell-w" => {
                        let v = next_os.to_str().ok_or("--cell-w must be valid Unicode.")?;
                        cell_w = Some(number("--cell-w", v)?);
                    }
                    "--cell-h" => {
                        let v = next_os.to_str().ok_or("--cell-h must be valid Unicode.")?;
                        cell_h = Some(number("--cell-h", v)?);
                    }
                    _ => return Err(format!("Unknown import-image flag {flag_str:?}.")),
                }
            }
            let out = out.ok_or("import-image requires --out <out.pxp>.")?;
            if !extension(&out, PROJECT_EXTENSION) {
                return Err("import-image --out must end with .pxp.".into());
            }
            let cell_size = match (cell_w, cell_h) {
                (Some(w), Some(h)) => Some((w, h)),
                (None, None) => None,
                _ => return Err("Provide both --cell-w and --cell-h together.".into()),
            };
            Command::ImportImage {
                input: path,
                output: out,
                mode,
                cell_size,
            }
        }
        Some("apply-ops") => {
            if !extension(&path, PROJECT_EXTENSION) {
                return Err("apply-ops input must be a .pxp project.".into());
            }
            let mut ops_source = None;
            let mut out = None;
            let mut dry_run = false;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let flag_str = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                match flag_str {
                    "--ops" => {
                        let val = it
                            .next()
                            .ok_or("Expected a file path or '-' after --ops.")?
                            .to_str()
                            .ok_or("--ops path must be valid Unicode.")?;
                        ops_source = Some(val.to_string());
                    }
                    "--out" => {
                        let val = it.next().ok_or("Expected a .pxp path after --out.")?;
                        let pb = PathBuf::from(val);
                        if !extension(&pb, PROJECT_EXTENSION) {
                            return Err("apply-ops --out must end with .pxp.".into());
                        }
                        out = Some(pb);
                    }
                    "--dry-run" => dry_run = true,
                    _ => return Err(format!("Unknown apply-ops flag {flag_str:?}.")),
                }
            }
            let ops_source = ops_source.ok_or("apply-ops requires --ops <ops.json|->.")?;
            Command::ApplyOps {
                project: path,
                ops_source,
                output: out,
                dry_run,
            }
        }
        Some("render-preview") => {
            if !extension(&path, PROJECT_EXTENSION) {
                return Err("render-preview input must be a .pxp project.".into());
            }
            let mut out = None;
            let mut options = PreviewOptions::default();
            let mut include_base64 = false;
            let mut ops_source = None;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let flag_str = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                match flag_str {
                    "--out" => {
                        let val = it.next().ok_or("Expected a PNG path after --out.")?;
                        out = Some(PathBuf::from(val));
                    }
                    "--frame" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected an integer after --frame.")?;
                        options.frame = Some(number("--frame", v)? as usize);
                    }
                    "--contact-sheet" => options.contact_sheet = true,
                    "--scale" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected 1-16 after --scale.")?;
                        options.scale = Some(number("--scale", v)?);
                    }
                    "--columns" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected positive integer after --columns.")?;
                        options.columns = Some(number("--columns", v)?);
                    }
                    "--grid" => options.grid = true,
                    "--overlays" => options.overlays = true,
                    "--base64" => include_base64 = true,
                    "--ops" if ops_source.is_none() => {
                        ops_source = Some(PathBuf::from(it.next().ok_or("Expected ops source.")?));
                    }
                    "--view" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected color|grayscale|silhouette after --view.")?;
                        options.view = enum_value::<PreviewView>("--view", v.to_string())?;
                    }
                    "--checker" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected dark|light|none after --checker.")?;
                        options.checker = enum_value::<CheckerTheme>("--checker", v.to_string())?;
                    }
                    "--region" => {
                        let raw = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected JSON after --region.")?;
                        options.region = Some(
                            serde_json::from_str(raw).map_err(|e| format!("Invalid region: {e}"))?,
                        );
                    }
                    "--onion-skin" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected previous|next|both after --onion-skin.")?;
                        options.onion_skin = Some(enum_value::<OnionSkin>("--onion-skin", v.to_string())?);
                    }
                    _ => return Err(format!("Unknown render-preview flag {flag_str:?}.")),
                }
            }
            if out.as_ref().is_some_and(|path| !extension(path, "png")) {
                return Err("Expected .png output.".into());
            }
            if out.is_none() && !include_base64 {
                return Err("render-preview requires --out <preview.png> or --base64.".into());
            }
            Command::RenderPreview {
                project: path,
                output: out,
                options,
                include_base64,
                ops_source,
            }
        }
        Some("export-bmfont") => {
            if !extension(&path, PROJECT_EXTENSION) {
                return Err("export-bmfont input must be a .pxp project.".into());
            }
            let mut out = None;
            let mut charset = None;
            let mut font_name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("PixelPenFont")
                .to_string();
            let mut auto_advance = true;
            let mut overwrite = false;
            let mut letter_spacing = 1i32;
            let mut space_advance = 4u32;
            let mut padding = 1u32;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let f = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                match f {
                    "--out" => out = Some(PathBuf::from(it.next().ok_or("Expected dir after --out.")?)),
                    "--charset" => {
                        charset = Some(
                            it.next()
                                .and_then(|s| s.to_str())
                                .ok_or("Expected string after --charset.")?
                                .to_string(),
                        )
                    }
                    "--name" => {
                        font_name = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected font name after --name.")?
                            .to_string()
                    }
                    "--monospace" => auto_advance = false,
                    "--overwrite" if !overwrite => overwrite = true,
                    "--spacing" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected integer after --spacing.")?;
                        letter_spacing = v
                            .parse()
                            .map_err(|_| "--spacing requires an integer.".to_string())?;
                    }
                    "--space-advance" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected positive integer after --space-advance.")?;
                        space_advance = number("--space-advance", v)?;
                    }
                    "--padding" => {
                        let v = it
                            .next()
                            .and_then(|s| s.to_str())
                            .ok_or("Expected non-negative integer after --padding.")?;
                        padding = number("--padding", v)?;
                    }
                    _ => return Err(format!("Unknown export-bmfont flag {f:?}.")),
                }
            }
            Command::ExportBmfont {
                project: path,
                output_dir: out.ok_or("export-bmfont requires --out <dir>.")?,
                options: BmfontExportOptions {
                    font_name,
                    charset: charset.ok_or("export-bmfont requires --charset <chars>.")?,
                    auto_advance,
                    letter_spacing,
                    space_advance,
                    padding,
                    overwrite,
                },
            }
        }
        Some("unify-assets") => {
            let mut out = None;
            let mut target_side = None;
            let mut smart_slice = false;
            let mut palette = Vec::new();
            let mut palette_from = None;
            let mut snap_alpha = true;
            let mut cleanup_max_island = 1u32;
            let mut outline_color = None;
            let mut outline_mode = OutlineMode::Solid;
            let mut auto_trim_margin = None;
            let mut export_png = true;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                let f = flag.to_str().ok_or("CLI flag must be valid Unicode.")?;
                match f {
                    "--out" => out = Some(PathBuf::from(it.next().ok_or("Expected dir after --out.")?)),
                    "--size" => {
                        let v = it.next().and_then(|s| s.to_str()).ok_or("Expected integer after --size.")?;
                        target_side = Some(number("--size", v)?);
                    }
                    "--smart-slice" => smart_slice = true,
                    "--palette" => {
                        let raw = it.next().and_then(|s| s.to_str()).ok_or("Expected colors after --palette.")?;
                        palette = raw.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
                    }
                    "--palette-from" => {
                        palette_from = Some(PathBuf::from(it.next().ok_or("Expected .pxp after --palette-from.")?));
                    }
                    "--no-snap-alpha" => snap_alpha = false,
                    "--cleanup" => {
                        let v = it.next().and_then(|s| s.to_str()).ok_or("Expected integer after --cleanup.")?;
                        cleanup_max_island = number("--cleanup", v)?;
                    }
                    "--outline" => {
                        outline_color = Some(it.next().and_then(|s| s.to_str()).ok_or("Expected hex color after --outline.")?.to_string());
                    }
                    "--sel-out" => {
                        outline_mode = OutlineMode::SelOut;
                        outline_color.get_or_insert_with(|| style_pipeline::SEL_OUT_COLOR.to_owned());
                    }
                    "--trim" => {
                        let v = it.next().and_then(|s| s.to_str()).ok_or("Expected margin px after --trim.")?;
                        auto_trim_margin = Some(number("--trim", v)?);
                    }
                    "--no-png" => export_png = false,
                    _ => return Err(format!("Unknown unify-assets flag {f:?}.")),
                }
            }
            Command::UnifyAssets {
                options: StylePipelineOptions {
                    input_path: path,
                    output_dir: out.ok_or("unify-assets requires --out <dir>.")?,
                    target_side,
                    smart_slice,
                    palette,
                    palette_from,
                    snap_alpha,
                    cleanup_max_island,
                    outline_color,
                    outline_mode,
                    auto_trim_margin,
                    export_png,
                },
            }
        }
        Some("batch-export") => {
            let mut all_profiles = false;
            let mut changed_only = false;
            for flag in flags {
                if flag == "--all-profiles" && !all_profiles {
                    all_profiles = true;
                } else if flag == "--changed-only" && !changed_only {
                    changed_only = true;
                } else {
                    return Err(format!(
                        "Unknown or duplicate batch-export argument {flag:?}."
                    ));
                }
            }
            Command::BatchExport {
                root: path,
                all_profiles,
                changed_only,
            }
        }
        Some("import-aseprite") => {
            let out = output("--out")?;
            if !(extension(&path, "ase") || extension(&path, "aseprite"))
                || !extension(&out, PROJECT_EXTENSION)
            {
                return Err("Use a .ase or .aseprite input and a .pxp output.".into());
            }
            Command::ImportAseprite {
                input: path,
                output: out,
            }
        }
        Some("validate") => {
            let mut rules_path = None;
            let mut fix = false;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                if flag == "--rules" {
                    let val = it
                        .next()
                        .ok_or("Use --rules followed by a file path.")?;
                    if val.is_empty() || val.to_string_lossy().starts_with("--") {
                        return Err("Use --rules followed by a file path.".into());
                    }
                    rules_path = Some(PathBuf::from(val));
                } else if flag == "--fix" && !fix {
                    fix = true;
                } else {
                    return Err(format!("Unknown or duplicate validate flag {flag:?}."));
                }
            }
            Command::Validate {
                path,
                rules: rules_path.ok_or("Use --rules followed by a file path.")?,
                fix,
            }
        }
        Some("run-macro") => Command::Macro {
            path,
            definition: output("--macro")?,
        },
        Some("inspect") => {
            if !extension(&path, PROJECT_EXTENSION) {
                return Err("Use inspect with a single .pxp path.".into());
            }
            let mut deep = false;
            let mut ascii_frame = None;
            let mut region = None;
            let mut it = flags.iter();
            while let Some(flag) = it.next() {
                if flag == "--deep" && !deep {
                    deep = true;
                } else if flag == "--region" && region.is_none() {
                    let raw = it.next().and_then(|s| s.to_str()).ok_or("Expected JSON after --region.")?;
                    region = Some(serde_json::from_str(raw).map_err(|e| format!("Invalid region: {e}"))?);
                } else if flag == "--ascii-frame" && ascii_frame.is_none() {
                    let v = it
                        .next()
                        .and_then(|s| s.to_str())
                        .ok_or("Expected a frame index after --ascii-frame.")?;
                    ascii_frame = Some(number("--ascii-frame", v)? as usize);
                } else {
                    return Err(format!("Unknown or duplicate inspect argument {flag:?}."));
                }
            }
            Command::Inspect {
                path,
                deep,
                ascii_frame,
                region,
            }
        }
        _ => unreachable!("the CLI verb was checked"),
    })
}

fn is_help(arg: &OsStr) -> bool {
    arg == "--help" || arg == "-h"
}

fn number(flag: &str, value: &str) -> Result<u32, String> {
    value
        .parse()
        .map_err(|_| format!("{flag} requires a non-negative integer."))
}

fn enum_value<T: DeserializeOwned>(flag: &str, value: String) -> Result<T, String> {
    serde_json::from_value(Value::String(value.clone()))
        .map_err(|_| format!("Invalid {flag} value: {value:?}."))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn parse_strings(args: &[&str]) -> Result<Command, String> {
        parse(args.iter().map(OsString::from))
    }

    #[test]
    fn brush_cli_begin_requires_an_explicit_target_and_revision() {
        let array = r#"[{"id":"a","frame":0,"layer":"i"},{"id":"b","frame":1,"layer":"i"}]"#;
        let Command::Stream(req) = parse_strings(&["live-stream","--tab-id","t",
            "--expected-revision","0","--brushes",array]).unwrap() else { panic!() };
        assert_eq!(req["brushes"][1]["id"], "b");
        assert!(parse_strings(&["live-stream","--brushes", array]).is_err());
    }

    #[test]
    fn schema_describes_every_cli_command_and_alias_once() {
        let schema = agent_ops::schema_json();
        let entries = schema["cliCommands"].as_array().unwrap();
        let commands: BTreeSet<_> = entries
            .iter()
            .map(|entry| entry.as_str().unwrap().split_whitespace().next().unwrap())
            .collect();
        let expected = BTreeSet::from([
            "new", "import-image", "import-aseprite", "apply-ops", "render-preview",
            "live-status", "live-inspect", "live-preview", "live-compare", "live-open", "live-apply-ops", "live-stream",
            "export", "export-bmfont", "unify-assets", "batch-export", "validate", "inspect",
            "run-macro", "schema",
        ]);
        assert_eq!(commands, expected);
        assert_eq!(entries.len(), expected.len());
    }

    #[test]
    fn cli_parses_target_flags_and_exclusive_saved_profile_selections() {
        let command = parse_strings(&[
            "--cli",
            "export",
            "hero.pxp",
            "--target",
            "godot-spriteframes",
            "--out",
            "test assets",
            "--trim",
            "--dedup",
            "--scale",
            "2",
            "--extrude",
            "1",
            "--pot",
        ])
        .unwrap();
        let Command::Export {
            project,
            selection: ProfileSelection::Temporary(profile),
            ..
        } = command
        else {
            panic!("unexpected CLI command");
        };
        assert_eq!(project, Path::new("hero.pxp"));
        assert_eq!(profile.target, ExportTarget::GodotSpriteframes);
        assert_eq!(profile.output_dir, "test assets");
        assert!(
            profile.packing_options.trim
                && profile.packing_options.dedup
                && profile.packing_options.pot
        );
        assert_eq!(profile.packing_options.scale, 2);
        assert_eq!(profile.packing_options.extrude, 1);
        assert!(parse_strings(&[
            "export",
            "hero.pxp",
            "--all-profiles",
            "--profile",
            "foo"
        ])
        .is_err());
        assert!(parse_strings(&["export", "hero.pxp", "--target", "unity-2d"]).is_err());
        assert!(
            matches!(parse_strings(&["export", "hero.pxp", "--profile", "foo"]).unwrap(),
            Command::Export { selection: ProfileSelection::Named(name), .. } if name == "foo")
        );
    }

    #[test]
    fn embedded_fox_exports_a_complete_godot_asset_set_through_the_cli() {
        let project = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/fox.pxp");
        let out = tempfile::tempdir().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let args = [
            OsString::from("--cli"),
            "export".into(),
            project.into_os_string(),
            "--target".into(),
            "godot-spriteframes".into(),
            "--out".into(),
            out.path().into(),
            "--trim".into(),
            "--dedup".into(),
            "--extrude".into(),
            "1".into(),
        ];
        assert_eq!(
            run(args, &mut stdout, &mut stderr),
            0,
            "{}",
            String::from_utf8_lossy(&stderr)
        );
        let result: Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(result[0]["success"], true);
        let files: BTreeSet<_> = std::fs::read_dir(out.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(
            files,
            ["fox.png", "fox.tres", "fox.meta.json"]
                .into_iter()
                .map(OsString::from)
                .collect()
        );
        let png = image::open(out.path().join("fox.png"))
            .unwrap()
            .into_rgba8();
        assert!(png.pixels().any(|pixel| pixel.0[3] > 0));
        let metadata: Value =
            serde_json::from_slice(&std::fs::read(out.path().join("fox.meta.json")).unwrap())
                .unwrap();
        assert_eq!(metadata["frames"].as_array().unwrap().len(), 6);
        assert_eq!(
            metadata["frames"][0]["sourceSize"],
            serde_json::json!({"w": 48, "h": 48})
        );
        assert!(std::fs::read_to_string(out.path().join("fox.tres"))
            .unwrap()
            .starts_with("[gd_resource type=\"SpriteFrames\" format=3]"));
    }
}
