use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    agent_ops::{format_rgba, nearest_color},
    agent_preview,
    atlas::{parse_color, FrameRenderer, RenderCache},
    exporters::{tilemap::sample_tile, ExportOptions},
    importers::{extension, read_limited},
    project_io::{
        open_project, open_project_with_archive_version, FileResult, ManifestValidationError, ProjectTarget,
        RejectedManifest,
    },
    schema::{
        BoxKind, LayerKind, Pivot, Project, ProjectManifest, Rect, Socket, WorkspaceAssetKind, WorkspaceSyncStatus,
        TILE_INDEX_MASK,
    },
    sync::{
        expected_files, keyed_outputs, max_atlas_memory_with_cache, run_profiles,
        workspace_sync_status_with_cache, OutputClaims,
    },
    workspace_scan::asset_paths,
};

const MAX_FINDINGS: usize = 4096;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Rules {
    pub max_canvas_side: Option<u32>,
    pub max_atlas_memory_kb: Option<u64>,
    pub enforce_palette_only: bool,
    pub required_tags: Vec<String>,
    pub forbid_out_of_bounds_hitbox: bool,
    pub require_fresh_sync: bool,
    pub max_unique_colors: Option<u32>,
    pub max_isolated_pixels: Option<u32>,
    pub pivot_in_bounds: bool,
    pub socket_frame_bounds: bool,
}

fn invalid_budget(rules: &Rules) -> bool {
    rules.max_canvas_side == Some(0)
        || rules.max_atlas_memory_kb == Some(0)
        || rules.max_unique_colors == Some(0)
        || rules.max_isolated_pixels == Some(0)
}

#[tauri::command]
pub(crate) async fn validate_workspace(
    path: String,
    rules: Rules,
) -> Result<Vec<FileFindings>, String> {
    if invalid_budget(&rules) {
        return Err("画布、图集、颜色与孤点预算须大于 0。".into());
    }
    crate::project_io::run_file(move || {
        validate(Path::new(&path), &rules).map_err(|error| error.into())
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFindings {
    pub path: String,
    pub violations: Vec<Value>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub palette_scope: Option<&'static str>,
}

pub fn read_rules(path: &Path) -> FileResult<Rules> {
    let rules: Rules = serde_json::from_slice(&read_limited(path, 1024 * 1024)?)?;
    if invalid_budget(&rules) {
        return Err("画布、图集、颜色与孤点预算须大于 0。".into());
    }
    Ok(rules)
}

pub fn project_paths(path: &Path) -> Result<Vec<PathBuf>, String> {
    if path.is_dir() {
        return Ok(asset_paths(path)?
            .into_iter()
            .filter(|item| item.kind == WorkspaceAssetKind::Pxp)
            .map(|item| item.path)
            .collect());
    }
    if extension(path, crate::schema::PROJECT_EXTENSION) {
        return Ok(vec![path.into()]);
    }
    Err("请选择 .pxp 工程或项目目录。".into())
}

fn socket_frame_issue(id: &str, name: &str, index: Result<usize, &str>, frame_count: usize) -> Value {
    let id: String = id.chars().take(256).collect();
    let name: String = name.chars().take(256).collect();
    let label = if name.is_empty() { &id } else { &name };
    let mut issue = json!({
        "rule":"socketFrameBounds", "socketId":id, "name":name, "frameCount":frame_count
    });
    match index {
        Ok(frame) => {
            issue["frame"] = json!(frame);
            // The webview's JSON parser rounds integers above Number.MAX_SAFE_INTEGER.
            if frame as u64 > (1 << 53) - 1 {
                issue["frameKey"] = json!(frame.to_string());
            }
            issue["message"] = json!(format!("挂点「{label}」的关键帧索引 {frame} 越界，工程共 {frame_count} 帧。"));
        }
        Err(key) => {
            // Retain the exact malformed key as well as any signed numeric location.
            if let Ok(frame) = key.parse::<i64>() && frame < 0 && frame.to_string() == key {
                issue["frame"] = json!(frame);
            }
            let raw: String = key.chars().take(256).collect();
            issue["frameKey"] = json!(raw);
            issue["message"] = json!(format!("挂点「{label}」的关键帧索引 {raw:?} 无效，工程共 {frame_count} 帧。"));
        }
    }
    issue
}

fn check_socket_frames(sockets: &[Socket], frame_count: usize, violations: &mut Vec<Value>) {
    for socket in sockets {
        for (&frame, _) in socket.keyframes.range(frame_count..) {
            // Keep one extra finding to signal truncation. A rejected manifest may
            // repeat very long labels across thousands of out-of-bounds frames.
            if violations.len() > MAX_FINDINGS {
                return;
            }
            violations.push(socket_frame_issue(&socket.id, &socket.name, Ok(frame), frame_count));
        }
    }
}

// Invalid map keys fail before the typed manifest reaches validated_buffers.
// Inspect just the locations in the same JSON, never accepting it as a project.
fn check_rejected_socket_keys(bytes: &[u8], violations: &mut Vec<Value>) {
    use serde::de::{IgnoredAny, MapAccess, Visitor};
    use serde::Deserializer;
    use serde_json::value::RawValue;

    #[derive(Deserialize)]
    struct Header<'a> {
        frames: Vec<IgnoredAny>,
        #[serde(borrow)]
        metadata: Metadata<'a>,
    }
    #[derive(Deserialize)]
    struct Metadata<'a> {
        #[serde(borrow)]
        sockets: Vec<&'a RawValue>,
    }
    #[derive(Deserialize)]
    struct Location<'a> {
        id: String,
        #[serde(default)]
        name: String,
        #[serde(borrow)]
        keyframes: &'a RawValue,
    }
    struct Keys<'a> {
        id: &'a str,
        name: &'a str,
        frames: usize,
        violations: &'a mut Vec<Value>,
    }
    impl<'de> Visitor<'de> for Keys<'_> {
        type Value = ();

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("socket keyframes")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            // Stream the keys instead of building a second map from the rejected file.
            while let Some((key, _)) = map.next_entry::<String, IgnoredAny>()? {
                if self.violations.len() > MAX_FINDINGS {
                    break;
                }
                // Do not turn invalid keys such as "01" or "+1" into frame 1.
                let index = key.parse::<usize>().ok().filter(|n| n.to_string() == key);
                if !index.is_some_and(|n| n < self.frames) {
                    self.violations.push(socket_frame_issue(
                        self.id, self.name, index.ok_or(key.as_str()), self.frames,
                    ));
                }
            }
            Ok(())
        }
    }
    let Ok(header) = serde_json::from_slice::<Header>(bytes) else { return };
    for raw in header.metadata.sockets {
        if violations.len() > MAX_FINDINGS {
            break;
        }
        let Ok(socket) = serde_json::from_str::<Location>(raw.get()) else { continue };
        let keys = Keys { id: &socket.id, name: &socket.name, frames: header.frames.len(), violations };
        let _ = serde_json::Deserializer::from_str(socket.keyframes.get()).deserialize_map(keys);
    }
}

fn read_failure(
    path: String,
    error: &(dyn std::error::Error + 'static),
    rules: &Rules,
) -> FileFindings {
    let mut violations = vec![json!({"rule":"projectRead", "message":error.to_string()})];
    if rules.socket_frame_bounds {
        if let Some(rejected) = error.downcast_ref::<ManifestValidationError>() {
            check_socket_frames(&rejected.sockets, rejected.frame_count, &mut violations);
        } else if let Some(rejected) = error.downcast_ref::<RejectedManifest>() {
            check_rejected_socket_keys(&rejected.bytes, &mut violations);
        }
    }
    let truncated = violations.len() > MAX_FINDINGS;
    violations.truncate(MAX_FINDINGS);
    FileFindings { path, violations, truncated, palette_scope: None }
}

pub fn validate(path: &Path, rules: &Rules) -> Result<Vec<FileFindings>, String> {
    let mut findings = Vec::new();
    for path in project_paths(path)? {
        crate::project_io::operation::checkpoint()?;
        findings.push(match open_project(&path) {
            Ok(project) => check(&project, &path, rules),
            Err(error) => read_failure(path.to_string_lossy().into_owned(), error.as_ref(), rules),
        });
        crate::project_io::operation::checkpoint()?;
    }
    Ok(findings)
}

pub fn validate_and_fix(
    path: &Path,
    rules: &Rules,
) -> Result<(Vec<FileFindings>, Vec<Value>), String> {
    let mut findings = Vec::new();
    let mut applied_fixes = Vec::new();
    let paths = project_paths(path)?;
    // Reserve every profile before the first repair, including already fresh
    // outputs. Keep the version guard and ownership indexes, not decoded images.
    let mut claims = OutputClaims::default();
    let mut plans = HashMap::new();
    if rules.require_fresh_sync && paths.len() > 1 {
        for file in &paths {
            crate::project_io::operation::checkpoint()?;
            let plan = ProjectTarget::open(file).map(|(project, target)| {
                let owners = project.manifest.export_profiles.iter().map(|profile| {
                    let outputs = expected_files(&project, profile, Some(file)).and_then(keyed_outputs);
                    claims.register_keyed(Some(file), profile, outputs)
                }).collect::<Vec<_>>();
                (target, owners)
            }).map_err(|error| read_failure(file.to_string_lossy().into_owned(), error.as_ref(), rules));
            plans.insert(file, plan);
        }
    }
    for file_path in &paths {
        crate::project_io::operation::checkpoint()?;
        let display = file_path.to_string_lossy().into_owned();
        let mut owners = Vec::new();
        let opened = match plans.remove(file_path) {
            Some(Ok((target, ids))) => {
                owners = ids;
                open_project(file_path).and_then(|project| {
                    target.verify()?;
                    Ok((project, target))
                })
            }
            Some(Err(failure)) => {
                findings.push(failure);
                continue;
            }
            None => ProjectTarget::open(file_path),
        };
        let (mut project, target) = match opened {
            Ok(p) => p,
            Err(error) => {
                findings.push(read_failure(display, error.as_ref(), rules));
                continue;
            }
        };
        let initial = check(&project, file_path, rules);
        crate::project_io::operation::checkpoint()?;
        let mut actions = Vec::new();
        // Scan the sources, not just the first page of findings. Do not touch the file
        // or claim an action when all affected pixels are protected or unsupported.
        let check_sources = rules.enforce_palette_only && (initial.truncated
            || initial.violations.iter().any(|issue| issue["rule"] == "enforcePaletteOnly" && issue.get("fixBlocked").is_none()));
        if check_sources && quantize_raster_violations(&mut project) {
            actions.push("quantizeToPalette");
        }
        if rules.forbid_out_of_bounds_hitbox {
            let (w, h) = (project.manifest.width, project.manifest.height);
            let mut clamped_any = false;
            for b in &mut project.manifest.metadata.boxes {
                if !matches!(b.kind, BoxKind::Hitbox | BoxKind::Hurtbox) {
                    continue;
                }
                if let Some(rect) = repaired_hitbox(b.rect, w, h) {
                    b.rect = rect;
                    clamped_any = true;
                }
            }
            if clamped_any {
                actions.push("clampOutOfBoundsHitboxes");
            }
        }
        if rules.pivot_in_bounds {
            let mut clamped_pivot = clamp_pivot(
                &mut project.manifest.metadata.pivot,
                project.manifest.width,
                project.manifest.height,
            );
            for pivot in project.manifest.metadata.frame_pivots.values_mut() {
                clamped_pivot |= clamp_pivot(pivot, project.manifest.width, project.manifest.height);
            }
            if clamped_pivot {
                actions.push("clampPivot");
            }
        }
        let needs_sync = initial
            .violations
            .iter()
            .any(|v| v["rule"] == "requireFreshSync")
            || (!actions.is_empty() && rules.require_fresh_sync);
        if actions.is_empty() && !needs_sync {
            findings.push(initial);
            continue;
        }
        crate::project_io::operation::checkpoint()?;
        let saved = if actions.is_empty() { target.verify() } else { target.write(&project) };
        if let Err(error) = saved {
            let mut failed = initial;
            failed.violations.push(json!({"rule":"projectWrite", "message": error.to_string()}));
            findings.push(failed);
            continue;
        }
        let mut sync_errors = Vec::new();
        if needs_sync && !project.manifest.export_profiles.is_empty() {
            let profiles = &project.manifest.export_profiles;
            let ready = profiles.iter().enumerate().filter_map(|(index, profile)| {
                if let Some(error) = owners.get(index).and_then(|id| claims.errors.get(id)) {
                    sync_errors.push(error.to_string());
                    None
                } else {
                    Some(profile)
                }
            });
            let results = run_profiles(&project, ready, Some(file_path), &ExportOptions::default());
            if results.len() == profiles.len() && results.iter().all(|r| r.success) {
                actions.push("syncAllProfiles");
            } else {
                sync_errors.extend(results.into_iter().filter_map(|row| row.error));
            }
        }
        if !actions.is_empty() {
            applied_fixes.push(json!({"path": display, "actions": actions}));
        }
        let mut report = check(&project, file_path, rules);
        if !sync_errors.is_empty() {
            let message = sync_errors.join("\n");
            if let Some(issue) = report.violations.iter_mut().find(|v| v["rule"] == "requireFreshSync") {
                issue["message"] = json!(message);
            } else if report.violations.len() < MAX_FINDINGS {
                report.violations.push(json!({"rule":"requireFreshSync", "message":message}));
            } else {
                report.truncated = true;
            }
        }
        findings.push(report);
    }
    Ok((findings, applied_fixes))
}

pub(crate) fn inspect_file(
    path: &Path,
    deep: bool,
    ascii_frame: Option<usize>,
    region: Option<&agent_preview::PixelRegion>,
) -> FileResult<Value> {
    let (project, version) = open_project_with_archive_version(path)?;
    inspect(&project, Some(path), version, deep, ascii_frame, region)
}

// A live document can have a path but contain unsaved changes. Its required
// format still comes from its current features, never from an older file.
pub fn inspect_project<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: Option<&Path>,
    deep: bool,
    ascii_frame: Option<usize>,
    region: Option<&agent_preview::PixelRegion>,
) -> FileResult<Value> {
    inspect(project, path, None, deep, ascii_frame, region)
}

fn inspect<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: Option<&Path>,
    archive_version: Option<u32>,
    deep: bool,
    ascii_frame: Option<usize>,
    region: Option<&agent_preview::PixelRegion>,
) -> FileResult<Value> {
    let manifest = &project.manifest;
    let layout = manifest.validated_buffers()?;
    let memory_bytes = layout.byte_len();
    let mut base = json!({
        "path": path.map(Path::to_string_lossy), "version": archive_version.unwrap_or_else(|| manifest.archive_version()), "name": manifest.name,
        "activeFrame":manifest.active_frame, "activeLayer":manifest.active_layer,
        "activeLayerId":manifest.layers.get(manifest.active_layer).map(|l| &l.id),
        "palette":manifest.palette, "pivot":manifest.metadata.pivot,
        "framePivots": manifest.metadata.frame_pivots,
        "width":manifest.width, "height":manifest.height, "fps": manifest.fps,
        "frames":manifest.frames.iter().map(|frame| json!({"id":frame.id,"durationMs":frame.duration_ms,"celCount":frame.cels.len()})).collect::<Vec<_>>(),
        "frameCount":manifest.frames.len(),
        "layers":manifest.layers.iter().map(|layer| json!({"id":layer.id,"name":layer.name,"kind":layer.kind,"parentId":layer.parent_id,"visible":layer.visible,"locked":layer.locked,"alphaLock":layer.alpha_lock,"opacity":layer.opacity,"blendMode":layer.blend_mode})).collect::<Vec<_>>(),
        "tags":manifest.tags, "exportProfiles":manifest.export_profiles,
        "memory": {"totalBytes":memory_bytes,"celBytes":layout.cels.values().map(|(size,_)| size.bytes()).sum::<usize>(),
            "tilemapBytes":layout.tilemaps.values().map(|tilemap| tilemap.size.bytes()).sum::<usize>(),
            "tilePixelBytes":layout.tile_pixels.values().map(|size|size.bytes()).sum::<usize>()},
    });
    // Channel names are editable and localized. Expose the actual binding so
    // a live or offline agent can target a channel even when it is hidden.
    if let Some(material) = &manifest.material3d {
        base["material3d"] = serde_json::to_value(material)?;
    }
    if let Some(region) = region {
        base["region"] = agent_preview::read_region(project, region)?;
    }
    if deep || ascii_frame.is_some() {
        let extra = agent_preview::inspect_deep(project, ascii_frame)?;
        if let (Some(dst), Some(src)) = (base.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                if k == "asciiDump" && v.is_null() {
                    continue;
                }
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    Ok(base)
}

fn check(project: &Project, path: &Path, rules: &Rules) -> FileFindings {
    let manifest = &project.manifest;
    let mut violations = Vec::new();
    let render_cache = RenderCache::default();
    let (width, height) = (manifest.width, manifest.height);
    if let Some(limit) = rules
        .max_canvas_side
        .filter(|&limit| width.max(height) > limit)
    {
        violations.push(json!({"rule":"maxCanvasSide","message":"画布边长超过预算。","limit":limit,"width":width,"height":height}));
    }
    if let Some(limit) = rules.max_atlas_memory_kb {
        match max_atlas_memory_with_cache(project, &render_cache) {
            Ok(bytes) if bytes > limit.saturating_mul(1024) => violations.push(json!({"rule":"maxAtlasMemoryKb","message":"图集的解码内存超过预算。","limitKb":limit,"actualBytes":bytes})),
            Err(error) => violations.push(json!({"rule":"maxAtlasMemoryKb","message":error,"limitKb":limit})),
            _ => {}
        }
    }
    let tags: HashSet<_> = manifest.tags.iter().map(|tag| tag.name.as_str()).collect();
    let max_frame = manifest.frames.len().saturating_sub(1);
    for name in &rules.required_tags {
        let name = name.trim();
        if !name.is_empty() && !tags.contains(name) {
            violations.push(json!({
                "rule":"requiredTags",
                "message":"缺少必需的动画标签。",
                "tag":name,
                "suggestedOp":{"op":"setTags","tags":[{"name":name,"from":0,"to":max_frame}]}
            }));
        }
    }
    if rules.forbid_out_of_bounds_hitbox {
        for hitbox in &manifest.metadata.boxes {
            if matches!(hitbox.kind, BoxKind::Hitbox | BoxKind::Hurtbox)
                && let Some(rect) = repaired_hitbox(hitbox.rect, width, height)
            {
                violations.push(json!({
                    "rule":"forbidOutOfBoundsHitbox",
                    "message":"判定框超出画布范围。",
                    "hitboxId":hitbox.id,"name":hitbox.name,"fromFrame":hitbox.from_frame,"toFrame":hitbox.to_frame,"frame":hitbox.from_frame,"rect":hitbox.rect,
                    "suggestedOp":{"op":"upsertBox","id":hitbox.id,"kind":hitbox.kind,"name":hitbox.name,"fromFrame":hitbox.from_frame,"toFrame":hitbox.to_frame,"rect":rect,"props":hitbox.props}
                }));
            }
        }
    }
    if rules.pivot_in_bounds {
        let mut report = |pivot: &Pivot, frame: Option<usize>| {
            if pivot_in_range(pivot, width, height) {
                return;
            }
            let clamped = clamped_pivot(pivot, width, height);
            let mut issue = json!({
                "rule":"pivotInBounds",
                "message":"锚点超出画布范围。",
                "pivot":pivot,
                "suggestedOp":{"op":"setPivot","x":clamped.x,"y":clamped.y,"normalized":clamped.normalized}
            });
            if let Some(frame) = frame {
                issue["frame"] = json!(frame);
                issue["suggestedOp"]["frame"] = json!(frame);
            }
            violations.push(issue);
        };
        report(&manifest.metadata.pivot, None);
        for (&frame, pivot) in &manifest.metadata.frame_pivots {
            report(pivot, Some(frame));
        }
    }
    if rules.socket_frame_bounds {
        check_socket_frames(&manifest.metadata.sockets, manifest.frames.len(), &mut violations);
    }
    if rules.max_unique_colors.is_some() || rules.max_isolated_pixels.is_some() {
        let renderer = FrameRenderer::new(project, None, None).with_cache(&render_cache);
        for (index, frame) in manifest.frames.iter().enumerate() {
            if crate::project_io::operation::stopped() { break; }
            let image = match renderer.diffuse(index) {
                Ok(image) => image,
                Err(error) => {
                    violations.push(json!({
                        "rule":"frameDiagnostics","message":error.to_string(),"frame":index
                    }));
                    break;
                }
            };
            if let Some(limit) = rules.max_unique_colors {
                let mut colors = HashSet::new();
                for (i, px) in image.as_raw().chunks_exact(4).enumerate() {
                    if i & 16383 == 0 && crate::project_io::operation::stopped() { break; }
                    if px[3] != 0 {
                        colors.insert([px[0], px[1], px[2], px[3]]);
                    }
                }
                if colors.len() > limit as usize {
                    violations.push(json!({
                        "rule":"maxUniqueColors",
                        "message":format!("合成帧可见颜色数超过 {limit} 色预算。"),
                        "frame":index,"frameId":frame.id,"limit":limit,"actual":colors.len(),
                        "suggestedAction":"reduceColors"
                    }));
                }
            }
            if let Some(limit) = rules.max_isolated_pixels {
                let (_, isolated) = agent_preview::count_isolation(&image);
                if isolated > limit as usize {
                    violations.push(json!({
                        "rule":"maxIsolatedPixels",
                        "message":format!("合成帧八邻孤点超过 {limit} 个上限。"),
                        "frame":index,"frameId":frame.id,"limit":limit,"actual":isolated,
                        "suggestedAction":"cleanup"
                    }));
                }
            }
        }
    }
    if rules.require_fresh_sync {
        let modified = fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .unwrap_or(SystemTime::now());
        let status = workspace_sync_status_with_cache(project, path, modified, &render_cache);
        if status != WorkspaceSyncStatus::Synced {
            violations.push(json!({
                "rule":"requireFreshSync",
                "message":"工程输出缺失、未配置或早于源文件。",
                "syncStatus":status,
                "suggestedAction":"batch-export"
            }));
        }
    }
    let truncated = violations.len() > MAX_FINDINGS
        || (rules.enforce_palette_only && !check_palette(project, &mut violations));
    violations.truncate(MAX_FINDINGS);
    FileFindings {
        path: path.to_string_lossy().into_owned(),
        violations,
        truncated,
        palette_scope: rules.enforce_palette_only.then_some("allFrameSources"),
    }
}

// Boxes use continuous coordinates. A valid subpixel extent must survive both
// a clean --fix and a correction on the other axis.
fn repaired_hitbox(rect: Rect, width: u32, height: u32) -> Option<Rect> {
    let fit = |start: f64, size: f64, limit: u32| {
        let limit = f64::from(limit);
        if start >= 0.0 && size > 0.0 && start + size <= limit {
            return (start, size);
        }
        let start = start.clamp(0.0, (limit - 1.0).max(0.0));
        let size = if size > 0.0 { size } else { 1.0 };
        (start, size.min(limit - start))
    };
    let (x, w) = fit(rect.x, rect.w, width);
    let (y, h) = fit(rect.y, rect.h, height);
    let fixed = Rect { x, y, w, h };
    (fixed != rect).then_some(fixed)
}

fn pivot_in_range(pivot: &Pivot, width: u32, height: u32) -> bool {
    if pivot.normalized {
        (0.0..=1.0).contains(&pivot.x) && (0.0..=1.0).contains(&pivot.y)
    } else {
        pivot.x >= 0.0
            && pivot.y >= 0.0
            && pivot.x <= f64::from(width)
            && pivot.y <= f64::from(height)
    }
}

fn clamped_pivot(pivot: &Pivot, width: u32, height: u32) -> Pivot {
    let (mut x, mut y) = (pivot.x, pivot.y);
    if !x.is_finite() {
        x = 0.0;
    }
    if !y.is_finite() {
        y = 0.0;
    }
    let (max_x, max_y) = if pivot.normalized {
        (1.0, 1.0)
    } else {
        (f64::from(width), f64::from(height))
    };
    Pivot { x: x.clamp(0.0, max_x), y: y.clamp(0.0, max_y), normalized: pivot.normalized }
}

fn clamp_pivot(pivot: &mut Pivot, width: u32, height: u32) -> bool {
    if pivot_in_range(pivot, width, height) {
        return false;
    }
    *pivot = clamped_pivot(pivot, width, height);
    true
}

// A write to a linked cel would also edit its locked references, including locked groups.
fn locked_raster_cels(manifest: &ProjectManifest) -> HashSet<&str> {
    let mut protected: HashSet<_> = manifest.auxiliary_cel_ids().collect();
    for layer in manifest.layers.iter().filter(|l| l.kind == LayerKind::Raster) {
        if manifest.layer_locked(layer) {
            protected.extend(
                manifest.frames.iter().filter_map(|f| f.cels.get(&layer.id).map(String::as_str)),
            );
        }
    }
    protected
}

struct SourcePalette {
    allowed: HashSet<[u8; 4]>,
    by_alpha: HashMap<u8, Vec<[u8; 4]>>,
}

impl SourcePalette {
    fn new(manifest: &ProjectManifest) -> Self {
        let mut allowed = HashSet::new();
        let mut by_alpha = HashMap::<u8, Vec<[u8; 4]>>::new();
        for rgba in manifest.palette.iter().filter_map(|hex| parse_color(hex).ok()) {
            if rgba[3] != 0 && allowed.insert(rgba) {
                by_alpha.entry(rgba[3]).or_default().push(rgba);
            }
        }
        Self { allowed, by_alpha }
    }

    // Preserving alpha only fixes a strict RGBA violation if the chosen slot has that alpha.
    fn replacement(&self, [r, g, b, a]: [u8; 4]) -> Option<[u8; 4]> {
        self.by_alpha.get(&a).map(|colors| nearest_color([r, g, b], colors))
    }
}

fn quantize_raster_violations(project: &mut Project) -> bool {
    let manifest = &project.manifest;
    let palette = SourcePalette::new(manifest);
    if palette.allowed.is_empty() {
        return false;
    }
    let mut seen = locked_raster_cels(manifest);
    let mut cache: HashMap<[u8; 4], Option<[u8; 4]>> = HashMap::new();
    let mut changed = false;
    for layer in manifest.layers.iter().filter(|l| l.kind == LayerKind::Raster) {
        for id in manifest.frames.iter().filter_map(|f| f.cels.get(&layer.id)) {
            if !seen.insert(id) {
                continue;
            }
            let Some(pixels) = project.cel_store.get_mut(id) else { continue };
            for (index, pixel) in pixels.chunks_exact_mut(4).enumerate() {
                if index & 16383 == 0 && crate::project_io::operation::stopped() { return false; }
                let color = [pixel[0], pixel[1], pixel[2], pixel[3]];
                if color[3] == 0 || palette.allowed.contains(&color) {
                    continue;
                }
                let replacement = *cache
                    .entry(color)
                    .or_insert_with(|| palette.replacement(color));
                if let Some(next) = replacement {
                    pixel.copy_from_slice(&next);
                    changed = true;
                }
            }
        }
    }
    changed
}

fn check_palette(project: &Project, violations: &mut Vec<Value>) -> bool {
    let manifest = &project.manifest;
    let palette = SourcePalette::new(manifest);
    let locked = locked_raster_cels(manifest);
    let mut tile_cache = HashMap::new();
    let mut clean_cels: HashSet<&str> = HashSet::new();
    let mut replacements: HashMap<[u8; 4], Option<[u8; 4]>> = HashMap::new();
    for (index, frame) in manifest.frames.iter().enumerate() {
        for layer in &manifest.layers {
            let Some(id) = frame.cels.get(&layer.id) else {
                continue;
            };
            let mut record_violation = |x, y, color: [u8; 4], tile: Option<u32>| {
                if violations.len() >= MAX_FINDINGS {
                    return false;
                }
                let mut issue = json!({
                    "rule":"enforcePaletteOnly","message":"像素不在工程调色板内。","frame":index,"frameId":frame.id,
                    "layerId":layer.id,"layer":layer.name,"x":x,"y":y,
                    "color":format!("#{:02x}{:02x}{:02x}{:02x}", color[0], color[1], color[2], color[3])
                });
                if let Some(tile_index) = tile {
                    issue["tilesetId"] = json!(layer.tileset_id);
                    issue["tileIndex"] = json!(tile_index);
                    issue["fixBlocked"] = json!("tileSource");
                    issue["message"] = json!("瓦片源色不在主色板内。请编辑对应瓦片或补色，自动修复不会改写共享瓦片。");
                } else if locked.contains(id.as_str()) {
                    issue["fixBlocked"] = json!("locked");
                    issue["message"] = json!("色板外像素被锁定图层、材质或笔刷引用，无法自动修复。");
                } else if let Some(next) = *replacements
                    .entry(color)
                    .or_insert_with(|| palette.replacement(color))
                {
                    // A scoped remap changes just this RGBA, including when other colors
                    // in the same cel have no safe alpha-preserving replacement.
                    issue["suggestedOp"] = json!({"op":"remapPalette","frame":index,"layer":layer.id,
                        "mapping":{(format_rgba(color)):format_rgba(next)}});
                } else {
                    issue["fixBlocked"] = json!("missingAlpha");
                    issue["message"] = json!("主色板没有相同透明度的色块，无法保留透明度并自动修复。");
                }
                violations.push(issue);
                true
            };
            match layer.kind {
                LayerKind::Raster => {
                    if clean_cels.contains(id.as_str()) {
                        continue;
                    }
                    let mut had_violation = false;
                    for (offset, pixel) in project.cel_store[id].chunks_exact(4).enumerate() {
                        if offset & 16383 == 0 && crate::project_io::operation::stopped() { return false; }
                        let color = [pixel[0], pixel[1], pixel[2], pixel[3]];
                        if color[3] == 0 || palette.allowed.contains(&color) {
                            continue;
                        }
                        had_violation = true;
                        let (x, y) = (
                            offset as u32 % manifest.width,
                            offset as u32 / manifest.width,
                        );
                        if !record_violation(x, y, color, None) {
                            return false;
                        }
                    }
                    if !had_violation {
                        clean_cels.insert(id.as_str());
                    }
                }
                LayerKind::Tilemap => {
                    let Some(set) = manifest
                        .tilesets
                        .iter()
                        .find(|set| Some(set.id.as_str()) == layer.tileset_id.as_deref())
                    else {
                        continue;
                    };
                    let tiles = tile_cache.entry(&set.id).or_insert_with(|| {
                        set.tiles.iter().filter_map(|tile| {
                            let bytes = project.tile_pixel_store.get(&tile.cel_id)?;
                            bytes.chunks_exact(4)
                                .any(|pixel| pixel[3] != 0 && !palette.allowed.contains(pixel))
                                .then_some((tile.index, bytes))
                        }).collect::<HashMap<_, _>>()
                    });
                    if tiles.is_empty() {
                        continue;
                    }
                    let cols = manifest.width.div_ceil(set.tile_w);
                    for (offset, &raw) in project.tilemap_store[id].iter().enumerate() {
                        let Some(tile) = tiles.get(&(raw & TILE_INDEX_MASK)) else {
                            continue;
                        };
                        let (left, top) = (
                            offset as u32 % cols * set.tile_w,
                            offset as u32 / cols * set.tile_h,
                        );
                        for y in 0..set.tile_h.min(manifest.height - top) {
                            if crate::project_io::operation::stopped() { return false; }
                            for x in 0..set.tile_w.min(manifest.width - left) {
                                let color = sample_tile(tile, set.tile_w, set.tile_h, raw, x, y).0;
                                if color[3] == 0 || palette.allowed.contains(&color) {
                                    continue;
                                }
                                if !record_violation(left + x, top + y, color, Some(raw & TILE_INDEX_MASK)) {
                                    return false;
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_io::write_project;
    use crate::schema::{Layer, PaletteVariant};

    fn palette_rules() -> Rules {
        Rules { enforce_palette_only: true, ..Rules::default() }
    }

    #[test]
    fn rejected_keyframes_report_every_socket_location_without_fixing_the_project() {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys.pxp");
        let source = crate::agent_ops::create_project(serde_json::from_value(json!({
            "width": 2, "height": 2, "frames": 4
        })).unwrap()).unwrap();
        let mut manifest = serde_json::to_value(&source.manifest).unwrap();
        let pose = json!({"x":1, "y":1, "angle":0});
        manifest["metadata"]["sockets"] = json!([
            {"id":"hand", "name":"手", "keyframes":{"-1":pose, "3":pose, "4":pose}},
            {"id":"foot", "name":"脚", "keyframes":{"bad":pose, "4.5":pose, "18446744073709551616":pose, "8":pose}}
        ]);
        let mut zip = ZipWriter::new(fs::File::create(&path).unwrap());
        let options = SimpleFileOptions::default();
        zip.start_file("project.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap()).unwrap();
        for (id, bytes) in &source.cel_store {
            zip.start_file(format!("cels/{id}.rgba"), options).unwrap();
            zip.write_all(bytes).unwrap();
        }
        drop(zip.finish().unwrap());
        let original = fs::read(&path).unwrap();
        let modified = path.metadata().unwrap().modified().unwrap();
        assert!(open_project(&path).is_err());
        assert_eq!(validate(&path, &Rules::default()).unwrap()[0].violations.len(), 1);
        let rules = Rules { socket_frame_bounds: true, ..Rules::default() };
        let (report, fixes) = validate_and_fix(&path, &rules).unwrap();
        assert!(fixes.is_empty());
        let issues = &report[0].violations;
        assert_eq!(issues, &validate(dir.path(), &rules).unwrap()[0].violations);
        assert_eq!(issues.len(), 7);
        assert_eq!(issues[0]["rule"], "projectRead");
        assert!(issues[1..].iter().all(|v| v["frameCount"] == 4 && v["rule"] == "socketFrameBounds"));
        for index in [-1, 4] {
            assert!(issues.iter().any(|v| v["socketId"] == "hand" && v["frame"] == index));
        }
        for key in ["bad", "4.5", "18446744073709551616"] {
            assert!(issues.iter().any(|v| v["socketId"] == "foot" && v["frameKey"] == key));
        }
        assert!(issues.iter().any(|v| v["socketId"] == "foot" && v["frame"] == 8));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(path.metadata().unwrap().modified().unwrap(), modified);
    }

    #[test]
    fn inspect_distinguishes_archive_version_from_live_required_format() {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("inspection.pxp");
        let mut source = crate::agent_ops::create_project(serde_json::from_value(json!({
            "width": 2, "height": 2
        })).unwrap()).unwrap();
        for (disk, invert, required) in [(1, true, 2), (2, false, 1)] {
            // Include both a pre-migration v1 and a v2 without extended fields.
            // The regular archive writer would choose the minimum format.
            source.manifest.version = disk;
            source.manifest.material_maps.as_mut().unwrap().normal_invert_y = invert;
            let mut zip = ZipWriter::new(fs::File::create(&path).unwrap());
            let options = SimpleFileOptions::default();
            zip.start_file("project.json", options).unwrap();
            zip.write_all(&serde_json::to_vec(&source.manifest).unwrap()).unwrap();
            for (id, bytes) in &source.cel_store {
                zip.start_file(format!("cels/{id}.rgba"), options).unwrap();
                zip.write_all(bytes).unwrap();
            }
            drop(zip.finish().unwrap());
            let live = open_project(&path).unwrap();
            assert_eq!(live.manifest.version, crate::schema::PROJECT_VERSION);
            assert_eq!(inspect_file(&path, false, None, None).unwrap()["version"], disk);
            assert_eq!(inspect_project(&live, Some(&path), false, None, None).unwrap()["version"], required);
            assert_eq!(inspect_project(&live, None, false, None, None).unwrap()["version"], required);
            let output = if disk < required {
                assert_eq!(write_project(&path, &live).unwrap_err().code(), "CONFLICT");
                assert_eq!(inspect_file(&path, false, None, None).unwrap()["version"], disk);
                dir.path().join("upgraded.pxp")
            } else {
                path.clone()
            };
            write_project(&output, &live).unwrap();
            assert_eq!(inspect_file(&output, true, None, None).unwrap()["version"], required);
        }
    }

    #[test]
    fn tidewatch_tile_only_violation_matches_editor_cli_and_mcp_without_an_empty_fix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("harbor.pxp");
        let rules = dir.path().join("rules.json");
        fs::write(&rules, br#"{"enforcePaletteOnly":true}"#).unwrap();
        let mut project = crate::project_io::read_project(std::io::Cursor::new(
            include_bytes!("../assets/harbor.pxp"),
        )).unwrap();
        assert!(check(&project, &path, &palette_rules()).violations.is_empty());
        project.manifest.palette.retain(|color| color != "#21405a");
        let deep = agent_preview::inspect_deep(&project, None).unwrap();
        assert_eq!(deep["frameDiagnosticScope"], "visibleComposite");
        assert_eq!(deep["frameDiagnostics"][0]["offPalettePixels"], 1244);
        write_project(&path, &project).unwrap();
        let bytes = fs::read(&path).unwrap();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let native = serde_json::to_value(validate(&path, &palette_rules()).unwrap()).unwrap();
        assert_eq!(native[0]["truncated"], true);
        assert_eq!(native[0]["paletteScope"], "allFrameSources");
        let issues = native[0]["violations"].as_array().unwrap();
        assert_eq!(issues.len(), MAX_FINDINGS);
        for (n, x, y, tile) in [(0, 0, 80, 3), (255, 17, 81, 4)] {
            assert_eq!(issues[n]["frame"], 0);
            assert_eq!(issues[n]["layer"], "潮汐瓦片");
            assert_eq!(issues[n]["tilesetId"], "ocean");
            assert_eq!(issues[n]["color"], "#21405aff");
            assert_eq!(issues[n]["x"], x);
            assert_eq!(issues[n]["y"], y);
            assert_eq!(issues[n]["tileIndex"], tile);
            assert_eq!(issues[n]["fixBlocked"], "tileSource");
            assert!(issues[n].get("suggestedOp").is_none());
        }
        let mut out = Vec::new();
        let args = ["--cli".into(), "validate".into(), path.clone().into_os_string(),
            "--rules".into(), rules.into_os_string(), "--fix".into()];
        assert_eq!(crate::cli::run(args, &mut out, &mut Vec::new()), 1);
        let cli: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(cli["success"], false);
        assert_eq!(cli["fixes"], json!([]));
        assert!(cli["projects"] == native);

        let reply = crate::mcp::handle_jsonrpc_message(&json!({
            "jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"pixelpen_validate","arguments":{
                "path":path,"rules":{"enforcePaletteOnly":true},"autoFix":true
            }}
        })).unwrap();
        let mcp: Value = serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(mcp["ok"], false);
        assert_eq!(mcp["fixes"], json!([]));
        assert!(mcp["projects"] == native);
        assert!(fs::read(&path).unwrap() == bytes);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
    }

    #[test]
    fn hidden_sources_use_the_base_palette_and_only_same_alpha_repairs_reach_disk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hidden.pxp");
        let mut project = crate::agent_ops::create_project(serde_json::from_value(json!({
            "width":3, "height":1, "palette":["#ff0000", "#00004480"]
        })).unwrap()).unwrap();
        project.manifest.layers[0].visible = false;
        project.manifest.palette_variants.push(PaletteVariant {
            id: "night".into(), name: "Night".into(), colors: vec!["#0000ff".into(), "#abcdef80".into()],
        });
        let id = project.manifest.frames[0].cels["layer-1"].clone();
        project.cel_store.insert(id.clone(), vec![0,0,255,255, 255,0,0,128, 0,2,0,1]);
        let deep = agent_preview::inspect_deep(&project, None).unwrap();
        assert_eq!(deep["frameDiagnostics"][0]["opaquePixels"], 0);
        let issues = check(&project, &path, &palette_rules()).violations;
        assert_eq!(issues.len(), 3);
        assert_eq!(issues[0]["suggestedOp"]["mapping"]["#0000ff"], "#ff0000");
        assert_eq!(issues[1]["suggestedOp"]["mapping"]["#ff000080"], "#00004480");
        assert_eq!(issues[2]["fixBlocked"], "missingAlpha");
        write_project(&path, &project).unwrap();
        let (report, fixes) = validate_and_fix(&path, &palette_rules()).unwrap();
        assert_eq!(fixes[0]["actions"], json!(["quantizeToPalette"]));
        assert_eq!(report[0].violations.len(), 1);
        assert_eq!(report[0].violations[0]["x"], 2);
        let saved = open_project(&path).unwrap();
        assert_eq!(saved.cel_store[&id], [255,0,0,255, 0,0,68,128, 0,2,0,1]);
        assert_eq!(saved.manifest.palette_variants, project.manifest.palette_variants);
        assert!(validate_and_fix(&path, &palette_rules()).unwrap().1.is_empty());

        project.manifest.layers.push(Layer {
            id: "locked".into(), locked: true, ..Layer::default()
        });
        project.manifest.frames[0].cels.insert("locked".into(), id);
        assert!(!quantize_raster_violations(&mut project));
        assert!(check(&project, &path, &palette_rules()).violations.iter()
            .all(|issue| issue["fixBlocked"] == "locked" && issue.get("suggestedOp").is_none()));
        project.manifest.palette = vec!["#ffffffff00".into(), "#00000000".into()];
        assert!(!quantize_raster_violations(&mut project));
    }

    #[test]
    fn one_exact_palette_violation_and_one_missing_tag() {
        let mut project = crate::exporters::test_support::project();
        project.manifest.width = 2;
        project.manifest.height = 1;
        project.manifest.layers.truncate(1);
        project.manifest.layers[0] = Layer {
            id: "art".into(),
            name: "Art".into(),
            visible: true,
            opacity: 100,
            ..Layer::default()
        };
        project.manifest.frames.truncate(1);
        project.manifest.frames[0].cels = [("art".into(), "pixels".into())].into();
        project
            .cel_store
            .insert("pixels".into(), vec![0, 123, 0, 255, 255, 0, 0, 128]);
        project.manifest.palette = vec!["#007b00".into()];
        project.manifest.tags.clear();
        let rules = Rules {
            enforce_palette_only: true,
            required_tags: vec!["walk".into()],
            ..Rules::default()
        };
        let findings = check(&project, Path::new("asset.pxp"), &rules).violations;
        assert_eq!(findings.len(), 2);
        assert_eq!(findings[0]["tag"], "walk");
        assert_eq!(findings[1]["rule"], "enforcePaletteOnly");
        assert_eq!(findings[1]["frame"], 0);
        assert_eq!(findings[1]["layerId"], "art");
        assert_eq!(findings[1]["x"], 1);
        assert_eq!(findings[1]["y"], 0);
        assert_eq!(findings[1]["color"], "#ff000080");
    }

    #[test]
    fn color_budget_isolation_pivot_and_socket_rules_report_and_clamp() {
        use crate::schema::{Socket, SocketKeyframe};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("budget.pxp");
        let mut project = crate::agent_ops::create_project(serde_json::from_value(json!({
            "width": 4, "height": 4, "palette": ["#ff0000", "#00ff00", "#0000ff", "#ffffff"]
        })).unwrap()).unwrap();
        let cel = project.manifest.frames[0].cels["layer-1"].clone();
        let pixels = project.cel_store.get_mut(&cel).unwrap();
        let mut put = |x: usize, y: usize, color: [u8; 4]| {
            let offset = (y * 4 + x) * 4;
            pixels[offset..offset + 4].copy_from_slice(&color);
        };
        put(0, 3, [255, 0, 0, 255]);
        put(3, 3, [0, 0, 255, 255]);
        put(1, 1, [255, 255, 255, 255]);
        put(2, 1, [255, 255, 255, 255]);
        project.manifest.metadata.pivot = Pivot { x: 9.0, y: -1.0, normalized: false };
        project.manifest.metadata.frame_pivots.insert(0, Pivot { x: 1.5, y: 0.5, normalized: true });
        project.manifest.metadata.sockets.push(Socket {
            id: "hand".into(),
            name: "Hand".into(),
            keyframes: [
                (0, SocketKeyframe { x: 1.0, y: 1.0, angle: 0.0 }),
                (4, SocketKeyframe { x: 1.0, y: 1.0, angle: 0.0 }),
            ]
            .into_iter()
            .collect(),
        });
        let rules = Rules {
            max_unique_colors: Some(2),
            max_isolated_pixels: Some(1),
            pivot_in_bounds: true,
            socket_frame_bounds: true,
            ..Rules::default()
        };
        let findings = check(&project, &path, &rules).violations;
        let by_rule = |rule: &str| -> Vec<&Value> {
            findings.iter().filter(|issue| issue["rule"] == rule).collect()
        };
        assert_eq!(findings.len(), 5, "{findings:?}");
        let colors = by_rule("maxUniqueColors");
        assert_eq!(colors.len(), 1);
        assert_eq!((colors[0]["actual"].as_u64(), colors[0]["limit"].as_u64()), (Some(3), Some(2)));
        assert_eq!(colors[0]["frameId"], project.manifest.frames[0].id);
        let isolated = by_rule("maxIsolatedPixels");
        assert_eq!(isolated.len(), 1);
        assert_eq!((isolated[0]["actual"].as_u64(), isolated[0]["limit"].as_u64()), (Some(2), Some(1)));
        let pivots = by_rule("pivotInBounds");
        assert_eq!(pivots.len(), 2);
        assert_eq!(pivots[0]["suggestedOp"], json!({"op":"setPivot","x":4.0,"y":0.0,"normalized":false}));
        assert_eq!(pivots[1]["frame"], 0);
        assert_eq!(pivots[1]["suggestedOp"], json!({"op":"setPivot","x":1.0,"y":0.5,"normalized":true,"frame":0}));
        let sockets = by_rule("socketFrameBounds");
        assert_eq!(sockets.len(), 1);
        assert_eq!((sockets[0]["socketId"].as_str(), sockets[0]["frame"].as_u64()), (Some("hand"), Some(4)));

        // Serialization rejects out-of-range keyframes, so persist only the pivot problems.
        project.manifest.metadata.sockets.clear();
        write_project(&path, &project).unwrap();
        let (report, fixes) =
            validate_and_fix(&path, &Rules { pivot_in_bounds: true, ..Rules::default() }).unwrap();
        assert_eq!(fixes, vec![json!({"path": path.to_string_lossy(), "actions": ["clampPivot"]})]);
        assert!(report[0].violations.is_empty());
        let saved = open_project(&path).unwrap();
        assert_eq!(saved.manifest.metadata.pivot, Pivot { x: 4.0, y: 0.0, normalized: false });
        assert_eq!(saved.manifest.metadata.frame_pivots[&0], Pivot { x: 1.0, y: 0.5, normalized: true });
        assert!(check(&saved, &path, &Rules { pivot_in_bounds: true, ..Rules::default() }).violations.is_empty());
    }
}
