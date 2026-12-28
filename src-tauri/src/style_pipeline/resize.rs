use std::collections::{BTreeMap, BTreeSet, HashSet};

use image::{imageops, ImageBuffer, Rgba};

use crate::project_io::FileResult;
use crate::schema::{LayerKind, Project};

struct TileResize {
    target: String,
    old: (u32, u32),
    size: (u32, u32),
}

fn nearest(bytes: &[u8], old: (u32, u32), new: (u32, u32)) -> FileResult<Vec<u8>> {
    let src = ImageBuffer::<Rgba<u8>, _>::from_raw(old.0, old.1, bytes)
        .ok_or("像素尺寸不符。 / Pixel buffer size mismatch.")?;
    Ok(imageops::resize(&src, new.0, new.1, imageops::FilterType::Nearest).into_raw())
}

fn unused_id(store: &BTreeMap<String, Vec<u8>>, serial: &mut usize) -> String {
    loop {
        *serial += 1;
        let id = format!("resized-{serial}");
        if !store.contains_key(&id) {
            return id;
        }
    }
}

/// A single stored RGBA buffer can have three distinct uses. Keep links
/// within each use, sampling material data before raster resampling starts.
pub(super) fn prepare(
    project: &mut Project,
    raster: &BTreeSet<String>,
    new: (u32, u32),
) -> FileResult<BTreeMap<String, String>> {
    let old = (project.manifest.width, project.manifest.height);
    let tiles = plan_tiles(project, new)?;
    let mut maps = project.manifest.effective_material_maps().into_owned();
    let store = &mut project.cel_store;
    let mut serial = 0;
    let mut brushes = BTreeMap::<String, String>::new();
    for brush in &mut project.manifest.custom_brushes {
        let id = &mut brush.cel_id;
        if let Some(detached) = brushes.get(id) {
            *id = detached.clone();
        } else if raster.contains(id) {
            let detached = unused_id(store, &mut serial);
            brushes.insert(id.clone(), detached.clone());
            *id = detached;
        } else {
            brushes.insert(id.clone(), id.clone());
        }
    }

    let mut materials = BTreeMap::<String, String>::new();
    for id in maps.cels.normal.values_mut().chain(maps.cels.emission.values_mut())
        .chain(maps.cels.specular.values_mut())
    {
        if let Some(resized) = materials.get(id) {
            *id = resized.clone();
            continue;
        }
        let target = if raster.contains(id) || brushes.contains_key(id) {
            unused_id(store, &mut serial)
        } else {
            id.clone()
        };
        materials.insert(id.clone(), target.clone());
        *id = target;
    }
    project.manifest.set_material_maps(maps);
    (project.manifest.width, project.manifest.height) = new;
    // Splitting linked data can increase total storage even while shrinking.
    // Check the complete destination before allocating any new pixel buffer.
    project.manifest.validated_buffers()?;
    for (id, target) in materials {
        let pixels = store.get(&id).ok_or("缺少材质像素。 / Missing material pixels.")?;
        let data = nearest(pixels, old, new)?;
        store.insert(target, data);
    }
    let store = &mut project.tile_pixel_store;
    for (id, plan) in tiles {
        let pixels = store.get(&id).ok_or("缺少瓦片像素。 / Missing tile pixels.")?;
        let data = nearest(pixels, plan.old, plan.size)?;
        store.insert(plan.target, data);
    }
    Ok(brushes)
}

fn scaled(cell: u32, before: u32, after: u32) -> u32 {
    (f64::from(cell) * f64::from(after) / f64::from(before)).round().max(1.) as u32
}

fn tile_side(cell: u32, before: u32, after: u32) -> FileResult<u32> {
    let next = scaled(cell, before, after);
    // A map stores one index + orientation per cell. Never discard its last
    // row/column, or introduce a partial edge in a previously complete grid.
    let count = before.div_ceil(cell);
    let last = before - (count - 1) * cell;
    if count != after.div_ceil(next)
        || after - (count - 1) * next != scaled(last, before, after)
    {
        return Err(format!(
            "目标尺寸 {after} 无法保留原有的 {} 格瓦片。请使用整格尺寸或关闭缩小。 / Cannot preserve {} tile cells at {after} px. Use a whole-cell size or skip resizing.",
            count, count
        ).into());
    }
    Ok(next)
}

fn plan_tiles(project: &mut Project, new: (u32, u32)) -> FileResult<BTreeMap<String, TileResize>> {
    let manifest = &mut project.manifest;
    let active: HashSet<_> = manifest.layers.iter().filter(|layer| layer.kind == LayerKind::Tilemap)
        .filter_map(|layer| layer.tileset_id.as_deref()).collect();
    if active.is_empty() {
        return Ok(BTreeMap::new());
    }
    let inactive_pixels: HashSet<_> = manifest.tilesets.iter()
        .filter(|set| !active.contains(set.id.as_str()))
        .flat_map(|set| set.tiles.iter().map(|tile| tile.cel_id.clone())).collect();
    let mut remap = BTreeMap::<String, TileResize>::new();
    let mut serial = 0;
    let store = &project.tile_pixel_store;
    for set in manifest.tilesets.iter_mut().filter(|set| active.contains(set.id.as_str())) {
        let old = (set.tile_w, set.tile_h);
        let size = (tile_side(old.0, manifest.width, new.0)?, tile_side(old.1, manifest.height, new.1)?);
        for tile in &mut set.tiles {
            if let Some(rect) = &mut tile.collision_rect {
                let rx = f64::from(size.0) / f64::from(old.0);
                let ry = f64::from(size.1) / f64::from(old.1);
                rect.x *= rx;
                rect.y *= ry;
                rect.w *= rx;
                rect.h *= ry;
            }
            let id = &mut tile.cel_id;
            if let Some(plan) = remap.get(id) {
                *id = plan.target.clone();
                continue;
            }
            let target = if inactive_pixels.contains(id) { unused_id(store, &mut serial) } else { id.clone() };
            remap.insert(id.clone(), TileResize { target: target.clone(), old, size });
            *id = target;
        }
        (set.tile_w, set.tile_h) = size;
    }
    let grid = &mut manifest.tile_config;
    grid.grid_w = scaled(grid.grid_w, manifest.width, new.0);
    grid.grid_h = scaled(grid.grid_h, manifest.height, new.1);
    Ok(remap)
}
