//! Frame edits share the timeline's source-index semantics. Material maps use
//! frame IDs instead, and indexed tile grids never share a buffer with RGBA.
use super::{
    frame_duration_ms, prune_unused_cels, unique_cel_id, unique_id, FileResult, Frame, LayerKind,
    Project, ProjectManifest, MAX_FRAMES,
};
use std::collections::{BTreeMap, BTreeSet};

fn edit_materials(manifest: &mut ProjectManifest, mut edit: impl FnMut(&mut BTreeMap<String, String>)) {
    if let Some(maps) = &mut manifest.material_maps {
        edit(&mut maps.cels.normal);
        edit(&mut maps.cels.emission);
        edit(&mut maps.cels.specular);
        manifest.normal_map = maps.to_normal_map();
    } else {
        edit(&mut manifest.normal_map.cels);
    }
}

// Blank insertion extends only a span that straddles the new position.
// Copying a source outside a span can instead split a box into two runs.
fn ranges(origins: &[Option<usize>], from: usize, to: usize) -> Vec<(usize, usize)> {
    let mut result: Vec<(usize, usize)> = Vec::new();
    for (i, source) in origins.iter().enumerate() {
        if !source.map_or(from < i && i <= to, |n| (from..=to).contains(&n)) {
            continue;
        }
        match result.last_mut() {
            Some((_, end)) if *end + 1 == i => *end = i,
            _ => result.push((i, i)),
        }
    }
    result
}

fn remap_keys<T: Copy>(keys: &mut BTreeMap<usize, T>, origins: &[Option<usize>]) {
    if !keys.is_empty() {
        *keys = origins.iter().enumerate().filter_map(|(i, &source)| {
            keys.get(&source?).map(|&value| (i, value))
        }).collect();
    }
}

fn remap_metadata(
    manifest: &mut ProjectManifest, origins: &[Option<usize>],
    duplicate: Option<(usize, usize)>, serial: &mut usize,
) {
    manifest.tags.retain_mut(|tag| {
        let mapped = ranges(origins, tag.from, tag.to);
        let (Some(&(from, _)), Some(&(_, to))) = (mapped.first(), mapped.last()) else {
            return false;
        };
        tag.from = from;
        tag.to = to;
        true
    });
    let meta = &mut manifest.metadata;
    let mut used: BTreeSet<_> = meta.boxes.iter().map(|b| b.id.clone())
        .chain(meta.sockets.iter().map(|s| s.id.clone())).collect();
    for mut item in std::mem::take(&mut meta.boxes) {
        let mut mapped = ranges(origins, item.from_frame, item.to_frame).into_iter();
        let Some((from, to)) = mapped.next() else { continue };
        item.from_frame = from;
        item.to_frame = to;
        let first_idx = meta.boxes.len();
        meta.boxes.push(item);
        for (from_frame, to_frame) in mapped {
            let mut part = meta.boxes[first_idx].clone();
            part.id = unique_id("box", serial, |id| used.contains(id));
            used.insert(part.id.clone());
            part.from_frame = from_frame;
            part.to_frame = to_frame;
            meta.boxes.push(part);
        }
    }
    remap_keys(&mut meta.frame_pivots, origins);
    for layer in &mut manifest.layers {
        remap_keys(&mut layer.frame_order, origins);
    }
    for attachment in &mut meta.socket_attachments {
        remap_keys(&mut attachment.frame_order, origins);
    }
    for socket in &mut meta.sockets {
        let keys = &mut socket.keyframes;
        // An unkeyed source may hold a different pose from its new predecessor.
        let held = duplicate.and_then(|(at, src)| {
            keys.range(..=src).next_back().map(|(_, &pose)| (at, pose))
        });
        remap_keys(keys, origins);
        if let Some((at, pose)) = held {
            if keys.range(..=at).next_back().map(|(_, &key)| key) != Some(pose) {
                keys.insert(at, pose);
            }
        }
    }
}

pub(super) fn insert(
    project: &mut Project, index: Option<usize>, duration: Option<u32>,
    source: Option<usize>, linked: bool, serial: &mut usize,
) -> FileResult<String> {
    let count = project.manifest.frames.len();
    if count >= MAX_FRAMES {
        return Err(format!("帧数已达上限 {MAX_FRAMES}。").into());
    }
    let at = index.unwrap_or(count);
    if at > count {
        return Err("插入帧索引越界。 / Frame insertion index out of bounds.".into());
    }
    if let Some(d) = duration {
        if !(crate::schema::MIN_FRAME_MS..=10000).contains(&d) {
            return Err(crate::project_io::Kind::InvalidArgs
                .error("帧时长须在 10 到 10000 毫秒之间。"));
        }
    }
    let id = unique_id("frame", serial, |cand| project.manifest.frames.iter().any(|f| f.id == cand));
    let mut rgba = BTreeMap::new();
    let mut grids = BTreeMap::new();
    let mut frame = if let Some(src) = source {
        let mut copy = project.manifest.frames.get(src).ok_or("duplicateFrom 帧索引越界。")?.clone();
        let tile_layers: BTreeSet<_> = project.manifest.layers.iter()
            .filter(|l| l.kind == LayerKind::Tilemap).map(|l| l.id.as_str()).collect();
        // Allocate IDs first. The final layout must fit before cloning any pixels.
        let mut materials = project.manifest.effective_material_maps().into_owned();
        let mut copy_id = |old: &String, tile: bool| {
            if linked { return old.clone(); }
            let copies = if tile { &mut grids } else { &mut rgba };
            copies.entry(old.clone()).or_insert_with(|| {
                unique_cel_id(project, if tile { "tilemap" } else { "cel" }, serial)
            }).clone()
        };
        for (layer, cel) in &mut copy.cels {
            *cel = copy_id(cel, tile_layers.contains(layer.as_str()));
        }
        for channel in [&mut materials.cels.normal, &mut materials.cels.emission, &mut materials.cels.specular] {
            if let Some(old) = channel.get(&copy.id) {
                channel.insert(id.clone(), copy_id(old, false));
            }
        }
        if project.manifest.material_maps.is_some() {
            project.manifest.set_material_maps(materials);
        } else {
            project.manifest.normal_map = materials.to_normal_map();
        }
        copy.id.clone_from(&id);
        copy
    } else {
        Frame {
            id: id.clone(), duration_ms: frame_duration_ms(project.manifest.fps),
            cels: BTreeMap::new(), events: Vec::new(), marker: None,
        }
    };
    frame.duration_ms = duration.unwrap_or(frame.duration_ms);
    let manifest = &mut project.manifest;
    manifest.frames.insert(at, frame);
    manifest.active_frame += usize::from(at <= manifest.active_frame);
    let mut origins: Vec<_> = (0..count).map(Some).collect();
    origins.insert(at, source);
    remap_metadata(manifest, &origins, source.map(|src| (at, src)), serial);
    if !rgba.is_empty() || !grids.is_empty() {
        manifest.validated_buffers()?;
        prune_unused_cels(project);
        for (old, new) in rgba {
            let pixels = project.cel_store.get(&old).ok_or("源 Cel 像素缺失。")?.clone();
            project.cel_store.insert(new, pixels);
        }
        for (old, new) in grids {
            let cells = project.tilemap_store.get(&old).ok_or("源瓦片地图缺失。 / Missing tilemap.")?.clone();
            project.tilemap_store.insert(new, cells);
        }
    }
    Ok(format!("addFrame -> #{at} ({id})"))
}

pub(super) fn remove(project: &mut Project, at: usize, serial: &mut usize) -> FileResult<String> {
    let manifest = &mut project.manifest;
    let count = manifest.frames.len();
    if count <= 1 {
        return Err("工程至少需要保留 1 帧。".into());
    }
    if at >= count {
        return Err("帧索引越界。".into());
    }
    let removed = manifest.frames.remove(at);
    let active = manifest.active_frame;
    manifest.active_frame = (active - usize::from(at < active)).min(count - 2);
    edit_materials(manifest, |channel| { channel.remove(&removed.id); });
    let origins: Vec<_> = (0..count).filter(|&n| n != at).map(Some).collect();
    remap_metadata(manifest, &origins, None, serial);
    Ok(format!("removeFrame -> #{at} ({})", removed.id))
}
