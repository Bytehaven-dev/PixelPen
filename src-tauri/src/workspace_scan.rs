use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use image::{Rgba, RgbaImage};

use crate::{
    atlas::FrameRenderer,
    exporters::{
        media,
        tilemap::{layer_display, ordered_layers, sample_tile},
    },
    importers::{aseprite, extension, gif, open_png},
    project_io::{FileResult, open_project, run_file},
    schema::{
        ExportTarget, LayerKind, MAX_UNIQUE_CEL_PIXELS, PROJECT_EXTENSION, Project, TILE_INDEX_MASK,
        WorkspaceAsset, WorkspaceAssetKind, WorkspaceOutputKey, WorkspaceProfile, WorkspaceSyncStatus,
    },
    sync::{files_fresh, keyed_outputs, output_guard::output_identity, workspace_profile_outputs, ProfileOutputs},
};

const THUMB_SIDE: u32 = 32;
const RECENT_SIDE: u32 = 128;
const CACHE_ENTRIES: usize = 128;
const MAX_CACHED_PLAN_BYTES: usize = 64 * 1024;
static THUMBNAILS: LazyLock<Mutex<VecDeque<CachedThumbnail>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

struct CachedThumbnail {
    path: PathBuf,
    modified: SystemTime,
    length: u64,
    side: u32,
    preview: Arc<SourcePreview>,
}

// Only keep the tiny preview and source-derived data, never a decoded project.
struct SourcePreview {
    thumbnail: ProjectThumbnail,
    tag_count: usize,
    // None means the output list must be planned again, not an empty project.
    fixed_outputs: Option<ProfileOutputs>,
}

impl SourcePreview {
    fn plain(thumbnail: ProjectThumbnail) -> Self {
        Self {
            thumbnail,
            tag_count: 0,
            fixed_outputs: Some(Vec::new()),
        }
    }

    fn fixed_plan(outputs: &ProfileOutputs) -> bool {
        // Bound retained metadata even for profiles that expand into long PNG sequences.
        let mut bytes = 0;
        for (profile, paths, expected) in outputs {
            // Existing scenes, materials and prefabs can change the set of
            // outputs without changing the source PXP or its thumbnail.
            if expected.is_none() || matches!(profile.target, ExportTarget::GodotSpriteframes | ExportTarget::Unity2d) {
                return false;
            }
            bytes += std::mem::size_of::<WorkspaceProfile>()
                + profile.id.len()
                + profile.name.len()
                + profile.output_dir.len()
                + profile.first_file.as_ref().map_or(0, String::len);
            if bytes > MAX_CACHED_PLAN_BYTES {
                return false;
            }
            for path in paths {
                bytes += std::mem::size_of::<(PathBuf, u64, u64)>() + path.as_os_str().len();
                if bytes > MAX_CACHED_PLAN_BYTES {
                    return false;
                }
            }
        }
        true
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectThumbnail {
    width: u32,
    height: u32,
    frame_count: usize,
    png: Vec<u8>,
}

pub(crate) struct AssetPath {
    pub path: PathBuf,
    pub kind: WorkspaceAssetKind,
    pub modified: SystemTime,
    length: u64,
}

pub(crate) fn asset_paths(root: &Path) -> Result<Vec<AssetPath>, String> {
    let root = std::path::absolute(root).map_err(|error| error.to_string())?;
    if !root.is_dir() {
        return Err(format!("项目目录不存在：{}", root.display()));
    }
    let mut directories = vec![root];
    let mut assets = Vec::new();
    while let Some(directory) = directories.pop() {
        let entries = fs::read_dir(&directory)
            .map_err(|error| format!("无法扫描 {}：{error}", directory.display()))?;
        for entry in entries {
            crate::project_io::operation::checkpoint()?;
            let entry = entry
                .map_err(|error| format!("无法读取 {} 的目录项：{error}", directory.display()))?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|error| format!("无法检查 {}：{error}", path.display()))?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if [".git", "node_modules", "target"]
                    .into_iter()
                    .any(|name| entry.file_name().eq_ignore_ascii_case(name))
                {
                    continue;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    // Junctions and other reparse points can leave the selected directory or create cycles.
                    let metadata = fs::symlink_metadata(&path)
                        .map_err(|error| format!("无法检查 {}：{error}", path.display()))?;
                    if metadata.file_attributes() & 0x400 != 0 {
                        continue;
                    }
                }
                directories.push(path);
            } else if file_type.is_file() {
                let kind = if extension(&path, PROJECT_EXTENSION) {
                    WorkspaceAssetKind::Pxp
                } else if extension(&path, "aseprite") || extension(&path, "ase") {
                    WorkspaceAssetKind::Aseprite
                } else if extension(&path, "png") {
                    WorkspaceAssetKind::Png
                } else {
                    continue;
                };
                let metadata = entry
                    .metadata()
                    .map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
                let modified = metadata
                    .modified()
                    .map_err(|error| format!("无法读取 {} 的修改时间：{error}", path.display()))?;
                assets.push(AssetPath {
                    path,
                    kind,
                    modified,
                    length: metadata.len(),
                });
            }
        }
    }
    assets.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(assets)
}

pub fn scan(root: &Path) -> Result<Vec<WorkspaceAsset>, String> {
    let root = std::path::absolute(root).map_err(|error| error.to_string())?;
    let assets = asset_paths(&root)?;
    Ok(assets
        .into_iter()
        .map(|asset| {
            let display = |path: &Path| path.to_string_lossy().into_owned();
            let mut summary = WorkspaceAsset {
                path: display(&asset.path),
                relative_path: display(asset.path.strip_prefix(&root).unwrap_or(&asset.path)),
                name: asset
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                kind: asset.kind,
                modified_at_ms: asset
                    .modified
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
                sync_status: WorkspaceSyncStatus::Unconfigured,
                profiles: Vec::new(),
                width: None,
                height: None,
                frame_count: None,
                tag_count: None,
                thumbnail_png: None,
                error: None,
            };
            if let Err(error) = summarize(&asset, &mut summary) {
                summary.error = Some(error.to_string());
            }
            summary
        })
        .collect())
}

fn decode_preview(asset: &AssetPath, current: &mut Option<ProfileOutputs>) -> FileResult<SourcePreview> {
    if asset.kind == WorkspaceAssetKind::Png {
        let image = open_png(&asset.path, MAX_UNIQUE_CEL_PIXELS as u64)?;
        return Ok(SourcePreview::plain(image_thumbnail(image, THUMB_SIDE)?));
    }
    let project = match asset.kind {
        WorkspaceAssetKind::Aseprite => aseprite::import_for_review(&asset.path)?.project,
        _ => open_project(&asset.path)?,
    };
    let mut preview = SourcePreview::plain(project_thumbnail(&project, 0, THUMB_SIDE)?);
    preview.tag_count = project.manifest.tags.len();
    if asset.kind == WorkspaceAssetKind::Pxp {
        let outputs = workspace_profile_outputs(&project, &asset.path, asset.modified);
        if SourcePreview::fixed_plan(&outputs) {
            preview.fixed_outputs = Some(outputs);
        } else {
            // Use this scan's plan once, without retaining it in the thumbnail cache.
            *current = Some(outputs);
            preview.fixed_outputs = None;
        }
    }
    Ok(preview)
}

fn summarize(asset: &AssetPath, summary: &mut WorkspaceAsset) -> FileResult<()> {
    let mut current = None;
    let preview = cached_thumbnail(&asset.path, asset.modified, asset.length, THUMB_SIDE, || {
        decode_preview(asset, &mut current)
    })?;
    summary.width = Some(preview.thumbnail.width);
    summary.height = Some(preview.thumbnail.height);
    summary.frame_count = Some(preview.thumbnail.frame_count);
    summary.tag_count = Some(preview.tag_count);
    summary.thumbnail_png = Some(preview.thumbnail.png.clone());
    let refreshed;
    let outputs = match preview.fixed_outputs.as_ref().or(current.as_ref()) {
        Some(outputs) => outputs,
        None => {
            refreshed = workspace_profile_outputs(&open_project(&asset.path)?, &asset.path, asset.modified);
            &refreshed
        }
    };
    summary.profiles = outputs
        .iter()
        .map(|(profile, files, expected)| WorkspaceProfile {
            fresh: files_fresh(files, asset.modified) && expected.as_ref().is_some_and(|e| e.matches(files)),
            // A hard link or a directory alias can change without a PXP edit.
            output_keys: keyed_outputs(files.iter().take(profile.output_files.len()).cloned().collect())
                .unwrap_or_default().into_iter().map(|(path, key)| WorkspaceOutputKey {
                    key: key.to_string_lossy().into_owned(),
                    identity: output_identity(&path),
                }).collect(),
            ..profile.clone()
        })
        .collect();
    if !summary.profiles.is_empty() {
        summary.sync_status = if summary.profiles.iter().all(|p| p.fresh) {
            WorkspaceSyncStatus::Synced
        } else {
            WorkspaceSyncStatus::Stale
        };
    }
    Ok(())
}

fn image_thumbnail(image: RgbaImage, side: u32) -> FileResult<ProjectThumbnail> {
    let (width, height) = image.dimensions();
    let mut png = Vec::new();
    media::write_png(&mut png, &fit(image, side))?;
    Ok(ProjectThumbnail {
        width,
        height,
        frame_count: 1,
        png,
    })
}

fn project_thumbnail(project: &Project, frame: usize, side: u32) -> FileResult<ProjectThumbnail> {
    let manifest = &project.manifest;
    let image = if u64::from(manifest.width) * u64::from(manifest.height) <= 4 * 1024 * 1024
        && manifest.width <= 4096
        && manifest.height <= 4096
    {
        fit(
            FrameRenderer::new(project, None, None).diffuse(frame)?,
            side,
        )
    } else {
        sample_large_map(project, frame, side)
    };
    let mut png = Vec::new();
    media::write_png(&mut png, &image)?;
    Ok(ProjectThumbnail {
        width: manifest.width,
        height: manifest.height,
        frame_count: manifest.frames.len(),
        png,
    })
}

fn recent_thumbnail(path: &Path) -> FileResult<ProjectThumbnail> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() {
        return Err("无法预览该文件。".into());
    }
    // Look up the cache before decoding. The home screen needs no workspace scan or sync checks.
    let preview = cached_thumbnail(
        path,
        metadata.modified()?,
        metadata.len(),
        RECENT_SIDE,
        || {
            if extension(path, "png") {
                let image = open_png(path, MAX_UNIQUE_CEL_PIXELS as u64)?;
                return Ok(SourcePreview::plain(image_thumbnail(image, RECENT_SIDE)?));
            }
            let project = if extension(path, "gif") {
                gif::import(path)?
            } else if extension(path, "aseprite") || extension(path, "ase") {
                aseprite::import_for_review(path)?.project
            } else {
                open_project(path)?
            };
            let image = project_thumbnail(&project, project.manifest.active_frame, RECENT_SIDE)?;
            Ok(SourcePreview::plain(image))
        },
    )?;
    Ok(preview.thumbnail.clone())
}

#[tauri::command]
pub(crate) async fn recent_project_thumbnail(path: PathBuf) -> Result<ProjectThumbnail, String> {
    run_file(move || recent_thumbnail(&path)).await
}

fn thumbnail_cache<T>(entries: &Mutex<VecDeque<T>>) -> std::sync::MutexGuard<'_, VecDeque<T>> {
    // These are derived previews only. Discard the whole suspect cache and
    // render from the source file again, never reuse a partial entry.
    entries.lock().unwrap_or_else(|poisoned| {
        let mut cache = poisoned.into_inner();
        cache.clear();
        entries.clear_poison();
        crate::diagnostics::record("workspace.thumbnail_cache.reset");
        cache
    })
}

fn cached_thumbnail(
    path: &Path,
    modified: SystemTime,
    length: u64,
    side: u32,
    render: impl FnOnce() -> FileResult<SourcePreview>,
) -> FileResult<Arc<SourcePreview>> {
    {
        let mut cache = thumbnail_cache(&THUMBNAILS);
        if let Some(index) = cache.iter().position(|item| {
            item.path == path
                && item.modified == modified
                && item.length == length
                && item.side == side
        }) {
            let item = cache
                .remove(index)
                .ok_or("INTERNAL: Thumbnail cache entry unavailable.")?;
            let preview = Arc::clone(&item.preview);
            cache.push_back(item);
            return Ok(preview);
        }
    }
    let preview = Arc::new(render()?);
    let mut cache = thumbnail_cache(&THUMBNAILS);
    cache.retain(|item| item.path != path || item.side != side);
    if cache.len() >= CACHE_ENTRIES {
        cache.pop_front();
    }
    cache.push_back(CachedThumbnail {
        path: path.to_owned(),
        modified,
        length,
        side,
        preview: Arc::clone(&preview),
    });
    Ok(preview)
}

fn fit_size(w: u32, h: u32, side: u32) -> (u32, u32) {
    let longest = w.max(h);
    if longest <= side {
        (w, h)
    } else {
        (
            (u64::from(w) * u64::from(side) / u64::from(longest)).max(1) as u32,
            (u64::from(h) * u64::from(side) / u64::from(longest)).max(1) as u32,
        )
    }
}

fn fit(image: RgbaImage, side: u32) -> RgbaImage {
    let (w, h) = fit_size(image.width(), image.height(), side);
    if image.dimensions() == (w, h) {
        return image;
    }
    image::imageops::resize(&image, w, h, image::imageops::FilterType::Nearest)
}

fn sample_large_map(project: &Project, frame: usize, side: u32) -> RgbaImage {
    let manifest = &project.manifest;
    let (w, h) = fit_size(manifest.width, manifest.height, side);
    let mut thumb = RgbaImage::new(w, h);
    for layer in ordered_layers(&manifest.layers)
        .into_iter()
        .filter(|layer| layer.kind == LayerKind::Tilemap)
    {
        let (visible, layer_opacity) = layer_display(&manifest.layers, layer);
        if !visible || layer_opacity <= 0.0 {
            continue;
        }
        let entry = layer
            .tileset_id
            .as_deref()
            .and_then(|id| manifest.tilesets.iter().find(|set| set.id == id))
            .zip(
                manifest.frames[frame]
                    .cels
                    .get(&layer.id)
                    .and_then(|id| project.tilemap_store.get(id)),
            );
        let Some((set, cells)) = entry else {
            continue;
        };
        let tiles: HashMap<_, _> = set
            .tiles
            .iter()
            .map(|tile| (tile.index, &tile.cel_id))
            .collect();
        let map_cols = manifest.width.div_ceil(set.tile_w);
        for (x, y, pixel) in thumb.enumerate_pixels_mut() {
            let (sx, sy) = (x * manifest.width / w, y * manifest.height / h);
            let raw = cells[(sy / set.tile_h * map_cols + sx / set.tile_w) as usize];
            if let Some(tile) = tiles
                .get(&(raw & TILE_INDEX_MASK))
                .and_then(|id| project.tile_pixel_store.get(*id))
            {
                let color = sample_tile(
                    tile,
                    set.tile_w,
                    set.tile_h,
                    raw,
                    sx % set.tile_w,
                    sy % set.tile_h,
                );
                *pixel = Rgba(crate::blend::blend_pixel(
                    pixel.0,
                    color.0,
                    (layer_opacity * 100.0).round() as u8,
                    layer.blend_mode,
                ));
            }
        }
    }
    thumb
}

#[tauri::command]
pub async fn scan_workspace(root_dir: PathBuf) -> Result<Vec<WorkspaceAsset>, String> {
    run_file(move || Ok(scan(&root_dir)?)).await
}

// A folder action needs deterministic paths only. Decode and check disk versions at execution.
fn project_paths(root: &Path) -> Result<Vec<String>, String> {
    asset_paths(root)?
        .into_iter()
        .filter(|asset| asset.kind == WorkspaceAssetKind::Pxp)
        .map(|asset| {
            asset.path.into_os_string().into_string()
                .map_err(|_| "工程路径包含无法转换的字符。".to_string())
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn list_workspace_projects(root_dir: PathBuf) -> Result<Vec<String>, String> {
    run_file(move || Ok(project_paths(&root_dir)?)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_io::{read_project, write_project};
    use crate::schema::{BatchSyncStatus, ExportProfile};
    use crate::sync::{sync_workspace, workspace_sync_status};
    use std::io::Cursor;

    #[test]
    fn interrupted_thumbnail_cache_is_rebuilt_without_partial_entries() {
        let entries = Mutex::new(VecDeque::from([1]));
        assert!(std::panic::catch_unwind(|| {
            let mut guard = entries.lock().unwrap();
            guard.push_back(2);
            panic!("interrupted cache update");
        }).is_err());
        assert!(thumbnail_cache(&entries).is_empty());
        assert!(!entries.is_poisoned());
        thumbnail_cache(&entries).push_back(3);
        assert_eq!(thumbnail_cache(&entries).pop_front(), Some(3));
    }

    fn engine_project(path: &Path, target: ExportTarget, emission: bool) -> Project {
        let mut project = crate::exporters::test_support::project();
        let mut maps = project.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = emission;
        project.manifest.set_material_maps(maps);
        let profile: ExportProfile = serde_json::from_value(serde_json::json!({
            "id": "sprite", "name": "Sprite", "target": target, "baseName": "hero",
            "outputDir": "assets", "autoSyncOnSave": true, "engineOptions": {},
            "packingOptions": { "layout": "stripH", "pot": false, "padding": 0,
                "extrude": 0, "trim": false, "dedup": false, "layerSplit": "merged", "scale": 1 }
        })).unwrap();
        project.manifest.export_profiles = vec![profile];
        write_project(path, &project).unwrap();
        let first = sync_workspace(path.parent().unwrap(), true, false).unwrap();
        assert_eq!(first.entries[0].status, BatchSyncStatus::Synced, "{first:?}");
        project
    }

    fn rescan(path: &Path, project: &Project, status: WorkspaceSyncStatus) -> WorkspaceProfile {
        let asset = scan(path.parent().unwrap()).unwrap().into_iter()
            .find(|item| item.kind == WorkspaceAssetKind::Pxp).unwrap();
        assert_eq!(asset.error, None);
        let modified = fs::metadata(path).unwrap().modified().unwrap();
        assert_eq!(workspace_sync_status(project, path, modified), status);
        assert_eq!(asset.sync_status, status);
        assert_eq!(asset.profiles[0].fresh, status == WorkspaceSyncStatus::Synced);
        asset.profiles.into_iter().next().unwrap()
    }

    fn warm_preview(path: &Path) -> Arc<SourcePreview> {
        let meta = fs::metadata(path).unwrap();
        cached_thumbnail(&std::path::absolute(path).unwrap(), meta.modified().unwrap(),
            meta.len(), THUMB_SIDE, || panic!("workspace lost its cached thumbnail")).unwrap()
    }

    #[test]
    fn fix171r2_09_rescan_adds_and_removes_external_companions_without_rerendering() {
        use WorkspaceSyncStatus::{Stale, Synced};
        for (target, name) in [
            (ExportTarget::GodotSpriteframes, "hero_pbr.tscn"),
            (ExportTarget::Unity2d, "hero_pbr.mat"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("sprite.pxp");
            let project = engine_project(&path, target, false);
            let initial = rescan(&path, &project, Synced);
            let thumb = warm_preview(&path);
            assert!(!initial.output_files.iter().any(|file| file == name));
            let companion = temp.path().join("assets").join(name);
            fs::write(&companion, "external asset").unwrap();
            let stale = rescan(&path, &project, Stale);
            assert!(stale.file_count > initial.file_count);
            assert!(stale.output_files.iter().any(|file| file == name));
            let failed = sync_workspace(temp.path(), true, false).unwrap();
            assert_eq!(failed.entries[0].status, BatchSyncStatus::Failed);
            assert_eq!(fs::read_to_string(&companion).unwrap(), "external asset");
            fs::remove_file(&companion).unwrap();
            assert_eq!(rescan(&path, &project, Synced), initial);
            let skipped = sync_workspace(temp.path(), true, false).unwrap();
            assert_eq!(skipped.entries[0].status, BatchSyncStatus::Skipped);
            assert!(Arc::ptr_eq(&thumb, &warm_preview(&path)));
        }
    }

    #[test]
    fn fix171r2_09_rescan_refreshes_retired_godot_emission_once() {
        use WorkspaceSyncStatus::{Stale, Synced};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("sprite.pxp");
        let project = engine_project(&path, ExportTarget::GodotSpriteframes, false);
        let initial = rescan(&path, &project, Synced);
        let thumb = warm_preview(&path);
        let old = tempfile::tempdir().unwrap();
        engine_project(&old.path().join("sprite.pxp"), ExportTarget::GodotSpriteframes, true);
        let scene = root.join("assets/hero_pbr.tscn");
        fs::copy(old.path().join("assets/hero_pbr.tscn"), &scene).unwrap();
        let earlier = fs::metadata(&path).unwrap().modified().unwrap() - std::time::Duration::from_secs(20);
        fs::File::options().write(true).open(&scene).unwrap().set_modified(earlier).unwrap();
        assert!(fs::read_to_string(&scene).unwrap().contains("hero_e.png"));
        let stale = rescan(&path, &project, Stale);
        assert_eq!(stale.file_count, initial.file_count + 1);
        assert!(stale.output_files.iter().any(|name| name == "hero_pbr.tscn"));
        let result = sync_workspace(root, true, false).unwrap();
        assert_eq!(result.entries[0].status, BatchSyncStatus::Synced, "{result:?}");
        assert_eq!(result.entries[0].files.len(), stale.file_count);
        assert!(!fs::read_to_string(&scene).unwrap().contains("hero_e.png"));
        assert_eq!(rescan(&path, &project, Synced).output_files, stale.output_files);
        assert_eq!(sync_workspace(root, true, false).unwrap().entries[0].status, BatchSyncStatus::Skipped);
        fs::remove_file(&scene).unwrap();
        let removed = rescan(&path, &project, Synced);
        assert_eq!(removed.output_files, initial.output_files);
        assert!(removed.output_keys.iter().map(|item| &item.key)
            .eq(initial.output_keys.iter().map(|item| &item.key)));
        assert!(Arc::ptr_eq(&thumb, &warm_preview(&path)));
    }

    #[test]
    fn fix171r2_09_rescan_revalidates_unity_importer_and_accepts_repairs() {
        use WorkspaceSyncStatus::{Stale, Synced};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sprite.pxp");
        let project = engine_project(&path, ExportTarget::Unity2d, true);
        let importer = temp.path().join("assets/hero.png.meta");
        let original = fs::read_to_string(&importer).unwrap();
        let bad = original.replace("sRGBTexture: 1", "sRGBTexture: 0");
        assert_ne!(original, bad);
        let stamp = fs::metadata(&importer).unwrap().modified().unwrap();
        let change = |text: &str| {
            fs::write(&importer, text).unwrap();
            fs::File::options().write(true).open(&importer).unwrap().set_modified(stamp).unwrap();
        };
        change(&bad);
        let before = rescan(&path, &project, Stale);
        let thumb = warm_preview(&path);
        assert!(before.output_files.iter().any(|f| f == "hero.png.meta"));
        change(&original);
        let repaired = rescan(&path, &project, Synced);
        assert_eq!(before.output_files, repaired.output_files);
        assert_eq!(sync_workspace(temp.path(), true, false).unwrap().entries[0].status, BatchSyncStatus::Skipped);
        change(&bad);
        assert_eq!(rescan(&path, &project, Stale), before);
        assert_eq!(sync_workspace(temp.path(), true, false).unwrap().entries[0].status, BatchSyncStatus::Failed);
        assert_eq!(fs::read_to_string(&importer).unwrap(), bad);
        change(&original);
        assert_eq!(rescan(&path, &project, Synced), repaired);
        assert!(Arc::ptr_eq(&thumb, &warm_preview(&path)));
    }

    #[test]
    fn folder_actions_enumerate_only_sorted_projects_without_decoding() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("target")).unwrap();
        fs::create_dir(root.join("art")).unwrap();
        for name in ["b.pxp", "target/ignore.pxp", "art/a.PXP", "bad.png", "bad.ase"] {
            fs::write(root.join(name), b"invalid").unwrap();
        }
        let paths = project_paths(root).unwrap();
        assert_eq!(paths.len(), 2);
        assert!(Path::new(&paths[0]).ends_with("art/a.PXP"));
        assert!(Path::new(&paths[1]).ends_with("b.pxp"));
    }

    #[test]
    fn a_warm_workspace_preview_reuses_dimensions_and_rechecks_the_source_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image.png");
        RgbaImage::new(42, 17).save(&path).unwrap();
        let first = scan(dir.path()).unwrap().remove(0);
        let metadata = fs::metadata(&path).unwrap();
        let preview = cached_thumbnail(
            &std::path::absolute(&path).unwrap(),
            metadata.modified().unwrap(),
            metadata.len(),
            THUMB_SIDE,
            || panic!("cache hit decoded a file"),
        )
        .unwrap();
        assert_eq!(first.width, Some(preview.thumbnail.width));
        assert_eq!(first.height, Some(preview.thumbnail.height));
        assert_eq!(first.tag_count, Some(0));
        fs::write(&path, b"broken").unwrap();
        assert!(scan(dir.path()).unwrap()[0].error.is_some());
    }

    #[test]
    fn recent_preview_uses_saved_frame_without_changing_workspace_preview() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("多帧.pxp");
        let mut project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        project.manifest.active_frame = 2;
        write_project(&path, &project).unwrap();
        let original = fs::read(&path).unwrap();
        let workspace = scan(dir.path()).unwrap();
        let thumbnail = recent_thumbnail(&path).unwrap();
        assert_eq!(thumbnail.frame_count, project.manifest.frames.len());
        let renderer = FrameRenderer::new(&project, None, None);
        assert_eq!(
            image::load_from_memory(&thumbnail.png)
                .unwrap()
                .into_rgba8(),
            fit(renderer.diffuse(2).unwrap(), RECENT_SIDE)
        );
        assert_eq!(
            image::load_from_memory(workspace[0].thumbnail_png.as_ref().unwrap())
                .unwrap()
                .into_rgba8(),
            fit(renderer.diffuse(0).unwrap(), THUMB_SIDE)
        );
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn recent_preview_preserves_aspect_and_drops_stale_or_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sheet.png");
        let image = RgbaImage::from_pixel(320, 80, Rgba([18, 32, 127, 125]));
        image.save(&path).unwrap();
        let preview = recent_thumbnail(&path).unwrap();
        assert_eq!(
            (preview.width, preview.height, preview.frame_count),
            (320, 80, 1)
        );
        let scaled = image::load_from_memory(&preview.png).unwrap().into_rgba8();
        assert_eq!(scaled.dimensions(), (128, 32));
        assert_eq!(scaled.get_pixel(0, 0), image.get_pixel(0, 0));
        assert_eq!(recent_thumbnail(&path).unwrap().png, preview.png);
        fs::write(&path, b"bad png").unwrap();
        assert!(recent_thumbnail(&path).is_err());
        fs::remove_file(&path).unwrap();
        assert!(recent_thumbnail(&path).is_err());
    }
}
