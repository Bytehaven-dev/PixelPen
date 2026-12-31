use crate::project_io::{FileResult, Kind};
use std::{
    collections::{BTreeSet, HashMap},
    fmt::Write,
    ops::Range,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{Rgba, RgbaImage};

use crate::atlas::{indexed_tiles_layout, pack_indexed_tiles, scaled_size, Size, TileSheet};
use crate::schema::{
    AutoTileMode, ExportProfile, ExportTarget, Frame, Layer, LayerKind, Project, TileCollision,
    TileEntry, Tileset, TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK, TILE_ROT_90,
};
use crate::sync::ExportBatch;

use super::{
    godot::{quoted, resource_path},
    ldtk, media,
    tiled::{validate_tile_grid, validate_tile_grid_dims, write_wang, xml_attribute as xml, PEERS},
    under_layer,
};

const TILED_H: u32 = 0x8000_0000;
const TILED_V: u32 = 0x4000_0000;
const TILED_D: u32 = 0x2000_0000;

pub fn tiled_gid(gid: u32, tile: u32) -> u32 {
    if gid == 0 {
        return 0;
    }
    let (h, v, swap) = export_transform(tile);
    gid | u32::from(h) * TILED_H | u32::from(v) * TILED_V | u32::from(swap) * TILED_D
}

fn godot_alternative(tile: u32) -> u16 {
    let (h, v, swap) = export_transform(tile);
    (u16::from(h) << 12) | (u16::from(v) << 13) | (u16::from(swap) << 14)
}

fn export_transform(tile: u32) -> (bool, bool, bool) {
    let h = tile & TILE_FLIP_H != 0;
    let v = tile & TILE_FLIP_V != 0;
    if tile & TILE_ROT_90 != 0 {
        (!v, h, true)
    } else {
        (h, v, false)
    }
}

#[derive(Clone, Copy)]
pub(super) struct MapTile<'a> {
    pub entry: &'a TileEntry,
    baked: u32,
    clip: Size,
}

impl MapTile<'_> {
    // Directions run clockwise from north. Mirror in source space, then rotate,
    // matching sample_tile. Blob16 only stores the four cardinal directions.
    pub(super) fn terrain(&self, mode: AutoTileMode) -> Option<u8> {
        let mask = self.entry.terrain_mask?;
        let count = if mode == AutoTileMode::Blob16 { 4 } else { 8 };
        let mut result = 0;
        for bit in 0..count {
            if mask & (1 << bit) == 0 { continue; }
            let mut dest = bit;
            if self.baked & TILE_FLIP_H != 0 { dest = (count - dest) % count; }
            if self.baked & TILE_FLIP_V != 0 { dest = (count + count / 2 - dest) % count; }
            if self.baked & TILE_ROT_90 != 0 { dest = (dest + count / 4) % count; }
            result |= 1 << dest;
        }
        Some(result)
    }

    pub(super) fn baked(&self) -> bool {
        self.baked != 0
    }
}

pub(super) struct MapSet<'a> {
    pub set: &'a Tileset,
    pub tiles: Vec<MapTile<'a>>,
    slots: HashMap<u32, u32>,
    // A single source tile can occur at a full cell and several clipped edges.
    variants: HashMap<(u32, u32, u32), u32>,
    source: Size,
    pub image: String,
    descriptor: String,
}

impl MapSet<'_> {
    fn placement(&self, raw: u32, offset: usize) -> (u32, u32, u32) {
        let (w, h) = (self.set.tile_w, self.set.tile_h);
        let columns = self.source.w.div_ceil(w);
        let x = offset as u32 % columns * w;
        let y = offset as u32 / columns * h;
        (raw, w.min(self.source.w.saturating_sub(x)), h.min(self.source.h.saturating_sub(y)))
    }

    pub fn slot(&self, raw: u32, offset: usize) -> FileResult<(u32, u32)> {
        if !self.variants.is_empty() {
            if let Some(&slot) = self.variants.get(&self.placement(raw, offset)) {
                return Ok((slot, 0));
            }
        }
        let index = raw & TILE_INDEX_MASK;
        Ok((
            *self
                .slots
                .get(&index)
                .ok_or_else(|| Kind::CorruptProject.error(format!("瓦片集缺少索引 {index}。")))?,
            raw,
        ))
    }

    pub fn pixels<P: AsRef<[u8]>, T: AsRef<[u32]>>(
        &self,
        project: &Project<P, T>,
        tile: MapTile<'_>,
    ) -> FileResult<RgbaImage> {
        let (w, h) = (self.set.tile_w, self.set.tile_h);
        let rgba = project
            .tile_pixel_store
            .get(&tile.entry.cel_id)
            .map(AsRef::as_ref)
            .filter(|rgba| rgba.len() == (w * h) as usize * 4)
            .ok_or_else(|| Kind::CorruptProject.error("瓦片像素缓冲缺失或尺寸无效。"))?;
        if tile.baked == 0 {
            return RgbaImage::from_raw(w, h, rgba.to_vec())
                .ok_or_else(|| Kind::CorruptProject.error("瓦片像素尺寸无效。"));
        }
        Ok(RgbaImage::from_fn(w, h, |x, y| {
            if x < tile.clip.w && y < tile.clip.h {
                sample_tile(rgba, w, h, tile.baked, x, y)
            } else {
                Rgba([0; 4])
            }
        }))
    }
}

pub(crate) fn sample_tile(rgba: &[u8], w: u32, h: u32, raw: u32, x: u32, y: u32) -> Rgba<u8> {
    let (x, y) = if raw & TILE_ROT_90 != 0 {
        if x >= h || y >= w {
            return Rgba([0; 4]);
        }
        (y, h - 1 - x)
    } else {
        (x, y)
    };
    let sx = if raw & TILE_FLIP_H != 0 { w - 1 - x } else { x };
    let sy = if raw & TILE_FLIP_V != 0 { h - 1 - y } else { y };
    let offset = (sy * w + sx) as usize * 4;
    rgba.get(offset..offset + 4)
        .and_then(|bytes| bytes.try_into().ok())
        .map_or(Rgba([0; 4]), Rgba)
}

pub(super) enum MapContent<'a> {
    Tile { set: usize, cells: &'a [u32] },
    Raster { id: &'a str, file: String },
}

pub(super) struct MapLayer<'a> {
    pub layer: &'a Layer,
    pub visible: bool,
    pub opacity: f64,
    pub content: MapContent<'a>,
}

pub struct MapExport<'a> {
    pub(super) sets: Vec<MapSet<'a>>,
    pub(super) layers: Vec<MapLayer<'a>>,
    pub(super) source: Size,
    pub(super) scale: u32,
    base: &'a str,
    target: ExportTarget,
    pub(super) primary: String,
}

impl<'a> MapExport<'a> {
    pub fn new<P: AsRef<[u8]>, T: AsRef<[u32]>>(
        project: &'a Project<P, T>,
        profile: &ExportProfile,
        base: &'a str,
        index: usize,
        root: Option<&str>,
    ) -> FileResult<Self> {
        let manifest = &project.manifest;
        let frame = manifest.frames.get(index).ok_or_else(|| Kind::InvalidInput.error("地图导出帧不存在。"))?;
        let layers = ordered_layers(&manifest.layers);
        let mut sets: Vec<MapSet<'_>> = Vec::new();
        let mut map = Vec::new();
        for layer in layers {
            if !root.is_none_or(|root| under_layer(manifest, layer, root)) {
                continue;
            }
            let (visible, opacity) = layer_display(&manifest.layers, layer);
            let content = match layer.kind {
                LayerKind::Tilemap => {
                    let tileset = layer
                        .tileset_id
                        .as_deref()
                        .and_then(|id| manifest.tilesets.iter().find(|set| set.id == id))
                        .ok_or_else(|| Kind::CorruptProject.error("瓦片图层没有可用瓦片集。"))?;
                    let cells = map_cells(project, frame, layer, tileset)?;
                    let set = if let Some(existing) =
                        sets.iter().position(|entry| entry.set.id == tileset.id)
                    {
                        existing
                    } else {
                        let index = sets.len();
                        let suffix = if index == 0 {
                            String::new()
                        } else {
                            format!("_{}", index + 1)
                        };
                        let image = format!("{base}_tileset{suffix}.png");
                        let descriptor = match profile.target {
                            ExportTarget::TiledTmx => format!("{base}{suffix}.tsx"),
                            ExportTarget::GodotTilemap => format!("{base}_tileset{suffix}.tres"),
                            _ => String::new(),
                        };
                        let mut tiles: Vec<_> = tileset
                            .tiles
                            .iter()
                            .map(|entry| MapTile {
                                entry, baked: 0, clip: Size { w: tileset.tile_w, h: tileset.tile_h },
                            })
                            .collect();
                        tiles.sort_by_key(|tile| tile.entry.index);
                        let slots = tiles
                            .iter()
                            .enumerate()
                            .map(|(index, tile)| (tile.entry.index, index as u32))
                            .collect();
                        sets.push(MapSet {
                            set: tileset,
                            tiles,
                            slots,
                            variants: HashMap::new(),
                            source: Size { w: manifest.width, h: manifest.height },
                            image,
                            descriptor,
                        });
                        index
                    };
                    MapContent::Tile { set, cells }
                }
                LayerKind::Raster => {
                    let Some(id) = frame.cels.get(&layer.id) else {
                        continue;
                    };
                    MapContent::Raster {
                        id,
                        file: format!("{base}_layer_{}.png", map.len() + 1),
                    }
                }
                _ => continue,
            };
            map.push(MapLayer {
                layer,
                visible,
                opacity,
                content,
            });
        }
        if sets.is_empty() {
            return Err(Kind::InvalidInput.error("当前导出范围没有瓦片地图图层。"));
        }
        // Raster effects are baked by stage_rasters. A shared tile image cannot
        // encode per-layer or group effects without changing map semantics.
        // Existing blend/opacity opt-ins do not authorize dropping these effects.
        if profile.engine_options.omit_map_effects != Some(true) {
            for node in &manifest.layers {
                if !matches!(node.kind, LayerKind::Tilemap | LayerKind::Group)
                    || !node.live_fx.iter().any(crate::live_fx::is_enabled)
                {
                    continue;
                }
                let affected = map.iter().any(|item| {
                    item.visible && item.opacity > 0.0 && under_layer(manifest, item.layer, &node.id)
                        && match &item.content {
                            MapContent::Raster { .. } => true,
                            MapContent::Tile { cells, .. } => cells.iter().any(|cell| cell & TILE_INDEX_MASK != 0),
                        }
                });
                if affected {
                    return Err(Kind::Unsupported.error(format!(
                        "可编辑地图无法保留「{0}」的实时特效。请关闭特效，或勾选「忽略瓦片层和组的实时特效」。 / Editable maps cannot preserve live effects on “{0}”. Disable the effects or opt in to omitting tile and group effects (--omit-map-effects).",
                        node.name
                    )));
                }
            }
        }
        // Native map layers cannot apply opacity after compositing overlapping
        // siblings. Check all export paths, including automatic and CLI sync.
        if profile.engine_options.allow_map_approximation != Some(true) {
            for node in &manifest.layers {
                let visible = map.iter().filter(|item| item.visible && item.opacity > 0.0
                    && under_layer(manifest, item.layer, &node.id)).take(2).count();
                let isolated_group = node.kind == LayerKind::Group && node.opacity < 100 && visible > 1;
                if visible != 0 && (isolated_group || node.blend_mode != crate::schema::BlendMode::Normal
                    || node.clipping_mask == Some(true)) {
                    return Err(Kind::Unsupported.error(format!(
                        "地图无法精确还原「{0}」的组透明度、混合或剪贴。请调整图层或勾选「允许近似合成」。 / Map export cannot reproduce group opacity, blending or clipping for “{0}”. Adjust layers or enable Allow approximate compositing (--allow-map-approximation).",
                        node.name
                    )));
                }
            }
        }
        for (set_index, set) in sets.iter_mut().enumerate() {
            let ldtk = profile.target == ExportTarget::LdtkJson;
            let (tw, th) = (set.set.tile_w, set.set.tile_h);
            let bake_rotation = tw != th || ldtk;
            let fragment = gcd(tw, th);
            let mut variants = BTreeSet::new();
            for layer in &map {
                if let MapContent::Tile { set: owner, cells } = layer.content {
                    if owner == set_index {
                        for (offset, &raw) in cells.iter().enumerate() {
                            if raw & TILE_INDEX_MASK == 0 { continue; }
                            let (_, w, h) = set.placement(raw, offset);
                            // LDtk already skips whole off-canvas fragments.
                            let clip = (w, h) != (tw, th)
                                && (!ldtk || w % fragment != 0 || h % fragment != 0);
                            if clip || (bake_rotation && raw & TILE_ROT_90 != 0) {
                                variants.insert((raw, w, h));
                            }
                        }
                    }
                }
            }
            for (raw, w, h) in variants {
                let index = raw & TILE_INDEX_MASK;
                let slot = set.slots.get(&index).ok_or_else(|| Kind::CorruptProject.error(format!("瓦片集缺少索引 {index}。")))?;
                let entry = set.tiles[*slot as usize].entry;
                set.variants.insert((raw, w, h), set.tiles.len() as u32);
                set.tiles.push(MapTile { entry, baked: raw, clip: Size { w, h } });
            }
        }
        let primary = match profile.target {
            ExportTarget::TiledTmx => format!("{base}.tmx"),
            ExportTarget::GodotTilemap => format!("{base}_map.tscn"),
            ExportTarget::LdtkJson => format!("{base}.ldtk"),
            _ => return Err(Kind::Unsupported.error("无效的瓦片地图导出目标。")),
        };
        Ok(Self {
            sets,
            layers: map,
            source: Size {
                w: manifest.width,
                h: manifest.height,
            },
            scale: profile.packing_options.scale,
            base,
            target: profile.target,
            primary,
        })
    }

    pub fn files(&self) -> impl Iterator<Item = &str> {
        self.sets
            .iter()
            .flat_map(|set| [set.image.as_str(), set.descriptor.as_str()])
            .filter(|name| !name.is_empty())
            .chain(self.layers.iter().filter_map(|layer| match &layer.content {
                MapContent::Raster { file, .. } => Some(file.as_str()),
                _ => None,
            }))
            .chain(std::iter::once(self.primary.as_str()))
    }

    pub(crate) fn texture_memory(
        &self,
        options: &crate::schema::PackingOptions,
    ) -> FileResult<u64> {
        let mut max = 0;
        for set in &self.sets {
            let mut options = options.clone();
            let mut size = Size {
                w: set.set.tile_w,
                h: set.set.tile_h,
            };
            let mut count = set.tiles.len() as u32;
            if self.target == ExportTarget::LdtkJson {
                options.pot = false;
                options.square = None;
                let grid = gcd(size.w, size.h);
                count = count
                    .checked_mul((size.w / grid) * (size.h / grid))
                    .ok_or_else(|| Kind::Limit.error("LDtk 瓦片数量超出上限。"))?;
                size = Size { w: grid, h: grid };
            }
            max = max.max(crate::atlas::indexed_tiles_bytes(size, count, &options)?);
        }
        if self
            .layers
            .iter()
            .any(|layer| matches!(layer.content, MapContent::Raster { .. }))
        {
            let size = if self.target == ExportTarget::LdtkJson {
                ldtk::RasterGrid::new(self)?.size()
            } else {
                media::frame_size(self.source.w, self.source.h, self.scale)?
            };
            max = max.max(u64::from(size.w) * u64::from(size.h) * 4);
        }
        Ok(max)
    }

    pub(super) fn stage_rasters<P: AsRef<[u8]>, T: AsRef<[u32]>>(
        &self, batch: &mut ExportBatch, project: &Project<P, T>,
    ) -> FileResult<()> {
        for layer in &self.layers {
            let MapContent::Raster { id, ref file } = layer.content else { continue };
            let rgba = project.cel_store.get(id).ok_or_else(|| Kind::CorruptProject.error("地图的栅格图层缺少像素。"))?.as_ref();
            let size = if self.target == ExportTarget::LdtkJson {
                ldtk::RasterGrid::new(self)?.size()
            } else {
                media::frame_size(self.source.w, self.source.h, self.scale)?
            };
            batch.stage(file, Some([size.w, size.h]), |output| {
                let mut image = RgbaImage::from_raw(self.source.w, self.source.h, rgba.to_vec())
                    .ok_or_else(|| Kind::CorruptProject.error("地图的栅格图层像素尺寸无效。"))?;
                if !layer.layer.live_fx.is_empty() {
                    image = crate::live_fx::apply_layer_live_fx(&image, &layer.layer.live_fx);
                }
                let scaled = media::scale(image, self.scale)?;
                if scaled.dimensions() == (size.w, size.h) {
                    return media::write_png(output, &scaled);
                }
                let mut padded = RgbaImage::new(size.w, size.h);
                image::imageops::replace(&mut padded, &scaled, 0, 0);
                media::write_png(output, &padded)
            })?;
        }
        Ok(())
    }

    pub(crate) fn stage<P: AsRef<[u8]>, T: AsRef<[u32]>>(
        &self,
        batch: &mut ExportBatch,
        project: &Project<P, T>,
        profile: &ExportProfile,
    ) -> FileResult<()> {
        if self.target == ExportTarget::LdtkJson {
            return ldtk::stage(self, batch, project, profile);
        }
        if batch.is_preview() {
            let options = &profile.packing_options;
            for set in &self.sets {
                let input_cell = Size {
                    w: set.set.tile_w,
                    h: set.set.tile_h,
                };
                let count = set.tiles.len() as u32;
                let (sheet_size, columns) = indexed_tiles_layout(input_cell, count, options)
                    .map_err(|msg| Kind::Limit.error(msg))?;
                if self.target == ExportTarget::TiledTmx {
                    let cell = scaled_size(input_cell.w, input_cell.h, options.scale)
                        .map_err(|msg| Kind::InvalidInput.error(msg))?;
                    validate_tile_grid_dims(
                        cell,
                        sheet_size,
                        count.max(1),
                        columns,
                        options.extrude,
                        options.padding + options.extrude * 2,
                    )?;
                }
                batch.stage(&set.image, Some([sheet_size.w, sheet_size.h]), |_| Ok(()))?;
                batch.stage(&set.descriptor, None, |_| Ok(()))?;
            }
            self.stage_rasters(batch, project)?;
            return batch.stage(&self.primary, None, |_| Ok(()));
        }
        let mut columns = Vec::with_capacity(self.sets.len());
        for set in &self.sets {
            let sheet = pack_indexed_tiles(
                Size {
                    w: set.set.tile_w,
                    h: set.set.tile_h,
                },
                set.tiles.len() as u32,
                set.tiles
                    .iter()
                    .copied()
                    .map(|tile| set.pixels(project, tile)),
                &profile.packing_options,
            )?;
            if self.target == ExportTarget::TiledTmx {
                validate_tile_grid(&sheet)?;
            }
            batch.png(&set.image, &sheet.sheet)?;
            columns.push(sheet.columns);
            let descriptor = if self.target == ExportTarget::TiledTmx {
                tiled_tileset(set, &sheet, self.scale)
            } else {
                godot_tileset(
                    set,
                    &sheet,
                    profile.engine_options.res_prefix.as_deref(),
                    self.scale,
                )
            };
            batch.bytes(&set.descriptor, &descriptor)?;
        }
        self.stage_rasters(batch, project)?;
        let map = if self.target == ExportTarget::TiledTmx {
            self.tiled_map()?
        } else {
            self.godot_scene(&columns, profile.engine_options.res_prefix.as_deref())?
        };
        batch.bytes(&self.primary, &map)
    }

    fn tiled_map(&self) -> FileResult<Vec<u8>> {
        let (grid_w, grid_h) = self.sets.iter().fold((0, 0), |(w, h), set| {
            (gcd(w, set.set.tile_w), gcd(h, set.set.tile_h))
        });
        let width = self.source.w.div_ceil(grid_w);
        let height = self.source.h.div_ceil(grid_h);
        let sparse = self
            .sets
            .iter()
            .any(|set| (set.set.tile_w, set.set.tile_h) != (grid_w, grid_h));
        let mut output = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<map version=\"1.10\" orientation=\"orthogonal\" renderorder=\"right-down\" width=\"{width}\" height=\"{height}\" tilewidth=\"{}\" tileheight=\"{}\" infinite=\"{}\" nextlayerid=\"{}\" nextobjectid=\"1\">\n",
            grid_w * self.scale, grid_h * self.scale, u8::from(sparse), self.layers.len() + 1,
        );
        let mut first_gids = Vec::with_capacity(self.sets.len());
        let mut first_gid = 1;
        for set in &self.sets {
            writeln!(
                output,
                "  <tileset firstgid=\"{first_gid}\" source=\"{}\"/>",
                xml(&set.descriptor)
            )
            .unwrap();
            first_gids.push(first_gid);
            first_gid += (set.tiles.len() as u32).max(1);
        }
        for (i, layer) in self.layers.iter().enumerate() {
            let id = i + 1;
            let name = xml(&layer.layer.name);
            let visible = u8::from(layer.visible);
            let opacity = layer.opacity;
            match &layer.content {
                MapContent::Raster { file, .. } => {
                    writeln!(output, "  <imagelayer id=\"{id}\" name=\"{name}\" visible=\"{visible}\" opacity=\"{opacity}\"><image source=\"{}\"/></imagelayer>", xml(file)).unwrap();
                }
                MapContent::Tile { set, cells } => {
                    let (tw, th) = (self.sets[*set].set.tile_w, self.sets[*set].set.tile_h);
                    let offset = (th - grid_h) * self.scale;
                    writeln!(output, "  <layer id=\"{id}\" name=\"{name}\" width=\"{width}\" height=\"{height}\" visible=\"{visible}\" opacity=\"{opacity}\" offsety=\"{offset}\">\n    <data encoding=\"csv\">").unwrap();
                    let columns = self.source.w.div_ceil(tw);
                    let encode = |raw, offset| -> FileResult<u32> {
                        if raw & TILE_INDEX_MASK == 0 {
                            return Ok(0);
                        }
                        let (slot, transform) = self.sets[*set].slot(raw, offset)?;
                        Ok(tiled_gid(first_gids[*set] + slot, transform))
                    };
                    if sparse {
                        for (cell, &raw) in cells
                            .iter()
                            .enumerate()
                            .filter(|(_, raw)| **raw & TILE_INDEX_MASK != 0)
                        {
                            let (x, y) = (
                                cell as u32 % columns * (tw / grid_w),
                                cell as u32 / columns * (th / grid_h),
                            );
                            writeln!(output, "      <chunk x=\"{x}\" y=\"{y}\" width=\"1\" height=\"1\">{}</chunk>", encode(raw, cell)?).unwrap();
                        }
                    } else {
                        for row in 0..height {
                            for col in 0..width {
                                let raw = cells
                                    .get((row * width + col) as usize)
                                    .copied()
                                    .unwrap_or(0);
                                let comma = if row == height - 1 && col == width - 1 {
                                    ""
                                } else {
                                    ","
                                };
                                write!(output, "{}{comma}", encode(raw, (row * width + col) as usize)?).unwrap();
                            }
                            output.push('\n');
                        }
                    }
                    output.push_str("    </data>\n  </layer>\n");
                }
            }
        }
        output.push_str("</map>\n");
        Ok(output.into_bytes())
    }

    fn godot_scene(&self, atlas_columns: &[u32], prefix: Option<&str>) -> FileResult<Vec<u8>> {
        let mut scene = String::from("[gd_scene format=3]\n\n");
        for (i, set) in self.sets.iter().enumerate() {
            writeln!(
                scene,
                "[ext_resource type=\"TileSet\" path={} id=\"Set_{i}\"]",
                resource_path(&set.descriptor, prefix)
            )
            .unwrap();
        }
        for (i, layer) in self.layers.iter().enumerate() {
            if let MapContent::Raster { ref file, .. } = layer.content {
                writeln!(
                    scene,
                    "[ext_resource type=\"Texture2D\" path={} id=\"Raster_{i}\"]",
                    resource_path(file, prefix)
                )
                .unwrap();
            }
        }
        writeln!(
            scene,
            "\n[node name={} type=\"Node2D\"]\ntexture_filter = 1",
            godot_node_name(self.base, 0)
        )
        .unwrap();
        for (i, layer) in self.layers.iter().enumerate() {
            let name = godot_node_name(&layer.layer.name, i + 1);
            let kind = match layer.content {
                MapContent::Tile { .. } => "TileMapLayer",
                MapContent::Raster { .. } => "Sprite2D",
            };
            writeln!(scene, "\n[node name={name} type=\"{kind}\" parent=\".\"]").unwrap();
            if !layer.visible {
                scene.push_str("visible = false\n");
            }
            if layer.opacity < 1.0 {
                writeln!(scene, "modulate = Color(1, 1, 1, {})", layer.opacity).unwrap();
            }
            match layer.content {
                MapContent::Raster { .. } => writeln!(
                    scene,
                    "centered = false\ntexture = ExtResource(\"Raster_{i}\")"
                )
                .unwrap(),
                MapContent::Tile { set, cells } => {
                    writeln!(scene, "tile_set = ExtResource(\"Set_{set}\")").unwrap();
                    let data = godot_cells(
                        self.source.w.div_ceil(self.sets[set].set.tile_w),
                        cells,
                        &self.sets[set],
                        atlas_columns[set],
                    )?;
                    if !data.is_empty() {
                        writeln!(
                            scene,
                            "tile_map_data = PackedByteArray(\"{}\")",
                            STANDARD.encode(data)
                        )
                        .unwrap();
                    }
                }
            }
        }
        Ok(scene.into_bytes())
    }
}

fn map_cells<'a, P, T: AsRef<[u32]>>(
    project: &'a Project<P, T>,
    frame: &Frame,
    layer: &Layer,
    set: &Tileset,
) -> FileResult<&'a [u32]> {
    let Some(id) = frame.cels.get(&layer.id) else {
        return Ok(&[]);
    };
    let cells = project
        .tilemap_store
        .get(id)
        .map(AsRef::as_ref)
        .ok_or_else(|| Kind::CorruptProject.error("瓦片图层缺少索引缓冲。"))?;
    let layout =
        project.manifest.width.div_ceil(set.tile_w) * project.manifest.height.div_ceil(set.tile_h);
    if cells.len() != layout as usize {
        return Err(Kind::CorruptProject.error("瓦片地图索引缓冲尺寸与画布不符。"));
    }
    Ok(cells)
}

pub(crate) fn ordered_layers(layers: &[Layer]) -> Vec<&Layer> {
    fn visit<'a>(parent: Option<&str>, layers: &'a [Layer], output: &mut Vec<&'a Layer>) {
        for layer in layers
            .iter()
            .filter(|layer| layer.parent_id.as_deref() == parent)
        {
            if layer.kind == LayerKind::Group {
                visit(Some(&layer.id), layers, output);
            } else {
                output.push(layer);
            }
        }
    }
    let mut output = Vec::new();
    visit(None, layers, &mut output);
    output
}

pub(crate) fn layer_display<'a>(layers: &'a [Layer], mut layer: &'a Layer) -> (bool, f64) {
    let (mut visible, mut opacity) = (layer.visible, f64::from(layer.opacity) / 100.0);
    while let Some(parent) = layer
        .parent_id
        .as_ref()
        .and_then(|id| layers.iter().find(|parent| &parent.id == id))
    {
        visible &= parent.visible;
        if parent.group_mode == Some(crate::schema::GroupMode::Slot) {
            visible &= layers
                .iter()
                .rfind(|item| item.parent_id.as_deref() == Some(parent.id.as_str()) && item.visible)
                .is_some_and(|item| item.id == layer.id);
        }
        opacity *= f64::from(parent.opacity) / 100.0;
        layer = parent;
    }
    (visible, opacity)
}

pub(crate) fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

fn godot_node_name(name: &str, index: usize) -> String {
    let name: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, ':' | '.' | '@' | '/' | '%' | '"') {
                '_'
            } else {
                c
            }
        })
        .collect();
    quoted(&format!(
        "{}_{}",
        if name.is_empty() { "Layer" } else { &name },
        index
    ))
}

fn godot_cells(
    columns: u32,
    cells: &[u32],
    set: &MapSet<'_>,
    atlas_cols: u32,
) -> FileResult<Vec<u8>> {
    let mut bytes = Vec::new();
    for (i, &cell) in cells
        .iter()
        .enumerate()
        .filter(|(_, cell)| **cell & TILE_INDEX_MASK != 0)
    {
        if bytes.is_empty() {
            bytes.extend(0u16.to_le_bytes());
        }
        let (slot, flags) = set.slot(cell, i)?;
        let x = i as u32 % columns;
        let y = i as u32 / columns;
        for word in [
            x as u16,
            y as u16,
            0,
            (slot % atlas_cols) as u16,
            (slot / atlas_cols) as u16,
            godot_alternative(flags),
        ] {
            bytes.extend(word.to_le_bytes());
        }
    }
    Ok(bytes)
}

fn tiled_tileset(set: &MapSet<'_>, sheet: &TileSheet, scale: u32) -> Vec<u8> {
    let Size { w, h } = sheet.cell;
    let mut output = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<tileset version=\"1.10\" name=\"{}\" tilewidth=\"{w}\" tileheight=\"{h}\" spacing=\"{}\" margin=\"{}\" tilecount=\"{}\" columns=\"{}\">\n  <image source=\"{}\" width=\"{}\" height=\"{}\"/>\n",
        xml(&set.set.name), sheet.spacing, sheet.margin, sheet.count, sheet.columns, xml(&set.image), sheet.sheet.width(), sheet.sheet.height(),
    );
    for (slot, tile) in set.tiles.iter().enumerate() {
        let points = collision(set.set, *tile);
        if points.is_empty() && tile.entry.props.is_empty() {
            continue;
        }
        writeln!(output, "  <tile id=\"{slot}\">").unwrap();
        if !tile.entry.props.is_empty() {
            output.push_str("    <properties>\n");
            for (key, value) in &tile.entry.props {
                let name = xml(key);
                let (kind, value) = match value {
                    serde_json::Value::Bool(value) => ("bool", value.to_string()),
                    serde_json::Value::Number(number)
                        if number.as_i64().is_some_and(|n| i32::try_from(n).is_ok()) =>
                    {
                        ("int", number.to_string())
                    }
                    serde_json::Value::Number(number) if number.is_f64() => {
                        ("float", number.to_string())
                    }
                    serde_json::Value::String(value) => ("string", value.clone()),
                    value => ("string", value.to_string()),
                };
                writeln!(
                    output,
                    "      <property name=\"{name}\" type=\"{kind}\" value=\"{}\"/>",
                    xml(&value)
                )
                .unwrap();
            }
            output.push_str("    </properties>\n");
        }
        if !points.is_empty() {
            let points = points
                .iter()
                .map(|&(x, y)| format!("{},{}", x * f64::from(scale), y * f64::from(scale)))
                .collect::<Vec<_>>()
                .join(" ");
            writeln!(output, "    <objectgroup><object id=\"1\" x=\"0\" y=\"0\"><polygon points=\"{points}\"/></object></objectgroup>").unwrap();
        }
        output.push_str("  </tile>\n");
    }
    let mode = set.set.auto_tile_mode;
    if mode != AutoTileMode::None {
        write_wang(&mut output, mode, set.tiles.iter().enumerate().filter_map(|(slot, tile)| {
            let mask = tile.terrain(mode)?;
            let expanded = if mode == AutoTileMode::Blob16 {
                (0..4).fold(0, |bits, i| bits | ((mask >> i) & 1) << (i * 2))
            } else { mask };
            Some((slot, expanded))
        }));
    }
    output.push_str("</tileset>\n");
    output.into_bytes()
}

fn godot_tileset(set: &MapSet<'_>, sheet: &TileSheet, prefix: Option<&str>, scale: u32) -> Vec<u8> {
    let Size { w, h } = sheet.cell;
    let mut output = format!(
        "[gd_resource type=\"TileSet\" format=3]\n\n[ext_resource type=\"Texture2D\" path={} id=\"Tiles\"]\n\n[sub_resource type=\"TileSetAtlasSource\" id=\"Atlas\"]\ntexture = ExtResource(\"Tiles\")\ntexture_region_size = Vector2i({w}, {h})\nmargins = Vector2i({margin}, {margin})\nseparation = Vector2i({spacing}, {spacing})\n",
        resource_path(&set.image, prefix), margin = sheet.margin, spacing = sheet.spacing,
    );
    let mut has_physics = false;
    let mut has_props = false;
    let terrain = set.set.auto_tile_mode;
    for (slot, tile) in set.tiles.iter().enumerate() {
        let (x, y) = (slot as u32 % sheet.columns, slot as u32 / sheet.columns);
        writeln!(output, "{x}:{y}/0 = 0").unwrap();
        if !tile.entry.props.is_empty() {
            has_props = true;
            let props = serde_json::to_string(&tile.entry.props).expect("JSON tile properties");
            writeln!(output, "{x}:{y}/0/custom_data_0 = {props}").unwrap();
        }
        let points = collision(set.set, *tile);
        if !points.is_empty() {
            has_physics = true;
            let points = points
                .iter()
                .map(|&(px, py)| {
                    format!(
                        "{}, {}",
                        px * f64::from(scale) - f64::from(w) / 2.0,
                        py * f64::from(scale) - f64::from(h) / 2.0
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            writeln!(output, "{x}:{y}/0/physics_layer_0/polygons_count = 1\n{x}:{y}/0/physics_layer_0/polygon_0/points = PackedVector2Array({points})").unwrap();
        }
        if let Some(mask) = tile.terrain(terrain).filter(|_| terrain != AutoTileMode::None)
        {
            writeln!(output, "{x}:{y}/0/terrain_set = 0\n{x}:{y}/0/terrain = 0").unwrap();
            for (index, peer) in PEERS.iter().enumerate() {
                let mask_bit = if terrain == AutoTileMode::Blob16 {
                    if index % 2 != 0 {
                        continue;
                    }
                    index / 2
                } else {
                    index
                };
                let value = if mask & (1 << mask_bit) == 0 { -1 } else { 0 };
                writeln!(output, "{x}:{y}/0/terrains_peering_bit/{peer} = {value}").unwrap();
            }
        }
    }
    writeln!(output, "\n[resource]\ntile_size = Vector2i({w}, {h})").unwrap();
    if has_props {
        // Godot Variant.Type.DICTIONARY preserves typed and nested JSON properties.
        output.push_str("custom_data_layer_0/name = \"PixelPen\"\ncustom_data_layer_0/type = 27\n");
    }
    if has_physics {
        output
            .push_str("physics_layer_0/collision_layer = 1\nphysics_layer_0/collision_mask = 1\n");
    }
    if terrain != AutoTileMode::None {
        let mode = if terrain == AutoTileMode::Blob16 {
            2
        } else {
            0
        };
        writeln!(output, "terrain_set_0/mode = {mode}\nterrain_set_0/terrain_0/name = \"Terrain\"\nterrain_set_0/terrain_0/color = Color(0.376, 0.580, 0.369, 1)").unwrap();
    }
    output.push_str("sources/0 = SubResource(\"Atlas\")\n");
    output.into_bytes()
}

pub(super) fn collision(set: &Tileset, tile: MapTile<'_>) -> Vec<(f64, f64)> {
    let (w, h) = (f64::from(set.tile_w), f64::from(set.tile_h));
    let rect = |x, y, w, h| vec![(x, y), (x + w, y), (x + w, y + h), (x, y + h)];
    let mut points = match tile.entry.collision {
        TileCollision::None => Vec::new(),
        TileCollision::Full => rect(0.0, 0.0, w, h),
        TileCollision::SlopeL => vec![(0.0, 0.0), (w, h), (0.0, h)],
        TileCollision::SlopeR => vec![(w, 0.0), (w, h), (0.0, h)],
        TileCollision::CustomRect => tile
            .entry
            .collision_rect
            .map_or_else(Vec::new, |r| rect(r.x, r.y, r.w, r.h)),
    };
    if tile.baked != 0 {
        for (x, y) in &mut points {
            let fx = if tile.baked & TILE_FLIP_H != 0 {
                w - *x
            } else {
                *x
            };
            let fy = if tile.baked & TILE_FLIP_V != 0 {
                h - *y
            } else {
                *y
            };
            (*x, *y) = if tile.baked & TILE_ROT_90 != 0 { (h - fy, fx) } else { (fx, fy) };
        }
        points = clip_polygon(points, 0.0..f64::from(tile.clip.w), 0.0..f64::from(tile.clip.h));
    }
    points
}

fn clip_polygon(mut points: Vec<(f64, f64)>, x: Range<f64>, y: Range<f64>) -> Vec<(f64, f64)> {
    for (axis, boundary, keep_greater) in [
        (0, x.start, true),
        (0, x.end, false),
        (1, y.start, true),
        (1, y.end, false),
    ] {
        let value = |point: (f64, f64)| if axis == 0 { point.0 } else { point.1 };
        let inside = |point| {
            if keep_greater {
                value(point) >= boundary
            } else {
                value(point) <= boundary
            }
        };
        let Some(mut prev) = points.last().copied() else {
            break;
        };
        let input = std::mem::take(&mut points);
        for current in input {
            if inside(current) != inside(prev) {
                let t = (boundary - value(prev)) / (value(current) - value(prev));
                points.push((
                    prev.0 + t * (current.0 - prev.0),
                    prev.1 + t * (current.1 - prev.1),
                ));
            }
            if inside(current) {
                points.push(current);
            }
            prev = current;
        }
        points.dedup();
    }
    if points.first() == points.last() {
        points.pop();
    }
    if points.len() < 3 {
        points.clear();
    }
    points
}

#[cfg(test)]
mod tests {
    use quick_xml::{events::Event, Reader};
    use serde_json::{json, Value};
    use std::{collections::BTreeSet, fs, path::Path};

    use super::*;
    use crate::{
        exporters::{test_support::project, ExportOptions},
        schema::{LayerSplit, PackingLayout, PackingOptions},
        sync::run_profile,
    };

    fn fixture() -> Project {
        let mut project = project();
        let manifest = &mut project.manifest;
        manifest.width = 4;
        manifest.height = 4;
        manifest.layers = ["ground", "over&lay"]
            .into_iter()
            .map(|id| Layer {
                id: id.into(),
                name: id.into(),
                kind: LayerKind::Tilemap,
                tileset_id: Some("dungeon".into()),
                visible: true,
                opacity: 100,
                ..Layer::default()
            })
            .collect();
        manifest.active_layer = 0;
        manifest.active_frame = 0;
        manifest.frames.truncate(1);
        manifest.frames[0].cels = [
            ("ground".into(), "map".into()),
            ("over&lay".into(), "overlay".into()),
        ]
        .into();
        manifest.tags.clear();
        manifest.metadata = Default::default();
        manifest.tilesets = vec![Tileset {
            id: "dungeon".into(),
            name: "Dungeon <west>".into(),
            tile_w: 2,
            tile_h: 2,
            auto_tile_mode: AutoTileMode::Blob16,
            tiles: vec![TileEntry {
                index: 7,
                cel_id: "brick".into(),
                collision: TileCollision::SlopeR,
                collision_rect: None,
                terrain_mask: Some(15),
                props: [
                    ("surface".into(), json!("stone & steel")),
                    ("damage".into(), json!(2)),
                ]
                .into(),
            }],
        }];
        project.tilemap_store.insert(
            "map".into(),
            vec![7 | TILE_FLIP_H, 7 | TILE_ROT_90, 7 | TILE_FLIP_V, 0],
        );
        project.tilemap_store.insert(
            "overlay".into(),
            vec![0, 0, 0, 7 | TILE_ROT_90 | TILE_FLIP_H | TILE_FLIP_V],
        );
        project.tile_pixel_store.insert(
            "brick".into(),
            vec![
                220, 0, 0, 255, 0, 220, 0, 255, 0, 0, 220, 255, 5, 8, 13, 128,
            ],
        );
        project
    }

    fn export(project: &Project, path: &Path, target: ExportTarget) -> Vec<String> {
        let profile = ExportProfile {
            id: "map".into(),
            name: "Map".into(),
            target,
            output_dir: path.to_string_lossy().into_owned(),
            base_name: "room".into(),
            packing_options: PackingOptions {
                layout: PackingLayout::Grid,
                pot: false,
                square: None,
                columns: None,
                trim: false,
                padding: 1,
                extrude: 1,
                dedup: false,
                layer_split: LayerSplit::Merged,
                scale: 1,
            },
            engine_options: Default::default(),
            auto_sync_on_save: true,
        };
        let result = run_profile(project, &profile, None, &ExportOptions::default());
        assert!(result.success, "{:?}", result.error);
        result.files
    }

    #[test]
    fn tiled_exports_parseable_xml_with_all_gid_transform_combinations() {
        let combinations = [
            (0, 0),
            (TILE_FLIP_H, TILED_H),
            (TILE_FLIP_V, TILED_V),
            (TILE_FLIP_H | TILE_FLIP_V, TILED_H | TILED_V),
            (TILE_ROT_90, TILED_D | TILED_H),
            (TILE_ROT_90 | TILE_FLIP_H, TILED_D | TILED_H | TILED_V),
            (TILE_ROT_90 | TILE_FLIP_V, TILED_D),
            (TILE_ROT_90 | TILE_FLIP_H | TILE_FLIP_V, TILED_D | TILED_V),
        ];
        for (flags, expected) in combinations {
            assert_eq!(tiled_gid(173, 7 | flags), 173 | expected);
        }
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            export(&fixture(), dir.path(), ExportTarget::TiledTmx).len(),
            3
        );
        let xml = fs::read_to_string(dir.path().join("room.tmx")).unwrap();
        let mut parser = Reader::from_str(&xml);
        parser.config_mut().trim_text(true);
        let mut gid_layers = Vec::new();
        loop {
            match parser.read_event().unwrap() {
                Event::Text(text) => gid_layers.push(
                    text.into_inner()
                        .split(',')
                        .map(|word| word.trim().parse::<u32>().unwrap())
                        .collect::<Vec<_>>(),
                ),
                Event::Eof => break,
                _ => {}
            }
        }
        assert_eq!(
            gid_layers,
            [
                vec![1 | TILED_H, 1 | TILED_D | TILED_H, 1 | TILED_V, 0],
                vec![0, 0, 0, 1 | TILED_D | TILED_V]
            ]
        );
        let tsx = fs::read_to_string(dir.path().join("room.tsx")).unwrap();
        let mut parser = Reader::from_str(&tsx);
        let mut tags = BTreeSet::new();
        loop {
            match parser.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) => {
                    tags.insert(tag.name().as_ref().to_owned());
                }
                Event::Eof => break,
                _ => {}
            }
        }
        assert!(tags.contains("objectgroup"));
        assert!(tags.contains("polygon"));
        assert!(tags.contains("property"));
        assert!(tsx.contains("stone &amp; steel"));
    }

    #[test]
    fn godot_scene_tileset_and_extruded_png_are_closed_and_encode_transforms() {
        let dir = tempfile::tempdir().unwrap();
        let files = export(&fixture(), dir.path(), ExportTarget::GodotTilemap);
        assert_eq!(files.len(), 3);
        let scene = fs::read_to_string(dir.path().join("room_map.tscn")).unwrap();
        let tileset = fs::read_to_string(dir.path().join("room_tileset.tres")).unwrap();
        for text in [&scene, &tileset] {
            for reference in text.split("path=\"").skip(1) {
                assert!(dir
                    .path()
                    .join(reference.split('"').next().unwrap())
                    .is_file());
            }
            for reference in text
                .split("ExtResource(\"")
                .skip(1)
                .chain(text.split("SubResource(\"").skip(1))
            {
                let id = reference.split('"').next().unwrap();
                assert!(text.contains(&format!("id=\"{id}\"")));
            }
        }
        assert!(tileset.contains("physics_layer_0/polygon_0/points"));
        assert!(tileset.contains("terrains_peering_bit/top_side = 0"));
        let bytes = STANDARD
            .decode(
                scene
                    .split("PackedByteArray(\"")
                    .nth(1)
                    .unwrap()
                    .split('"')
                    .next()
                    .unwrap(),
            )
            .unwrap();
        let words: Vec<_> = bytes
            .chunks_exact(2)
            .map(|word| u16::from_le_bytes(word.try_into().unwrap()))
            .collect();
        assert_eq!(
            words,
            [0, 0, 0, 0, 0, 0, 4096, 1, 0, 0, 0, 0, 20480, 0, 1, 0, 0, 0, 8192]
        );
        let png = image::open(dir.path().join("room_tileset.png"))
            .unwrap()
            .into_rgba8();
        assert_eq!(png.get_pixel(0, 0), png.get_pixel(1, 1));
    }

    #[test]
    fn ldtk_bakes_clockwise_rotation_and_uses_standard_tile_layers() {
        let dir = tempfile::tempdir().unwrap();
        export(&fixture(), dir.path(), ExportTarget::LdtkJson);
        let map: Value =
            serde_json::from_slice(&fs::read(dir.path().join("room.ldtk")).unwrap()).unwrap();
        let level = &map["levels"][0];
        assert_eq!(map["defs"]["tilesets"][0]["relPath"], "room_tileset.png");
        let ground = &level["layerInstances"][1];
        assert_eq!(ground["__type"], "Tiles");
        assert_eq!(ground["gridTiles"][0]["f"], 1);
        assert_eq!(ground["gridTiles"][1]["f"], 0);
        let src = ground["gridTiles"][1]["src"].as_array().unwrap();
        let png = image::open(dir.path().join("room_tileset.png"))
            .unwrap()
            .into_rgba8();
        assert_eq!(
            png.get_pixel(
                src[0].as_u64().unwrap() as u32,
                src[1].as_u64().unwrap() as u32
            )
            .0,
            [0, 0, 220, 255]
        );
    }
}
