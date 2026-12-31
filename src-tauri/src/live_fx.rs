use std::borrow::Cow;

use image::RgbaImage;

use crate::{
    blend::{blend_pixels, parse_color, round_div},
    schema::{BlendMode, LiveLayerFx, OutlineMode},
};

pub(super) fn is_enabled(fx: &LiveLayerFx) -> bool {
    match fx {
        LiveLayerFx::Outline { enabled, .. }
        | LiveLayerFx::DropShadow { enabled, .. }
        | LiveLayerFx::ColorOverlay { enabled, .. } => *enabled,
    }
}

/// Apply enabled effects in list order without changing the input image.
#[allow(dead_code)]
pub fn apply_layer_live_fx(image: &RgbaImage, fx_list: &[LiveLayerFx]) -> RgbaImage {
    apply_live_fx_cow(Cow::Borrowed(image), fx_list)
}

/// Apply enabled effects in list order, reusing `image` in place when possible.
pub(crate) fn apply_layer_live_fx_owned(image: RgbaImage, fx_list: &[LiveLayerFx]) -> RgbaImage {
    apply_live_fx_cow(Cow::Owned(image), fx_list)
}

fn apply_live_fx_cow<'a>(mut image: Cow<'a, RgbaImage>, fx_list: &[LiveLayerFx]) -> RgbaImage {
    for fx in fx_list.iter().filter(|fx| is_enabled(fx)) {
        let color = match fx {
            LiveLayerFx::Outline { color, .. }
            | LiveLayerFx::DropShadow { color, .. }
            | LiveLayerFx::ColorOverlay { color, .. } => color,
        };
        let Ok(color) = parse_color(color).map(u32::to_be_bytes) else {
            continue;
        };
        match *fx {
            LiveLayerFx::Outline {
                mode,
                connectivity,
                inner,
                thickness,
                ..
            } => {
                image = Cow::Owned(outline(
                    image.as_ref(),
                    mode,
                    connectivity,
                    inner,
                    i32::from(thickness),
                    color,
                ));
            }
            LiveLayerFx::DropShadow {
                offset_x,
                offset_y,
                opacity,
                ..
            } => {
                if color[3] > 0 && opacity > 0 {
                    image = Cow::Owned(shadow(
                        image.as_ref(),
                        i32::from(offset_x),
                        i32::from(offset_y),
                        color,
                        opacity.min(100),
                    ));
                }
            }
            LiveLayerFx::ColorOverlay { opacity, .. } => {
                overlay(image.to_mut(), color, opacity.min(100));
            }
        }
    }
    image.into_owned()
}

fn visible_bounds(raw: &[u8], width: usize, height: usize) -> Option<(i32, i32, i32, i32)> {
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any = false;
    for y in 0..height {
        let row = &raw[y * width * 4..(y + 1) * width * 4];
        let mut left = width;
        for x in 0..width {
            if row[x * 4 + 3] > 0 {
                left = x;
                break;
            }
        }
        if left < width {
            any = true;
            let mut right = left;
            for x in (left..width).rev() {
                if row[x * 4 + 3] > 0 {
                    right = x;
                    break;
                }
            }
            min_x = min_x.min(left);
            max_x = max_x.max(right);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
        }
    }
    any.then_some((min_x as i32, min_y as i32, max_x as i32, max_y as i32))
}

fn outline(
    image: &RgbaImage,
    mode: OutlineMode,
    connectivity: u8,
    inner: bool,
    radius: i32,
    color: [u8; 4],
) -> RgbaImage {
    let mut output = image.clone();
    let (w, h) = (image.width() as usize, image.height() as usize);
    let src_raw = image.as_raw();
    let Some((min_x, min_y, max_x, max_y)) = visible_bounds(src_raw, w, h) else {
        return output;
    };
    let (width, height) = (w as i32, h as i32);
    let adaptive = mode == OutlineMode::SelOut;
    let mut neighbors = Vec::new();
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            if !inner && dx == 0 && dy == 0 {
                continue;
            }
            if connectivity == 8 || dx.abs() + dy.abs() <= radius {
                neighbors.push((dx, dy));
            }
        }
    }
    let x_start = if inner { min_x } else { (min_x - radius).max(0) };
    let x_end = if inner { max_x } else { (max_x + radius).min(width - 1) };
    let y_start = if inner { min_y } else { (min_y - radius).max(0) };
    let y_end = if inner { max_y } else { (max_y + radius).min(height - 1) };
    let out_raw = output.as_mut();
    for y in y_start..=y_end {
        let row_off = y as usize * w;
        for x in x_start..=x_end {
            let idx = (row_off + x as usize) * 4;
            let pa = src_raw[idx + 3];
            if inner != (pa > 0) {
                continue;
            }
            let mut edge = false;
            let mut strength = 0u8;
            let mut count = 0u64;
            let mut sum = [0_u64; 3];
            for &(dx, dy) in &neighbors {
                let (nx, ny) = (x + dx, y + dy);
                let [r, g, b, alpha] = if (0..width).contains(&nx) && (0..height).contains(&ny) {
                    let n_idx = (ny as usize * w + nx as usize) * 4;
                    [
                        src_raw[n_idx],
                        src_raw[n_idx + 1],
                        src_raw[n_idx + 2],
                        src_raw[n_idx + 3],
                    ]
                } else {
                    [0; 4]
                };
                if alpha == 0 {
                    edge = true;
                    if inner && !adaptive {
                        break;
                    }
                    continue;
                }
                if alpha > strength {
                    strength = alpha;
                }
                if adaptive {
                    sum[0] += u64::from(r);
                    sum[1] += u64::from(g);
                    sum[2] += u64::from(b);
                    count += 1;
                }
            }
            if (inner && !edge) || (!inner && strength == 0) {
                continue;
            }
            let color = if adaptive {
                let [r, g, b] = sum.map(|channel| round_div(channel, count));
                // Darken the mean and move one eighth of red and green into blue.
                [
                    round_div(5 * r, 8) as u8,
                    round_div(5 * g, 8) as u8,
                    round_div(5 * b + r + g, 8) as u8,
                    255,
                ]
            } else {
                color
            };
            let alpha = u64::from(color[3]);
            if inner {
                let inv = 255 - alpha;
                out_raw[idx] = round_div(u64::from(src_raw[idx]) * inv + u64::from(color[0]) * alpha, 255) as u8;
                out_raw[idx + 1] = round_div(u64::from(src_raw[idx + 1]) * inv + u64::from(color[1]) * alpha, 255) as u8;
                out_raw[idx + 2] = round_div(u64::from(src_raw[idx + 2]) * inv + u64::from(color[2]) * alpha, 255) as u8;
                out_raw[idx + 3] = pa;
            } else {
                let alpha = round_div(u64::from(strength) * alpha, 255) as u8;
                if alpha > 0 {
                    out_raw[idx..idx + 4].copy_from_slice(&[color[0], color[1], color[2], alpha]);
                }
            }
        }
    }
    output
}

fn shadow(image: &RgbaImage, dx: i32, dy: i32, color: [u8; 4], opacity: u8) -> RgbaImage {
    let mut output = RgbaImage::new(image.width(), image.height());
    let (w, h) = (image.width() as usize, image.height() as usize);
    let (width, height) = (w as i32, h as i32);
    let src_raw = image.as_raw();
    let out_raw = output.as_mut();
    let scale = u64::from(color[3]) * u64::from(opacity);
    let y0 = 0.max(-dy);
    let y1 = height.min(height - dy);
    let x0 = 0.max(-dx);
    let x1 = width.min(width - dx);
    for y in y0..y1 {
        let src_row = y as usize * w;
        let dst_row = (y + dy) as usize * w;
        for x in x0..x1 {
            let coverage = src_raw[(src_row + x as usize) * 4 + 3];
            if coverage == 0 {
                continue;
            }
            let alpha = round_div(u64::from(coverage) * scale, 255 * 100) as u8;
            if alpha > 0 {
                let dst = (dst_row + (x + dx) as usize) * 4;
                out_raw[dst..dst + 4].copy_from_slice(&[color[0], color[1], color[2], alpha]);
            }
        }
    }
    let _ = blend_pixels(output.as_mut(), src_raw, 100, BlendMode::Normal);
    output
}

fn overlay(image: &mut RgbaImage, color: [u8; 4], opacity: u8) {
    let opacity = u64::from(opacity);
    let inv = 100 - opacity;
    let c0 = u64::from(color[0]) * opacity;
    let c1 = u64::from(color[1]) * opacity;
    let c2 = u64::from(color[2]) * opacity;
    for pixel in image.as_mut().chunks_exact_mut(4) {
        if pixel[3] == 0 {
            continue;
        }
        pixel[0] = round_div(u64::from(pixel[0]) * inv + c0, 100) as u8;
        pixel[1] = round_div(u64::from(pixel[1]) * inv + c1, 100) as u8;
        pixel[2] = round_div(u64::from(pixel[2]) * inv + c2, 100) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn outline_neighbors_inner_alpha_and_selective_cooling() {
        let image = RgbaImage::from_raw(3, 1, vec![160, 80, 40, 128, 0, 0, 0, 0, 40, 160, 80, 255])
            .unwrap();
        let adaptive = LiveLayerFx::Outline {
            id: "adaptive".into(),
            enabled: true,
            mode: OutlineMode::SelOut,
            connectivity: 4,
            inner: false,
            thickness: 1,
            color: "#000000".into(),
        };
        assert_eq!(
            apply_layer_live_fx(&image, &[adaptive]).get_pixel(1, 0).0,
            [63, 75, 65, 255]
        );
        let mut solid = RgbaImage::new(5, 5);
        solid.put_pixel(2, 2, Rgba([100, 200, 80, 128]));
        assert_eq!(
            outline(&solid, OutlineMode::Solid, 4, false, 2, [0, 0, 0, 128]).get_pixel(0, 0)[3],
            0
        );
        assert_eq!(
            outline(&solid, OutlineMode::Solid, 8, false, 2, [0, 0, 0, 128]).get_pixel(0, 0)[3],
            64
        );
        assert_eq!(
            outline(&solid, OutlineMode::Solid, 4, true, 1, [0, 0, 0, 128])
                .get_pixel(2, 2)
                .0,
            [50, 100, 40, 128]
        );
    }

    #[test]
    fn shadow_then_overlay_preserves_source_and_coverage() {
        let pixels = vec![200, 100, 40, 128, 0, 0, 0, 0, 9, 8, 7, 0];
        let image = RgbaImage::from_raw(3, 1, pixels.clone()).unwrap();
        let effects = [
            LiveLayerFx::DropShadow {
                id: "shadow".into(),
                enabled: true,
                offset_x: 1,
                offset_y: 0,
                color: "#20202080".into(),
                opacity: 50,
            },
            LiveLayerFx::ColorOverlay {
                id: "skip".into(),
                enabled: false,
                color: "#00FF00".into(),
                opacity: 100,
            },
            LiveLayerFx::ColorOverlay {
                id: "tint".into(),
                enabled: true,
                color: "#FFFFFF".into(),
                opacity: 25,
            },
        ];
        let result = apply_layer_live_fx(&image, &effects);
        assert_eq!(
            result.as_raw(),
            &[214, 139, 94, 128, 88, 88, 88, 32, 0, 0, 0, 0]
        );
        assert_eq!(image.as_raw(), &pixels);
    }
}
