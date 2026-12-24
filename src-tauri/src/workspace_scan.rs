use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use image::{Rgba, RgbaImage};

use crate::{
    atlas::FrameRenderer,
    exporters::{
        media,
        tilemap::{layer_display, ordered_layers, sample_tile},
    },
    importers::{aseprite, extension, open_png},
    project_io::{open_project, run_file, FileResult},
    schema::{
        LayerKind, Project, WorkspaceAsset, WorkspaceAssetKind, WorkspaceSyncStatus,
        MAX_UNIQUE_CEL_PIXELS, PROJECT_EXTENSION, TILE_INDEX_MASK,
    },
    sync::workspace_profiles,
};

const THUMB_SIDE: u32 = 32;
const CACHE_ENTRIES: usize = 128;
static THUMBNAILS: LazyLock<Mutex<VecDeque<Thumbnail>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

struct Thumbnail {
    path: PathBuf,
    modified: SystemTime,
    length: u64,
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

fn summarize(asset: &AssetPath, summary: &mut WorkspaceAsset) -> FileResult<()> {
    if asset.kind == WorkspaceAssetKind::Png {
        let image = open_png(&asset.path, MAX_UNIQUE_CEL_PIXELS as u64)?;
        summary.width = Some(image.width());
        summary.height = Some(image.height());
        summary.frame_count = Some(1);
        summary.tag_count = Some(0);
        summary.thumbnail_png = Some(thumbnail(asset, || Ok(fit(image)))?);
        return Ok(());
    }
    let project = match asset.kind {
        WorkspaceAssetKind::Aseprite => aseprite::import(&asset.path)?,
        _ => open_project(&asset.path)?,
    };
    let manifest = &project.manifest;
    summary.width = Some(manifest.width);
    summary.height = Some(manifest.height);
    summary.frame_count = Some(manifest.frames.len());
    summary.tag_count = Some(manifest.tags.len());
    if asset.kind == WorkspaceAssetKind::Pxp {
        summary.profiles = workspace_profiles(&project, &asset.path, asset.modified);
        if !summary.profiles.is_empty() {
            summary.sync_status = if summary.profiles.iter().all(|p| p.fresh) {
                WorkspaceSyncStatus::Synced
            } else {
                WorkspaceSyncStatus::Stale
            };
        }
    }
    summary.thumbnail_png = Some(thumbnail(asset, || {
        if u64::from(manifest.width) * u64::from(manifest.height) <= 4 * 1024 * 1024
            && manifest.width <= 4096
            && manifest.height <= 4096
        {
            Ok(fit(FrameRenderer::new(&project, None, None).diffuse(0)?))
        } else {
            Ok(sample_large_map(&project))
        }
    })?);
    Ok(())
}

fn thumbnail(
    asset: &AssetPath,
    render: impl FnOnce() -> FileResult<RgbaImage>,
) -> FileResult<Vec<u8>> {
    {
        let mut cache = THUMBNAILS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(index) = cache.iter().position(|item| {
            item.path == asset.path
                && item.modified == asset.modified
                && item.length == asset.length
        }) {
            let item = cache
                .remove(index)
                .expect("cache index came from the locked list");
            let png = item.png.clone();
            cache.push_back(item);
            return Ok(png);
        }
    }
    let mut png = Vec::new();
    media::write_png(&mut png, &render()?)?;
    let mut cache = THUMBNAILS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    cache.retain(|item| item.path != asset.path);
    if cache.len() >= CACHE_ENTRIES {
        cache.pop_front();
    }
    cache.push_back(Thumbnail {
        path: asset.path.clone(),
        modified: asset.modified,
        length: asset.length,
        png: png.clone(),
    });
    Ok(png)
}

fn fit_size(w: u32, h: u32) -> (u32, u32) {
    let longest = w.max(h);
    if longest <= THUMB_SIDE {
        (w, h)
    } else {
        (
            (u64::from(w) * u64::from(THUMB_SIDE) / u64::from(longest)).max(1) as u32,
            (u64::from(h) * u64::from(THUMB_SIDE) / u64::from(longest)).max(1) as u32,
        )
    }
}

fn fit(image: RgbaImage) -> RgbaImage {
    let (w, h) = fit_size(image.width(), image.height());
    if image.dimensions() == (w, h) {
        return image;
    }
    image::imageops::resize(&image, w, h, image::imageops::FilterType::Nearest)
}

fn sample_large_map(project: &Project) -> RgbaImage {
    let manifest = &project.manifest;
    let (w, h) = fit_size(manifest.width, manifest.height);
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
                manifest.frames[0]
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
