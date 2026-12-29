use crate::project_io::FileResult;
use serde_json::{json, Map};

use super::{json_bytes, slice_borders, SheetExport};

pub fn sprites(export: &SheetExport<'_>) -> FileResult<Vec<u8>> {
    let mut frames = Map::new();
    for frame in &export.atlas.frames {
        let (x, y) = export.frame_pivot_px(frame.source_index);
        frames.insert(export.frame_name(frame), json!({
            "frame": frame.region, "rotated": false,
            "trimmed": frame.trim_rect.x != 0 || frame.trim_rect.y != 0 || frame.region.size() != frame.source_size,
            "spriteSourceSize": frame.trim_rect, "sourceSize": frame.source_size,
            "pivot": { "x": x / f64::from(frame.source_size.w), "y": y / f64::from(frame.source_size.h) },
        }));
    }
    json_bytes(&json!({
        "frames": frames,
        "meta": {
            "app": "PixelPen", "version": "1.0", "image": export.image(),
            "format": "RGBA8888", "size": export.atlas.size(), "scale": "1",
        },
    }))
}

pub fn animation(export: &SheetExport<'_>) -> FileResult<Vec<u8>> {
    let (x, y) = export.pivot_px();
    json_bytes(&json!({
        "schemaVersion": "1.0", "image": export.image(),
        "spritesheet": format!("{}.paper2dsprites", export.base),
        "normalImage": export.normal_image(), "lutImage": export.lut_image(),
        "emissionImage": export.emission_image(), "specularImage": export.specular_image(),
        "coordinateSpace": "sourcePixelsTopLeft", "fps": export.manifest.fps,
        "pivot": {"x": x, "y": y}, "slice9": slice_borders(export.slice9()?),
        "tags": export.clips, "frames": export.top_left_frames(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::{context, fixture_atlas, project, test_clips};

    #[test]
    fn paper2d_hash_and_flipbook_reference_the_same_sprite_names() {
        let project = project();
        let atlas = fixture_atlas(false);
        let tags = test_clips();
        let context = context(&project, &atlas, &tags);
        let sheet: serde_json::Value = serde_json::from_slice(&sprites(&context).unwrap()).unwrap();
        let anim: serde_json::Value =
            serde_json::from_slice(&animation(&context).unwrap()).unwrap();
        let key = anim["frames"][0]["name"].as_str().unwrap();
        assert_eq!(sheet["frames"][key]["pivot"], json!({"x": 0.25, "y": 0.25}));
        assert_eq!(sheet["frames"][key]["trimmed"], true);
        assert_eq!(sheet["meta"]["image"], "Fixture.png");
        assert_eq!(anim["frames"][0]["durationMs"], 45);
        assert_eq!(anim["tags"][1]["frameIndices"], json!([1, 0]));
    }
}
