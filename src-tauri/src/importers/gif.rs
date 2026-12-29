use std::{
    fs::File,
    io::{BufReader, Read, Seek},
    path::Path,
};

use gif::{ColorOutput, DecodeOptions, DisposalMethod};
use image::{Rgba, RgbaImage};

use crate::{project_io::{FileResult, Kind}, schema::validate_size};

use super::{append_image, color_string, extension, file_name, image_project, MAX_IMPORT_BYTES};

pub fn import(path: &Path) -> FileResult<crate::schema::Project> {
    if !extension(path, "gif") {
        return Err(Kind::Unsupported.error("请选择 .gif 动图。"));
    }
    let file = File::open(path)?;
    if file.metadata()?.len() > MAX_IMPORT_BYTES {
        return Err(Kind::Limit.error("GIF 大小超出导入上限。"));
    }
    decode(BufReader::new(file), file_name(path))
}

fn decode(mut reader: impl Read + Seek, name: String) -> FileResult<crate::schema::Project> {
    let mut options = DecodeOptions::new();
    options.set_color_output(ColorOutput::RGBA);
    options.check_frame_consistency(true);
    let error = |source: gif::DecodingError| {
        use gif::DecodingError;
        let kind = match &source {
            DecodingError::OutOfMemory | DecodingError::MemoryLimit => Kind::Limit,
            DecodingError::Io(e) if e.kind() != std::io::ErrorKind::UnexpectedEof =>
                crate::project_io::error::io_kind(e),
            _ => Kind::CorruptInput,
        };
        kind.caused_by(format!("无法解析 GIF：{source}"), source)
    };
    let mut gif = options.clone().read_info(&mut reader).map_err(error)?;
    let (width, height) = (u32::from(gif.width()), u32::from(gif.height()));
    validate_size(width, height, 1, 1).map_err(|message| {
        if width == 0 || height == 0 { Kind::CorruptInput.error(message) } else { Kind::Limit.error(message) }
    })?;
    // gif 0.14 pads our empty global table with two black entries. A third-party
    // animation can use the same table as a real background. Check the whole
    // sequence before applying the legacy full-frame clear, even for early frames.
    let mut placeholder = gif.bg_color() == Some(0) && gif.global_palette() == Some(&[0; 6][..]);
    if placeholder {
        let mut count = 0;
        // next_frame_info skips the compressed pixels. Only decode them on the final pass.
        while let Some(frame) = gif.next_frame_info().map_err(error)? {
            count += 1;
            if count > crate::schema::MAX_FRAMES
                || frame.palette.is_none()
                || frame.dispose != DisposalMethod::Background
                || frame.interlaced
                || frame.needs_user_input
                || (u32::from(frame.width), u32::from(frame.height)) != (width, height)
            {
                placeholder = false;
                break;
            }
        }
        drop(gif);
        reader.rewind()?;
        gif = options.read_info(&mut reader).map_err(error)?;
    }
    let mut project = image_project(name, width, height);
    if let Some(palette) = gif.global_palette() {
        project.manifest.palette = palette
            .chunks_exact(3)
            .map(|rgb| color_string([rgb[0], rgb[1], rgb[2], 255]))
            .collect();
    }
    let background = gif
        .bg_color()
        .and_then(|i| gif.global_palette()?.get(i * 3..i * 3 + 3))
        .map(|rgb| Rgba([rgb[0], rgb[1], rgb[2], 255]));
    let mut canvas = RgbaImage::new(width, height);
    while let Some(frame) = gif.read_next_frame().map_err(error)? {
        let frame_bg = if placeholder || frame.transparent.is_some() {
            Rgba([0; 4])
        } else {
            background.unwrap_or(Rgba([0; 4]))
        };
        if project.manifest.frames.is_empty() && frame_bg[3] != 0 {
            canvas.pixels_mut().for_each(|pixel| *pixel = frame_bg);
        }
        let [left, top, w, h] = [frame.left, frame.top, frame.width, frame.height].map(u32::from);
        if left + w > width || top + h > height || frame.buffer.len() != w as usize * h as usize * 4
        {
            return Err(Kind::CorruptInput.error("GIF 帧尺寸超出逻辑画布。"));
        }
        let saved = (frame.dispose == DisposalMethod::Previous)
            .then(|| image::imageops::crop_imm(&canvas, left, top, w, h).to_image());
        for (pixel, rgba) in frame.buffer.chunks_exact(4).enumerate() {
            if rgba[3] != 0 {
                let (x, y) = (left + pixel as u32 % w, top + pixel as u32 / w);
                canvas.put_pixel(x, y, Rgba([rgba[0], rgba[1], rgba[2], rgba[3]]));
            }
        }
        let duration_ms = u32::from(frame.delay) * 10;
        if !(10..=10000).contains(&duration_ms) {
            return Err(Kind::Limit.error(format!(
                "GIF 第 {} 帧时长为 {duration_ms} 毫秒，超出当前工程支持的 10–10000 毫秒。",
                project.manifest.frames.len() + 1
            )));
        }
        append_image(&mut project, canvas.as_raw().clone(), duration_ms, true)?;
        match frame.dispose {
            DisposalMethod::Background => {
                for y in top..top + h {
                    for x in left..left + w {
                        canvas.put_pixel(x, y, frame_bg);
                    }
                }
            }
            DisposalMethod::Previous => {
                if let Some(saved) = saved {
                    image::imageops::replace(&mut canvas, &saved, i64::from(left), i64::from(top));
                }
            }
            DisposalMethod::Any | DisposalMethod::Keep => {}
        }
    }
    // GIF's finite count is the number of *additional* plays. No loop
    // extension is decoded as Finite(0), i.e. one play.
    if let gif::Repeat::Finite(extra) = gif.repeat() {
        project.manifest.metadata.animation_plays = Some(u32::from(extra) + 1);
    }
    project.manifest.validated_buffers().map_err(|msg| Kind::CorruptInput.error(msg))?;
    Ok(project)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{borrow::Cow, io::Cursor};

    #[test]
    fn partial_frames_keep_clear_and_restore_the_previous_image() {
        let mut bytes = Vec::new();
        let mut encoder = gif::Encoder::new(
            &mut bytes,
            3,
            1,
            &[0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
        )
        .unwrap();
        for (x, color, disposal, delay) in [
            (0, 1, DisposalMethod::Keep, 3),
            (1, 2, DisposalMethod::Previous, 7),
            (2, 3, DisposalMethod::Background, 19),
            (1, 2, DisposalMethod::Keep, 4),
        ] {
            encoder
                .write_frame(&gif::Frame {
                    left: x,
                    width: 1,
                    height: 1,
                    delay,
                    dispose: disposal,
                    transparent: Some(0),
                    buffer: Cow::Owned(vec![color]),
                    ..Default::default()
                })
                .unwrap();
        }
        encoder.into_inner().unwrap();
        let project = decode(Cursor::new(bytes), "fixture".into()).unwrap();
        let alpha: Vec<Vec<u8>> = project
            .manifest
            .frames
            .iter()
            .map(|frame| {
                project.cel_store[&frame.cels["import-layer"]]
                    .chunks_exact(4)
                    .map(|pixel| pixel[3])
                    .collect()
            })
            .collect();
        assert_eq!(
            alpha,
            [
                vec![255, 0, 0],
                vec![255, 255, 0],
                vec![255, 0, 255],
                vec![255, 255, 0]
            ]
        );
        assert_eq!(
            project
                .manifest
                .frames
                .iter()
                .map(|f| f.duration_ms)
                .collect::<Vec<_>>(),
            [30, 70, 190, 40]
        );
    }
}
