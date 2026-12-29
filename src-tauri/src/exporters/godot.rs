use crate::project_io::FileResult;
use std::collections::HashMap;
use std::fmt::Write;

use serde_json::json;

use super::tiled::{TileTopology, PEERS};
use super::{slice_borders, SheetExport};
use crate::atlas::{Rect, TileSheet};
use crate::schema::AutoTileMode;

pub const EMISSION_SCENE_SUFFIX: &str = "_pbr.tscn";
const EMISSION_SHADER: &str =
    include_str!("../../../plugins/godot/addons/pixelpen_runtime/pixelpen_pbr_emission.gdshader");
const PALETTE_SHADER: &str =
    include_str!("../../../plugins/godot/addons/pixelpen_runtime/pixelpen_palette_swap.gdshader");
const SHADER_LICENSE: &str =
    include_str!("../../../plugins/godot/addons/pixelpen_runtime/LICENSE.md");
const EMISSION_SYNC: &str = include_str!("godot_emission.gd");

/// Convert resolved PixelPen strength/smoothness to achromatic specular RGB
/// and shininess in A. Diffuse retains the silhouette's actual coverage.
pub(crate) fn pack_canvas_specular(pixels: &mut [u8]) {
    for p in pixels.chunks_exact_mut(4) {
        if p[3] != 0 {
            p[3] = p[1];
            p[1] = p[0];
            p[2] = p[0];
        }
    }
}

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

pub(crate) fn generated_scene(base: &str, text: &str) -> bool {
    // Before fingerprints, only accept the complete generated scene, including
    // its bindings and embedded code. Recover variable fields from the old pose.
    let legacy = || -> Option<String> {
        let frames = text.lines().nth(2)?.strip_prefix("[ext_resource type=\"SpriteFrames\" path=")?
            .strip_suffix(" id=\"Frames\"]")?;
        let path = serde_json::from_str::<String>(frames).ok()?;
        let prefix = path.strip_suffix(&format!("{base}.tres"))?;
        let (x, y) = text.lines().find_map(|line| line.strip_prefix("offset = Vector2("))?
            .strip_suffix(')')?.split_once(", ")?;
        let tag = text.lines().find_map(|line| line.strip_prefix("animation = &"))?;
        let animation = serde_json::from_str::<String>(tag).ok()?;
        Some(scene_text(
            base, Some(prefix), text.lines().any(|line| line.ends_with(" id=\"Emission\"]")),
            text.lines().any(|line| line.ends_with(" id=\"Indices\"]")),
            (x.parse().ok()?, y.parse().ok()?), &animation,
            text.lines().any(|line| line.starts_with("autoplay = ")),
        ))
    };
    // The embedded scripts may themselves use CRLF on Windows.
    legacy().is_some_and(|scene| text.replace("\\r\\n", "\\n").lines()
        .eq(scene.replace("\\r\\n", "\\n").lines()))
}

pub fn emission_scene(export: &SheetExport<'_>, prefix: Option<&str>) -> Option<Vec<u8>> {
    export.emission_image()?;
    sprite_scene(export, prefix)
}

/// A previously exported scene may already be instanced by the game. Keep
/// its nodes and optional runtime binding even when the glow is turned off.
pub(crate) fn sprite_scene(export: &SheetExport<'_>, prefix: Option<&str>) -> Option<Vec<u8>> {
    let clip = export.clips.first()?;
    // Match the runtime's default pose before it applies any per-frame pivots.
    let (px, py) = export.pivot_px();
    let x = f64::from(export.manifest.width * export.scale) * 0.5 - px;
    let y = f64::from(export.manifest.height * export.scale) * 0.5 - py;
    Some(scene_text(
        export.base, prefix, export.emission_image().is_some(), export.has_lut,
        (x, y), &clip.name, clip.frame_indices.len() > 1,
    ).into_bytes())
}

fn scene_text(
    base: &str, prefix: Option<&str>, emission: bool, has_lut: bool,
    (x, y): (f64, f64), animation: &str, autoplay: bool,
) -> String {
    let mut text = String::from("[gd_scene format=3]\n\n");
    let mut external = |kind: &str, file: &str, id: &str| {
        writeln!(
            text,
            r#"[ext_resource type="{kind}" path={} id="{id}"]"#,
            resource_path(file, prefix)
        )
        .unwrap();
    };
    external("SpriteFrames", &format!("{base}.tres"), "Frames");
    if emission {
        external("Texture2D", &format!("{base}_e.png"), "Emission");
    }
    if has_lut {
        external("Texture2D", &format!("{base}.png"), "Indices");
        external("Texture2D", &format!("{base}_lut.png"), "Palette");
    }

    let palette_inputs = r#"shader_parameter/index_texture = ExtResource("Indices")
shader_parameter/lut_texture = ExtResource("Palette")
shader_parameter/skin_index = 0
"#;
    if has_lut {
        // Decode the index atlas before the standard CanvasTexture light pass.
        let lit = PALETTE_SHADER.replace("render_mode unshaded;", "");
        write!(text, r#"
[sub_resource type="Shader" id="Decode"]
code = {}

[sub_resource type="ShaderMaterial" id="Skin"]
resource_local_to_scene = true
shader = SubResource("Decode")
{palette_inputs}"#, quoted(&lit)).unwrap();
    }
    if emission {
        let shader = format!("/* PixelPen shaders\n{SHADER_LICENSE}\n*/\n{EMISSION_SHADER}");
        writeln!(text, r#"
[sub_resource type="Shader" id="Light"]
code = {}

[sub_resource type="ShaderMaterial" id="Glow"]
resource_local_to_scene = true
shader = SubResource("Light")
shader_parameter/emission_only = true
shader_parameter/emission_texture = ExtResource("Emission")
shader_parameter/emission_strength = 1.0"#, quoted(&shader)).unwrap();
        if has_lut {
            text.push_str("shader_parameter/use_palette_lut = true\n");
            text.push_str(palette_inputs);
        }
    }
    // User names are scene data only. Never interpolate project data into code.
    writeln!(text, r#"
[sub_resource type="GDScript" id="Sync"]
script/source = {}

[node name="PixelPenSprite" type="AnimatedSprite2D"]
texture_filter = 1
sprite_frames = ExtResource("Frames")"#, quoted(EMISSION_SYNC)).unwrap();
    if has_lut {
        text.push_str("material = SubResource(\"Skin\")\n");
    }
    writeln!(text, "offset = Vector2({x}, {y})").unwrap();
    writeln!(text, "animation = &{}", quoted(animation)).unwrap();
    if autoplay {
        writeln!(text, "autoplay = {}", quoted(animation)).unwrap();
    }
    text.push_str(r#"
[node name="PixelPenEmission" type="Sprite2D" parent="."]
"#);
    if emission {
        text.push_str("material = SubResource(\"Glow\")\n");
    } else {
        text.push_str("visible = false\n");
    }
    text.push_str(r#"script = SubResource("Sync")
metadata/_pixelpen_embedded = true

"#);
    for signal in ["frame_changed", "animation_changed", "sprite_frames_changed"] {
        writeln!(text, r#"[connection signal="{signal}" from="." to="PixelPenEmission" method="_sync_frame"]"#).unwrap();
    }
    text
}

#[cfg(test)]
pub fn sprite_metadata(export: &SheetExport<'_>) -> FileResult<Vec<u8>> {
    super::json_bytes(&sprite_descriptor(export)?)
}

pub(crate) fn sprite_descriptor(export: &SheetExport<'_>) -> FileResult<serde_json::Value> {
    let (x, y) = export.pivot_px();
    Ok(json!({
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
        // Godot's default of 1.0 can hide differences between specular maps under a point light.
        text.push_str("specular_shininess = 0.5\n");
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
    fn emission_scene_reuses_sprite_frames_and_embeds_only_static_code() {
        let project = project();
        let mut clips = test_clips();
        clips[0].name = "行走 \"夜\"\n二".into();
        let mut atlas = fixture_atlas(true);
        assert!(emission_scene(&context(&project, &atlas, &clips), None).is_none());
        atlas.emission_sheet = Some(atlas.sheet.clone());
        let scene = emission_scene(&context(&project, &atlas, &clips), None).unwrap();
        let scene = String::from_utf8(scene).unwrap();
        assert!(scene.contains("path=\"Fixture.tres\""));
        assert!(scene.contains("path=\"Fixture_e.png\""));
        assert!(scene.contains("shader_parameter/emission_only = true"));
        assert!(scene.contains("resource_local_to_scene = true"));
        assert!(scene.contains("metadata/_pixelpen_embedded = true"));
        assert!(scene.contains("offset = Vector2(12, 12)"));
        assert!(scene.contains("bind_exported_sprite"));
        assert!(scene.contains(&format!("animation = &{}", quoted(&clips[0].name))));
        assert!(scene.contains(&format!("autoplay = {}", quoted(&clips[0].name))));
        assert!(scene.contains(&format!("script/source = {}", quoted(EMISSION_SYNC))));
        assert!(!scene.contains("addons/") && !scene.contains(".meta.json"));
        assert!(!scene.contains("_lut.png"));
    }

    #[test]
    fn emission_scene_handles_single_frame_and_indexed_atlases_in_subfolders() {
        let project = project();
        let mut clips = test_clips();
        clips[0].frame_indices.truncate(1);
        let mut atlas = fixture_atlas(false);
        atlas.emission_sheet = Some(atlas.sheet.clone());
        let mut export = context(&project, &atlas, &clips);
        export.has_lut = true;
        let scene = String::from_utf8(emission_scene(&export, Some("res://道具/")).unwrap()).unwrap();
        for suffix in [".tres", "_e.png", ".png", "_lut.png"] {
            assert!(scene.contains(&format!("path=\"res://道具/Fixture{suffix}\"")));
        }
        assert_eq!(scene.matches("shader_parameter/lut_texture = ").count(), 2);
        assert!(scene.contains("shader_parameter/use_palette_lut = true"));
        assert!(!scene.contains("autoplay = "));
    }

    #[test]
    fn sprite_frames_and_tilesets_set_shininess_only_with_a_specular_map() {
        let project = project();
        let clips = test_clips();
        let topology = TileTopology::new(AutoTileMode::None, 1, 1).unwrap();
        for (normal, specular) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut atlas = fixture_atlas(normal);
            atlas.specular_sheet = specular.then(|| atlas.sheet.clone());
            let frames = sprite_frames(&context(&project, &atlas, &clips), None);
            let tiles = TileSheet {
                cell: atlas.size(),
                sheet: atlas.sheet,
                normal_sheet: atlas.normal_sheet,
                emission_sheet: None,
                specular_sheet: atlas.specular_sheet,
                columns: 1,
                count: 1,
                margin: 0,
                spacing: 0,
            };
            let tile_set = tileset("Fixture", &tiles, &topology, None, false);
            for bytes in [frames, tile_set] {
                let text = String::from_utf8(bytes).unwrap();
                let canvas = text
                    .split("\n\n")
                    .find(|block| block.starts_with("[sub_resource type=\"CanvasTexture\""))
                    .unwrap();
                assert_eq!(text.contains("path=\"Fixture_s.png\" id=\"Specular\""), specular);
                assert_eq!(canvas.contains("normal_texture = ExtResource(\"Normal\")"), normal);
                if specular {
                    assert!(canvas.contains("specular_texture = ExtResource(\"Specular\")"));
                    assert!(canvas.lines().any(|line| line == "specular_shininess = 0.5"));
                } else {
                    assert!(!text.contains("specular_"));
                }
            }
        }
    }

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
