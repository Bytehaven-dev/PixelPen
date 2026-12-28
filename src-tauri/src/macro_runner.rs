use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::{Path, PathBuf},
};

use image::{Rgba, RgbaImage};
use tauri::ipc::{Request, Response};

use crate::{
    atlas::{self, FrameRenderer, Rect},
    live_fx::apply_layer_live_fx,
    project_io::{
        atomic_write, copy_request_body, decode_macro_packet, project_response, run_file,
        disk_version, FileResult, ProjectTarget,
    },
    schema::{
        LayerKind, LiveLayerFx, MacroDef, MacroStep, Project, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS,
        TILE_INDEX_MASK,
    },
    sync::{expected_files, keyed_outputs, macro_output_version, publish_macro_batches, ExportResult, MacroBatch, OutputClaims},
};

fn validate_steps(definition: &MacroDef) -> FileResult<()> {
    if definition.steps.is_empty() {
        return Err("动作没有可执行的步骤。 / No enabled action steps.".into());
    }
    for step in &definition.steps {
        match step {
            MacroStep::Outline {
                color,
                connectivity,
                thickness,
                ..
            } => {
                atlas::parse_color(color)?;
                if !matches!(connectivity, 4 | 8) || !matches!(thickness, 1 | 2) {
                    return Err("宏描边的邻域须为 4 或 8，厚度须为 1 或 2。".into());
                }
            }
            MacroStep::GenerateNormals { bevel } if !(1..=16).contains(bevel) => {
                return Err("宏生成法线的斜面宽度须在 1 到 16 之间。".into())
            }
            _ => {}
        }
    }
    Ok(())
}

fn write_macro(path: &Path, definition: &MacroDef) -> FileResult<()> {
    if !path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.to_ascii_lowercase().ends_with(".pxmacro.json"))
    {
        return Err("请保存为 .pxmacro.json 文件。".into());
    }
    validate_steps(definition)?;
    atomic_write(path, |out| {
        Ok(serde_json::to_writer_pretty(out, definition)?)
    })
}

#[tauri::command]
pub async fn save_macro_file(path: String, definition: MacroDef) -> Result<(), String> {
    run_file(move || write_macro(Path::new(&path), &definition)).await
}

pub(crate) fn execute_file(path: &Path, definition: &MacroDef) -> FileResult<Vec<ExportResult>> {
    // With an early sync, dry-run later transforms before even creating a
    // staging directory. Folder execution already performed this pass.
    if definition.steps.iter().rev().skip_while(|s| matches!(s, MacroStep::SyncAllProfiles))
        .any(|s| matches!(s, MacroStep::SyncAllProfiles))
    {
        validate_steps(definition)?;
        ProjectTarget::capture(path)?;
        let mut claims = OutputClaims::default();
        let (disk_version, outputs) = inspect_macro_source(path, definition, &mut claims, &mut Vec::new())?;
        if let Some(error) = claims.errors.into_values().next() { return Err(error.into()); }
        return execute_entry(&FolderEntry {
            path: path.to_owned(), relative_path: path.to_owned(), disk_version, outputs, error: None,
        }, definition);
    }
    let (mut project, target) = ProjectTarget::open(path)?;
    execute(&mut project, definition, Some(path), Some(&target))
}

/// CLI and MCP share the GUI's directory preflight, including aliases and
/// material companions. Independent projects can still complete.
pub(crate) fn execute_path(
    path: &Path, definition: &MacroDef,
) -> FileResult<Vec<(PathBuf, FileResult<Vec<ExportResult>>)>> {
    if !path.is_dir() {
        return Ok(vec![(path.to_owned(), execute_file(path, definition))]);
    }
    let entries = plan_entries(path, definition, None, true)?;
    Ok(entries.into_iter().map(|entry| {
        let result = execute_entry(&entry, definition);
        (entry.path, result)
    }).collect())
}

fn execute_entry(entry: &FolderEntry, definition: &MacroDef) -> FileResult<Vec<ExportResult>> {
    if let Some(error) = &entry.error { return Err(error.clone().into()); }
    let (mut project, target) = ProjectTarget::open(&entry.path)?;
    if disk_version(&entry.path)? != entry.disk_version { return Err("PIXELPEN_FILE_CHANGED".into()); }
    // A directory alias or output can change while earlier entries are running.
    let mut by_parent = BTreeMap::<&Path, Vec<PathBuf>>::new();
    let mut stamps = BTreeMap::new();
    for output in &entry.outputs {
        by_parent.entry(output.path.parent().ok_or("无效输出路径 / Invalid output path")?)
            .or_default().push(output.path.clone());
        stamps.insert(&output.path, output);
    }
    for paths in by_parent.into_values() {
        for (path, key) in keyed_outputs(paths)? {
            let output = stamps[&path];
            if key != output.key || macro_output_version(&path)? != output.version {
                return Err(format!("输出已变化 / Output changed: {}", path.display()).into());
            }
        }
    }
    execute_bound(&mut project, definition, Some(&entry.path), Some(&target), Some(&entry.outputs))
}

pub(crate) fn execute(
    project: &mut Project,
    definition: &MacroDef,
    source_path: Option<&Path>,
    save_project: Option<&ProjectTarget<'_>>,
) -> FileResult<Vec<ExportResult>> {
    execute_bound(project, definition, source_path, save_project, None)
}

fn execute_bound(
    project: &mut Project,
    definition: &MacroDef,
    source_path: Option<&Path>,
    save_project: Option<&ProjectTarget<'_>>,
    approved: Option<&[FolderOutput]>,
) -> FileResult<Vec<ExportResult>> {
    validate_steps(definition)?;
    if let Some(target) = save_project { target.verify()?; }
    let mut batches = Vec::new();
    let mut modifies = false;
    for (index, step) in definition.steps.iter().enumerate() {
        if let StepEffect::Transform(changed) = apply_transform(project, step)? {
            modifies |= changed;
            continue;
        }
        for (profile_index, profile) in project.manifest.export_profiles.iter().enumerate() {
            let stage = MacroBatch::stage(project, profile, profile_index, source_path)
                .map_err(|e| format!("{} · {e}", profile.name))?;
            batches.push((stage, index + 1 == definition.steps.len()));
        }
    }
    // Compare the actual encoded file list with the reviewed union. A repeated
    // sync can reuse a path only within the same profile, never across owners.
    let profiles = &project.manifest.export_profiles;
    let mut outputs = BTreeMap::new();
    let mut owners = BTreeMap::new();
    for (batch, _) in &batches {
        let index = batch.profile_index;
        for (path, key, version) in batch.destinations()? {
            if owners.insert(key.clone(), (index, path.clone())).is_some_and(|old| old != (index, path.clone())) {
                return Err(format!("输出冲突 / Output conflict: {}", path.display()).into());
            }
            outputs.insert((index, path.clone()), FolderOutput {
                profile: profiles[index].name.clone(), path, key, version,
            });
        }
    }
    if approved.is_some_and(|items| !outputs.values().eq(items.iter())) {
        return Err("输出清单或文件版本已变化，请重新预览。 / Output plan or versions changed. Review again.".into());
    }
    let mut saved = None;
    if let Some(target) = save_project {
        target.verify()?;
        if modifies {
            target.write(project)?;
            if let Some(path) = source_path {
                saved = Some(std::fs::metadata(path)?.modified()?);
            }
        }
    }
    if batches.is_empty() { return Ok(Vec::new()); }
    Ok(publish_macro_batches(batches, saved))
}

enum StepEffect {
    Transform(bool),
    Sync,
}

/// Preflight and execution use the same transforms. An unchanged transform
/// still ran successfully, but does not require rewriting the source archive.
fn apply_transform(project: &mut Project, step: &MacroStep) -> FileResult<StepEffect> {
    let changed = match step {
        MacroStep::Outline {
            mode,
            connectivity,
            inner,
            thickness,
            color,
        } => edit_raster_cels(project, *inner, |image| {
            apply_layer_live_fx(
                image,
                &[LiveLayerFx::Outline {
                    id: "macro-outline".into(),
                    enabled: true,
                    mode: *mode,
                    connectivity: *connectivity,
                    inner: *inner,
                    thickness: *thickness,
                    color: color.clone(),
                }],
            )
        })?,
        MacroStep::Cleanup { max_island_size } => {
            edit_raster_cels(project, false, |image| cleanup(image, *max_island_size))?
        }
        MacroStep::AutoTrim { margin } => trim_canvas(project, *margin)?,
        MacroStep::GenerateNormals { bevel } => generate_normals(project, *bevel)?,
        MacroStep::SyncAllProfiles => return Ok(StepEffect::Sync),
    };
    Ok(StepEffect::Transform(changed))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderSource {
    pub path: PathBuf,
    pub disk_version: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderEntry {
    pub path: PathBuf,
    relative_path: PathBuf,
    pub disk_version: String,
    pub outputs: Vec<FolderOutput>,
    error: Option<String>,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct FolderOutput {
    profile: String,
    pub path: PathBuf,
    key: PathBuf,
    version: Option<String>,
}

fn inspect_macro_source(
    path: &Path, definition: &MacroDef, claims: &mut OutputClaims, owners: &mut Vec<usize>,
) -> FileResult<(String, Vec<FolderOutput>)> {
    let version = disk_version(path)?;
    let mut project = crate::project_io::open_project(path)?;
    // A repeated sync may intentionally publish a second revision of the same
    // profile. Reserve its union of outputs once, including generated materials.
    let mut files = BTreeMap::<usize, BTreeSet<PathBuf>>::new();
    for step in &definition.steps {
        if let StepEffect::Transform(_) = apply_transform(&mut project, step)? { continue; }
        for (index, profile) in project.manifest.export_profiles.iter().enumerate() {
            let names = expected_files(&project, profile, Some(path))?;
            if names.iter().collect::<BTreeSet<_>>().len() != names.len() {
                return Err(format!("输出重名 / Duplicate outputs · {}", profile.name).into());
            }
            files.entry(index).or_default().extend(names);
        }
    }
    let mut outputs = Vec::new();
    for (index, paths) in files {
        let profile = &project.manifest.export_profiles[index];
        let keyed = keyed_outputs(paths.into_iter().collect())?;
        for (file, key) in &keyed {
            outputs.push(FolderOutput {
                profile: profile.name.clone(), path: file.clone(), key: key.clone(),
                version: macro_output_version(file)?,
            });
        }
        owners.push(claims.register_keyed(Some(path), profile, Ok(keyed)));
    }
    if version != disk_version(path)? { return Err("PIXELPEN_FILE_CHANGED".into()); }
    Ok((version, outputs))
}

/// No writes or retained pixel buffers between projects. Confirmation is bound
/// to the exact reviewed subset and disk revisions, never to a fresh "all".
pub(crate) fn folder_plan(
    root: &Path, definition: &MacroDef, approved: Option<Vec<FolderSource>>,
) -> FileResult<Vec<FolderEntry>> {
    plan_entries(root, definition, approved, false)
}

fn plan_entries(
    root: &Path, definition: &MacroDef, approved: Option<Vec<FolderSource>>, mark_conflicts: bool,
) -> FileResult<Vec<FolderEntry>> {
    validate_steps(definition)?;
    let root = std::path::absolute(root)?;
    let mut selected = approved.map(|items| items.into_iter()
        .map(|item| (item.path, item.disk_version)).collect::<BTreeMap<_, _>>());
    let mut entries = Vec::new();
    let mut claims = OutputClaims::default();
    let mut owner_lists = Vec::new();
    for asset in crate::workspace_scan::asset_paths(&root)? {
        if asset.kind != crate::schema::WorkspaceAssetKind::Pxp { continue; }
        let path = asset.path;
        let expected = if let Some(chosen) = &mut selected {
            let Some(version) = chosen.remove(&path) else { continue; };
            Some(version)
        } else { None };
        let mut owners = Vec::new();
        let (disk_version, outputs, error) = match inspect_macro_source(&path, definition, &mut claims, &mut owners) {
            Ok((version, files)) => (version, files, None),
            Err(error) if selected.is_none() => (String::new(), Vec::new(), Some(error.to_string())),
            Err(error) => return Err(error),
        };
        if expected.is_some_and(|value| value != disk_version) {
            return Err(format!("工程已变化，请重新预览。 / Project changed. Review again. {}", path.display()).into());
        }
        owner_lists.push(owners);
        entries.push(FolderEntry {
            relative_path: path.strip_prefix(&root)?.to_path_buf(),
            path, disk_version, outputs, error,
        });
    }
    if mark_conflicts {
        for (entry, owners) in entries.iter_mut().zip(owner_lists) {
            if let Some(error) = owners.iter().find_map(|owner| claims.errors.get(owner)) {
                entry.error = Some(error.clone());
            }
        }
    }
    if let Some(remaining) = selected {
        if !remaining.is_empty() { return Err("工程缺失，请重新预览。 / Project missing. Review again.".into()); }
        if let Some(error) = claims.errors.into_values().next() { return Err(error.into()); }
        for entry in &entries {
            if disk_version(&entry.path)? != entry.disk_version { return Err("PIXELPEN_FILE_CHANGED".into()); }
        }
    }
    Ok(entries)
}

#[tauri::command]
pub(crate) async fn preview_folder_macro(
    root_dir: PathBuf, definition: MacroDef, approved: Option<Vec<FolderSource>>,
) -> Result<Vec<FolderEntry>, String> {
    run_file(move || folder_plan(&root_dir, &definition, approved)).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderResult {
    disk_version: String,
    error: Option<String>,
}

fn export_errors(reports: &[ExportResult]) -> Option<String> {
    let mut errors = reports.iter().filter_map(|r| r.error.clone()).collect::<Vec<_>>();
    if errors.is_empty() { return None; }
    let files = reports.iter().flat_map(|r| &r.files).cloned().collect::<Vec<_>>();
    if !files.is_empty() { errors.push(format!("已导出文件 / Already exported: {}", files.join(", "))); }
    Some(errors.join("\n"))
}

#[tauri::command]
pub(crate) async fn run_folder_macro_file(
    entry: FolderEntry, definition: MacroDef,
) -> Result<FolderResult, String> {
    run_file(move || {
        let results = execute_entry(&entry, &definition)?;
        Ok(FolderResult { disk_version: disk_version(&entry.path)?, error: export_errors(&results) })
    }).await
}

fn trim_canvas(project: &mut Project, margin: u32) -> FileResult<bool> {
    let manifest = &project.manifest;
    let (width, height) = (manifest.width, manifest.height);
    let raster_layers: BTreeSet<_> = manifest
        .layers
        .iter()
        .filter(|layer| layer.kind == LayerKind::Raster)
        .map(|layer| layer.id.as_str())
        .collect();
    let tile_layers: BTreeMap<String, (u32, u32)> = manifest
        .layers
        .iter()
        .filter_map(|layer| {
            let set = manifest
                .tilesets
                .iter()
                .find(|set| Some(set.id.as_str()) == layer.tileset_id.as_deref())?;
            (layer.kind == LayerKind::Tilemap).then(|| (layer.id.clone(), (set.tile_w, set.tile_h)))
        })
        .collect();
    let mut materials = manifest.effective_material_maps().into_owned();
    let cels: BTreeSet<String> = manifest
        .frames
        .iter()
        .flat_map(|frame| {
            frame
                .cels
                .iter()
                .filter(|(layer, _)| raster_layers.contains(layer.as_str()))
                .map(|(_, id)| id)
        })
        .chain(materials.cels.normal.values())
        .chain(materials.cels.emission.values())
        .chain(materials.cels.specular.values())
        .cloned()
        .collect();
    let mut bounds = None;
    for id in &cels {
        let pixels = project
            .cel_store
            .get(id)
            .ok_or("宏自动裁切缺少 RGBA 像素。")?;
        for (i, _) in pixels
            .chunks_exact(4)
            .enumerate()
            .filter(|(_, pixel)| pixel[3] != 0)
        {
            extend_bounds(
                &mut bounds,
                Rect {
                    x: i as u32 % width,
                    y: i as u32 / width,
                    w: 1,
                    h: 1,
                },
            );
        }
    }
    for frame in &manifest.frames {
        for (layer, id) in &frame.cels {
            let Some(&(tw, th)) = tile_layers.get(layer) else {
                continue;
            };
            let cells = project
                .tilemap_store
                .get(id)
                .ok_or("宏自动裁切缺少瓦片索引。")?;
            let cols = width.div_ceil(tw);
            for (i, _) in cells
                .iter()
                .enumerate()
                .filter(|(_, cell)| **cell & TILE_INDEX_MASK != 0)
            {
                let x = i as u32 % cols * tw;
                let y = i as u32 / cols * th;
                extend_bounds(
                    &mut bounds,
                    Rect {
                        x,
                        y,
                        w: tw.min(width - x),
                        h: th.min(height - y),
                    },
                );
            }
        }
    }
    let Some(mut bounds) = bounds else {
        return Ok(false);
    };
    if manifest
        .layers
        .iter()
        .any(|layer| !layer.live_fx.is_empty())
        && u64::from(width) * u64::from(height) <= 4 * 1024 * 1024
    {
        let renderer = FrameRenderer::new(project, None, None);
        let mut extended = Some(bounds);
        for i in 0..manifest.frames.len() {
            let image = renderer.diffuse(i)?;
            if let Some(visible) = atlas::trim_rect(&image) {
                extend_bounds(&mut extended, visible);
            }
        }
        bounds = extended.unwrap_or(bounds);
    }
    let (grid_w, grid_h) = tile_layers.values().fold((1, 1), |(x, y), &(tw, th)| {
        // A shared origin keeps every differently sized tile grid aligned.
        let lcm = |a, b, limit| {
            (a / crate::exporters::tilemap::gcd(a, b))
                .saturating_mul(b)
                .min(limit)
        };
        (lcm(x, tw, width), lcm(y, th, height))
    });
    let x = bounds.x.saturating_sub(margin) / grid_w * grid_w;
    let y = bounds.y.saturating_sub(margin) / grid_h * grid_h;
    let right = bounds.right().saturating_add(margin).min(width);
    let bottom = bounds.bottom().saturating_add(margin).min(height);
    let crop = Rect {
        x,
        y,
        w: right - x,
        h: bottom - y,
    };
    if (crop.w, crop.h) == (width, height) {
        return Ok(false);
    }

    let manifest = &mut project.manifest;
    let mut replacements = BTreeMap::new();
    let brush_ids: BTreeSet<_> = manifest
        .custom_brushes
        .iter()
        .map(|brush| brush.cel_id.as_str())
        .collect();
    let mut serial = 0;
    for id in cels {
        let source = &project.cel_store[&id];
        let mut target = Vec::with_capacity(crop.w as usize * crop.h as usize * 4);
        for row in crop.y..crop.bottom() {
            let start = (row as usize * width as usize + crop.x as usize) * 4;
            target.extend_from_slice(&source[start..start + crop.w as usize * 4]);
        }
        if brush_ids.contains(id.as_str()) {
            let cropped = insert_cel(&mut project.cel_store, "macro-trim", &mut serial, target);
            replacements.insert(id, cropped);
        } else {
            project.cel_store.insert(id, target);
        }
    }
    let remap = |id: &mut String| {
        if let Some(next) = replacements.get(id) {
            id.clone_from(next);
        }
    };
    for ids in [
        &mut materials.cels.normal,
        &mut materials.cels.emission,
        &mut materials.cels.specular,
    ] {
        ids.values_mut().for_each(remap);
    }
    let mut regridded = BTreeMap::new();
    let mut map_ids = BTreeMap::new();
    for frame in &mut manifest.frames {
        for (layer, id) in &mut frame.cels {
            if let Some(&(tw, th)) = tile_layers.get(layer) {
                let key = (id.clone(), tw, th);
                let serial = map_ids.len();
                let new_id = map_ids.entry(key).or_insert_with(|| {
                    let new_id = format!("macro-trim-map-{serial}");
                    let source = &project.tilemap_store[id];
                    let cols = width.div_ceil(tw);
                    let new_cols = crop.w.div_ceil(tw);
                    let mut cells = Vec::with_capacity((new_cols * crop.h.div_ceil(th)) as usize);
                    for row in crop.y / th..crop.y / th + crop.h.div_ceil(th) {
                        let start = (row * cols + crop.x / tw) as usize;
                        cells.extend_from_slice(&source[start..start + new_cols as usize]);
                    }
                    regridded.insert(new_id.clone(), cells);
                    new_id
                });
                id.clone_from(new_id);
            } else {
                remap(id);
            }
        }
    }
    project.tilemap_store = regridded;
    manifest.set_material_maps(materials);
    let move_pivot = |pivot: &mut crate::schema::Pivot| {
        if pivot.normalized {
            pivot.x = (pivot.x * f64::from(width) - f64::from(x)) / f64::from(crop.w);
            pivot.y = (pivot.y * f64::from(height) - f64::from(y)) / f64::from(crop.h);
        } else {
            pivot.x -= f64::from(x);
            pivot.y -= f64::from(y);
        }
    };
    move_pivot(&mut manifest.metadata.pivot);
    manifest
        .metadata
        .frame_pivots
        .values_mut()
        .for_each(move_pivot);
    for hitbox in &mut manifest.metadata.boxes {
        hitbox.rect.x -= f64::from(x);
        hitbox.rect.y -= f64::from(y);
    }
    for key in manifest
        .metadata
        .sockets
        .iter_mut()
        .flat_map(|socket| socket.keyframes.values_mut())
    {
        key.x -= f64::from(x);
        key.y -= f64::from(y);
    }
    for reference in manifest
        .layers
        .iter_mut()
        .filter_map(|layer| layer.ref_image.as_mut())
    {
        reference.x -= f64::from(x);
        reference.y -= f64::from(y);
    }
    if let Some(slice) = &mut manifest.metadata.slice9 {
        slice.l = slice.l.saturating_sub(x).min(crop.w);
        slice.r = crop
            .right()
            .saturating_sub(width.saturating_sub(slice.r))
            .min(crop.w - slice.l);
        slice.t = slice.t.saturating_sub(y).min(crop.h);
        slice.b = crop
            .bottom()
            .saturating_sub(height.saturating_sub(slice.b))
            .min(crop.h - slice.t);
    }
    manifest.width = crop.w;
    manifest.height = crop.h;
    prune_cels(project)?;
    Ok(true)
}

fn extend_bounds(bounds: &mut Option<Rect>, rect: Rect) {
    *bounds = Some(if let Some(prior) = *bounds {
        let x = prior.x.min(rect.x);
        let y = prior.y.min(rect.y);
        Rect {
            x,
            y,
            w: prior.right().max(rect.right()) - x,
            h: prior.bottom().max(rect.bottom()) - y,
        }
    } else {
        rect
    });
}

pub(crate) fn edit_raster_cels(
    project: &mut Project,
    preserves_alpha: bool,
    edit: impl Fn(&RgbaImage) -> RgbaImage,
) -> FileResult<bool> {
    let manifest = &mut project.manifest;
    let layers: BTreeSet<_> = manifest
        .layers
        .iter()
        .filter(|layer| {
            layer.kind == LayerKind::Raster
                && !manifest.layer_locked(layer)
                && (preserves_alpha || !layer.alpha_lock)
        })
        .map(|layer| layer.id.as_str())
        .collect();
    let ids: BTreeSet<String> = manifest
        .frames
        .iter()
        .flat_map(|frame| {
            frame
                .cels
                .iter()
                .filter(|(layer, _)| layers.contains(layer.as_str()))
                .map(|(_, id)| id.clone())
        })
        .collect();
    let mut replaced = BTreeMap::new();
    let mut serial = 0;
    for id in ids {
        let raw = project.cel_store.get(&id).ok_or("宏无法读取光栅 Cel。")?;
        let image = RgbaImage::from_raw(manifest.width, manifest.height, raw.clone())
            .ok_or("宏的光栅缓冲尺寸无效。")?;
        let result = edit(&image);
        if image == result {
            continue;
        }
        let new_id = insert_cel(
            &mut project.cel_store,
            "macro-raster",
            &mut serial,
            result.into_raw(),
        );
        replaced.insert(id, new_id);
    }
    if replaced.is_empty() { return Ok(false); }
    for frame in &mut manifest.frames {
        for (layer, id) in &mut frame.cels {
            if layers.contains(layer.as_str()) {
                if let Some(replacement) = replaced.get(id) {
                    id.clone_from(replacement);
                }
            }
        }
    }
    prune_cels(project)?;
    Ok(true)
}

fn insert_cel(
    store: &mut BTreeMap<String, Vec<u8>>,
    prefix: &str,
    serial: &mut usize,
    bytes: Vec<u8>,
) -> String {
    loop {
        let id = format!("{prefix}-{serial}");
        *serial += 1;
        if let std::collections::btree_map::Entry::Vacant(slot) = store.entry(id.clone()) {
            slot.insert(bytes);
            return id;
        }
    }
}

fn prune_cels(project: &mut Project) -> FileResult<()> {
    let layout = project.manifest.validated_buffers()?;
    project
        .cel_store
        .retain(|id, _| layout.cels.contains_key(id.as_str()));
    Ok(())
}

fn cleanup(image: &RgbaImage, limit: u32) -> RgbaImage {
    let (w, h) = (image.width() as usize, image.height() as usize);
    let mut result = image.clone();
    let mut visited = vec![false; w * h];
    let mut queue = VecDeque::new();
    let mut island = Vec::new();
    for i in 0..w * h {
        if image.as_raw()[i * 4 + 3] == 0 || std::mem::replace(&mut visited[i], true) {
            continue;
        }
        queue.push_back(i);
        island.clear();
        let mut area = 0;
        while let Some(at) = queue.pop_front() {
            area += 1;
            if area <= limit {
                island.push(at);
            }
            let (x, y) = (at % w, at / w);
            for y in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for x in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let next = y * w + x;
                    if image.as_raw()[next * 4 + 3] != 0
                        && !std::mem::replace(&mut visited[next], true)
                    {
                        queue.push_back(next);
                    }
                }
            }
        }
        if area <= limit {
            for id in island.drain(..) {
                result.as_mut()[id * 4..id * 4 + 4].fill(0);
            }
        }
    }
    result
}

fn generate_normals(project: &mut Project, bevel: u32) -> FileResult<bool> {
    let manifest = &project.manifest;
    if manifest.width > MAX_SIDE || manifest.height > MAX_SIDE {
        return Err("生成法线需要工程画布的宽高均不超过 1024 像素。".into());
    }
    let mut maps = manifest.effective_material_maps().into_owned();
    let render = FrameRenderer::new(project, None, None);
    let mut generated = BTreeMap::new();
    let mut last_id = None;
    let mut serial = 0;
    let frame_area = (manifest.width * manifest.height) as usize;
    for (i, frame) in manifest.frames.iter().enumerate() {
        let raw = bevel_normals(&render.diffuse(i)?, bevel).into_raw();
        // Retain existing references (even nonconsecutive links) whenever the
        // frame's normals already match. Never edit a shared buffer in place.
        if maps.cels.normal.get(&frame.id).and_then(|id| project.cel_store.get(id)) == Some(&raw) {
            last_id = None;
            continue;
        }
        let id = if let Some(id) = last_id.filter(|id| generated.get(id) == Some(&raw)) {
            id
        } else {
            if generated.len() >= MAX_UNIQUE_CEL_PIXELS / frame_area {
                return Err("宏生成的法线像素超出工程总量上限。".into());
            }
            while project
                .cel_store
                .contains_key(&format!("macro-normal-{serial}"))
            {
                serial += 1;
            }
            insert_cel(&mut generated, "macro-normal", &mut serial, raw)
        };
        maps.cels.normal.insert(frame.id.clone(), id.clone());
        last_id = Some(id);
    }
    if generated.is_empty() && maps.normal_enabled { return Ok(false); }
    maps.normal_enabled = true;
    project.manifest.set_material_maps(maps);
    project.cel_store.extend(generated);
    prune_cels(project)?;
    Ok(true)
}

fn bevel_normals(image: &RgbaImage, bevel: u32) -> RgbaImage {
    let (width, height) = (image.width() as usize, image.height() as usize);
    let stride = width + 2;
    let mut vertical = vec![0usize; stride * (height + 2)];
    let mut heights = vec![0.0f32; vertical.len()];
    for x in 1..=width {
        let mut nearest = 0;
        for y in 1..=height {
            if image.get_pixel((x - 1) as u32, (y - 1) as u32)[3] == 0 {
                nearest = y;
            }
            vertical[y * stride + x] = (y - nearest).pow(2);
        }
        nearest = height + 1;
        for y in (1..=height).rev() {
            let entry = &mut vertical[y * stride + x];
            if *entry == 0 {
                nearest = y;
            }
            *entry = (*entry).min((nearest - y).pow(2));
        }
    }
    let bevel = f64::from(bevel);
    let mut sites = vec![0; stride];
    let mut crossings = vec![f64::INFINITY; stride + 1];
    crossings[0] = f64::NEG_INFINITY;
    for y in 1..=height {
        let row = y * stride;
        let mut end = 0;
        crossings[1] = f64::INFINITY;
        // Lower envelope of the column distance parabolas, matching the editor's silhouette distance transform.
        for x in 1..stride {
            let crossing = |prev: usize| {
                ((vertical[row + x] + x * x) as f64 - (vertical[row + prev] + prev * prev) as f64)
                    / (2 * (x - prev)) as f64
            };
            while crossing(sites[end]) <= crossings[end] {
                end -= 1;
            }
            let value = crossing(sites[end]);
            end += 1;
            sites[end] = x;
            crossings[end] = value;
            crossings[end + 1] = f64::INFINITY;
        }
        let mut site = 0;
        for x in 1..=width {
            while crossings[site + 1] < x as f64 {
                site += 1;
            }
            let nearest = sites[site];
            let distance = ((vertical[row + nearest] + x.abs_diff(nearest).pow(2)) as f64).sqrt();
            let t = ((distance - 0.5) / bevel).clamp(0.0, 1.0);
            heights[row + x] = (bevel * t * t * (3.0 - 2.0 * t)) as f32;
        }
    }
    RgbaImage::from_fn(image.width(), image.height(), |x, y| {
        let alpha = image.get_pixel(x, y)[3];
        if alpha == 0 {
            return Rgba([0; 4]);
        }
        let i = (y as usize + 1) * stride + x as usize + 1;
        let nx = (f64::from(heights[i - 1]) - f64::from(heights[i + 1])) * 0.5;
        let ny = (f64::from(heights[i + stride]) - f64::from(heights[i - stride])) * 0.5;
        let z = (nx * nx + ny * ny + 1.0).sqrt().recip();
        let encode = |n: f64| ((n * 0.5 + 0.5) * 255.0).round() as u8;
        Rgba([encode(nx * z), encode(ny * z), encode(z), alpha])
    })
}

#[tauri::command]
pub async fn run_macro(request: Request<'_>) -> Result<Response, String> {
    let data = copy_request_body(request)?;
    run_file(move || {
        let (project, definition, path) = decode_macro_packet(&data)?;
        let mut owned = project.into_owned();
        let reports = execute(
            &mut owned,
            &definition,
            path.as_deref().map(Path::new),
            None,
        )?;
        if let Some(error) = export_errors(&reports) { return Err(error.into()); }
        project_response(&owned)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_protection_macro_both_save_branches_keep_external_versions() {
        use crate::project_io::write_project;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("working.pxp");
        for last_sync in [false, true] {
            let mut initial = crate::exporters::test_support::project();
            write_project(&path, &initial).unwrap();
            let (mut old, target) = ProjectTarget::open(&path).unwrap();
            initial.manifest.name = "newer external project · long enough for a new size".into();
            write_project(&path, &initial).unwrap();
            let external = std::fs::read(&path).unwrap();
            let mut steps = vec![MacroStep::AutoTrim { margin: 0 }];
            if last_sync { steps.push(MacroStep::SyncAllProfiles); }
            let definition = MacroDef { name: "test".into(), steps };
            let error = execute(&mut old, &definition, Some(&path), Some(&target)).unwrap_err();
            assert!(error.to_string().contains("PIXELPEN_FILE_CHANGED"));
            assert_eq!(std::fs::read(&path).unwrap(), external);
            execute_file(&path, &definition).unwrap();
            let (after, _) = ProjectTarget::open(&path).unwrap();
            assert_eq!(after.manifest.name, initial.manifest.name);
        }
    }

    #[test]
    fn saving_macros_preserves_step_order_and_rejects_invalid_replacements() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("描边.pxmacro.json");
        let mut action = MacroDef {
            name: "描边".into(),
            steps: vec![
                MacroStep::Cleanup { max_island_size: 2 },
                MacroStep::AutoTrim { margin: 3 },
            ],
        };
        assert!(write_macro(&dir.path().join("other.json"), &action).is_err());
        write_macro(&path, &action).unwrap();
        let contents = std::fs::read(&path).unwrap();
        assert_eq!(
            serde_json::from_slice::<MacroDef>(&contents).unwrap(),
            action
        );
        action.steps.push(MacroStep::GenerateNormals { bevel: 17 });
        assert!(write_macro(&path, &action).is_err());
        assert_eq!(std::fs::read(path).unwrap(), contents);
    }

    #[test]
    fn auto_trim_crops_shared_raster_and_materials_with_a_margin_and_moves_pivots() {
        let mut project = crate::exporters::test_support::project();
        let manifest = &mut project.manifest;
        manifest.width = 8;
        manifest.height = 6;
        manifest.layers = vec![crate::schema::Layer {
            id: "art".into(),
            name: "Art".into(),
            visible: true,
            opacity: 100,
            ..Default::default()
        }];
        manifest.frames.truncate(2);
        for frame in &mut manifest.frames {
            frame.cels = [("art".into(), "shared".into())].into();
        }
        manifest.active_layer = 0;
        manifest.active_frame = 0;
        manifest.tags.clear();
        manifest.metadata = Default::default();
        manifest.metadata.pivot = crate::schema::Pivot {
            x: 0.5,
            y: 0.5,
            normalized: true,
        };
        manifest.metadata.frame_pivots.insert(
            1,
            crate::schema::Pivot {
                x: 5.0,
                y: 4.0,
                normalized: false,
            },
        );
        let mut maps = crate::schema::MaterialMapsData::default();
        maps.emission_enabled = true;
        maps.cels
            .emission
            .insert(manifest.frames[0].id.clone(), "glow".into());
        manifest.set_material_maps(maps);
        let pixel = (3 * 8 + 3) * 4;
        let mut diffuse = vec![0; 8 * 6 * 4];
        diffuse[pixel..pixel + 4].copy_from_slice(&[40, 60, 80, 128]);
        let mut glow = diffuse.clone();
        glow[pixel] = 200;
        project.cel_store = [("shared".into(), diffuse), ("glow".into(), glow)].into();
        let definition = MacroDef {
            name: "Trim".into(),
            steps: vec![MacroStep::AutoTrim { margin: 1 }],
        };
        execute(&mut project, &definition, None, None).unwrap();
        let manifest = &project.manifest;
        assert_eq!((manifest.width, manifest.height), (3, 3));
        assert_eq!(manifest.frames[0].cels, manifest.frames[1].cels);
        assert_eq!(&project.cel_store["shared"][16..20], &[40, 60, 80, 128]);
        assert_eq!(&project.cel_store["glow"][16..20], &[200, 60, 80, 128]);
        assert_eq!(manifest.metadata.pivot.x, 2.0 / 3.0);
        assert_eq!(manifest.metadata.pivot.y, 1.0 / 3.0);
        assert_eq!(manifest.metadata.frame_pivots[&1].x, 3.0);
        assert_eq!(manifest.metadata.frame_pivots[&1].y, 2.0);
    }

    #[test]
    fn cleanup_at_one_preserves_diagonals_even_at_low_alpha() {
        let mut image = RgbaImage::new(2, 2);
        image.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        assert_eq!(cleanup(&image, 1), RgbaImage::new(2, 2));
        image.put_pixel(1, 1, Rgba([1, 2, 3, 1]));
        assert_eq!(cleanup(&image, 1), image);
        assert_eq!(cleanup(&image, 2), RgbaImage::new(2, 2));
    }

    #[test]
    fn cleanup_removes_small_islands_and_normals_keep_source_alpha() {
        let mut image = RgbaImage::new(8, 5);
        image.put_pixel(0, 0, Rgba([255, 99, 22, 100]));
        for y in 1..4 {
            for x in 3..6 {
                image.put_pixel(x, y, Rgba([99, 99, 99, 128]));
            }
        }
        let clean = cleanup(&image, 1);
        assert_eq!(clean.get_pixel(0, 0)[3], 0);
        let normals = bevel_normals(&clean, 3);
        assert_eq!(normals.get_pixel(4, 2).0, [128, 128, 255, 128]);
        assert!(normals.get_pixel(3, 2)[0] < 128);
        assert_eq!(normals.get_pixel(0, 0)[3], 0);
    }
}
