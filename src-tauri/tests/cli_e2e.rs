// These modules are private to the binary crate. Use the actual application sources to
// prepare projects and compute the reference frames, then exercise the binary as a child process.
#[allow(dead_code)]
#[path = "../src/blend.rs"]
mod blend;
#[path = "support/export_checks.rs"]
mod export_checks;
#[allow(dead_code)]
#[path = "../src/project_io.rs"]
mod project_io;
#[allow(dead_code)]
#[path = "../src/schema.rs"]
mod schema;

use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Output},
};

use image::RgbaImage;
use serde::Deserialize;
use serde_json::{json, Value};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const FOX: &[u8] = include_bytes!("../assets/fox.pxp");

#[derive(Deserialize)]
struct BlendGrid {
    alphas: Vec<u8>,
    opacities: Vec<u8>,
    colors: Vec<Colors>,
    modes: Vec<ModeRows>,
    scenes: Vec<BlendScene>,
}

#[derive(Deserialize)]
struct Colors {
    dst: [u8; 3],
    src: [u8; 3],
}

#[derive(Deserialize)]
struct ModeRows {
    mode: schema::BlendMode,
    rows: Vec<String>,
}

#[derive(Deserialize)]
struct BlendScene {
    name: String,
    width: u32,
    height: u32,
    layers: Vec<SceneLayer>,
    expected: String,
}

#[derive(Deserialize)]
struct SceneLayer {
    #[serde(flatten)]
    layer: schema::Layer,
    rgba: Option<String>,
}

fn rgba_words(hex: &str) -> impl Iterator<Item = [u8; 4]> + '_ {
    assert_eq!(hex.len() % 8, 0);
    (0..hex.len()).step_by(8).map(|offset| {
        u32::from_str_radix(&hex[offset..offset + 8], 16)
            .unwrap()
            .to_be_bytes()
    })
}

#[test]
#[cfg_attr(not(local_blend_grid), ignore = "requires blend-grid.json")]
fn blend_grid_matches_golden_bytes() {
    let bytes = fs::read("../tests/fixtures/blend-grid.json").unwrap();
    let grid: BlendGrid = serde_json::from_slice(&bytes).unwrap();
    use schema::BlendMode::*;
    assert_eq!(grid.alphas, [0, 64, 128, 200, 255]);
    assert_eq!(grid.opacities, [0, 35, 75, 100]);
    assert_eq!(
        grid.modes.iter().map(|case| case.mode).collect::<Vec<_>>(),
        [
            Normal, Multiply, Screen, Overlay, Add, Darken, Lighten, SoftLight, ColorDodge,
            ColorBurn, Color, Luminosity,
        ],
    );

    let mut results = Vec::new();
    for case in grid.modes {
        let mut rows = case.rows.iter();
        for colors in &grid.colors {
            for &da in &grid.alphas {
                for &sa in &grid.alphas {
                    let [r, g, b] = colors.dst;
                    let dst = [r, g, b, da];
                    let [r, g, b] = colors.src;
                    let src = [r, g, b, sa];
                    let mut row = rows.next().expect("golden row").split(' ');
                    for &opacity in &grid.opacities {
                        let hex = row.next().expect("golden RGBA");
                        assert_eq!(hex.len(), 8);
                        let expected = u32::from_str_radix(hex, 16).unwrap().to_be_bytes();
                        let actual = blend::blend_pixel(dst, src, opacity, case.mode);
                        assert_eq!(
                            actual, expected,
                            "{:?}, dst {dst:?}, src {src:?}, opacity {opacity}",
                            case.mode
                        );
                        let mut buffer = dst;
                        blend::blend_pixels(&mut buffer, &src, opacity, case.mode).unwrap();
                        assert_eq!(buffer, expected);
                        results.push(actual);
                    }
                    assert!(row.next().is_none(), "extra golden opacity");
                }
            }
        }
        assert!(rows.next().is_none(), "extra golden rows");
    }
    assert_eq!(results.len(), 3600);
    assert!(!grid.scenes.is_empty(), "missing layer composition goldens");
    for scene in grid.scenes {
        let mut project = project_io::read_project(Cursor::new(FOX)).unwrap();
        project.manifest.width = scene.width;
        project.manifest.height = scene.height;
        project.manifest.layers.clear();
        project.manifest.frames.truncate(1);
        project.manifest.frames[0].cels.clear();
        project.cel_store.clear();
        for SceneLayer { layer, rgba } in scene.layers {
            if let Some(rgba) = rgba {
                let id = layer.id.clone();
                project.manifest.frames[0]
                    .cels
                    .insert(id.clone(), id.clone());
                let bytes: Vec<u8> = rgba_words(&rgba).flatten().collect();
                assert_eq!(bytes.len(), (scene.width * scene.height * 4) as usize);
                project.cel_store.insert(id, bytes);
            }
            project.manifest.layers.push(layer);
        }

        let actual = blend::composite_frame(&project, 0, Default::default()).unwrap();
        let expected: Vec<[u8; 4]> = rgba_words(&scene.expected).collect();
        assert_eq!(actual.len(), expected.len() * 4, "{}", scene.name);
        for (index, (pixel, golden)) in actual.chunks_exact(4).zip(expected).enumerate() {
            assert_eq!(pixel, golden, "{} pixel {index}", scene.name);
            results.push(pixel.try_into().unwrap());
        }
    }
    if std::env::var_os("PIXELPEN_PRINT_BLEND_RGBA").as_deref() == Some(std::ffi::OsStr::new("1")) {
        println!(
            "PIXELPEN_BLEND_RGBA={}",
            serde_json::to_string(&results).unwrap()
        );
    }
}

#[test]
fn fox_pxp_round_trip_and_cli_exports_five_formats_without_pixel_loss() {
    let dir = tempfile::tempdir().unwrap();
    let project_file = dir.path().join("狐 动画.pxp");
    let original = project_io::read_project(Cursor::new(FOX)).unwrap();
    project_io::write_project(&project_file, &original).unwrap();
    let round_trip = project_io::open_project(&project_file).unwrap();
    assert_eq!(round_trip, original);
    assert_eq!(
        (
            round_trip.manifest.frames.len(),
            round_trip.manifest.layers.len()
        ),
        (6, 3)
    );

    let on_disk = ZipArchive::new(File::open(&project_file).unwrap()).unwrap();
    let mut original_archive = ZipArchive::new(Cursor::new(FOX)).unwrap();
    let manifest = read_zip_manifest(on_disk);
    assert_eq!(manifest["format"], "pixel-pen");
    assert_eq!(manifest["version"], 1);
    let mut pixel_bytes = 0;
    for frame in &round_trip.manifest.frames {
        for id in frame.cels.values() {
            let path = format!("cels/{id}.rgba");
            let mut expected = Vec::new();
            original_archive
                .by_name(&path)
                .unwrap()
                .read_to_end(&mut expected)
                .unwrap();
            assert_eq!(
                round_trip.cel_store[id], expected,
                "{path}"
            );
            pixel_bytes += expected.len();
        }
    }
    assert_eq!(pixel_bytes, 165_888);

    let reference: Vec<RgbaImage> = (0..original.manifest.frames.len())
        .map(|frame| {
            let pixels = blend::composite_frame(&original, frame, Default::default()).unwrap();
            RgbaImage::from_raw(original.manifest.width, original.manifest.height, pixels).unwrap()
        })
        .collect();

    let godot = export(
        &project_file,
        "godot-spriteframes",
        &["fox.png", "fox.meta.json", "fox.tres"],
        &[],
    );
    export_checks::godot(&godot, &reference);
    let unity = export(
        &project_file,
        "unity-2d",
        &["fox.png", "fox.pixelpen.json"],
        &["--ppu", "24"],
    );
    export_checks::unity(&unity, &reference);
    let unreal = export(
        &project_file,
        "unreal-paper2d",
        &["fox.png", "fox.paper2dsprites", "fox.ue_anim.json"],
        &[],
    );
    export_checks::unreal(&unreal, &reference);
    let aseprite = export(
        &project_file,
        "aseprite-json",
        &["fox.png", "fox.json"],
        &["--aseprite-format", "array"],
    );
    export_checks::aseprite(&aseprite, &reference);
    let tiled = export(&project_file, "tiled-tsx", &["fox.png", "fox.tsx"], &[]);
    export_checks::tiled(&tiled, &reference[0]);
}

#[test]
fn cli_rejects_corrupt_and_oversize_projects_with_friendly_chinese_errors() {
    let dir = tempfile::tempdir().unwrap();
    let manifest = read_zip_manifest(ZipArchive::new(Cursor::new(FOX)).unwrap());
    let mut too_wide = manifest.clone();
    too_wide["width"] = json!(1025);
    let mut too_many_frames = manifest.clone();
    let frame = &manifest["frames"][0];
    too_many_frames["frames"] = json!(vec![frame.clone(); 513]);
    let mut too_many_pixels = manifest.clone();
    too_many_pixels["width"] = json!(1024);
    too_many_pixels["height"] = json!(1024);
    too_many_pixels["frames"] = json!((0..23).map(|index| {
        let mut frame = frame.clone();
        frame["id"] = json!(format!("f{index}"));
        for (layer, id) in frame["cels"].as_object_mut().unwrap() {
            *id = json!(format!("cel_{index}_{layer}"));
        }
        frame
    }).collect::<Vec<_>>());
    let cases = [
        ("broken-container", b"not a ZIP".to_vec(), "工程"),
        (
            "truncated-container",
            FOX[..FOX.len() - 30].to_vec(),
            "工程",
        ),
        (
            "malformed-manifest",
            make_archive(br#"{"format":"pixel-pen","version":"#),
            "工程",
        ),
        (
            "missing-cel",
            make_archive(&serde_json::to_vec(&manifest).unwrap()),
            "工程",
        ),
        (
            "oversized-canvas",
            make_archive(&serde_json::to_vec(&too_wide).unwrap()),
            "画布",
        ),
        (
            "oversized-frame-count",
            make_archive(&serde_json::to_vec(&too_many_frames).unwrap()),
            "帧",
        ),
        (
            "oversized-cel-budget",
            make_archive(&serde_json::to_vec(&too_many_pixels).unwrap()),
            "总像素",
        ),
        (
            "oversized-manifest",
            make_archive(&vec![b' '; 16 * 1024 * 1024 + 1]),
            "工程描述",
        ),
    ];

    let mut diagnostics = Vec::new();
    for (case, bytes, expected_context) in cases {
        let path = dir.path().join(format!("{case}.pxp"));
        project_io::atomic_write(&path, |file| {
            file.write_all(&bytes)?;
            Ok(())
        })
        .unwrap();
        let destination = dir.path().join(case);
        let result = run_export(&path, "godot-spriteframes", &destination, &[]);
        let stderr = String::from_utf8(result.stderr).unwrap();
        assert_eq!(result.status.code(), Some(1), "{case}: {stderr}");
        assert!(!stderr.contains("panicked"), "{case}: {stderr}");
        assert!(
            result.stdout.is_empty(),
            "{case}: unexpected success report"
        );
        assert!(
            !destination.exists(),
            "{case}: wrote assets for a rejected source"
        );
        let body = stderr
            .trim()
            .strip_prefix(&format!("{}: ", path.display()))
            .unwrap_or(stderr.trim());
        if !body.contains(expected_context) {
            diagnostics.push(format!("{case}: {body}"));
        }
    }
    assert!(
        diagnostics.is_empty(),
        "Expected a localized, actionable error body.\n{}",
        diagnostics.join("\n")
    );
}

fn read_zip_manifest<R: Read + std::io::Seek>(mut archive: ZipArchive<R>) -> Value {
    serde_json::from_reader(archive.by_name("project.json").unwrap()).unwrap()
}

fn make_archive(manifest: &[u8]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file("project.json", options).unwrap();
    zip.write_all(manifest).unwrap();
    zip.finish().unwrap().into_inner()
}

fn run_export(project: &Path, target: &str, out: &Path, options: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_pixelpen"))
        .args(["--cli", "export"])
        .arg(project)
        .args(["--target", target, "--out"])
        .arg(out)
        .args([
            "--name",
            "fox",
            "--trim",
            "--dedup",
            "--padding",
            "2",
            "--extrude",
            "1",
        ])
        .args(options)
        .output()
        .unwrap_or_else(|error| panic!("launch CLI for {target}: {error}"))
}

fn export(project: &Path, target: &str, expected_files: &[&str], options: &[&str]) -> PathBuf {
    let relative_output = Path::new("引擎 导出").join(target);
    let destination = project.parent().unwrap().join(&relative_output);
    let result = run_export(project, target, &relative_output, options);
    assert!(
        result.status.success(),
        "{target}: {}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(result.stderr.is_empty(), "{target}: unexpected stderr");

    let report: Vec<Value> = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0]["success"], true);
    assert!(report[0]["error"].is_null());
    let files = report[0]["files"].as_array().unwrap();
    assert_eq!(files.len(), expected_files.len());
    let mut names = BTreeSet::new();
    for entry in files {
        let path = Path::new(entry.as_str().unwrap());
        assert!(
            path.is_file() && path.parent() == Some(destination.as_path()),
            "{path:?}"
        );
        names.insert(path.file_name().unwrap().to_str().unwrap());
    }
    assert_eq!(names, expected_files.iter().copied().collect(), "{target}");
    assert_eq!(
        fs::read_dir(&destination).unwrap().count(),
        names.len(),
        "{target}"
    );
    destination
}
