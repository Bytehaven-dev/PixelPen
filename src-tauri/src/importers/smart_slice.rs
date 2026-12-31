use std::{collections::VecDeque, path::Path};

use image::RgbaImage;

use crate::{
    project_io::{FileResult, Kind},
    schema::{validate_size, Project, MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS},
};

use super::{append_image, extension, file_name, image_project, open_png, IMAGE_DURATION_MS};

pub fn import(path: &Path) -> FileResult<Project> {
    if !extension(path, "png") {
        return Err(Kind::Unsupported.error("请选择用于智能切片的 .png 图集。"));
    }
    slice(
        &open_png(path, MAX_UNIQUE_CEL_PIXELS as u64)?,
        file_name(path),
    )
}

fn slice(sheet: &RgbaImage, name: String) -> FileResult<Project> {
    let width = sheet.width() as usize;
    let height = sheet.height() as usize;
    let raw = sheet.as_raw();
    let mut visited = vec![0u64; (width * height).div_ceil(64)];
    let mut check = |x: usize, y: usize| {
        let index = y * width + x;
        let bit = 1u64 << (index & 63);
        let word = &mut visited[index >> 6];
        let new = *word & bit == 0 && raw[index * 4 + 3] != 0;
        *word |= bit;
        new
    };
    let mut islands = Vec::new();
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();
    let mut component: Vec<(usize, usize)> = Vec::new();
    let (mut canvas_w, mut canvas_h) = (0, 0);
    for sy in 0..height {
        if sy & 31 == 0 {
            crate::project_io::checkpoint()?;
        }
        for sx in 0..width {
            if !check(sx, sy) {
                continue;
            }
            if islands.len() == MAX_FRAMES {
                return Err(Kind::Limit.error(format!(
                    "检测到至少 {} 帧，超过工程上限 {MAX_FRAMES} 帧。请分批导入。",
                    MAX_FRAMES + 1
                )));
            }
            let (mut left, mut top) = (sx, sy);
            let (mut right, mut bottom) = (sx, sy);
            queue.push_back((sx, sy));
            let mut visited_count = 0usize;
            while let Some((x, y)) = queue.pop_front() {
                visited_count += 1;
                if visited_count & 16383 == 0 {
                    crate::project_io::checkpoint()?;
                }
                component.push((x, y));
                left = left.min(x);
                right = right.max(x);
                top = top.min(y);
                bottom = bottom.max(y);
                if right - left >= MAX_SIDE as usize || bottom - top >= MAX_SIDE as usize {
                    return Err(Kind::Limit.error(format!("单帧宽高不能超过 {MAX_SIDE} 像素。")));
                }
                for row in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                    for col in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                        if check(col, row) {
                            queue.push_back((col, row));
                        }
                    }
                }
            }
            let (w, h) = ((right - left + 1) as u32, (bottom - top + 1) as u32);
            canvas_w = canvas_w.max(w);
            canvas_h = canvas_h.max(h);
            if (islands.len() + 1) * (canvas_w * canvas_h) as usize > MAX_UNIQUE_CEL_PIXELS {
                return Err(Kind::Limit.error("对齐后的精灵图集总像素数超出工程上限。"));
            }
            let iw = w as usize;
            let mut island = vec![0u8; iw * h as usize * 4];
            for (x, y) in component.drain(..) {
                let src = (y * width + x) * 4;
                let dst = ((y - top) * iw + (x - left)) * 4;
                island[dst..dst + 4].copy_from_slice(&raw[src..src + 4]);
            }
            islands.push((top, left, w, h, island));
        }
    }
    if islands.is_empty() {
        return Err(Kind::InvalidInput.error("PNG 图集中没有可切片的非透明像素。"));
    }
    validate_size(canvas_w, canvas_h, 1, islands.len()).map_err(|msg| Kind::Limit.error(msg))?;
    islands.sort_by_key(|(top, left, _, _, _)| (*top, *left));
    let mut project = image_project(name, canvas_w, canvas_h);
    project.manifest.palette = crate::project_io::PALETTE.iter().map(|c| (*c).to_owned()).collect();
    let dst_stride = canvas_w as usize * 4;
    for (_, _, iw, ih, island) in islands {
        crate::project_io::checkpoint()?;
        let mut padded = vec![0u8; dst_stride * canvas_h as usize];
        let ox = ((canvas_w - iw) / 2) as usize * 4;
        let oy = ((canvas_h - ih) / 2) as usize;
        let src_row_bytes = iw as usize * 4;
        for row in 0..ih as usize {
            let src_start = row * src_row_bytes;
            let dst_start = (oy + row) * dst_stride + ox;
            padded[dst_start..dst_start + src_row_bytes]
                .copy_from_slice(&island[src_start..src_start + src_row_bytes]);
        }
        // Each island is independently editable, even if its pixels match.
        append_image(&mut project, padded, IMAGE_DURATION_MS, false)?;
    }
    Ok(project)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;
    use serde::Deserialize;
    use std::collections::HashMap;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixtures {
        fps: u32,
        duration_ms: u32,
        frame_limit: usize,
        colors: HashMap<char, [u8; 4]>,
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        sheet: Vec<String>,
        frames: Vec<Vec<String>>,
    }

    #[test]
    #[cfg_attr(not(local_smart_slice), ignore = "requires smart-slice.json")]
    fn visual_and_native_slices_match_pixels_order_and_timing() {
        let bytes = std::fs::read("../tests/fixtures/smart-slice.json").unwrap();
        let fixtures: Fixtures = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(MAX_FRAMES, fixtures.frame_limit);
        let image = |rows: &[String]| {
            RgbaImage::from_fn(rows[0].len() as u32, rows.len() as u32, |x, y| {
                Rgba(fixtures.colors[&(rows[y as usize].as_bytes()[x as usize] as char)])
            })
        };
        for case in fixtures.cases {
            let project = slice(&image(&case.sheet), case.name).unwrap();
            let manifest = &project.manifest;
            assert_eq!(manifest.fps, fixtures.fps);
            assert_eq!(manifest.layers[0].opacity, 100);
            assert_eq!(manifest.frames.len(), case.frames.len());
            for (frame, rows) in manifest.frames.iter().zip(case.frames) {
                let pixels = image(&rows);
                assert_eq!((manifest.width, manifest.height), pixels.dimensions());
                assert_eq!(frame.duration_ms, fixtures.duration_ms);
                assert_eq!(&project.cel_store[&frame.cels["import-layer"]], pixels.as_raw());
            }
        }
    }

    #[test]
    fn exact_limit_imports_but_extra_frames_and_oversized_sprites_fail() {
        let dots = |count: usize| {
            RgbaImage::from_fn(count as u32 * 2 - 1, 1, |x, _| Rgba([0, 0, 0, (x % 2 == 0) as u8]))
        };
        let project = slice(&dots(MAX_FRAMES), "limit".into()).unwrap();
        assert_eq!(project.manifest.frames.len(), MAX_FRAMES);
        let error = slice(&dots(MAX_FRAMES + 1), "overflow".into()).unwrap_err().to_string();
        assert!(error.contains("513") && error.contains("512"));
        let wide = RgbaImage::from_pixel(MAX_SIDE + 1, 1, Rgba([255; 4]));
        assert!(slice(&wide, "wide".into()).is_err());
    }
}
