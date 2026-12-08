use serde_json::{json, Value};

use crate::{
    atlas::{pack_indexed_tiles, Size},
    schema::{ExportProfile, Project, TileCollision, TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK},
    sync::ExportBatch,
};

use super::{
    json_bytes,
    tilemap::{gcd, MapContent, MapExport},
};

struct Grid {
    fragment: u32,
    cols: u32,
    rows: u32,
    atlas_cols: u32,
    margin: u32,
    stride: u32,
}

impl Grid {
    fn fragments(&self) -> u32 {
        self.cols * self.rows
    }
}

pub(super) fn stage<P: AsRef<[u8]>>(
    map: &MapExport<'_>,
    batch: &mut ExportBatch,
    project: &Project<P>,
    profile: &ExportProfile,
) -> Result<(), String> {
    let mut grid = Vec::new();
    let mut tilesets = Vec::new();
    let (px_w, px_h) = (map.source.w * map.scale, map.source.h * map.scale);
    for (index, set) in map.sets.iter().enumerate() {
        // An LDtk grid is square. Rectangular authored cells become square fragments in the same level positions.
        let fragment = gcd(set.set.tile_w, set.set.tile_h);
        let cols = set.set.tile_w / fragment;
        let rows = set.set.tile_h / fragment;
        let count = (set.tiles.len() as u32)
            .checked_mul(cols * rows)
            .ok_or("LDtk 瓦片数量超出上限。")?;
        let mut options = profile.packing_options.clone();
        // Keep the LDtk pixel dimensions consistent with its reported grid.
        options.pot = false;
        options.square = None;
        let mut previous = None;
        let images = (0..count).map(|index| {
            let tile_index = index / (cols * rows);
            let image = if let Some((previous_index, ref image)) = previous {
                if previous_index == tile_index {
                    Some(image)
                } else {
                    None
                }
            } else {
                None
            };
            if image.is_none() {
                previous = Some((
                    tile_index,
                    set.pixels(project, set.tiles[tile_index as usize])?,
                ));
            }
            let image = &previous.as_ref().expect("the source tile was loaded").1;
            let offset = index % (cols * rows);
            Ok(image::imageops::crop_imm(
                image,
                offset % cols * fragment,
                offset / cols * fragment,
                fragment,
                fragment,
            )
            .to_image())
        });
        let sheet = pack_indexed_tiles(
            Size {
                w: fragment,
                h: fragment,
            },
            count,
            images,
            &options,
        )?;
        batch.png(&set.image, &sheet.sheet)?;
        let mut custom_data = Vec::new();
        for (slot, tile) in set.tiles.iter().enumerate() {
            if tile.entry.collision == TileCollision::None
                && tile.entry.props.is_empty()
                && tile.entry.terrain_mask.is_none()
            {
                continue;
            }
            let data = json!({"index":tile.entry.index, "collision":tile.entry.collision,
                              "collisionRect":tile.entry.collision_rect, "terrainMask":tile.entry.terrain_mask, "props":tile.entry.props}).to_string();
            for offset in 0..(cols * rows) {
                custom_data.push(
                    json!({"tileId":slot * (cols * rows) as usize + offset as usize, "data":data}),
                );
            }
        }
        tilesets.push(json!({
            "__cWid": sheet.columns, "__cHei": sheet.count.div_ceil(sheet.columns),
            "identifier": identifier(&set.set.name, index), "uid": index + 1,
            "relPath": set.image, "pxWid": sheet.sheet.width(), "pxHei": sheet.sheet.height(),
            "tileGridSize": sheet.cell.w, "spacing": sheet.spacing, "padding": sheet.margin,
            "tags": [], "enumTags": [], "customData": custom_data, "savedSelections": [],
            "tagsSourceEnumUid": null, "embedAtlas": null
        }));
        grid.push(Grid {
            fragment,
            cols,
            rows,
            atlas_cols: sheet.columns,
            margin: sheet.margin,
            stride: sheet.cell.w + sheet.spacing,
        });
    }

    let seed = &map.primary;
    let level_id = map.sets.len() + map.layers.len() + 1;
    let mut definitions = Vec::new();
    let mut instances = Vec::new();
    for (index, layer) in map.layers.iter().enumerate().rev() {
        let MapContent::Tile { set, cells } = layer.content else {
            continue;
        };
        let tileset = &map.sets[set];
        let grid = &grid[set];
        let grid_size = grid.fragment * map.scale;
        let map_cols = map.source.w.div_ceil(tileset.set.tile_w);
        let grid_cols = map.source.w.div_ceil(grid.fragment);
        let grid_rows = map.source.h.div_ceil(grid.fragment);
        let id = map.sets.len() + index + 1;
        let name = identifier(&layer.layer.name, index);
        let mut tiles = Vec::new();
        for (offset, &raw) in cells
            .iter()
            .enumerate()
            .filter(|(_, raw)| **raw & TILE_INDEX_MASK != 0)
        {
            let (slot, flags) = tileset.slot(raw)?;
            let flip_h = flags & TILE_FLIP_H != 0;
            let flip_v = flags & TILE_FLIP_V != 0;
            let cell_x = (offset as u32 % map_cols) * grid.cols;
            let cell_y = (offset as u32 / map_cols) * grid.rows;
            for y in 0..grid.rows.min(grid_rows - cell_y) {
                for x in 0..grid.cols.min(grid_cols - cell_x) {
                    let fx = if flip_h { grid.cols - 1 - x } else { x };
                    let fy = if flip_v { grid.rows - 1 - y } else { y };
                    let tile_id = slot * grid.fragments() + fy * grid.cols + fx;
                    let px = [(cell_x + x) * grid_size, (cell_y + y) * grid_size];
                    let src = [
                        grid.margin + (tile_id % grid.atlas_cols) * grid.stride,
                        grid.margin + (tile_id / grid.atlas_cols) * grid.stride,
                    ];
                    let flag = u8::from(flip_h) | (u8::from(flip_v) << 1);
                    tiles.push(json!({"px":px, "src":src, "f":flag, "t":tile_id, "a":1.0, "d":[(cell_y + y) * grid_cols + cell_x + x]}));
                }
            }
        }
        definitions.push(layer_definition(
            &name,
            grid_size,
            id,
            set + 1,
            layer.opacity,
        ));
        instances.push(json!({
            "__identifier": name, "__type":"Tiles", "__cWid":grid_cols, "__cHei":grid_rows, "__gridSize":grid_size,
            "__opacity":layer.opacity, "__pxTotalOffsetX":0, "__pxTotalOffsetY":0,
            "__tilesetDefUid":set + 1, "__tilesetRelPath":tileset.image,
            "iid":iid(seed, id), "levelId":level_id, "layerDefUid":id, "pxOffsetX":0, "pxOffsetY":0,
            "visible":layer.visible, "optionalRules":[], "intGridCsv":[], "autoLayerTiles":[],
            "entityInstances":[], "gridTiles":tiles, "seed":0, "overrideTilesetUid":null
        }));
    }
    let default_grid = grid[0].fragment * map.scale;
    let level = json!({
        "iid":iid(seed, level_id), "identifier":"Level", "uid":level_id,
        "worldX":0, "worldY":0, "worldDepth":0, "pxWid":px_w, "pxHei":px_h,
        "__bgColor":"#181818","__smartColor":"#181818","__neighbours":[],"__bgPos":null,
        "bgPivotX":0.0, "bgPivotY":0.0, "bgColor":null,"bgRelPath":null,"externalRelPath":null,
        "useAutoIdentifier":false,"fieldInstances":[],"layerInstances":instances
    });
    let defs = json!({"entities":[], "enums":[], "externalEnums":[], "layers":definitions, "levelFields":[], "tilesets":tilesets});
    let mut root = json!({
        "iid":iid(seed, 0), "dummyWorldIid":iid(seed, level_id + 1),
        "jsonVersion":"1.5.3", "appBuildId":473702, "nextUid":level_id + 1,
        "identifierStyle":"Free", "toc":[], "worldLayout":"Free", "worlds":[],
        "defs":defs, "levels":[level],
    });
    let settings = json!({
        "defaultLevelWidth":px_w, "defaultLevelHeight":px_h, "worldGridWidth":px_w, "worldGridHeight":px_h,
        "defaultPivotX":0.0, "defaultPivotY":0.0, "defaultGridSize":default_grid,
        "defaultEntityWidth":default_grid, "defaultEntityHeight":default_grid,
        "bgColor":"#181818", "defaultLevelBgColor":"#181818", "minifyJson":false, "externalLevels":false,
        "exportTiled":false, "simplifiedExport":false, "imageExportMode":"None", "exportLevelBg":false,
        "backupOnSave":false, "backupLimit":0, "levelNamePattern":"Level_%idx", "customCommands":[], "flags":[],
    });
    root.as_object_mut()
        .unwrap()
        .extend(settings.as_object().unwrap().clone());
    let bytes = json_bytes(&root)?;
    batch.bytes(&map.primary, &bytes)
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
    let hash = seed.bytes().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    format!(
        "{:08x}-{:04x}-5{:03x}-8{:03x}-{:012x}",
        hash >> 32,
        (hash >> 16) & 0xffff,
        (hash >> 4) & 0xfff,
        hash & 0xf,
        id
    )
}
