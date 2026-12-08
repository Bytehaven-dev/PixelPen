use image::{Rgba, RgbaImage};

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
pub fn apply_layer_live_fx(image: &RgbaImage, fx_list: &[LiveLayerFx]) -> RgbaImage {
    let mut image = image.clone();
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
                image = outline(
                    &image,
                    mode,
                    connectivity,
                    inner,
                    i32::from(thickness),
                    color,
                )
            }
            LiveLayerFx::DropShadow {
                offset_x,
                offset_y,
                opacity,
                ..
            } => {
                if color[3] > 0 && opacity > 0 {
                    image = shadow(
                        &image,
                        i32::from(offset_x),
                        i32::from(offset_y),
                        color,
                        opacity.min(100),
                    );
                }
            }
            LiveLayerFx::ColorOverlay { opacity, .. } => {
                overlay(&mut image, color, opacity.min(100))
            }
        }
    }
    image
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
    let (width, height) = (image.width() as i32, image.height() as i32);
    let adaptive = mode == OutlineMode::SelOut;
    let mut neighbors = Vec::new();
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            if connectivity == 8 || dx.abs() + dy.abs() <= radius {
                neighbors.push((dx, dy));
            }
        }
    }
    for (x, y, pixel) in image.enumerate_pixels() {
        if inner != (pixel[3] > 0) {
            continue;
        }
        let mut edge = false;
        let mut strength = 0;
        let mut count = 0;
        let mut sum = [0_u64; 3];
        for &(dx, dy) in &neighbors {
            let (nx, ny) = (x as i32 + dx, y as i32 + dy);
            let [r, g, b, alpha] = if (0..width).contains(&nx) && (0..height).contains(&ny) {
                image.get_pixel(nx as u32, ny as u32).0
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
            strength = strength.max(alpha);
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
            let mut tinted = *pixel;
            for channel in 0..3 {
                tinted[channel] = round_div(
                    u64::from(pixel[channel]) * (255 - alpha) + u64::from(color[channel]) * alpha,
                    255,
                ) as u8;
            }
            output.put_pixel(x, y, tinted);
        } else {
            let alpha = round_div(u64::from(strength) * alpha, 255) as u8;
            if alpha > 0 {
                output.put_pixel(x, y, Rgba([color[0], color[1], color[2], alpha]));
            }
        }
    }
    output
}

fn shadow(image: &RgbaImage, dx: i32, dy: i32, color: [u8; 4], opacity: u8) -> RgbaImage {
    let mut output = RgbaImage::new(image.width(), image.height());
    let (width, height) = (image.width() as i32, image.height() as i32);
    for y in 0.max(-dy)..height.min(height - dy) {
        for x in 0.max(-dx)..width.min(width - dx) {
            let coverage = u64::from(image.get_pixel(x as u32, y as u32)[3]);
            let alpha = round_div(
                coverage * u64::from(color[3]) * u64::from(opacity),
                255 * 100,
            ) as u8;
            if alpha > 0 {
                output.put_pixel(
                    (x + dx) as u32,
                    (y + dy) as u32,
                    Rgba([color[0], color[1], color[2], alpha]),
                );
            }
        }
    }
    blend_pixels(&mut output, image, 100, BlendMode::Normal)
        .expect("shadow uses the input dimensions");
    output
}

fn overlay(image: &mut RgbaImage, color: [u8; 4], opacity: u8) {
    let opacity = u64::from(opacity);
    for pixel in image.pixels_mut().filter(|pixel| pixel[3] > 0) {
        for channel in 0..3 {
            pixel[channel] = round_div(
                u64::from(pixel[channel]) * (100 - opacity) + u64::from(color[channel]) * opacity,
                100,
            ) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
