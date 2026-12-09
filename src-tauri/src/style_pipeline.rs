use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::agent_ops::{self, AgentOp, ImageImportMode};
use crate::atlas::FrameRenderer;
use crate::importers;
use crate::project_io::{open_project, run_file, write_project, FileResult};
use crate::schema::{LayerKind, OutlineMode, Project, MAX_SIDE};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StylePipelineOptions {
    /// Input `.png`/`.gif`/`.aseprite`/`.pxp` file or directory containing raw AI-generated assets.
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
    /// Snap semi-transparent AI anti-aliased edges (`alpha < 128 -> 0, >= 128 -> 255`).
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

/// Runs the batch AI-asset style unification pipeline across a single asset or folder:
/// Import/Smart-Slice → Majority-Vote Pixelation Downsample → Master Palette Quantization
/// + Alpha Snap → Stray Island Cleanup → Optional Unified Outline → Optional Auto-Trim → Save `.pxp` (+ PNG).
pub fn run_pipeline(options: &StylePipelineOptions) -> FileResult<StylePipelineReport> {
    if let Some(side) = options.target_side {
        if !(4..=MAX_SIDE).contains(&side) {
            return Err(format!("目标像素尺寸须在 4 到 {MAX_SIDE} 之间。").into());
        }
    }

    let master_palette = resolve_master_palette(options)?;
    let inputs = collect_inputs(&options.input_path)?;
    if inputs.is_empty() {
        return Err("输入路径中没有找到可处理的 PNG / GIF / Aseprite / PXP 素材。".into());
    }

    fs::create_dir_all(&options.output_dir)?;
    let mut entries = Vec::with_capacity(inputs.len());
    let mut succeeded = 0usize;
    let mut failed = 0usize;

    for input in inputs {
        let display_in = input.to_string_lossy().into_owned();
        match process_single(&input, &options.output_dir, options, &master_palette) {
            Ok(entry) => {
                succeeded += 1;
                entries.push(entry);
            }
            Err(err) => {
                failed += 1;
                entries.push(StylePipelineEntry {
                    input: display_in,
                    output_pxp: None,
                    output_png: None,
                    width: 0,
                    height: 0,
                    frame_count: 0,
                    success: false,
                    error: Some(err.to_string()),
                });
            }
        }
    }

    Ok(StylePipelineReport {
        processed: entries.len(),
        succeeded,
        failed,
        palette_size: master_palette.len(),
        entries,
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
        if p.is_file() && supported(&p) {
            files.push(p);
        }
    }
    files.sort();
    Ok(files)
}

fn process_single(
    input: &Path,
    output_dir: &Path,
    options: &StylePipelineOptions,
    master_palette: &[String],
) -> FileResult<StylePipelineEntry> {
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

    if let Some(target_side) = options.target_side {
        downsample_project(&mut project, target_side)?;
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
        snap_project_alpha(&mut project);
    }

    if options.cleanup_max_island > 0 {
        ops.push(AgentOp::Cleanup {
            max_island_size: options.cleanup_max_island,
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
        ops.push(AgentOp::AutoTrim { margin });
    }

    if !ops.is_empty() {
        agent_ops::apply_ops(&mut project, &ops, false)?;
    }

    let stem = input
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("asset");
    let out_pxp = output_dir.join(format!("{stem}.pxp"));
    write_project(&out_pxp, &project)?;

    let out_png = if options.export_png {
        let renderer = FrameRenderer::new(&project, None, None);
        let frames = project.manifest.frames.len();
        let w = project.manifest.width;
        let h = project.manifest.height;
        let mut sheet = RgbaImage::from_pixel(w * frames as u32, h, Rgba([0, 0, 0, 0]));
        for i in 0..frames {
            let img = renderer.diffuse(i)?;
            for y in 0..h {
                for x in 0..w {
                    sheet.put_pixel(i as u32 * w + x, y, *img.get_pixel(x, y));
                }
            }
        }
        let png_path = output_dir.join(format!("{stem}.png"));
        sheet.save(&png_path)?;
        Some(png_path.to_string_lossy().into_owned())
    } else {
        None
    };

    Ok(StylePipelineEntry {
        input: input.to_string_lossy().into_owned(),
        output_pxp: Some(out_pxp.to_string_lossy().into_owned()),
        output_png: out_png,
        width: project.manifest.width,
        height: project.manifest.height,
        frame_count: project.manifest.frames.len(),
        success: true,
        error: None,
    })
}

/// Crisp pixel-art majority/mode-biased downsampling that preserves sharp silhouettes instead of blurry bilinear edges.
fn downsample_project(project: &mut Project, max_side: u32) -> FileResult<()> {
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

    for cid in cel_ids {
        let Some(src) = project.cel_store.get(&cid) else {
            continue;
        };
        let mut dst = vec![0u8; (new_w * new_h * 4) as usize];
        for ny in 0..new_h {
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
                let mut opaque = 0u32;
                let mut buckets: BTreeMap<[u8; 3], (u32, u64, u64, u64)> = BTreeMap::new();
                for sy in sy0..sy1 {
                    for sx in sx0..sx1 {
                        total += 1;
                        let o = ((sy * old_w + sx) * 4) as usize;
                        if src[o + 3] >= 128 {
                            opaque += 1;
                            // Quantize bucket to 5-bit per channel so crisp flat areas win majority vote
                            let key = [src[o] >> 3, src[o + 1] >> 3, src[o + 2] >> 3];
                            let entry = buckets.entry(key).or_insert((0, 0, 0, 0));
                            entry.0 += 1;
                            entry.1 += u64::from(src[o]);
                            entry.2 += u64::from(src[o + 1]);
                            entry.3 += u64::from(src[o + 2]);
                        }
                    }
                }
                if opaque * 2 >= total && !buckets.is_empty() {
                    if let Some((_, &(cnt, sr, sg, sb))) =
                        buckets.iter().max_by_key(|(_, (cnt, _, _, _))| *cnt)
                    {
                        let d = ((ny * new_w + nx) * 4) as usize;
                        dst[d] = (sr / u64::from(cnt)) as u8;
                        dst[d + 1] = (sg / u64::from(cnt)) as u8;
                        dst[d + 2] = (sb / u64::from(cnt)) as u8;
                        dst[d + 3] = 255;
                    }
                }
            }
        }
        project.cel_store.insert(cid, dst);
    }

    let rx = f64::from(new_w) / f64::from(old_w);
    let ry = f64::from(new_h) / f64::from(old_h);
    for b in &mut project.manifest.metadata.boxes {
        b.rect.x *= rx;
        b.rect.y *= ry;
        b.rect.w = (b.rect.w * rx).max(1.0);
        b.rect.h = (b.rect.h * ry).max(1.0);
    }
    project.manifest.width = new_w;
    project.manifest.height = new_h;
    project.manifest.validated_buffers()?;
    Ok(())
}

fn snap_project_alpha(project: &mut Project) {
    for buf in project.cel_store.values_mut() {
        for px in buf.chunks_exact_mut(4) {
            if px[3] < 128 {
                px.copy_from_slice(&[0, 0, 0, 0]);
            } else {
                px[3] = 255;
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn run_style_pipeline(
    options: StylePipelineOptions,
) -> Result<StylePipelineReport, String> {
    run_file(move || run_pipeline(&options)).await
}
