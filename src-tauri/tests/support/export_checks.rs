use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use image::RgbaImage;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
struct Rect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

impl Rect {
    fn from_json(value: &Value) -> Self {
        serde_json::from_value(value.clone()).unwrap()
    }

    fn from_godot(value: &str) -> Self {
        let values: Vec<u32> = value
            .strip_prefix("Rect2(")
            .and_then(|body| body.strip_suffix(')'))
            .unwrap()
            .split(',')
            .map(|part| part.trim().parse().unwrap())
            .collect();
        let [x, y, w, h]: [u32; 4] = values.try_into().unwrap();
        Self { x, y, w, h }
    }

    fn from_bottom_left(self, height: u32) -> Self {
        Self {
            y: height - self.y - self.h,
            ..self
        }
    }

    fn size(self) -> (u32, u32) {
        (self.w, self.h)
    }
}

fn copy_rect(sheet: &RgbaImage, region: Rect, frame: &mut RgbaImage, offset: (u32, u32)) {
    assert!(region.w > 0 && region.h > 0);
    assert!(region.x + region.w <= sheet.width() && region.y + region.h <= sheet.height());
    assert!(offset.0 + region.w <= frame.width() && offset.1 + region.h <= frame.height());
    for y in 0..region.h {
        for x in 0..region.w {
            frame.put_pixel(
                offset.0 + x,
                offset.1 + y,
                *sheet.get_pixel(region.x + x, region.y + y),
            );
        }
    }
}

fn assert_frame(sheet: &RgbaImage, region: Rect, trim: Rect, expected: &RgbaImage, label: &str) {
    assert_eq!(region.size(), trim.size(), "{label}: trimmed size");
    let mut frame = RgbaImage::new(expected.width(), expected.height());
    copy_rect(sheet, region, &mut frame, (trim.x, trim.y));
    assert_pixels(&frame, expected, label);
}

fn assert_pixels(actual: &RgbaImage, expected: &RgbaImage, label: &str) {
    assert_eq!(actual.dimensions(), expected.dimensions(), "{label}");
    for (x, y, pixel) in actual.enumerate_pixels() {
        assert_eq!(
            pixel,
            expected.get_pixel(x, y),
            "{label}: RGBA at ({x}, {y})"
        );
    }
}

fn read_json(path: &Path, name: &str) -> Value {
    serde_json::from_slice(&fs::read(path.join(name)).unwrap()).unwrap()
}

fn read_sheet(path: &Path) -> RgbaImage {
    image::open(path.join("fox.png")).unwrap().to_rgba8()
}

fn size_json(image: &RgbaImage) -> Value {
    json!({"w": image.width(), "h": image.height()})
}

const FOX_ANIMATION: &str = "等风来";

fn assert_fox_animation(anim: &Value, count: usize) {
    assert_eq!(anim["name"], FOX_ANIMATION);
    assert_eq!(anim["loop"], true);
    assert_eq!(anim["frameIndices"], json!((0..count).collect::<Vec<_>>()));
}

fn quoted_field<'a>(line: &'a str, key: &str) -> &'a str {
    line.split_once(key).unwrap().1.split('"').next().unwrap()
}

pub fn godot(path: &Path, expected: &[RgbaImage]) {
    let sheet = read_sheet(path);
    let metadata = read_json(path, "fox.meta.json");
    let text = fs::read_to_string(path.join("fox.tres")).unwrap();
    assert!(text.starts_with("[gd_resource type=\"SpriteFrames\" format=3]\n"));
    assert_eq!(metadata["schemaVersion"], "1.0");
    assert_eq!(metadata["coordinateSpace"], "sourcePixelsTopLeft");
    assert_eq!(metadata["image"], "fox.png");
    assert_eq!(metadata["fps"], 8);
    assert_fox_animation(&metadata["animations"][0], expected.len());

    let mut external = BTreeSet::new();
    let mut internal = BTreeSet::new();
    let mut frames = BTreeMap::new();
    for section in text.split("\n\n") {
        let mut lines = section.lines();
        let Some(heading) = lines.next() else {
            continue;
        };
        if heading.starts_with("[ext_resource ") {
            assert_eq!(quoted_field(heading, "path=\""), "fox.png");
            assert!(external.insert(quoted_field(heading, "id=\"")));
        }
        if heading.starts_with("[sub_resource ") {
            let id = quoted_field(heading, "id=\"");
            assert!(internal.insert(id), "duplicate Godot subresource {id}");
            if heading.contains("type=\"AtlasTexture\"") {
                assert_eq!(
                    lines.next().unwrap(),
                    "atlas = SubResource(\"AtlasCanvas\")"
                );
                let region =
                    Rect::from_godot(lines.next().unwrap().strip_prefix("region = ").unwrap());
                let margin =
                    Rect::from_godot(lines.next().unwrap().strip_prefix("margin = ").unwrap());
                assert_eq!(lines.next().unwrap(), "filter_clip = true");
                frames.insert(id, (region, margin));
            }
        }
    }
    assert_eq!(external.len(), 1);
    assert!(internal.contains("AtlasCanvas"));
    let defined = [("ExtResource(\"", &external), ("SubResource(\"", &internal)];
    for (prefix, ids) in defined {
        let referenced: BTreeSet<_> = text
            .match_indices(prefix)
            .map(|(index, _)| text[index + prefix.len()..].split_once("\")").unwrap().0)
            .collect();
        assert_eq!(&referenced, ids, "Godot resource reference closure");
    }

    let animation = text.split_once("[resource]\n").unwrap().1;
    assert!(animation.contains("\"loop\": true"));
    assert!(animation.contains(&format!("\"name\": &\"{FOX_ANIMATION}\"")));
    let speed: f64 = animation
        .lines()
        .find_map(|line| line.strip_prefix("\"speed\": "))
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(speed, 8.0);
    let entries: Vec<_> = animation
        .lines()
        .filter_map(|line| line.strip_prefix("{\"duration\": "))
        .collect();
    let metadata_frames = metadata["frames"].as_array().unwrap();
    assert_eq!(entries.len(), expected.len());
    assert_eq!(metadata_frames.len(), expected.len());

    for (index, ((entry, meta), frame)) in entries
        .iter()
        .zip(metadata_frames)
        .zip(expected)
        .enumerate()
    {
        let (duration, rest) = entry.split_once(", ").unwrap();
        let duration_ms = duration.parse::<f64>().unwrap() / speed * 1000.0;
        assert_eq!(duration_ms, 125.0);
        assert_eq!(meta["index"], index);
        assert_eq!(meta["sourceFrameIndex"], index);
        assert_eq!(meta["durationMs"], 125);
        assert_eq!(meta["sourceSize"], size_json(frame));
        let (region, margin) = frames[quoted_field(rest, "SubResource(\"")];
        assert_eq!(Rect::from_json(&meta["rect"]), region);
        let crop = Rect::from_json(&meta["spriteSourceSize"]);
        assert_eq!((margin.x, margin.y), (crop.x, crop.y));
        assert_eq!(
            (region.w + margin.w, region.h + margin.h),
            frame.dimensions()
        );
        assert_frame(&sheet, region, crop, frame, &format!("Godot frame {index}"));
    }
}

pub fn unity(path: &Path, expected: &[RgbaImage]) {
    let sheet = read_sheet(path);
    let manifest = read_json(path, "fox.pixelpen.json");
    assert_eq!(manifest["schemaVersion"], "1.0");
    assert_eq!(manifest["image"], "fox.png");
    assert_eq!(manifest["ppu"].as_f64(), Some(24.0));
    assert_eq!(manifest["size"], size_json(&sheet));
    assert_fox_animation(&manifest["tags"][0], expected.len());
    let frames = manifest["frames"].as_array().unwrap();
    assert_eq!(frames.len(), expected.len());

    for (index, (meta, frame)) in frames.iter().zip(expected).enumerate() {
        assert_eq!(meta["sourceFrameIndex"], index);
        assert_eq!(meta["durationMs"], 125);
        assert_eq!(meta["sourceSize"], size_json(frame));
        assert_eq!(meta["name"], format!("fox_{:02}", index + 1));
        for axis in ["x", "y"] {
            assert!((0.0..=1.0).contains(&meta["pivot"][axis].as_f64().unwrap()));
            assert!(meta["pivotOffset"][axis].as_f64().unwrap().is_finite());
        }
        let region = Rect::from_json(&meta["rect"]).from_bottom_left(sheet.height());
        let crop = Rect::from_json(&meta["spriteSourceSize"]).from_bottom_left(frame.height());
        assert_frame(&sheet, region, crop, frame, &format!("Unity frame {index}"));
    }
}

pub fn unreal(path: &Path, expected: &[RgbaImage]) {
    let sheet = read_sheet(path);
    let sprites = read_json(path, "fox.paper2dsprites");
    let animation = read_json(path, "fox.ue_anim.json");
    assert_eq!(sprites["meta"]["image"], "fox.png");
    assert_eq!(sprites["meta"]["format"], "RGBA8888");
    assert_eq!(sprites["meta"]["size"], size_json(&sheet));
    assert_eq!(animation["spritesheet"], "fox.paper2dsprites");
    assert_eq!(animation["coordinateSpace"], "sourcePixelsTopLeft");
    assert_fox_animation(&animation["tags"][0], expected.len());

    let frames = sprites["frames"].as_object().unwrap();
    let playback = animation["frames"].as_array().unwrap();
    assert_eq!(frames.len(), expected.len());
    assert_eq!(playback.len(), expected.len());
    for (index, (meta, frame)) in playback.iter().zip(expected).enumerate() {
        let name = meta["name"].as_str().unwrap();
        assert_eq!(meta["sourceFrameIndex"], index);
        assert_eq!(meta["durationMs"], 125);
        let sprite = &frames[name];
        assert_eq!(sprite["sourceSize"], size_json(frame));
        assert_eq!(sprite["rotated"], false);
        assert_eq!(sprite["frame"], meta["rect"]);
        assert_eq!(sprite["spriteSourceSize"], meta["spriteSourceSize"]);
        let region = Rect::from_json(&sprite["frame"]);
        let crop = Rect::from_json(&sprite["spriteSourceSize"]);
        assert_frame(
            &sheet,
            region,
            crop,
            frame,
            &format!("Paper2D frame {index}"),
        );
    }
}

pub fn aseprite(path: &Path, expected: &[RgbaImage]) {
    let sheet = read_sheet(path);
    let atlas = read_json(path, "fox.json");
    let meta = &atlas["meta"];
    assert_eq!(meta["app"], "PixelPen");
    assert_eq!(meta["image"], "fox.png");
    assert_eq!(meta["size"], size_json(&sheet));
    assert_eq!(meta["frameTags"][0]["name"], FOX_ANIMATION);
    assert_eq!(meta["frameTags"][0]["direction"], "forward");
    assert_eq!(meta["frameTags"][0]["from"], 0);
    assert_eq!(meta["frameTags"][0]["to"], expected.len() - 1);
    assert_eq!(meta["layers"].as_array().unwrap().len(), 3);
    assert_eq!(
        meta["slices"][0]["keys"][0]["bounds"]["w"],
        expected[0].width()
    );

    let frames = atlas["frames"].as_array().unwrap();
    assert_eq!(frames.len(), expected.len());
    for (index, (meta, frame)) in frames.iter().zip(expected).enumerate() {
        assert_eq!(meta["duration"], 125);
        assert_eq!(meta["filename"], format!("fox_{:02}.png", index + 1));
        assert_eq!(meta["sourceSize"], size_json(frame));
        assert_eq!(meta["rotated"], false);
        let region = Rect::from_json(&meta["frame"]);
        let crop = Rect::from_json(&meta["spriteSourceSize"]);
        assert_frame(
            &sheet,
            region,
            crop,
            frame,
            &format!("Aseprite frame {index}"),
        );
    }
}

fn xml_attributes<'a>(line: &'a str, tag: &str, end: &str) -> BTreeMap<&'a str, &'a str> {
    // The non-animated fox tileset has a single image child. Parse each quoted
    // attribute and require the complete element to avoid accepting a partial match.
    let mut input = line
        .trim()
        .strip_prefix(tag)
        .unwrap()
        .strip_suffix(end)
        .unwrap();
    let mut attributes = BTreeMap::new();
    while !input.is_empty() {
        assert!(input.starts_with(char::is_whitespace));
        let (name, quoted) = input.trim_start().split_once('=').unwrap();
        assert!(name.bytes().all(|byte| byte.is_ascii_alphabetic()) && !name.is_empty());
        let (value, rest) = quoted.strip_prefix('"').unwrap().split_once('"').unwrap();
        assert!(!value.contains('<') && !value.contains('>'));
        assert!(
            attributes.insert(name, value).is_none(),
            "duplicate XML attribute {name}"
        );
        input = rest;
    }
    attributes
}

pub fn tiled(path: &Path, expected: &RgbaImage) {
    let sheet = read_sheet(path);
    let text = fs::read_to_string(path.join("fox.tsx")).unwrap();
    let mut lines = text.lines();
    assert_eq!(
        lines.next().unwrap(),
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
    );
    let tileset = xml_attributes(lines.next().unwrap(), "<tileset", ">");
    let image = xml_attributes(lines.next().unwrap(), "<image", "/>");
    assert_eq!(lines.next().unwrap(), "</tileset>");
    assert!(lines.next().is_none());
    assert_eq!(image["source"], "fox.png");
    assert_eq!(tileset["version"], "1.8");
    assert_eq!(tileset["name"], "fox");
    let number = |key| tileset[key].parse::<u32>().unwrap();
    let w = number("tilewidth");
    let h = number("tileheight");
    let columns = number("columns");
    let margin = number("margin");
    let spacing = number("spacing");
    let rows = number("tilecount") / columns;
    assert_eq!((w, h, columns, rows), (16, 16, 3, 3));
    assert_eq!(number("tilecount"), columns * rows);
    assert_eq!((margin, spacing), (1, 4));
    assert_eq!((w * columns, h * rows), expected.dimensions());
    assert_eq!(
        sheet.dimensions(),
        (
            image["width"].parse().unwrap(),
            image["height"].parse().unwrap()
        )
    );
    assert_eq!(
        sheet.dimensions(),
        (
            columns * w + (columns - 1) * spacing + 2 * margin,
            rows * h + (rows - 1) * spacing + 2 * margin
        )
    );

    let mut restored = RgbaImage::new(expected.width(), expected.height());
    for row in 0..rows {
        for column in 0..columns {
            let region = Rect {
                x: margin + column * (w + spacing),
                y: margin + row * (h + spacing),
                w,
                h,
            };
            copy_rect(&sheet, region, &mut restored, (w * column, h * row));
        }
    }
    assert_pixels(&restored, expected, "Tiled first frame");
}
