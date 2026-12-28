use std::collections::{BTreeMap, HashSet};
use std::io::Cursor;

use base64::Engine;
use image::{ImageFormat, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent_ops::{self, AgentOp, ApplyOpsReport, format_rgba};
use crate::atlas::{parse_color, trim_rect, FrameRenderer};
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderedPreview {
    pub width: u32,
    pub height: u32,
    pub scale: u32,
    pub frames: Vec<usize>,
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

/// Compare actual composited pixels before scaling, grid, checker and overlays.
fn visual_diff(frame: usize, before: &RgbaImage, after: &RgbaImage) -> Value {
    let (mut left, mut top) = before.dimensions();
    let (mut right, mut bottom, mut changed) = (0, 0, 0);
    for ((x, y, a), b) in before.enumerate_pixels().zip(after.pixels()) {
        if a == b || (a[3] == 0 && b[3] == 0) {
            continue;
        }
        changed += 1;
        left = left.min(x);
        top = top.min(y);
        right = right.max(x + 1);
        bottom = bottom.max(y + 1);
    }
    let bbox = (changed > 0).then(|| crate::atlas::Rect {
        x: left, y: top, w: right - left, h: bottom - top,
    });
    json!({"frame": frame, "changedPixels": changed, "bbox": bbox})
}

pub fn preview_plan(
    project: &Project,
    options: &PreviewOptions,
    ops: &[AgentOp],
) -> FileResult<(RenderedPreview, Option<PreviewReport>)> {
    preview_plan_with_trace(project, options, ops, agent_ops::StrokeTrace::default())
}

pub(crate) fn preview_plan_with_trace(
    project: &Project,
    options: &PreviewOptions,
    ops: &[AgentOp],
    mut trace: agent_ops::StrokeTrace,
) -> FileResult<(RenderedPreview, Option<PreviewReport>)> {
    if ops.is_empty() {
        return Ok((render_preview(project, options, None)?, None));
    }
    let (candidate, operations) = agent_ops::plan_with_strokes(project.clone(), ops, &mut trace)?;
    let mut report = PreviewReport { operations, visual_diff: Vec::new() };
    let preview = render_preview(&candidate, options, Some((project, &mut report)))?;
    Ok((preview, Some(report)))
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
pub fn read_region(project: &Project, region: &PixelRegion) -> FileResult<Value> {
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
            .map(Vec::as_slice).ok_or("Cel 像素缺失。")).transpose()?
    } else {
        merged = FrameRenderer::new(project, None, None).diffuse(frame)?;
        Some(merged.as_raw())
    };
    let mut symbols = ('0'..='9').chain('a'..='z').chain('A'..='Z').chain('\u{4e00}'..='\u{5dff}');
    let mut colors = BTreeMap::new();
    let mut legend = BTreeMap::new();
    let mut rows = Vec::new();
    for py in y..y + h {
        let mut row = String::new();
        for px in x..x + w {
            let offset = ((py * m.width + px) * 4) as usize;
            let mut rgba = [0; 4];
            if let Some(data) = pixels {
                rgba.copy_from_slice(data.get(offset..offset+4).ok_or("Cel 像素长度异常。")?);
            }
            row.push(*colors.entry(rgba).or_insert_with(|| {
                let symbol = if rgba == [0; 4] { '.' } else { symbols.next().unwrap() };
                legend.insert(symbol.to_string(), format_rgba(rgba));
                symbol
            }));
        }
        rows.push(row);
    }
    Ok(json!({"frame": frame, "layer": layer, "x": x, "y": y, "w": w, "h": h,
              "rows": rows, "legend": legend}))
}

/// Renders a crisp, nearest-neighbor upscaled PNG preview (single frame or contact sheet)
/// with optional pixel coordinate grid, ruler ticks, and Hitbox/Pivot/Socket visual overlays
/// so multimodal AI agents can visually inspect exact pixel coordinates.
fn render_preview(
    project: &Project,
    options: &PreviewOptions,
    comparison: Option<(&Project, &mut PreviewReport)>,
) -> FileResult<RenderedPreview> {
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

    let auto_scale = {
        let longest = manifest.width.max(manifest.height).max(1);
        let target = if options.contact_sheet { 160 } else { 320 };
        (target / longest).clamp(1, 16)
    };
    let scale = options.scale.unwrap_or(auto_scale).clamp(1, 16);
    let renderer = FrameRenderer::new(project, None, None);
    let mut baseline = comparison.map(|(before, report)| {
        (FrameRenderer::new(before, None, None), &before.manifest, report)
    });

    let ruler = if options.grid && scale >= 4 { 14u32 } else { 0u32 };
    let cell_w = manifest.width * scale;
    let cell_h = manifest.height * scale;
    let pad = if options.contact_sheet { 10u32 } else { 0u32 };
    let header_h = if options.contact_sheet { 14u32 } else { 0u32 };
    let tile_w = cell_w + ruler;
    let tile_h = cell_h + ruler + header_h;

    let cols = if options.contact_sheet {
        options
            .columns
            .unwrap_or_else(|| (frame_indices.len() as f64).sqrt().ceil() as u32)
            .clamp(1, frame_indices.len() as u32)
    } else {
        1
    };
    let rows = (frame_indices.len() as u32).div_ceil(cols);
    let out_w = cols * tile_w + (cols + 1) * pad;
    let out_h = rows * tile_h + (rows + 1) * pad;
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

    for (slot, &frame_idx) in frame_indices.iter().enumerate() {
        let diffuse = renderer.diffuse(frame_idx)?;
        if let Some((original, old, report)) = &mut baseline {
            let id = &manifest.frames[frame_idx].id;
            let diff = if old.width != manifest.width || old.height != manifest.height {
                json!({"frame":frame_idx, "changedPixels":null, "reason":"canvasResized"})
            } else if let Some(i) = old.frames.iter().position(|f| f.id == *id) {
                visual_diff(frame_idx, &original.diffuse(i)?, &diffuse)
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

        // Paint checkerboard + nearest-neighbor upscaled frame pixels
        for py in 0..manifest.height {
            for px in 0..manifest.width {
                let src = options.view.pixel(diffuse.get_pixel(px, py).0, options.checker);
                let base = match options.checker {
                    CheckerTheme::Dark => {
                        if (px + py) % 2 == 0 {
                            [38, 41, 48, 255]
                        } else {
                            [50, 54, 62, 255]
                        }
                    }
                    CheckerTheme::Light => {
                        if (px + py) % 2 == 0 {
                            [246, 247, 250, 255]
                        } else {
                            [226, 230, 236, 255]
                        }
                    }
                    CheckerTheme::None => [0, 0, 0, 0],
                };
                let final_px = Rgba(alpha_over(base, src));
                for sy in 0..scale {
                    for sx in 0..scale {
                        canvas.put_pixel(origin_x + px * scale + sx, origin_y + py * scale + sy, final_px);
                    }
                }
            }
        }

        // Optional pixel coordinate grid + axis labels
        if options.grid {
            let minor = Rgba([255, 255, 255, 42]);
            let major = Rgba([96, 224, 148, 125]);
            let step = if manifest.width.max(manifest.height) <= 32 { 4 } else { 8 };
            for gx in 0..=manifest.width {
                let x = origin_x + (gx * scale).min(cell_w - 1);
                let col_rgba = if gx % step == 0 { major } else { minor };
                if scale >= 4 || gx % step == 0 {
                    for y in origin_y..(origin_y + cell_h) {
                        blend_pixel_on(&mut canvas, x, y, col_rgba);
                    }
                }
                if ruler > 0 && gx < manifest.width && gx % step == 0 {
                    draw_bitmap_text(
                        &mut canvas,
                        origin_x + gx * scale + 1,
                        origin_y - ruler + 3,
                        &gx.to_string(),
                        Rgba([168, 182, 200, 255]),
                    );
                }
            }
            for gy in 0..=manifest.height {
                let y = origin_y + (gy * scale).min(cell_h - 1);
                let col_rgba = if gy % step == 0 { major } else { minor };
                if scale >= 4 || gy % step == 0 {
                    for x in origin_x..(origin_x + cell_w) {
                        blend_pixel_on(&mut canvas, x, y, col_rgba);
                    }
                }
                if ruler > 0 && gy < manifest.height && gy % step == 0 {
                    draw_bitmap_text(
                        &mut canvas,
                        origin_x.saturating_sub(ruler) + 1,
                        origin_y + gy * scale + 1,
                        &gy.to_string(),
                        Rgba([168, 182, 200, 255]),
                    );
                }
            }
        }

        // Optional game metadata overlays (Hitbox/Hurtbox/Collider/Trigger, Pivot, Sockets)
        if options.overlays {
            for b in &manifest.metadata.boxes {
                if frame_idx < b.from_frame || frame_idx > b.to_frame {
                    continue;
                }
                let color = match b.kind {
                    BoxKind::Hitbox => Rgba([255, 76, 76, 235]),
                    BoxKind::Hurtbox => Rgba([72, 184, 255, 235]),
                    BoxKind::Collider => Rgba([255, 206, 68, 235]),
                    BoxKind::Trigger => Rgba([186, 114, 255, 235]),
                };
                let rx = origin_x as i32 + (b.rect.x * f64::from(scale)).round() as i32;
                let ry = origin_y as i32 + (b.rect.y * f64::from(scale)).round() as i32;
                let rw = (b.rect.w * f64::from(scale)).round().max(1.0) as i32;
                let rh = (b.rect.h * f64::from(scale)).round().max(1.0) as i32;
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
            draw_crosshair(
                &mut canvas,
                origin_x as i32 + (px * f64::from(scale)).round() as i32,
                origin_y as i32 + (py * f64::from(scale)).round() as i32,
                4,
                Rgba([62, 232, 128, 255]),
            );

            for socket in &manifest.metadata.sockets {
                if let Some((_, key)) = socket.keyframes.range(..=frame_idx).next_back() {
                    draw_crosshair(
                        &mut canvas,
                        origin_x as i32 + (key.x * f64::from(scale)).round() as i32,
                        origin_y as i32 + (key.y * f64::from(scale)).round() as i32,
                        3,
                        Rgba([255, 168, 60, 255]),
                    );
                }
            }
        }
    }

    let mut png_bytes = Vec::new();
    canvas.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)?;
    Ok(RenderedPreview {
        width: out_w,
        height: out_h,
        scale,
        frames: frame_indices,
        png_bytes,
    })
}

/// Computes rich per-frame pixel diagnostics (bounding boxes, unique colors, off-palette counts,
/// stray 1px islands, adjacent frame diffs) and optional ASCII palette map for a frame.
pub fn inspect_deep(project: &Project, ascii_frame: Option<usize>) -> FileResult<Value> {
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
        let img = renderer.diffuse(idx)?;
        if ascii_frame == Some(idx) {
            ascii = Some(build_ascii_dump(&img, &manifest.palette));
        }
        let bbox = trim_rect(&img);
        let mut opaque_pixels = 0usize;
        let mut off_palette_pixels = 0usize;
        let mut partial_alpha_pixels = 0usize;
        let mut color_counts: BTreeMap<[u8; 4], usize> = BTreeMap::new();
        for px in img.pixels() {
            if px.0[3] == 0 {
                continue;
            }
            opaque_pixels += 1;
            partial_alpha_pixels += usize::from(px.0[3] < 255);
            *color_counts.entry(px.0).or_default() += 1;
            if !palette_set.is_empty() && !palette_set.contains(&px.0) {
                off_palette_pixels += 1;
            }
        }
        let mut top_colors: Vec<([u8; 4], usize)> = color_counts.into_iter().collect();
        top_colors.sort_by(|a, b| b.1.cmp(&a.1));
        let top_colors_json: Vec<Value> = top_colors
            .iter()
            .take(16)
            .map(|(rgba, count)| json!({"color": format_rgba(*rgba), "pixels": count}))
            .collect();

        let (suspects, isolated) = count_isolation(&img);
        let diff_from_prev = if let Some(prev) = &previous {
            Some(
                img.pixels()
                    .zip(prev.pixels())
                    .filter(|(a, b)| a.0 != b.0)
                    .count(),
            )
        } else {
            None
        };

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
fn count_isolation(img: &RgbaImage) -> (usize, usize) {
    let (w, h) = img.dimensions();
    let mut suspects = 0;
    let mut isolated = 0;
    let occupied = |(x, y)| x < w && y < h && img.get_pixel(x, y).0[3] != 0;
    for y in 0..h {
        for x in 0..w {
            if img.get_pixel(x, y).0[3] == 0 {
                continue;
            }
            let (left, top) = (x.wrapping_sub(1), y.wrapping_sub(1));
            if [(left, y), (x + 1, y), (x, top), (x, y + 1)].into_iter().any(occupied) {
                continue;
            }
            suspects += 1;
            if ![(left, top), (x + 1, top), (left, y + 1), (x + 1, y + 1)].into_iter().any(occupied) {
                isolated += 1;
            }
        }
    }
    (suspects, isolated)
}

#[cfg(test)]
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
