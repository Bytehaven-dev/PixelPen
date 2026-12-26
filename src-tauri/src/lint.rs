use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    agent_ops::{self, AgentOp},
    agent_preview,
    atlas::parse_color,
    exporters::{tilemap::sample_tile, ExportOptions},
    importers::{extension, read_limited},
    project_io::{open_project, write_project, FileResult},
    schema::{
        BoxKind, LayerKind, Project, WorkspaceAssetKind, WorkspaceSyncStatus, TILE_INDEX_MASK,
    },
    sync::{max_atlas_memory, run_profiles, workspace_sync_status},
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
}

#[tauri::command]
pub(crate) async fn validate_workspace(
    path: String,
    rules: Rules,
) -> Result<Vec<FileFindings>, String> {
    if rules.max_canvas_side == Some(0) || rules.max_atlas_memory_kb == Some(0) {
        return Err("画布与图集预算须大于 0。".into());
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
}

pub fn read_rules(path: &Path) -> FileResult<Rules> {
    let rules: Rules = serde_json::from_slice(&read_limited(path, 1024 * 1024)?)?;
    if rules.max_canvas_side == Some(0) || rules.max_atlas_memory_kb == Some(0) {
        return Err("画布与图集预算须大于 0。".into());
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

pub fn validate(path: &Path, rules: &Rules) -> Result<Vec<FileFindings>, String> {
    Ok(project_paths(path)?
        .into_iter()
        .map(|path| {
            let display = path.to_string_lossy().into_owned();
            match open_project(&path) {
                Ok(project) => check(&project, &path, rules),
                Err(error) => FileFindings {
                    path: display,
                    truncated: false,
                    violations: vec![json!({"rule":"projectRead", "message":error.to_string()})],
                },
            }
        })
        .collect())
}

pub fn validate_and_fix(
    path: &Path,
    rules: &Rules,
) -> Result<(Vec<FileFindings>, Vec<Value>), String> {
    let mut findings = Vec::new();
    let mut applied_fixes = Vec::new();
    for file_path in project_paths(path)? {
        let display = file_path.to_string_lossy().into_owned();
        let mut project = match open_project(&file_path) {
            Ok(p) => p,
            Err(error) => {
                findings.push(FileFindings {
                    path: display,
                    truncated: false,
                    violations: vec![json!({"rule":"projectRead", "message":error.to_string()})],
                });
                continue;
            }
        };
        let initial = check(&project, &file_path, rules);
        let mut ops_to_run = Vec::new();
        let mut actions = Vec::new();
        let has_palette_issue = initial
            .violations
            .iter()
            .any(|v| v["rule"] == "enforcePaletteOnly");
        if has_palette_issue && !project.manifest.palette.is_empty() {
            ops_to_run.push(AgentOp::QuantizeToPalette {
                frame: None,
                layer: None,
                snap_alpha: false,
            });
            actions.push("quantizeToPalette");
        }
        if rules.forbid_out_of_bounds_hitbox {
            let (w, h) = (f64::from(project.manifest.width), f64::from(project.manifest.height));
            let mut clamped_any = false;
            for b in &mut project.manifest.metadata.boxes {
                if !matches!(b.kind, BoxKind::Hitbox | BoxKind::Hurtbox) {
                    continue;
                }
                let nx = b.rect.x.clamp(0.0, (w - 1.0).max(0.0));
                let ny = b.rect.y.clamp(0.0, (h - 1.0).max(0.0));
                let nw = b.rect.w.max(1.0).min((w - nx).max(1.0));
                let nh = b.rect.h.max(1.0).min((h - ny).max(1.0));
                if (nx, ny, nw, nh) != (b.rect.x, b.rect.y, b.rect.w, b.rect.h) {
                    b.rect.x = nx;
                    b.rect.y = ny;
                    b.rect.w = nw;
                    b.rect.h = nh;
                    clamped_any = true;
                }
            }
            if clamped_any {
                actions.push("clampOutOfBoundsHitboxes");
            }
        }
        if !ops_to_run.is_empty() {
            agent_ops::apply_ops(&mut project, &ops_to_run, false).map_err(|e| e.to_string())?;
        }
        if !actions.is_empty() {
            write_project(&file_path, &project).map_err(|e| e.to_string())?;
        }
        let needs_sync = initial
            .violations
            .iter()
            .any(|v| v["rule"] == "requireFreshSync")
            || (!actions.is_empty() && rules.require_fresh_sync);
        if needs_sync && !project.manifest.export_profiles.is_empty() {
            let results = run_profiles(
                &project,
                &project.manifest.export_profiles,
                Some(&file_path),
                &ExportOptions::default(),
            );
            if results.iter().all(|r| r.success) {
                actions.push("syncAllProfiles");
            }
        }
        if !actions.is_empty() {
            applied_fixes.push(json!({"path": display, "actions": actions}));
        }
        findings.push(check(&project, &file_path, rules));
    }
    Ok((findings, applied_fixes))
}

#[allow(dead_code)]
pub fn inspect(path: &Path) -> FileResult<Value> {
    inspect_with_options(path, false, None)
}

pub fn inspect_with_options(
    path: &Path,
    deep: bool,
    ascii_frame: Option<usize>,
) -> FileResult<Value> {
    let project = open_project(path)?;
    inspect_project(&project, Some(path), deep, ascii_frame, None)
}

pub fn inspect_project(
    project: &Project,
    path: Option<&Path>,
    deep: bool,
    ascii_frame: Option<usize>,
    region: Option<&agent_preview::PixelRegion>,
) -> FileResult<Value> {
    let manifest = &project.manifest;
    let layout = manifest.validated_buffers()?;
    let memory_bytes = layout.byte_len();
    let mut base = json!({
        "path": path.map(Path::to_string_lossy), "version": manifest.version, "name": manifest.name,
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
    let (width, height) = (manifest.width, manifest.height);
    if let Some(limit) = rules
        .max_canvas_side
        .filter(|&limit| width.max(height) > limit)
    {
        violations.push(json!({"rule":"maxCanvasSide","message":"画布边长超过预算。","limit":limit,"width":width,"height":height}));
    }
    if let Some(limit) = rules.max_atlas_memory_kb {
        match max_atlas_memory(project) {
            Ok(bytes) if bytes > limit.saturating_mul(1024) => violations.push(json!({"rule":"maxAtlasMemoryKb","message":"图集的解码内存超过预算。","limitKb":limit,"actualBytes":bytes})),
            Err(error) => violations.push(json!({"rule":"maxAtlasMemoryKb","message":error,"limitKb":limit})),
            _ => {}
        }
    }
    let tags: HashSet<_> = manifest.tags.iter().map(|tag| tag.name.as_str()).collect();
    let max_frame = manifest.frames.len().saturating_sub(1);
    for name in &rules.required_tags {
        if !tags.contains(name.as_str()) {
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
            let r = hitbox.rect;
            if matches!(hitbox.kind, BoxKind::Hitbox | BoxKind::Hurtbox)
                && (r.x < 0.0
                    || r.y < 0.0
                    || r.w <= 0.0
                    || r.h <= 0.0
                    || r.x + r.w > f64::from(width)
                    || r.y + r.h > f64::from(height))
            {
                let cx = r.x.clamp(0.0, (f64::from(width) - 1.0).max(0.0));
                let cy = r.y.clamp(0.0, (f64::from(height) - 1.0).max(0.0));
                let cw = r.w.max(1.0).min((f64::from(width) - cx).max(1.0));
                let ch = r.h.max(1.0).min((f64::from(height) - cy).max(1.0));
                violations.push(json!({
                    "rule":"forbidOutOfBoundsHitbox",
                    "message":"判定框超出画布范围。",
                    "hitboxId":hitbox.id,"name":hitbox.name,"fromFrame":hitbox.from_frame,"toFrame":hitbox.to_frame,"rect":r,
                    "suggestedOp":{"op":"upsertBox","id":hitbox.id,"kind":hitbox.kind,"name":hitbox.name,"fromFrame":hitbox.from_frame,"toFrame":hitbox.to_frame,"rect":{"x":cx,"y":cy,"w":cw,"h":ch}}
                }));
            }
        }
    }
    if rules.require_fresh_sync {
        let modified = fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .unwrap_or(SystemTime::now());
        let status = workspace_sync_status(project, path, modified);
        if status != WorkspaceSyncStatus::Synced {
            violations.push(json!({
                "rule":"requireFreshSync",
                "message":"工程输出缺失、未配置或早于源文件。",
                "syncStatus":status,
                "suggestedAction":"batch-export"
            }));
        }
    }
    let truncated = rules.enforce_palette_only && !check_palette(project, &mut violations);
    FileFindings {
        path: path.to_string_lossy().into_owned(),
        violations,
        truncated,
    }
}

fn check_palette(project: &Project, violations: &mut Vec<Value>) -> bool {
    let manifest = &project.manifest;
    let palette: HashSet<_> = manifest
        .palette
        .iter()
        .filter_map(|color| parse_color(color).ok())
        .collect();
    for (index, frame) in manifest.frames.iter().enumerate() {
        for layer in &manifest.layers {
            let Some(id) = frame.cels.get(&layer.id) else {
                continue;
            };
            let mut check = |x, y, color: [u8; 4]| {
                if color[3] == 0 || palette.contains(&color) {
                    return true;
                }
                if violations.len() >= MAX_FINDINGS {
                    return false;
                }
                violations.push(json!({
                    "rule":"enforcePaletteOnly","message":"像素不在工程调色板内。","frame":index,"frameId":frame.id,
                    "layerId":layer.id,"layer":layer.name,"x":x,"y":y,
                    "color":format!("#{:02x}{:02x}{:02x}{:02x}", color[0], color[1], color[2], color[3]),
                    "suggestedOp":{"op":"quantizeToPalette","frame":index,"layer":layer.id}
                }));
                true
            };
            match layer.kind {
                LayerKind::Raster => {
                    for (offset, pixel) in project.cel_store[id].chunks_exact(4).enumerate() {
                        let (x, y) = (
                            offset as u32 % manifest.width,
                            offset as u32 / manifest.width,
                        );
                        if !check(x, y, [pixel[0], pixel[1], pixel[2], pixel[3]]) {
                            return false;
                        }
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
                    let tiles: HashMap<_, _> = set
                        .tiles
                        .iter()
                        .filter_map(|tile| {
                            let bytes = project.tile_pixel_store.get(&tile.cel_id)?;
                            bytes
                                .chunks_exact(4)
                                .any(|pixel| pixel[3] != 0 && !palette.contains(pixel))
                                .then_some((tile.index, bytes))
                        })
                        .collect();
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
                            for x in 0..set.tile_w.min(manifest.width - left) {
                                let color = sample_tile(tile, set.tile_w, set.tile_h, raw, x, y);
                                if !check(left + x, top + y, color.0) {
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
    use crate::schema::Layer;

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
}
