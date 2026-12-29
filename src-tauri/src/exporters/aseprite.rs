use crate::project_io::FileResult;
use serde_json::{json, Map, Value};

use super::{json_bytes, AsepriteFormat, SheetExport};
use crate::schema::{BlendMode, LayerKind};

// Imported slices are stored as one metadata box per visible key. Preserve
// separate source slices with the same name, including projects saved before
// the explicit group property was introduced.
fn named_slices(export: &SheetExport<'_>) -> Vec<Value> {
    let frames = &export.atlas.frames;
    let mut groups = std::collections::HashMap::new();
    let mut slices: Vec<(&str, Vec<(usize, usize, Value)>)> = Vec::new();
    let scaled = |n: f64| (n * f64::from(export.scale)).round() as i64;
    for area in &export.manifest.metadata.boxes {
        if area.props.get("asepriteSlice").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let start = frames.partition_point(|frame| frame.source_index < area.from_frame);
        let end = frames.partition_point(|frame| frame.source_index <= area.to_frame);
        if start >= end {
            continue;
        }
        let group = area.props.get("asepriteSliceId").and_then(Value::as_str).or_else(|| {
            let (id, _) = area.id.rsplit_once('-')?;
            id.starts_with("ase-slice-").then_some(id)
        });
        let index = *groups.entry((group, &area.name)).or_insert_with(|| {
            slices.push((&area.name, Vec::new()));
            slices.len() - 1
        });
        let rect = area.rect;
        let mut key = json!({
            "frame": start,
            "bounds": { "x": scaled(rect.x), "y": scaled(rect.y),
                "w": scaled(rect.w).max(1), "h": scaled(rect.h).max(1) }
        });
        for (field, coords) in [("center", &["x", "y", "w", "h"][..]), ("pivot", &["x", "y"][..])] {
            let Some(prop) = area.props.get(field) else { continue };
            let mut local = Map::new();
            for &coord in coords {
                if let Some(n) = prop[coord].as_f64() {
                    local.insert(coord.into(), json!(scaled(n)));
                }
            }
            if local.len() == coords.len() {
                key[field] = Value::Object(local);
            }
        }
        slices[index].1.push((start, end, key));
    }
    slices.into_iter().map(|(name, mut spans)| {
        spans.sort_by_key(|(start, _, _)| *start);
        let mut keys = Vec::new();
        let mut spans = spans.into_iter().peekable();
        while let Some((_, end, key)) = spans.next() {
            keys.push(key);
            // Zero-size keys hide the slice between visible spans.
            if end < spans.peek().map_or(frames.len(), |next| next.0) {
                keys.push(json!({ "frame": end, "bounds": { "x": 0, "y": 0, "w": 0, "h": 0 } }));
            }
        }
        json!({ "name": name, "color": "#000000ff", "keys": keys })
    }).collect()
}

pub fn serialize(export: &SheetExport<'_>, format: AsepriteFormat) -> FileResult<Vec<u8>> {
    let mut array = Vec::new();
    let mut hash = Map::new();
    for frame in &export.atlas.frames {
        let filename = format!("{}.png", export.frame_name(frame));
        let (x, y) = export.frame_pivot_px(frame.source_index);
        let mut record = json!({
            "frame": frame.region, "rotated": false,
            "trimmed": frame.trim_rect.x != 0 || frame.trim_rect.y != 0 || frame.region.size() != frame.source_size,
            "spriteSourceSize": frame.trim_rect, "sourceSize": frame.source_size,
            "duration": export.manifest.frames[frame.source_index].duration_ms,
            "pivot": { "x": x, "y": y },
        });
        match format {
            AsepriteFormat::Hash => {
                hash.insert(filename, record);
            }
            AsepriteFormat::Array => {
                record["filename"] = json!(filename);
                array.push(record);
            }
        }
    }

    let tags: Vec<_> = export
        .clips
        .iter()
        .map(|tag| {
            let mut entry = json!({
                "name": tag.name, "from": tag.from, "to": tag.to, "direction": tag.direction,
                "color": tag.color,
            });
            if tag.plays != 0 {
                entry["repeat"] = json!(tag.plays.to_string());
            }
            entry
        })
        .collect();
    let layers: Vec<_> = export
        .layers()
        .map(|layer| {
            let parent = layer
                .parent_id
                .as_ref()
                .and_then(|id| export.layers().find(|parent| &parent.id == id))
                .map(|parent| &parent.name);
            let blend_mode = match layer.blend_mode {
                BlendMode::SoftLight => json!("soft_light"),
                BlendMode::ColorDodge => json!("color_dodge"),
                BlendMode::ColorBurn => json!("color_burn"),
                BlendMode::Add => json!("addition"),
                mode => json!(mode),
            };
            let mut record = json!({
                "name": layer.name,
                "opacity": (u32::from(layer.opacity) * 255 + 50) / 100,
                "blendMode": blend_mode,
            });
            if let Some(parent) = parent {
                record["group"] = json!(parent);
            }
            if layer.kind == LayerKind::Group {
                record["type"] = json!("group");
            }
            record
        })
        .collect();
    let canvas = export.canvas_size();
    let slice = export.slice9()?;
    let mut keys = Vec::new();
    let mut previous = None;
    for (index, frame) in export.atlas.frames.iter().enumerate() {
        let pivot = export.frame_pivot_px(frame.source_index);
        if previous == Some(pivot) {
            continue;
        }
        previous = Some(pivot);
        let mut key = json!({
            "frame": index, "bounds": { "x": 0, "y": 0, "w": canvas.w, "h": canvas.h },
            "pivot": { "x": pivot.0.round() as i64, "y": pivot.1.round() as i64 },
        });
        if let Some(slice) = slice {
            key["center"] = json!({ "x": slice.l, "y": slice.t,
                "w": canvas.w - slice.l - slice.r, "h": canvas.h - slice.t - slice.b });
        }
        keys.push(key);
    }
    let mut slices = vec![json!({ "name": "PixelPen", "color": "#000000ff", "keys": keys })];
    slices.extend(named_slices(export));
    let frames = match format {
        AsepriteFormat::Hash => Value::Object(hash),
        AsepriteFormat::Array => Value::Array(array),
    };
    json_bytes(&json!({
        "frames": frames,
        "meta": {
            "app": "PixelPen", "version": "3.0", "image": export.image(), "format": "RGBA8888",
            "size": export.atlas.size(), "scale": "1",
            "frameTags": tags, "layers": layers,
            "slices": slices,
            "normalImage": export.normal_image(), "emissionImage": export.emission_image(),
            "specularImage": export.specular_image(),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::{context, fixture_atlas, project, test_clips};

    #[test]
    fn hash_and_array_match_aseprite_frame_tag_and_slice_shape() {
        let project = project();
        let atlas = fixture_atlas(false);
        let clips = test_clips();
        let context = context(&project, &atlas, &clips);
        let hash: Value =
            serde_json::from_slice(&serialize(&context, AsepriteFormat::Hash).unwrap()).unwrap();
        let array: Value =
            serde_json::from_slice(&serialize(&context, AsepriteFormat::Array).unwrap()).unwrap();
        let name = array["frames"][0]["filename"].as_str().unwrap();
        for field in [
            "frame",
            "rotated",
            "trimmed",
            "spriteSourceSize",
            "sourceSize",
            "duration",
        ] {
            assert_eq!(hash["frames"][name][field], array["frames"][0][field]);
        }
        assert_eq!(hash["frames"][name]["duration"], 45);
        assert_eq!(hash["meta"]["app"], "PixelPen");
        assert_eq!(hash["meta"]["frameTags"][0]["direction"], "pingpong");
        assert_eq!(hash["meta"]["frameTags"][0]["to"], 2);
        assert!(hash["meta"]["layers"].as_array().unwrap().len() > 1);
        let slice = &hash["meta"]["slices"][0]["keys"][0];
        assert_eq!(slice["center"], json!({"x": 3, "y": 2, "w": 43, "h": 42}));
        assert_eq!(slice["pivot"], json!({"x": 12, "y": 12}));
    }
}
