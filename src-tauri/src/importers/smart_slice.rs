use std::{collections::VecDeque, path::Path};

use image::RgbaImage;

use crate::{
    project_io::FileResult,
    schema::{validate_size, Project, MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS},
};

use super::{append_image, extension, file_name, image_project, open_png, IMAGE_DURATION_MS};

pub fn import(path: &Path) -> FileResult<Project> {
    if !extension(path, "png") {
        return Err("请选择用于智能切片的 .png 图集。".into());
    }
    slice(
        &open_png(path, MAX_UNIQUE_CEL_PIXELS as u64)?,
        file_name(path),
    )
}

fn slice(sheet: &RgbaImage, name: String) -> FileResult<Project> {
    let width = sheet.width() as usize;
    let height = sheet.height() as usize;
    let mut visited = vec![0u64; (width * height).div_ceil(64)];
    let alpha = |index: usize| sheet.as_raw()[index * 4 + 3];
    let mut check = |index: usize| {
        let bit = 1u64 << (index % 64);
        let word = &mut visited[index / 64];
        let new = *word & bit == 0 && alpha(index) != 0;
        *word |= bit;
        new
    };
    let mut islands = Vec::new();
    let mut queue = VecDeque::new();
    let mut component = Vec::new();
    let (mut canvas_w, mut canvas_h) = (0, 0);
    for first in 0..width * height {
        if !check(first) {
            continue;
        }
        if islands.len() == MAX_FRAMES {
            return Err("PNG 图集检测出的精灵数量超出工程帧数上限。".into());
        }
        let (mut left, mut top) = (first % width, first / width);
        let (mut right, mut bottom) = (left, top);
        queue.push_back(first);
        while let Some(index) = queue.pop_front() {
            component.push(index);
            let (x, y) = (index % width, index / width);
            left = left.min(x);
            right = right.max(x);
            top = top.min(y);
            bottom = bottom.max(y);
            if right - left >= MAX_SIDE as usize || bottom - top >= MAX_SIDE as usize {
                return Err("PNG 图集中的单个精灵尺寸超出工程画布上限。".into());
            }
            for row in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                for col in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                    let neighbor = row * width + col;
                    if check(neighbor) {
                        queue.push_back(neighbor);
                    }
                }
            }
        }
        let (w, h) = ((right - left + 1) as u32, (bottom - top + 1) as u32);
        canvas_w = canvas_w.max(w);
        canvas_h = canvas_h.max(h);
        if (islands.len() + 1) * (canvas_w * canvas_h) as usize > MAX_UNIQUE_CEL_PIXELS {
            return Err("对齐后的精灵图集总像素数超出工程上限。".into());
        }
        let mut island = RgbaImage::new(w, h);
        for index in component.drain(..) {
            let (x, y) = (index % width, index / width);
            island.put_pixel(
                (x - left) as u32,
                (y - top) as u32,
                *sheet.get_pixel(x as u32, y as u32),
            );
        }
        islands.push((top, left, island));
    }
    if islands.is_empty() {
        return Err("PNG 图集中没有可切片的非透明像素。".into());
    }
    validate_size(canvas_w, canvas_h, 1, islands.len())?;
    islands.sort_by_key(|(top, left, _)| (*top, *left));
    let mut project = image_project(name, canvas_w, canvas_h);
    for (_, _, island) in islands {
        let mut padded = RgbaImage::new(canvas_w, canvas_h);
        image::imageops::replace(
            &mut padded,
            &island,
            i64::from((canvas_w - island.width()) / 2),
            i64::from((canvas_h - island.height()) / 2),
        );
        append_image(&mut project, padded.into_raw(), IMAGE_DURATION_MS)?;
    }
    Ok(project)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn diagonal_pixels_join_and_nested_islands_remain_separate() {
        let mut image = RgbaImage::new(9, 7);
        for offset in 0..7 {
            for (x, y) in [(0, offset), (6, offset), (offset, 0), (offset, 6)] {
                image.put_pixel(x, y, Rgba([240, 0, 0, 128]));
            }
        }
        image.put_pixel(2, 2, Rgba([0, 0, 255, 255]));
        image.put_pixel(3, 3, Rgba([0, 0, 255, 255]));
        let project = slice(&image, "fixture".into()).unwrap();
        assert_eq!((project.manifest.width, project.manifest.height), (7, 7));
        assert_eq!(project.manifest.frames.len(), 2);
        let pixels = |index: usize| {
            project.cel_store[&project.manifest.frames[index].cels["import-layer"]]
                .chunks_exact(4)
                .filter(|p| p[3] != 0)
                .count()
        };
        assert_eq!((pixels(0), pixels(1)), (24, 2));
    }
}
