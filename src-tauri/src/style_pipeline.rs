use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::agent_ops::{self, AgentOp, ImageImportMode};
use crate::atlas::FrameRenderer;
use crate::exporters::media;
use crate::importers;
use crate::project_io::{disk_version, open_project, run_file, write_project_archive, FileResult};
use crate::schema::{LayerKind, OutlineMode, Project, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS};
use crate::sync::{directory_key, validate_component};

mod resize;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StylePipelineOptions {
    /// Input asset file or directory containing PNG, GIF, Aseprite or PXP files.
    pub input_path: PathBuf,
    /// Output directory where unified `.pxp` projects (and optional `.png` previews) are written.
    pub output_dir: PathBuf,
    /// Optional target max canvas side (e.g. 32 or 64) for crisp pixelation downsampling.
    #[serde(default)]
    pub target_side: Option<u32>,
    /// Use smart-slice auto-detection on sprite sheet PNGs.
    #[serde(default)]
    pub smart_slice: bool,
    /// Master palette hex colors (`#rrggbb`). If empty and `palette_from` is set, reads from that `.pxp`.
    #[serde(default)]
    pub palette: Vec<String>,
    /// Optional reference `.pxp` file whose palette is copied as the master palette.
    #[serde(default)]
    pub palette_from: Option<PathBuf>,
    /// Snap semi-transparent edges (`alpha < 128 -> 0, >= 128 -> 255`).
    #[serde(default = "default_true")]
    pub snap_alpha: bool,
    /// Remove isolated stray pixel islands up to this size (e.g. 1 or 2; 0 disables).
    #[serde(default = "default_one")]
    pub cleanup_max_island: u32,
    /// Optional unified 1px outline color (`#rrggbb`).
    #[serde(default)]
    pub outline_color: Option<String>,
    /// Outline style (`solid` or `selOut`).
    #[serde(default = "default_outline_mode")]
    pub outline_mode: OutlineMode,
    /// Trim transparent margins with this pixel margin (`None` skips auto-trim).
    #[serde(default)]
    pub auto_trim_margin: Option<u32>,
    /// Also export flattened PNG preview(s) alongside `.pxp`.
    #[serde(default = "default_true")]
    pub export_png: bool,
}

fn default_true() -> bool {
    true
}

fn default_one() -> u32 {
    1
}

fn default_outline_mode() -> OutlineMode {
    OutlineMode::Solid
}

// The desktop dialog supplies its hidden color even in adaptive outline mode.
// CLI and MCP may request this mode without specifying an explicit color.
pub(crate) const SEL_OUT_COLOR: &str = "#181425";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StylePipelineEntry {
    pub input: String,
    pub output_pxp: Option<String>,
    pub output_png: Option<String>,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub success: bool,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StylePipelineReport {
    pub processed: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub palette_size: usize,
    pub entries: Vec<StylePipelineEntry>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetOutput {
    input: PathBuf,
    input_key: PathBuf,
    input_version: String,
    directory_key: PathBuf,
    output_pxp: PathBuf,
    output_png: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
pub(crate) struct PipelineOutcome {
    #[serde(flatten)]
    report: StylePipelineReport,
    // The desktop keeps only failed destinations for the next attempt.
    retry: Vec<AssetOutput>,
}

#[derive(Serialize)]
pub(crate) struct PipelineProgress {
    completed: usize,
    total: usize,
    file: Option<String>,
}

/// Resolve and check the entire batch before creating even the output directory.
/// GUI, CLI and MCP all use this same plan for publication.
fn plan_pipeline(options: &StylePipelineOptions, retry: Option<&[AssetOutput]>) -> FileResult<Vec<AssetOutput>> {
    if let Some(side) = options.target_side {
        if !(4..=MAX_SIDE).contains(&side) {
            return Err(format!("目标像素尺寸须在 4 到 {MAX_SIDE} 之间。").into());
        }
    }

    if options.output_dir.as_os_str().is_empty() {
        return Err("请选择输出目录。".into());
    }
    let mut inputs = collect_inputs(&options.input_path)?;
    if let Some(previous) = retry {
        // Never take arbitrary paths from the UI. Match the failed subset against
        // the original input folder, ignoring successful items and later additions.
        let selected: HashSet<_> = previous.iter().map(|item| item.input.as_path()).collect();
        inputs.retain(|path| selected.contains(path.as_path()));
        if inputs.is_empty() || inputs.len() != previous.len() {
            return Err("重试素材已移走或范围无效，请核对原文件。 / Missing or invalid retry inputs. Check the original files.".into());
        }
    }
    if inputs.is_empty() {
        return Err("输入路径中没有找到可处理的 PNG / GIF / Aseprite / PXP 素材。".into());
    }

    let directory = std::path::absolute(&options.output_dir)?;
    let directory_key = directory_key(&directory)?;
    let sources = inputs
        .iter()
        .chain(options.palette_from.iter().filter(|_| options.palette.is_empty()))
        .map(fs::canonicalize)
        .collect::<io::Result<HashSet<_>>>()?;
    let mut names = HashMap::new();
    let mut plan = Vec::with_capacity(inputs.len());
    for input in inputs {
        let stem = input
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("无法识别素材文件名：{}", input.display()))?;
        // Both output types share the stem, even when PNG output is disabled.
        if let Some(other) = names.insert(stem.to_lowercase(), input.clone()) {
            return Err(format!(
                "同批素材输出重名，请先重命名：{} / {} → {stem}.pxp",
                other.display(), input.display()
            ).into());
        }
        let output = |extension: &str| -> FileResult<PathBuf> {
            let name = format!("{stem}.{extension}");
            validate_component(&name)?;
            let path = directory.join(name);
            // Don't follow dangling links. Refusing all existing entries also
            // protects hard links, short names and case-insensitive aliases.
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(path),
                Err(error) => Err(format!("无法检查输出文件 {}：{error}", path.display()).into()),
                Ok(_) if fs::canonicalize(&path).is_ok_and(|p| sources.contains(&p)) => {
                    Err(format!("输出与输入文件重合，请更换输出目录：{}", path.display()).into())
                }
                Ok(_) => Err(format!("目标已存在，请更换输出目录：{}", path.display()).into()),
            }
        };
        let item = AssetOutput {
            output_pxp: output("pxp")?,
            output_png: options.export_png.then(|| output("png")).transpose()?,
            input_key: fs::canonicalize(&input)?,
            input_version: disk_version(&input)?,
            directory_key: directory_key.clone(),
            input,
        };
        if let Some(previous) = retry {
            // A repaired file can have a new version. Its canonical source and
            // destinations must still match, and check_asset guards this new version.
            let old = &previous[plan.len()];
            if old.input != item.input || old.input_key != item.input_key || old.directory_key != item.directory_key
                || old.output_pxp != item.output_pxp || old.output_png != item.output_png
            {
                return Err("重试路径已变化，请重新核对。 / Retry paths changed. Review the batch again.".into());
            }
        }
        plan.push(item);
    }
    Ok(plan)
}

pub fn run_pipeline(options: &StylePipelineOptions) -> FileResult<StylePipelineReport> {
    Ok(run_reviewed_pipeline(options, None, None, |_, _, _| {})?.report)
}

fn run_reviewed_pipeline(
    options: &StylePipelineOptions, approved: Option<&[AssetOutput]>, retry: Option<&[AssetOutput]>,
    mut progress: impl FnMut(usize, usize, Option<&Path>),
) -> FileResult<PipelineOutcome> {
    let plan = plan_pipeline(options, retry)?;
    if approved.is_some_and(|reviewed| reviewed != plan) {
        return Err("素材或输出范围已变化，请重新预览。 / Inputs or outputs changed. Review again.".into());
    }
    let master_palette = resolve_master_palette(options)?;
    let total = plan.len();
    let mut entries = Vec::with_capacity(total);
    let mut failed = Vec::new();
    for item in plan {
        crate::project_io::operation::checkpoint()?;
        progress(entries.len(), total, Some(&item.input));
        let entry = process_single(&item, options, &master_palette).unwrap_or_else(|err| {
            StylePipelineEntry {
                input: item.input.display().to_string(),
                output_pxp: None,
                output_png: None,
                width: 0,
                height: 0,
                frame_count: 0,
                success: false,
                error: Some(err.to_string()),
                code: crate::project_io::error::classify(&err),
            }
        });
        if !entry.success { failed.push(item); }
        entries.push(entry);
    }
    progress(entries.len(), total, None);
    Ok(PipelineOutcome {
        report: StylePipelineReport {
            processed: total, succeeded: total - failed.len(), failed: failed.len(),
            palette_size: master_palette.len(), entries,
        },
        retry: failed,
    })
}

fn resolve_master_palette(options: &StylePipelineOptions) -> FileResult<Vec<String>> {
    if !options.palette.is_empty() {
        return Ok(options.palette.clone());
    }
    if let Some(ref_pxp) = &options.palette_from {
        let project = open_project(ref_pxp)?;
        if project.manifest.palette.is_empty() {
            return Err("参考工程调色板为空。".into());
        }
        return Ok(project.manifest.palette);
    }
    Ok(Vec::new())
}

fn collect_inputs(path: &Path) -> FileResult<Vec<PathBuf>> {
    let supported = |p: &Path| {
        importers::extension(p, "png")
            || importers::extension(p, "gif")
            || importers::extension(p, "ase")
            || importers::extension(p, "aseprite")
            || importers::extension(p, "pxp")
    };
    if path.is_file() {
        return if supported(path) {
            Ok(vec![path.to_path_buf()])
        } else {
            Err("仅支持 PNG、GIF、Aseprite 或 PXP 文件。".into())
        };
    }
    if !path.is_dir() {
        return Err(format!("输入路径不存在：{}", path.display()).into());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let p = entry.path();
        if supported(&p) && fs::metadata(&p)?.is_file() {
            files.push(p);
        }
    }
    files.sort();
    Ok(files)
}

fn check_asset(item: &AssetOutput) -> FileResult<()> {
    let dir = item.output_pxp.parent().ok_or("输出文件没有父目录。")?;
    if disk_version(&item.input)? != item.input_version || fs::canonicalize(&item.input)? != item.input_key
        || directory_key(dir)? != item.directory_key
    {
        return Err("素材或输出目录已变化，请重新预览。 / Source or output directory changed. Review again.".into());
    }
    Ok(())
}

// Long horizontal strips are valid even when wider than a single atlas.
// Limit the aggregate RGBA allocation, independently of linked Cel count.
fn flattened_sheet(w: u32, h: u32, frames: usize) -> FileResult<RgbaImage> {
    const LIMIT: &str = "扁平 PNG 超出图像或内存上限，请缩小尺寸或关闭 PNG。 / Flattened PNG too large. Reduce the size or disable PNG.";
    if w == 0 || h == 0 || frames == 0 || w.max(h) > crate::atlas::MAX_ATLAS_SIDE {
        return Err(LIMIT.into());
    }
    let width = w.checked_mul(u32::try_from(frames)?).ok_or(LIMIT)?;
    let bytes = (width as usize).checked_mul(h as usize).and_then(|n| n.checked_mul(4))
        .filter(|&n| n <= MAX_UNIQUE_CEL_PIXELS * 4).ok_or(LIMIT)?;
    let mut pixels = Vec::new();
    pixels.try_reserve_exact(bytes).map_err(|_| LIMIT)?;
    pixels.resize(bytes, 0);
    RgbaImage::from_raw(width, h, pixels).ok_or_else(|| LIMIT.into())
}

fn process_single(
    item: &AssetOutput,
    options: &StylePipelineOptions,
    master_palette: &[String],
) -> FileResult<StylePipelineEntry> {
    let input = &item.input;
    check_asset(item)?;
    let mut project = if importers::extension(input, "pxp") {
        open_project(input)?
    } else {
        let mode = if options.smart_slice {
            ImageImportMode::SmartSlice
        } else {
            ImageImportMode::Single
        };
        agent_ops::import_image_project(input, mode, None)?
    };

    // A transformed copy must not publish to the source project's engine
    // directories on its first save. Keep all settings for deliberate re-use.
    for profile in &mut project.manifest.export_profiles {
        profile.auto_sync_on_save = false;
    }

    if let Some(target_side) = options.target_side {
        downsample_with_alpha(&mut project, target_side, options.snap_alpha)?;
    }

    let mut ops = Vec::new();
    if !master_palette.is_empty() {
        ops.push(AgentOp::SetPalette {
            colors: master_palette.to_vec(),
            append: false,
        });
        ops.push(AgentOp::QuantizeToPalette {
            frame: None,
            layer: None,
            snap_alpha: options.snap_alpha,
        });
    } else if options.snap_alpha {
        snap_project_alpha(&mut project)?;
    }

    if options.cleanup_max_island > 0 {
        ops.push(AgentOp::Cleanup {
            max_island_size: options.cleanup_max_island,
            frame: None,
            layer: None,
        });
    }

    if let Some(outline_color) = &options.outline_color {
        if !outline_color.trim().is_empty() {
            ops.push(AgentOp::Outline {
                frame: None,
                layer: None,
                mode: options.outline_mode,
                connectivity: 4,
                inner: false,
                thickness: 1,
                color: outline_color.clone(),
            });
        }
    }

    if let Some(margin) = options.auto_trim_margin {
        ops.push(AgentOp::AutoTrim { margin, layer: None });
    }

    if !ops.is_empty() {
        project = agent_ops::plan_with_strokes(project, &ops, &mut agent_ops::StrokeTrace::default())?.0;
    }

    let preview = if item.output_png.is_some() {
        let renderer = FrameRenderer::new(&project, None, None);
        let frames = project.manifest.frames.len();
        let w = project.manifest.width;
        let h = project.manifest.height;
        let mut sheet = flattened_sheet(w, h, frames)?;
        let sheet_stride = sheet.width() as usize * 4;
        let row_bytes = w as usize * 4;
        for i in 0..frames {
            crate::project_io::operation::checkpoint()?;
            let img = renderer.diffuse(i)?;
            let src_raw = img.as_raw();
            let dst_raw = sheet.as_mut();
            let dst_x = i * row_bytes;
            for y in 0..h as usize {
                let src_start = y * row_bytes;
                let dst_start = y * sheet_stride + dst_x;
                dst_raw[dst_start..dst_start + row_bytes]
                    .copy_from_slice(&src_raw[src_start..src_start + row_bytes]);
            }
        }
        Some(sheet)
    } else {
        None
    };

    // Prepare the pair before exposing either file. A name can be taken
    // between preflight and publication, including by another CLI process.
    let dir = item.output_pxp.parent().ok_or("输出文件没有父目录。")?;
    check_asset(item)?;
    crate::project_io::operation::checkpoint()?;
    fs::create_dir_all(dir)?;
    let pxp = NamedTempFile::new_in(dir)?.into_temp_path();
    write_project_archive(&pxp, &project)?;
    let png = if let Some(sheet) = preview {
        let mut temp = NamedTempFile::new_in(dir)?;
        media::write_png(temp.as_file_mut(), &sheet)?;
        temp.as_file().sync_all()?;
        // The PXP can be edited or replaced while its companion PNG is
        // being published. Only roll back the file we actually staged.
        let staged = crate::sync::output_guard::PublishedVersion::read(&pxp)?;
        Some((temp.into_temp_path(), staged))
    } else {
        None
    };
    check_asset(item)?;
    let publication = crate::project_io::operation::claim()?;
    pxp.persist_noclobber(&item.output_pxp)
        .map_err(|e| format!("写入 {} 失败：{}", item.output_pxp.display(), e.error))?;
    let mut entry = StylePipelineEntry {
        input: input.to_string_lossy().into_owned(),
        output_pxp: Some(item.output_pxp.display().to_string()),
        output_png: None,
        width: project.manifest.width,
        height: project.manifest.height,
        frame_count: project.manifest.frames.len(),
        success: true,
        error: None,
        code: None,
    };
    if let (Some((temp, staged)), Some(path)) = (png, &item.output_png) {
        match temp.persist_noclobber(path) {
            Ok(()) => entry.output_png = Some(path.display().to_string()),
            Err(error) => {
                let message = format!("写入 {} 失败：{}", path.display(), error.error);
                let kind = crate::project_io::error::io_kind(&error.error);
                if let Err(rollback) = staged.rollback(&item.output_pxp, None) {
                    publication.uncertain();
                    entry.success = false;
                    entry.code = Some(kind.code());
                    entry.error = Some(format!(
                        "{message}；无法撤回 {}：{rollback}", item.output_pxp.display()
                    ));
                } else {
                    return Err(kind.caused_by(message, error.error));
                }
            }
        }
    }
    if entry.success {
        publication.committed("asset", std::iter::once(&item.output_pxp).chain(item.output_png.iter()));
    }
    Ok(entry)
}

#[cfg(test)]
fn downsample_project(project: &mut Project, max_side: u32) -> FileResult<()> {
    downsample_with_alpha(project, max_side, true)
}

/// Keep the dominant color of each sample region. Optional binary coverage
/// uses the original majority vote; continuous coverage weights RGB by alpha.
fn downsample_with_alpha(project: &mut Project, max_side: u32, snap_alpha: bool) -> FileResult<()> {
    let (old_w, old_h) = (project.manifest.width, project.manifest.height);
    let longest = old_w.max(old_h);
    if longest <= max_side {
        return Ok(());
    }
    let scale = f64::from(max_side) / f64::from(longest);
    let new_w = ((f64::from(old_w) * scale).round() as u32).clamp(1, MAX_SIDE);
    let new_h = ((f64::from(old_h) * scale).round() as u32).clamp(1, MAX_SIDE);
    if (new_w, new_h) == (old_w, old_h) {
        return Ok(());
    }

    let raster_layers: std::collections::BTreeSet<&str> = project
        .manifest
        .layers
        .iter()
        .filter(|l| l.kind == LayerKind::Raster)
        .map(|l| l.id.as_str())
        .collect();
    let cel_ids: std::collections::BTreeSet<String> = project
        .manifest
        .frames
        .iter()
        .flat_map(|f| {
            f.cels
                .iter()
                .filter(|(lid, _)| raster_layers.contains(lid.as_str()))
                .map(|(_, cid)| cid.clone())
        })
        .collect();

    let expected_len = (old_w as usize)
        .checked_mul(old_h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("光栅尺寸溢出。 / Raster dimensions overflow.")?;
    let mut brushes = resize::prepare(project, &cel_ids, (new_w, new_h))?;
    let mut buckets: Vec<([u8; 3], u32, u64, u64, u64)> = Vec::new();
    for cid in cel_ids {
        crate::project_io::operation::checkpoint()?;
        let src = project.cel_store.get(&cid).ok_or("缺少光栅像素。 / Missing raster pixels.")?;
        if src.len() != expected_len {
            return Err("光栅像素尺寸与画布不符。 / Raster buffer size mismatch.".into());
        }
        let mut dst = vec![0u8; (new_w * new_h * 4) as usize];
        for ny in 0..new_h {
            if ny & 15 == 0 {
                crate::project_io::operation::checkpoint()?;
            }
            let sy0 = ((u64::from(ny) * u64::from(old_h)) / u64::from(new_h)) as u32;
            let sy1 = (((u64::from(ny + 1) * u64::from(old_h)) / u64::from(new_h)) as u32)
                .max(sy0 + 1)
                .min(old_h);
            for nx in 0..new_w {
                let sx0 = ((u64::from(nx) * u64::from(old_w)) / u64::from(new_w)) as u32;
                let sx1 = (((u64::from(nx + 1) * u64::from(old_w)) / u64::from(new_w)) as u32)
                    .max(sx0 + 1)
                    .min(old_w);
                let mut total = 0u32;
                let mut coverage = 0u32;
                buckets.clear();
                for sy in sy0..sy1 {
                    let row_off = (sy * old_w) as usize;
                    for sx in sx0..sx1 {
                        total += 1;
                        let o = (row_off + sx as usize) * 4;
                        let alpha = src[o + 3];
                        let weight = if snap_alpha { u32::from(alpha >= 128) } else { u32::from(alpha) };
                        if weight > 0 {
                            coverage += weight;
                            // Quantize bucket to 5-bit per channel so crisp flat areas win majority vote
                            let key = [src[o] >> 3, src[o + 1] >> 3, src[o + 2] >> 3];
                            let w64 = u64::from(weight);
                            if let Some(entry) = buckets.iter_mut().find(|entry| entry.0 == key) {
                                entry.1 += weight;
                                entry.2 += u64::from(src[o]) * w64;
                                entry.3 += u64::from(src[o + 1]) * w64;
                                entry.4 += u64::from(src[o + 2]) * w64;
                            } else {
                                buckets.push((
                                    key,
                                    weight,
                                    u64::from(src[o]) * w64,
                                    u64::from(src[o + 1]) * w64,
                                    u64::from(src[o + 2]) * w64,
                                ));
                            }
                        }
                    }
                }
                let alpha = if snap_alpha {
                    if coverage * 2 >= total { 255 } else { 0 }
                } else {
                    ((coverage + total / 2) / total) as u8
                };
                if alpha != 0 {
                    // Match BTreeMap::iter().max_by_key tie-breaking (highest count, then highest key).
                    if let Some(&(_, cnt, sr, sg, sb)) =
                        buckets.iter().max_by_key(|(key, cnt, ..)| (*cnt, *key))
                    {
                        let d = ((ny * new_w + nx) * 4) as usize;
                        dst[d] = (sr / u64::from(cnt)) as u8;
                        dst[d + 1] = (sg / u64::from(cnt)) as u8;
                        dst[d + 2] = (sb / u64::from(cnt)) as u8;
                        dst[d + 3] = alpha;
                    }
                }
            }
        }
        let brush = brushes.remove(&cid);
        let original = project.cel_store.insert(cid, dst);
        if let (Some(brush), Some(pixels)) = (brush, original) {
            project.cel_store.insert(brush, pixels);
        }
    }

    let rx = f64::from(new_w) / f64::from(old_w);
    let ry = f64::from(new_h) / f64::from(old_h);
    let metadata = &mut project.manifest.metadata;
    for pivot in std::iter::once(&mut metadata.pivot).chain(metadata.frame_pivots.values_mut()) {
        if !pivot.normalized {
            pivot.x *= rx;
            pivot.y *= ry;
        }
    }
    for pose in metadata.sockets.iter_mut().flat_map(|socket| socket.keyframes.values_mut()) {
        pose.x *= rx;
        pose.y *= ry;
        if rx != ry {
            // Match transformMetadata for the small anisotropy caused by rounding.
            let (sin, cos) = pose.angle.to_radians().sin_cos();
            pose.angle = (sin * ry).atan2(cos * rx).to_degrees().rem_euclid(360.0);
        }
    }
    if let Some(slice) = &mut metadata.slice9 {
        // Scale both stretch-region boundaries, not the two insets independently.
        let scale_insets = |start: u32, end: u32, old: u32, new: u32, ratio: f64| {
            let boundary = |v: u32| (f64::from(v.min(old)) * ratio).round() as u32;
            (boundary(start), new - boundary(old.saturating_sub(end).max(start)))
        };
        (slice.l, slice.r) = scale_insets(slice.l, slice.r, old_w, new_w, rx);
        (slice.t, slice.b) = scale_insets(slice.t, slice.b, old_h, new_h, ry);
    }
    for reference in project.manifest.layers.iter_mut().filter_map(|layer| layer.ref_image.as_mut()) {
        reference.x *= rx;
        reference.y *= ry;
        reference.scale *= scale;
    }
    for b in &mut metadata.boxes {
        b.rect.x *= rx;
        b.rect.y *= ry;
        // A one-pixel edge box may become smaller than a pixel. Rounding
        // its extent up would push it beyond the resized canvas.
        b.rect.w *= rx;
        b.rect.h *= ry;
        if b.props.get("asepriteSlice").and_then(serde_json::Value::as_bool) == Some(true) {
            for name in ["center", "pivot"] {
                if let Some(local) = b.props.get_mut(name).and_then(serde_json::Value::as_object_mut) {
                    for (key, ratio) in [("x", rx), ("w", rx), ("y", ry), ("h", ry)] {
                        if let Some(n) = local.get(key).and_then(serde_json::Value::as_f64) {
                            local.insert(key.into(), serde_json::json!(n * ratio));
                        }
                    }
                }
            }
        }
    }
    project.manifest.validated_buffers()?;
    Ok(())
}

fn snap_project_alpha(project: &mut Project) -> FileResult<()> {
    crate::macro_runner::edit_raster_cels(project, false, |image| {
        if !image.as_raw().chunks_exact(4).any(|px| {
            let a = px[3];
            (a > 0 && a < 255) || (a == 0 && (px[0] | px[1] | px[2]) != 0)
        }) {
            return image.clone();
        }
        let mut raw = image.as_raw().clone();
        for px in raw.chunks_exact_mut(4) {
            if px[3] < 128 {
                px.fill(0);
            } else {
                px[3] = 255;
            }
        }
        RgbaImage::from_raw(image.width(), image.height(), raw).unwrap_or_else(|| image.clone())
    })
    .map(|_| ())
}

#[tauri::command]
pub(crate) async fn preview_style_pipeline(
    options: StylePipelineOptions,
) -> Result<Vec<AssetOutput>, String> {
    run_file(move || plan_pipeline(&options, None)).await
}

#[tauri::command]
pub(crate) async fn run_style_pipeline(
    options: StylePipelineOptions,
    approved: Option<Vec<AssetOutput>>,
    retry: Option<Vec<AssetOutput>>,
    on_progress: tauri::ipc::Channel<PipelineProgress>,
) -> Result<PipelineOutcome, String> {
    run_file(move || run_reviewed_pipeline(&options, approved.as_deref(), retry.as_deref(), |completed, total, path| {
        // Losing a progress listener must not interrupt publication of the batch.
        let _ = on_progress.send(PipelineProgress {
            completed, total, file: path.and_then(Path::file_name).map(|name| name.to_string_lossy().into_owned()),
        });
    })).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;
    use serde_json::json;

    fn options(input: &Path, output: &Path) -> StylePipelineOptions {
        serde_json::from_value(json!({
            "inputPath": input, "outputDir": output, "targetSide": 24, "cleanupMaxIsland": 0
        })).unwrap()
    }

    fn sample(path: &Path) {
        RgbaImage::from_pixel(4, 4, Rgba([40, 80, 240, 255])).save(path).unwrap();
    }

    #[test]
    fn progress_tracks_real_publication_and_retries_only_remaining_failures() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("in");
        let output = temp.path().join("out");
        fs::create_dir(&input).unwrap();
        sample(&input.join("a.png"));
        for file in ["b.png", "c.png"] { fs::write(input.join(file), b"bad").unwrap(); }
        let request = options(&input, &output);
        let plan = plan_pipeline(&request, None).unwrap();
        let mut events = Vec::new();
        let first = run_reviewed_pipeline(&request, Some(&plan), None, |completed, total, path| {
            assert_eq!(total, 3);
            assert_eq!(output.join("a.png").exists(), completed > 0);
            events.push((completed, path.map(|p| p.to_owned())));
        }).unwrap();
        assert_eq!(events, [
            (0, Some(input.join("a.png"))), (1, Some(input.join("b.png"))),
            (2, Some(input.join("c.png"))), (3, None),
        ]);
        assert_eq!(first.retry, plan[1..]);
        assert_eq!(first.report.failed, 2);
        let payload = serde_json::to_value(&first).unwrap();
        assert_eq!(payload["processed"], 3);
        let retry: Vec<AssetOutput> = serde_json::from_value(payload["retry"].clone()).unwrap();
        // A repaired asset, a new neighbor, and a missing successful output.
        // The previous success must not be regenerated even when its name is free.
        sample(&input.join("b.png"));
        sample(&input.join("extra.png"));
        fs::remove_file(output.join("a.pxp")).unwrap();
        fs::remove_file(output.join("a.png")).unwrap();
        let second = run_reviewed_pipeline(&request, None, Some(&retry), |_, total, _| assert_eq!(total, 2)).unwrap();
        assert_eq!((second.report.succeeded, second.report.failed), (1, 1));
        assert_eq!(second.retry, plan[2..]);
        sample(&input.join("c.png"));
        let last = run_reviewed_pipeline(&request, None, Some(&second.retry), |_, total, _| assert_eq!(total, 1)).unwrap();
        assert_eq!(last.report.succeeded, 1);
        assert!(last.retry.is_empty());
        assert!(output.join("b.pxp").exists() && output.join("c.png").exists());
        assert_eq!(fs::read_dir(&output).unwrap().count(), 4);
    }

    #[test]
    fn retry_rechecks_the_entire_subset_before_writing_any_files() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("in");
        let output = temp.path().join("out");
        fs::create_dir(&input).unwrap();
        for file in ["a.png", "z.png"] { fs::write(input.join(file), b"bad").unwrap(); }
        let request = options(&input, &output);
        let first = run_reviewed_pipeline(&request, None, None, |_, _, _| {}).unwrap();
        let run = |retry: &[AssetOutput]| run_reviewed_pipeline(&request, None, Some(retry),
            |_, _, _| panic!("conflicts must stop the batch during preflight"));
        assert!(run(&[]).is_err());
        sample(&input.join("a.png"));
        fs::remove_file(input.join("z.png")).unwrap();
        assert!(run(&first.retry).is_err());
        sample(&input.join("z.png"));
        assert!(run_reviewed_pipeline(&request, Some(&first.retry), None, |_, _, _| {}).is_err());
        assert!(plan_pipeline(&options(&input, &temp.path().join("elsewhere")), Some(&first.retry)).is_err());
        assert!(!output.exists());
        fs::create_dir(&output).unwrap();
        fs::write(output.join("z.png"), b"keep me").unwrap();
        assert!(run(&first.retry).is_err());
        assert_eq!(fs::read(output.join("z.png")).unwrap(), b"keep me");
        assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
    }

    #[test]
    fn file_protection_scaled_copy_updates_geometry_and_leaves_engine_assets_alone() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("original.pxp");
        let folder = temp.path().join("copies");
        let mut doc = crate::exporters::test_support::project();
        doc.manifest.metadata = serde_json::from_value(json!({
            "pivot": {"x":24,"y":44,"normalized":false},
            "framePivots": {"1":{"x":28,"y":40,"normalized":false}, "2":{"x":0.5,"y":0.75,"normalized":true}},
            "slice9": {"l":6,"r":4,"t":8,"b":6},
            "boxes": [{"id":"hit","name":"hit","kind":"hitbox","fromFrame":0,"toFrame":1,
                "rect":{"x":10,"y":10,"w":12,"h":18},"props":{}}],
            "sockets":[{"id":"foot","name":"foot","keyframes":{"0":{"x":20,"y":42,"angle":15}}}]
        })).unwrap();
        doc.manifest.export_profiles = serde_json::from_value(json!([{
            "name":"game","id":"game","target":"png-sheet","outputDir":temp.path(),"baseName":"icon",
            "packingOptions":{"layout":"stripH","trim":false,"padding":0,"extrude":0,"dedup":false,
                "layerSplit":"merged","scale":1,"pot":false},"engineOptions":{},"autoSyncOnSave":true
        }])).unwrap();
        let mut maps = crate::schema::MaterialMapsData { emission_enabled: true, ..Default::default() };
        maps.cels.emission.insert(doc.manifest.frames[0].id.clone(), "glow".into());
        maps.cels.emission.insert(doc.manifest.frames[1].id.clone(), "glow".into());
        doc.manifest.set_material_maps(maps);
        doc.cel_store.insert("glow".into(), [120, 60, 80, 128].repeat(48 * 48));
        crate::project_io::write_project(&source, &doc).unwrap();
        let original = fs::read(&source).unwrap();
        let icon = temp.path().join("icon.png");
        fs::write(&icon, b"original asset").unwrap();
        let mut request = options(&source, &folder);
        request.snap_alpha = false;
        let report = run_pipeline(&request).unwrap();
        assert_eq!(report.succeeded, 1, "{report:?}");
        let saved = open_project(&folder.join("original.pxp")).unwrap();
        let meta = &saved.manifest.metadata;
        assert_eq!((saved.manifest.width, saved.manifest.height), (24,24));
        assert_eq!((meta.pivot.x, meta.pivot.y), (12.,22.));
        assert_eq!((meta.frame_pivots[&1].x,meta.frame_pivots[&1].y), (14.,20.));
        assert_eq!(meta.frame_pivots[&2], doc.manifest.metadata.frame_pivots[&2]);
        let socket = &meta.sockets[0].keyframes[&0];
        assert_eq!((socket.x,socket.y,socket.angle), (10.,21.,15.));
        let slice = meta.slice9.unwrap();
        assert_eq!((slice.l,slice.r,slice.t,slice.b), (3,2,4,3));
        assert_eq!((meta.boxes[0].rect.x,meta.boxes[0].rect.w), (5.,6.));
        assert_eq!(saved.cel_store["glow"], [120,60,80,128].repeat(24 * 24));
        let mut expected = doc.manifest.export_profiles[0].clone();
        expected.auto_sync_on_save = false;
        assert_eq!(saved.manifest.export_profiles, [expected]);
        let sync = crate::sync::sync_workspace(&folder, false, false).unwrap();
        assert_eq!(sync.entries[0].status, crate::schema::BatchSyncStatus::Skipped);
        assert_eq!(fs::read(&icon).unwrap(), b"original asset");
        assert_eq!(fs::read(&source).unwrap(), original);
        let manual = crate::sync::sync_workspace(&folder, false, true).unwrap();
        assert_eq!(manual.entries[0].status, crate::schema::BatchSyncStatus::Synced);
        assert_ne!(fs::read(&icon).unwrap(), b"original asset");
    }

    #[test]
    fn file_protection_rectangular_copy_scales_to_real_size_and_can_trim() {
        let mut doc = crate::exporters::test_support::project();
        doc.manifest.width = 18;
        doc.manifest.height = 13;
        for buf in doc.cel_store.values_mut() {
            *buf = vec![0; 18 * 13 * 4];
            for y in 3..10 {
                for x in 4..14 {
                    let index = (y * 18 + x) * 4;
                    buf[index..index+4].copy_from_slice(&[200,100,40,255]);
                }
            }
        }
        doc.manifest.metadata.pivot = crate::schema::Pivot { x: 9., y: 6.5, normalized: false };
        doc.manifest.metadata.sockets.push(crate::schema::Socket {
            id: "foot".into(), name: "foot".into(),
            keyframes: [(0, crate::schema::SocketKeyframe { x: 9., y: 6.5, angle: 0. })].into(),
        });
        doc.manifest.metadata.slice9 = Some(crate::schema::Slice9 { l: 9, r: 9, t: 6, b: 7 });
        downsample_project(&mut doc, 9).unwrap();
        assert_eq!((doc.manifest.width, doc.manifest.height), (9,7));
        let meta = &doc.manifest.metadata;
        assert_eq!((meta.pivot.x, meta.pivot.y), (4.5,3.5));
        let slice = meta.slice9.unwrap();
        assert_eq!((slice.l + slice.r, slice.t + slice.b), (9,7));
        agent_ops::apply_ops(&mut doc, &[AgentOp::AutoTrim { margin: 0, layer: None }], false).unwrap();
        assert!(doc.manifest.width < 9 && doc.manifest.height < 7);
        let pose = doc.manifest.metadata.sockets[0].keyframes[&0];
        let pivot = doc.manifest.metadata.pivot;
        assert_eq!((pose.x,pose.y), (pivot.x,pivot.y));
    }

    #[test]
    fn duplicate_stems_stop_gui_cli_and_mcp_before_any_writes() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("in");
        let output = temp.path().join("new/out");
        fs::create_dir(&input).unwrap();
        let project = input.join("probe.pxp");
        let png = input.join("probe.png");
        let original = include_bytes!("../assets/fox.pxp");
        fs::write(&project, original).unwrap();
        sample(&png);
        let pixels = fs::read(&png).unwrap();
        sample(&input.join("a.png"));

        let request = options(&input, &output);
        assert!(plan_pipeline(&request, None).is_err());
        assert!(run_pipeline(&request).is_err());
        let mut stdout = Vec::new();
        let code = crate::cli::run(
            ["--cli".into(), "unify-assets".into(), input.clone().into_os_string(),
                "--out".into(), output.clone().into_os_string(), "--size".into(), "24".into()],
            &mut stdout, &mut Vec::new(),
        );
        assert_eq!(code, 1);
        assert!(String::from_utf8(stdout).unwrap().contains("probe.pxp"));
        let response = crate::mcp::handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "pixelpen_unify_assets", "arguments": {
                "inputPath": input, "outputDir": output, "targetSide": 24
            }}
        })).unwrap();
        assert_eq!(response["result"]["isError"], true);
        assert!(!temp.path().join("new").exists());
        assert!(run_pipeline(&options(&input, &input)).is_err());
        assert_eq!(fs::read(&project).unwrap(), original);
        assert_eq!(fs::read(&png).unwrap(), pixels);
        assert_eq!(open_project(&project).unwrap().manifest.frames.len(), 6);
        assert_eq!(fs::read_dir(&input).unwrap().count(), 3);
    }

    #[test]
    fn case_variants_and_existing_last_target_abort_the_whole_plan() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("in");
        let output = temp.path().join("out");
        fs::create_dir(&input).unwrap();
        sample(&input.join("abc.png"));
        fs::write(input.join("ABC.pxp"), include_bytes!("../assets/fox.pxp")).unwrap();
        let mut request = options(&input, &output);
        request.export_png = false;
        assert!(run_pipeline(&request).is_err());
        assert!(!output.exists());
        fs::rename(input.join("ABC.pxp"), input.join("z.pxp")).unwrap();
        fs::create_dir(&output).unwrap();
        let target = output.join("z.png");
        fs::write(&target, b"keep me").unwrap();
        request.export_png = true;
        assert!(run_pipeline(&request).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep me");
        assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
        request.export_png = false;
        let plan = plan_pipeline(&request, None).unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
        let result = run_pipeline(&request).unwrap();
        assert_eq!((result.succeeded, result.failed), (2, 0), "{result:?}");
        assert!(result.entries.iter().all(|entry| entry.output_png.is_none()));
        assert_eq!(open_project(&output.join("z.pxp")).unwrap().manifest.frames.len(), 6);
        assert_eq!(fs::read_dir(&output).unwrap().count(), 3);
    }

    #[test]
    fn path_aliases_and_new_files_after_preflight_are_protected() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("item.png");
        sample(&input);
        let bytes = fs::read(&input).unwrap();
        let output = temp.path().join("sub");
        fs::create_dir(&output).unwrap();
        for path in [output.join(".."), temp.path().join("missing/..")] {
            assert!(run_pipeline(&options(&input, &path)).is_err());
        }
        assert!(!temp.path().join("missing").exists());
        let request = options(&input, &output);
        let plan = plan_pipeline(&request, None).unwrap();
        let alias = output.join("item.png");
        fs::hard_link(&input, &alias).unwrap();
        assert!(run_pipeline(&request).is_err());
        assert!(process_single(&plan[0], &request, &[]).is_err());
        assert_eq!(fs::read(&input).unwrap(), bytes);
        assert_eq!(fs::read(&alias).unwrap(), bytes);
        assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
    }

    #[test]
    fn report_only_counts_published_assets_and_bad_inputs_leave_no_directory() {
        let temp = tempfile::tempdir().unwrap();
        let output = temp.path().join("new");
        let request = options(temp.path(), &output);
        fs::write(temp.path().join("bad.png"), b"invalid").unwrap();
        let failed = run_pipeline(&request).unwrap();
        assert_eq!((failed.processed, failed.succeeded, failed.failed), (1, 0, 1));
        let response = crate::mcp::handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "pixelpen_unify_assets", "arguments": {
                "inputPath": temp.path(), "outputDir": output
            }}
        })).unwrap();
        assert_eq!(response["result"]["isError"], true);
        assert!(!output.exists());
        sample(&temp.path().join("good.png"));
        let report = run_pipeline(&request).unwrap();
        assert_eq!((report.processed, report.succeeded, report.failed), (2, 1, 1));
        assert!(report.entries[0].output_pxp.is_none());
        let entry = &report.entries[1];
        assert!(entry.success, "{report:?}");
        assert_eq!(open_project(Path::new(entry.output_pxp.as_ref().unwrap())).unwrap().manifest.frames.len(), 1);
        assert_eq!(image::image_dimensions(entry.output_png.as_ref().unwrap()).unwrap(), (4, 4));
        assert_eq!(fs::read_dir(&output).unwrap().count(), 2);
    }
}
