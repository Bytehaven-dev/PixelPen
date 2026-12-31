use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, RwLock};

use image::{Rgba, RgbaImage};
use serde::Serialize;

use crate::blend::{composite_frame, CompositeOptions};
use crate::schema::PackingLayout::{Grid, Packed, StripH, StripV};
use crate::schema::{PackingOptions, Project, ProjectManifest};

pub const MAX_ATLAS_SIDE: u32 = 4096;

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq, Serialize)]
pub struct Size {
    pub w: u32,
    pub h: u32,
}

impl Size {
    fn area(self) -> u64 {
        u64::from(self.w) * u64::from(self.h)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq, Serialize)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    fn from_size(size: Size) -> Self {
        Self {
            x: 0,
            y: 0,
            w: size.w,
            h: size.h,
        }
    }

    pub fn size(self) -> Size {
        Size {
            w: self.w,
            h: self.h,
        }
    }

    pub fn right(self) -> u32 {
        self.x + self.w
    }

    pub fn bottom(self) -> u32 {
        self.y + self.h
    }

    fn intersects(self, other: Self) -> bool {
        self.x < other.right()
            && other.x < self.right()
            && self.y < other.bottom()
            && other.y < self.bottom()
    }

    fn contains(self, other: Self) -> bool {
        self.x <= other.x
            && self.y <= other.y
            && self.right() >= other.right()
            && self.bottom() >= other.bottom()
    }
}

/// All exported geometry is in scaled pixels. Only region is atlas-relative.
#[derive(Clone, Copy, Debug)]
pub struct PackedFrame {
    pub source_index: usize,
    pub slot: usize,
    pub region: Rect,
    pub trim_rect: Rect,
    pub source_size: Size,
    pub empty: bool,
}

pub struct Atlas {
    pub sheet: RgbaImage,
    pub normal_sheet: Option<RgbaImage>,
    pub emission_sheet: Option<RgbaImage>,
    pub specular_sheet: Option<RgbaImage>,
    pub frames: Vec<PackedFrame>,
    dimensions: Size,
}

impl Atlas {
    pub fn size(&self) -> Size {
        if self.sheet.width() > 0 && self.sheet.height() > 0 {
            Size {
                w: self.sheet.width(),
                h: self.sheet.height(),
            }
        } else {
            self.dimensions
        }
    }
}

pub fn trim_rect(image: &RgbaImage) -> Option<Rect> {
    frame_bounds(image, None)
}

fn has_visible_pixel(diffuse: &RgbaImage, emission: Option<&RgbaImage>) -> bool {
    if diffuse.as_raw().chunks_exact(4).any(|px| px[3] != 0) {
        return true;
    }
    emission.is_some_and(|map| map.as_raw().chunks_exact(4).any(|px| px[3] != 0))
}

// Only the diffuse and emission channels can contribute visible pixels on their own.
fn frame_bounds(diffuse: &RgbaImage, emission: Option<&RgbaImage>) -> Option<Rect> {
    let (width, height) = diffuse.dimensions();
    let w = width as usize;
    let h = height as usize;
    let d_raw = diffuse.as_raw();
    let e_raw = emission.map(RgbaImage::as_raw);
    let mut left = width;
    let mut top = height;
    let mut right = 0u32;
    let mut bottom = 0u32;
    for y in 0..h {
        let row_start = y * w * 4;
        let d_row = &d_raw[row_start..row_start + w * 4];
        let e_row = e_raw.map(|raw| &raw[row_start..row_start + w * 4]);
        let mut row_left = w;
        let mut row_right = 0usize;
        if let Some(e_row) = e_row {
            for x in 0..w {
                if d_row[x * 4 + 3] != 0 || e_row[x * 4 + 3] != 0 {
                    row_left = x;
                    break;
                }
            }
            if row_left < w {
                for x in (row_left..w).rev() {
                    if d_row[x * 4 + 3] != 0 || e_row[x * 4 + 3] != 0 {
                        row_right = x + 1;
                        break;
                    }
                }
            }
        } else {
            for x in 0..w {
                if d_row[x * 4 + 3] != 0 {
                    row_left = x;
                    break;
                }
            }
            if row_left < w {
                for x in (row_left..w).rev() {
                    if d_row[x * 4 + 3] != 0 {
                        row_right = x + 1;
                        break;
                    }
                }
            }
        }
        if row_left < row_right {
            let y32 = y as u32;
            left = left.min(row_left as u32);
            top = top.min(y32);
            right = right.max(row_right as u32);
            bottom = bottom.max(y32 + 1);
        }
    }
    (left < right).then(|| Rect {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top,
    })
}

#[derive(PartialEq)]
struct SpritePixels {
    diffuse: RgbaImage,
    materials: MaterialImages,
}

#[derive(Clone, Default, PartialEq)]
pub struct MaterialImages {
    pub normal: Option<RgbaImage>,
    pub emission: Option<RgbaImage>,
    pub specular: Option<RgbaImage>,
}

impl MaterialImages {
    fn map(self, mut convert: impl FnMut(RgbaImage) -> RgbaImage) -> Self {
        Self {
            normal: self.normal.map(&mut convert),
            emission: self.emission.map(&mut convert),
            specular: self.specular.map(convert),
        }
    }

    pub fn named(&self) -> [(&'static str, Option<&RgbaImage>); 3] {
        [
            ("n", self.normal.as_ref()),
            ("e", self.emission.as_ref()),
            ("s", self.specular.as_ref()),
        ]
    }

    pub fn into_named(self) -> [(&'static str, Option<RgbaImage>); 3] {
        [("n", self.normal), ("e", self.emission), ("s", self.specular)]
    }
}

impl SpritePixels {
    fn hash(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.diffuse.dimensions().hash(&mut hasher);
        self.diffuse.as_raw().hash(&mut hasher);
        for (_, image) in self.materials.named() {
            image.map(RgbaImage::as_raw).hash(&mut hasher);
        }
        hasher.finish()
    }
}

/// Stores just the unique pixel slots. Callers can composite one source frame at a time.
pub struct AtlasBuilder<'a> {
    options: &'a PackingOptions,
    sprites: Vec<SpritePixels>,
    frames: Vec<PackedFrame>,
    hashes: HashMap<u64, Vec<usize>>,
    used_area: u64,
}

impl<'a> AtlasBuilder<'a> {
    pub fn new(options: &'a PackingOptions) -> Result<Self, String> {
        validate_options(options)?;
        Ok(Self {
            options,
            sprites: Vec::new(),
            frames: Vec::new(),
            hashes: HashMap::new(),
            used_area: 0,
        })
    }

    #[cfg(test)]
    pub fn push(
        &mut self,
        source_index: usize,
        diffuse: RgbaImage,
        normal: Option<RgbaImage>,
    ) -> Result<(), String> {
        self.push_materials(
            source_index,
            diffuse,
            MaterialImages {
                normal,
                ..Default::default()
            },
        )
    }

    pub fn push_materials(
        &mut self,
        source_index: usize,
        diffuse: RgbaImage,
        materials: MaterialImages,
    ) -> Result<(), String> {
        let source_size = scaled_size(diffuse.width(), diffuse.height(), self.options.scale)?;
        if materials
            .named()
            .into_iter()
            .any(|(_, image)| image.is_some_and(|image| image.dimensions() != diffuse.dimensions()))
        {
            return Err("A frame and its material maps must have the same dimensions.".into());
        }

        let (empty, sprite, trim_rect) = if self.options.trim {
            let visible = frame_bounds(&diffuse, materials.emission.as_ref());
            if let Some(bounds) = visible {
                let scale = self.options.scale;
                let crop = |image: RgbaImage| {
                    if (bounds.w, bounds.h) == image.dimensions() {
                        return image;
                    }
                    image::imageops::crop_imm(&image, bounds.x, bounds.y, bounds.w, bounds.h)
                        .to_image()
                };
                (
                    false,
                    SpritePixels {
                        diffuse: crop(diffuse),
                        materials: materials.map(crop),
                    },
                    Rect {
                        x: bounds.x * scale,
                        y: bounds.y * scale,
                        w: bounds.w * scale,
                        h: bounds.h * scale,
                    },
                )
            } else {
                (
                    true,
                    SpritePixels {
                        diffuse: RgbaImage::new(1, 1),
                        materials: materials.map(|_| RgbaImage::new(1, 1)),
                    },
                    Rect {
                        x: 0,
                        y: 0,
                        w: 1,
                        h: 1,
                    },
                )
            }
        } else {
            let empty = !has_visible_pixel(&diffuse, materials.emission.as_ref());
            (
                empty,
                SpritePixels { diffuse, materials },
                Rect::from_size(source_size),
            )
        };

        let hash = self.options.dedup.then(|| sprite.hash());
        let duplicate = hash.and_then(|hash| {
            self.hashes
                .get(&hash)?
                .iter()
                .copied()
                .find(|&slot| self.sprites[slot] == sprite)
        });
        let slot = match duplicate {
            Some(slot) => slot,
            None => {
                let footprint = padded(trim_rect.size(), self.options);
                check_sheet_size(Size {
                    w: footprint.w - self.options.padding,
                    h: footprint.h - self.options.padding,
                })?;
                self.used_area += footprint.area();
                let bin_side = u64::from(MAX_ATLAS_SIDE + self.options.padding);
                if self.used_area > bin_side * bin_side {
                    return Err("The unique frames exceed the area of a 4096 × 4096 atlas.".into());
                }
                let slot = self.sprites.len();
                self.sprites.push(sprite);
                if let Some(hash) = hash {
                    self.hashes.entry(hash).or_default().push(slot);
                }
                slot
            }
        };
        self.frames.push(PackedFrame {
            source_index,
            slot,
            source_size,
            trim_rect,
            empty,
            region: Rect::default(),
        });
        Ok(())
    }

    fn placement(&self) -> Result<(Size, Vec<Rect>), String> {
        if self.frames.is_empty() {
            return Err("No frames were selected for the atlas.".into());
        }

        let mut sizes = vec![Size::default(); self.sprites.len()];
        for frame in &self.frames {
            sizes[frame.slot] = frame.trim_rect.size();
        }
        layout(&sizes, self.options)
    }

    pub fn memory_bytes(&self) -> Result<u64, String> {
        let (size, _) = self.placement()?;
        let channels = 1 + self
            .material_channels()
            .into_iter()
            .filter(|&enabled| enabled)
            .count();
        Ok(size.area() * channels as u64 * 4)
    }

    fn material_channels(&self) -> [bool; 3] {
        let mut enabled = [false; 3];
        for sprite in &self.sprites {
            for (enabled, (_, map)) in enabled.iter_mut().zip(sprite.materials.named()) {
                *enabled |= map.is_some();
            }
        }
        enabled
    }

    /// Compute atlas geometry and channel presence for preview mode without
    /// allocating or painting full RGBA texture sheets.
    pub(crate) fn finish_preview(mut self) -> Result<Atlas, String> {
        let (size, regions) = self.placement()?;
        let [normal_sheet, emission_sheet, specular_sheet] = self
            .material_channels()
            .map(|enabled| enabled.then(|| RgbaImage::new(0, 0)));
        for frame in &mut self.frames {
            frame.region = regions[frame.slot];
        }
        Ok(Atlas {
            sheet: RgbaImage::new(0, 0),
            normal_sheet,
            emission_sheet,
            specular_sheet,
            frames: self.frames,
            dimensions: size,
        })
    }

    pub fn finish(mut self) -> Result<Atlas, String> {
        let (size, regions) = self.placement()?;
        let mut sheet = RgbaImage::new(size.w, size.h);
        let [mut normal_sheet, mut emission_sheet, mut specular_sheet] = self
            .material_channels()
            .map(|enabled| enabled.then(|| RgbaImage::new(size.w, size.h)));

        for (sprite, &region) in self.sprites.iter().zip(&regions) {
            crate::project_io::operation::checkpoint()?;
            let diffuse_rect = Rect::from_size(Size {
                w: sprite.diffuse.width(),
                h: sprite.diffuse.height(),
            });
            paint(
                &mut sheet,
                region,
                &sprite.diffuse,
                diffuse_rect,
                self.options.extrude,
            );
            for ((_, input), output) in sprite.materials.named().into_iter().zip([
                &mut normal_sheet,
                &mut emission_sheet,
                &mut specular_sheet,
            ]) {
                if let (Some(input), Some(output)) = (input, output) {
                    paint(output, region, input, diffuse_rect, self.options.extrude);
                }
            }
        }
        for frame in &mut self.frames {
            frame.region = regions[frame.slot];
        }

        Ok(Atlas {
            sheet,
            normal_sheet,
            emission_sheet,
            specular_sheet,
            frames: self.frames,
            dimensions: size,
        })
    }
}

pub fn validate_options(options: &PackingOptions) -> Result<(), String> {
    if !(1..=8).contains(&options.scale) {
        return Err("Scale must be an integer from 1 to 8.".into());
    }
    if options.padding > MAX_ATLAS_SIDE || options.extrude > MAX_ATLAS_SIDE / 2 {
        return Err("Padding or extrusion exceeds the maximum atlas size.".into());
    }
    if options
        .columns
        .is_some_and(|columns| !(1..=MAX_ATLAS_SIDE).contains(&columns))
    {
        return Err("Grid columns must be between 1 and 4096.".into());
    }
    Ok(())
}

pub fn scaled_size(width: u32, height: u32, scale: u32) -> Result<Size, String> {
    if !(1..=8).contains(&scale) {
        return Err("Scale must be an integer from 1 to 8.".into());
    }
    let size = Size {
        w: width.saturating_mul(scale),
        h: height.saturating_mul(scale),
    };
    if width == 0 || height == 0 || size.w > MAX_ATLAS_SIDE * 8 || size.h > MAX_ATLAS_SIDE * 8 {
        return Err("Frame dimensions are invalid.".into());
    }
    Ok(size)
}

fn check_sheet_size(size: Size) -> Result<Size, String> {
    if size.w == 0 || size.h == 0 || size.w > MAX_ATLAS_SIDE || size.h > MAX_ATLAS_SIDE {
        return Err("The layout exceeds the maximum atlas size of 4096 × 4096.".into());
    }
    Ok(size)
}

fn padded(size: Size, options: &PackingOptions) -> Size {
    let extra = options.extrude * 2 + options.padding;
    Size {
        w: size.w + extra,
        h: size.h + extra,
    }
}

fn constrained(mut size: Size, options: &PackingOptions) -> Result<Size, String> {
    size = check_sheet_size(size)?;
    if options.square == Some(true) {
        let side = size.w.max(size.h);
        size = Size { w: side, h: side };
    }
    if options.pot {
        size.w = size.w.next_power_of_two();
        size.h = size.h.next_power_of_two();
    }
    Ok(size)
}

#[derive(Debug)]
struct GridGeometry {
    sheet_size: Size,
    columns: u32,
    step: Size,
}

fn grid_geometry(
    cell: Size,
    columns: u32,
    rows: u32,
    options: &PackingOptions,
) -> Result<GridGeometry, String> {
    let step = padded(cell, options);
    let w = columns
        .saturating_mul(step.w)
        .saturating_sub(options.padding);
    let h = rows.saturating_mul(step.h).saturating_sub(options.padding);
    Ok(GridGeometry {
        sheet_size: constrained(Size { w, h }, options)?,
        columns,
        step,
    })
}

impl GridGeometry {
    fn region(&self, slot: u32, size: Size, extrude: u32) -> Rect {
        Rect {
            x: (slot % self.columns) * self.step.w + extrude,
            y: (slot / self.columns) * self.step.h + extrude,
            w: size.w,
            h: size.h,
        }
    }
}

fn layout(sizes: &[Size], options: &PackingOptions) -> Result<(Size, Vec<Rect>), String> {
    if sizes.is_empty() {
        return Err("No frames were selected for the atlas.".into());
    }
    let count = sizes.len() as u32;
    let columns = match options.layout {
        Packed => return packed_layout(sizes, options),
        Grid => options
            .columns
            .unwrap_or_else(|| count.isqrt() + u32::from(count.isqrt().pow(2) != count)),
        StripH => count,
        StripV => 1,
    };
    let cell = Size {
        w: sizes.iter().map(|size| size.w).max().unwrap_or(0),
        h: sizes.iter().map(|size| size.h).max().unwrap_or(0),
    };
    let grid = grid_geometry(cell, columns, count.div_ceil(columns), options)?;
    let regions = sizes
        .iter()
        .enumerate()
        .map(|(i, &size)| grid.region(i as u32, size, options.extrude))
        .collect();
    Ok((grid.sheet_size, regions))
}

fn packed_layout(sizes: &[Size], options: &PackingOptions) -> Result<(Size, Vec<Rect>), String> {
    if sizes.is_empty() {
        return Err("No frames were selected for the atlas.".into());
    }
    let footprints: Vec<_> = sizes.iter().map(|&size| padded(size, options)).collect();
    let min_w = footprints.iter().map(|size| size.w).max().unwrap_or(0);
    let min_h = footprints.iter().map(|size| size.h).max().unwrap_or(0);
    let area: u64 = footprints.iter().map(|size| size.area()).sum();
    let mut order: Vec<_> = (0..sizes.len()).collect();
    order.sort_by_key(|&i| {
        let size = footprints[i];
        (
            std::cmp::Reverse(size.w.max(size.h)),
            std::cmp::Reverse(size.area()),
            i,
        )
    });
    let padding = options.padding;
    let axes = |min: u32| {
        if options.pot {
            return (0..=12)
                .map(|power| (1 << power) + padding)
                .filter(|&n| n >= min)
                .collect();
        }
        let near_square = (area.isqrt() as u32).max(min);
        let max = MAX_ATLAS_SIDE + padding;
        [
            min,
            near_square,
            near_square * 5 / 4,
            near_square * 3 / 2,
            near_square * 2,
            max,
        ]
        .into_iter()
        .filter(|&n| n <= max)
        .collect::<BTreeSet<_>>()
    };
    let widths = axes(min_w);
    let heights = axes(min_h);
    let mut candidates = Vec::new();
    for &w in &widths {
        for &h in &heights {
            let size = Size { w, h };
            if size.area() >= area {
                candidates.push(size);
            }
        }
    }
    candidates.sort_by_key(|size| (size.area(), size.w.max(size.h), size.w));
    let mut best: Option<(Size, Vec<Rect>)> = None;
    for bin in candidates {
        if let Some(mut used) = max_rects(bin, &footprints, &order) {
            let w = used.iter().map(|r| r.right()).max().unwrap_or(0).saturating_sub(padding);
            let h = used.iter().map(|r| r.bottom()).max().unwrap_or(0).saturating_sub(padding);
            let size = constrained(Size { w, h }, options)?;
            let score = |s: Size| (s.area(), s.w.max(s.h), s.w);
            if best
                .as_ref()
                .is_some_and(|(current, _)| score(*current) <= score(size))
            {
                continue;
            }
            for (rect, original) in used.iter_mut().zip(sizes) {
                rect.x += options.extrude;
                rect.y += options.extrude;
                rect.w = original.w;
                rect.h = original.h;
            }
            best = Some((size, used));
        }
    }
    best.ok_or_else(|| "The frames could not be packed into a 4096 × 4096 atlas.".into())
}

fn max_rects(bin: Size, sizes: &[Size], order: &[usize]) -> Option<Vec<Rect>> {
    let mut free = vec![Rect::from_size(bin)];
    let mut next_free = Vec::new();
    let mut added = Vec::new();
    let mut placed = vec![Rect::default(); sizes.len()];
    for &i in order {
        let Size { w, h } = sizes[i];
        let region = free
            .iter()
            .filter(|r| r.w >= w && r.h >= h)
            .min_by_key(|r| {
                let (dw, dh) = (r.w - w, r.h - h);
                (dw.min(dh), dw.max(dh), r.y, r.x)
            })?;
        let used = Rect {
            x: region.x,
            y: region.y,
            w,
            h,
        };
        placed[i] = used;
        split_free(&free, used, &mut next_free, &mut added);
        std::mem::swap(&mut free, &mut next_free);
    }
    Some(placed)
}

fn split_free(free: &[Rect], used: Rect, kept: &mut Vec<Rect>, added: &mut Vec<Rect>) {
    kept.clear();
    added.clear();
    for &r in free {
        if !r.intersects(used) {
            kept.push(r);
            continue;
        }
        if used.x > r.x {
            added.push(Rect {
                w: used.x - r.x,
                ..r
            });
        }
        if used.right() < r.right() {
            added.push(Rect {
                x: used.right(),
                w: r.right() - used.right(),
                ..r
            });
        }
        if used.y > r.y {
            added.push(Rect {
                h: used.y - r.y,
                ..r
            });
        }
        if used.bottom() < r.bottom() {
            added.push(Rect {
                y: used.bottom(),
                h: r.bottom() - used.bottom(),
                ..r
            });
        }
    }

    // Untouched rects are already mutually maximal and can never be contained by
    // any newly split sub-rect. Only prune new pieces against kept rects and
    // against larger new pieces.
    added.retain(|&piece| !kept.iter().any(|other| other.contains(piece)));
    added.sort_by_key(|rect| std::cmp::Reverse(rect.size().area()));
    let kept_len = kept.len();
    for &piece in added.iter() {
        if !kept[kept_len..].iter().any(|other| other.contains(piece)) {
            kept.push(piece);
        }
    }
}

fn paint(dest: &mut RgbaImage, region: Rect, src: &RgbaImage, input: Rect, extrude: u32) {
    let source_stride = src.width() as usize * 4;
    let dest_stride = dest.width() as usize * 4;
    let input_length = input.w as usize * 4;
    let region_length = region.w as usize * 4;
    let border_length = extrude as usize * 4;
    let row_span = region_length + 2 * border_length;
    let offset = (region.x - extrude) as usize * 4;
    let dest_raw: &mut [u8] = dest.as_mut();
    let src_raw = src.as_raw();
    let scale_x = (region.w % input.w == 0).then_some((region.w / input.w) as usize);
    let mut prev_source_y: Option<(u32, usize)> = None;
    for y in region.y - extrude..region.bottom() + extrude {
        let source_y =
            input.y + (y.clamp(region.y, region.bottom() - 1) - region.y) * input.h / region.h;
        let dest_start = y as usize * dest_stride + offset;
        if let Some((last_sy, last_dest)) = prev_source_y
            && last_sy == source_y
        {
            dest_raw.copy_within(last_dest..last_dest + row_span, dest_start);
            continue;
        }
        let source_start = source_y as usize * source_stride + input.x as usize * 4;
        let source = &src_raw[source_start..source_start + input_length];
        let row = &mut dest_raw[dest_start..dest_start + row_span];
        let (left, row) = row.split_at_mut(border_length);
        let (interior, right) = row.split_at_mut(region_length);
        if input_length == region_length {
            interior.copy_from_slice(source);
        } else if let Some(scale) = scale_x {
            let step = scale * 4;
            for (src_px, dst_chunk) in source.chunks_exact(4).zip(interior.chunks_exact_mut(step)) {
                for dst_px in dst_chunk.chunks_exact_mut(4) {
                    dst_px.copy_from_slice(src_px);
                }
            }
        } else {
            for (x, pixel) in interior.chunks_exact_mut(4).enumerate() {
                let index = x * input.w as usize / region.w as usize * 4;
                pixel.copy_from_slice(&source[index..index + 4]);
            }
        }
        for pixel in left.chunks_exact_mut(4) {
            pixel.copy_from_slice(&source[..4]);
        }
        for pixel in right.chunks_exact_mut(4) {
            pixel.copy_from_slice(&source[input_length - 4..]);
        }
        prev_source_y = Some((source_y, dest_start));
    }
}

pub struct TileSheet {
    pub sheet: RgbaImage,
    pub normal_sheet: Option<RgbaImage>,
    pub emission_sheet: Option<RgbaImage>,
    pub specular_sheet: Option<RgbaImage>,
    pub cell: Size,
    pub columns: u32,
    pub count: u32,
    pub margin: u32,
    pub spacing: u32,
}

impl TileSheet {
    pub fn named_materials(&self) -> [(&'static str, Option<&RgbaImage>); 3] {
        [
            ("n", self.normal_sheet.as_ref()),
            ("e", self.emission_sheet.as_ref()),
            ("s", self.specular_sheet.as_ref()),
        ]
    }
}

/// Tile cells come from one authored frame and always keep their grid coordinates.
#[cfg(test)]
pub fn pack_tiles(
    diffuse: &RgbaImage,
    normal: Option<&RgbaImage>,
    input_cell: Size,
    count: u32,
    options: &PackingOptions,
) -> Result<TileSheet, String> {
    pack_tile_materials(
        diffuse,
        [("n", normal), ("e", None), ("s", None)],
        input_cell,
        count,
        options,
    )
}

pub fn pack_tile_materials(
    diffuse: &RgbaImage,
    materials: [(&str, Option<&RgbaImage>); 3],
    input_cell: Size,
    count: u32,
    options: &PackingOptions,
) -> Result<TileSheet, String> {
    validate_options(options)?;
    if input_cell.w == 0
        || input_cell.h == 0
        || diffuse.width() % input_cell.w != 0
        || diffuse.height() % input_cell.h != 0
    {
        return Err("The canvas must be exactly divisible by the tile grid size.".into());
    }
    if materials
        .iter()
        .any(|(_, image)| image.is_some_and(|image| image.dimensions() != diffuse.dimensions()))
    {
        return Err("The tile image and its material maps must have the same dimensions.".into());
    }
    let columns = diffuse.width() / input_cell.w;
    let rows = diffuse.height() / input_cell.h;
    if count == 0 || count > columns.saturating_mul(rows) {
        return Err("The canvas does not contain the required tile cells.".into());
    }
    let cell = scaled_size(input_cell.w, input_cell.h, options.scale)?;
    let grid = grid_geometry(cell, columns, rows, options)?;
    let Size { w, h } = grid.sheet_size;
    let mut sheet = RgbaImage::new(w, h);
    let [mut normal_sheet, mut emission_sheet, mut specular_sheet] =
        materials.map(|(_, map)| map.map(|_| RgbaImage::new(w, h)));
    for slot in 0..count {
        let input_region = Rect {
            x: (slot % columns) * input_cell.w,
            y: (slot / columns) * input_cell.h,
            w: input_cell.w,
            h: input_cell.h,
        };
        let output_region = grid.region(slot, cell, options.extrude);
        paint(
            &mut sheet,
            output_region,
            diffuse,
            input_region,
            options.extrude,
        );
        for ((_, input), output) in
            materials
                .into_iter()
                .zip([&mut normal_sheet, &mut emission_sheet, &mut specular_sheet])
        {
            if let (Some(input), Some(output)) = (input, output) {
                paint(output, output_region, input, input_region, options.extrude);
            }
        }
    }
    Ok(TileSheet {
        sheet,
        normal_sheet,
        emission_sheet,
        specular_sheet,
        cell,
        columns,
        count,
        margin: options.extrude,
        spacing: options.padding + options.extrude * 2,
    })
}

pub fn pack_indexed_tiles(
    input_cell: Size,
    count: u32,
    tiles: impl IntoIterator<Item = crate::project_io::FileResult<RgbaImage>>,
    options: &PackingOptions,
) -> crate::project_io::FileResult<TileSheet> {
    use crate::project_io::Kind;
    let (cell, grid) = indexed_geometry(input_cell, count, options)
        .map_err(|msg| Kind::Limit.error(msg))?;
    let columns = grid.columns;
    let count_with_empty = count.max(1);
    let mut sheet = RgbaImage::new(grid.sheet_size.w, grid.sheet_size.h);
    let mut tiles = tiles.into_iter();
    for slot in 0..count {
        let image = tiles.next().ok_or_else(|| Kind::CorruptProject.error("缺少瓦片像素。"))??;
        if image.dimensions() != (input_cell.w, input_cell.h) {
            return Err(Kind::CorruptProject.error("瓦片像素尺寸与瓦片集不一致。"));
        }
        let region = grid.region(slot, cell, options.extrude);
        paint(
            &mut sheet,
            region,
            &image,
            Rect::from_size(input_cell),
            options.extrude,
        );
    }
    if tiles.next().is_some() {
        return Err(Kind::CorruptProject.error("瓦片数量与图集声明不一致。"));
    }
    Ok(TileSheet {
        sheet,
        normal_sheet: None,
        emission_sheet: None,
        specular_sheet: None,
        cell,
        columns,
        count: count_with_empty,
        margin: options.extrude,
        spacing: options.padding + options.extrude * 2,
    })
}

pub(crate) fn indexed_tiles_bytes(
    input_cell: Size,
    count: u32,
    options: &PackingOptions,
) -> Result<u64, String> {
    Ok(indexed_tiles_layout(input_cell, count, options)?.0.area() * 4)
}

/// Plan an indexed sheet without allocating the sheet or decoding tile pixels.
pub(crate) fn indexed_tiles_layout(
    input_cell: Size,
    count: u32,
    options: &PackingOptions,
) -> Result<(Size, u32), String> {
    let (_, grid) = indexed_geometry(input_cell, count, options)?;
    Ok((grid.sheet_size, grid.columns))
}

fn indexed_geometry(
    input_cell: Size,
    count: u32,
    options: &PackingOptions,
) -> Result<(Size, GridGeometry), String> {
    validate_options(options)?;
    let cell = scaled_size(input_cell.w, input_cell.h, options.scale)?;
    let count_with_empty = count.max(1);
    let step = padded(cell, options);
    let limit_cols = (MAX_ATLAS_SIDE + options.padding) / step.w;
    let limit_rows = (MAX_ATLAS_SIDE + options.padding) / step.h;
    if limit_cols == 0 || limit_rows == 0 || count_with_empty > limit_cols * limit_rows {
        return Err("瓦片图集无法放入 4096 × 4096 的纹理。".into());
    }
    let preferred = (f64::from(count_with_empty) * f64::from(step.h) / f64::from(step.w))
        .sqrt()
        .ceil() as u32;
    let columns = options
        .columns
        .unwrap_or(preferred.clamp(count_with_empty.div_ceil(limit_rows), limit_cols));
    let grid = grid_geometry(cell, columns, count_with_empty.div_ceil(columns), options)?;
    Ok((cell, grid))
}

/// Invert tangent Y on a private output plane. Keep the editor's exact flat
/// component and completely transparent texels (including atlas gaps) unchanged.
pub(crate) fn flip_normal_y(pixels: &mut [u8]) {
    for rgba in pixels.chunks_exact_mut(4) {
        if rgba[3] != 0 && rgba[1] != 128 {
            rgba[1] = 255 - rgba[1];
        }
    }
}

/// The authoring normal is composited on a neutral tangent-space normal, masked
/// by the selected diffuse frame. This also fills cels with missing normals.
pub fn resolve_normal_map(diffuse: &RgbaImage, rgba: Option<&[u8]>) -> RgbaImage {
    resolve_material(diffuse, rgba, [128, 128, 255])
}

fn resolve_material(diffuse: &RgbaImage, rgba: Option<&[u8]>, neutral: [u8; 3]) -> RgbaImage {
    let mut material = RgbaImage::new(diffuse.width(), diffuse.height());
    let src_raw = diffuse.as_raw();
    let out_raw = material.as_mut();
    if let Some(bytes) = rgba {
        let n = src_raw.len().min(out_raw.len());
        let valid_bytes = bytes.len().min(n);
        for (i, (src, out)) in src_raw[..valid_bytes]
            .chunks_exact(4)
            .zip(out_raw[..valid_bytes].chunks_exact_mut(4))
            .enumerate()
        {
            let sa = src[3];
            if sa == 0 {
                continue;
            }
            let color = &bytes[i * 4..i * 4 + 4];
            let alpha = u16::from(color[3]);
            // Generated normals already carry the diffuse alpha. Use their
            // color at full strength when both alphas describe the same edge.
            let blend = (alpha * 255 / u16::from(sa)).min(255);
            let inv = 255 - blend;
            out[0] = ((u16::from(neutral[0]) * inv + u16::from(color[0]) * blend + 127) / 255) as u8;
            out[1] = ((u16::from(neutral[1]) * inv + u16::from(color[1]) * blend + 127) / 255) as u8;
            out[2] = ((u16::from(neutral[2]) * inv + u16::from(color[2]) * blend + 127) / 255) as u8;
            out[3] = sa;
        }
        if valid_bytes < n {
            for (src, out) in src_raw[valid_bytes..n]
                .chunks_exact(4)
                .zip(out_raw[valid_bytes..n].chunks_exact_mut(4))
            {
                if src[3] != 0 {
                    out.copy_from_slice(&[neutral[0], neutral[1], neutral[2], src[3]]);
                }
            }
        }
    } else {
        for (src, out) in src_raw.chunks_exact(4).zip(out_raw.chunks_exact_mut(4)) {
            if src[3] != 0 {
                out.copy_from_slice(&[neutral[0], neutral[1], neutral[2], src[3]]);
            }
        }
    }
    material
}

/// Cap on the pixel buffers retained by [`RenderCache`]. Frames beyond the
/// budget are still rendered, just not shared with later exports in the batch.
const RENDER_CACHE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum RenderIdentity {
    Layers { root_layer: Option<String>, variant: Option<String> },
    SlotItem { slot: String, item: String, variant: Option<String> },
}

struct CachedFrame {
    diffuse: Arc<RgbaImage>,
    materials: MaterialImages,
    bytes: usize,
}

#[derive(Default)]
struct RenderCacheState {
    bytes: usize,
    diffuse: HashMap<RenderIdentity, HashMap<usize, Arc<RgbaImage>>>,
    frames: HashMap<RenderIdentity, HashMap<usize, CachedFrame>>,
}

/// Memoizes composited frames across export profiles in one batch. Presets
/// for different engines usually export the same layer stack, and the
/// compositor (tilemaps, groups, Live FX) is the expensive part of a sync.
/// Rendering stays in the editor and exporters; entries are pristine frames,
/// callers mutate their own copies (LUT encoding, normal-map flips).
#[derive(Default)]
pub struct RenderCache {
    state: RwLock<RenderCacheState>,
}

impl RenderCache {
    fn read_state(&self) -> std::sync::RwLockReadGuard<'_, RenderCacheState> {
        self.state.read().unwrap_or_else(|poisoned| {
            crate::diagnostics::record("atlas.render_cache.reset");
            poisoned.into_inner()
        })
    }

    fn write_state(&self) -> std::sync::RwLockWriteGuard<'_, RenderCacheState> {
        self.state.write().unwrap_or_else(|poisoned| {
            let mut state = poisoned.into_inner();
            *state = RenderCacheState::default();
            self.state.clear_poison();
            crate::diagnostics::record("atlas.render_cache.reset");
            state
        })
    }

    fn diffuse(&self, identity: &RenderIdentity, index: usize) -> Option<RgbaImage> {
        let state = self.read_state();
        if let Some(frame) = state.frames.get(identity).and_then(|frames| frames.get(&index)) {
            return Some((*frame.diffuse).clone());
        }
        state
            .diffuse
            .get(identity)
            .and_then(|frames| frames.get(&index))
            .map(|img| (**img).clone())
    }

    fn frame(&self, identity: &RenderIdentity, index: usize) -> Option<(RgbaImage, MaterialImages)> {
        let state = self.read_state();
        state
            .frames
            .get(identity)
            .and_then(|frames| frames.get(&index))
            .map(|frame| ((*frame.diffuse).clone(), frame.materials.clone()))
    }

    fn store_diffuse(&self, identity: &RenderIdentity, index: usize, image: &RgbaImage) {
        let bytes = image.as_raw().len();
        let mut state = self.write_state();
        if state
            .frames
            .get(identity)
            .is_some_and(|frames| frames.contains_key(&index))
        {
            return;
        }
        let existing = state
            .diffuse
            .get(identity)
            .and_then(|frames| frames.get(&index))
            .map_or(0, |img| img.as_raw().len());
        if state.bytes.saturating_sub(existing) + bytes > RENDER_CACHE_BYTES {
            return;
        }
        state.bytes = state.bytes.saturating_sub(existing) + bytes;
        state
            .diffuse
            .entry(identity.clone())
            .or_default()
            .insert(index, Arc::new(image.clone()));
    }

    fn store_frame(&self, identity: &RenderIdentity, index: usize, diffuse: &RgbaImage, materials: &MaterialImages) {
        let mut state = self.write_state();
        // The frame entry supersedes a diffuse-only entry for the same render.
        if let Some(previous) = state
            .diffuse
            .get_mut(identity)
            .and_then(|frames| frames.remove(&index))
        {
            state.bytes = state.bytes.saturating_sub(previous.as_raw().len());
        }
        let existing = state
            .frames
            .get(identity)
            .and_then(|frames| frames.get(&index))
            .map_or(0, |frame| frame.bytes);
        let bytes = diffuse.as_raw().len()
            + materials
                .named()
                .into_iter()
                .filter_map(|(_, image)| image)
                .map(|image| image.as_raw().len())
                .sum::<usize>();
        if state.bytes.saturating_sub(existing) + bytes > RENDER_CACHE_BYTES {
            return;
        }
        state.bytes = state.bytes.saturating_sub(existing) + bytes;
        state.frames.entry(identity.clone()).or_default().insert(
            index,
            CachedFrame {
                diffuse: Arc::new(diffuse.clone()),
                materials: materials.clone(),
                bytes,
            },
        );
    }
}

/// An export branch uses the same hierarchy and palette blend as the editor.
pub struct FrameRenderer<'a, P, T = Vec<u32>> {
    project: &'a Project<P, T>,
    options: CompositeOptions<'a>,
    slot_project: Option<Project<&'a [u8], &'a [u32]>>,
    fade_emission: bool,
    branch_cels: Option<&'a crate::schema::MaterialCels>,
    identity: RenderIdentity,
    cache: Option<&'a RenderCache>,
}

impl<'a, P: AsRef<[u8]>, T: AsRef<[u32]>> FrameRenderer<'a, P, T> {
    pub fn new(
        project: &'a Project<P, T>,
        root_layer_id: Option<&'a str>,
        variant_id: Option<&'a str>,
    ) -> Self {
        // A LUT is packed from the original diffuse. Its shader applies skin fade at runtime.
        let manifest = &project.manifest;
        let fade_emission = variant_id.and_then(|id| manifest.palette_variants.iter().find(|skin| skin.id == id))
            .is_some_and(|skin| manifest.palette.iter().zip(&skin.colors).any(|(from, to)| {
                match (crate::blend::parse_color(from), crate::blend::parse_color(to)) {
                    (Ok(base), Ok(skin)) => (skin as u8) < (base as u8),
                    _ => false, // The compositor reports invalid palette colors.
                }
            }));
        Self {
            project,
            options: CompositeOptions {
                root_layer_id,
                variant_id,
            },
            slot_project: None,
            fade_emission,
            branch_cels: None,
            identity: RenderIdentity::Layers {
                root_layer: root_layer_id.map(str::to_owned),
                variant: variant_id.map(str::to_owned),
            },
            cache: None,
        }
    }

    pub fn with_extracted_emission(mut self) -> Self {
        self.fade_emission = false;
        self
    }

    pub fn with_branch_cels(mut self, cels: &'a crate::schema::MaterialCels) -> Self {
        self.branch_cels = Some(cels);
        self
    }

    /// Share rendered frames with other renderers using the same [`RenderCache`].
    pub fn with_cache(mut self, cache: &'a RenderCache) -> Self {
        self.cache = Some(cache);
        self
    }

    pub fn slot_item(
        project: &'a Project<P, T>,
        slot: &'a str,
        item: &str,
        variant_id: Option<&'a str>,
    ) -> Self {
        let mut renderer = Self::new(project, Some(slot), variant_id);
        renderer.identity = RenderIdentity::SlotItem {
            slot: slot.to_owned(),
            item: item.to_owned(),
            variant: variant_id.map(str::to_owned),
        };
        let mut manifest = project.manifest.clone();
        for layer in &mut manifest.layers {
            if layer.id == slot || layer.parent_id.as_deref() == Some(slot) {
                layer.visible = layer.id == item || layer.id == slot;
            }
        }
        renderer.slot_project = Some(project.with_manifest(manifest));
        renderer
    }

    fn composite(&self, index: usize) -> Result<RgbaImage, String> {
        let manifest = &self.project.manifest;
        check_sheet_size(Size {
            w: manifest.width,
            h: manifest.height,
        })?;
        // The shared compositor rasterizes tilemaps and applies layer and group Live FX in stack order.
        let bytes = if let Some(project) = &self.slot_project {
            composite_frame(project, index, self.options)?
        } else {
            composite_frame(self.project, index, self.options)?
        };
        RgbaImage::from_raw(manifest.width, manifest.height, bytes)
            .ok_or_else(|| "The composite buffer does not match the project dimensions.".into())
    }

    pub fn diffuse(&self, index: usize) -> Result<RgbaImage, String> {
        crate::project_io::operation::checkpoint()?;
        if let (Some(cache), Some(identity)) = (self.cache, self.identity()) {
            if let Some(image) = cache.diffuse(identity, index) {
                return Ok(image);
            }
            let image = self.composite(index)?;
            cache.store_diffuse(identity, index, &image);
            return Ok(image);
        }
        self.composite(index)
    }

    fn identity(&self) -> Option<&RenderIdentity> {
        self.cache.map(|_| &self.identity)
    }

    fn original_diffuse(&self, index: usize) -> Result<RgbaImage, String> {
        let root = self.options.root_layer_id;
        if let Some(project) = &self.slot_project {
            // Keep the selected item's visibility override. A slot cache entry
            // cannot be shared with another item or the ordinary root stack.
            return FrameRenderer::new(project, root, None).diffuse(index);
        }
        let mut base = Self::new(self.project, root, None);
        base.cache = self.cache;
        base.diffuse(index)
    }

    pub fn frame(&self, index: usize) -> Result<(RgbaImage, MaterialImages), String> {
        crate::project_io::operation::checkpoint()?;
        let cached = self.cache.zip(self.identity());
        if let Some((cache, identity)) = cached {
            if let Some(hit) = cache.frame(identity, index) {
                return Ok(hit);
            }
        }
        let diffuse = match cached {
            Some((cache, identity)) => match cache.diffuse(identity, index) {
                Some(image) => image,
                None => self.composite(index)?,
            },
            None => self.composite(index)?,
        };
        let manifest = &self.project.manifest;
        let maps = manifest.effective_material_maps();
        let frame_id = &manifest.frames[index].id;
        let pixels = |cel_id: Option<&String>| -> Result<Option<&[u8]>, String> {
            cel_id
                .map(|id| {
                    let cel = self
                        .project
                        .cel_store
                        .get(id)
                        .ok_or_else(|| format!("Material Cel {id:?} is missing."))?;
                    let bytes = cel.as_ref();
                    if bytes.len() != manifest.cel_byte_len() {
                        return Err(format!(
                            "Material Cel {id:?} has the wrong pixel buffer length."
                        ));
                    }
                    Ok(bytes)
                })
                .transpose()
        };
        let normal = maps
            .normal_enabled
            .then(|| {
                Ok::<_, String>(resolve_normal_map(
                    &diffuse,
                    pixels(maps.cels.normal.get(frame_id)
                        .or_else(|| self.branch_cels?.normal.get(frame_id)))?,
                ))
            })
            .transpose()?;
        let specular = maps
            .specular_enabled
            .then(|| {
                Ok::<_, String>(resolve_material(
                    &diffuse,
                    pixels(maps.cels.specular.get(frame_id)
                        .or_else(|| self.branch_cels?.specular.get(frame_id)))?,
                    [64; 3],
                ))
            })
            .transpose()?;
        let emission = maps
            .emission_enabled
            .then(|| -> Result<_, String> {
                let mut emission = RgbaImage::new(manifest.width, manifest.height);
                let authored = maps.cels.emission.get(frame_id);
                let cel = authored.or_else(|| self.branch_cels?.emission.get(frame_id));
                if let Some(bytes) = pixels(cel)? {
                    emission.as_mut().copy_from_slice(bytes);
                    // Private branch planes already contain the selected skin's alpha.
                    if self.fade_emission && authored.is_some() {
                        let original = self.original_diffuse(index)?;
                        for ((out, skin), source) in emission.pixels_mut().zip(diffuse.pixels()).zip(original.pixels()) {
                            // Independently painted light over transparency survives. Never amplify it.
                            if skin[3] < source[3] {
                                let alpha = u32::from(source[3]);
                                out[3] = ((u32::from(out[3]) * u32::from(skin[3]) + alpha / 2) / alpha) as u8;
                            }
                        }
                    }
                    // A cel stores emission for the entire frame. Only split layers and
                    // slot items need the selected part's mask to avoid duplicating it.
                    if self.options.root_layer_id.is_some() {
                        for (out, base) in emission.pixels_mut().zip(diffuse.pixels()) {
                            out[3] = out[3].min(base[3]);
                            if out[3] == 0 {
                                *out = Rgba([0; 4]);
                            }
                        }
                    }
                }
                Ok(emission)
            })
            .transpose()?;
        let materials = MaterialImages {
            normal,
            emission,
            specular,
        };
        if let Some((cache, identity)) = cached {
            cache.store_frame(identity, index, &diffuse, &materials);
        }
        Ok((diffuse, materials))
    }
}

/// Uses the same exact RGBA slot matching and variant fallbacks as generateShaderLut.
pub struct PaletteLut {
    slots: HashMap<[u8; 4], u8>,
    lut: RgbaImage,
}

impl PaletteLut {
    pub fn new(manifest: &ProjectManifest) -> Result<Self, String> {
        if !(1..=256).contains(&manifest.palette.len()) {
            return Err("A palette LUT requires 1 to 256 authored slots.".into());
        }
        if manifest.palette_variants.len() >= MAX_ATLAS_SIDE as usize {
            return Err("The palette LUT would exceed 4096 rows.".into());
        }
        let base: Vec<_> = manifest
            .palette
            .iter()
            .map(|value| parse_color(value))
            .collect::<Result<_, _>>()?;
        let mut slots = HashMap::new();
        let mut lut = RgbaImage::new(
            base.len() as u32,
            1 + manifest.palette_variants.len() as u32,
        );
        for (index, &color) in base.iter().enumerate() {
            slots.entry(color).or_insert(index as u8);
            lut.put_pixel(index as u32, 0, Rgba(color));
            for (row, variant) in manifest.palette_variants.iter().enumerate() {
                let target = variant
                    .colors
                    .get(index)
                    .map_or(Ok(color), |value| parse_color(value))?;
                lut.put_pixel(index as u32, row as u32 + 1, Rgba(target));
            }
        }
        Ok(Self { slots, lut })
    }

    pub fn encode(&self, frame: &mut RgbaImage) -> Result<(), String> {
        for (x, y, pixel) in frame.enumerate_pixels_mut() {
            if pixel.0[3] == 0 {
                *pixel = Rgba([0; 4]);
                continue;
            }
            let Some(&index) = self.slots.get(&pixel.0) else {
                let color = u32::from_be_bytes(pixel.0);
                return Err(format!("Pixel ({x}, {y}) has color #{color:08x} outside the main palette. Export separate variant sheets for blended colors."));
            };
            *pixel = Rgba([index, 0, 0, pixel.0[3]]);
        }
        Ok(())
    }

    pub fn image(&self) -> &RgbaImage {
        &self.lut
    }
}

pub(crate) fn parse_color(value: &str) -> Result<[u8; 4], String> {
    crate::blend::parse_color(value)
        .map(u32::to_be_bytes)
        .map_err(|_| format!("Invalid palette color {value:?}."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{GroupMode, Layer, LayerKind, LayerSplit, MaterialMapsData};

    fn emission_project() -> Project {
        let spec = serde_json::from_value(serde_json::json!({
            "width": 4, "height": 1, "frames": 2, "layers": ["Base", "Gem"]
        }))
        .unwrap();
        let mut project = crate::agent_ops::create_project(spec).unwrap();
        let frame = &project.manifest.frames[0];
        project.cel_store.get_mut(&frame.cels["layer-1"]).unwrap()[4..8]
            .copy_from_slice(&[10, 20, 30, 64]);
        project.cel_store.get_mut(&frame.cels["layer-2"]).unwrap()[8..12]
            .copy_from_slice(&[40, 50, 60, 255]);
        let mut maps = MaterialMapsData {
            emission_enabled: true,
            normal_enabled: true,
            specular_enabled: true,
            ..Default::default()
        };
        maps.cels.emission.insert(frame.id.clone(), "glow".into());
        project.manifest.set_material_maps(maps);
        project.cel_store.insert(
            "glow".into(),
            vec![80, 60, 20, 137, 70, 50, 10, 137, 20, 30, 40, 90, 11, 22, 33, 0],
        );
        project
    }

    #[test]
    fn merged_emission_preserves_rgba_over_transparent_and_translucent_pixels() {
        let project = emission_project();
        let renderer = FrameRenderer::new(&project, None, None);
        let (diffuse, maps) = renderer.frame(0).unwrap();
        assert_eq!(maps.emission.unwrap().into_raw(), project.cel_store["glow"]);
        for image in [diffuse, maps.normal.unwrap(), maps.specular.unwrap()] {
            assert_eq!(image.get_pixel(0, 0)[3], 0);
            assert_eq!(image.get_pixel(1, 0)[3], 64);
        }
        let (_, blank) = renderer.frame(1).unwrap();
        assert_eq!(blank.emission.unwrap(), RgbaImage::new(4, 1));
    }

    #[test]
    fn merged_skin_fades_only_authored_emission_and_rounds_to_nearest() {
        let mut project = emission_project();
        project.manifest.palette = vec!["#0A141E40".into(), "#28323C".into()];
        project.manifest.palette_variants = vec![crate::schema::PaletteVariant {
            id: "fade".into(),
            name: "Fade".into(),
            colors: vec!["#0A141E20".into(), "#28323C00".into()],
        }];
        let cache = RenderCache::default();
        let skin = FrameRenderer::new(&project, None, Some("fade")).with_cache(&cache);
        let original = FrameRenderer::new(&project, None, None).with_cache(&cache);
        let temporary = FrameRenderer::new(&project, None, Some("fade")).with_extracted_emission();
        let mut expected = project.cel_store["glow"].clone();
        expected[7] = 69; // 137 * 32 / 64
        expected[11] = 0;
        assert_eq!(skin.frame(0).unwrap().1.emission.unwrap().into_raw(), expected);
        for renderer in [original, temporary] {
            assert_eq!(renderer.frame(0).unwrap().1.emission.unwrap().into_raw(), project.cel_store["glow"]);
        }
    }

    #[test]
    fn tile_extrusion_keeps_emission_in_transparent_cells() {
        let project = emission_project();
        let (diffuse, maps) = FrameRenderer::new(&project, None, None).frame(0).unwrap();
        let mut options = options();
        options.extrude = 1;
        options.scale = 2;
        let cell = Size { w: 1, h: 1 };
        let tiles = pack_tile_materials(&diffuse, maps.named(), cell, 4, &options).unwrap();
        let source = maps.emission.unwrap();
        let glow = tiles.emission_sheet.unwrap();
        for x in 0..tiles.count {
            let left = x * (tiles.cell.w + tiles.spacing);
            let right = left + tiles.cell.w + 2 * tiles.margin - 1;
            assert_eq!(glow.get_pixel(left, 0), source.get_pixel(x, 0));
            assert_eq!(glow.get_pixel(right, glow.height() - 1), source.get_pixel(x, 0));
        }
    }

    #[test]
    fn split_emission_stays_inside_each_layer_and_slot_item() {
        let mut project = emission_project();
        project.manifest.layers[1].parent_id = Some("slot".into());
        let slot = Layer {
            id: "slot".into(),
            kind: LayerKind::Group,
            group_mode: Some(GroupMode::Slot),
            visible: true,
            opacity: 100,
            ..Default::default()
        };
        project.manifest.layers.insert(1, slot);
        let base = FrameRenderer::new(&project, Some("layer-1"), None);
        let gem = FrameRenderer::slot_item(&project, "slot", "layer-2", None);
        for (renderer, x, rgba) in [(base, 1, [70, 50, 10, 64]), (gem, 2, [20, 30, 40, 90])] {
            let mut expected = RgbaImage::new(4, 1);
            expected.put_pixel(x, 0, Rgba(rgba));
            assert_eq!(renderer.frame(0).unwrap().1.emission.unwrap(), expected);
        }
    }

    #[test]
    fn fix171r2_07_split_skin_uses_part_coverage_and_skips_extracted_light() {
        let mut project = emission_project();
        project.manifest.palette = vec!["#28323C".into()];
        project.manifest.palette_variants = vec![crate::schema::PaletteVariant {
            id: "half".into(), name: "Half".into(), colors: vec!["#28323C80".into()],
        }];
        let frame = &project.manifest.frames[0];
        let frame_id = frame.id.clone();
        // The backing layer makes the merged silhouette opaque in both skins.
        project.cel_store.get_mut(&frame.cels["layer-1"]).unwrap()[8..12]
            .copy_from_slice(&[1, 2, 3, 255]);
        project.cel_store.get_mut("glow").unwrap()[11] = 80;
        let top = FrameRenderer::new(&project, Some("layer-2"), Some("half"));
        assert_eq!(top.frame(0).unwrap().1.emission.unwrap().get_pixel(2, 0)[3], 40);
        project.manifest.layers[1].parent_id = Some("slot".into());
        project.manifest.layers[1].visible = false;
        project.manifest.layers.insert(1, Layer {
            id: "slot".into(), kind: LayerKind::Group, group_mode: Some(GroupMode::Slot),
            visible: false, opacity: 100, ..Default::default()
        });
        let slot = FrameRenderer::slot_item(&project, "slot", "layer-2", Some("half"));
        let light = slot.frame(0).unwrap().1.emission.unwrap();
        assert_eq!(light.get_pixel(2, 0)[3], 40);
        assert_eq!(light.get_pixel(0, 0).0, [0; 4]);
        let mut maps = project.manifest.effective_material_maps().into_owned();
        let temporary = std::mem::take(&mut maps.cels);
        project.manifest.set_material_maps(maps);
        let part = FrameRenderer::slot_item(&project, "slot", "layer-2", Some("half"))
            .with_branch_cels(&temporary);
        assert_eq!(part.frame(0).unwrap().1.emission.unwrap().get_pixel(2, 0)[3], 80);
        assert_eq!(temporary.emission[&frame_id], "glow");
    }

    #[test]
    fn independent_emission_drives_trim_empty_dedup_and_extrusion() {
        let mut options = options();
        options.trim = true;
        options.dedup = true;
        options.scale = 2;
        options.extrude = 1;
        let mut builder = AtlasBuilder::new(&options).unwrap();
        let frames = [(true, 137), (true, 138), (true, 137), (false, 137), (false, 0)];
        for (index, (has_ink, alpha)) in frames.into_iter().enumerate() {
            let mut diffuse = RgbaImage::new(5, 4);
            if has_ink {
                diffuse.put_pixel(3, 1, Rgba([10, 20, 30, 64]));
            }
            let mut emission = RgbaImage::new(5, 4);
            emission.put_pixel(1, 2, Rgba([80, 60, 20, alpha]));
            let maps = MaterialImages {
                emission: Some(emission),
                ..Default::default()
            };
            builder.push_materials(index, diffuse, maps).unwrap();
        }
        let atlas = builder.finish().unwrap();
        let glow = atlas.emission_sheet.unwrap();
        let first = atlas.frames[0];
        assert_eq!(first.trim_rect, Rect { x: 2, y: 2, w: 6, h: 4 });
        assert_ne!(first.region, atlas.frames[1].region);
        assert_eq!(first.region, atlas.frames[2].region);
        let r = first.region;
        assert_eq!(atlas.sheet.get_pixel(r.right() - 1, r.y)[3], 64);
        assert_eq!(atlas.sheet.get_pixel(r.x, r.bottom() - 1)[3], 0);
        assert_eq!(glow.get_pixel(r.x, r.bottom() - 1).0, [80, 60, 20, 137]);
        assert_eq!(glow.get_pixel(r.x - 1, r.bottom()).0, [80, 60, 20, 137]);
        let light_only = atlas.frames[3];
        assert!(!light_only.empty);
        assert_eq!(light_only.trim_rect, Rect { x: 2, y: 4, w: 2, h: 2 });
        let r = light_only.region;
        assert_eq!(glow.get_pixel(r.x, r.y).0, [80, 60, 20, 137]);
        assert!(atlas.frames[4].empty);
        assert_eq!(atlas.frames[4].region.size(), Size { w: 1, h: 1 });
    }

    #[test]
    fn four_channel_atlas_deduplicates_by_all_maps_and_shares_trim_and_extrude() {
        let options = PackingOptions {
            layout: Packed,
            pot: false,
            square: None,
            columns: None,
            trim: true,
            padding: 1,
            extrude: 1,
            dedup: true,
            layer_split: crate::schema::LayerSplit::Merged,
            scale: 2,
        };
        let mut builder = AtlasBuilder::new(&options).unwrap();
        for (index, red) in [80, 60, 80].into_iter().enumerate() {
            let image = |rgba| {
                let mut image = RgbaImage::new(4, 3);
                image.put_pixel(2, 1, Rgba(rgba));
                image
            };
            builder
                .push_materials(
                    index,
                    image([10, 12, 14, 128]),
                    MaterialImages {
                        normal: Some(image([128, 128, 255, 128])),
                        emission: Some(image([red, 50, 60, 128])),
                        specular: Some(image([64, 70, 64, 128])),
                    },
                )
                .unwrap();
        }
        let expected_bytes = builder.memory_bytes().unwrap();
        let atlas = builder.finish().unwrap();
        assert_eq!(atlas.frames[0].slot, atlas.frames[2].slot);
        assert_ne!(atlas.frames[0].slot, atlas.frames[1].slot);
        assert_eq!(
            atlas.frames[0].trim_rect,
            Rect {
                x: 4,
                y: 2,
                w: 2,
                h: 2
            }
        );
        assert_eq!(
            expected_bytes,
            u64::from(atlas.sheet.width()) * u64::from(atlas.sheet.height()) * 16
        );
        let region = atlas.frames[0].region;
        for (sheet, expected) in [
            (&atlas.sheet, [10, 12, 14, 128]),
            (atlas.normal_sheet.as_ref().unwrap(), [128, 128, 255, 128]),
            (atlas.emission_sheet.as_ref().unwrap(), [80, 50, 60, 128]),
            (atlas.specular_sheet.as_ref().unwrap(), [64, 70, 64, 128]),
        ] {
            assert_eq!(sheet.dimensions(), atlas.sheet.dimensions());
            assert_eq!(sheet.get_pixel(region.x, region.y).0, expected);
            assert_eq!(sheet.get_pixel(region.x - 1, region.y - 1).0, expected);
        }
    }

    fn options() -> PackingOptions {
        PackingOptions {
            layout: Packed,
            pot: false,
            square: None,
            columns: None,
            trim: false,
            padding: 1,
            extrude: 0,
            dedup: false,
            layer_split: LayerSplit::Merged,
            scale: 1,
        }
    }

    #[test]
    fn max_rects_footprints_do_not_overlap() {
        let mut options = options();
        options.extrude = 2;
        let sizes: Vec<_> = (0..100)
            .map(|i| Size {
                w: 1 + (i * 13) % 19,
                h: 1 + (i * 17) % 23,
            })
            .collect();
        let (sheet, regions) = layout(&sizes, &options).unwrap();
        let border = options.extrude;
        for (i, r) in regions.iter().enumerate() {
            assert_eq!(r.size(), sizes[i]);
            assert!(r.right() + border <= sheet.w && r.bottom() + border <= sheet.h);
            let footprint = |r: Rect| Rect {
                x: r.x - border,
                y: r.y - border,
                w: r.w + 2 * border,
                h: r.h + 2 * border,
            };
            for &other in &regions[i + 1..] {
                assert!(!footprint(*r).intersects(footprint(other)));
            }
        }
    }

    #[test]
    fn trimming_preserves_canvas_offset_and_empty_frames() {
        let mut options = options();
        options.trim = true;
        let mut frame = RgbaImage::new(5, 6);
        frame.put_pixel(2, 3, Rgba([0, 30, 42, 255]));
        frame.put_pixel(3, 4, Rgba([6, 9, 2, 128]));
        let mut builder = AtlasBuilder::new(&options).unwrap();
        builder.push(0, frame.clone(), None).unwrap();
        builder.push(1, RgbaImage::new(5, 6), None).unwrap();
        let atlas = builder.finish().unwrap();
        let first = atlas.frames[0];
        let mut restored = RgbaImage::new(first.source_size.w, first.source_size.h);
        for y in 0..first.region.h {
            for x in 0..first.region.w {
                restored.put_pixel(
                    first.trim_rect.x + x,
                    first.trim_rect.y + y,
                    *atlas
                        .sheet
                        .get_pixel(first.region.x + x, first.region.y + y),
                );
            }
        }
        assert_eq!(restored, frame);
        assert!(atlas.frames[1].empty);
        assert_eq!(atlas.frames[1].region.size(), Size { w: 1, h: 1 });
    }

    #[test]
    fn extrusion_copies_each_edge_and_corner_into_both_textures() {
        let mut options = options();
        options.extrude = 1;
        let input = RgbaImage::from_fn(2, 2, |x, y| Rgba([x as u8 * 50, y as u8 * 90, 11, 255]));
        let normal =
            RgbaImage::from_fn(2, 2, |x, y| Rgba([128 + x as u8, 128 + y as u8, 250, 255]));
        let mut builder = AtlasBuilder::new(&options).unwrap();
        builder
            .push(0, input.clone(), Some(normal.clone()))
            .unwrap();
        let atlas = builder.finish().unwrap();
        assert_eq!(atlas.sheet.dimensions(), (4, 4));
        let normal_sheet = atlas.normal_sheet.unwrap();
        for (x, y, pixel) in atlas.sheet.enumerate_pixels() {
            let (sx, sy) = (x.saturating_sub(1).min(1), y.saturating_sub(1).min(1));
            assert_eq!(pixel, input.get_pixel(sx, sy));
            assert_eq!(normal_sheet.get_pixel(x, y), normal.get_pixel(sx, sy));
        }
    }

    #[test]
    fn duplicate_frames_share_regions_only_if_normals_match() {
        let mut options = options();
        options.trim = true;
        options.dedup = true;
        let mut builder = AtlasBuilder::new(&options).unwrap();
        for (index, x, color) in [(0, 0, 128), (1, 1, 128), (2, 1, 196)] {
            let mut diffuse = RgbaImage::new(3, 1);
            diffuse.put_pixel(x, 0, Rgba([10, 20, 30, 255]));
            let normal = RgbaImage::from_pixel(3, 1, Rgba([color, 128, 255, 255]));
            builder.push(index, diffuse, Some(normal)).unwrap();
        }
        let atlas = builder.finish().unwrap();
        assert_eq!(atlas.frames[0].region, atlas.frames[1].region);
        assert_ne!(atlas.frames[0].trim_rect, atlas.frames[1].trim_rect);
        assert_ne!(atlas.frames[1].region, atlas.frames[2].region);
    }

    #[test]
    fn layout_applies_power_of_two_square_and_side_limit() {
        let mut options = options();
        options.pot = true;
        options.square = Some(true);
        let size = layout(&[Size { w: 7, h: 3 }, Size { w: 3, h: 3 }], &options)
            .unwrap()
            .0;
        assert_eq!(size, Size { w: 8, h: 8 });
        options.layout = StripH;
        assert!(layout(&[Size { w: 4096, h: 1 }, Size { w: 1, h: 1 }], &options).is_err());
    }

    #[test]
    fn lut_matches_rgba_slots_and_preserves_alpha_and_variant_row_order() {
        let mut project = crate::exporters::test_support::project();
        project.manifest.palette = vec!["#010203".into(), "#01020340".into()];
        project.manifest.palette_variants = vec![crate::schema::PaletteVariant {
            id: "alt".into(),
            name: "Alt".into(),
            colors: vec!["#fafbfc".into()],
        }];
        let lut = PaletteLut::new(&project.manifest).unwrap();
        let mut pixels =
            RgbaImage::from_raw(3, 1, vec![1, 2, 3, 64, 1, 2, 3, 255, 9, 10, 11, 0]).unwrap();
        lut.encode(&mut pixels).unwrap();
        assert_eq!(pixels.as_raw(), &[1, 0, 0, 64, 0, 0, 0, 255, 0, 0, 0, 0]);
        let lookup = lut.image();
        assert_eq!(lookup.dimensions(), (2, 2));
        assert_eq!(lookup.get_pixel(0, 1).0, [250, 251, 252, 255]);
        assert_eq!(lookup.get_pixel(1, 1).0, [1, 2, 3, 64]);
        let mut unknown = RgbaImage::from_pixel(1, 1, Rgba([1, 2, 3, 63]));
        assert!(lut.encode(&mut unknown).unwrap_err().contains("#0102033f"));
    }

    #[test]
    fn fixed_grid_keep_positions_when_frames_have_different_sizes() {
        let mut options = options();
        options.layout = Grid;
        options.columns = Some(2);
        let (_, regions) = layout(
            &[
                Size { w: 2, h: 4 },
                Size { w: 3, h: 2 },
                Size { w: 2, h: 1 },
            ],
            &options,
        )
        .unwrap();
        assert_eq!((regions[1].x, regions[2].y), (4, 5));
    }
}
