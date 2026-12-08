use serde_json::{json, Map, Value};

use super::{json_bytes, AsepriteFormat, SheetExport};
use crate::schema::{BlendMode, LayerKind};

pub fn serialize(export: &SheetExport<'_>, format: AsepriteFormat) -> Result<Vec<u8>, String> {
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
            if !tag.looping {
                entry["repeat"] = json!("1");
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
            "slices": [{ "name": "PixelPen", "color": "#000000ff", "keys": keys }],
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
