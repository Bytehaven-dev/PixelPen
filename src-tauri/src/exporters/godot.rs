use std::collections::HashMap;
use std::fmt::Write;

use serde_json::json;

use super::tiled::{TileTopology, PEERS};
use super::{json_bytes, slice_borders, SheetExport};
use crate::atlas::{Rect, TileSheet};
use crate::schema::AutoTileMode;

pub fn sprite_frames(export: &SheetExport<'_>, res_prefix: Option<&str>) -> Vec<u8> {
    let mut text = String::from("[gd_resource type=\"SpriteFrames\" format=3]\n\n");
    texture(
        &mut text,
        &export.image(),
        export.normal_image().as_deref(),
        export.specular_image().as_deref(),
        res_prefix,
    );

    let mut subresources = HashMap::new();
    let mut frame_ids = Vec::with_capacity(export.atlas.frames.len());
    for (i, frame) in export.atlas.frames.iter().enumerate() {
        let key = (frame.slot, frame.trim_rect, frame.source_size);
        let id = subresources.entry(key).or_insert_with(|| {
            let id = format!("Frame_{i}");
            let margin = Rect {
                x: frame.trim_rect.x,
                y: frame.trim_rect.y,
                w: frame.source_size.w - frame.region.w,
                h: frame.source_size.h - frame.region.h,
            };
            writeln!(text, "[sub_resource type=\"AtlasTexture\" id=\"{id}\"]").unwrap();
            writeln!(text, "atlas = SubResource(\"AtlasCanvas\")").unwrap();
            writeln!(text, "region = {}", rect(frame.region)).unwrap();
            writeln!(text, "margin = {}", rect(margin)).unwrap();
            writeln!(text, "filter_clip = true\n").unwrap();
            id
        });
        frame_ids.push(id.clone());
    }

    text.push_str("[resource]\nanimations = [");
    let speed = f64::from(export.manifest.fps);
    for (animation_index, clip) in export.clips.iter().enumerate() {
        if animation_index != 0 {
            text.push(',');
        }
        text.push_str("\n{\n\"frames\": [");
        for (index, &frame_index) in clip.frame_indices.iter().enumerate() {
            if index != 0 {
                text.push(',');
            }
            let frame = export.atlas.frames[frame_index];
            let duration =
                f64::from(export.manifest.frames[frame.source_index].duration_ms) * speed / 1000.0;
            let id = &frame_ids[frame_index];
            write!(
                text,
                "\n{{\"duration\": {duration:.12}, \"texture\": SubResource(\"{id}\")}}"
            )
            .unwrap();
        }
        write!(
            text,
            "\n],\n\"loop\": {},\n\"name\": &{},\n\"speed\": {speed:.1}\n}}",
            clip.looping,
            quoted(&clip.name)
        )
        .unwrap();
    }
    text.push_str("\n]\n");
    text.into_bytes()
}

pub fn sprite_metadata(export: &SheetExport<'_>) -> Result<Vec<u8>, String> {
    let (x, y) = export.pivot_px();
    json_bytes(&json!({
        "schemaVersion": "1.0", "image": export.image(),
        "normalImage": export.normal_image(), "lutImage": export.lut_image(),
        "emissionImage": export.emission_image(), "specularImage": export.specular_image(),
        "coordinateSpace": "sourcePixelsTopLeft", "fps": export.manifest.fps,
        "pivot": {"x": x, "y": y}, "slice9": slice_borders(export.slice9()?),
        "animations": export.engine_clips(), "frames": export.top_left_frames(),
    }))
}

pub fn tileset(
    base: &str,
    tiles: &TileSheet,
    topology: &TileTopology,
    res_prefix: Option<&str>,
    has_lut: bool,
) -> Vec<u8> {
    let mut text = String::from("[gd_resource type=\"TileSet\" format=3]\n\n");
    let diffuse = format!("{base}.png");
    let normal = tiles.normal_sheet.as_ref().map(|_| format!("{base}_n.png"));
    let specular = tiles
        .specular_sheet
        .as_ref()
        .map(|_| format!("{base}_s.png"));
    texture(
        &mut text,
        &diffuse,
        normal.as_deref(),
        specular.as_deref(),
        res_prefix,
    );
    let cell = format!("Vector2i({}, {})", tiles.cell.w, tiles.cell.h);
    text.push_str("[sub_resource type=\"TileSetAtlasSource\" id=\"TileAtlas\"]\ntexture = SubResource(\"AtlasCanvas\")\n");
    writeln!(text, "texture_region_size = {cell}").unwrap();
    writeln!(
        text,
        "margins = Vector2i({0}, {0})\nseparation = Vector2i({1}, {1})",
        tiles.margin, tiles.spacing
    )
    .unwrap();
    for slot in 0..tiles.count {
        let x = slot % tiles.columns;
        let y = slot / tiles.columns;
        writeln!(text, "{x}:{y}/0 = 0").unwrap();
        if let Some(&mask) = topology.masks.get(slot as usize) {
            writeln!(text, "{x}:{y}/0/terrain_set = 0\n{x}:{y}/0/terrain = 0").unwrap();
            for (bit, name) in PEERS.iter().enumerate() {
                if topology.mode == AutoTileMode::Blob16 && bit % 2 == 1 {
                    continue;
                }
                let terrain_id = if mask & (1 << bit) == 0 { -1 } else { 0 };
                writeln!(text, "{x}:{y}/0/terrains_peering_bit/{name} = {terrain_id}").unwrap();
            }
        }
    }

    writeln!(text, "\n[resource]\ntile_size = {cell}").unwrap();
    if topology.mode != AutoTileMode::None {
        let mode = if topology.mode == AutoTileMode::Blob16 {
            2
        } else {
            0
        };
        writeln!(text, "terrain_set_0/mode = {mode}\nterrain_set_0/terrain_0/name = \"Terrain\"\nterrain_set_0/terrain_0/color = Color(0.376, 0.580, 0.369, 1)").unwrap();
    }
    text.push_str("sources/0 = SubResource(\"TileAtlas\")\n");
    if has_lut {
        writeln!(
            text,
            "metadata/pixelpen_lut_image = {}",
            quoted(&format!("{base}_lut.png"))
        )
        .unwrap();
    }
    text.into_bytes()
}

fn texture(
    text: &mut String,
    diffuse: &str,
    normal: Option<&str>,
    specular: Option<&str>,
    prefix: Option<&str>,
) {
    let path = |name: &str| resource_path(name, prefix);
    writeln!(
        text,
        "[ext_resource type=\"Texture2D\" path={} id=\"Diffuse\"]",
        path(diffuse)
    )
    .unwrap();
    if let Some(normal) = normal {
        writeln!(
            text,
            "[ext_resource type=\"Texture2D\" path={} id=\"Normal\"]",
            path(normal)
        )
        .unwrap();
    }
    if let Some(specular) = specular {
        writeln!(
            text,
            "[ext_resource type=\"Texture2D\" path={} id=\"Specular\"]",
            path(specular)
        )
        .unwrap();
    }
    text.push_str("\n[sub_resource type=\"CanvasTexture\" id=\"AtlasCanvas\"]\ndiffuse_texture = ExtResource(\"Diffuse\")\n");
    if normal.is_some() {
        text.push_str("normal_texture = ExtResource(\"Normal\")\n");
    }
    if specular.is_some() {
        text.push_str("specular_texture = ExtResource(\"Specular\")\n");
    }
    text.push_str("texture_filter = 1\n\n");
}

pub(super) fn resource_path(name: &str, prefix: Option<&str>) -> String {
    if let Some(prefix) = prefix.filter(|prefix| !prefix.is_empty()) {
        let prefix = prefix.replace('\\', "/");
        let separator = if prefix.ends_with('/') { "" } else { "/" };
        return quoted(&format!("{prefix}{separator}{name}"));
    }
    quoted(name)
}

pub(super) fn quoted(input: &str) -> String {
    serde_json::to_string(input).expect("serializing a string cannot fail")
}

fn rect(rect: Rect) -> String {
    format!("Rect2({}, {}, {}, {})", rect.x, rect.y, rect.w, rect.h)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::exporters::test_support::{context, fixture_atlas, project, test_clips};

    #[test]
    fn pivot_overrides_use_the_source_frame_and_keep_the_document_default() {
        let mut project = project();
        project.manifest.metadata.frame_pivots.insert(
            1,
            crate::schema::Pivot {
                x: 5.25,
                y: 7.5,
                normalized: false,
            },
        );
        let atlas = fixture_atlas(false);
        let clips = test_clips();
        let export = context(&project, &atlas, &clips);
        let godot: serde_json::Value =
            serde_json::from_slice(&sprite_metadata(&export).unwrap()).unwrap();
        assert_eq!(godot["pivot"], json!({"x":12.0,"y":12.0}));
        assert_eq!(godot["frames"][1]["pivot"], json!({"x":5.25,"y":7.5}));
        assert_eq!(godot["frames"][2]["pivot"], godot["pivot"]);

        let unity: serde_json::Value =
            serde_json::from_slice(&crate::exporters::unity::serialize(&export, None).unwrap())
                .unwrap();
        let actual = &unity["frames"][1]["pivot"];
        assert!((actual["x"].as_f64().unwrap() - (5.25 - 2.0) / 45.0).abs() < 1e-9);
        assert!((actual["y"].as_f64().unwrap() - (46.0 - 7.5) / 45.0).abs() < 1e-9);

        let unreal: serde_json::Value =
            serde_json::from_slice(&crate::exporters::unreal::sprites(&export).unwrap()).unwrap();
        assert_eq!(
            unreal["frames"]["Fixture_02"]["pivot"],
            json!({"x":5.25/48.0,"y":7.5/48.0})
        );
        let aseprite: serde_json::Value = serde_json::from_slice(
            &crate::exporters::aseprite::serialize(&export, export.aseprite_format).unwrap(),
        )
        .unwrap();
        assert_eq!(
            aseprite["frames"]["Fixture_02.png"]["pivot"],
            godot["frames"][1]["pivot"]
        );
        assert_eq!(aseprite["meta"]["slices"][0]["keys"][2]["frame"], 2);
    }

    #[test]
    fn spriteframes_have_closed_resource_references_and_exact_multi_tag_timing() {
        let project = project();
        let atlas = fixture_atlas(true);
        let clips = test_clips();
        let export = context(&project, &atlas, &clips);
        let text = String::from_utf8(sprite_frames(&export, Some("res://sprites"))).unwrap();
        assert!(text.starts_with("[gd_resource type=\"SpriteFrames\" format=3]"));
        assert!(text.contains("texture_filter = 1"));
        assert!(text.contains("path=\"res://sprites/Fixture_n.png\""));
        assert!(text.contains("margin = Rect2(2, 1, 3, 3)"));
        assert!(text.contains("\"loop\": false,\n\"name\": &\"reverse\""));
        let ids: BTreeSet<_> = text
            .lines()
            .filter(|line| line.starts_with("[sub_resource "))
            .map(|line| {
                line.split(" id=\"")
                    .nth(1)
                    .unwrap()
                    .split('"')
                    .next()
                    .unwrap()
            })
            .collect();
        let references: BTreeSet<_> = text
            .split("SubResource(\"")
            .skip(1)
            .map(|token| token.split('"').next().unwrap())
            .collect();
        assert_eq!(ids, references);
        let durations: Vec<_> = text
            .lines()
            .filter_map(|line| {
                let value = line.strip_prefix("{\"duration\": ")?;
                Some(
                    value.split(',').next().unwrap().parse::<f64>().unwrap() * 1000.0
                        / f64::from(project.manifest.fps),
                )
            })
            .collect();
        for (observed, expected) in durations.into_iter().zip([45., 80., 155., 80., 80., 45.]) {
            assert!((observed - expected).abs() < 1e-8);
        }
        assert_eq!(text.matches("{\"duration\": ").count(), 6);
        let meta: serde_json::Value =
            serde_json::from_slice(&sprite_metadata(&export).unwrap()).unwrap();
        assert_eq!(meta["animations"][0]["frameIndices"], json!([0, 1, 2, 1]));
        assert_eq!(meta["frames"][0]["offset"], json!({"x": 12.0, "y": 12.0}));
    }
}
