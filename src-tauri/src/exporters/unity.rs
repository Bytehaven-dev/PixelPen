use crate::project_io::{FileResult, Kind};
use serde_json::json;

pub mod prefab;

use super::{slice_borders, SheetExport};
use crate::{atlas::Rect, schema::{Frame, Slice9}};

// Match BuildClip in PixelPenAssetPostprocessor.cs, including its end key.
// The caller has already bounded the expanded count to 131,072 frames.
pub(super) fn distinct_key_times(frames: &[Frame], cycle: &[usize], slots: usize) -> bool {
    let mut elapsed_ms = 0u32;
    let mut previous = 0.0f32;
    for &index in cycle.iter().cycle().take(slots) {
        elapsed_ms += frames[index].duration_ms;
        let time = elapsed_ms as f32 / 1000.0;
        if time <= previous {
            return false;
        }
        previous = time;
    }
    true
}

#[cfg(test)]
pub fn serialize(export: &SheetExport<'_>, ppu: Option<f64>) -> FileResult<Vec<u8>> {
    super::json_bytes(&descriptor(export, ppu)?)
}

pub(crate) fn descriptor(export: &SheetExport<'_>, ppu: Option<f64>) -> FileResult<serde_json::Value> {
    let ppu = ppu.unwrap_or(16.0);
    if !ppu.is_finite() || ppu as f32 <= 0.0 || ppu > f64::from(f32::MAX) {
        return Err(Kind::InvalidInput.error("Unity pixels per unit must be a positive finite number representable as a float."));
    }

    let size = export.atlas.size();
    let canvas = export.canvas_size();
    let (pivot_x, pivot_y) = export.pivot_px();
    let slice9 = export.slice9()?;
    let mut frames = Vec::with_capacity(export.atlas.frames.len());
    for (i, frame) in export.atlas.frames.iter().enumerate() {
        let (pivot_x, pivot_y) = export.frame_pivot_px(frame.source_index);
        let region = flip_rect(frame.region, size.h);
        let trim = frame.trim_rect;
        let requested = (pivot_x - f64::from(trim.x), f64::from(trim.bottom()) - pivot_y);
        let px = requested.0.clamp(0.0, f64::from(trim.w));
        let py = requested.1.clamp(0.0, f64::from(trim.h));
        let pivot = json!({"x": px / f64::from(trim.w), "y": py / f64::from(trim.h)});
        let (dx, dy) = (px - requested.0, py - requested.1);
        // BuildClip divides the pixel offset by PPU in single precision.
        if (!(dx as f32 / ppu as f32).is_finite() || !(dy as f32 / ppu as f32).is_finite())
            && export.clips.iter().any(|clip| (clip.from..=clip.to).contains(&i))
        {
            return Err(Kind::Limit.error("轴心偏移超出 Unity 的数值范围，请增大每单位像素数。 / Increase Unity pixels per unit to keep pivot offsets finite."));
        }
        let pivot_offset = json!({"x": dx, "y": dy});
        let borders = slice9.map(|slice| {
            if frame.empty { Slice9 { l: 0, r: 0, t: 0, b: 0 } }
            else { trim_borders(slice, trim, frame.source_size.w, frame.source_size.h) }
        });
        let (hitboxes, sockets) = export.source_frame_metadata(frame, true);
        let source_frame = &export.manifest.frames[frame.source_index];
        frames.push(json!({
            "index": i, "sourceFrameIndex": frame.source_index, "name": export.frame_name(frame),
            "rect": region, "sourceSize": frame.source_size,
            "spriteSourceSize": flip_rect(trim, frame.source_size.h), "empty": frame.empty,
            "durationMs": source_frame.duration_ms, "pivot": pivot, "pivotOffset": pivot_offset,
            "slice9": slice_borders(borders),
            "hitboxes": hitboxes, "sockets": sockets, "events": source_frame.events,
        }));
    }

    Ok(json!({
        "schemaVersion": "1.0", "image": export.image(),
        "materialMapsDeclared": true, "normalImage": export.normal_image(), "lutImage": export.lut_image(), "size": size, "ppu": ppu,
        "emissionImage": export.emission_image(), "specularImage": export.specular_image(),
        "pivot": { "x": unit(pivot_x / f64::from(canvas.w)), "y": unit(1.0 - pivot_y / f64::from(canvas.h)) },
        "slice9": slice_borders(slice9), "tags": export.engine_clips(), "frames": frames,
    }))
}

fn unit(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

fn flip_rect(rect: Rect, height: u32) -> Rect {
    Rect {
        y: height - rect.bottom(),
        ..rect
    }
}

fn trim_borders(slice: Slice9, crop: Rect, width: u32, height: u32) -> Slice9 {
    let max_w = crop.w.saturating_sub(1);
    let max_h = crop.h.saturating_sub(1);
    let l = slice.l.saturating_sub(crop.x).min(max_w);
    let t = slice.t.saturating_sub(crop.y).min(max_h);
    Slice9 {
        l,
        r: crop.right().saturating_sub(width - slice.r).min(max_w - l),
        t,
        b: crop.bottom().saturating_sub(height - slice.b).min(max_h - t),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use crate::exporters::test_support::{context, fixture_atlas, project, source_box, test_clips};
    use crate::schema::{BoxKind, MetadataBox, Socket, SocketKeyframe};

    #[test]
    fn uses_bottom_left_rects_normalized_pivots_and_trimmed_nine_slice_borders() {
        let mut project = project();
        project.manifest.metadata.boxes.push(MetadataBox {
            id: "body".into(),
            name: "Body".into(),
            kind: BoxKind::Hurtbox,
            from_frame: 0,
            to_frame: 1,
            rect: source_box(),
            props: Default::default(),
        });
        project.manifest.metadata.sockets.push(Socket {
            id: "hand".into(),
            name: "Hand".into(),
            keyframes: [(
                0,
                SocketKeyframe {
                    x: 8.0,
                    y: 12.0,
                    angle: 45.0,
                },
            )]
            .into(),
        });
        let atlas = fixture_atlas(true);
        let clips = test_clips();
        let json: Value = serde_json::from_slice(
            &serialize(&context(&project, &atlas, &clips), Some(32.0)).unwrap(),
        )
        .unwrap();
        let out = &json["frames"][0];
        assert_eq!(json["ppu"], 32.0);
        assert_eq!(json["pivot"], json!({"x": 0.25, "y": 0.75}));
        assert_eq!(
            json["slice9"],
            json!({"left": 3, "bottom": 4, "right": 2, "top": 2})
        );
        assert_eq!(
            out["slice9"],
            json!({"left": 1, "bottom": 2, "right": 1, "top": 1})
        );
        let frame = atlas.frames[0];
        assert_eq!(
            out["rect"]["y"],
            atlas.sheet.height() - frame.region.bottom()
        );
        assert_eq!(out["spriteSourceSize"]["y"], 2);
        assert!((out["pivot"]["x"].as_f64().unwrap() - 10.0 / 45.0).abs() < 1e-10);
        assert!((out["pivot"]["y"].as_f64().unwrap() - 34.0 / 45.0).abs() < 1e-10);
        assert_eq!(out["hitboxes"][0]["rect"]["y"], 33.0);
        assert_eq!(json["frames"][1]["sockets"][0]["y"], 36.0);
        assert_eq!(json["frames"][1]["sockets"][0]["angle"], -45.0);
        assert_eq!(json["normalImage"], "Fixture_n.png");
    }
}
