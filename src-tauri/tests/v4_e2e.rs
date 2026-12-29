// Release acceptance via the real CLI and independent format readers.
use pixelpen_test_support::{project_io, schema};

#[path = "support/binary.rs"]
mod binary;

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fs::{self, File},
    io::{BufReader, Cursor, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Output},
};

use flate2::{write::ZlibEncoder, Compression};
use image::{
    codecs::{png::PngDecoder, webp::WebPDecoder},
    AnimationDecoder, RgbaImage,
};
use quick_xml::{events::Event, Reader};
use serde_json::{json, Value};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

fn cli(args: &[&OsStr]) -> Output {
    Command::new(binary::bin())
        .arg("--cli")
        .args(args)
        .output()
        .unwrap()
}

fn report(output: Output, code: i32) -> Value {
    assert_eq!(
        output.status.code(),
        Some(code),
        "stdout {}\nstderr {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn export(project: &Path, target: &str, extra: &[&str]) -> PathBuf {
    let dir = project.parent().unwrap().join(target);
    let mut args = vec![
        OsStr::new("export"),
        project.as_os_str(),
        OsStr::new("--target"),
        OsStr::new(target),
        OsStr::new("--out"),
        dir.as_os_str(),
        OsStr::new("--name"),
        OsStr::new("qa"),
    ];
    args.extend(extra.iter().map(OsStr::new));
    let result = report(cli(&args), 0);
    for entry in result.as_array().unwrap() {
        assert_eq!(entry["success"], true);
        for file in entry["files"].as_array().unwrap() {
            let file = Path::new(file.as_str().unwrap());
            assert!(file.is_file() && file.starts_with(&dir), "{file:?}");
        }
    }
    dir
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn zip_data(input: impl Read + std::io::Seek) -> BTreeMap<String, Vec<u8>> {
    let mut zip = ZipArchive::new(input).unwrap();
    (0..zip.len())
        .map(|index| {
            let mut entry = zip.by_index(index).unwrap();
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            (entry.name().unwrap().into_owned(), bytes)
        })
        .collect()
}

fn write_zip(path: &Path, manifest: &Value, entries: BTreeMap<String, Vec<u8>>) {
    let mut zip = ZipWriter::new(File::create(path).unwrap());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file("project.json", options).unwrap();
    zip.write_all(&serde_json::to_vec(manifest).unwrap())
        .unwrap();
    for (name, bytes) in entries {
        zip.start_file(name, options).unwrap();
        zip.write_all(&bytes).unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn only_pxp_ext_and_new_project_header_are_accepted() {
    let temp = tempfile::tempdir().unwrap();
    let fox = include_bytes!("../assets/fox.pxp");
    let project = project_io::read_project(Cursor::new(fox)).unwrap();
    let new_path = temp.path().join("fox.PXP");
    project_io::write_project(&new_path, &project).unwrap();
    assert_eq!(project_io::open_project(&new_path).unwrap(), project);
    let details = report(cli(&[OsStr::new("inspect"), new_path.as_os_str()]), 0);
    assert_eq!(details["version"], 1);

    let removed_suffix = temp.path().join("new-content.pxloom");
    assert!(project_io::write_project(&removed_suffix, &project).is_err());
    assert!(!removed_suffix.exists());
    fs::write(&removed_suffix, fox).unwrap();
    assert!(project_io::open_project(&removed_suffix).is_err());
    let output = cli(&[OsStr::new("inspect"), removed_suffix.as_os_str()]);
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains(".pxp"));

    let mut entries = zip_data(Cursor::new(fox));
    let mut header: Value = serde_json::from_slice(&entries.remove("project.json").unwrap()).unwrap();
    header["format"] = json!("pixel-loom");
    header["version"] = json!(3);
    let renamed = temp.path().join("old-3.pxp");
    write_zip(&renamed, &header, entries.clone());
    let old = report(cli(&[OsStr::new("inspect"), renamed.as_os_str()]), 1);
    assert!(old["error"].as_str().unwrap().contains("工程格式"));

    header["format"] = json!("pixel-pen");
    let future = temp.path().join("unrecognized-version.pxp");
    write_zip(&future, &header, entries);
    let output = report(cli(&[OsStr::new("inspect"), future.as_os_str()]), 1);
    assert!(output["error"].as_str().unwrap().contains("工程版本"));
}

#[test]
fn rejects_renamed_legacy_projects() {
    fn check(path: &Path) {
        let error = project_io::open_project(path).unwrap_err();
        assert!(error.to_string().contains("工程格式"), "{path:?}: {error}");
        let result = report(cli(&[OsStr::new("inspect"), path.as_os_str()]), 1);
        assert!(result["error"].as_str().unwrap().contains("工程格式"));
    }

    let temp = tempfile::tempdir().unwrap();
    for (generation, name) in [(1, "fox-v1.pxloom"), (2, "fox-3.0-v2.pxloom")] {
        // V1 addressed cels by frame/layer indices. V2 introduced stable IDs.
        let mut header = json!({
            "format": "pixel-loom", "version": generation, "name": "legacy",
            "width": 1, "height": 1, "fps": 8, "activeFrame": 0, "activeLayer": 0,
            "palette": ["#ff0000"], "layers": [{"name": "ink", "visible": true, "opacity": 100}],
            "frames": 1
        });
        let cel = if generation == 1 {
            "cels/0/0.rgba"
        } else {
            header["layers"][0]["id"] = json!("lyr_0");
            header["layers"][0]["kind"] = json!("raster");
            header["frames"] = json!([{
                "id": "frm_0", "durationMs": 125, "cels": {"lyr_0": "cel_0_0"}, "events": []
            }]);
            "cels/cel_0_0.rgba"
        };
        let generated = temp.path().join(format!("old-{generation}.pxp"));
        write_zip(&generated, &header, BTreeMap::from([(cel.into(), vec![255, 0, 0, 255])]));
        check(&generated);

        // Check any original archive available on this machine as well.
        let archive = Path::new("../tests/fixtures").join(name);
        if archive.try_exists().unwrap() {
            let renamed = temp.path().join(format!("original-{generation}.pxp"));
            fs::copy(archive, &renamed).unwrap();
            check(&renamed);
        }
    }
}

const COLORS: [[u8; 4]; 6] = [
    [0, 0, 0, 0],
    [240, 13, 47, 19],
    [78, 210, 33, 127],
    [11, 43, 222, 253],
    [250, 200, 50, 207],
    [110, 25, 150, 11],
];

fn word(dst: &mut Vec<u8>, value: u16) {
    dst.extend(value.to_le_bytes());
}
fn dword(dst: &mut Vec<u8>, value: u32) {
    dst.extend(value.to_le_bytes());
}
fn text(dst: &mut Vec<u8>, value: &str) {
    word(dst, value.len().try_into().unwrap());
    dst.extend(value.as_bytes());
}

fn ase_layer(name: &str, layer_type: u16, child_level: u16, blend_mode: u16) -> (u16, Vec<u8>) {
    let mut bytes = Vec::new();
    for value in [3, layer_type, child_level, 0, 0, blend_mode] {
        word(&mut bytes, value);
    }
    bytes.extend([255, 0, 0, 0]);
    text(&mut bytes, name);
    (0x2004, bytes)
}

fn ase_cel(
    layer: u16,
    x: u16,
    y: u16,
    kind: u16,
    indices: &[usize],
    indexed: bool,
) -> (u16, Vec<u8>) {
    let mut cel = Vec::new();
    for value in [layer, x, y] {
        word(&mut cel, value);
    }
    cel.push(255);
    word(&mut cel, kind);
    cel.extend([0; 7]);
    if kind == 1 {
        word(&mut cel, 0);
    } else {
        word(&mut cel, 2);
        word(&mut cel, (indices.len() / 2).try_into().unwrap());
        let payload: Vec<u8> = if indexed {
            indices.iter().map(|&i| i as u8).collect()
        } else {
            indices.iter().flat_map(|&i| COLORS[i]).collect()
        };
        if kind == 2 {
            let mut zip = ZlibEncoder::new(Vec::new(), Compression::default());
            zip.write_all(&payload).unwrap();
            cel.extend(zip.finish().unwrap());
        } else {
            cel.extend(payload);
        }
    }
    (0x2005, cel)
}

fn ase_frame(ms: u16, chunks: Vec<(u16, Vec<u8>)>) -> Vec<u8> {
    let mut frame = vec![0; 16];
    frame[4..6].copy_from_slice(&0xF1FAu16.to_le_bytes());
    frame[6..8].copy_from_slice(&(chunks.len() as u16).to_le_bytes());
    frame[8..10].copy_from_slice(&ms.to_le_bytes());
    for (kind, bytes) in chunks {
        dword(&mut frame, bytes.len() as u32 + 6);
        word(&mut frame, kind);
        frame.extend(bytes);
    }
    let size = frame.len() as u32;
    frame[..4].copy_from_slice(&size.to_le_bytes());
    frame
}

fn ase_file(indexed: bool) -> Vec<u8> {
    let mut tag = vec![1, 0];
    tag.extend([0; 8]);
    word(&mut tag, 0);
    word(&mut tag, 1);
    tag.push(1); // Reverse.
    word(&mut tag, 1);
    tag.extend([0, 0, 0, 0, 0, 0, 60, 120, 180, 0]);
    text(&mut tag, "walk");
    let mut slice = Vec::new();
    for value in [2, 3, 0] {
        dword(&mut slice, value);
    }
    text(&mut slice, "nine");
    for (frame, pivot_x) in [(0, 1), (1, 3)] {
        for value in [frame, 1, 1, 4, 3, 1, 1, 2, 1, pivot_x, 1] {
            dword(&mut slice, value);
        }
    }
    let mut palette = Vec::new();
    for value in [6, 0, 5] {
        dword(&mut palette, value);
    }
    palette.extend([0; 8]);
    for color in COLORS {
        word(&mut palette, 0);
        palette.extend(color);
    }

    let mut file = vec![0; 128];
    for (offset, value) in [
        (4, 0xA5E0),
        (6, 2),
        (8, 6),
        (10, 5),
        (12, if indexed { 8 } else { 32 }),
        (14, 1),
        (32, 6),
    ] {
        file[offset..offset + 2].copy_from_slice(&u16::to_le_bytes(value));
    }
    file.extend(ase_frame(
        67,
        vec![
            (0x2019, palette),
            ase_layer("Group", 1, 0, 0),
            ase_layer("Base", 0, 1, 0),
            ase_layer("Accent", 0, 0, 14),
            ase_cel(1, 1, 1, if indexed { 2 } else { 0 }, &[1, 2, 3, 0], indexed),
            ase_cel(2, 4, 2, 0, &[4, 0], indexed),
            (0x2018, tag),
            (0x2022, slice),
        ],
    ));
    file.extend(ase_frame(
        123,
        vec![
            ase_cel(1, 1, 1, 1, &[], indexed),
            ase_cel(2, 4, 2, 0, &[5, 0], indexed),
        ],
    ));
    let size = file.len() as u32;
    file[..4].copy_from_slice(&size.to_le_bytes());
    file
}

fn field(value: &Value, key: &str) -> u32 {
    value[key].as_u64().unwrap().try_into().unwrap()
}

fn atlas_frame(sheet: &RgbaImage, frame: &Value, unity: bool) -> RgbaImage {
    let rect = &frame["rect"];
    let crop = &frame["spriteSourceSize"];
    let w = field(rect, "w");
    let h = field(rect, "h");
    let source = &frame["sourceSize"];
    let mut output = RgbaImage::new(field(source, "w"), field(source, "h"));
    let (y, dest_y) = if unity {
        (
            sheet.height() - field(rect, "y") - h,
            output.height() - field(crop, "y") - h,
        )
    } else {
        (field(rect, "y"), field(crop, "y"))
    };
    for dy in 0..h {
        for dx in 0..w {
            output.put_pixel(
                field(crop, "x") + dx,
                dest_y + dy,
                *sheet.get_pixel(field(rect, "x") + dx, y + dy),
            );
        }
    }
    output
}

#[test]
fn aseprite_rgba_and_indexed_preserve_links_nine_slice_and_export_pixels() {
    let temp = tempfile::tempdir().unwrap();
    for indexed in [false, true] {
        let folder = temp.path().join(if indexed { "indexed" } else { "RGBA" });
        fs::create_dir(&folder).unwrap();
        let ase = folder.join("animation.aseprite");
        let px = folder.join("animation.pxp");
        fs::write(&ase, ase_file(indexed)).unwrap();
        let result = report(
            cli(&[
                OsStr::new("import-aseprite"),
                ase.as_os_str(),
                OsStr::new("--out"),
                px.as_os_str(),
            ]),
            0,
        );
        assert_eq!(result["frameCount"], 2);
        assert_eq!(result["version"], 1);
        let source = zip_data(File::open(&px).unwrap());
        let meta: Value = serde_json::from_slice(&source["project.json"]).unwrap();
        assert_eq!(meta["format"], "pixel-pen");
        assert_eq!(meta["version"], 1);
        assert_eq!(meta["layers"][1]["parentId"], meta["layers"][0]["id"]);
        assert_eq!(meta["layers"][2]["blendMode"], "color");
        let layer = meta["layers"][1]["id"].as_str().unwrap();
        assert_eq!(
            meta["frames"][0]["cels"][layer],
            meta["frames"][1]["cels"][layer]
        );
        assert_eq!(meta["tags"][0]["name"], "walk");
        assert_eq!(meta["tags"][0]["direction"], "reverse");
        assert_eq!(meta["metadata"]["slice9"], json!({"l":2,"r":2,"t":2,"b":2}));
        assert_eq!(
            meta["metadata"]["framePivots"]["1"],
            json!({"x":4.0,"y":2.0,"normalized":false})
        );

        for (target, unity, description) in [
            ("godot-spriteframes", false, "qa.meta.json"),
            ("unity-2d", true, "qa.pixelpen.json"),
        ] {
            let dir = export(&px, target, &["--trim", "--extrude", "1", "--padding", "2"]);
            let desc = read_json(&dir.join(description));
            let sheet = image::open(dir.join("qa.png")).unwrap().into_rgba8();
            for (index, frame) in desc["frames"].as_array().unwrap().iter().enumerate() {
                let pos = field(frame, "sourceFrameIndex") as usize;
                assert_eq!(field(frame, "durationMs"), [67, 123][pos]);
                let mut expected = RgbaImage::new(6, 5);
                for (x, y, color) in [(1, 1, 1), (2, 1, 2), (1, 2, 3), (4, 2, 4 + pos)] {
                    expected.put_pixel(x, y, COLORS[color].into());
                }
                assert_eq!(
                    atlas_frame(&sheet, frame, unity),
                    expected,
                    "{target} frame {index}"
                );
                if unity {
                    let pivot = &frame["pivot"];
                    let residual = &frame["pivotOffset"];
                    let crop = &frame["spriteSourceSize"];
                    let x = pivot["x"].as_f64().unwrap() * f64::from(field(crop, "w"))
                        - residual["x"].as_f64().unwrap()
                        + f64::from(field(crop, "x"));
                    assert_eq!(x, [2.0, 4.0][pos]);
                } else {
                    let pivot_x = [2.0, 4.0][pos];
                    assert_eq!(frame["pivot"], json!({"x":pivot_x,"y":2.0}));
                }
            }
            assert_eq!(desc["frames"].as_array().unwrap().len(), 2);
        }
    }
}

fn manifest(w: u32, h: u32) -> Value {
    json!({"format":"pixel-pen","version":1,"name":"QA", "width":w,"height":h,"fps":8,
        "activeFrame":0,"activeLayer":0,"palette":["#ff0000"],"paletteVariants":[],
        "layers":[layer("art","raster",None,true)],"frames":[frame("f0",67,json!({"art":"cel"}))],
        "tags":[],"metadata":schema::GameMetadata::default(),"tileConfig":schema::TileConfig::default(),
        "exportProfiles":[]})
}

fn layer(id: &str, kind: &str, parent_id: Option<&str>, visible: bool) -> Value {
    json!({"id":id,"name":id,"kind":kind,"parentId":parent_id,"visible":visible,"opacity":100,
        "locked":false,"alphaLock":false,"blendMode":"normal"})
}

fn frame(id: &str, ms: u32, cels: Value) -> Value {
    json!({"id":id,"durationMs":ms,"cels":cels,"events":[]})
}

#[test]
fn apng_and_webp_round_trip_all_eight_bit_alpha_levels_and_timings() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("alpha.pxp");
    let mut meta = manifest(16, 16);
    let durations = [17, 77, 241];
    let mut entries = BTreeMap::new();
    let mut frames = Vec::new();
    let mut pixels = Vec::new();
    for (i, ms) in durations.into_iter().enumerate() {
        let canvas: Vec<u8> = (0..=255u8)
            .flat_map(|offset| {
                let a = offset.wrapping_add((i * 53) as u8);
                if a == 0 {
                    [0; 4]
                } else {
                    [17 + i as u8, a ^ 177, 150, a]
                }
            })
            .collect();
        frames.push(frame(&format!("f{i}"), ms, json!({"art":format!("c{i}")})));
        entries.insert(format!("cels/c{i}.rgba"), canvas.clone());
        pixels.push(canvas);
    }
    meta["frames"] = json!(frames);
    write_zip(&path, &meta, entries);
    for target in ["apng", "webp"] {
        let dir = export(&path, target, &[]);
        let data = fs::read(dir.join(if target == "apng" {
            "qa.apng"
        } else {
            "qa.webp"
        }))
        .unwrap();
        let decoded = if target == "apng" {
            PngDecoder::new(Cursor::new(&data))
                .unwrap()
                .apng()
                .unwrap()
                .into_frames()
                .collect_frames()
                .unwrap()
        } else {
            assert!(data.windows(4).any(|bytes| bytes == b"VP8L"));
            WebPDecoder::new(BufReader::new(Cursor::new(&data)))
                .unwrap()
                .into_frames()
                .collect_frames()
                .unwrap()
        };
        assert_eq!(decoded.len(), pixels.len());
        for (i, out) in decoded.into_iter().enumerate() {
            let (n, d) = out.delay().numer_denom_ms();
            assert_eq!(
                u64::from(n),
                u64::from(d) * u64::from(durations[i]),
                "{target} frame {i}"
            );
            assert_eq!(out.buffer().dimensions(), (16, 16));
            assert_eq!(
                out.into_buffer().into_raw(),
                pixels[i],
                "{target} frame {i}"
            );
        }
    }
}

#[test]
fn tilemap_formats_keep_transforms_and_collision_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("room.pxp");
    let mut meta = manifest(18, 2);
    let mut map = layer("map", "tilemap", None, true);
    map["tilesetId"] = json!("terrain");
    meta["layers"] = json!([map]);
    meta["frames"] = json!([frame("f0", 67, json!({"map":"map-cel"}))]);
    meta["tilesets"] = json!([{"id":"terrain","name":"Rock","tileW":2,"tileH":2,"autoTileMode":"none","tiles":[
        {"index":1,"celId":"tile-one","collision":"full","props":{"footstep":"stone"}}]}]);
    let flags = [
        0u32,
        1 << 29,
        1 << 30,
        (1 << 29) | (1 << 30),
        1 << 31,
        (1 << 31) | (1 << 29),
        (1 << 31) | (1 << 30),
        (1 << 31) | (1 << 30) | (1 << 29),
    ];
    let cells: Vec<u8> = flags
        .into_iter()
        .map(|v| v | 1)
        .chain([0])
        .flat_map(u32::to_le_bytes)
        .collect();
    let tile: Vec<u8> = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 0, 255],
    ]
    .concat();
    write_zip(
        &path,
        &meta,
        BTreeMap::from([
            ("tilemaps/map-cel.tmap".into(), cells),
            ("tilesets/tile-one.rgba".into(), tile.clone()),
        ]),
    );
    let tiled = export(&path, "tiled-tmx", &[]);
    let xml = fs::read_to_string(tiled.join("qa.tmx")).unwrap();
    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);
    let (mut found_map, mut found_ts, mut csv) = (false, false, None);
    let mut in_data = false;
    loop {
        match reader.read_event().unwrap() {
            Event::Start(e) if e.name().as_ref() == "map" => found_map = true,
            Event::Empty(e) if e.name().as_ref() == "tileset" => {
                found_ts = e.attributes().any(|a| {
                    let a = a.unwrap();
                    a.key.as_ref() == "source" && a.value.as_ref() == "qa.tsx"
                })
            }
            Event::Start(e) if e.name().as_ref() == "data" => in_data = true,
            Event::End(e) if e.name().as_ref() == "data" => in_data = false,
            Event::Text(data) if in_data => {
                csv = Some(
                    data.as_ref()
                        .split(',')
                        .map(|v| v.trim().parse::<u32>().unwrap())
                        .collect::<Vec<_>>(),
                )
            }
            Event::Eof => break,
            _ => (),
        }
    }
    assert!(found_map && found_ts);
    assert_eq!(
        csv.unwrap(),
        [
            1, 0x80000001, 0x40000001, 0xc0000001, 0xa0000001, 0xe0000001, 0x20000001, 0x60000001,
            0
        ]
    );
    let tsx = fs::read_to_string(tiled.join("qa.tsx")).unwrap();
    assert!(
        tsx.contains("<objectgroup")
            && tsx.contains("name=\"footstep\"")
            && tsx.contains("value=\"stone\"")
    );
    let sheet = image::open(tiled.join("qa_tileset.png"))
        .unwrap()
        .into_rgba8();
    assert_eq!(sheet.dimensions(), (4, 4));
    assert_eq!(
        image::imageops::crop_imm(&sheet, 1, 1, 2, 2)
            .to_image()
            .into_raw(),
        tile
    );

    let godot = export(&path, "godot-tilemap", &[]);
    let scene = fs::read_to_string(godot.join("qa_map.tscn")).unwrap();
    let resource = fs::read_to_string(godot.join("qa_tileset.tres")).unwrap();
    assert!(
        scene.contains("TileMapLayer")
            && scene.contains("qa_tileset.tres")
            && scene.contains("tile_map_data")
    );
    assert!(resource.contains("qa_tileset.png") && resource.contains("physics_layer_0"));

    let ldtk = export(&path, "ldtk-json", &[]);
    let doc = read_json(&ldtk.join("qa.ldtk"));
    let level = &doc["levels"][0];
    assert_eq!(level["pxWid"], 18);
    assert_eq!(level["pxHei"], 2);
    let instance = &level["layerInstances"][0];
    assert_eq!(instance["__type"], "Tiles");
    let tiles = instance["gridTiles"].as_array().unwrap();
    assert_eq!(tiles.len(), 8);
    let expected_positions: BTreeSet<_> = (0..8).map(|i| 2 * i).collect();
    assert_eq!(
        tiles
            .iter()
            .map(|tile| tile["px"][0].as_u64().unwrap())
            .collect::<BTreeSet<_>>(),
        expected_positions
    );
    let atlas = ldtk.join(instance["__tilesetRelPath"].as_str().unwrap());
    assert!(atlas.is_file());
}

#[test]
fn pbr_emission_survives_transparent_pixels_trim_and_dedup() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("glow.pxp");
    let mut meta = manifest(4, 2);
    meta["frames"] = json!([
        frame("f0", 90, json!({"art":"cel"})),
        frame("f1", 90, json!({"art":"cel"})),
        frame("f2", 90, json!({})),
        frame("f3", 90, json!({"art":"cel"}))
    ]);
    meta["materialMaps"] = json!({
        "normalEnabled":false, "emissionEnabled":true, "specularEnabled":true,
        "cels":{"normal":{}, "specular":{}, "emission":{"f0":"a","f1":"b","f2":"a","f3":"a"}}
    });
    let mut ink = vec![0; 32];
    ink[4..8].copy_from_slice(&[20, 60, 80, 64]);
    let mut a = vec![0; 32];
    a[4..8].copy_from_slice(&[250, 60, 10, 137]);
    a[28..32].copy_from_slice(&[55, 190, 240, 210]);
    let mut b = a.clone();
    b[7] = 180;
    write_zip(
        &path,
        &meta,
        BTreeMap::from([
            ("cels/cel.rgba".into(), ink.clone()),
            ("materials/emission/a.rgba".into(), a.clone()),
            ("materials/emission/b.rgba".into(), b.clone()),
        ]),
    );
    let single = export(&path, "png-sheet", &["--frame", "0"]);
    assert_eq!(image::open(single.join("qa_e.png")).unwrap().into_rgba8().as_raw(), &a);
    let sequence = export(&path, "png-sequence", &[]);
    assert_eq!(
        image::open(sequence.join("qa_default_02_e.png")).unwrap().into_rgba8().as_raw(),
        &b
    );
    let dir = export(&path, "godot-spriteframes", &["--trim", "--dedup", "--extrude", "1"]);
    let scene = fs::read_to_string(dir.join("qa_pbr.tscn")).unwrap();
    assert!(scene.contains("path=\"qa.tres\"") && scene.contains("path=\"qa_e.png\""));
    assert!(!scene.contains("addons/") && !scene.contains(".meta.json"));
    let resource = fs::read_to_string(dir.join("qa.tres")).unwrap();
    assert!(resource.contains("specular_shininess = 0.5"));
    let data = read_json(&dir.join("qa.meta.json"));
    let frames = data["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 4);
    assert_ne!(frames[0]["rect"], frames[1]["rect"]);
    assert_eq!(frames[0]["rect"], frames[3]["rect"]);
    let sheet = image::open(dir.join("qa.png")).unwrap().into_rgba8();
    let glow = image::open(dir.join("qa_e.png")).unwrap().into_rgba8();
    for (index, f) in frames.iter().enumerate() {
        assert_eq!(f["empty"], false);
        assert_eq!(f["spriteSourceSize"], json!({"x":1,"y":0,"w":3,"h":2}));
        let original = atlas_frame(&sheet, f, false);
        if index == 2 {
            assert!(original.as_raw().iter().all(|v| *v == 0));
        } else {
            assert_eq!(original.as_raw(), &ink);
        }
        let expected = if index == 1 { &b } else { &a };
        assert_eq!(atlas_frame(&glow, f, false).as_raw(), expected);
        let x = field(&f["rect"], "x");
        let y = field(&f["rect"], "y");
        assert_eq!(&glow.get_pixel(x + 3, y + 2).0, &expected[28..32]);
    }
}

#[test]
fn pbr_channels_share_atlas_coordinates_and_paperdoll_lists_hidden_items() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("paper.pxp");
    let mut meta = manifest(4, 4);
    let mut group = layer("clothes", "group", None, true);
    group["groupMode"] = json!("slot");
    meta["layers"] = json!([
        layer("art", "raster", None, true),
        group,
        layer("coat", "raster", Some("clothes"), true),
        layer("shirt", "raster", Some("clothes"), false)
    ]);
    meta["frames"] = json!([frame(
        "f0",
        67,
        json!({"art":"cel","coat":"coat","shirt":"shirt"})
    )]);
    meta["outfitPresets"] =
        json!([{"id":"paper","name":"Paper","activeItems":{"clothes":"shirt"},"variantId":null}]);
    meta["materialMaps"] = json!({"normalEnabled":true,"emissionEnabled":true,"specularEnabled":true,
        "cels":{"normal":{"f0":"ncel"},"emission":{"f0":"ecel"},"specular":{"f0":"scel"}}});
    let files = [
        ("cels/cel.rgba", [238, 90, 25, 255]),
        ("cels/coat.rgba", [238, 90, 25, 255]),
        ("cels/shirt.rgba", [53, 99, 201, 255]),
        ("materials/normal/ncel.rgba", [130, 150, 250, 255]),
        ("materials/emission/ecel.rgba", [60, 15, 210, 137]),
        ("materials/specular/scel.rgba", [222, 119, 64, 255]),
    ];
    let markers: BTreeMap<_, _> = files
        .into_iter()
        .map(|(name, pixel)| {
            let mut canvas = vec![0; 64];
            canvas[20..24].copy_from_slice(&pixel);
            (name.into(), canvas)
        })
        .collect();
    write_zip(&path, &meta, markers);
    let pbr = export(
        &path,
        "unity-2d",
        &["--trim", "--extrude", "1", "--padding", "2"],
    );
    let json = read_json(&pbr.join("qa.pixelpen.json"));
    let frames = json["frames"].as_array().unwrap();
    let sheet = image::open(pbr.join("qa.png")).unwrap().into_rgba8();
    assert_eq!(
        atlas_frame(&sheet, &frames[0], true).get_pixel(1, 1).0,
        [238, 90, 25, 255]
    );
    for (field, name, pixel) in [
        ("normalImage", "qa_n.png", [130, 150, 250, 255]),
        ("emissionImage", "qa_e.png", [60, 15, 210, 137]),
        ("specularImage", "qa_s.png", [222, 119, 64, 255]),
    ] {
        assert_eq!(json[field], name);
        let image = image::open(pbr.join(name)).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), sheet.dimensions());
        assert_eq!(
            atlas_frame(&image, &frames[0], true).get_pixel(1, 1).0,
            pixel,
            "{name}"
        );
    }
    let paper = export(
        &path,
        "godot-spriteframes",
        &["--layer-split", "bySlotItem", "--res-prefix", "res://paper"],
    );
    let json = read_json(&paper.join("qa.paperdoll.json"));
    let slot = &json["slots"][0];
    assert_eq!(slot["activeItem"], "coat");
    assert_eq!(slot["zOrder"], 1);
    let items = slot["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["coat", "shirt"]
    );
    assert!(items
        .iter()
        .all(|item| !item["exports"].as_array().unwrap().is_empty()));
    assert_eq!(json["outfitPresets"][0]["activeItems"]["clothes"], "shirt");
    for item in items {
        let files = item["exports"][0]["files"].as_array().unwrap();
        assert!(files.iter().any(|file| file.as_str().unwrap().ends_with("_pbr.tscn")));
        assert!(files
            .iter()
            .any(|file| file.as_str().unwrap().ends_with(".tres")));
        assert!(files
            .iter()
            .any(|file| file.as_str().unwrap().ends_with(".png")));
        for file in files {
            assert!(paper.join(file.as_str().unwrap()).is_file(), "{file}");
        }
    }
}

#[test]
fn validate_inspect_and_changed_only_batch_use_cli_exit_contract() {
    let temp = tempfile::tempdir().unwrap();
    let input = temp.path().join("assets");
    fs::create_dir(&input).unwrap();
    let path = input.join("qa.pxp");
    let rules = temp.path().join("rules.json");
    let mut meta = manifest(1, 1);
    let packing = json!({"layout":"grid","pot":false,"trim":false,"padding":0,"extrude":0,
        "dedup":false,"layerSplit":"merged","scale":1});
    meta["exportProfiles"] = json!([{"id":"sprites","name":"Sprites","target":"godot-spriteframes",
        "outputDir":temp.path().join("out"),"baseName":"sample","packingOptions":packing,
        "engineOptions":{},"autoSyncOnSave":true}]);
    let write = |manifest: &Value, rgba: [u8; 4]| {
        write_zip(
            &path,
            manifest,
            BTreeMap::from([("cels/cel.rgba".into(), rgba.to_vec())]),
        )
    };
    write(&meta, [12, 34, 56, 255]);
    fs::write(
        &rules,
        br#"{"maxCanvasSide":8,"enforcePaletteOnly":true,"requiredTags":["walk"]}"#,
    )
    .unwrap();
    let check = || {
        cli(&[
            OsStr::new("validate"),
            path.as_os_str(),
            OsStr::new("--rules"),
            rules.as_os_str(),
        ])
    };
    let outcome = report(check(), 1);
    let findings = outcome["projects"][0]["violations"].as_array().unwrap();
    assert_eq!(findings.len(), 2);
    assert!(findings
        .iter()
        .any(|v| v["rule"] == "requiredTags" && v["tag"] == "walk"));
    assert!(findings.iter().any(|v| v["rule"] == "enforcePaletteOnly"
        && v["color"] == "#0c2238ff"
        && v["frame"] == 0
        && v["x"] == 0
        && v["y"] == 0));
    meta["tags"] = json!([{"id":"walk","name":"walk","from":0,"to":0,"direction":"forward",
        "loop":true,"color":"#ff0000"}]);
    write(&meta, [255, 0, 0, 255]);
    assert_eq!(report(check(), 0)["success"], true);
    let details = report(cli(&[OsStr::new("inspect"), path.as_os_str()]), 0);
    assert_eq!(details["version"], 1);
    assert_eq!(details["frameCount"], 1);
    assert_eq!(details["memory"]["totalBytes"], 4);
    assert_eq!(details["tags"][0]["name"], "walk");
    let batch = || {
        report(
            cli(&[
                OsStr::new("batch-export"),
                input.as_os_str(),
                OsStr::new("--all-profiles"),
                OsStr::new("--changed-only"),
            ]),
            0,
        )
    };
    assert_eq!(batch()["entries"][0]["status"], "synced");
    let png = temp.path().join("out/sample.png");
    let first = fs::read(&png).unwrap();
    assert_eq!(batch()["entries"][0]["status"], "skipped");
    assert_eq!(fs::read(&png).unwrap(), first);
    write(&meta, [0, 255, 0, 255]);
    assert_eq!(batch()["entries"][0]["status"], "synced");
    assert_eq!(
        image::open(png).unwrap().into_rgba8().get_pixel(0, 0).0,
        [0, 255, 0, 255]
    );
    assert_eq!(
        cli(&[OsStr::new("validate"), path.as_os_str()])
            .status
            .code(),
        Some(2)
    );
}
