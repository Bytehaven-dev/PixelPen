use std::collections::{BTreeMap, HashMap, HashSet, btree_map::Entry};

use base64::Engine;
use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent_ops::{self, AgentOp, ApplyOpsReport, format_rgba};
use crate::atlas::{parse_color, FrameRenderer};
use crate::exporters::media;
use crate::project_io::FileResult;
use crate::schema::{BoxKind, Project};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckerTheme {
    #[default]
    Dark,
    Light,
    None,
}

/// Inspection only. Project pixels, exact reads and visual diffs always use original RGBA.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewView {
    #[default]
    Color,
    Grayscale,
    Silhouette,
}

impl PreviewView {
    fn pixel(self, rgba: [u8; 4], checker: CheckerTheme) -> [u8; 4] {
        let [r, g, b, a] = rgba;
        let value = match self {
            Self::Color => return rgba,
            // Match the editor's value check in src/core/fx/colorAdjust.ts.
            Self::Grayscale => ((2126 * u32::from(r) + 7152 * u32::from(g)
                + 722 * u32::from(b) + 5000) / 10000) as u8,
            Self::Silhouette if checker == CheckerTheme::Dark => 255,
            Self::Silhouette => 0,
        };
        [value, value, value, a]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OnionSkin {
    Previous,
    Next,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewRegion {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewOptions {
    #[serde(default)]
    pub view: PreviewView,
    #[serde(default)]
    pub frame: Option<usize>,
    #[serde(default)]
    pub contact_sheet: bool,
    #[serde(default)]
    pub scale: Option<u32>,
    #[serde(default)]
    pub grid: bool,
    #[serde(default)]
    pub overlays: bool,
    #[serde(default)]
    pub checker: CheckerTheme,
    #[serde(default)]
    pub columns: Option<u32>,
    #[serde(default)]
    pub region: Option<PreviewRegion>,
    #[serde(default)]
    pub onion_skin: Option<OnionSkin>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderedPreview {
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub frames: Vec<usize>,
    pub region: Option<PreviewRegion>,
    pub onion_skin: Option<OnionSkin>,
    pub png_bytes: Vec<u8>,
}

impl RenderedPreview {
    pub fn png_base64(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(&self.png_bytes)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewReport {
    #[serde(flatten)]
    operations: ApplyOpsReport,
    visual_diff: Vec<Value>,
}

#[derive(Clone, Copy)]
struct TileDiff {
    count: usize,
    min_x: u32,
    min_y: u32,
    max_x: u32,
    max_y: u32,
}

impl Default for TileDiff {
    fn default() -> Self {
        Self {
            count: 0,
            min_x: u32::MAX,
            min_y: u32::MAX,
            max_x: 0,
            max_y: 0,
        }
    }
}

/// Compare actual composited pixels before scaling, grid, checker and overlays.
/// Besides the changed count and bounding box, reports clustered change regions,
/// the dominant color transitions and visible color counts for both states.
fn visual_diff(frame: usize, before: &RgbaImage, after: &RgbaImage) -> Value {
    let (width, height) = before.dimensions();
    let w = width as usize;
    let h = height as usize;
    let total = w * h;
    let (mut left, mut top) = (width, height);
    let (mut right, mut bottom, mut changed) = (0u32, 0u32, 0usize);
    let mut pairs: HashMap<([u8; 4], [u8; 4]), usize> = HashMap::new();
    let mut before_colors: HashSet<[u8; 4]> = HashSet::new();
    let mut after_colors: HashSet<[u8; 4]> = HashSet::new();
    let cols = width.div_ceil(REGION_TILE) as usize;
    let rows = height.div_ceil(REGION_TILE) as usize;
    let mut tiles = vec![TileDiff::default(); cols * rows];
    let a_raw = before.as_raw();
    let b_raw = after.as_raw();
    for y in 0..h {
        let row_off = y * w * 4;
        let ty = (y / REGION_TILE as usize) * cols;
        let y32 = y as u32;
        for x in 0..w {
            let off = row_off + x * 4;
            let a = [a_raw[off], a_raw[off + 1], a_raw[off + 2], a_raw[off + 3]];
            let b = [b_raw[off], b_raw[off + 1], b_raw[off + 2], b_raw[off + 3]];
            if a[3] > 0 {
                before_colors.insert(a);
            }
            if b[3] > 0 {
                after_colors.insert(b);
            }
            if a == b || (a[3] == 0 && b[3] == 0) {
                continue;
            }
            let x32 = x as u32;
            changed += 1;
            left = left.min(x32);
            top = top.min(y32);
            right = right.max(x32 + 1);
            bottom = bottom.max(y32 + 1);
            *pairs.entry((a, b)).or_default() += 1;
            let tile = &mut tiles[ty + x / REGION_TILE as usize];
            tile.count += 1;
            tile.min_x = tile.min_x.min(x32);
            tile.min_y = tile.min_y.min(y32);
            tile.max_x = tile.max_x.max(x32 + 1);
            tile.max_y = tile.max_y.max(y32 + 1);
        }
    }
    let bbox = (changed > 0).then(|| crate::atlas::Rect {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top,
    });
    let (regions, region_count) = changed_regions(&tiles, cols, rows);
    let mut sorted: Vec<(([u8; 4], [u8; 4]), usize)> = pairs.into_iter().collect();
    sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let color_changes: Vec<Value> = sorted
        .iter()
        .take(8)
        .map(|((from, to), pixels)| {
            json!({"from": format_rgba(*from), "to": format_rgba(*to), "pixels": pixels})
        })
        .collect();
    let changed_ratio = if total == 0 {
        0.0
    } else {
        (changed as f64 / total as f64 * 10_000.0).round() / 10_000.0
    };
    json!({
        "frame": frame,
        "changedPixels": changed,
        "changedRatio": changed_ratio,
        "bbox": bbox,
        "regions": regions,
        "regionCount": region_count,
        "colorChanges": color_changes,
        "uniqueColorsBefore": before_colors.len(),
        "uniqueColorsAfter": after_colors.len(),
    })
}

const REGION_TILE: u32 = 8;
const MAX_REPORTED_REGIONS: usize = 8;

/// Cluster changed pixels on an 8px tile grid so an agent can describe "where"
/// without scanning every changed coordinate.
fn changed_regions(tiles: &[TileDiff], cols: usize, rows: usize) -> (Vec<Value>, usize) {
    if cols == 0 || rows == 0 {
        return (Vec::new(), 0);
    }
    let mut visited = vec![false; tiles.len()];
    let mut regions: Vec<(crate::atlas::Rect, usize)> = Vec::new();
    for start in 0..tiles.len() {
        if tiles[start].count == 0 || visited[start] {
            continue;
        }
        let mut stack = vec![start];
        visited[start] = true;
        let (mut min_x, mut min_y, mut max_x, mut max_y, mut total) =
            (u32::MAX, u32::MAX, 0u32, 0u32, 0usize);
        while let Some(at) = stack.pop() {
            let tile = tiles[at];
            total += tile.count;
            min_x = min_x.min(tile.min_x);
            min_y = min_y.min(tile.min_y);
            max_x = max_x.max(tile.max_x);
            max_y = max_y.max(tile.max_y);
            let (cx, cy) = ((at % cols) as isize, (at / cols) as isize);
            for (dx, dy) in [
                (-1isize, 0isize), (1, 0), (0, -1), (0, 1),
                (-1, -1), (-1, 1), (1, -1), (1, 1),
            ] {
                let (nx, ny) = (cx + dx, cy + dy);
                if nx < 0 || ny < 0 || nx >= cols as isize || ny >= rows as isize {
                    continue;
                }
                let next = ny as usize * cols + nx as usize;
                if tiles[next].count > 0 && !visited[next] {
                    visited[next] = true;
                    stack.push(next);
                }
            }
        }
        regions.push((
            crate::atlas::Rect {
                x: min_x,
                y: min_y,
                w: max_x - min_x,
                h: max_y - min_y,
            },
            total,
        ));
    }
    let count = regions.len();
    regions.sort_by(|a, b| {
        b.1.cmp(&a.1).then_with(|| (a.0.y, a.0.x).cmp(&(b.0.y, b.0.x)))
    });
    let list: Vec<Value> = regions
        .into_iter()
        .take(MAX_REPORTED_REGIONS)
        .map(|(rect, pixels)| {
            json!({
                "x": rect.x, "y": rect.y, "w": rect.w, "h": rect.h, "changedPixels": pixels
            })
        })
        .collect();
    (list, count)
}

pub fn preview_plan(
    project: &Project,
    options: &PreviewOptions,
    ops: &[AgentOp],
) -> FileResult<(RenderedPreview, Option<PreviewReport>)> {
    preview_plan_with_trace(project, options, ops, agent_ops::StrokeTrace::default())
}

pub(crate) fn preview_plan_with_trace<P: AsRef<[u8]>>(
    project: &Project<P>,
    options: &PreviewOptions,
    ops: &[AgentOp],
    mut trace: agent_ops::StrokeTrace,
) -> FileResult<(RenderedPreview, Option<PreviewReport>)> {
    if ops.is_empty() {
        return Ok((render_preview(project, options, RenderMode::<P>::Normal)?, None));
    }
    let owned = Project {
        manifest: project.manifest.clone(),
        cel_store: project
            .cel_store
            .iter()
            .map(|(id, data)| (id.clone(), data.as_ref().to_vec()))
            .collect(),
        tilemap_store: project.tilemap_store.clone(),
        tile_pixel_store: project
            .tile_pixel_store
            .iter()
            .map(|(id, data)| (id.clone(), data.as_ref().to_vec()))
            .collect(),
    };
    let (candidate, operations) = agent_ops::plan_with_strokes(owned, ops, &mut trace)?;
    let mut report = PreviewReport { operations, visual_diff: Vec::new() };
    let preview = render_preview(&candidate, options, RenderMode::Plan(project, &mut report))?;
    Ok((preview, Some(report)))
}

pub enum BaselineSource {
    /// A previous revision of this tab, including the snapshot taken at stream start.
    Tab,
    /// An explicit baselinePath may come from an independent frame ID namespace.
    ExternalFile,
}

/// Side-by-side before/after comparison for one frame. Both tiles share the
/// view, scale, checker, grid and overlay options so they line up directly.
pub fn compare_preview<P: AsRef<[u8]>, Q: AsRef<[u8]>>(
    project: &Project<P>,
    baseline: &Project<Q>,
    source: BaselineSource,
    options: &PreviewOptions,
) -> FileResult<(RenderedPreview, Value)> {
    if options.contact_sheet {
        return Err("compare 不支持 contactSheet。".into());
    }
    if options.onion_skin.is_some() {
        return Err("compare 不支持 onionSkin。".into());
    }
    let total_frames = project.manifest.frames.len();
    if total_frames == 0 {
        return Err("工程没有可渲染的帧。".into());
    }
    if baseline.manifest.frames.is_empty() {
        return Err("对比基准工程没有可渲染的帧。".into());
    }
    let frame = options.frame.unwrap_or(project.manifest.active_frame);
    if frame >= total_frames {
        return Err(format!("帧索引 {frame} 越界（共 {total_frames} 帧）。").into());
    }
    let (region_w, region_h) = match options.region {
        Some(region) => (region.w, region.h),
        None => (project.manifest.width, project.manifest.height),
    };
    let auto_scale = (320 / region_w.max(region_h).max(1)).clamp(1, 16);
    let scale = options.scale.unwrap_or(auto_scale).clamp(1, 16);
    let resized = baseline.manifest.width != project.manifest.width
        || baseline.manifest.height != project.manifest.height;
    let frame_id = &project.manifest.frames[frame].id;
    // Preserve an ID match even if the frame moved. Only explicit files have
    // the ordinal fallback; in the same tab a missing ID means a new frame.
    let frames = &baseline.manifest.frames;
    let baseline_frame = frames.iter().position(|f| &f.id == frame_id).or_else(|| {
        (matches!(source, BaselineSource::ExternalFile) && frame < frames.len()).then_some(frame)
    });
    let options = PreviewOptions { scale: Some(scale), ..options.clone() };
    let (after_canvas, after_diffuse, _, _) =
        render_preview_canvas(project, &options, RenderMode::<P>::Normal)?;
    let base_options = PreviewOptions {
        frame: baseline_frame,
        region: if resized { None } else { options.region },
        ..options.clone()
    };
    let mode = if baseline_frame.is_some() {
        RenderMode::<Q>::Normal
    } else {
        RenderMode::Blank
    };
    let (before_canvas, before_diffuse, _, _) =
        render_preview_canvas(baseline, &base_options, mode)?;
    let diff = if resized {
        json!({"frame": frame, "changedPixels": null, "reason": "canvasResized"})
    } else if let (Some(before_img), Some(after_img)) = (before_diffuse.as_ref(), after_diffuse.as_ref()) {
        visual_diff(frame, before_img, after_img)
    } else {
        json!({"frame": frame, "changedPixels": null, "reason": "newFrame"})
    };
    let (png_bytes, width, height) = combine_side_by_side(&before_canvas, &after_canvas)?;
    let report = json!({
        "frame": frame,
        "baselineFrame": baseline_frame,
        "resized": resized,
        "baselineWidth": baseline.manifest.width,
        "baselineHeight": baseline.manifest.height,
        "visualDiff": diff,
    });
    Ok((
        RenderedPreview {
            width,
            height,
            scale,
            frames: vec![frame],
            region: options.region,
            onion_skin: None,
            png_bytes,
        },
        report,
    ))
}

/// Left tile is the baseline, right tile is the current state, separated by a thin accent bar.
fn combine_side_by_side(
    left: &RgbaImage,
    right: &RgbaImage,
) -> FileResult<(Vec<u8>, u32, u32)> {
    let gap = 6u32;
    let height = left.height().max(right.height());
    let width = left
        .width()
        .checked_add(gap)
        .and_then(|w| w.checked_add(right.width()))
        .ok_or("对比预览尺寸溢出，请减小 scale。")?;
    if width > 8192 || height > 8192 {
        return Err(format!("对比预览尺寸 {width}x{height} 过大，请减小 scale。").into());
    }
    let mut canvas = RgbaImage::new(width, height);
    let dst_stride = width as usize * 4;
    let left_stride = left.width() as usize * 4;
    let right_stride = right.width() as usize * 4;
    let right_x = (left.width() + gap) as usize * 4;
    let dst_raw = canvas.as_mut();
    let left_raw = left.as_raw();
    let right_raw = right.as_raw();
    for y in 0..left.height() as usize {
        dst_raw[y * dst_stride..y * dst_stride + left_stride]
            .copy_from_slice(&left_raw[y * left_stride..(y + 1) * left_stride]);
    }
    for y in 0..right.height() as usize {
        let start = y * dst_stride + right_x;
        dst_raw[start..start + right_stride]
            .copy_from_slice(&right_raw[y * right_stride..(y + 1) * right_stride]);
    }
    let accent = [96u8, 224, 148, 255];
    let bar_x = (left.width() + 2) as usize;
    for y in 0..height as usize {
        for dx in 0..2usize {
            let x = bar_x + dx;
            if x < (left.width() + gap) as usize && x < width as usize {
                let off = y * dst_stride + x * 4;
                dst_raw[off..off + 4].copy_from_slice(&accent);
            }
        }
    }
    let mut png = Vec::new();
    crate::project_io::operation::checkpoint()?;
    media::write_png(&mut png, &canvas)?;
    Ok((png, width, height))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PixelRegion {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub frame: Option<usize>,
    pub layer: Option<String>,
}

/// A bounded, lossless grid. Unlike the approximate full-frame ASCII overview,
/// every symbol (including transparent black) can be fed straight to drawGrid.
pub fn read_region<P: AsRef<[u8]>>(project: &Project<P>, region: &PixelRegion) -> FileResult<Value> {
    let m = &project.manifest;
    let PixelRegion { x, y, w, h, .. } = *region;
    if w == 0 || h == 0 || w.saturating_mul(h) > 4096
        || x.saturating_add(w) > m.width || y.saturating_add(h) > m.height
    {
        return Err(format!("region 必须在 {}×{} 画布内，面积为 1..4096 像素。", m.width, m.height).into());
    }
    let frame = region.frame.unwrap_or(m.active_frame);
    let source = m.frames.get(frame).ok_or("region.frame 越界。")?;
    let layer = region.layer.as_deref()
        .map(|id| agent_ops::resolve_raster_layer_id(project, Some(id)))
        .transpose()?;
    let merged;
    let pixels: Option<&[u8]> = if let Some(id) = &layer {
        source.cels.get(id).map(|cel| project.cel_store.get(cel)
            .map(AsRef::as_ref).ok_or("Cel 像素缺失。")).transpose()?
    } else {
        merged = FrameRenderer::new(project, None, None).diffuse(frame)?;
        Some(merged.as_raw())
    };
    let mut symbols = ('0'..='9').chain('a'..='z').chain('A'..='Z').chain('\u{4e00}'..='\u{5dff}');
    let mut colors = BTreeMap::new();
    let mut legend = BTreeMap::new();
    let mut rows = Vec::new();
    for py in y..y + h {
        crate::project_io::operation::checkpoint()?;
        let mut row = String::new();
        for px in x..x + w {
            let offset = ((py * m.width + px) * 4) as usize;
            let mut rgba = [0; 4];
            if let Some(data) = pixels {
                rgba.copy_from_slice(data.get(offset..offset+4).ok_or("Cel 像素长度异常。")?);
            }
            row.push(match colors.entry(rgba) {
                Entry::Occupied(entry) => *entry.get(),
                Entry::Vacant(entry) => {
                    let symbol = if rgba == [0; 4] {
                        '.'
                    } else {
                        symbols.next().ok_or("INTERNAL: 区域颜色符号不足。")?
                    };
                    legend.insert(symbol.to_string(), format_rgba(rgba));
                    *entry.insert(symbol)
                }
            });
        }
        rows.push(row);
    }
    Ok(json!({"frame": frame, "layer": layer, "x": x, "y": y, "w": w, "h": h,
              "rows": rows, "legend": legend}))
}

enum RenderMode<'a, Q = Vec<u8>> {
    Normal,
    Plan(&'a Project<Q>, &'a mut PreviewReport),
    /// Missing comparison frame. Keep the checker, region, grid and rulers,
    /// without borrowing any artwork or game metadata from an unrelated frame.
    Blank,
}

fn render_preview<P: AsRef<[u8]>, Q: AsRef<[u8]>>(
    project: &Project<P>,
    options: &PreviewOptions,
    mode: RenderMode<'_, Q>,
) -> FileResult<RenderedPreview> {
    let (canvas, _, scale, frames) = render_preview_canvas(project, options, mode)?;
    let (width, height) = canvas.dimensions();
    let mut png_bytes = Vec::new();
    crate::project_io::operation::checkpoint()?;
    media::write_png(&mut png_bytes, &canvas)?;
    crate::project_io::operation::checkpoint()?;
    Ok(RenderedPreview {
        width,
        height,
        scale,
        frames,
        region: options.region,
        onion_skin: options.onion_skin,
        png_bytes,
    })
}

/// Renders a crisp, nearest-neighbor upscaled preview canvas (single frame or contact sheet)
/// with optional pixel coordinate grid, ruler ticks, and Hitbox/Pivot/Socket visual overlays
/// so multimodal AI agents can visually inspect exact pixel coordinates.
fn render_preview_canvas<P: AsRef<[u8]>, Q: AsRef<[u8]>>(
    project: &Project<P>,
    options: &PreviewOptions,
    mode: RenderMode<'_, Q>,
) -> FileResult<(RgbaImage, Option<RgbaImage>, u32, Vec<usize>)> {
    let manifest = &project.manifest;
    let total_frames = manifest.frames.len();
    if total_frames == 0 {
        return Err("工程没有可渲染的帧。".into());
    }

    let frame_indices: Vec<usize> = if options.contact_sheet {
        (0..total_frames).collect()
    } else {
        let idx = options.frame.unwrap_or(manifest.active_frame);
        if idx >= total_frames {
            return Err(format!("帧索引 {idx} 越界（共 {total_frames} 帧）。").into());
        }
        vec![idx]
    };

    if options.onion_skin.is_some() && options.contact_sheet {
        return Err("onionSkin 不能与 contactSheet 同时使用。".into());
    }

    let (region_x, region_y, region_w, region_h) = match options.region {
        Some(region) => {
            if region.w == 0
                || region.h == 0
                || region.x.checked_add(region.w).is_none_or(|end| end > manifest.width)
                || region.y.checked_add(region.h).is_none_or(|end| end > manifest.height)
            {
                return Err(format!(
                    "预览区域必须在 {}×{} 画布内。",
                    manifest.width, manifest.height
                )
                .into());
            }
            (region.x, region.y, region.w, region.h)
        }
        None => (0, 0, manifest.width, manifest.height),
    };

    let auto_scale = {
        let longest = region_w.max(region_h).max(1);
        let target = if options.contact_sheet { 160 } else { 320 };
        (target / longest).clamp(1, 16)
    };
    let scale = options.scale.unwrap_or(auto_scale).clamp(1, 16);
    let renderer = FrameRenderer::new(project, None, None);
    let blank = matches!(mode, RenderMode::Blank);
    let mut baseline = match mode {
        RenderMode::Plan(before, report) => Some((FrameRenderer::new(before, None, None), &before.manifest, report)),
        _ => None,
    };

    let ruler = if options.grid && scale >= 4 { 14u32 } else { 0u32 };
    let cell_w = region_w.checked_mul(scale).ok_or("预览尺寸溢出，请减小 scale。")?;
    let cell_h = region_h.checked_mul(scale).ok_or("预览尺寸溢出，请减小 scale。")?;
    let pad = if options.contact_sheet { 10u32 } else { 0u32 };
    let header_h = if options.contact_sheet { 14u32 } else { 0u32 };
    let tile_w = cell_w.checked_add(ruler).ok_or("预览尺寸溢出，请减小 scale。")?;
    let tile_h = cell_h
        .checked_add(ruler)
        .and_then(|v| v.checked_add(header_h))
        .ok_or("预览尺寸溢出，请减小 scale。")?;

    let cols = if options.contact_sheet {
        options
            .columns
            .unwrap_or_else(|| (frame_indices.len() as f64).sqrt().ceil() as u32)
            .clamp(1, frame_indices.len() as u32)
    } else {
        1
    };
    let rows = (frame_indices.len() as u32).div_ceil(cols);
    let out_w = cols
        .checked_mul(tile_w)
        .and_then(|v| v.checked_add((cols + 1).checked_mul(pad)?))
        .ok_or("预览尺寸溢出，请减小 scale。")?;
    let out_h = rows
        .checked_mul(tile_h)
        .and_then(|v| v.checked_add((rows + 1).checked_mul(pad)?))
        .ok_or("预览尺寸溢出，请减小 scale。")?;
    if out_w > 8192 || out_h > 8192 {
        return Err(format!(
            "预览图尺寸 {out_w}x{out_h} 过大，请减小 scale（当前 {scale}）。"
        )
        .into());
    }

    let bg_fill = match options.checker {
        CheckerTheme::Dark => Rgba([22, 24, 28, 255]),
        CheckerTheme::Light => Rgba([238, 240, 244, 255]),
        CheckerTheme::None => Rgba([0, 0, 0, 0]),
    };
    let mut canvas = RgbaImage::from_pixel(out_w, out_h, bg_fill);
    let keep_diffuse = !options.contact_sheet && !blank;
    let mut single_diffuse = None;

    for (slot, &frame_idx) in frame_indices.iter().enumerate() {
        crate::project_io::operation::checkpoint()?;
        let diffuse = if blank {
            None
        } else {
            Some(renderer.diffuse(frame_idx)?)
        };
        if let (Some((original, old, report)), Some(diffuse)) = (&mut baseline, diffuse.as_ref()) {
            let id = &manifest.frames[frame_idx].id;
            let diff = if old.width != manifest.width || old.height != manifest.height {
                json!({"frame":frame_idx, "changedPixels":null, "reason":"canvasResized"})
            } else if let Some(i) = old.frames.iter().position(|f| f.id == *id) {
                visual_diff(frame_idx, &original.diffuse(i)?, diffuse)
            } else {
                json!({"frame":frame_idx, "changedPixels":null, "reason":"newFrame"})
            };
            report.visual_diff.push(diff);
        }
        let col = (slot as u32) % cols;
        let row = (slot as u32) / cols;
        let origin_x = pad + col * (tile_w + pad) + ruler;
        let origin_y = pad + row * (tile_h + pad) + header_h + ruler;

        if options.contact_sheet {
            let label_text = format!("#{}", frame_idx);
            draw_bitmap_text(
                &mut canvas,
                origin_x,
                origin_y - ruler - header_h + 3,
                &label_text,
                match options.checker {
                    CheckerTheme::Light => Rgba([38, 42, 52, 255]),
                    _ => Rgba([210, 218, 230, 255]),
                },
            );
        }

        let mut ghosts: Vec<(RgbaImage, f32)> = Vec::new();
        if let Some(onion) = options.onion_skin {
            if matches!(onion, OnionSkin::Previous | OnionSkin::Both) {
                if let Some(index) = frame_idx.checked_sub(1) {
                    ghosts.push((renderer.diffuse(index)?, 0.38));
                }
            }
            if matches!(onion, OnionSkin::Next | OnionSkin::Both) && frame_idx + 1 < total_frames {
                ghosts.push((renderer.diffuse(frame_idx + 1)?, 0.38));
            }
        }

        // Paint checkerboard, optional onion-skin ghosts, then nearest-neighbor upscaled frame pixels
        {
            let canvas_stride = out_w as usize * 4;
            let row_bytes = (region_w * scale) as usize * 4;
            let scale_usize = scale as usize;
            let diffuse_raw = diffuse.as_ref().map(RgbaImage::as_raw);
            let diffuse_w = manifest.width as usize;
            let canvas_raw = canvas.as_mut();
            for py in 0..region_h {
                crate::project_io::operation::checkpoint()?;
                let sy = region_y + py;
                let dst_y0 = (origin_y + py * scale) as usize;
                let first_row_start = dst_y0 * canvas_stride + origin_x as usize * 4;
                let out_row = &mut canvas_raw[first_row_start..first_row_start + row_bytes];
                let step = scale_usize * 4;
                for px in 0..region_w {
                    let sx = region_x + px;
                    let mut under = checker_color(options.checker, sx, sy);
                    for (ghost, opacity) in &ghosts {
                        let mut src = options.view.pixel(ghost.get_pixel(sx, sy).0, options.checker);
                        src[3] = (f32::from(src[3]) * *opacity).round() as u8;
                        under = alpha_over(under, src);
                    }
                    let final_px = if let Some(raw) = diffuse_raw {
                        let off = (sy as usize * diffuse_w + sx as usize) * 4;
                        let src = options.view.pixel(
                            [raw[off], raw[off + 1], raw[off + 2], raw[off + 3]],
                            options.checker,
                        );
                        alpha_over(under, src)
                    } else {
                        under
                    };
                    let dst_chunk = &mut out_row[px as usize * step..(px as usize + 1) * step];
                    for dst_px in dst_chunk.chunks_exact_mut(4) {
                        dst_px.copy_from_slice(&final_px);
                    }
                }
                for dy in 1..scale_usize {
                    let dst_start = (dst_y0 + dy) * canvas_stride + origin_x as usize * 4;
                    canvas_raw.copy_within(first_row_start..first_row_start + row_bytes, dst_start);
                }
            }
        }
        if keep_diffuse {
            single_diffuse = diffuse;
        }

        // Optional pixel coordinate grid + axis labels (absolute canvas coordinates)
        if options.grid {
            let minor = Rgba([255, 255, 255, 42]);
            let major = Rgba([96, 224, 148, 125]);
            let step = if manifest.width.max(manifest.height) <= 32 { 4 } else { 8 };
            for gx in 0..=region_w {
                let absolute = region_x + gx;
                let x = origin_x + (gx * scale).min(cell_w - 1);
                let col_rgba = if absolute % step == 0 { major } else { minor };
                if scale >= 4 || absolute % step == 0 {
                    for y in origin_y..(origin_y + cell_h) {
                        blend_pixel_on(&mut canvas, x, y, col_rgba);
                    }
                }
                if ruler > 0 && gx < region_w && absolute % step == 0 {
                    draw_bitmap_text(
                        &mut canvas,
                        origin_x + gx * scale + 1,
                        origin_y - ruler + 3,
                        &absolute.to_string(),
                        Rgba([168, 182, 200, 255]),
                    );
                }
            }
            for gy in 0..=region_h {
                let absolute = region_y + gy;
                let y = origin_y + (gy * scale).min(cell_h - 1);
                let col_rgba = if absolute % step == 0 { major } else { minor };
                if scale >= 4 || absolute % step == 0 {
                    for x in origin_x..(origin_x + cell_w) {
                        blend_pixel_on(&mut canvas, x, y, col_rgba);
                    }
                }
                if ruler > 0 && gy < region_h && absolute % step == 0 {
                    draw_bitmap_text(
                        &mut canvas,
                        origin_x.saturating_sub(ruler) + 1,
                        origin_y + gy * scale + 1,
                        &absolute.to_string(),
                        Rgba([168, 182, 200, 255]),
                    );
                }
            }
        }

        // Optional game metadata overlays (Hitbox/Hurtbox/Collider/Trigger, Pivot, Sockets)
        if options.overlays && !blank {
            let (region_xf, region_yf) = (f64::from(region_x), f64::from(region_y));
            let (region_right, region_bottom) =
                (f64::from(region_x + region_w), f64::from(region_y + region_h));
            for b in &manifest.metadata.boxes {
                if frame_idx < b.from_frame || frame_idx > b.to_frame {
                    continue;
                }
                // Clip each box to the rendered region instead of drawing outside the tile.
                let left = b.rect.x.max(region_xf);
                let top = b.rect.y.max(region_yf);
                let right = (b.rect.x + b.rect.w).min(region_right);
                let bottom = (b.rect.y + b.rect.h).min(region_bottom);
                if right <= left || bottom <= top {
                    continue;
                }
                let color = match b.kind {
                    BoxKind::Hitbox => Rgba([255, 76, 76, 235]),
                    BoxKind::Hurtbox => Rgba([72, 184, 255, 235]),
                    BoxKind::Collider => Rgba([255, 206, 68, 235]),
                    BoxKind::Trigger => Rgba([186, 114, 255, 235]),
                };
                let rx = origin_x as i32 + ((left - region_xf) * f64::from(scale)).round() as i32;
                let ry = origin_y as i32 + ((top - region_yf) * f64::from(scale)).round() as i32;
                let rw = ((right - left) * f64::from(scale)).round().max(1.0) as i32;
                let rh = ((bottom - top) * f64::from(scale)).round().max(1.0) as i32;
                draw_rect_outline(&mut canvas, rx, ry, rw, rh, color);
            }

            let pivot = manifest
                .metadata
                .frame_pivots
                .get(&frame_idx)
                .copied()
                .unwrap_or(manifest.metadata.pivot);
            let px = if pivot.normalized {
                pivot.x * f64::from(manifest.width)
            } else {
                pivot.x
            };
            let py = if pivot.normalized {
                pivot.y * f64::from(manifest.height)
            } else {
                pivot.y
            };
            if px >= region_xf && px <= region_right && py >= region_yf && py <= region_bottom {
                draw_crosshair(
                    &mut canvas,
                    origin_x as i32 + ((px - region_xf) * f64::from(scale)).round() as i32,
                    origin_y as i32 + ((py - region_yf) * f64::from(scale)).round() as i32,
                    4,
                    Rgba([62, 232, 128, 255]),
                );
            }

            for socket in &manifest.metadata.sockets {
                if let Some((_, key)) = socket.keyframes.range(..=frame_idx).next_back() {
                    if key.x >= region_xf && key.x <= region_right && key.y >= region_yf && key.y <= region_bottom {
                        draw_crosshair(
                            &mut canvas,
                            origin_x as i32 + ((key.x - region_xf) * f64::from(scale)).round() as i32,
                            origin_y as i32 + ((key.y - region_yf) * f64::from(scale)).round() as i32,
                            3,
                            Rgba([255, 168, 60, 255]),
                        );
                    }
                }
            }
        }
    }

    Ok((canvas, single_diffuse, scale, frame_indices))
}

/// Computes rich per-frame pixel diagnostics (bounding boxes, unique colors, off-palette counts,
/// stray 1px islands, adjacent frame diffs) and optional ASCII palette map for a frame.
pub fn inspect_deep<P: AsRef<[u8]>>(project: &Project<P>, ascii_frame: Option<usize>) -> FileResult<Value> {
    let manifest = &project.manifest;
    let renderer = FrameRenderer::new(project, None, None);
    let palette_set: HashSet<[u8; 4]> = manifest
        .palette
        .iter()
        .filter_map(|hex| parse_color(hex).ok())
        .collect();

    if ascii_frame.is_some_and(|idx| idx >= manifest.frames.len()) {
        return Err("asciiFrame 越界。".into());
    }
    let mut previous: Option<RgbaImage> = None;
    let mut ascii = None;
    let mut frame_diagnostics = Vec::with_capacity(manifest.frames.len());
    for idx in 0..manifest.frames.len() {
        crate::project_io::operation::checkpoint()?;
        let img = renderer.diffuse(idx)?;
        if ascii_frame == Some(idx) {
            ascii = Some(build_ascii_dump(&img, &manifest.palette));
        }
        let (w, h) = img.dimensions();
        let (wu, hu) = (w as usize, h as usize);
        let raw = img.as_raw();
        let prev_raw = previous.as_ref().map(RgbaImage::as_raw);
        let mut left = w;
        let mut top = h;
        let mut right = 0u32;
        let mut bottom = 0u32;
        let mut opaque_pixels = 0usize;
        let mut off_palette_pixels = 0usize;
        let mut partial_alpha_pixels = 0usize;
        let mut diff_count = 0usize;
        let mut color_counts: HashMap<[u8; 4], usize> = HashMap::new();
        for y in 0..hu {
            if y & 31 == 0 {
                crate::project_io::operation::checkpoint()?;
            }
            let row_off = y * wu * 4;
            let y32 = y as u32;
            for x in 0..wu {
                let off = row_off + x * 4;
                let px = [raw[off], raw[off + 1], raw[off + 2], raw[off + 3]];
                if let Some(prev) = prev_raw {
                    if prev[off..off + 4] != px {
                        diff_count += 1;
                    }
                }
                if px[3] == 0 {
                    continue;
                }
                let x32 = x as u32;
                left = left.min(x32);
                top = top.min(y32);
                right = right.max(x32 + 1);
                bottom = bottom.max(y32 + 1);
                opaque_pixels += 1;
                partial_alpha_pixels += usize::from(px[3] < 255);
                *color_counts.entry(px).or_default() += 1;
                if !palette_set.is_empty() && !palette_set.contains(&px) {
                    off_palette_pixels += 1;
                }
            }
        }
        let bbox = (left < right).then(|| crate::atlas::Rect {
            x: left,
            y: top,
            w: right - left,
            h: bottom - top,
        });
        let diff_from_prev = prev_raw.map(|_| diff_count);
        let mut top_colors: Vec<([u8; 4], usize)> = color_counts.into_iter().collect();
        top_colors.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let top_colors_json: Vec<Value> = top_colors
            .iter()
            .take(16)
            .map(|(rgba, count)| json!({"color": format_rgba(*rgba), "pixels": count}))
            .collect();

        let (suspects, isolated) = count_isolation(&img);
        crate::project_io::operation::checkpoint()?;

        frame_diagnostics.push(json!({
            "frame": idx,
            "id": manifest.frames[idx].id,
            "durationMs": manifest.frames[idx].duration_ms,
            "bbox": bbox,
            "opaquePixels": opaque_pixels,
            "uniqueColors": top_colors.len(),
            "offPalettePixels": off_palette_pixels,
            "partialAlphaPixels": partial_alpha_pixels,
            "fourNeighborSuspects": suspects,
            "eightNeighborIsolated": isolated,
            "stray1pxPixels": isolated,
            "diffPixelsFromPrev": diff_from_prev,
            "topColors": top_colors_json
        }));
        previous = Some(img);
    }

    Ok(json!({
        "palette": manifest.palette,
        "metadata": {
            "pivot": manifest.metadata.pivot,
            "slice9": manifest.metadata.slice9,
            "boxCount": manifest.metadata.boxes.len(),
            "boxes": manifest.metadata.boxes,
            "socketCount": manifest.metadata.sockets.len(),
            "sockets": manifest.metadata.sockets
        },
        "frameDiagnosticScope": "visibleComposite",
        "frameDiagnostics": frame_diagnostics,
        "asciiDump": ascii
    }))
}

fn build_ascii_dump(img: &RgbaImage, palette: &[String]) -> Value {
    let mut legend: BTreeMap<String, String> = BTreeMap::new();
    let mut color_to_char: BTreeMap<[u8; 4], char> = BTreeMap::new();
    let alphabet: Vec<char> = ('0'..='9')
        .chain('a'..='z')
        .chain('A'..='Z')
        .collect();

    for (idx, hex) in palette.iter().enumerate() {
        if let (Some(&ch), Ok(rgba)) = (alphabet.get(idx), parse_color(hex)) {
            if rgba[3] > 0 && !color_to_char.contains_key(&rgba) {
                color_to_char.insert(rgba, ch);
                legend.insert(ch.to_string(), format_rgba(rgba));
            }
        }
    }

    let mut next_extra = 0usize;
    let extra_chars: Vec<char> = "!@#$%^&*+-=?~".chars().collect();
    let mut rows = Vec::with_capacity(img.height() as usize);
    for y in 0..img.height() {
        let mut row = String::with_capacity(img.width() as usize);
        for x in 0..img.width() {
            let px = img.get_pixel(x, y).0;
            if px[3] == 0 {
                row.push('.');
            } else if let Some(&ch) = color_to_char.get(&px) {
                row.push(ch);
            } else if let Some(&ch) = extra_chars.get(next_extra) {
                next_extra += 1;
                color_to_char.insert(px, ch);
                legend.insert(ch.to_string(), format_rgba(px));
                row.push(ch);
            } else {
                row.push('?');
            }
        }
        rows.push(row);
    }

    json!({
        "width": img.width(),
        "height": img.height(),
        "legend": legend,
        "rows": rows
    })
}

// Only the eight-neighbor subset can be removed by a one-pixel cleanup.
pub(crate) fn count_isolation(img: &RgbaImage) -> (usize, usize) {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let raw = img.as_raw();
    let mut suspects = 0;
    let mut isolated = 0;
    let occupied = |x: usize, y: usize| x < w && y < h && raw[(y * w + x) * 4 + 3] != 0;
    for y in 0..h {
        if y & 31 == 0 && crate::project_io::operation::stopped() { break; }
        let row_off = y * w;
        for x in 0..w {
            if raw[(row_off + x) * 4 + 3] == 0 {
                continue;
            }
            let (left, top) = (x.wrapping_sub(1), y.wrapping_sub(1));
            if occupied(left, y) || occupied(x + 1, y) || occupied(x, top) || occupied(x, y + 1) {
                continue;
            }
            suspects += 1;
            if !(occupied(left, top)
                || occupied(x + 1, top)
                || occupied(left, y + 1)
                || occupied(x + 1, y + 1))
            {
                isolated += 1;
            }
        }
    }
    (suspects, isolated)
}

fn checker_color(theme: CheckerTheme, x: u32, y: u32) -> [u8; 4] {
    match theme {
        CheckerTheme::Dark => {
            if (x + y) % 2 == 0 {
                [38, 41, 48, 255]
            } else {
                [50, 54, 62, 255]
            }
        }
        CheckerTheme::Light => {
            if (x + y) % 2 == 0 {
                [246, 247, 250, 255]
            } else {
                [226, 230, 236, 255]
            }
        }
        CheckerTheme::None => [0, 0, 0, 0],
    }
}

fn alpha_over(dst: [u8; 4], src: [u8; 4]) -> [u8; 4] {
    let sa = u32::from(src[3]);
    if sa == 0 {
        return dst;
    }
    if sa == 255 {
        return src;
    }
    let da = u32::from(dst[3]);
    let inv = 255 - sa;
    let out_a = sa + (da * inv + 127) / 255;
    if out_a == 0 {
        return [0, 0, 0, 0];
    }
    let blend = |s: u8, d: u8| -> u8 {
        let num = u32::from(s) * sa + (u32::from(d) * da * inv + 127) / 255;
        ((num + out_a / 2) / out_a).min(255) as u8
    };
    [
        blend(src[0], dst[0]),
        blend(src[1], dst[1]),
        blend(src[2], dst[2]),
        out_a as u8,
    ]
}

fn blend_pixel_on(img: &mut RgbaImage, x: u32, y: u32, src: Rgba<u8>) {
    if x < img.width() && y < img.height() {
        let dst = img.get_pixel(x, y).0;
        img.put_pixel(x, y, Rgba(alpha_over(dst, src.0)));
    }
}

fn draw_rect_outline(img: &mut RgbaImage, x: i32, y: i32, w: i32, h: i32, color: Rgba<u8>) {
    for dx in 0..w {
        for py in [y, y + h - 1] {
            if x + dx >= 0 && py >= 0 {
                blend_pixel_on(img, (x + dx) as u32, py as u32, color);
            }
        }
    }
    for dy in 0..h {
        for px in [x, x + w - 1] {
            if px >= 0 && y + dy >= 0 {
                blend_pixel_on(img, px as u32, (y + dy) as u32, color);
            }
        }
    }
}

fn draw_crosshair(img: &mut RgbaImage, cx: i32, cy: i32, radius: i32, color: Rgba<u8>) {
    for d in -radius..=radius {
        if cx + d >= 0 && cy >= 0 {
            blend_pixel_on(img, (cx + d) as u32, cy as u32, color);
        }
        if cx >= 0 && cy + d >= 0 {
            blend_pixel_on(img, cx as u32, (cy + d) as u32, color);
        }
    }
}

/// Tiny crisp 3x5 bitmap font for pixel ruler axis numbers and frame badges (`0-9`, `#`).
fn draw_bitmap_text(img: &mut RgbaImage, x: u32, y: u32, text: &str, color: Rgba<u8>) {
    let mut cursor = x;
    for ch in text.chars() {
        let rows: [u8; 5] = match ch {
            '0' => [0b111, 0b101, 0b101, 0b101, 0b111],
            '1' => [0b010, 0b110, 0b010, 0b010, 0b111],
            '2' => [0b111, 0b001, 0b111, 0b100, 0b111],
            '3' => [0b111, 0b001, 0b111, 0b001, 0b111],
            '4' => [0b101, 0b101, 0b111, 0b001, 0b001],
            '5' => [0b111, 0b100, 0b111, 0b001, 0b111],
            '6' => [0b111, 0b100, 0b111, 0b101, 0b111],
            '7' => [0b111, 0b001, 0b001, 0b010, 0b010],
            '8' => [0b111, 0b101, 0b111, 0b101, 0b111],
            '9' => [0b111, 0b101, 0b111, 0b001, 0b111],
            '#' => [0b101, 0b111, 0b101, 0b111, 0b101],
            _ => [0, 0, 0, 0, 0],
        };
        for (ry, bits) in rows.iter().enumerate() {
            for rx in 0..3u32 {
                if (bits >> (2 - rx)) & 1 != 0 {
                    blend_pixel_on(img, cursor + rx, y + ry as u32, color);
                }
            }
        }
        cursor += 4;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_ops;

    #[test]
    fn deep_diagnostics_keep_diagonal_pairs_separate_from_single_pixel_islands() {
        let mut project = agent_ops::create_project(serde_json::from_value(json!({
            "width":2, "height":2, "frames":2, "palette":["#ff0000"]
        })).unwrap()).unwrap();
        for (frame, pixels) in project.manifest.frames.iter().zip([1, 2]) {
            let data = project.cel_store.get_mut(&frame.cels["layer-1"]).unwrap();
            data[..4].copy_from_slice(&[255, 0, 0, 255]);
            if pixels == 2 {
                data[12..].copy_from_slice(&[1, 2, 3, 1]);
            }
        }
        let report = inspect_deep(&project, None).unwrap();
        let frames = &report["frameDiagnostics"];
        assert_eq!(frames[0]["fourNeighborSuspects"], 1);
        assert_eq!(frames[0]["eightNeighborIsolated"], 1);
        assert_eq!(frames[0]["stray1pxPixels"], 1);
        assert_eq!(frames[1]["fourNeighborSuspects"], 2);
        assert_eq!(frames[1]["eightNeighborIsolated"], 0);
        assert_eq!(frames[1]["stray1pxPixels"], 0);
        assert_eq!(frames[1]["partialAlphaPixels"], 1);
    }

    #[test]
    fn read_region_handles_a_distinct_symbol_for_every_pixel_at_the_limit() {
        let mut project = agent_ops::create_project(serde_json::from_value(json!({
            "width": 65, "height": 64, "frames": 1, "palette": ["#ff0000"]
        })).unwrap()).unwrap();
        let id = &project.manifest.frames[0].cels["layer-1"];
        for (index, pixel) in project.cel_store.get_mut(id).unwrap().chunks_exact_mut(4).enumerate() {
            pixel.copy_from_slice(&[index as u8, (index >> 8) as u8, 0, 255]);
        }
        let mut region = PixelRegion { x: 0, y: 0, w: 64, h: 64, frame: None, layer: Some("layer-1".into()) };
        let grid = read_region(&project, &region).unwrap();
        assert_eq!(grid["legend"].as_object().unwrap().len(), 4096);
        assert_eq!(grid["rows"][63].as_str().unwrap().chars().count(), 64);
        region.w = 65;
        assert!(read_region(&project, &region).is_err());
    }

    fn two_pixel_frames() -> Project {
        let mut project = agent_ops::create_project(
            serde_json::from_value(json!({
                "width": 4, "height": 4, "frames": 2, "palette": ["#ff0000", "#00ff00", "#0000ff"]
            }))
            .unwrap(),
        )
        .unwrap();
        for (frame, pixels) in [(0usize, vec![(1usize, 1usize, [255, 0, 0, 255])]), (1usize, vec![(2, 1, [0, 255, 0, 255])])] {
            let id = project.manifest.frames[frame].cels["layer-1"].clone();
            let data = project.cel_store.get_mut(&id).unwrap();
            for (x, y, rgba) in pixels {
                let offset = (y * 4 + x) * 4;
                data[offset..offset + 4].copy_from_slice(&rgba);
            }
        }
        project
    }

    #[test]
    fn preview_region_crops_and_auto_scales_from_the_region_size() {
        let mut project = two_pixel_frames();
        let id = project.manifest.frames[0].cels["layer-1"].clone();
        let data = project.cel_store.get_mut(&id).unwrap();
        data[((1 * 4 + 2) * 4)..((1 * 4 + 2) * 4) + 4].copy_from_slice(&[0, 255, 0, 255]);
        data[((2 * 4 + 1) * 4)..((2 * 4 + 1) * 4) + 4].copy_from_slice(&[0, 0, 255, 255]);
        let options = PreviewOptions {
            frame: Some(0),
            region: Some(PreviewRegion { x: 1, y: 1, w: 2, h: 2 }),
            scale: Some(4),
            checker: CheckerTheme::None,
            ..PreviewOptions::default()
        };
        let rendered = render_preview(&project, &options, RenderMode::<Vec<u8>>::Normal).unwrap();
        assert_eq!((rendered.width, rendered.height, rendered.scale), (8, 8, 4));
        assert_eq!(rendered.region, options.region);
        let img = image::load_from_memory(&rendered.png_bytes).unwrap().to_rgba8();
        assert_eq!(img.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(img.get_pixel(4, 0).0, [0, 255, 0, 255]);
        assert_eq!(img.get_pixel(0, 4).0, [0, 0, 255, 255]);
        assert_eq!(img.get_pixel(4, 4).0, [0, 0, 0, 0]);

        let auto = render_preview(
            &project,
            &PreviewOptions {
                frame: Some(0),
                region: Some(PreviewRegion { x: 1, y: 1, w: 2, h: 2 }),
                ..PreviewOptions::default()
            },
            RenderMode::<Vec<u8>>::Normal,
        )
        .unwrap();
        assert_eq!(auto.scale, 16);
        let bad = PreviewOptions {
            frame: Some(0),
            region: Some(PreviewRegion { x: 3, y: 0, w: 2, h: 2 }),
            ..PreviewOptions::default()
        };
        assert!(render_preview(&project, &bad, RenderMode::<Vec<u8>>::Normal).is_err());
    }

    #[test]
    fn compare_preview_renders_side_by_side_and_reports_regions_and_colors() {
        let mut before = agent_ops::create_project(
            serde_json::from_value(json!({
                "width": 24, "height": 8, "frames": 1, "palette": ["#ff0000", "#00ff00", "#0000ff"]
            }))
            .unwrap(),
        )
        .unwrap();
        let set = |project: &mut Project, x: usize, y: usize, rgba: [u8; 4]| {
            let id = project.manifest.frames[0].cels["layer-1"].clone();
            let data = project.cel_store.get_mut(&id).unwrap();
            let o = (y * 24 + x) * 4;
            data[o..o + 4].copy_from_slice(&rgba);
        };
        set(&mut before, 1, 1, [255, 0, 0, 255]);
        let mut after = before.clone();
        set(&mut after, 2, 6, [0, 0, 255, 255]);
        set(&mut after, 20, 6, [0, 255, 0, 255]);
        let options = PreviewOptions {
            frame: Some(0),
            scale: Some(1),
            checker: CheckerTheme::None,
            ..PreviewOptions::default()
        };
        let (rendered, report) = compare_preview(&after, &before, BaselineSource::Tab, &options).unwrap();
        // Two 24x8 tiles with a 6px divider: 24 + 6 + 24 = 54.
        assert_eq!((rendered.width, rendered.height, rendered.scale), (54, 8, 1));
        let img = image::load_from_memory(&rendered.png_bytes).unwrap().to_rgba8();
        assert_eq!(img.get_pixel(1, 1).0, [255, 0, 0, 255]);
        assert_eq!(img.get_pixel(2, 6).0, [0, 0, 0, 0]);
        assert_eq!(img.get_pixel(24 + 6 + 2, 6).0, [0, 0, 255, 255]);
        assert_eq!(img.get_pixel(24 + 6 + 20, 6).0, [0, 255, 0, 255]);
        let diff = &report["visualDiff"];
        assert_eq!(diff["frame"], 0);
        assert_eq!(diff["changedPixels"], 2);
        let ratio = diff["changedRatio"].as_f64().unwrap();
        assert!((ratio - 2.0 / 192.0).abs() < 0.0001, "{ratio}");
        assert_eq!(diff["regionCount"], 2);
        let regions = diff["regions"].as_array().unwrap();
        assert_eq!(regions.len(), 2);
        assert_eq!((regions[0]["x"].as_u64(), regions[0]["y"].as_u64()), (Some(2), Some(6)));
        assert_eq!((regions[1]["x"].as_u64(), regions[1]["y"].as_u64()), (Some(20), Some(6)));
        assert_eq!(diff["uniqueColorsBefore"], 1);
        assert_eq!(diff["uniqueColorsAfter"], 3);
        let changes = diff["colorChanges"].as_array().unwrap();
        assert_eq!(changes.len(), 2);
        assert!(changes.iter().any(|c| c["from"] == "#00000000" && c["to"] == "#00ff00" && c["pixels"] == 1));
        let sheet = PreviewOptions { contact_sheet: true, ..Default::default() };
        assert!(compare_preview(&after, &before, BaselineSource::Tab, &sheet).is_err());
    }

    fn insert_blue(before: &Project, index: usize) -> (Project, Vec<AgentOp>) {
        let ops: Vec<AgentOp> = serde_json::from_value(json!([
            {"op":"addFrame", "index":index},
            {"op":"setPixels", "frame":index, "pixels":[{"x":0,"y":0,"color":"#0000ff"}]}
        ])).unwrap();
        (agent_ops::plan_ops(before, &ops).unwrap().0, ops)
    }

    #[test]
    fn compare_tab_insert_matches_plan_and_never_borrows_an_old_frame() {
        let before = two_pixel_frames();
        for index in 0..=2 {
            let (after, ops) = insert_blue(&before, index);
            let options = PreviewOptions {
                frame: Some(index), scale: Some(1), checker: CheckerTheme::None, ..Default::default()
            };
            let (_, plan) = preview_plan(&before, &options, &ops).unwrap();
            let (image, report) = compare_preview(&after, &before, BaselineSource::Tab, &options).unwrap();
            assert_eq!(report.get("baselineFrame"), Some(&Value::Null));
            assert_eq!(report["visualDiff"], plan.unwrap().visual_diff[0]);
            assert_eq!(report["visualDiff"], json!({"frame":index,"changedPixels":null,"reason":"newFrame"}));
            let pixels = image::load_from_memory(&image.png_bytes).unwrap().to_rgba8();
            assert_eq!(pixels.dimensions(), (14, 4));
            assert!(image::imageops::crop_imm(&pixels, 0, 0, 4, 4).to_image().pixels().all(|p| p.0 == [0; 4]));
            assert_eq!(pixels.get_pixel(10, 0).0, [0, 0, 255, 255]);

            for old in 0..2 {
                let moved = old + usize::from(old >= index);
                let target = PreviewOptions { frame: Some(moved), ..options.clone() };
                let (_, report) = compare_preview(&after, &before, BaselineSource::Tab, &target).unwrap();
                assert_eq!(report["baselineFrame"], old);
                assert_eq!(report["visualDiff"]["changedPixels"], 0);
            }
        }
    }

    #[test]
    fn compare_blank_keeps_cropped_grid_and_checker_without_old_overlays() {
        let before = two_pixel_frames();
        let (after, _) = insert_blue(&before, 1);
        let options = PreviewOptions {
            frame: Some(1), scale: Some(5), checker: CheckerTheme::Light, grid: true, overlays: true,
            region: Some(PreviewRegion { x: 1, y: 0, w: 3, h: 3 }), view: PreviewView::Grayscale,
            ..Default::default()
        };
        let (pair, _) = compare_preview(&after, &before, BaselineSource::Tab, &options).unwrap();
        let actual = image::load_from_memory(&pair.png_bytes).unwrap().to_rgba8();
        let mut empty = before.clone();
        for cel in empty.cel_store.values_mut() {
            cel.fill(0);
        }
        let plain = PreviewOptions { overlays: false, ..options };
        let rendered = render_preview(&empty, &plain, RenderMode::<Vec<u8>>::Normal).unwrap();
        let expected = image::load_from_memory(&rendered.png_bytes).unwrap().to_rgba8();
        assert_eq!(actual.dimensions(), (expected.width() * 2 + 6, expected.height()));
        assert_eq!(image::imageops::crop_imm(&actual, 0, 0, expected.width(), expected.height()).to_image(), expected);
    }

    #[test]
    fn compare_external_prefers_id_then_ordinal_then_blank() {
        let before = two_pixel_frames();
        for (insert, frame, expected_frame, changed) in [
            (0, 1, Some(0), Some(0)), // moved first frame, despite a different frame at index 1
            (1, 1, Some(1), Some(2)), // unmatched ID with an available ordinal
            (2, 2, None, None),
        ] {
            let (after, _) = insert_blue(&before, insert);
            let options = PreviewOptions {
                frame: Some(frame), scale: Some(1), checker: CheckerTheme::None, ..Default::default()
            };
            let (pair, report) = compare_preview(&after, &before, BaselineSource::ExternalFile, &options).unwrap();
            assert_eq!(report["baselineFrame"], json!(expected_frame));
            assert_eq!(report["visualDiff"]["changedPixels"], json!(changed));
            let pixels = image::load_from_memory(&pair.png_bytes).unwrap().to_rgba8();
            let expected = expected_frame.map_or_else(
                || RgbaImage::new(4, 4),
                |i| FrameRenderer::new(&before, None, None).diffuse(i).unwrap(),
            );
            assert_eq!(image::imageops::crop_imm(&pixels, 0, 0, 4, 4).to_image(), expected);
        }
    }

    #[test]
    fn onion_skin_blends_adjacent_frames_under_the_current_frame() {
        let project = two_pixel_frames();
        let options = PreviewOptions {
            frame: Some(1),
            scale: Some(1),
            checker: CheckerTheme::None,
            onion_skin: Some(OnionSkin::Previous),
            ..PreviewOptions::default()
        };
        let rendered = render_preview(&project, &options, RenderMode::<Vec<u8>>::Normal).unwrap();
        assert_eq!(rendered.onion_skin, Some(OnionSkin::Previous));
        let img = image::load_from_memory(&rendered.png_bytes).unwrap().to_rgba8();
        // Current frame pixel stays opaque; the previous position becomes a translucent ghost.
        assert_eq!(img.get_pixel(2, 1).0, [0, 255, 0, 255]);
        let ghost = img.get_pixel(1, 1).0;
        assert!((90..=105).contains(&ghost[3]), "{ghost:?}");
        assert_eq!(ghost[0], 255);
        assert!(render_preview(
            &project,
            &PreviewOptions {
                contact_sheet: true,
                onion_skin: Some(OnionSkin::Previous),
                ..PreviewOptions::default()
            },
            RenderMode::<Vec<u8>>::Normal,
        )
        .is_err());
    }
}
