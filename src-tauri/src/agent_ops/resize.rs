//! Canvas resize translates content. Tile indices and transform bits must move
//! together by whole cells, never by reinterpreting the same linear buffer.
use super::{unique_cel_id, FileResult, LayerKind, Project};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Grid {
    before: (u32, u32),
    after: (u32, u32),
    offset: (i32, i32),
}

impl Grid {
    fn tiles(self, (w, h): (u32, u32)) -> FileResult<Self> {
        let (x, y) = self.offset;
        if w == 0 || h == 0 || x % w as i32 != 0 || y % h as i32 != 0 {
            return Err(format!(
                "锚点偏移 ({x}, {y}) 未对齐 {w}×{h} 瓦片。请选择整格偏移或左上角锚点。 / Anchor offset must align to the {w}×{h} tile grid. Try topLeft."
            ).into());
        }
        let size = |(width, height): (u32, u32)| (width.div_ceil(w), height.div_ceil(h));
        Ok(Self {
            before: size(self.before), after: size(self.after),
            offset: (x / w as i32, y / h as i32),
        })
    }

    fn translate<T: Default + Copy>(self, source: &[T], stride: usize) -> FileResult<Vec<T>> {
        let (w, h) = self.before;
        let (cols, rows) = self.after;
        let (dx, dy) = self.offset;
        if source.len() != w as usize * h as usize * stride {
            return Err("源缓冲尺寸不符。 / Source buffer size mismatch.".into());
        }
        let mut out = vec![T::default(); cols as usize * rows as usize * stride];
        let (sx, sy) = ((-dx).max(0) as u32, (-dy).max(0) as u32);
        let (tx, ty) = (dx.max(0) as u32, dy.max(0) as u32);
        let len = (w - sx).min(cols - tx) as usize * stride;
        for row in 0..(h - sy).min(rows - ty) {
            let src = ((sy + row) * w + sx) as usize * stride;
            let dst = ((ty + row) * cols + tx) as usize * stride;
            out[dst..dst + len].copy_from_slice(&source[src..src + len]);
        }
        Ok(out)
    }
}

pub(super) fn buffers(
    project: &mut Project, after: (u32, u32), offset: (i32, i32), serial: &mut usize,
) -> FileResult<()> {
    let manifest = &project.manifest;
    let canvas = Grid { before: (manifest.width, manifest.height), after, offset };
    let mut tile_layers = BTreeMap::new();
    for layer in manifest.layers.iter().filter(|l| l.kind == LayerKind::Tilemap) {
        let set = manifest.tilesets.iter().find(|set| Some(&set.id) == layer.tileset_id.as_ref())
            .ok_or("缺少瓦片集。 / Missing tileset.")?;
        tile_layers.insert(layer.id.clone(), (set.tile_w, set.tile_h));
    }

    let mut canvas_ids = BTreeSet::new();
    let mut plans = BTreeMap::<String, BTreeMap<Grid, String>>::new();
    let mut bindings = Vec::new();
    for (i, frame) in manifest.frames.iter().enumerate() {
        for (layer, id) in &frame.cels {
            let Some(&size) = tile_layers.get(layer) else {
                canvas_ids.insert(id.clone());
                continue;
            };
            let grid = canvas.tiles(size)?;
            // Different tilesets can share the same old grid yet require
            // different grids after the edit. Preserve all compatible links.
            let plans = plans.entry(id.clone()).or_default();
            let first = plans.is_empty();
            let target = plans.entry(grid).or_insert_with(|| {
                if first { id.clone() } else { unique_cel_id(project, "tilemap", serial) }
            });
            if target != id {
                bindings.push((i, layer.clone(), target.clone()));
            }
        }
    }
    let maps = manifest.effective_material_maps();
    for channel in [&maps.cels.normal, &maps.cels.emission, &maps.cels.specular] {
        canvas_ids.extend(channel.values().cloned());
    }
    // A brush sharing a raster or material keeps its original size and pixels.
    let mut brushes = BTreeMap::new();
    for brush in &manifest.custom_brushes {
        if canvas_ids.contains(&brush.cel_id) {
            brushes.entry(brush.cel_id.clone()).or_insert_with(|| unique_cel_id(project, "brush", serial));
        }
    }
    let manifest = &mut project.manifest;
    for brush in &mut manifest.custom_brushes {
        if let Some(next) = brushes.get(&brush.cel_id) {
            brush.cel_id.clone_from(next);
        }
    }
    for (i, layer, id) in bindings {
        manifest.frames[i].cels.insert(layer, id);
    }
    (manifest.width, manifest.height) = after;
    // Check the whole destination budget before allocating the first buffer.
    manifest.validated_buffers()?;
    for id in canvas_ids {
        let src = project.cel_store.get_mut(&id).ok_or("源 Cel 像素缺失。")?;
        let next = canvas.translate(src, 4)?;
        let old = std::mem::replace(src, next);
        if let Some(brush) = brushes.remove(&id) {
            project.cel_store.insert(brush, old);
        }
    }
    for (id, targets) in plans {
        let source = project.tilemap_store.remove(&id).ok_or("源瓦片地图缺失。 / Missing tilemap.")?;
        for (grid, target) in targets {
            project.tilemap_store.insert(target, grid.translate(&source, 1)?);
        }
    }
    Ok(())
}
