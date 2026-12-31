use crate::atlas::parse_color;
use crate::project_io::{FileResult, Kind};
use crate::schema::Project;

use super::StrokeTrace;

pub(super) fn default_grid_char_index(ch: char) -> Option<usize> {
    match ch {
        '0'..='9' => Some((ch as u8 - b'0') as usize),
        'a'..='z' => Some(10 + (ch as u8 - b'a') as usize),
        'A'..='Z' => Some(36 + (ch as u8 - b'A') as usize),
        _ => None,
    }
}

pub fn resolve_color(input: &str, palette: &[String]) -> FileResult<[u8; 4]> {
    let trimmed = input.trim();
    if trimmed.eq_ignore_ascii_case("transparent") || trimmed.eq_ignore_ascii_case("none") {
        return Ok([0, 0, 0, 0]);
    }
    if let Some(rest) = trimmed.strip_prefix('@') {
        let idx: usize = rest.parse().map_err(|source| {
            Kind::InvalidInput.caused_by(format!("无效的调色板索引颜色：{trimmed:?}"), source)
        })?;
        let hex = palette.get(idx).ok_or_else(|| {
            Kind::InvalidInput.error(format!(
                "调色板索引 @{idx} 越界（共 {} 色）。",
                palette.len()
            ))
        })?;
        return parse_hex_or_transparent(hex);
    }
    parse_hex_or_transparent(trimmed)
}

pub(super) fn parse_hex_or_transparent(input: &str) -> FileResult<[u8; 4]> {
    let trimmed = input.trim();
    if trimmed.eq_ignore_ascii_case("transparent") || trimmed.eq_ignore_ascii_case("none") {
        return Ok([0, 0, 0, 0]);
    }
    if let Some(hex) = trimmed.strip_prefix('#') {
        if hex.len() == 3 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            let expand = |i: usize| -> FileResult<u8> {
                let d = u8::from_str_radix(&hex[i..i + 1], 16)
                    .map_err(|e| Kind::InvalidInput.caused_by(e.to_string(), e))?;
                Ok((d << 4) | d)
            };
            return Ok([expand(0)?, expand(1)?, expand(2)?, 255]);
        }
    }
    parse_color(trimmed).map_err(|msg| Kind::InvalidInput.error(msg))
}

pub fn format_rgba([r, g, b, a]: [u8; 4]) -> String {
    if a == 255 {
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        format!("#{r:02x}{g:02x}{b:02x}{a:02x}")
    }
}

pub(crate) fn nearest_color(rgb: [u8; 3], palette: &[[u8; 4]]) -> [u8; 4] {
    let mut best = palette[0];
    let mut best_dist = u32::MAX;
    let (r, g, b) = (i32::from(rgb[0]), i32::from(rgb[1]), i32::from(rgb[2]));
    for &c in palette {
        let dr = r - i32::from(c[0]);
        let dg = g - i32::from(c[1]);
        let db = b - i32::from(c[2]);
        let dist = (dr * dr + dg * dg + db * db) as u32;
        if dist < best_dist {
            best_dist = dist;
            best = c;
        }
    }
    best
}

pub(super) fn paint_color(pixel: &[u8], mut rgba: [u8; 4], alpha_lock: bool) -> Option<[u8; 4]> {
    if alpha_lock {
        // Both an empty destination and an erase must preserve hidden RGB too.
        if pixel[3] == 0 || rgba[3] == 0 {
            return None;
        }
        rgba[3] = pixel[3];
    }
    (pixel != rgba).then_some(rgba)
}

pub(super) fn checked_extent(value: u32) -> FileResult<i32> {
    i32::try_from(value).map_err(|source| Kind::Limit.caused_by("绘图尺寸超出有效范围。", source))
}

/// Validate a region rect that must sit fully inside the canvas.
pub(super) fn region_bounds(
    project: &Project,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
) -> FileResult<(usize, usize, usize, usize)> {
    let (cw, ch) = (
        i64::from(project.manifest.width),
        i64::from(project.manifest.height),
    );
    let (rx, ry, rw, rh) = (i64::from(x), i64::from(y), i64::from(w), i64::from(h));
    if rw <= 0 || rh <= 0 || rx < 0 || ry < 0 || rx + rw > cw || ry + rh > ch {
        return Err(Kind::InvalidArgs.error(format!(
            "区域 ({rx},{ry},{rw}×{rh}) 必须在 {cw}×{ch} 画布内。"
        )));
    }
    Ok((rx as usize, ry as usize, rw as usize, rh as usize))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_rect(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    fill: bool,
    rgba: [u8; 4],
) -> FileResult<usize> {
    let right = x.saturating_add(checked_extent(w)?);
    let bottom = y.saturating_add(checked_extent(h)?);
    let mut count = 0;
    for py in y.max(0)..bottom.min(height) {
        for px in x.max(0)..right.min(width) {
            // Clipping an outline must not introduce a new edge at the canvas border.
            if fill || px == x || py == y || px + 1 == right || py + 1 == bottom {
                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            }
        }
    }
    Ok(count)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_line(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    thickness: i32,
    rgba: [u8; 4],
) -> usize {
    // Jump directly to the visible steps of the original Bresenham line.
    // Restarting at rounded clipped endpoints changes the pixel phase.
    let (x0, y0) = (i64::from(x0), i64::from(y0));
    let (dx, dy) = (i64::from(x1) - x0, i64::from(y1) - y0);
    let (width, height, thickness) = (i64::from(width), i64::from(height), i64::from(thickness));
    let steep = dy.abs() > dx.abs();
    let (origin, delta, minor, limit) = if steep {
        (y0, dy, dx.abs(), height)
    } else {
        (x0, dx, dy.abs(), width)
    };
    let major = delta.abs();
    let half = thickness / 2;
    let (lo, hi) = (half - thickness + 1, limit - 1 + half);
    let (first, last) = if delta < 0 {
        (origin - hi, origin - lo)
    } else {
        (lo - origin, hi - origin)
    };
    let mut count = 0usize;
    let denom = major.max(1);
    let half_major = major / 2;
    let use_u64 = major <= (1 << 30);
    for step in first.max(0)..=last.min(major) {
        let offset = if use_u64 {
            ((step as u64 * minor as u64 + half_major as u64) / denom as u64) as i64
        } else {
            ((i128::from(step) * i128::from(minor) + i128::from(half_major)) / i128::from(denom))
                as i64
        };
        let (u, v) = if steep { (offset, step) } else { (step, offset) };
        let left = x0 + u * dx.signum() - half;
        let top = y0 + v * dy.signum() - half;
        for py in top.max(0)..(top + thickness).min(height) {
            for px in left.max(0)..(left + thickness).min(width) {
                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            }
        }
    }
    count
}

#[allow(clippy::too_many_arguments)]
pub(super) fn draw_ellipse(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    cx: i32,
    cy: i32,
    rx: i32,
    ry: i32,
    fill: bool,
    rgba: [u8; 4],
) -> usize {
    if rx == 0 || ry == 0 {
        let mut count = 0usize;
        for py in cy.saturating_sub(ry).max(0)..=cy.saturating_add(ry).min(height - 1) {
            for px in cx.saturating_sub(rx).max(0)..=cx.saturating_add(rx).min(width - 1) {
                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            }
        }
        return count;
    }
    let inv_rx = 1.0 / (rx as f64);
    let inv_ry = 1.0 / (ry as f64);
    let cx_f = f64::from(cx);
    let cy_f = f64::from(cy);
    let mut count = 0usize;
    for py in cy.saturating_sub(ry).max(0)..=cy.saturating_add(ry).min(height - 1) {
        let ny = (f64::from(py) - cy_f) * inv_ry;
        let ny2 = ny * ny;
        let ny_up = (f64::from(py - 1) - cy_f) * inv_ry;
        let ny_dn = (f64::from(py + 1) - cy_f) * inv_ry;
        let ny_up2 = ny_up * ny_up;
        let ny_dn2 = ny_dn * ny_dn;
        for px in cx.saturating_sub(rx).max(0)..=cx.saturating_add(rx).min(width - 1) {
            let nx = (f64::from(px) - cx_f) * inv_rx;
            let nx2 = nx * nx;
            if nx2 + ny2 > 1.0 + 1e-6 {
                continue;
            }
            if !fill {
                let nx_l = (f64::from(px - 1) - cx_f) * inv_rx;
                let nx_r = (f64::from(px + 1) - cx_f) * inv_rx;
                let neighbors_inside = nx_l * nx_l + ny2 <= 1.0 + 1e-6
                    && nx_r * nx_r + ny2 <= 1.0 + 1e-6
                    && nx2 + ny_up2 <= 1.0 + 1e-6
                    && nx2 + ny_dn2 <= 1.0 + 1e-6;
                if neighbors_inside {
                    continue;
                }
            }
            count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
        }
    }
    count
}

pub(super) fn flood_fill(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: u32,
    height: u32,
    sx: u32,
    sy: u32,
    replacement: [u8; 4],
) -> usize {
    if !trace.allows(sx, sy) {
        trace.clipped_writes += 1;
        return 0;
    }
    let w = width as usize;
    let start_off = (sy as usize * w + sx as usize) * 4;
    let target = [
        buf[start_off],
        buf[start_off + 1],
        buf[start_off + 2],
        buf[start_off + 3],
    ];
    let Some(replacement) = paint_color(&target, replacement, trace.alpha_lock) else {
        return 0;
    };
    let mut visited = vec![0u64; (w * height as usize).div_ceil(64)];
    let mark = |visited: &mut [u64], idx: usize| -> bool {
        let word = &mut visited[idx >> 6];
        let bit = 1u64 << (idx & 63);
        let was_set = *word & bit != 0;
        *word |= bit;
        was_set
    };
    // A mirrored write can cover the only route to an unvisited pixel. Find
    // the component on the untouched cel and keep its BFS order for playback.
    let mut region: Vec<(u16, u16)> = vec![(sx as u16, sy as u16)];
    mark(&mut visited, sy as usize * w + sx as usize);
    let mut cursor = 0;
    while cursor < region.len() {
        let (x, y) = region[cursor];
        cursor += 1;
        let (x32, y32) = (u32::from(x), u32::from(y));
        for (nx, ny) in [
            (x32.wrapping_sub(1), y32),
            (x32 + 1, y32),
            (x32, y32.wrapping_sub(1)),
            (x32, y32 + 1),
        ] {
            if nx < width && ny < height {
                let idx = ny as usize * w + nx as usize;
                let off = idx * 4;
                // A protected gap must not connect two islands of the mask.
                if (visited[idx >> 6] & (1u64 << (idx & 63))) == 0
                    && trace.brushes.as_ref().is_none_or(|b| b.contains(nx, ny))
                    && trace.allows(nx, ny)
                    && buf[off..off + 4] == target
                {
                    mark(&mut visited, idx);
                    region.push((nx as u16, ny as u16));
                }
            }
        }
    }
    region
        .into_iter()
        .map(|(x, y)| trace.put_pixel(buf, width, u32::from(x), u32::from(y), replacement))
        .sum()
}
