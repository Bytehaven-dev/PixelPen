pub mod aseprite;
pub mod bmfont;
pub mod godot;
pub mod ldtk;
pub mod media;
pub mod paperdoll;
pub mod tiled;
pub mod tilemap;
pub mod unity;
pub mod unreal;

use crate::project_io::{FileResult, Kind};
use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::atlas::{Atlas, PackedFrame, Size};
use crate::schema::{AnimationDirection, Layer, LayerKind, ProjectManifest, Slice9};

pub(crate) const FNV1A64_OFFSET: u64 = 0xcbf29ce484222325;
pub(crate) const FNV1A64_PRIME: u64 = 0x100000001b3;

#[inline]
pub(crate) fn fnv1a64_step(hash: u64, byte: u8) -> u64 {
    (hash ^ u64::from(byte)).wrapping_mul(FNV1A64_PRIME)
}

pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    bytes.iter().copied().fold(FNV1A64_OFFSET, fnv1a64_step)
}

/// Format a UTF-8 string as a JSON double-quoted string literal without fallible I/O.
pub(crate) fn json_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                let code = c as u32;
                out.push_str("\\u00");
                out.push(HEX[((code >> 4) & 0xf) as usize] as char);
                out.push(HEX[(code & 0xf) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PaletteMode {
    #[default]
    Diffuse,
    Variants,
    Lut,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum AsepriteFormat {
    #[default]
    Hash,
    Array,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MaterialBranch {
    /// Merged multi-skin jobs have no layer root. Older split packets omit variantId.
    pub root_layer_id: Option<String>,
    pub item_id: Option<String>,
    pub variant_id: Option<String>,
    pub cels: crate::schema::MaterialCels,
}

/// One-shot settings outside the frozen on-disk ExportProfile schema.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct ExportOptions {
    pub palette_mode: PaletteMode,
    pub variant_id: Option<String>,
    /// A temporary emission plane extracted from this variant already carries its alpha.
    pub emission_variant: Option<String>,
    pub material_branches: Vec<MaterialBranch>,
    pub aseprite_format: AsepriteFormat,
    pub frame: Option<usize>,
    /// Single animation selected for this export only, independent of saved profiles.
    pub tag_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub name: String,
    pub from: usize,
    pub to: usize,
    pub direction: AnimationDirection,
    #[serde(rename = "loop")]
    pub looping: bool,
    #[serde(skip)]
    pub plays: u32,
    pub color: String,
    pub frame_indices: Vec<usize>,
}

impl Clip {
    fn new(
        name: String,
        from: usize,
        to: usize,
        direction: AnimationDirection,
        looping: bool,
        color: String,
    ) -> Self {
        Self {
            name,
            from,
            to,
            direction,
            looping,
            plays: u32::from(!looping),
            color,
            frame_indices: playback(from, to, direction, looping),
        }
    }
}

fn playback(from: usize, to: usize, direction: AnimationDirection, looping: bool) -> Vec<usize> {
    let mut frames: Vec<_> = (from..=to).collect();
    match direction {
        AnimationDirection::Forward => {}
        AnimationDirection::Reverse => frames.reverse(),
        AnimationDirection::Pingpong => {
            let return_start = from + usize::from(looping);
            frames.extend((return_start..to).rev());
        }
    }
    frames
}

pub fn clips(
    manifest: &ProjectManifest,
    first: usize,
    last: usize,
    only_tag: Option<usize>,
) -> Vec<Clip> {
    let mut clips = Vec::new();
    let mut names = HashSet::new();
    for (i, tag) in manifest.tags.iter().enumerate() {
        if only_tag.is_some_and(|index| index != i) {
            continue;
        }
        let from = tag.from.max(first);
        let to = tag.to.min(last);
        if from <= to {
            let name = if tag.name.trim().is_empty() {
                "animation"
            } else {
                &tag.name
            };
            let mut unique = name.to_owned();
            let mut serial = 2;
            while !names.insert(unique.to_lowercase()) {
                unique = format!("{name}_{serial}");
                serial += 1;
            }
            let mut clip = Clip::new(
                unique,
                from - first,
                to - first,
                tag.direction,
                tag.r#loop,
                tag.color.clone(),
            );
            if tag.r#loop {
                if let Some(&plays) = manifest.metadata.tag_plays.get(&tag.id) {
                    clip.plays = u32::from(plays);
                }
            }
            clips.push(clip);
        }
    }
    if clips.is_empty() {
        let plays = manifest.metadata.animation_plays.unwrap_or(0);
        let mut clip = Clip::new(
            "default".into(),
            0,
            last - first,
            AnimationDirection::Forward,
            plays != 1,
            "#000000".into(),
        );
        clip.plays = plays;
        clips.push(clip);
    }
    clips
}

/// SpriteFrames and Unity clips have a loop switch but no repeat count.
/// Repeat references to the same slices, so poses, delays and events share
/// the exact sequence already used by both runtime importers.
pub fn expand_engine_repeats(
    clips: &mut [Clip],
    allow_single_cycle: bool,
    unity_frames: Option<&[crate::schema::Frame]>,
) -> FileResult<()> {
    // Bound the total expanded slots per sheet. Each produces a Godot text
    // resource entry or Unity keyframes, not just a small integer in JSON.
    const MAX_REPEAT_SLOTS: usize = 131_072;
    let mut remaining = MAX_REPEAT_SLOTS;
    for clip in clips {
        if clip.plays == 0 {
            continue;
        }
        // A saved tag may specify one play while its loop flag is still set.
        // Match the editor's one-shot ping-pong return to the starting pose.
        if clip.plays == 1 && clip.looping && clip.direction == AnimationDirection::Pingpong {
            clip.frame_indices = playback(clip.from, clip.to, clip.direction, false);
        }
        clip.looping = false;
        if clip.plays == 1 {
            continue;
        }
        let count = clip.plays as usize;
        let slots = clip.frame_indices.len().saturating_mul(count);
        if slots > remaining
            || unity_frames.is_some_and(|frames| !unity::distinct_key_times(frames, &clip.frame_indices, slots))
        {
            if allow_single_cycle {
                clip.plays = 1;
                continue;
            }
            if slots > remaining {
                return Err(Kind::Limit.error(format!(
                    "「{0}」播放 {1} 次将超过每张图集 {2} 帧的有限循环展开上限。请减少次数、按标签拆分，或允许超限动画只播一轮。 / Playing “{0}” {1} times exceeds the {2} repeated-frame slots per atlas. Reduce repeats, split by tag or allow one cycle for oversized clips (--allow-single-cycle).",
                    clip.name, count, MAX_REPEAT_SLOTS
                )));
            }
            return Err(Kind::Limit.error(format!(
                "「{0}」播放 {1} 次后，Unity 的时间精度不足以区分相邻关键帧。请减少次数，或允许超限动画只播一轮。 / Playing “{0}” {1} times gives adjacent Unity keys the same timestamp. Reduce repeats or allow one cycle (--allow-single-cycle).",
                clip.name, count
            )));
        }
        remaining -= slots;
        clip.frame_indices = clip.frame_indices.repeat(count);
    }
    Ok(())
}

/// In the engine manifests, plays describes the cycles already represented
/// by frameIndices (zero denotes an infinite loop). Other formats use Clip.
#[derive(Serialize)]
pub struct EngineClip<'a> {
    #[serde(flatten)]
    clip: &'a Clip,
    plays: u32,
}

pub(crate) fn under_layer<'a>(
    manifest: &'a ProjectManifest,
    mut layer: &'a Layer,
    root: &str,
) -> bool {
    for _ in 0..manifest.layers.len() {
        if layer.id == root {
            return true;
        }
        let Some(parent) = layer
            .parent_id
            .as_ref()
            .and_then(|id| manifest.layers.iter().find(|parent| parent.id == *id))
        else {
            return false;
        };
        layer = parent;
    }
    false
}

pub struct SheetExport<'a> {
    pub manifest: &'a ProjectManifest,
    pub atlas: &'a Atlas,
    pub base: &'a str,
    pub clips: &'a [Clip],
    pub layer_root: Option<&'a str>,
    pub has_lut: bool,
    pub scale: u32,
    pub aseprite_format: AsepriteFormat,
}

impl SheetExport<'_> {
    pub fn engine_clips(&self) -> Vec<EngineClip<'_>> {
        self.clips.iter().map(|clip| EngineClip { clip, plays: clip.plays }).collect()
    }

    pub fn image(&self) -> String {
        format!("{}.png", self.base)
    }

    pub fn normal_image(&self) -> Option<String> {
        self.atlas
            .normal_sheet
            .as_ref()
            .map(|_| format!("{}_n.png", self.base))
    }

    pub fn emission_image(&self) -> Option<String> {
        self.atlas
            .emission_sheet
            .as_ref()
            .map(|_| format!("{}_e.png", self.base))
    }

    pub fn specular_image(&self) -> Option<String> {
        self.atlas
            .specular_sheet
            .as_ref()
            .map(|_| format!("{}_s.png", self.base))
    }

    pub fn lut_image(&self) -> Option<String> {
        self.has_lut.then(|| format!("{}_lut.png", self.base))
    }

    pub fn frame_name(&self, frame: &PackedFrame) -> String {
        let width = ((self.manifest.frames.len().ilog10() + 1) as usize).max(2);
        let number = frame.source_index + 1;
        format!("{}_{number:0width$}", self.base)
    }

    fn canvas_size(&self) -> Size {
        Size {
            w: self.manifest.width * self.scale,
            h: self.manifest.height * self.scale,
        }
    }

    /// Position in the untrimmed, scaled source canvas.
    pub fn pivot_px(&self) -> (f64, f64) {
        self.scale_pivot(self.manifest.metadata.pivot)
    }

    pub fn frame_pivot_px(&self, frame: usize) -> (f64, f64) {
        let metadata = &self.manifest.metadata;
        self.scale_pivot(
            metadata
                .frame_pivots
                .get(&frame)
                .copied()
                .unwrap_or(metadata.pivot),
        )
    }

    fn scale_pivot(&self, pivot: crate::schema::Pivot) -> (f64, f64) {
        let size = self.canvas_size();
        if pivot.normalized {
            (pivot.x * f64::from(size.w), pivot.y * f64::from(size.h))
        } else {
            (
                pivot.x * f64::from(self.scale),
                pivot.y * f64::from(self.scale),
            )
        }
    }

    pub fn slice9(&self) -> FileResult<Option<Slice9>> {
        self.manifest
            .metadata
            .slice9
            .map(|slice| {
                if slice.l.saturating_add(slice.r) >= self.manifest.width
                    || slice.t.saturating_add(slice.b) >= self.manifest.height
                {
                    return Err(Kind::InvalidInput.error("九宫格中心至少需要 1×1 像素。 / The 9-slice center must be at least 1×1 pixel."));
                }
                Ok(Slice9 {
                    l: slice.l * self.scale,
                    r: slice.r * self.scale,
                    t: slice.t * self.scale,
                    b: slice.b * self.scale,
                })
            })
            .transpose()
    }

    pub fn layers(&self) -> impl Iterator<Item = &Layer> {
        self.manifest.layers.iter().filter(|layer| {
            layer.kind != LayerKind::Reference
                && self
                    .layer_root
                    .is_none_or(|root| under_layer(self.manifest, layer, root))
        })
    }

    pub fn source_frame_metadata(
        &self,
        frame: &PackedFrame,
        bottom_left: bool,
    ) -> (Vec<Value>, Vec<Value>) {
        let scale = f64::from(self.scale);
        let height = f64::from(frame.source_size.h);
        let index = frame.source_index;
        let hitboxes = self
            .manifest
            .metadata
            .boxes
            .iter()
            .filter(|b| (b.from_frame..=b.to_frame).contains(&index))
            .map(|b| {
                let (x, mut y, w, h) = (
                    b.rect.x * scale,
                    b.rect.y * scale,
                    b.rect.w * scale,
                    b.rect.h * scale,
                );
                if bottom_left {
                    y = height - y - h;
                }
                json!({"id": b.id, "name": b.name, "kind": b.kind,
                    "rect": {"x": x, "y": y, "w": w, "h": h}, "props": b.props})
            })
            .collect();
        let sockets = self.manifest.metadata.sockets.iter().filter_map(|socket| {
            let (_, key) = socket.keyframes.range(..=index).next_back()?;
            let (mut y, mut angle) = (key.y * scale, key.angle);
            if bottom_left {
                y = height - y;
                angle = -angle;
            }
            Some(json!({"id": socket.id, "name": socket.name, "x": key.x * scale, "y": y, "angle": angle}))
        }).collect();
        (hitboxes, sockets)
    }

    pub fn top_left_frame(&self, index: usize, frame: &PackedFrame) -> Value {
        let (hitboxes, sockets) = self.source_frame_metadata(frame, false);
        let (pivot_x, pivot_y) = self.frame_pivot_px(frame.source_index);
        let source_frame = &self.manifest.frames[frame.source_index];
        json!({
            "index": index, "sourceFrameIndex": frame.source_index, "name": self.frame_name(frame),
            "rect": frame.region, "sourceSize": frame.source_size, "spriteSourceSize": frame.trim_rect,
            "empty": frame.empty, "durationMs": source_frame.duration_ms,
            "pivot": { "x": pivot_x, "y": pivot_y },
            "offset": { "x": f64::from(frame.source_size.w) / 2.0 - pivot_x,
                        "y": f64::from(frame.source_size.h) / 2.0 - pivot_y },
            "hitboxes": hitboxes, "sockets": sockets, "events": source_frame.events,
        })
    }

    pub fn top_left_frames(&self) -> Vec<Value> {
        self.atlas
            .frames
            .iter()
            .enumerate()
            .map(|(i, f)| self.top_left_frame(i, f))
            .collect()
    }
}

pub fn slice_borders(slice: Option<Slice9>) -> Option<Value> {
    slice.map(|s| json!({"left": s.l, "bottom": s.b, "right": s.r, "top": s.t}))
}

pub fn json_bytes(value: &Value) -> FileResult<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(value)
        .map_err(|source| Kind::Internal.caused_by(source.to_string(), source))?;
    bytes.push(b'\n');
    Ok(bytes)
}

#[cfg(test)]
pub(crate) mod test_support {
    use image::{Rgba, RgbaImage};

    use crate::atlas::{Atlas, AtlasBuilder};
    use crate::project_io::open_project;
    use crate::schema::{LayerSplit, PackingLayout, PackingOptions, Project, Rect, Slice9};

    use super::{AnimationDirection, Clip, SheetExport};

    pub fn project() -> Project {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/fox.pxp");
        let mut project = open_project(&path).unwrap();
        project.manifest.metadata.pivot.x = 0.25;
        project.manifest.metadata.pivot.y = 0.25;
        project.manifest.metadata.slice9 = Some(Slice9 {
            l: 3,
            r: 2,
            t: 2,
            b: 4,
        });
        project.manifest.frames[0].duration_ms = 45;
        project.manifest.frames[1].duration_ms = 80;
        project.manifest.frames[2].duration_ms = 155;
        project
    }

    pub fn fixture_atlas(normal: bool) -> Atlas {
        let options = PackingOptions {
            layout: PackingLayout::StripV,
            pot: false,
            square: None,
            columns: None,
            trim: true,
            padding: 1,
            extrude: 1,
            dedup: false,
            layer_split: LayerSplit::Merged,
            scale: 1,
        };
        let mut builder = AtlasBuilder::new(&options).unwrap();
        for i in 0..3 {
            let diffuse = RgbaImage::from_fn(48, 48, |x, y| {
                if (2..47).contains(&x) && (1..46).contains(&y) {
                    Rgba([20, 40, 90, 255])
                } else {
                    Rgba([0; 4])
                }
            });
            let companion =
                normal.then(|| RgbaImage::from_pixel(48, 48, Rgba([128, 128, 255, 255])));
            builder.push(i, diffuse, companion).unwrap();
        }
        builder.finish().unwrap()
    }

    pub fn test_clips() -> Vec<Clip> {
        vec![
            Clip::new(
                "run & turn".into(),
                0,
                2,
                AnimationDirection::Pingpong,
                true,
                "#ff0000".into(),
            ),
            Clip::new(
                "reverse".into(),
                0,
                1,
                AnimationDirection::Reverse,
                false,
                "#000000".into(),
            ),
        ]
    }

    pub fn context<'a>(
        project: &'a Project,
        atlas: &'a Atlas,
        clips: &'a [Clip],
    ) -> SheetExport<'a> {
        SheetExport {
            manifest: &project.manifest,
            atlas,
            base: "Fixture",
            clips,
            layer_root: None,
            has_lut: false,
            scale: 1,
            aseprite_format: super::AsepriteFormat::Hash,
        }
    }

    #[test]
    fn pingpong_plays_back_to_the_first_frame_when_it_does_not_loop() {
        use super::playback;
        assert_eq!(
            playback(0, 2, AnimationDirection::Pingpong, false),
            [0, 1, 2, 1, 0]
        );
        assert_eq!(
            playback(0, 2, AnimationDirection::Pingpong, true),
            [0, 1, 2, 1]
        );
        assert_eq!(playback(2, 2, AnimationDirection::Pingpong, false), [2]);
    }

    pub fn source_box() -> Rect {
        Rect {
            x: 2.0,
            y: 7.0,
            w: 15.0,
            h: 8.0,
        }
    }
}
