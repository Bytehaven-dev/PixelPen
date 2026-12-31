use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    path::Path,
};

use flate2::{Decompress, FlushDecompress, Status};
use serde_json::json;

use crate::{
    project_io::{FileResult, Kind},
    schema::{
        validate_size, AnimationDirection, AnimationTag, BlendMode, BoxKind, Layer, LayerKind,
        MetadataBox, Pivot, Project, Rect, Slice9, MAX_FRAMES, MAX_LAYERS, MAX_UNIQUE_CEL_PIXELS,
    },
};

use super::{
    color_string, extension, file_name, make_project, next_frame, read_limited, MAX_IMPORT_BYTES,
};

const HEADER_BYTES: usize = 128;
const FRAME_HEADER_BYTES: usize = 16;
const MAX_PALETTE_COLORS: usize = 65_536;

#[derive(Debug)]
pub struct Decoded {
    pub project: Project,
    // Zero-based layer indices and animation frame indices, in source order.
    pub clipped_frames: BTreeMap<usize, Vec<usize>>,
}

/// Unattended converters cannot ask for consent. A thumbnail or the editor
/// can instead review the decoded candidate without writing any files.
pub fn import(path: &Path) -> FileResult<Project> {
    let decoded = import_for_review(path)?;
    if let Some((&layer, frames)) = decoded.clipped_frames.first_key_value() {
        return Err(Kind::Conflict.error(format!(
            "Aseprite 第 {layer} 层第 {frame} 帧有非透明像素超出画布。请在「打开或导入」中确认裁切。 / Nontransparent pixels outside the canvas on layer {layer}, frame {frame}. Review cropping in Open or Import.",
            layer = layer + 1, frame = frames[0] + 1
        )));
    }
    Ok(decoded.project)
}

pub fn import_for_review(path: &Path) -> FileResult<Decoded> {
    if !extension(path, "ase") && !extension(path, "aseprite") {
        return Err(Kind::Unsupported.error("请选择 .ase 或 .aseprite 工程。"));
    }
    let bytes = read_limited(path, MAX_IMPORT_BYTES)?;
    let document = parse(&bytes)?;
    drop(bytes);
    document.into_project(file_name(path))
}

struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn take(&mut self, count: usize) -> FileResult<&'a [u8]> {
        if count > self.0.len() {
            return Err(Kind::CorruptInput.error("Aseprite 文件已截断，或数据块长度无效。"));
        }
        let (data, rest) = self.0.split_at(count);
        self.0 = rest;
        Ok(data)
    }

    fn byte(&mut self) -> FileResult<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> FileResult<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into()?))
    }
    fn i16(&mut self) -> FileResult<i16> {
        Ok(i16::from_le_bytes(self.take(2)?.try_into()?))
    }
    fn u32(&mut self) -> FileResult<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into()?))
    }
    fn i32(&mut self) -> FileResult<i32> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into()?))
    }
    fn string(&mut self) -> FileResult<String> {
        let len = usize::from(self.u16()?);
        Ok(std::str::from_utf8(self.take(len)?)
            .map_err(|source| Kind::CorruptInput.caused_by("Aseprite 名称不是有效的 UTF-8。", source))?
            .into())
    }
}

struct Header {
    width: u32,
    height: u32,
    frame_count: usize,
    pixel_bytes: usize,
    flags: u32,
    speed: u16,
    transparent: u8,
    colors: usize,
}

impl Header {
    fn read(data: &mut Bytes<'_>) -> FileResult<Self> {
        let length = data.0.len();
        let mut header = Bytes(data.take(HEADER_BYTES)?);
        if header.u32()? as usize != length || header.u16()? != 0xa5e0 {
            return Err(Kind::CorruptInput.error("Aseprite 文件头标识或长度无效。"));
        }
        let frame_count = usize::from(header.u16()?);
        let width = u32::from(header.u16()?);
        let height = u32::from(header.u16()?);
        validate_size(width, height, 1, frame_count).map_err(|message| {
            if width == 0 || height == 0 || frame_count == 0 {
                Kind::CorruptInput.error(message)
            } else {
                Kind::Limit.error(message)
            }
        })?;
        let pixel_bytes = match header.u16()? {
            8 => 1,
            16 => 2,
            32 => 4,
            _ => return Err(Kind::Unsupported.error("Aseprite 色深须为 Indexed、Grayscale 或 RGBA。")),
        };
        let flags = header.u32()?;
        let speed = header.u16()?;
        header.take(8)?;
        let transparent = header.byte()?;
        header.take(3)?;
        let colors = match header.u16()? {
            0 => 256,
            n => usize::from(n),
        };
        Ok(Self {
            width,
            height,
            frame_count,
            pixel_bytes,
            flags,
            speed,
            transparent,
            colors,
        })
    }
}

enum CelImage {
    Pixels {
        width: u16,
        height: u16,
        pixels: Vec<u8>,
    },
    Linked(usize),
}

struct Cel {
    left: i16,
    top: i16,
    opacity: u8,
    image: CelImage,
}

type Palette = Vec<[u8; 4]>;
type CelKey = (usize, usize);

#[derive(Clone, Copy)]
struct Bounds {
    left: u16,
    top: u16,
    right: u16,
    bottom: u16,
}

// Per-source bounds grouped by alpha (or palette index). A large image can be
// linked hundreds of times at different positions and with different palettes.
// Never rescan the full source for each linked frame.
type Coverage = HashMap<CelKey, Vec<(u8, Bounds)>>;

fn effective_alpha(alpha: u8, opacity: u8) -> u8 {
    ((u16::from(alpha) * u16::from(opacity) + 127) / 255) as u8
}

struct Import {
    header: Header,
    decompressor: Decompress,
    layers: Vec<Layer>,
    ancestors: Vec<usize>,
    backgrounds: Vec<bool>,
    tags: Vec<AnimationTag>,
    tag_plays: BTreeMap<String, u16>,
    slices: Vec<Slice>,
    cels: BTreeMap<CelKey, Cel>,
    durations: Vec<u32>,
    palettes: Vec<Palette>,
    frame_palette: Vec<usize>,
    has_palette: bool,
    source_pixels: usize,
}

fn parse(bytes: &[u8]) -> FileResult<Import> {
    if bytes.len() as u64 > MAX_IMPORT_BYTES {
        return Err(Kind::Limit.error("Aseprite 文件大小超出导入上限。"));
    }
    let mut data = Bytes(bytes);
    let header = Header::read(&mut data)?;
    let mut document = Import {
        palettes: vec![vec![[0, 0, 0, 255]; header.colors]],
        header,
        decompressor: Decompress::new(true),
        layers: Vec::new(),
        ancestors: Vec::new(),
        backgrounds: Vec::new(),
        tags: Vec::new(),
        tag_plays: BTreeMap::new(),
        slices: Vec::new(),
        cels: BTreeMap::new(),
        durations: Vec::new(),
        frame_palette: Vec::new(),
        has_palette: false,
        source_pixels: 0,
    };
    for index in 0..document.header.frame_count {
        crate::project_io::checkpoint()?;
        document.read_frame(&mut data, index)?;
    }
    if !data.0.is_empty() {
        return Err(Kind::CorruptInput.error("Aseprite 文件包含多余的帧数据。"));
    }
    Ok(document)
}

#[cfg(test)]
pub fn decode(bytes: &[u8], name: String) -> FileResult<Decoded> {
    parse(bytes)?.into_project(name)
}

impl Import {
    fn read_frame(&mut self, data: &mut Bytes<'_>, frame_index: usize) -> FileResult<()> {
        let frame_len = (data.u32()? as usize)
            .checked_sub(4)
            .filter(|&len| len >= FRAME_HEADER_BYTES - 4)
            .ok_or_else(|| Kind::CorruptInput.error("Aseprite 帧长度无效。"))?;
        let mut frame = Bytes(data.take(frame_len)?);
        if frame.u16()? != 0xf1fa {
            return Err(Kind::CorruptInput.error("Aseprite 帧头标识无效。"));
        }
        let old_count = usize::from(frame.u16()?);
        let delay = frame.u16()?;
        frame.take(2)?;
        let count = match frame.u32()? {
            0 => old_count,
            n => n as usize,
        };
        let delay = if delay == 0 {
            self.header.speed.max(10)
        } else {
            delay
        };
        if !(10..=10000).contains(&delay) || count > frame.0.len() / 6 {
            let kind = if count > frame.0.len() / 6 { Kind::CorruptInput } else { Kind::Limit };
            return Err(kind.error(format!(
                "Aseprite 第 {} 帧的块数量或时长（{delay} 毫秒）超出工程上限。",
                frame_index + 1
            )));
        }
        let mut legacy_palette = None;
        let mut new_palette = None;
        let mut tag_colors = VecDeque::new();
        for _ in 0..count {
            let chunk_len = (frame.u32()? as usize)
                .checked_sub(4)
                .filter(|len| *len >= 2)
                .ok_or_else(|| Kind::CorruptInput.error("Aseprite 数据块长度无效。"))?;
            let mut chunk = Bytes(frame.take(chunk_len)?);
            let kind = chunk.u16()?;
            if kind != 0x2020 {
                tag_colors.clear();
            }
            match kind {
                0x2004 => self.read_layer(&mut chunk)?,
                0x2005 => self.read_cel(&mut chunk, frame_index)?,
                0x2018 => {
                    let first = self.tags.len();
                    self.read_tags(&mut chunk)?;
                    tag_colors.extend(first..self.tags.len());
                }
                0x2020 => {
                    if let Some(index) = tag_colors.pop_front() {
                        let flags = chunk.u32()?;
                        if flags & 1 != 0 {
                            chunk.string()?;
                        }
                        if flags & 2 != 0 {
                            self.tags[index].color = color_string(chunk.take(4)?.try_into()?);
                        }
                    }
                }
                0x2019 => {
                    let initial = self.palettes.last()
                        .ok_or_else(|| Kind::Internal.error("Aseprite 初始调色板缺失。"))?;
                    let palette = new_palette.get_or_insert_with(|| initial.clone());
                    read_palette(&mut chunk, palette, self.header.pixel_bytes == 1)?;
                }
                0x0004 | 0x0011 => {
                    let initial = self.palettes.last()
                        .ok_or_else(|| Kind::Internal.error("Aseprite 初始调色板缺失。"))?;
                    let palette = legacy_palette.get_or_insert_with(|| initial.clone());
                    read_legacy_palette(&mut chunk, palette, kind == 0x0011)?;
                }
                0x2022 => self
                    .slices
                    .push(read_slice(&mut chunk, self.header.frame_count)?),
                _ => {}
            }
        }
        if !frame.0.is_empty() {
            return Err(Kind::CorruptInput.error("Aseprite 帧大小与数据块数量不一致。"));
        }
        if let Some(palette) = new_palette.or(legacy_palette) {
            self.has_palette = true;
            if self.palettes.last() != Some(&palette) {
                // Only the indexed renderer requires per-frame palette snapshots.
                if self.header.pixel_bytes != 1 {
                    self.palettes.clear();
                }
                self.palettes.push(palette);
            }
        }
        self.durations.push(u32::from(delay));
        self.frame_palette.push(self.palettes.len() - 1);
        Ok(())
    }

    fn read_layer(&mut self, data: &mut Bytes<'_>) -> FileResult<()> {
        let index = self.layers.len();
        if index >= MAX_LAYERS {
            return Err(Kind::Limit.error("Aseprite 图层数量超出上限。"));
        }
        let flags = data.u16()?;
        let kind = match data.u16()? {
            0 => LayerKind::Raster,
            1 => LayerKind::Group,
            _ => return Err(Kind::Unsupported.error("Aseprite 导入目前支持普通图层和图层组。")),
        };
        let level = usize::from(data.u16()?);
        data.take(4)?;
        let mode = data.u16()?;
        let opacity = data.byte()?;
        data.take(3)?;
        let name = data.string()?;
        if level > self.ancestors.len() {
            return Err(Kind::CorruptInput.error("Aseprite 图层父子层级无效。"));
        }
        self.ancestors.truncate(level);
        let parent = self.ancestors.last().copied();
        if parent.is_some_and(|parent| self.layers[parent].kind != LayerKind::Group) {
            return Err(Kind::CorruptInput.error("Aseprite 子图层缺少有效的父图层组。"));
        }
        let use_group_attributes = kind != LayerKind::Group || self.header.flags & 2 != 0;
        let opacity =
            if use_group_attributes && (self.header.flags & 1 != 0 || kind == LayerKind::Group) {
                ((u16::from(opacity) * 100 + 127) / 255) as u8
            } else {
                100
            };
        self.layers.push(Layer {
            id: format!("ase-layer-{index}"),
            name,
            kind,
            parent_id: parent.map(|i| self.layers[i].id.clone()),
            visible: flags & 1 != 0,
            locked: flags & 2 == 0,
            opacity,
            blend_mode: if use_group_attributes {
                blend_mode(mode)?
            } else {
                BlendMode::Normal
            },
            collapsed: (kind == LayerKind::Group && flags & 32 != 0).then_some(true),
            ..Layer::default()
        });
        self.ancestors.push(index);
        self.backgrounds.push(flags & 8 != 0);
        Ok(())
    }

    fn read_cel(&mut self, data: &mut Bytes<'_>, frame: usize) -> FileResult<()> {
        let layer = usize::from(data.u16()?);
        let left = data.i16()?;
        let top = data.i16()?;
        let opacity = data.byte()?;
        let kind = data.u16()?;
        let z_index = data.i16()?;
        data.take(5)?;
        if layer >= MAX_LAYERS || self.cels.contains_key(&(frame, layer)) {
            return Err(Kind::CorruptInput.error("Aseprite Cel 图层无效或在帧中重复。"));
        }
        if z_index != 0 {
            return Err(Kind::Unsupported.error("Aseprite Cel 使用独立 Z 顺序，当前工程无法保留该顺序。"));
        }
        let image = match kind {
            1 => CelImage::Linked(usize::from(data.u16()?)),
            0 | 2 => {
                let width = data.u16()?;
                let height = data.u16()?;
                let count = usize::from(width) * usize::from(height);
                self.source_pixels = self
                    .source_pixels
                    .checked_add(count)
                    .filter(|&total| total <= MAX_UNIQUE_CEL_PIXELS)
                    .ok_or_else(|| Kind::Limit.error("Aseprite Cel 的总像素数超出上限。"))?;
                if count == 0 {
                    return Err(Kind::CorruptInput.error("Aseprite Cel 图片的宽高必须大于 0。"));
                }
                let bytes = count * self.header.pixel_bytes;
                let pixels = if kind == 0 {
                    data.take(bytes)?.to_vec()
                } else {
                    crate::project_io::checkpoint()?;
                    let mut pixels = vec![0; bytes + 1];
                    self.decompressor.reset(true);
                    let encoded = data.take(data.0.len())?;
                    let result = self
                        .decompressor
                        .decompress(encoded, &mut pixels, FlushDecompress::Finish)
                        .map_err(|source| Kind::CorruptInput.caused_by("Aseprite Cel 的 Zlib 数据损坏。", source))?;
                    if result != Status::StreamEnd
                        || self.decompressor.total_out() != bytes as u64
                        || self.decompressor.total_in() != encoded.len() as u64
                    {
                        return Err(Kind::CorruptInput.error("Aseprite Cel 的 Zlib 解压长度无效。"));
                    }
                    pixels.truncate(bytes);
                    pixels
                };
                CelImage::Pixels {
                    width,
                    height,
                    pixels,
                }
            }
            _ => return Err(Kind::Unsupported.error("Aseprite Cel 类型不受支持。")),
        };
        if !data.0.is_empty() {
            return Err(Kind::CorruptInput.error("Aseprite Cel 块大小与内容不一致。"));
        }
        self.cels.insert(
            (frame, layer),
            Cel {
                left,
                top,
                opacity,
                image,
            },
        );
        Ok(())
    }

    fn read_tags(&mut self, data: &mut Bytes<'_>) -> FileResult<()> {
        let count = data.u16()?;
        data.take(8)?;
        for _ in 0..count {
            let from = usize::from(data.u16()?);
            let to = usize::from(data.u16()?);
            let direction = match data.byte()? {
                0 => AnimationDirection::Forward,
                1 => AnimationDirection::Reverse,
                2 => AnimationDirection::Pingpong,
                _ => return Err(Kind::Unsupported.error("Aseprite 标签含 PixelPen 无法表示的播放方向。")),
            };
            let repeat = data.u16()?;
            data.take(6)?;
            let [r, g, b, _] = data.take(4)?.try_into()?;
            let tag = AnimationTag {
                id: format!("ase-tag-{}", self.tags.len()),
                name: data.string()?,
                from,
                to,
                direction,
                r#loop: repeat != 1,
                color: color_string([r, g, b, 255]),
            };
            if from > to || to >= self.header.frame_count {
                return Err(Kind::CorruptInput.error("Aseprite 标签包含无效的帧区间。"));
            }
            if repeat > 1 {
                self.tag_plays.insert(tag.id.clone(), repeat);
            }
            self.tags.push(tag);
        }
        Ok(())
    }

    fn into_project(mut self, name: String) -> FileResult<Decoded> {
        let mut project = make_project(
            name,
            self.header.width,
            self.header.height,
            std::mem::take(&mut self.layers),
        );
        project.manifest.tags = std::mem::take(&mut self.tags);
        project.manifest.metadata.tag_plays = std::mem::take(&mut self.tag_plays);
        project.manifest.frames = self
            .durations
            .iter()
            .copied()
            .enumerate()
            .map(|(i, delay)| next_frame(i, delay))
            .collect();
        let canvas_len = project.manifest.cel_byte_len();
        let mut shared = HashMap::new();
        let mut coverage = Coverage::new();
        let mut clipped_frames = BTreeMap::<usize, Vec<usize>>::new();
        for (&(frame, layer), cel) in &self.cels {
            crate::project_io::checkpoint()?;
            let layer_info = project
                .manifest
                .layers
                .get(layer)
                .filter(|layer| layer.kind == LayerKind::Raster)
                .ok_or_else(|| Kind::CorruptInput.error("Aseprite Cel 引用了不存在的普通图层。"))?;
            let source_frame = self.image_source(frame, layer)?;
            let palette = if self.header.pixel_bytes == 1 {
                self.frame_palette[frame]
            } else {
                0
            };
            if self.clips_pixels(cel, (source_frame, layer), palette, &mut coverage)? {
                clipped_frames.entry(layer).or_default().push(frame);
            }
            let key = (source_frame, layer, cel.left, cel.top, cel.opacity, palette);
            let cel_id = if let Some(id) = shared.get(&key) {
                String::clone(id)
            } else {
                if project.cel_store.len() >= MAX_UNIQUE_CEL_PIXELS / (canvas_len / 4) {
                    return Err(Kind::Limit.error("Aseprite 展开后的画布总像素数超出上限。"));
                }
                let mut canvas = vec![0; canvas_len];
                self.blit(&mut canvas, cel, (source_frame, layer), palette)?;
                let id = format!("ase-cel-{frame}-{layer}");
                project.cel_store.insert(id.clone(), canvas);
                shared.insert(key, id.clone());
                id
            };
            project.manifest.frames[frame]
                .cels
                .insert(layer_info.id.clone(), cel_id);
        }
        if self.has_palette {
            // Keep authored slot order. Indexed palette updates are already resolved into each RGBA Cel.
            let first = if self.header.pixel_bytes == 1 {
                self.frame_palette[0]
            } else {
                0
            };
            project.manifest.palette = self.palettes[first]
                .iter()
                .copied()
                .map(color_string)
                .collect();
        }
        import_slices(&mut project, &self.slices);
        project.manifest.validated_buffers().map_err(|msg| Kind::CorruptInput.error(msg))?;
        Ok(Decoded { project, clipped_frames })
    }

    fn image_source(&self, mut frame: usize, layer: usize) -> FileResult<usize> {
        for _ in 0..MAX_FRAMES {
            match self.cels.get(&(frame, layer)).map(|cel| &cel.image) {
                Some(CelImage::Pixels { .. }) => return Ok(frame),
                Some(CelImage::Linked(next)) => frame = *next,
                None => return Err(Kind::CorruptInput.error("Aseprite Linked Cel 引用了不存在的图像帧。")),
            }
        }
        Err(Kind::CorruptInput.error("Aseprite Linked Cel 存在循环引用。"))
    }

    fn indexed_color(&self, index: u8, palette: usize, layer: usize) -> FileResult<[u8; 4]> {
        let mut pixel = *self.palettes[palette].get(usize::from(index))
            .ok_or_else(|| Kind::CorruptInput.error("Aseprite Cel 使用了越界的调色板索引。"))?;
        if index == self.header.transparent && !self.backgrounds[layer] {
            pixel[3] = 0;
        }
        Ok(pixel)
    }

    fn clips_pixels(&self, cel: &Cel, source: CelKey, palette: usize, cache: &mut Coverage) -> FileResult<bool> {
        let CelImage::Pixels { width, height, pixels } = &self.cels[&source].image else {
            return Err(Kind::CorruptInput.error("Aseprite Linked Cel 缺少图像。"));
        };
        let (x, y) = (i32::from(cel.left), i32::from(cel.top));
        let (w, h) = (self.header.width as i32, self.header.height as i32);
        if cel.opacity == 0 || (x >= 0 && y >= 0 && x + i32::from(*width) <= w && y + i32::from(*height) <= h) {
            return Ok(false);
        }
        let bytes = self.header.pixel_bytes;
        let groups = cache.entry(source).or_insert_with(|| {
            let mut bounds = [None; 256];
            for (row, line) in pixels.chunks_exact(usize::from(*width) * bytes).enumerate() {
                for (column, pixel) in line.chunks_exact(bytes).enumerate() {
                    let (left, top) = (column as u16, row as u16);
                    let group = usize::from(pixel[bytes - 1]);
                    let b = bounds[group].get_or_insert(Bounds { left, top, right: left, bottom: top });
                    b.left = b.left.min(left);
                    b.right = b.right.max(left);
                    b.bottom = top;
                }
            }
            bounds.into_iter().enumerate().filter_map(|(i, b)| b.map(|b| (i as u8, b))).collect()
        });
        for &(value, b) in groups.iter() {
            let alpha = if bytes == 1 { self.indexed_color(value, palette, source.1)?[3] } else { value };
            if effective_alpha(alpha, cel.opacity) > 0
                && (x + i32::from(b.left) < 0 || y + i32::from(b.top) < 0
                    || x + i32::from(b.right) >= w || y + i32::from(b.bottom) >= h)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn blit(
        &self,
        canvas: &mut [u8],
        placement: &Cel,
        source: CelKey,
        palette: usize,
    ) -> FileResult<()> {
        let CelImage::Pixels {
            width,
            height,
            pixels,
        } = &self.cels[&source].image
        else {
            return Err(Kind::CorruptInput.error("Aseprite Linked Cel 缺少图像。"));
        };
        let src_w = usize::from(*width);
        let canvas_w = self.header.width as usize;
        let canvas_h = self.header.height as i32;
        let (left, top) = (i32::from(placement.left), i32::from(placement.top));
        let start_x = 0.max(-left);
        let end_x = i32::from(*width).min(self.header.width as i32 - left);
        if start_x >= end_x {
            return Ok(());
        }
        let start_y = 0.max(-top);
        let end_y = i32::from(*height).min(canvas_h - top);
        if start_y >= end_y {
            return Ok(());
        }
        let span = (end_x - start_x) as usize;
        let src_x0 = start_x as usize;
        let dst_x0 = (left + start_x) as usize;
        let opacity = placement.opacity;
        match self.header.pixel_bytes {
            4 => {
                if opacity == 255 {
                    let row_bytes = span * 4;
                    for y in start_y..end_y {
                        let from = (y as usize * src_w + src_x0) * 4;
                        let to = ((top + y) as usize * canvas_w + dst_x0) * 4;
                        canvas[to..to + row_bytes]
                            .copy_from_slice(&pixels[from..from + row_bytes]);
                    }
                } else {
                    for y in start_y..end_y {
                        let from = (y as usize * src_w + src_x0) * 4;
                        let to = ((top + y) as usize * canvas_w + dst_x0) * 4;
                        let src_row = &pixels[from..from + span * 4];
                        let dst_row = &mut canvas[to..to + span * 4];
                        for (src_px, dst_px) in
                            src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4))
                        {
                            dst_px[0] = src_px[0];
                            dst_px[1] = src_px[1];
                            dst_px[2] = src_px[2];
                            dst_px[3] = effective_alpha(src_px[3], opacity);
                        }
                    }
                }
            }
            1 => {
                let pal = &self.palettes[palette];
                let transparent = self.header.transparent;
                let bg = self.backgrounds[source.1];
                let mut lut = [None::<[u8; 4]>; 256];
                for (i, &rgba) in pal.iter().enumerate().take(256) {
                    let mut p = rgba;
                    if i as u8 == transparent && !bg {
                        p[3] = 0;
                    }
                    if opacity != 255 {
                        p[3] = effective_alpha(p[3], opacity);
                    }
                    lut[i] = Some(p);
                }
                for y in start_y..end_y {
                    let from = y as usize * src_w + src_x0;
                    let to = ((top + y) as usize * canvas_w + dst_x0) * 4;
                    let src_row = &pixels[from..from + span];
                    let dst_row = &mut canvas[to..to + span * 4];
                    for (&idx, dst_px) in src_row.iter().zip(dst_row.chunks_exact_mut(4)) {
                        let pixel = lut[usize::from(idx)].ok_or_else(|| {
                            Kind::CorruptInput.error("Aseprite Cel 使用了越界的调色板索引。")
                        })?;
                        dst_px.copy_from_slice(&pixel);
                    }
                }
            }
            _ => {
                for y in start_y..end_y {
                    let from = (y as usize * src_w + src_x0) * 2;
                    let to = ((top + y) as usize * canvas_w + dst_x0) * 4;
                    let src_row = &pixels[from..from + span * 2];
                    let dst_row = &mut canvas[to..to + span * 4];
                    for (src_px, dst_px) in
                        src_row.chunks_exact(2).zip(dst_row.chunks_exact_mut(4))
                    {
                        let g = src_px[0];
                        let a = if opacity == 255 {
                            src_px[1]
                        } else {
                            effective_alpha(src_px[1], opacity)
                        };
                        dst_px.copy_from_slice(&[g, g, g, a]);
                    }
                }
            }
        }
        Ok(())
    }
}

fn blend_mode(value: u16) -> FileResult<BlendMode> {
    use BlendMode::*;
    Ok(match value {
        0 => Normal,
        1 => Multiply,
        2 => Screen,
        3 => Overlay,
        4 => Darken,
        5 => Lighten,
        6 => ColorDodge,
        7 => ColorBurn,
        9 => SoftLight,
        14 => Color,
        15 => Luminosity,
        16 => Add,
        _ => return Err(Kind::Unsupported.error(format!("Aseprite 混合模式 {value} 在 PixelPen 中没有等价模式。"))),
    })
}

fn read_palette(data: &mut Bytes<'_>, palette: &mut Palette, indexed: bool) -> FileResult<()> {
    let size = data.u32()? as usize;
    let start = data.u32()? as usize;
    let end = data.u32()? as usize;
    data.take(8)?;
    if start > end || end >= size || size > if indexed { 256 } else { MAX_PALETTE_COLORS } {
        return Err(Kind::CorruptInput.error("Aseprite 调色板索引区间无效。"));
    }
    palette.resize(size, [0, 0, 0, 255]);
    for pixel in &mut palette[start..=end] {
        let flags = data.u16()?;
        *pixel = data.take(4)?.try_into()?;
        if flags & 1 != 0 {
            data.string()?;
        }
    }
    Ok(())
}

fn read_legacy_palette(
    data: &mut Bytes<'_>,
    palette: &mut Palette,
    six_bit: bool,
) -> FileResult<()> {
    let packets = data.u16()?;
    palette.resize(256, [0, 0, 0, 255]);
    let mut start = 0;
    for _ in 0..packets {
        start += usize::from(data.byte()?);
        let count = match data.byte()? {
            0 => 256,
            n => usize::from(n),
        };
        let end = start + count;
        for pixel in palette
            .get_mut(start..end)
            .ok_or_else(|| Kind::CorruptInput.error("Aseprite 旧调色板索引越界。"))?
        {
            let src = data.take(3)?;
            for (dest, &channel) in pixel[..3].iter_mut().zip(src) {
                if six_bit && channel > 63 {
                    return Err(Kind::CorruptInput.error("Aseprite 旧调色板色值超出 6 位范围。"));
                }
                *dest = if six_bit {
                    (channel << 2) | (channel >> 4)
                } else {
                    channel
                };
            }
            pixel[3] = 255;
        }
        start = end;
    }
    Ok(())
}

struct Slice {
    name: String,
    keys: Vec<SliceKey>,
}

struct SliceKey {
    frame: usize,
    rect: Rect,
    center: Option<Rect>,
    pivot: Option<Pivot>,
}

fn read_rect(data: &mut Bytes<'_>) -> FileResult<Rect> {
    Ok(Rect {
        x: f64::from(data.i32()?),
        y: f64::from(data.i32()?),
        w: f64::from(data.u32()?),
        h: f64::from(data.u32()?),
    })
}

fn read_slice(data: &mut Bytes<'_>, frames: usize) -> FileResult<Slice> {
    let count = data.u32()? as usize;
    let flags = data.u32()?;
    data.take(4)?;
    let name = data.string()?;
    if count > frames || count > data.0.len() / 20 {
        return Err(Kind::CorruptInput.error("Aseprite 切片关键帧数量无效。"));
    }
    let mut keys: Vec<SliceKey> = Vec::with_capacity(count);
    for _ in 0..count {
        let frame = data.u32()? as usize;
        if frame >= frames || keys.last().is_some_and(|key| key.frame >= frame) {
            return Err(Kind::CorruptInput.error("Aseprite 切片关键帧区间无效或顺序有误。"));
        }
        let rect = read_rect(data)?;
        let center = (flags & 1 != 0).then(|| read_rect(data)).transpose()?;
        let pivot = if flags & 2 != 0 {
            Some(Pivot {
                x: rect.x + f64::from(data.i32()?),
                y: rect.y + f64::from(data.i32()?),
                normalized: false,
            })
        } else {
            None
        };
        keys.push(SliceKey {
            frame,
            rect,
            center,
            pivot,
        });
    }
    Ok(Slice { name, keys })
}

fn import_slices(project: &mut Project, slices: &[Slice]) {
    let manifest = &mut project.manifest;
    let first_pivot = slices.iter().find(|slice| {
        slice
            .keys
            .iter()
            .any(|key| visible_slice(key) && key.pivot.is_some())
    });
    for (index, slice) in slices.iter().enumerate() {
        for (i, key) in slice.keys.iter().enumerate() {
            if !visible_slice(key) {
                continue;
            }
            let end = slice
                .keys
                .get(i + 1)
                .map_or(manifest.frames.len(), |key| key.frame);
            let mut props = BTreeMap::from([("asepriteSlice".into(), json!(true))]);
            props.insert("asepriteSliceId".into(), json!(format!("ase-slice-{index}")));
            if let Some(center) = key.center {
                props.insert("center".into(), json!(center));
                let (x, y) = (key.rect.x + center.x, key.rect.y + center.y);
                if manifest.metadata.slice9.is_none()
                    && x >= 0.0
                    && y >= 0.0
                    && x + center.w <= f64::from(manifest.width)
                    && y + center.h <= f64::from(manifest.height)
                {
                    manifest.metadata.slice9 = Some(Slice9 {
                        l: x as u32,
                        t: y as u32,
                        r: manifest.width - (x + center.w) as u32,
                        b: manifest.height - (y + center.h) as u32,
                    });
                }
            }
            if let Some(pivot) = key.pivot {
                props.insert(
                    "pivot".into(),
                    json!({"x": pivot.x - key.rect.x, "y": pivot.y - key.rect.y}),
                );
                if first_pivot.is_some_and(|first| std::ptr::eq(first, slice)) {
                    if key.frame == 0 {
                        manifest.metadata.pivot = pivot;
                    } else {
                        for frame in key.frame..end {
                            manifest.metadata.frame_pivots.insert(frame, pivot);
                        }
                    }
                }
            }
            // Retain additional named and animated slices alongside the document-level 9-slice.
            manifest.metadata.boxes.push(MetadataBox {
                id: format!("ase-slice-{index}-{i}"),
                kind: BoxKind::Trigger,
                name: slice.name.clone(),
                rect: key.rect,
                from_frame: key.frame,
                to_frame: end - 1,
                props,
            });
        }
    }
}

fn visible_slice(key: &SliceKey) -> bool {
    key.rect.w > 0.0 && key.rect.h > 0.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    fn chunk(kind: u16, bytes: Vec<u8>) -> Vec<u8> {
        [
            (bytes.len() as u32 + 6).to_le_bytes().to_vec(),
            kind.to_le_bytes().to_vec(),
            bytes,
        ]
        .concat()
    }

    fn frame(delay: u16, chunks: Vec<Vec<u8>>) -> Vec<u8> {
        let mut result = vec![0; 16];
        result[4..6].copy_from_slice(&0xf1fau16.to_le_bytes());
        result[6..8].copy_from_slice(&(chunks.len() as u16).to_le_bytes());
        result[8..10].copy_from_slice(&delay.to_le_bytes());
        result.extend(chunks.into_iter().flatten());
        let length = result.len() as u32;
        result[..4].copy_from_slice(&length.to_le_bytes());
        result
    }

    fn string(output: &mut Vec<u8>, value: &str) {
        output.extend((value.len() as u16).to_le_bytes());
        output.extend(value.as_bytes());
    }

    fn layer(kind: u16, depth: u16, name: &str) -> Vec<u8> {
        let mode = if depth == 0 { 0 } else { 1 };
        let mut bytes: Vec<_> = [3u16, kind, depth, 0, 0, mode]
            .into_iter()
            .flat_map(u16::to_le_bytes)
            .collect();
        bytes.extend([255, 0, 0, 0]);
        string(&mut bytes, name);
        chunk(0x2004, bytes)
    }

    fn cel(kind: u16, payload: &[u8]) -> Vec<u8> {
        let mut bytes = vec![1, 0, 1, 0, 0, 0, 255];
        bytes.extend(kind.to_le_bytes());
        bytes.extend([0; 7]);
        if kind != 1 {
            bytes.extend([2, 0, 1, 0]);
        }
        bytes.extend(payload);
        chunk(0x2005, bytes)
    }

    fn file(depth: u16, frames: Vec<Vec<u8>>) -> Vec<u8> {
        let mut output = vec![0; 128];
        output[4..6].copy_from_slice(&0xa5e0u16.to_le_bytes());
        output[6..8].copy_from_slice(&(frames.len() as u16).to_le_bytes());
        output[8..10].copy_from_slice(&3u16.to_le_bytes());
        output[10..12].copy_from_slice(&2u16.to_le_bytes());
        output[12..14].copy_from_slice(&depth.to_le_bytes());
        output[14] = 3;
        output.extend(frames.into_iter().flatten());
        let size = output.len() as u32;
        output[..4].copy_from_slice(&size.to_le_bytes());
        output
    }

    #[test]
    fn clipping_reports_each_layer_and_link_without_trimming_the_source_file() {
        fn place(mut data: Vec<u8>, layer: u16, left: i16, top: i16) -> Vec<u8> {
            data[6..8].copy_from_slice(&layer.to_le_bytes());
            data[8..10].copy_from_slice(&left.to_le_bytes());
            data[10..12].copy_from_slice(&top.to_le_bytes());
            data
        }
        let rgba = cel(0, &[1, 2, 3, 1, 4, 5, 6, 255]);
        let linked = cel(1, &[0, 0]);
        let data = file(32, vec![
            frame(40, vec![layer(0, 0, "雪"), layer(0, 0, "山"),
                place(rgba.clone(), 0, -1, 0), place(rgba, 1, 2, 1)]),
            frame(80, vec![place(linked.clone(), 0, -1, 0), place(linked.clone(), 1, 0, 0)]),
            frame(90, vec![place(linked.clone(), 0, 0, -1), place(linked, 1, 0, 2)]),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("scroll.aseprite");
        std::fs::write(&path, &data).unwrap();
        let decoded = import_for_review(&path).unwrap();
        assert_eq!(decoded.clipped_frames, BTreeMap::from([(0, vec![0, 1, 2]), (1, vec![0, 2])]));
        let project = decoded.project;
        assert_eq!(&project.cel_store["ase-cel-0-0"][..4], &[4, 5, 6, 255]);
        assert_eq!(project.manifest.frames[1].duration_ms, 80);
        assert_eq!(project.manifest.frames[1].cels["ase-layer-0"], "ase-cel-0-0");
        let packet = crate::project_io::encode_packet(&project, None, None, decoded.clipped_frames).unwrap();
        let end = 8 + u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
        let header: serde_json::Value = serde_json::from_slice(&packet[8..end]).unwrap();
        assert_eq!(header["clippedFrames"], json!({"0":[0,1,2],"1":[0,2]}));
        assert!(header["manifest"].get("clippedFrames").is_none());
        assert_eq!(import(&path).unwrap_err().code(), "CONFLICT");
        assert_eq!(std::fs::read(path).unwrap(), data);
    }

    #[test]
    fn clipping_respects_transparency_opacity_and_per_frame_indexed_palettes() {
        for (depth, pixels, opacity, visible) in [
            (32, vec![8, 9, 1, 0, 0, 0, 0, 255], 255, false),
            (16, vec![5, 0, 45, 255], 255, false),
            (16, vec![5, 1, 45, 255], 255, true),
            (16, vec![5, 255, 45, 255], 0, false),
            (8, vec![0, 1], 255, false),
        ] {
            let mut pixels = cel(0, &pixels);
            pixels[8..10].copy_from_slice(&(-1i16).to_le_bytes());
            pixels[12] = opacity;
            let bytes = file(depth, vec![frame(40, vec![layer(1, 0, "group"), layer(0, 1, "ink"), pixels])]);
            let result = decode(&bytes, "fixture".into()).unwrap();
            assert_eq!(!result.clipped_frames.is_empty(), visible);
        }
        let palette = |alpha| {
            let mut bytes: Vec<u8> = [2u32, 1, 1].into_iter().flat_map(u32::to_le_bytes).collect();
            bytes.extend([0; 8]);
            bytes.extend([0, 0, 20, 30, 40, alpha]);
            chunk(0x2019, bytes)
        };
        let mut original = cel(0, &[1, 0]);
        let mut link = cel(1, &[0, 0]);
        for data in [&mut original, &mut link] {
            data[8..10].copy_from_slice(&(-1i16).to_le_bytes());
        }
        let bytes = file(8, vec![
            frame(30, vec![layer(1, 0, "group"), layer(0, 1, "ink"), original, palette(0)]),
            frame(60, vec![link, palette(128)]),
        ]);
        let result = decode(&bytes, "fixture".into()).unwrap();
        assert_eq!(result.clipped_frames, BTreeMap::from([(1, vec![1])]));
    }

    #[test]
    fn compressed_linked_group_tags_palette_and_slice_round_trip() {
        let mut palette: Vec<u8> = [2u32, 0, 1]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        palette.extend([0; 8]);
        palette.extend([0, 0, 0, 0, 0, 0, 0, 0, 60, 70, 80, 128]);
        let mut tag = vec![1, 0];
        tag.extend([0; 8]);
        tag.extend([0, 0, 1, 0, 2, 1, 0]);
        tag.extend([0; 6]);
        tag.extend([10, 20, 30, 0]);
        string(&mut tag, "Turn");
        let mut slice: Vec<_> = [1u32, 3, 0]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        string(&mut slice, "Badge");
        slice.extend(
            [0u32, 0, 0, 3, 2, 1, 0, 1, 1, 2, 1]
                .into_iter()
                .flat_map(u32::to_le_bytes),
        );
        let mut zlib = ZlibEncoder::new(Vec::new(), Compression::fast());
        zlib.write_all(&[1, 0]).unwrap();
        let bytes = file(
            8,
            vec![
                frame(
                    47,
                    vec![
                        layer(1, 0, "Group"),
                        layer(0, 1, "Pixels"),
                        cel(2, &zlib.finish().unwrap()),
                        chunk(0x2018, tag),
                        chunk(0x2019, palette),
                        chunk(0x2022, slice),
                    ],
                ),
                frame(93, vec![cel(1, &[0, 0])]),
            ],
        );
        let project = decode(&bytes, "fixture".into()).unwrap().project;
        assert_eq!(project.manifest.version, crate::schema::PROJECT_VERSION);
        assert_eq!(
            project.manifest.layers[1].parent_id.as_deref(),
            Some("ase-layer-0")
        );
        assert_eq!(project.manifest.layers[1].blend_mode, BlendMode::Multiply);
        let [first, second] = project.manifest.frames.as_slice() else {
            panic!("fixture has two frames")
        };
        assert_eq!((first.duration_ms, second.duration_ms), (47, 93));
        assert_eq!(first.cels, second.cels);
        assert_eq!(
            &project.cel_store[&first.cels["ase-layer-1"]][..12],
            &[0, 0, 0, 0, 60, 70, 80, 128, 0, 0, 0, 0]
        );
        assert_eq!(project.manifest.palette, ["#00000000", "#3c465080"]);
        assert_eq!(
            project.manifest.tags[0].direction,
            AnimationDirection::Pingpong
        );
        assert_eq!(project.manifest.tags[0].color, "#0a141e");
        assert!(!project.manifest.tags[0].r#loop);
        assert_eq!(
            project.manifest.metadata.pivot,
            Pivot {
                x: 2.0,
                y: 1.0,
                normalized: false
            }
        );
        assert_eq!(
            project.manifest.metadata.slice9,
            Some(Slice9 {
                l: 1,
                r: 1,
                t: 0,
                b: 1
            })
        );
        for length in 0..bytes.len() {
            assert!(decode(&bytes[..length], "truncated".into()).is_err());
        }
    }

    #[test]
    fn grayscale_rgba_and_legacy_palette_keep_pixel_values() {
        let cases = [
            (16, vec![63, 129, 2, 255], vec![], [63, 63, 63, 129]),
            (32, vec![4, 3, 2, 1, 9, 8, 7, 6], vec![], [4, 3, 2, 1]),
            (
                8,
                vec![1, 0],
                vec![chunk(0x0004, vec![1, 0, 0, 2, 0, 0, 0, 3, 4, 5])],
                [3, 4, 5, 255],
            ),
        ];
        for (depth, source, mut chunks, expected) in cases {
            chunks.extend([layer(1, 0, "Group"), layer(0, 1, "Layer"), cel(0, &source)]);
            let asset = decode(&file(depth, vec![frame(25, chunks)]), "fixture".into()).unwrap().project;
            assert_eq!(&asset.cel_store["ase-cel-0-1"][4..8], &expected);
        }
    }
}
