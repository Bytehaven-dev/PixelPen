use std::{borrow::Cow, collections::HashMap};

use image::RgbaImage;

use crate::live_fx;
use crate::schema::{
    AttachmentZOrder, BlendMode, Frame, GroupMode, Layer, LayerKind, Project, TILE_FLIP_H, TILE_FLIP_V,
    TILE_INDEX_MASK, TILE_ROT_90,
};

const CHANNEL_UNIT: u64 = 4096;
const ALPHA_UNIT: u64 = 255 * 100;
const MAX_CHANNEL: u64 = 255 * CHANNEL_UNIT;

pub(crate) const fn round_div(numerator: u64, denominator: u64) -> u64 {
    (numerator + denominator / 2) / denominator
}

const fn soft_light_curve() -> [u64; 256] {
    let mut table = [0; 256];
    let mut byte = 0;
    while byte < 256 {
        let d = byte as u64;
        table[byte] = if d <= 63 {
            round_div(
                4 * d * (4 * d * d + 255 * (255 - 3 * d)) * CHANNEL_UNIT,
                255 * 255,
            )
        } else {
            let square = d * 255 * CHANNEL_UNIT * CHANNEL_UNIT;
            let floor = square.isqrt();
            if square > floor * (floor + 1) {
                floor + 1
            } else {
                floor
            }
        };
        byte += 1;
    }
    table
}

const SOFT_LIGHT_CURVE: [u64; 256] = soft_light_curve();

// W3C Compositing and Blending §10.1, with Add defined as min(255, d + s).
// Blend colors are RGBA8 channel values with 12 fractional bits.
fn blend_channel(d: u64, s: u64, mode: BlendMode) -> u64 {
    match mode {
        BlendMode::Normal => s * CHANNEL_UNIT,
        BlendMode::ColorDodge if d == 0 => 0,
        BlendMode::ColorDodge if s == 255 => MAX_CHANNEL,
        BlendMode::ColorDodge => round_div(d * MAX_CHANNEL, 255 - s).min(MAX_CHANNEL),
        BlendMode::ColorBurn if d == 255 => MAX_CHANNEL,
        BlendMode::ColorBurn if s == 0 => 0,
        // PixelPen's format rounds the complement to a byte before converting to Q12.
        BlendMode::ColorBurn => (255 - round_div((255 - d) * 255, s).min(255)) * CHANNEL_UNIT,
        BlendMode::Color | BlendMode::Luminosity => {
            unreachable!("non-separable blend modes use SetLum")
        }
        BlendMode::Multiply => round_div(d * s * CHANNEL_UNIT, 255),
        BlendMode::Screen => round_div((255 * 255 - (255 - d) * (255 - s)) * CHANNEL_UNIT, 255),
        BlendMode::Overlay if d <= 127 => round_div(2 * d * s * CHANNEL_UNIT, 255),
        BlendMode::Overlay => {
            round_div((255 * 255 - 2 * (255 - d) * (255 - s)) * CHANNEL_UNIT, 255)
        }
        BlendMode::Add => (d + s).min(255) * CHANNEL_UNIT,
        BlendMode::Darken => d.min(s) * CHANNEL_UNIT,
        BlendMode::Lighten => d.max(s) * CHANNEL_UNIT,
        BlendMode::SoftLight if s <= 127 => {
            let numerator = d * (255 * 255 - (255 - 2 * s) * (255 - d));
            round_div(numerator * CHANNEL_UNIT, 255 * 255)
        }
        BlendMode::SoftLight => {
            let base = d * CHANNEL_UNIT;
            base + round_div((2 * s - 255) * (SOFT_LIGHT_CURVE[d as usize] - base), 255)
        }
    }
}

fn lum100([r, g, b]: [i64; 3]) -> i64 {
    30 * r + 59 * g + 11 * b
}

// W3C SetLum and ClipColor. Keep luma in hundredths of a byte until the final Q12 rounding.
fn set_lum(rgb: [i64; 3], target: i64) -> [u64; 3] {
    let original = lum100(rgb);
    let delta = target - original;
    let low = rgb[0].min(rgb[1]).min(rgb[2]) * 100 + delta;
    let high = rgb[0].max(rgb[1]).max(rgb[2]) * 100 + delta;
    let max_luma = 255 * 100;
    let (numerator, denominator) = if low < 0 {
        (target, target - low)
    } else if high > max_luma {
        (max_luma - target, high - target)
    } else {
        (1, 1)
    };
    rgb.map(|channel| {
        let scaled = target * denominator + (100 * channel - original) * numerator;
        round_div(scaled as u64 * CHANNEL_UNIT, 100 * denominator as u64)
    })
}

/// Straight RGBA8, with the source over the destination. See compositor.ts for the same math.
pub fn blend_pixel(dst: [u8; 4], src: [u8; 4], opacity: u8, mode: BlendMode) -> [u8; 4] {
    let strength = u64::from(src[3]) * u64::from(opacity.min(100));
    if strength == 0 {
        return dst;
    }
    let da = u64::from(dst[3]);
    if da == 0 || (mode == BlendMode::Normal && strength == ALPHA_UNIT) {
        return [src[0], src[1], src[2], round_div(strength, 100) as u8];
    }

    // Effective source alpha is strength/25500. Keep all weights as integers.
    // The terms correspond to source-only, overlap, and the uncovered destination.
    // Round the divided RGB and alpha to bytes, ties up. A transparent backdrop
    // selects the source RGB even in Multiply (there is zero overlap).
    let source_only = strength * (255 - da);
    let overlap = strength * da;
    let destination_only = (ALPHA_UNIT - strength) * da;
    let total = source_only + overlap + destination_only;
    let src_rgb = || [src[0], src[1], src[2]].map(i64::from);
    let dst_rgb = || [dst[0], dst[1], dst[2]].map(i64::from);
    let color = match mode {
        BlendMode::Color => Some(set_lum(src_rgb(), lum100(dst_rgb()))),
        BlendMode::Luminosity => Some(set_lum(dst_rgb(), lum100(src_rgb()))),
        _ => None,
    };
    let mut output = [0; 4];
    for channel in 0..3 {
        let s = u64::from(src[channel]);
        let d = u64::from(dst[channel]);
        let blended = color.map_or_else(|| blend_channel(d, s, mode), |rgb| rgb[channel]);
        let mixed = source_only * s * CHANNEL_UNIT
            + overlap * blended
            + destination_only * d * CHANNEL_UNIT;
        output[channel] = round_div(mixed, total * CHANNEL_UNIT) as u8;
    }
    output[3] = round_div(total, ALPHA_UNIT) as u8;
    output
}

/// Composite equally sized RGBA8 buffers in place.
pub fn blend_pixels(
    dst: &mut [u8],
    src: &[u8],
    opacity: u8,
    mode: BlendMode,
) -> Result<(), &'static str> {
    blend_buffer(dst, src, opacity, mode, None, None)
}

fn blend_buffer(
    dst: &mut [u8],
    src: &[u8],
    opacity: u8,
    mode: BlendMode,
    colors: Option<&HashMap<u32, u32>>,
    mask: Option<&[u8]>,
) -> Result<(), &'static str> {
    if dst.len() != src.len() || dst.len() % 4 != 0 {
        return Err("像素缓冲区的 RGBA 尺寸不一致。");
    }
    if opacity == 0 {
        return Ok(());
    }
    let opacity = opacity.min(100);
    if mode == BlendMode::Normal && colors.is_none() && mask.is_none() {
        let op = u32::from(opacity);
        const ALPHA_U32: u32 = 25_500;
        for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
            let sa = s[3];
            if sa == 0 {
                continue;
            }
            let strength = u32::from(sa) * op;
            let da = u32::from(d[3]);
            if strength == ALPHA_U32 {
                d.copy_from_slice(s);
                continue;
            }
            if da == 0 {
                d[0] = s[0];
                d[1] = s[1];
                d[2] = s[2];
                d[3] = ((strength + 50) / 100) as u8;
                continue;
            }
            // Bit-exact equivalent of u64 Q12 Normal compositing:
            // strength * 255 fits in 6_502_500; 2 * (s_w * 255 + d_w * 255) + total <= 3.33e9 < u32::MAX.
            let s_weight = strength * 255;
            let d_weight = (ALPHA_U32 - strength) * da;
            let total = s_weight + d_weight;
            let denom = total * 2;
            d[0] = (((s_weight * u32::from(s[0]) + d_weight * u32::from(d[0])) * 2 + total) / denom) as u8;
            d[1] = (((s_weight * u32::from(s[1]) + d_weight * u32::from(d[1])) * 2 + total) / denom) as u8;
            d[2] = (((s_weight * u32::from(s[2]) + d_weight * u32::from(d[2])) * 2 + total) / denom) as u8;
            d[3] = ((total + ALPHA_U32 / 2) / ALPHA_U32) as u8;
        }
        return Ok(());
    }
    for (index, (d, s)) in dst.chunks_exact_mut(4).zip(src.chunks_exact(4)).enumerate() {
        if s[3] == 0 {
            continue;
        }
        let mut source = swap_color([s[0], s[1], s[2], s[3]], colors);
        if let Some(mask) = mask {
            source[3] = round_div(u64::from(source[3]) * u64::from(mask[index]), 255) as u8;
        }
        let output = blend_pixel([d[0], d[1], d[2], d[3]], source, opacity, mode);
        d.copy_from_slice(&output);
    }
    Ok(())
}

fn swap_color(rgba: [u8; 4], colors: Option<&HashMap<u32, u32>>) -> [u8; 4] {
    colors
        .and_then(|map| map.get(&u32::from_be_bytes(rgba)))
        .map_or(rgba, |color| color.to_be_bytes())
}

#[derive(Clone, Copy, Default)]
pub struct CompositeOptions<'a> {
    /// Optional top-level layer and its attached clipping stack.
    pub root_layer_id: Option<&'a str>,
    /// A missing or unknown ID uses the default palette.
    pub variant_id: Option<&'a str>,
}

/// Composite an export frame (row-major straight RGBA8). Reference images are editor-only.
pub fn composite_frame<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &Project<P, T>,
    frame_index: usize,
    options: CompositeOptions<'_>,
) -> Result<Vec<u8>, &'static str> {
    composite_layers(project, frame_index, options, None)
}

/// Height layers supply neutral blend modes, no effects and accumulated biases.
/// Reuse the regular stack and tile sampler without copying the project stores.
pub(crate) fn composite_layers<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &Project<P, T>,
    frame_index: usize,
    options: CompositeOptions<'_>,
    height_layers: Option<&[Layer]>,
) -> Result<Vec<u8>, &'static str> {
    let frame = project
        .manifest
        .frames
        .get(frame_index)
        .ok_or("帧索引无效。")?;
    let mut children: HashMap<Option<&str>, Vec<&Layer>> = HashMap::new();
    for layer in height_layers.unwrap_or(&project.manifest.layers) {
        children
            .entry(layer.parent_id.as_deref())
            .or_default()
            .push(layer);
    }
    if let Some(roots) = children.get_mut(&None) {
        order_root_stacks(roots, frame_index);
    }
    let render = FrameRenderer {
        project,
        frame,
        children,
        height_pass: height_layers.is_some(),
        colors: variant_colors(project, options.variant_id)?,
    };
    let byte_len = (project.manifest.width as usize)
        .checked_mul(project.manifest.height as usize)
        .filter(|&pixels| pixels <= crate::schema::MAX_UNIQUE_CEL_PIXELS)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("画布尺寸超出合成内存上限。")?;
    let mut output = vec![0; byte_len];
    let roots = render.children.get(&None).map_or(&[][..], Vec::as_slice);
    if options
        .root_layer_id
        .is_some_and(|id| !roots.iter().any(|layer| layer.id == id))
    {
        return Err("导出目标须为顶层图层或图层组。");
    }
    render.stack(roots, &mut output, options.root_layer_id)?;
    Ok(output)
}

/// Keep each clipping chain with its base. Leading orphan clips must remain orphans.
fn order_root_stacks(roots: &mut Vec<&Layer>, frame: usize) {
    if !roots.iter().any(|layer| layer.frame_order.contains_key(&frame)) {
        return;
    }
    let mut bands = [Vec::new(), Vec::new(), Vec::new()];
    let mut band = 0;
    for layer in roots.drain(..) {
        if layer.clipping_mask != Some(true) {
            band = match layer.frame_order.get(&frame) {
                Some(AttachmentZOrder::Back) => 0,
                None => 1,
                Some(AttachmentZOrder::Front) => 2,
            };
        }
        bands[band].push(layer);
    }
    roots.extend(bands.into_iter().flatten());
}

struct FrameRenderer<'a, P, T> {
    project: &'a Project<P, T>,
    frame: &'a Frame,
    children: HashMap<Option<&'a str>, Vec<&'a Layer>>,
    height_pass: bool,
    colors: Option<HashMap<u32, u32>>,
}

fn has_live_fx(layer: &Layer) -> bool {
    layer.live_fx.iter().any(live_fx::is_enabled)
}

fn paintable_clip(layer: &Layer) -> bool {
    layer.visible && layer.opacity > 0 && layer.kind != LayerKind::Reference
}

impl<P: AsRef<[u8]>, T: AsRef<[u32]>> FrameRenderer<'_, P, T> {
    fn group(&self, group: &Layer, output: &mut [u8]) -> Result<(), &'static str> {
        let Some(layers) = self.children.get(&Some(group.id.as_str())) else {
            return Ok(());
        };
        if group.group_mode == Some(GroupMode::Slot) {
            if let Some(item) = layers.iter().rev().find(|layer| layer.visible) {
                return self.stack(&[*item], output, None);
            }
            return Ok(());
        }
        self.stack(layers, output, None)
    }

    fn has_frame_content(&self, layer: &Layer) -> bool {
        if !paintable_clip(layer) {
            return false;
        }
        match layer.kind {
            LayerKind::Reference => false,
            LayerKind::Raster | LayerKind::Tilemap => self.frame.cels.contains_key(&layer.id),
            LayerKind::Group => {
                let Some(layers) = self.children.get(&Some(layer.id.as_str())) else {
                    return false;
                };
                if layer.group_mode == Some(GroupMode::Slot) {
                    layers
                        .iter()
                        .rev()
                        .find(|child| child.visible)
                        .is_some_and(|item| self.has_frame_content(item))
                } else {
                    layers.iter().any(|child| self.has_frame_content(child))
                }
            }
        }
    }

    fn stack(
        &self,
        mut layers: &[&Layer],
        output: &mut [u8],
        only: Option<&str>,
    ) -> Result<(), &'static str> {
        while let Some((&base, above)) = layers.split_first() {
            layers = above;
            if base.clipping_mask == Some(true) {
                continue;
            }
            let clip_count = above
                .iter()
                .take_while(|layer| layer.clipping_mask == Some(true))
                .count();
            let (clips, remaining) = above.split_at(clip_count);
            layers = remaining;
            if !base.visible
                || base.opacity == 0
                || base.kind == LayerKind::Reference
                || only.is_some_and(|id| base.id != id)
            {
                continue;
            }
            // A visible clip isolates its base even on frames without a clip Cel.
            // Otherwise a group's child blend modes see the backdrop on those frames.
            let clipped = clips.iter().any(|layer| paintable_clip(layer));
            if base.kind == LayerKind::Group
                && base.opacity == 100
                && base.blend_mode == BlendMode::Normal
                && !has_live_fx(base)
                && !clipped
            {
                self.group(base, output)?;
                continue;
            }
            if !clipped {
                self.paint_layer(base, output, base.blend_mode, None)?;
                continue;
            }

            let mut buffer = vec![0; output.len()];
            if !self.paint_layer(base, &mut buffer, BlendMode::Normal, None)? {
                continue;
            }
            let mask: Vec<_> = buffer.chunks_exact(4).map(|pixel| pixel[3]).collect();
            for clip in clips.iter().filter(|layer| self.has_frame_content(layer)) {
                self.paint_layer(clip, &mut buffer, clip.blend_mode, Some(&mask))?;
            }
            blend_pixels(output, &buffer, 100, base.blend_mode)?;
        }
        Ok(())
    }

    // A missing Cel contributes no pixels. The bool lets a clipping stack skip its clips.
    fn paint_layer(
        &self,
        layer: &Layer,
        output: &mut [u8],
        mode: BlendMode,
        mask: Option<&[u8]>,
    ) -> Result<bool, &'static str> {
        let mut colors = self.colors.as_ref();
        let mut pixels: Cow<'_, [u8]> = match layer.kind {
            LayerKind::Reference => return Ok(false),
            LayerKind::Group => {
                colors = None;
                let mut buffer = vec![0; output.len()];
                self.group(layer, &mut buffer)?;
                Cow::Owned(buffer)
            }
            LayerKind::Raster => {
                let Some(id) = self.frame.cels.get(&layer.id) else {
                    return Ok(false);
                };
                let pixels = self
                    .project
                    .cel_store
                    .get(id)
                    .ok_or("图层 Cel 像素缺失。")?;
                Cow::Borrowed(pixels.as_ref())
            }
            LayerKind::Tilemap => {
                let Some(id) = self.frame.cels.get(&layer.id) else {
                    return Ok(false);
                };
                Cow::Owned(self.tilemap(layer, id)?)
            }
        };
        if pixels.len() != output.len() {
            return Err("像素缓冲区的 RGBA 尺寸不一致。");
        }
        if self.height_pass && matches!(layer.kind, LayerKind::Raster | LayerKind::Tilemap) {
            let gray = (128 + 7 * i16::from(layer.height_bias.unwrap_or_default())) as u8;
            for pixel in pixels.to_mut().as_chunks_mut::<4>().0 {
                pixel[..3].copy_from_slice(&[gray, 0, 0]);
            }
        }
        if has_live_fx(layer) {
            let mut bytes = pixels.into_owned();
            if colors.is_some() {
                for pixel in bytes.chunks_exact_mut(4).filter(|pixel| pixel[3] > 0) {
                    let mapped = swap_color([pixel[0], pixel[1], pixel[2], pixel[3]], colors);
                    pixel.copy_from_slice(&mapped);
                }
            }
            let manifest = &self.project.manifest;
            let image = RgbaImage::from_raw(manifest.width, manifest.height, bytes)
                .ok_or("像素缓冲区的 RGBA 尺寸不一致。")?;
            let pixels = live_fx::apply_layer_live_fx_owned(image, &layer.live_fx);
            blend_buffer(output, pixels.as_raw(), layer.opacity, mode, None, mask)?;
        } else {
            blend_buffer(output, &pixels, layer.opacity, mode, colors, mask)?;
        }
        Ok(true)
    }

    fn tilemap(&self, layer: &Layer, cel_id: &str) -> Result<Vec<u8>, &'static str> {
        let manifest = &self.project.manifest;
        let tileset = manifest
            .tilesets
            .iter()
            .find(|set| Some(set.id.as_str()) == layer.tileset_id.as_deref())
            .filter(|set| set.tile_w > 0 && set.tile_h > 0)
            .ok_or("瓦片图层的瓦片库无效。")?;
        let cells = self
            .project
            .tilemap_store
            .get(cel_id)
            .map(AsRef::as_ref)
            .ok_or("图层 Cel 瓦片数据缺失。")?;
        let (width, height) = (manifest.width as usize, manifest.height as usize);
        let (tile_w, tile_h) = (tileset.tile_w as usize, tileset.tile_h as usize);
        let cols = width.div_ceil(tile_w);
        if cells.len() != cols * height.div_ceil(tile_h) {
            return Err("瓦片地图缓冲尺寸与网格不符。");
        }
        let tile_bytes = tile_w * tile_h * 4;
        let entries: HashMap<u32, &[u8]> = tileset
            .tiles
            .iter()
            .filter_map(|tile| {
                let bytes = self.project.tile_pixel_store.get(&tile.cel_id)?.as_ref();
                (bytes.len() == tile_bytes).then_some((tile.index, bytes))
            })
            .collect();
        let mut pixels = vec![0; manifest.cel_byte_len()];
        for (offset, &cell) in cells.iter().enumerate() {
            let index = cell & TILE_INDEX_MASK;
            if index == 0 {
                continue;
            }
            let &tile = entries
                .get(&index)
                .ok_or("瓦片像素缺失或尺寸无效。")?;
            let flip_h = cell & TILE_FLIP_H != 0;
            let flip_v = cell & TILE_FLIP_V != 0;
            let rotate = cell & TILE_ROT_90 != 0;
            let left = offset % cols * tile_w;
            let top = offset / cols * tile_h;
            if !rotate && !flip_h && !flip_v {
                let copy_w = tile_w.min(width - left) * 4;
                let copy_h = tile_h.min(height - top);
                let tile_stride = tile_w * 4;
                for y in 0..copy_h {
                    let source = y * tile_stride;
                    let target = ((top + y) * width + left) * 4;
                    pixels[target..target + copy_w].copy_from_slice(&tile[source..source + copy_w]);
                }
                continue;
            }
            let draw_w = if rotate { tile_w.min(tile_h) } else { tile_w };
            let draw_h = if rotate { tile_h.min(tile_w) } else { tile_h };
            // Flips are in source space, then clockwise rotation. The grid cell crops the result.
            for y in 0..draw_h.min(height - top) {
                for x in 0..draw_w.min(width - left) {
                    let (sx, sy) = if rotate { (y, tile_h - 1 - x) } else { (x, y) };
                    let sx = if flip_h { tile_w - 1 - sx } else { sx };
                    let sy = if flip_v { tile_h - 1 - sy } else { sy };
                    let source = (sy * tile_w + sx) * 4;
                    let target = ((top + y) * width + left + x) * 4;
                    pixels[target..target + 4].copy_from_slice(&tile[source..source + 4]);
                }
            }
        }
        Ok(pixels)
    }
}

pub(crate) fn parse_color(text: &str) -> Result<u32, &'static str> {
    // Match ECMAScript String.trim used by the frontend's palette parser.
    let text =
        text.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}');
    let hex = text.strip_prefix('#').unwrap_or(text);
    if !matches!(hex.len(), 6 | 8) || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("调色板包含无效的 RGBA 色值。");
    }
    let packed = u32::from_str_radix(hex, 16).map_err(|_| "调色板包含无效的 RGBA 色值。")?;
    Ok(if hex.len() == 6 {
        (packed << 8) | 255
    } else {
        packed
    })
}

fn variant_colors<P, T>(
    project: &Project<P, T>,
    variant_id: Option<&str>,
) -> Result<Option<HashMap<u32, u32>>, &'static str> {
    let Some(variant) = variant_id.and_then(|id| {
        project
            .manifest
            .palette_variants
            .iter()
            .find(|variant| variant.id == id)
    }) else {
        return Ok(None);
    };
    let mut colors = HashMap::new();
    for (index, color) in project.manifest.palette.iter().enumerate() {
        let default = parse_color(color)?;
        if let std::collections::hash_map::Entry::Vacant(slot) = colors.entry(default) {
            let target = variant
                .colors
                .get(index)
                .map(|color| parse_color(color))
                .transpose()?;
            slot.insert(target.unwrap_or(default));
        }
    }
    Ok(Some(colors))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::collections::BTreeMap;

    const MODES: [BlendMode; 8] = [
        BlendMode::Normal,
        BlendMode::Multiply,
        BlendMode::Screen,
        BlendMode::Overlay,
        BlendMode::Add,
        BlendMode::Darken,
        BlendMode::Lighten,
        BlendMode::SoftLight,
    ];

    #[derive(Deserialize)]
    struct PixelVector {
        name: String,
        mode: BlendMode,
        dst: [u8; 4],
        src: [u8; 4],
        opacity: u8,
        result: [u8; 4],
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RenderOptions {
        root_layer_id: Option<String>,
        variant_id: Option<String>,
    }

    #[derive(Deserialize)]
    struct RenderCase {
        options: RenderOptions,
        pixels: Vec<u8>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Scene {
        manifest: crate::schema::ProjectManifest,
        cel_store: BTreeMap<String, Vec<u8>>,
        render_cases: Vec<RenderCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixtures {
        vectors: Vec<PixelVector>,
        sweep_digest: u32,
        scene: Scene,
    }

    fn fixtures() -> Fixtures {
        let bytes = std::fs::read("../tests/fixtures/blend-fixtures.json").unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    #[cfg_attr(not(local_blend), ignore = "requires blend-fixtures.json")]
    fn shared_pixel_vectors() {
        for vector in fixtures().vectors {
            assert_eq!(
                blend_pixel(vector.dst, vector.src, vector.opacity, vector.mode),
                vector.result,
                "{} {:?}",
                vector.name,
                vector.mode
            );
            let mut merged = vector.dst;
            blend_pixels(&mut merged, &vector.src, vector.opacity, vector.mode).unwrap();
            assert_eq!(merged, vector.result);
        }
    }

    #[test]
    #[cfg_attr(not(local_blend), ignore = "requires blend-fixtures.json")]
    fn shared_channel_and_alpha_sweep() {
        let mut digest = 2166136261_u32;
        let mut feed = |pixel: [u8; 4]| {
            for byte in pixel {
                digest = (digest ^ u32::from(byte)).wrapping_mul(16777619);
            }
        };
        for mode in MODES {
            for d in 0..=255 {
                for s in 0..=255 {
                    feed(blend_pixel([d, d, d, 255], [s, s, s, 255], 100, mode));
                }
            }
        }
        let mut seed = 0x2468ace0_u32;
        let mut next_byte = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 24) as u8
        };
        for mode in MODES {
            for _ in 0..2048 {
                let dst = std::array::from_fn(|_| next_byte());
                let src = std::array::from_fn(|_| next_byte());
                feed(blend_pixel(dst, src, next_byte() % 101, mode));
            }
        }
        assert_eq!(digest, fixtures().sweep_digest);
    }

    #[test]
    #[cfg_attr(not(local_blend), ignore = "requires blend-fixtures.json")]
    fn shared_render_cases_and_borrowed_cels() {
        let Scene {
            manifest,
            cel_store,
            render_cases,
        } = fixtures().scene;
        let project = Project::from_cels(
            manifest,
            cel_store
                .iter()
                .map(|(id, pixels)| (id.clone(), pixels.as_slice()))
                .collect(),
        );
        for case in render_cases {
            let options = CompositeOptions {
                root_layer_id: case.options.root_layer_id.as_deref(),
                variant_id: case.options.variant_id.as_deref(),
            };
            for index in 0..2 {
                assert_eq!(
                    composite_frame(&project, index, options).unwrap(),
                    case.pixels
                );
            }
        }
        assert!(composite_frame(&project, 2, CompositeOptions::default()).is_err());
        let nested = CompositeOptions {
            root_layer_id: Some("inner"),
            ..CompositeOptions::default()
        };
        assert!(composite_frame(&project, 0, nested).is_err());
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct V4Fixtures {
        vectors: Vec<PixelVector>,
        color_pairs: Vec<([u8; 3], [u8; 3])>,
        alphas: Vec<u8>,
        opacities: Vec<u8>,
        digest: u32,
        scene: V4Scene,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct V4Scene {
        manifest: crate::schema::ProjectManifest,
        cel_store: BTreeMap<String, Vec<u8>>,
        tilemap_store: BTreeMap<String, Vec<u32>>,
        tile_pixel_store: BTreeMap<String, Vec<u8>>,
        render_cases: Vec<V4RenderCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct V4RenderCase {
        frame_index: usize,
        options: RenderOptions,
    }

    #[test]
    #[cfg_attr(not(local_blend_v4), ignore = "requires blend-v4-fixtures.json")]
    fn v4_matrix() {
        let bytes = std::fs::read("../tests/fixtures/blend-v4-fixtures.json").unwrap();
        let input: V4Fixtures = serde_json::from_slice(&bytes).unwrap();
        for vector in input.vectors {
            assert_eq!(
                blend_pixel(vector.dst, vector.src, vector.opacity, vector.mode),
                vector.result,
                "{}",
                vector.name
            );
        }

        let mut output = Vec::new();
        for mode in MODES.into_iter().chain([
            BlendMode::ColorDodge,
            BlendMode::ColorBurn,
            BlendMode::Color,
            BlendMode::Luminosity,
        ]) {
            for &(dst, src) in &input.color_pairs {
                for &da in &input.alphas {
                    for &sa in &input.alphas {
                        for &opacity in &input.opacities {
                            let bottom = [dst[0], dst[1], dst[2], da];
                            let top = [src[0], src[1], src[2], sa];
                            let mut pixels = bottom;
                            blend_pixels(&mut pixels, &top, opacity, mode).unwrap();
                            assert_eq!(pixels, blend_pixel(bottom, top, opacity, mode));
                            output.extend_from_slice(&pixels);
                        }
                    }
                }
            }
        }

        let scene = input.scene;
        let project = Project {
            manifest: scene.manifest,
            cel_store: scene.cel_store,
            tilemap_store: scene.tilemap_store,
            tile_pixel_store: scene.tile_pixel_store,
        };
        for case in scene.render_cases {
            let options = CompositeOptions {
                root_layer_id: case.options.root_layer_id.as_deref(),
                variant_id: case.options.variant_id.as_deref(),
            };
            let pixels = composite_frame(&project, case.frame_index, options).unwrap();
            assert_eq!(pixels.len(), 5 * 3 * 4);
            if options.root_layer_id == Some("shade") {
                assert!(pixels.iter().all(|&byte| byte == 0));
            } else {
                assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] > 0));
            }
            output.extend_from_slice(&pixels);
        }
        assert_eq!(output.len(), 43_500);
        let digest = output.iter().fold(2166136261_u32, |digest, byte| {
            (digest ^ u32::from(*byte)).wrapping_mul(16777619)
        });
        assert_eq!(digest, input.digest);
        if let Some(dir) = std::env::var_os("PIXELPEN_BLEND_FIXTURES") {
            use std::io::Write;
            let path = std::path::PathBuf::from(dir).join("blend-v4.rgba");
            std::fs::File::create_new(path).unwrap().write_all(&output).unwrap();
        }
        if std::env::var("PIXELPEN_PRINT_ROLE2_RGBA").as_deref() == Ok("1") {
            use std::fmt::Write;
            let mut hex = String::with_capacity(output.len() * 2);
            for byte in output {
                write!(hex, "{byte:02x}").unwrap();
            }
            println!("PIXELPEN_ROLE2_RGBA={hex}");
        }
    }

    #[test]
    fn missing_clip_cel_isolates_a_group_like_a_transparent_clip_cel() {
        let spec = serde_json::from_value(serde_json::json!({
            "width": 2, "height": 1, "frames": 2, "layers": ["Backdrop", "Ink", "Clip"]
        }))
        .unwrap();
        let mut project = crate::agent_ops::create_project(spec).unwrap();
        let layers = &mut project.manifest.layers;
        layers[1].parent_id = Some("group".into());
        layers[1].blend_mode = BlendMode::Multiply;
        layers[2].clipping_mask = Some(true);
        layers.insert(1, Layer {
            id: "group".into(),
            kind: LayerKind::Group,
            visible: true,
            opacity: 100,
            ..Layer::default()
        });
        for frame in &project.manifest.frames {
            project.cel_store.get_mut(&frame.cels["layer-1"]).unwrap()
                .copy_from_slice(&[0, 0, 255, 255, 0, 0, 255, 255]);
            project.cel_store.get_mut(&frame.cels["layer-2"]).unwrap()
                .copy_from_slice(&[255, 0, 0, 255, 255, 0, 0, 128]);
        }
        project.manifest.frames[1].cels.remove("layer-3");
        for index in 0..2 {
            assert_eq!(
                composite_frame(&project, index, CompositeOptions::default()).unwrap(),
                [255, 0, 0, 255, 128, 0, 127, 255]
            );
        }
        project.manifest.layers[3].visible = false;
        assert_eq!(
            composite_frame(&project, 1, CompositeOptions::default()).unwrap(),
            [0, 0, 0, 255, 0, 0, 127, 255]
        );
    }

    #[test]
    #[cfg_attr(not(local_blend), ignore = "requires blend-fixtures.json")]
    fn clips_share_the_original_matte_and_stop_at_group_edges() {
        let mut manifest = fixtures().scene.manifest;
        manifest.width = 2;
        manifest.height = 1;
        manifest.layers.clear();
        manifest.frames.truncate(1);
        manifest.frames[0].cels.clear();
        let layers = [
            ("orphan", LayerKind::Raster, true, 100, None, Some("red")),
            ("base", LayerKind::Raster, false, 50, None, Some("base")),
            ("red", LayerKind::Raster, true, 100, None, Some("red")),
            ("green", LayerKind::Raster, true, 100, None, Some("green")),
            ("group", LayerKind::Group, false, 100, None, None),
            (
                "nested",
                LayerKind::Raster,
                true,
                100,
                Some("group"),
                Some("red"),
            ),
        ];
        for (id, kind, clipping, opacity, parent, cel) in layers {
            manifest.layers.push(Layer {
                id: id.into(),
                name: id.into(),
                visible: true,
                kind,
                opacity,
                parent_id: parent.map(String::from),
                clipping_mask: Some(clipping),
                ..Layer::default()
            });
            if let Some(cel_id) = cel {
                manifest.frames[0].cels.insert(id.into(), cel_id.into());
            }
        }
        let mut project = Project::from_cels(
            manifest,
            BTreeMap::from([
                ("base".into(), vec![40, 100, 150, 128, 0, 0, 0, 0]),
                ("red".into(), vec![200, 0, 0, 255, 200, 0, 0, 255]),
                ("green".into(), vec![0, 200, 0, 128, 0, 200, 0, 128]),
            ]),
        );
        assert_eq!(
            composite_frame(&project, 0, CompositeOptions::default()).unwrap(),
            [99, 82, 48, 130, 0, 0, 0, 0]
        );
        project.manifest.layers[1].visible = false;
        assert_eq!(
            composite_frame(&project, 0, CompositeOptions::default()).unwrap(),
            [0; 8]
        );
    }

    #[test]
    fn rejects_non_rgba_buffers() {
        assert!(blend_pixels(&mut [0; 4], &[0; 7], 100, BlendMode::Normal).is_err());
        assert!(blend_pixels(&mut [0; 5], &[0; 5], 100, BlendMode::Normal).is_err());
    }
}
