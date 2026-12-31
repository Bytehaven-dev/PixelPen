use crate::project_io::{FileResult, Kind};
use std::io::{BufWriter, Write};

use serde::ser::{SerializeSeq, Serializer};
use serde::Serialize;
use serde_json::{json, Value};

use crate::{
    atlas::{indexed_tiles_layout, pack_indexed_tiles, Size},
    schema::{
        ExportProfile, Project, TileCollision, MAX_LAYERS, MAX_TILEMAP_SIDE, MAX_UNIQUE_CEL_PIXELS,
        TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK,
    },
    sync::ExportBatch,
};

use super::{
    media::{frame_size, write_png},
    tilemap::{collision, gcd, MapContent, MapExport, MapSet, MapTile},
};

// A full square grid on every supported layer still fits. Count *placed* fragments,
// not just the distinct tile images, and budget repeated custom data separately.
const MAX_PLACEMENTS: u64 = MAX_TILEMAP_SIDE as u64 * MAX_TILEMAP_SIDE as u64 * MAX_LAYERS as u64;
const MAX_CUSTOM_BYTES: u64 = MAX_UNIQUE_CEL_PIXELS as u64 * 4;

struct Grid {
    fragment: u32,
    cols: u32,
    rows: u32,
    atlas_cols: u32,
    margin: u32,
    stride: u32,
    sheet: Size,
    count: u32,
    map_cols: u32,
    grid_cols: u32,
    grid_rows: u32,
}

impl Grid {
    fn fragments(&self) -> u32 {
        self.cols * self.rows
    }

    fn cell(&self, offset: u32) -> (u32, u32, u32, u32) {
        let x = (offset % self.map_cols) * self.cols;
        let y = (offset / self.map_cols) * self.rows;
        (x, y, self.cols.min(self.grid_cols.saturating_sub(x)),
            self.rows.min(self.grid_rows.saturating_sub(y)))
    }
}

// Keep the large variable-length arrays out of serde_json::Value. Only the writer
// expands the entries, so preview and publication use exactly the same geometry.
#[derive(Serialize)]
struct Document<'a> {
    #[serde(flatten)]
    fields: Value,
    defs: Definitions,
    levels: [Level<'a>; 1],
}

#[derive(Serialize)]
struct Definitions {
    #[serde(flatten)]
    fields: Value,
    tilesets: Vec<Tileset>,
}

#[derive(Serialize)]
struct Tileset {
    #[serde(flatten)]
    fields: Value,
    #[serde(rename = "customData", skip_serializing_if = "Option::is_none")]
    custom_data: Option<CustomData>,
}

#[derive(Serialize)]
struct Level<'a> {
    #[serde(flatten)]
    fields: Value,
    #[serde(rename = "layerInstances")]
    instances: Vec<Instance<'a>>,
}

#[derive(Serialize)]
struct Instance<'a> {
    #[serde(flatten)]
    fields: Value,
    #[serde(rename = "gridTiles")]
    tiles: Placements<'a>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Placements<'a> {
    Grid(GridTiles<'a>),
    Raster(RasterGrid),
}

// LDtk has no image layers. A transparent-padded sheet of square patches keeps
// each raster's original order, visibility, opacity and exact pixel positions.
#[derive(Clone, Copy)]
pub(super) struct RasterGrid {
    cell: u32,
    columns: u32,
    rows: u32,
}

impl RasterGrid {
    pub(super) fn new(map: &MapExport<'_>) -> FileResult<Self> {
        let size = frame_size(map.source.w, map.source.h, map.scale)?;
        let cell = 64.min(size.w.max(size.h));
        Ok(Self { cell, columns: size.w.div_ceil(cell), rows: size.h.div_ceil(cell) })
    }

    pub(super) fn size(self) -> Size {
        Size { w: self.columns * self.cell, h: self.rows * self.cell }
    }
}

impl Serialize for RasterGrid {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(None)?;
        for t in 0..self.columns * self.rows {
            let px = [t % self.columns * self.cell, t / self.columns * self.cell];
            seq.serialize_element(&Placement { px, src: px, f: 0, t, a: 1.0, d: [u64::from(t)] })?;
        }
        seq.end()
    }
}

fn tile_data(set: &MapSet<'_>, tile: MapTile<'_>) -> Value {
    let entry = tile.entry;
    let mut data = json!({"index":entry.index, "collision":entry.collision,
        "collisionRect":entry.collision_rect, "terrainMask":tile.terrain(set.set.auto_tile_mode),
        "props":entry.props});
    if !tile.baked() || entry.collision == TileCollision::None { return data; }
    let points = collision(set.set, tile);
    data["collisionRect"] = Value::Null;
    if points.is_empty() {
        data["collision"] = json!("none");
    } else if matches!(entry.collision, TileCollision::Full | TileCollision::CustomRect) {
        let (w, h) = (f64::from(set.set.tile_w), f64::from(set.set.tile_h));
        let (mut x, mut y, mut right, mut bottom) = (w, h, 0.0_f64, 0.0_f64);
        for (px, py) in points {
            x = x.min(px);
            y = y.min(py);
            right = right.max(px);
            bottom = bottom.max(py);
        }
        if entry.collision != TileCollision::Full || (x, y, right, bottom) != (0., 0., w, h) {
            data["collision"] = json!("customRect");
            data["collisionRect"] = json!({"x":x, "y":y, "w":right-x, "h":bottom-y});
        }
    } else {
        // A rotated slope can face up or be clipped to a polygon. Only use a
        // built-in slope when its three vertices still express that shape.
        let (w, h) = (f64::from(set.set.tile_w), f64::from(set.set.tile_h));
        let bottom = points.len() == 3 && points.contains(&(0., h)) && points.contains(&(w, h));
        data["collision"] = if bottom && points.contains(&(0., 0.)) {
            json!("slopeL")
        } else if bottom && points.contains(&(w, 0.)) {
            json!("slopeR")
        } else {
            json!("polygon")
        };
        data["collisionPolygon"] = json!(points);
    }
    data
}

struct CustomData {
    entries: Vec<(u32, String)>,
    fragments: u32,
}

impl CustomData {
    fn collect(set: &MapSet<'_>, fragments: u32) -> Self {
        let entries = set
            .tiles
            .iter()
            .enumerate()
            .filter_map(|(slot, tile)| {
                let entry = tile.entry;
                if entry.collision == TileCollision::None
                    && entry.props.is_empty()
                    && entry.terrain_mask.is_none()
                {
                    return None;
                }
                let data = tile_data(set, *tile);
                Some((slot as u32 * fragments, data.to_string()))
            })
            .collect();
        Self { entries, fragments }
    }
}

impl Serialize for CustomData {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Record<'a> {
            #[serde(rename = "tileId")]
            tile_id: u32,
            data: &'a str,
        }
        let mut seq = serializer.serialize_seq(None)?;
        for (first, data) in &self.entries {
            for offset in 0..self.fragments {
                seq.serialize_element(&Record {
                    tile_id: first + offset,
                    data: data.as_str(),
                })?;
            }
        }
        seq.end()
    }
}

struct GridTiles<'a> {
    tileset: &'a MapSet<'a>,
    cells: &'a [u32],
    grid: &'a Grid,
    grid_size: u32,
}

#[derive(Serialize)]
struct Placement {
    px: [u32; 2],
    src: [u32; 2],
    f: u8,
    t: u32,
    a: f32,
    d: [u64; 1],
}

impl Serialize for GridTiles<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let grid = self.grid;
        let mut seq = serializer.serialize_seq(None)?;
        for (offset, &raw) in self.cells.iter().enumerate() {
            if raw & TILE_INDEX_MASK == 0 { continue; }
            let (slot, flags) = self.tileset.slot(raw, offset).map_err(serde::ser::Error::custom)?;
            let flip_h = flags & TILE_FLIP_H != 0;
            let flip_v = flags & TILE_FLIP_V != 0;
            let (cell_x, cell_y, w, h) = grid.cell(offset as u32);
            for y in 0..h {
                for x in 0..w {
                    let fx = if flip_h { grid.cols - 1 - x } else { x };
                    let fy = if flip_v { grid.rows - 1 - y } else { y };
                    let tile_id = slot * grid.fragments() + fy * grid.cols + fx;
                    let px = [(cell_x + x) * self.grid_size, (cell_y + y) * self.grid_size];
                    let src = [
                        grid.margin + (tile_id % grid.atlas_cols) * grid.stride,
                        grid.margin + (tile_id / grid.atlas_cols) * grid.stride,
                    ];
                    let flag = u8::from(flip_h) | (u8::from(flip_v) << 1);
                    let index = u64::from(cell_y + y) * u64::from(grid.grid_cols) + u64::from(cell_x + x);
                    seq.serialize_element(&Placement { px, src, f: flag, t: tile_id, a: 1.0, d: [index] })?;
                }
            }
        }
        seq.end()
    }
}

pub(super) fn stage<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    map: &MapExport<'_>,
    batch: &mut ExportBatch,
    project: &Project<P, T>,
    profile: &ExportProfile,
) -> FileResult<()> {
    let mut grid = Vec::with_capacity(map.sets.len());
    let mut tilesets = Vec::with_capacity(map.sets.len());
    let (px_w, px_h) = (map.source.w * map.scale, map.source.h * map.scale);
    let mut options = profile.packing_options.clone();
    // LDtk derives its grid from the exact sheet dimensions.
    options.pot = false;
    options.square = None;
    let mut custom_bytes = 0u64;
    for (index, set) in map.sets.iter().enumerate() {
        let fragment = gcd(set.set.tile_w, set.set.tile_h);
        let cols = set.set.tile_w / fragment;
        let rows = set.set.tile_h / fragment;
        let count = (set.tiles.len() as u32)
            .checked_mul(cols * rows)
            .ok_or_else(|| Kind::Limit.error("LDtk 瓦片数量超出上限。"))?;
        let (sheet, atlas_cols) = indexed_tiles_layout(Size { w: fragment, h: fragment }, count, &options)?;
        let spacing = options.padding + options.extrude * 2;
        let size = fragment * map.scale;
        let custom_data = CustomData::collect(set, cols * rows);
        for (_, data) in &custom_data.entries {
            // Compact JSON strings contain only quotes and backslashes that need
            // escaping again. Count one source record, never build its copies.
            let bytes = data.len() as u64 + data.bytes().filter(|b| matches!(b, b'"' | b'\\')).count() as u64;
            custom_bytes += (bytes + 96) * u64::from(custom_data.fragments);
            if custom_bytes > MAX_CUSTOM_BYTES {
                return Err(Kind::Limit.error("LDtk 瓦片属性展开后超过 256 MiB，请精简属性或调整瓦片尺寸。 / LDtk tile metadata exceeds 256 MiB. Reduce properties or change tile dimensions."));
            }
        }
        tilesets.push(Tileset {
            fields: json!({
                "__cWid": atlas_cols, "__cHei": count.max(1).div_ceil(atlas_cols),
                "identifier": identifier(&set.set.name, index), "uid": index + 1,
                "relPath": set.image, "pxWid": sheet.w, "pxHei": sheet.h,
                "tileGridSize": size, "spacing": spacing, "padding": options.extrude,
                "tags": [], "enumTags": [], "savedSelections": [],
                "tagsSourceEnumUid": null, "embedAtlas": null
            }),
            custom_data: Some(custom_data),
        });
        grid.push(Grid {
            fragment, cols, rows, atlas_cols, margin: options.extrude, stride: size + spacing,
            sheet, count, map_cols: map.source.w.div_ceil(set.set.tile_w),
            grid_cols: map.source.w.div_ceil(fragment), grid_rows: map.source.h.div_ceil(fragment),
        });
    }

    let seed = &map.primary;
    let set_count = map.sets.len() + map.layers.iter()
        .filter(|layer| matches!(layer.content, MapContent::Raster { .. })).count();
    let level_id = set_count + map.layers.len() + 1;
    let mut definitions = Vec::new();
    let mut instances = Vec::new();
    let mut placements = 0u64;
    for (index, layer) in map.layers.iter().enumerate().rev() {
        let (set, image, grid_size, grid_cols, grid_rows, tiles) = match &layer.content {
            MapContent::Raster { file, .. } => {
                let raster = RasterGrid::new(map)?;
                let size = raster.size();
                let set = tilesets.len();
                placements += u64::from(raster.columns) * u64::from(raster.rows);
                tilesets.push(Tileset {
                    fields: json!({
                        "__cWid":raster.columns, "__cHei":raster.rows,
                        "identifier":identifier(&layer.layer.name, set), "uid":set+1, "relPath":file,
                        "pxWid":size.w, "pxHei":size.h, "tileGridSize":raster.cell, "spacing":0,
                        "padding":0, "tags":[], "enumTags":[], "customData":[], "savedSelections":[],
                        "tagsSourceEnumUid":null, "embedAtlas":null
                    }),
                    custom_data: None,
                });
                (set, file, raster.cell, raster.columns, raster.rows, Placements::Raster(raster))
            }
            MapContent::Tile { set, cells } => {
                let tileset = &map.sets[*set];
                let grid = &grid[*set];
                let grid_size = grid.fragment * map.scale;
                for (offset, &raw) in cells.iter().enumerate() {
                    if raw & TILE_INDEX_MASK == 0 { continue; }
                    tileset.slot(raw, offset)?;
                    let (_, _, w, h) = grid.cell(offset as u32);
                    placements += u64::from(w) * u64::from(h);
                }
                (*set, &tileset.image, grid_size, grid.grid_cols, grid.grid_rows,
                    Placements::Grid(GridTiles { tileset, cells, grid, grid_size }))
            }
        };
        let id = set_count + index + 1;
        let name = identifier(&layer.layer.name, index);
        if placements > MAX_PLACEMENTS {
            return Err(Kind::Limit.error(format!(
                "LDtk 地图展开后超过 {MAX_PLACEMENTS} 个瓦片，请减小地图或使用公约数更大的瓦片宽高。 / LDtk exceeds {MAX_PLACEMENTS} placed tiles. Reduce the map or use tile dimensions with a larger common divisor."
            )));
        }
        definitions.push(layer_definition(
            &name,
            grid_size,
            id,
            set + 1,
            layer.opacity,
        ));
        instances.push(Instance {
            fields: json!({
                "__identifier": name, "__type":"Tiles", "__cWid":grid_cols, "__cHei":grid_rows, "__gridSize":grid_size,
                "__opacity":layer.opacity, "__pxTotalOffsetX":0, "__pxTotalOffsetY":0,
                "__tilesetDefUid":set + 1, "__tilesetRelPath":image,
                "iid":iid(seed, id), "levelId":level_id, "layerDefUid":id, "pxOffsetX":0, "pxOffsetY":0,
                "visible":layer.visible, "optionalRules":[], "intGridCsv":[], "autoLayerTiles":[],
                "entityInstances":[], "seed":0, "overrideTilesetUid":null
            }),
            tiles,
        });
    }
    let default_grid = grid[0].fragment * map.scale;
    let level = json!({
        "iid":iid(seed, level_id), "identifier":"Level", "uid":level_id,
        "worldX":0, "worldY":0, "worldDepth":0, "pxWid":px_w, "pxHei":px_h,
        "__bgColor":"#181818","__smartColor":"#181818","__neighbours":[],"__bgPos":null,
        "bgPivotX":0.0, "bgPivotY":0.0, "bgColor":null,"bgRelPath":null,"externalRelPath":null,
        "useAutoIdentifier":false,"fieldInstances":[]
    });
    let defs = json!({"entities":[], "enums":[], "externalEnums":[], "layers":definitions, "levelFields":[]});
    let mut root = json!({
        "iid":iid(seed, 0), "dummyWorldIid":iid(seed, level_id + 1),
        "jsonVersion":"1.5.3", "appBuildId":473702, "nextUid":level_id + 1,
        "identifierStyle":"Free", "toc":[], "worldLayout":"Free", "worlds":[]
    });
    let settings = json!({
        "defaultLevelWidth":px_w, "defaultLevelHeight":px_h, "worldGridWidth":px_w, "worldGridHeight":px_h,
        "defaultPivotX":0.0, "defaultPivotY":0.0, "defaultGridSize":default_grid,
        "defaultEntityWidth":default_grid, "defaultEntityHeight":default_grid,
        "bgColor":"#181818", "defaultLevelBgColor":"#181818", "minifyJson":false, "externalLevels":false,
        "exportTiled":false, "simplifiedExport":false, "imageExportMode":"None", "exportLevelBg":false,
        "backupOnSave":false, "backupLimit":0, "levelNamePattern":"Level_%idx", "customCommands":[], "flags":[],
    });
    let (Some(fields), Value::Object(settings)) = (root.as_object_mut(), settings) else {
        return Err(Kind::Internal.error("LDtk document settings are invalid."));
    };
    fields.extend(settings);
    // No files are staged until every layer and tileset passes preflight.
    for (set, grid) in map.sets.iter().zip(&grid) {
        batch.stage(&set.image, Some([grid.sheet.w, grid.sheet.h]), |file| {
            let mut previous: Option<image::RgbaImage> = None;
            let frag = grid.fragment as usize;
            let frag_row_bytes = frag * 4;
            let images = (0..grid.count).map(|index| {
                let slot = index / grid.fragments();
                let offset = index % grid.fragments();
                if grid.fragments() == 1 {
                    return set.pixels(project, set.tiles[slot as usize]);
                }
                if offset == 0 {
                    previous = Some(set.pixels(project, set.tiles[slot as usize])?);
                }
                let image = previous
                    .as_ref()
                    .ok_or_else(|| Kind::Internal.error("LDtk source tile is missing"))?;
                let src_stride = image.width() as usize * 4;
                let x0 = (offset % grid.cols * grid.fragment) as usize * 4;
                let y0 = (offset / grid.cols * grid.fragment) as usize;
                let src_raw = image.as_raw();
                let mut raw = Vec::with_capacity(frag * frag_row_bytes);
                for row in 0..frag {
                    let start = (y0 + row) * src_stride + x0;
                    raw.extend_from_slice(&src_raw[start..start + frag_row_bytes]);
                }
                image::RgbaImage::from_raw(grid.fragment, grid.fragment, raw)
                    .ok_or_else(|| Kind::Internal.error("LDtk fragment dimensions mismatch"))
            });
            let cell = Size { w: grid.fragment, h: grid.fragment };
            let sheet = pack_indexed_tiles(cell, grid.count, images, &options)?;
            write_png(file, &sheet.sheet)
        })?;
    }
    map.stage_rasters(batch, project)?;
    batch.stage(&map.primary, None, |file| {
        let document = Document {
            fields: root,
            defs: Definitions { fields: defs, tilesets },
            levels: [Level { fields: level, instances }],
        };
        let mut output = BufWriter::new(file);
        serde_json::to_writer_pretty(&mut output, &document).map_err(|source| {
            let kind = if source.is_io() { Kind::Io } else { Kind::Internal };
            kind.caused_by(source.to_string(), source)
        })?;
        output.write_all(b"\n").and_then(|_| output.flush()).map_err(Into::into)
    })
}

fn layer_definition(name: &str, size: u32, id: usize, set: usize, opacity: f64) -> Value {
    json!({
        "__type":"Tiles", "type":"Tiles", "identifier":name, "uid":id, "gridSize":size,
        "displayOpacity":opacity, "inactiveOpacity":1.0, "tilesetDefUid":set,
        "intGridValues":[], "intGridValuesGroups":[], "autoRuleGroups":[],
        "parallaxFactorX":0.0, "parallaxFactorY":0.0, "parallaxScaling":true, "pxOffsetX":0, "pxOffsetY":0,
        "canSelectWhenInactive":true, "excludedTags":[], "guideGridHei":0, "guideGridWid":0,
        "hideFieldsWhenInactive":true, "hideInList":false, "renderInWorldView":true, "requiredTags":[],
        "tilePivotX":0.0, "tilePivotY":0.0, "uiFilterTags":[], "useAsyncRender":false
    })
}

fn identifier(name: &str, index: usize) -> String {
    let name: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    format!("PixelPen_{name}_{}", index + 1)
}

fn iid(seed: &str, id: usize) -> String {
    let hash = super::fnv1a64(seed.as_bytes());
    format!(
        "{:08x}-{:04x}-5{:03x}-8{:03x}-{:012x}",
        hash >> 32,
        (hash >> 16) & 0xffff,
        (hash >> 4) & 0xfff,
        hash & 0xf,
        id
    )
}
