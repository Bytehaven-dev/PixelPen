use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::{Path, PathBuf},
};

use image::RgbaImage;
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
        if let Some(error) = claims.errors.into_values().next() { return Err(error); }
        return execute_entry(&FolderEntry {
            path: path.to_owned(), relative_path: path.to_owned(), disk_version, outputs, error: None, failure_kind: None,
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
    let mut results = Vec::with_capacity(entries.len());
    for entry in entries {
        crate::project_io::operation::checkpoint()?;
        let result = execute_entry(&entry, definition);
        results.push((entry.path, result));
    }
    Ok(results)
}

fn execute_entry(entry: &FolderEntry, definition: &MacroDef) -> FileResult<Vec<ExportResult>> {
    if let Some(error) = &entry.error {
        return Err(entry.failure_kind.unwrap_or(crate::project_io::Kind::External).error(error));
    }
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
    let mut planned_meta = std::collections::HashMap::new();
    let mut modifies = false;
    for (index, step) in definition.steps.iter().enumerate() {
        crate::project_io::operation::checkpoint()?;
        if let StepEffect::Transform(changed) = apply_transform(project, step)? {
            modifies |= changed;
            continue;
        }
        let sync_cache = atlas::RenderCache::default();
        for (profile_index, profile) in project.manifest.export_profiles.iter().enumerate() {
            let stage = MacroBatch::stage(
                project,
                profile,
                profile_index,
                source_path,
                &mut planned_meta,
                Some(&sync_cache),
            )
            .map_err(|error| {
                let message = format!("{} · {error}", profile.name);
                error.context(message)
            })?;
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
        MacroStep::AutoTrim { margin } => trim_canvas(project, *margin, None)?,
        MacroStep::GenerateNormals { bevel } => generate_normals(project, *bevel, None)?,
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
    // Preserve the actual preflight disposition in a local/MCP batch. The
    // GUI sends approved inputs back for a fresh check, never a trusted code.
    #[serde(skip)]
    failure_kind: Option<crate::project_io::Kind>,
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
    // Keep registering the entire project even if an importer or an existing
    // destination fails inspection. A sibling project must not take its place.
    let mut inspected: Result<(), String> = Ok(());
    for (index, paths) in files {
        let profile = &project.manifest.export_profiles[index];
        let keyed = keyed_outputs(paths.into_iter().collect())?;
        inspected = inspected.and_then(|_| keyed.iter().try_for_each(|(file, key)| {
            // Folder approval only covers writes. Existing .meta files are inputs.
            if file.extension().is_some_and(|ext| ext == "meta")
                && crate::exporters::unity::prefab::existing_guid(file)?.is_some()
            {
                return Ok(());
            }
            outputs.push(FolderOutput {
                profile: profile.name.clone(), path: file.clone(), key: key.clone(),
                version: macro_output_version(file)?,
            });
            Ok(())
        }));
        owners.push(claims.register_keyed(Some(path), profile, Ok(keyed)));
    }
    inspected?;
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
        crate::project_io::operation::checkpoint()?;
        if asset.kind != crate::schema::WorkspaceAssetKind::Pxp { continue; }
        let path = asset.path;
        let expected = if let Some(chosen) = &mut selected {
            let Some(version) = chosen.remove(&path) else { continue; };
            Some(version)
        } else { None };
        let mut owners = Vec::new();
        let (disk_version, outputs, error, failure_kind) = match inspect_macro_source(&path, definition, &mut claims, &mut owners) {
            Ok((version, files)) => (version, files, None, None),
            Err(error) if selected.is_none() => (String::new(), Vec::new(), Some(error.to_string()), Some(error.kind)),
            Err(error) => return Err(error),
        };
        if expected.is_some_and(|value| value != disk_version) {
            return Err(format!("工程已变化，请重新预览。 / Project changed. Review again. {}", path.display()).into());
        }
        owner_lists.push(owners);
        entries.push(FolderEntry {
            relative_path: path.strip_prefix(&root)?.to_path_buf(),
            path, disk_version, outputs, error, failure_kind,
        });
    }
    if mark_conflicts {
        for (entry, owners) in entries.iter_mut().zip(owner_lists) {
            if let Some(error) = owners.iter().find_map(|owner| claims.errors.get(owner)) {
                entry.error = Some(error.to_string());
                entry.failure_kind = Some(error.kind);
            }
        }
    }
    if let Some(remaining) = selected {
        if !remaining.is_empty() { return Err("工程缺失，请重新预览。 / Project missing. Review again.".into()); }
        if let Some(error) = claims.errors.into_values().next() { return Err(error); }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    reports: Option<Vec<ExportResult>>,
}

fn export_errors(reports: &[ExportResult]) -> Option<String> {
    let mut errors = reports.iter().filter_map(|r| r.error.clone()).collect::<Vec<_>>();
    if errors.is_empty() { return None; }
    // Failed rows list files that could not be restored, already named in the error.
    let files = reports.iter().filter(|r| r.success).flat_map(|r| &r.files).cloned().collect::<Vec<_>>();
    if !files.is_empty() { errors.push(format!("已导出文件 / Already exported: {}", files.join(", "))); }
    Some(errors.join("\n"))
}

#[tauri::command]
pub(crate) async fn run_folder_macro_file(
    entry: FolderEntry, definition: MacroDef,
) -> Result<FolderResult, String> {
    run_file(move || {
        let results = execute_entry(&entry, &definition)?;
        let error = export_errors(&results);
        Ok(FolderResult {
            disk_version: disk_version(&entry.path)?,
            reports: error.is_some().then_some(results),
            error,
        })
    }).await
}

fn trim_canvas(project: &mut Project, margin: u32, scope: Option<&str>) -> FileResult<bool> {
    let manifest = &project.manifest;
    let (width, height) = (manifest.width, manifest.height);
    // The scope selects the pixels that determine the bounds. The crop
    // itself changes the shared canvas, including every material and grid.
    let scoped = scope
        .map(|query| crate::agent_ops::resolve_raster_layer_id(project, Some(query)))
        .transpose()?
        .map(|layer| {
            manifest.frames.iter()
                .filter_map(|frame| frame.cels.get(&layer).map(String::as_str))
                .collect::<BTreeSet<_>>()
        });
    let raster_layers: BTreeSet<_> = manifest
        .layers
        .iter()
        .filter(|layer| layer.kind == LayerKind::Raster)
        .map(|layer| layer.id.as_str())
        .collect();
    let tile_layers: BTreeMap<String, (u32, u32)> = manifest
        .layers
        .iter()
        .filter(|layer| layer.kind == LayerKind::Tilemap)
        .filter_map(|layer| {
            let set = manifest
                .tilesets
                .iter()
                .find(|set| Some(set.id.as_str()) == layer.tileset_id.as_deref())?;
            Some((layer.id.clone(), (set.tile_w, set.tile_h)))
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
    let w_usize = width as usize;
    let h_usize = height as usize;
    for id in &cels {
        crate::project_io::operation::checkpoint()?;
        if scoped.as_ref().is_some_and(|ids| !ids.contains(id.as_str())) {
            continue;
        }
        let pixels = project
            .cel_store
            .get(id)
            .ok_or("宏自动裁切缺少 RGBA 像素。")?;
        let mut left = width;
        let mut top = height;
        let mut right = 0u32;
        let mut bottom = 0u32;
        for y in 0..h_usize {
            let row = &pixels[y * w_usize * 4..(y + 1) * w_usize * 4];
            let mut row_left = w_usize;
            for x in 0..w_usize {
                if row[x * 4 + 3] != 0 {
                    row_left = x;
                    break;
                }
            }
            if row_left < w_usize {
                let mut row_right = row_left + 1;
                for x in (row_left..w_usize).rev() {
                    if row[x * 4 + 3] != 0 {
                        row_right = x + 1;
                        break;
                    }
                }
                let y32 = y as u32;
                left = left.min(row_left as u32);
                top = top.min(y32);
                right = right.max(row_right as u32);
                bottom = bottom.max(y32 + 1);
            }
        }
        if left < right {
            extend_bounds(
                &mut bounds,
                Rect {
                    x: left,
                    y: top,
                    w: right - left,
                    h: bottom - top,
                },
            );
        }
    }
    for frame in manifest.frames.iter().filter(|_| scoped.is_none()) {
        crate::project_io::operation::checkpoint()?;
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
    if scoped.is_none()
        && manifest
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
        crate::project_io::operation::checkpoint()?;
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

pub(crate) fn cleanup(image: &RgbaImage, limit: u32) -> RgbaImage {
    let (w, h) = (image.width() as usize, image.height() as usize);
    let raw = image.as_raw();
    let mut result: Option<RgbaImage> = None;
    let mut visited = vec![0u64; (w * h).div_ceil(64)];
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();
    let mut island: Vec<usize> = Vec::new();
    let mark = |visited: &mut [u64], idx: usize| -> bool {
        let word = &mut visited[idx >> 6];
        let bit = 1u64 << (idx & 63);
        let was_set = *word & bit != 0;
        *word |= bit;
        was_set
    };
    for sy in 0..h {
        for sx in 0..w {
            let start = sy * w + sx;
            if raw[start * 4 + 3] == 0 || mark(&mut visited, start) {
                continue;
            }
            queue.push_back((sx, sy));
            island.clear();
            let mut area = 0u32;
            while let Some((x, y)) = queue.pop_front() {
                area += 1;
                if area <= limit {
                    island.push(y * w + x);
                }
                for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                    let row_base = ny * w;
                    for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                        let next = row_base + nx;
                        if raw[next * 4 + 3] != 0 && !mark(&mut visited, next) {
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }
            if area <= limit {
                let out = result.get_or_insert_with(|| image.clone()).as_mut();
                for id in island.drain(..) {
                    out[id * 4..id * 4 + 4].fill(0);
                }
            }
        }
    }
    result.unwrap_or_else(|| image.clone())
}

pub(crate) fn auto_trim(project: &mut Project, margin: u32, layer: Option<&str>) -> FileResult<bool> {
    trim_canvas(project, margin, layer)
}

pub(crate) fn generate_normals(project: &mut Project, bevel: u32, only_frame: Option<usize>) -> FileResult<bool> {
    use crate::schema::{AttachmentZOrder, LayerKind};
    use std::hash::{DefaultHasher, Hasher};

    // Only the normal step uses the sprite silhouette. Other macro steps and
    // project saves must keep the original 3D visibility and layer selection.
    let sprite = project.manifest.sprite_view().map(|view| project.with_manifest(view));
    let manifest = sprite.as_ref().map_or(&project.manifest, |p| &p.manifest);
    if only_frame.is_some_and(|frame| frame >= manifest.frames.len()) {
        return Err("generateNormals 帧索引越界。".into());
    }
    if manifest.width > MAX_SIDE || manifest.height > MAX_SIDE {
        return Err("生成法线需要工程画布的宽高均不超过 1024 像素。".into());
    }
    // A linked frame can occur anywhere in the selection. Order overrides can
    // change coverage and height even when every source cel is identical.
    let layers: Vec<_> = manifest.layers.iter()
        .filter(|l| l.visible && l.opacity > 0 && l.kind != LayerKind::Reference)
        .collect();
    let mut batches = BTreeMap::new();
    for (i, frame) in manifest.frames.iter().enumerate() {
        if only_frame.is_some_and(|only| only != i) {
            continue;
        }
        let key: Vec<_> = layers.iter().map(|layer| {
            let order = match layer.frame_order.get(&i) {
                None => 0,
                Some(AttachmentZOrder::Front) => 1,
                Some(AttachmentZOrder::Back) => 2,
            };
            (frame.cels.get(&layer.id), order)
        }).collect();
        batches.entry(key).or_insert_with(Vec::new).push(i);
    }

    let mut maps = manifest.effective_material_maps().into_owned();
    let render = FrameRenderer::new(project, None, None);
    let sprite_render = sprite.as_ref().map(|view| FrameRenderer::new(view, None, None));
    let height_layers = normal_height_layers(&manifest.layers);
    let mut generated = BTreeMap::new();
    let mut by_content = BTreeMap::<u64, Vec<String>>::new();
    let mut serial = 0;
    let mut changed = false;
    let frame_area = (manifest.width * manifest.height) as usize;
    let batch_list: Vec<Vec<usize>> = batches.into_values().collect();
    let compute_batch = |indices: &[usize]| -> FileResult<Option<Vec<u8>>> {
        crate::project_io::checkpoint()?;
        let i = indices[0];
        let diffuse = match &sprite_render {
            Some(renderer) => renderer.diffuse(i)?,
            None => render.diffuse(i)?,
        };
        if !diffuse.as_raw().chunks_exact(4).any(|p| p[3] != 0) {
            // No silhouette: keep both missing and hand-painted frames intact.
            return Ok(None);
        }
        let offsets = if let Some(layers) = &height_layers {
            let field = crate::blend::composite_layers(project, i, Default::default(), Some(layers))?;
            Some(
                field
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|p| ((f64::from(p[0]) - 128.0) * f64::from(p[3]) / (7.0 * 255.0)) as f32)
                    .collect::<Vec<_>>(),
            )
        } else {
            None
        };
        Ok(Some(
            bevel_normals(
                &diffuse,
                bevel,
                &manifest.tile_config,
                maps.normal_invert_y,
                offsets.as_deref(),
            )
            .into_raw(),
        ))
    };
    let workers = if batch_list.len() >= 2 {
        std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1)
            .min(batch_list.len())
            .min(4)
    } else {
        1
    };
    let computed: Vec<FileResult<Option<Vec<u8>>>> = if workers > 1 {
        let op = crate::project_io::operation::current();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let slots: std::sync::Mutex<Vec<Option<FileResult<Option<Vec<u8>>>>>> =
            std::sync::Mutex::new((0..batch_list.len()).map(|_| None).collect());
        std::thread::scope(|scope| {
            for _ in 0..workers {
                let op = op.clone();
                let next = &next;
                let batch_list = &batch_list;
                let slots = &slots;
                let compute_batch = &compute_batch;
                scope.spawn(move || {
                    crate::project_io::operation::with_inherited(op, || loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= batch_list.len() {
                            break;
                        }
                        let res = compute_batch(&batch_list[idx]);
                        let err = res.is_err();
                        if let Ok(mut guard) = slots.lock() {
                            guard[idx] = Some(res);
                        }
                        if err {
                            break;
                        }
                    });
                });
            }
        });
        slots
            .into_inner()
            .unwrap_or_default()
            .into_iter()
            .map(|slot| slot.unwrap_or_else(|| Err("CANCELLED: Local operation withdrawn.".into())))
            .collect()
    } else {
        batch_list.iter().map(|indices| compute_batch(indices)).collect()
    };
    for (indices, raw) in batch_list.into_iter().zip(computed) {
        let Some(raw) = raw? else {
            continue;
        };
        changed |= !maps.normal_enabled;
        let mut matching = None;
        let mut replace = Vec::new();
        let mut checked = BTreeMap::new();
        for index in indices {
            let frame = &manifest.frames[index].id;
            if let Some(id) = maps.cels.normal.get(frame)
                && *checked.entry(id.clone()).or_insert_with(|| project.cel_store.get(id) == Some(&raw))
            {
                matching = Some(id.clone());
                continue;
            }
            replace.push(frame);
        }
        if replace.is_empty() {
            continue;
        }
        // Different inputs can still yield the same normal. Confirm bytes on
        // hash hits, and never overwrite a shared source buffer in place.
        let id = if let Some(id) = matching {
            id
        } else {
            let mut hash = DefaultHasher::new();
            hash.write(&raw);
            let bucket = by_content.entry(hash.finish()).or_default();
            if let Some(id) = bucket.iter().find(|id| generated.get(*id) == Some(&raw)) {
                id.clone()
            } else {
                if generated.len() >= MAX_UNIQUE_CEL_PIXELS / frame_area {
                    return Err("宏生成的法线像素超出工程总量上限。".into());
                }
                while project.cel_store.contains_key(&format!("macro-normal-{serial}")) {
                    serial += 1;
                }
                let id = insert_cel(&mut generated, "macro-normal", &mut serial, raw);
                bucket.push(id.clone());
                id
            }
        };
        changed = true;
        for frame in replace {
            maps.cels.normal.insert(frame.clone(), id.clone());
        }
    }
    if !changed { return Ok(false); }
    maps.normal_enabled = true;
    let previous_maps = project.manifest.material_maps.take();
    let previous_normal = std::mem::take(&mut project.manifest.normal_map);
    project.manifest.set_material_maps(maps);
    // Validate actual final references before publishing any generated pixels.
    if let Err(error) = prune_cels(project) {
        project.manifest.material_maps = previous_maps;
        project.manifest.normal_map = previous_normal;
        return Err(error);
    }
    project.cel_store.extend(generated);
    Ok(true)
}

fn normal_height_layers(layers: &[crate::schema::Layer]) -> Option<Vec<crate::schema::Layer>> {
    use crate::schema::Layer;

    if !layers.iter().any(|l| l.visible && l.height_bias.unwrap_or_default() != 0) {
        return None;
    }
    let by_id: BTreeMap<_, _> = layers.iter().map(|l| (&l.id, l)).collect();
    Some(layers.iter().map(|layer| {
        let mut bias = i32::from(layer.height_bias.unwrap_or_default());
        let mut parent = layer.parent_id.as_ref();
        for _ in 0..layers.len() {
            let Some(group) = parent.and_then(|id| by_id.get(id)) else { break };
            bias += i32::from(group.height_bias.unwrap_or_default());
            parent = group.parent_id.as_ref();
        }
        // Only copy fields that affect coverage. Reference images, effects and
        // color blending are excluded from the editor's height pass.
        Layer {
            id: layer.id.clone(),
            parent_id: layer.parent_id.clone(),
            kind: layer.kind,
            visible: layer.visible,
            opacity: layer.opacity,
            clipping_mask: layer.clipping_mask,
            group_mode: layer.group_mode,
            frame_order: layer.frame_order.clone(),
            tileset_id: layer.tileset_id.clone(),
            height_bias: Some(bias.clamp(-16, 16) as i8),
            ..Default::default()
        }
    }).collect())
}

fn bevel_normals(
    image: &RgbaImage, bevel: u32, tile: &crate::schema::TileConfig, invert_y: bool,
    offsets: Option<&[f32]>,
) -> RgbaImage {
    // Match the editor's distance field. Include the gradient's adjacent sample
    // and repeat tiny patterns as many times as the bevel reaches.
    let radius = bevel as usize + 1;
    let pad_x = if tile.wrap_x { radius } else { 0 };
    let pad_y = if tile.wrap_y { radius } else { 0 };
    let (width, height) = (image.width() as usize + 2 * pad_x, image.height() as usize + 2 * pad_y);
    let samples = |size: u32, pad: usize| -> Vec<u32> {
        (0..size as usize + 2 * pad)
            .map(|i| (i as i32 - pad as i32).rem_euclid(size as i32) as u32)
            .collect()
    };
    let columns = samples(image.width(), pad_x);
    let rows = samples(image.height(), pad_y);
    let stride = width + 2;
    let img_w = image.width() as usize;
    let img_raw = image.as_raw();
    let mut vertical = vec![0u32; stride * (height + 2)];
    let mut heights = vec![0.0f32; vertical.len()];
    // Row-major top-down and bottom-up passes keep memory access sequential.
    let mut nearest = vec![0u32; width];
    for y in 1..=height {
        let src_row_off = rows[y - 1] as usize * img_w;
        let dst_row = &mut vertical[y * stride + 1..y * stride + 1 + width];
        let y32 = y as u32;
        for x in 0..width {
            let idx = (src_row_off + columns[x] as usize) * 4 + 3;
            if img_raw[idx] == 0 {
                nearest[x] = y32;
            }
            let d = y32 - nearest[x];
            dst_row[x] = d * d;
        }
    }
    nearest.fill((height + 1) as u32);
    for y in (1..=height).rev() {
        let dst_row = &mut vertical[y * stride + 1..y * stride + 1 + width];
        let y32 = y as u32;
        for x in 0..width {
            if dst_row[x] == 0 {
                nearest[x] = y32;
            } else {
                let d = nearest[x] - y32;
                let sq = d * d;
                if sq < dst_row[x] {
                    dst_row[x] = sq;
                }
            }
        }
    }
    let bevel = f64::from(bevel);
    let mut sites = vec![0usize; stride];
    let mut crossings = vec![f64::INFINITY; stride + 1];
    crossings[0] = f64::NEG_INFINITY;
    for y in 1..=height {
        let row = y * stride;
        let mut end = 0;
        crossings[1] = f64::INFINITY;
        // Lower envelope of the column distance parabolas, matching the editor's silhouette distance transform.
        for x in 1..stride {
            let vx = vertical[row + x] as usize;
            let crossing = |prev: usize| {
                ((vx + x * x) as f64 - (vertical[row + prev] as usize + prev * prev) as f64)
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
            let distance = ((vertical[row + nearest] as usize + x.abs_diff(nearest).pow(2)) as f64).sqrt();
            let t = ((distance - 0.5) / bevel).clamp(0.0, 1.0);
            heights[row + x] = (bevel * t * t * (3.0 - 2.0 * t)) as f32;
            if distance != 0.0 && let Some(offsets) = offsets {
                let sample = rows[y - 1] as usize * img_w + columns[x - 1] as usize;
                heights[row + x] += offsets[sample];
            }
        }
    }
    let origin = (pad_y + 1) * stride + pad_x + 1;
    // Apply the direction before rounding to keep shallow slopes byte-exact.
    let y_direction = if invert_y { -0.5 } else { 0.5 };
    let mut out = vec![0u8; img_raw.len()];
    let img_h = image.height() as usize;
    for y in 0..img_h {
        let h_row = origin + y * stride;
        let px_row = y * img_w * 4;
        for x in 0..img_w {
            let alpha = img_raw[px_row + x * 4 + 3];
            if alpha == 0 {
                continue;
            }
            let i = h_row + x;
            let nx = (f64::from(heights[i - 1]) - f64::from(heights[i + 1])) * 0.5;
            let ny = (f64::from(heights[i + stride]) - f64::from(heights[i - stride])) * y_direction;
            let z = (nx * nx + ny * ny + 1.0).sqrt().recip();
            let encode = |n: f64| ((n * 0.5 + 0.5) * 255.0).round() as u8;
            let dst = px_row + x * 4;
            out[dst] = encode(nx * z);
            out[dst + 1] = encode(ny * z);
            out[dst + 2] = encode(z);
            out[dst + 3] = alpha;
        }
    }
    RgbaImage::from_raw(image.width(), image.height(), out)
        .unwrap_or_else(|| RgbaImage::new(image.width(), image.height()))
}

#[tauri::command]
pub async fn run_macro(request: Request<'_>) -> Result<Response, RunMacroError> {
    let data = copy_request_body(request)?;
    run_file::<_, RunMacroError>(move || {
        let (project, definition, path) = decode_macro_packet(&data)?;
        let mut owned = project.into_owned();
        let reports = execute(
            &mut owned,
            &definition,
            path.as_deref().map(Path::new),
            None,
        )?;
        Ok(macro_response(&owned, reports))
    })
    .await?
}

// Keep the existing string rejection for previews and preflight errors. Only
// desktop execution can fail after a previous profile has already committed.
#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub enum RunMacroError {
    Message(String),
    Publication { code: &'static str, detail: Vec<ExportResult> },
}

impl From<crate::project_io::CommandError> for RunMacroError {
    fn from(error: crate::project_io::CommandError) -> Self {
        Self::Message(error.into())
    }
}

fn macro_response(project: &Project, reports: Vec<ExportResult>) -> Result<Response, RunMacroError> {
    if reports.iter().any(|report| !report.success) {
        return Err(RunMacroError::Publication { code: "EXPORT_FAILED", detail: reports });
    }
    project_response(project).map_err(|error| {
        if reports.is_empty() {
            RunMacroError::from(crate::project_io::CommandError::from(error))
        } else {
            // Publication succeeded, but sending the transformed project failed.
            RunMacroError::Publication { code: error.code(), detail: reports }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_macro_error_keeps_commits_and_uncertain_rollbacks_separate() {
        let project = crate::exporters::test_support::project();
        let row = |id: &str, success: bool| ExportResult {
            profile_id: id.into(), profile_name: id.into(), success, elapsed_ms: 1,
            files: vec![format!("{id}.png")],
            error: (!success).then(|| "rollback failed".to_owned()),
            code: (!success).then_some("IO"),
        };
        let error = macro_response(&project, vec![row("a", true), row("b", false)]).err().unwrap();
        let payload = serde_json::to_value(error).unwrap();
        assert_eq!(payload["code"], "EXPORT_FAILED");
        assert_eq!(payload["detail"][0]["success"], true);
        assert_eq!(payload["detail"][0]["files"][0], "a.png");
        assert_eq!(payload["detail"][1]["success"], false);
        assert_eq!(payload["detail"][1]["profileId"], "b");
        assert_eq!(payload["detail"][1]["files"][0], "b.png");
        assert!(macro_response(&project, vec![row("a", true)]).is_ok());
        assert!(macro_response(&project, vec![]).is_ok());
    }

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
    fn normal_bake_tracks_slot_order_and_skips_blank_frames_without_detaching_links() {
        use crate::schema::{AttachmentZOrder, GroupMode, Layer, MaterialMapsData};

        let mut project = crate::exporters::test_support::project();
        let manifest = &mut project.manifest;
        manifest.width = 9;
        manifest.height = 7;
        manifest.active_frame = 0;
        manifest.active_layer = 0;
        manifest.tags.clear();
        manifest.metadata = Default::default();
        manifest.tile_config.wrap_x = true;
        manifest.tile_config.wrap_y = true;
        let raster = |id: &str| Layer {
            id: id.into(), name: id.into(), visible: true, opacity: 100, ..Default::default()
        };
        manifest.layers = vec![
            raster("base"),
            Layer {
                kind: LayerKind::Group,
                group_mode: Some(GroupMode::Slot),
                frame_order: [(1, AttachmentZOrder::Back)].into(),
                height_bias: Some(4),
                ..raster("slot")
            },
            Layer {
                parent_id: Some("slot".into()), height_bias: Some(2), ..raster("ridge")
            },
        ];
        manifest.frames.truncate(5);
        for (i, frame) in manifest.frames.iter_mut().enumerate() {
            frame.id = format!("f{i}");
            frame.cels.clear();
            if i < 3 {
                frame.cels = [("base".into(), "base".into()), ("ridge".into(), "top".into())].into();
            }
        }
        let mut maps = MaterialMapsData { normal_invert_y: true, ..Default::default() };
        maps.cels.normal.insert("f3".into(), "hand".into());
        manifest.set_material_maps(maps);
        let mut top = vec![0; 9 * 7 * 4];
        top[..9 * 3 * 4].fill(255);
        project.cel_store = [
            ("base".into(), vec![255; 9 * 7 * 4]),
            ("top".into(), top),
            ("hand".into(), vec![61; 9 * 7 * 4]),
        ].into();
        assert!(!generate_normals(&mut project, 3, Some(3)).unwrap());
        assert!(!project.manifest.normal_map.enabled);
        assert!(generate_normals(&mut project, 3, None).unwrap());
        let track = &project.manifest.normal_map.cels;
        assert_eq!(track["f0"], track["f2"]);
        assert_ne!(track["f0"], track["f1"]);
        assert_eq!(&project.cel_store[&track["f0"]][..4], &[128, 7, 168, 255]);
        assert_eq!(&project.cel_store[&track["f1"]][..4], &[128, 128, 255, 255]);
        assert_eq!(track["f3"], "hand");
        assert!(!track.contains_key("f4"));
        assert!(!generate_normals(&mut project, 3, None).unwrap());
    }

    #[test]
    fn cleanup_at_one_preserves_diagonals_even_at_low_alpha() {
        use image::Rgba;
        let mut image = RgbaImage::new(2, 2);
        image.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        assert_eq!(cleanup(&image, 1), RgbaImage::new(2, 2));
        image.put_pixel(1, 1, Rgba([1, 2, 3, 1]));
        assert_eq!(cleanup(&image, 1), image);
        assert_eq!(cleanup(&image, 2), RgbaImage::new(2, 2));
    }

    #[test]
    fn cleanup_removes_small_islands_and_normals_keep_source_alpha() {
        use image::Rgba;
        let mut image = RgbaImage::new(8, 5);
        image.put_pixel(0, 0, Rgba([255, 99, 22, 100]));
        for y in 1..4 {
            for x in 3..6 {
                image.put_pixel(x, y, Rgba([99, 99, 99, 128]));
            }
        }
        let clean = cleanup(&image, 1);
        assert_eq!(clean.get_pixel(0, 0)[3], 0);
        let normals = bevel_normals(&clean, 3, &Default::default(), false, None);
        assert_eq!(normals.get_pixel(4, 2).0, [128, 128, 255, 128]);
        assert!(normals.get_pixel(3, 2)[0] < 128);
        assert_eq!(normals.get_pixel(0, 0)[3], 0);
    }
}
