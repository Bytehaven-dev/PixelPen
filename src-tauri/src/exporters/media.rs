use crate::project_io::{AppError, FileResult, Kind, error::io_kind};
use std::io::{Seek, SeekFrom, Write};

use gif::{DisposalMethod, Encoder, Frame, Repeat};
use image::{codecs::png, ExtendedColorType, ImageEncoder, RgbaImage};

use crate::atlas::{scaled_size, Size, MAX_ATLAS_SIDE};

fn gif_error(source: gif::EncodingError) -> AppError {
    let kind = match &source {
        gif::EncodingError::Io(error) => io_kind(error),
        gif::EncodingError::OutOfMemory => Kind::Limit,
        _ => Kind::InvalidInput,
    };
    kind.caused_by(source.to_string(), source)
}

fn png_error(source: ::png::EncodingError) -> AppError {
    let kind = match &source {
        ::png::EncodingError::IoError(error) => io_kind(error),
        ::png::EncodingError::LimitsExceeded => Kind::Limit,
        _ => Kind::InvalidInput,
    };
    kind.caused_by(source.to_string(), source)
}

pub(crate) fn frame_size(width: u32, height: u32, scale: u32) -> FileResult<Size> {
    let size = scaled_size(width, height, scale).map_err(|message| {
        if (1..=8).contains(&scale) && width > 0 && height > 0 {
            Kind::Limit.error(message)
        } else {
            Kind::InvalidInput.error(message)
        }
    })?;
    if size.w > MAX_ATLAS_SIDE || size.h > MAX_ATLAS_SIDE {
        return Err(Kind::Limit.error("The scaled frame exceeds 4096 × 4096 pixels."));
    }
    Ok(size)
}

pub fn scale(image: RgbaImage, scale: u32) -> FileResult<RgbaImage> {
    let size = frame_size(image.width(), image.height(), scale)?;
    if scale == 1 {
        return Ok(image);
    }
    let src_w = image.width() as usize;
    let src_h = image.height() as usize;
    let factor = scale as usize;
    let dst_row_bytes = size.w as usize * 4;
    let src_raw = image.as_raw();
    let mut dst_raw = vec![0u8; dst_row_bytes * size.h as usize];
    for y in 0..src_h {
        let src_row = &src_raw[y * src_w * 4..(y + 1) * src_w * 4];
        let first_dst = y * factor * dst_row_bytes;
        let out_row = &mut dst_raw[first_dst..first_dst + dst_row_bytes];
        let step = factor * 4;
        for (src_px, dst_chunk) in src_row.chunks_exact(4).zip(out_row.chunks_exact_mut(step)) {
            for dst_px in dst_chunk.chunks_exact_mut(4) {
                dst_px.copy_from_slice(src_px);
            }
        }
        for copy in 1..factor {
            let target = first_dst + copy * dst_row_bytes;
            dst_raw.copy_within(first_dst..first_dst + dst_row_bytes, target);
        }
    }
    RgbaImage::from_raw(size.w, size.h, dst_raw)
        .ok_or_else(|| Kind::Internal.error("Scaled frame buffer mismatch."))
}

pub fn sequence_name(base: &str, tag: &str, frame: usize) -> String {
    format!("{base}_{tag}_{frame:02}.png")
}

pub fn write_png(output: impl Write, image: &RgbaImage) -> FileResult<()> {
    png::PngEncoder::new_with_quality(
        output,
        png::CompressionType::Fast,
        png::FilterType::Adaptive,
    )
    .write_image(
        image.as_raw(),
        image.width(),
        image.height(),
        ExtendedColorType::Rgba8,
    )
    .map_err(AppError::from)
}

pub fn gif_delays(durations_ms: &[u32]) -> FileResult<Vec<u16>> {
    let mut sum_ms = 0u64;
    let mut written_cs = 0;
    durations_ms
        .iter()
        .map(|&duration| {
            sum_ms += u64::from(duration);
            // Round the total elapsed time at each boundary. Rounding the
            // individual delays would accumulate a drift over long animations.
            let next_cs = (sum_ms + 5) / 10;
            let delay = u16::try_from(next_cs - written_cs)
                .map_err(|source| Kind::Limit.caused_by("A GIF frame delay exceeds 65535 centiseconds.", source))?;
            written_cs = next_cs;
            if delay == 0 {
                return Err(Kind::InvalidInput.error("GIF frames must last at least one centisecond."));
            }
            Ok(delay)
        })
        .collect()
}

/// Total plays, with zero denoting infinite playback (APNG and WebP).
pub struct PlayCount(pub u32);

impl PlayCount {
    pub(crate) fn gif(&self) -> FileResult<Option<Repeat>> {
        match self.0 {
            0 => Ok(Some(Repeat::Infinite)),
            1 => Ok(None),
            count => u16::try_from(count - 1)
                .map(|extra| Some(Repeat::Finite(extra)))
                .map_err(|source| Kind::Limit.caused_by("GIF 最多可播放 65536 次。 / GIF supports up to 65536 plays.", source)),
        }
    }

    pub(crate) fn webp(&self) -> FileResult<u16> {
        u16::try_from(self.0)
            .map_err(|source| Kind::Limit.caused_by("WebP 最多可播放 65535 次。 / WebP supports up to 65535 plays.", source))
    }
}

impl From<bool> for PlayCount {
    fn from(looping: bool) -> Self {
        Self(u32::from(!looping))
    }
}

fn unused_gif_index(indices: &[u8]) -> Option<u8> {
    let mut used = [false; 256];
    for &index in indices {
        used[usize::from(index)] = true;
    }
    used.iter().position(|&taken| !taken).map(|i| i as u8)
}

fn preserve_gif_mask(frame: &mut Frame<'_>, rgba: &[u8]) {
    let (Some(clear), Some(palette)) = (frame.transparent, &mut frame.palette) else {
        return;
    };
    // NeuQuant can assign the transparent index to visible pixels, too.
    // Exact palettes never collide, including 255 colors plus transparency.
    let collides = |(&index, pixel): (&u8, &[u8])| index == clear && pixel[3] != 0;
    if palette.len() != 256 * 3 || !frame.buffer.iter().zip(rgba.chunks_exact(4)).any(collides) {
        return;
    }
    let start = usize::from(clear) * 3;
    let opaque = if let Some(spare) = unused_gif_index(&frame.buffer) {
        // Keep the quantized RGB exactly when there is room for both alpha values.
        palette.copy_within(start..start + 3, usize::from(spare) * 3);
        spare
    } else {
        // More than 255 visible colors and no spare entry. Only the colliding
        // pixels need the nearest other opaque color in this frame's palette.
        (0..=u8::MAX)
            .filter(|&i| i != clear)
            .min_by_key(|&i| {
                (0..3).map(|c| {
                    let delta = palette[start + c].abs_diff(palette[usize::from(i) * 3 + c]);
                    u32::from(delta).pow(2)
                }).sum::<u32>()
            })
            .unwrap_or(clear.wrapping_add(1))
    };
    for (index, pixel) in frame.buffer.to_mut().iter_mut().zip(rgba.chunks_exact(4)) {
        if *index == clear && pixel[3] != 0 {
            *index = opaque;
        }
    }
}

pub fn write_gif(
    output: impl Write,
    durations_ms: &[u32],
    frames: impl IntoIterator<Item = FileResult<RgbaImage>>,
    plays: impl Into<PlayCount>,
) -> FileResult<()> {
    let repeat = plays.into().gif()?;
    let delays = gif_delays(durations_ms)?;
    let mut images = frames.into_iter();
    let first = images
        .next()
        .ok_or_else(|| Kind::InvalidInput.error("No frames were selected for the GIF."))??;
    let (width, height) = first.dimensions();
    let valid_side = |n| {
        if n == 0 {
            return Err(Kind::InvalidInput.error("GIF frame dimensions are invalid."));
        }
        u16::try_from(n).map_err(|source| Kind::Limit.caused_by("GIF frame dimensions are invalid.", source))
    };
    let w = valid_side(width)?;
    let h = valid_side(height)?;
    let mut encoder = Encoder::new(output, w, h, &[]).map_err(gif_error)?;
    if let Some(repeat) = repeat {
        encoder
            .set_repeat(repeat)
            .map_err(gif_error)?;
    }

    // Keep just the indexed frame until we know whether the next frame needs a clear.
    let mut pending = None;
    let mut first_transparent = false;
    let mut emit = |mut frame: Frame<'static>, clear: bool| {
        // Background disposal on an opaque frame can expose the global background.
        // Signal transparency with an unused entry, never sacrificing a real color.
        if clear && frame.transparent.is_none()
            && let Some(palette) = &mut frame.palette
        {
            if let Ok(index) = u8::try_from(palette.len() / 3) {
                palette.extend_from_slice(&[0; 3]);
                frame.transparent = Some(index);
            } else {
                // The quantizer allocates 256 entries even when some are unused.
                frame.transparent = unused_gif_index(&frame.buffer);
            }
        }
        encoder.write_frame(&frame).map_err(gif_error)
    };
    let mut images = std::iter::once(Ok(first)).chain(images);
    for (index, delay) in delays.into_iter().enumerate() {
        crate::project_io::checkpoint()?;
        let image = images.next().ok_or_else(|| Kind::InvalidInput.error("Missing GIF frame."))??;
        if image.dimensions() != (width, height) {
            return Err(Kind::InvalidInput.error("GIF frames must have equal dimensions."));
        }
        let mut raw = image.into_raw();
        let mut frame = Frame::from_rgba_speed(w, h, &mut raw, 10);
        preserve_gif_mask(&mut frame, &raw);
        frame.delay = delay;
        frame.dispose = DisposalMethod::Background;
        let transparent = frame.transparent.is_some();
        if let Some(previous) = pending.replace(frame) {
            // Some readers choose RGB or RGBA from frame one. When streaming
            // longer clips, a transparent frame may still be beyond the lookahead.
            let may_need_alpha = index == 1 && durations_ms.len() > 2;
            emit(previous, transparent || may_need_alpha)?;
        } else {
            first_transparent = transparent;
        }
    }
    if images.next().is_some() {
        return Err(Kind::InvalidInput.error("Missing GIF frame duration."));
    }
    if let Some(last) = pending {
        emit(last, repeat.is_some() && first_transparent)?;
    }
    encoder.into_inner().map_err(gif_error)?;
    Ok(())
}

pub fn write_apng(
    output: impl Write,
    durations_ms: &[u32],
    frames: impl IntoIterator<Item = FileResult<RgbaImage>>,
    plays: impl Into<PlayCount>,
) -> FileResult<()> {
    let (size, mut frames) = animation_frames(frames)?;
    let mut encoder = ::png::Encoder::new(output, size.0, size.1);
    encoder.set_color(::png::ColorType::Rgba);
    encoder.set_depth(::png::BitDepth::Eight);
    encoder.set_compression(::png::Compression::Fast);
    encoder
        .set_animated(
            durations_ms
                .len()
                .try_into()
                .map_err(|source| Kind::Limit.caused_by("Too many APNG frames.", source))?,
            plays.into().0,
        )
        .map_err(png_error)?;
    let mut writer = encoder.write_header().map_err(png_error)?;
    writer
        .set_blend_op(::png::BlendOp::Source)
        .map_err(png_error)?;
    writer
        .set_dispose_op(::png::DisposeOp::None)
        .map_err(png_error)?;
    for &duration in durations_ms {
        crate::project_io::checkpoint()?;
        let image = animation_frame(&mut frames, size)?;
        let (mut numerator, mut denominator) = (duration, 1000);
        while denominator != 0 {
            (numerator, denominator) = (denominator, numerator % denominator);
        }
        let ticks = u16::try_from(duration / numerator)
            .map_err(|source| Kind::Limit.caused_by("The APNG delay cannot be represented exactly.", source))?;
        writer
            .set_frame_delay(ticks, (1000 / numerator) as u16)
            .map_err(png_error)?;
        writer.write_image_data(image.as_raw()).map_err(png_error)?;
    }
    check_animation_end(&mut frames)?;
    writer.finish().map_err(png_error)
}

pub fn write_webp(
    mut output: impl Write + Seek,
    durations_ms: &[u32],
    frames: impl IntoIterator<Item = FileResult<RgbaImage>>,
    plays: impl Into<PlayCount>,
) -> FileResult<()> {
    let plays = plays.into().webp()?;
    let (size, mut frames) = animation_frames(frames)?;
    if durations_ms.is_empty() {
        return Err(Kind::InvalidInput.error("No frame durations were supplied for the WebP animation."));
    }
    let start = output.stream_position()?;
    output.write_all(b"RIFF\0\0\0\0WEBP")?;
    let mut extended = [0; 10];
    extended[0] = 0x02;
    extended[4..7].copy_from_slice(&uint24(size.0 - 1)?);
    extended[7..10].copy_from_slice(&uint24(size.1 - 1)?);
    write_chunk(&mut output, b"VP8X", &extended)?;
    let mut anim = [0; 6];
    anim[4..].copy_from_slice(&plays.to_le_bytes());
    write_chunk(&mut output, b"ANIM", &anim)?;

    let mut has_alpha = false;
    let workers = if durations_ms.len() >= 4 {
        std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1)
            .min(4)
    } else {
        1
    };
    let encode_vp8l = |image: &RgbaImage, encoded: &mut Vec<u8>| -> FileResult<bool> {
        let alpha = image.as_raw().chunks_exact(4).any(|px| px[3] != 255);
        encoded.clear();
        image::codecs::webp::WebPEncoder::new_lossless(&mut *encoded)
            .write_image(image.as_raw(), size.0, size.1, ExtendedColorType::Rgba8)
            .map_err(AppError::from)?;
        if !encoded.get(12..).is_some_and(|chunk| chunk.starts_with(b"VP8L")) {
            return Err(Kind::Internal.error("The lossless encoder did not produce a VP8L chunk."));
        }
        Ok(alpha)
    };
    fn write_anmf(
        output: &mut impl Write,
        extended: &[u8; 10],
        duration: u32,
        bitstream: &[u8],
    ) -> FileResult<()> {
        let mut header = [0; 16];
        header[6..12].copy_from_slice(&extended[4..10]);
        header[12..15].copy_from_slice(&uint24(duration)?);
        header[15] = 0x02; // Replace the whole frame, including transparent pixels.
        output.write_all(b"ANMF")?;
        let length = u32::try_from(header.len() + bitstream.len())
            .map_err(|source| Kind::Limit.caused_by("The WebP frame is too large.", source))?;
        output.write_all(&length.to_le_bytes())?;
        output.write_all(&header)?;
        output.write_all(bitstream)?;
        Ok(())
    }
    if workers > 1 {
        let op = crate::project_io::operation::current();
        for chunk in durations_ms.chunks(workers) {
            crate::project_io::checkpoint()?;
            let mut batch = Vec::with_capacity(chunk.len());
            for &duration in chunk {
                batch.push((duration, animation_frame(&mut frames, size)?));
            }
            let encoded_batch: Vec<FileResult<(u32, bool, Vec<u8>)>> = std::thread::scope(|scope| {
                let handles: Vec<_> = batch
                    .into_iter()
                    .map(|(duration, image)| {
                        let op = op.clone();
                        scope.spawn(move || {
                            crate::project_io::operation::with_inherited(op, || {
                                crate::project_io::checkpoint()?;
                                let mut buf = Vec::new();
                                let alpha = encode_vp8l(&image, &mut buf)?;
                                Ok((duration, alpha, buf))
                            })
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| {
                        h.join().unwrap_or_else(|_| {
                            Err(Kind::Internal.error("WebP encoding worker panicked."))
                        })
                    })
                    .collect()
            });
            for item in encoded_batch {
                let (duration, alpha, buf) = item?;
                has_alpha |= alpha;
                write_anmf(&mut output, &extended, duration, &buf[12..])?;
            }
        }
    } else {
        let mut encoded = Vec::new();
        for &duration in durations_ms {
            crate::project_io::checkpoint()?;
            let image = animation_frame(&mut frames, size)?;
            if !has_alpha {
                has_alpha = image.as_raw().chunks_exact(4).any(|px| px[3] != 255);
            }
            encoded.clear();
            image::codecs::webp::WebPEncoder::new_lossless(&mut encoded)
                .write_image(image.as_raw(), size.0, size.1, ExtendedColorType::Rgba8)
                .map_err(AppError::from)?;
            // The lossless encoder produces a one-frame RIFF whose VP8L chunk already includes padding.
            let bitstream = encoded
                .get(12..)
                .filter(|chunk| chunk.starts_with(b"VP8L"))
                .ok_or_else(|| Kind::Internal.error("The lossless encoder did not produce a VP8L chunk."))?;
            write_anmf(&mut output, &extended, duration, bitstream)?;
        }
    }
    check_animation_end(&mut frames)?;
    let end = output.stream_position()?;
    let riff_size =
        u32::try_from(end - start - 8).map_err(|source| Kind::Limit.caused_by("The WebP container is too large.", source))?;
    output.seek(SeekFrom::Start(start + 4))?;
    output
        .write_all(&riff_size.to_le_bytes())?;
    if has_alpha {
        output.seek(SeekFrom::Start(start + 20))?;
        output.write_all(&[extended[0] | 0x10])?;
    }
    output.seek(SeekFrom::Start(end))?;
    Ok(())
}

type AnimationFrame = FileResult<RgbaImage>;

fn animation_frames<I: IntoIterator<Item = AnimationFrame>>(
    frames: I,
) -> FileResult<((u32, u32), impl Iterator<Item = AnimationFrame>)> {
    let mut frames = frames.into_iter();
    let first = frames
        .next()
        .ok_or_else(|| Kind::InvalidInput.error("No frames were selected for the animation."))??;
    let size = first.dimensions();
    if size.0 == 0 || size.1 == 0 {
        return Err(Kind::InvalidInput.error("Animation frames must have positive dimensions."));
    }
    Ok((size, std::iter::once(Ok(first)).chain(frames)))
}

fn animation_frame(
    frames: &mut impl Iterator<Item = AnimationFrame>,
    size: (u32, u32),
) -> AnimationFrame {
    let image = frames.next().ok_or_else(|| Kind::InvalidInput.error("Missing animation frame."))??;
    if image.dimensions() != size {
        return Err(Kind::InvalidInput.error("Animation frames must have equal dimensions."));
    }
    Ok(image)
}

fn check_animation_end(frames: &mut impl Iterator<Item = AnimationFrame>) -> FileResult<()> {
    if frames.next().is_some() {
        return Err(Kind::InvalidInput.error("Missing animation frame duration."));
    }
    Ok(())
}

fn uint24(value: u32) -> FileResult<[u8; 3]> {
    let [a, b, c, high] = value.to_le_bytes();
    if high != 0 {
        return Err(Kind::Limit.error("A WebP frame dimension or delay exceeds the 24-bit range."));
    }
    Ok([a, b, c])
}

fn write_chunk(output: &mut impl Write, tag: &[u8; 4], payload: &[u8]) -> FileResult<()> {
    let size = u32::try_from(payload.len()).map_err(|source| Kind::Limit.caused_by("The WebP chunk is too large.", source))?;
    output
        .write_all(tag)
        .and_then(|()| output.write_all(&size.to_le_bytes()))
        .and_then(|()| output.write_all(payload))
        .and_then(|()| output.write_all(&[0][..payload.len() % 2]))
        .map_err(AppError::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{AnimationDecoder, Rgba};
    use std::io::Cursor;

    fn transparent_frames() -> [RgbaImage; 2] {
        [
            RgbaImage::from_pixel(2, 1, Rgba([31, 55, 121, 128])),
            RgbaImage::from_pixel(2, 1, Rgba([9, 23, 39, 63])),
        ]
    }

    fn check_frames(frames: Vec<image::Frame>) {
        assert_eq!(frames.len(), 2);
        for ((frame, source), duration) in frames.iter().zip(transparent_frames()).zip([17, 123]) {
            let (numerator, denominator) = frame.delay().numer_denom_ms();
            assert_eq!(numerator, duration * denominator);
            assert_eq!(frame.buffer(), &source);
        }
    }

    #[test]
    fn apng_control_chunks_and_half_alpha_survive_decoding() {
        let mut bytes = Vec::new();
        write_apng(
            &mut bytes,
            &[17, 123],
            transparent_frames().into_iter().map(Ok),
            true,
        )
        .unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        for (chunk, count) in [(b"acTL", 1), (b"fcTL", 2), (b"fdAT", 1)] {
            assert_eq!(
                bytes.windows(4).filter(|window| *window == chunk).count(),
                count
            );
        }
        let reader = png::PngDecoder::new(Cursor::new(bytes)).unwrap();
        check_frames(
            reader
                .apng()
                .unwrap()
                .into_frames()
                .collect_frames()
                .unwrap(),
        );
    }

    #[test]
    fn webp_lossless_animation_preserves_rgba_and_millisecond_delays() {
        let mut bytes = Cursor::new(Vec::new());
        write_webp(
            &mut bytes,
            &[17, 123],
            transparent_frames().into_iter().map(Ok),
            false,
        )
        .unwrap();
        assert_eq!(bytes.get_ref()[20], 0x12);
        bytes.set_position(0);
        let reader = image::codecs::webp::WebPDecoder::new(bytes).unwrap();
        check_frames(reader.into_frames().collect_frames().unwrap());
    }

    #[test]
    fn gif_rounds_cumulative_delays_and_writes_them_to_frames() {
        let durations = [23, 23, 23, 41, 45];
        let delays = gif_delays(&durations).unwrap();
        assert_eq!(delays, [2, 3, 2, 4, 5]);
        let frames = durations.iter().map(|_| Ok(RgbaImage::new(2, 2)));
        let mut bytes = Vec::new();
        write_gif(&mut bytes, &durations, frames, true).unwrap();
        let mut decoded = gif::DecodeOptions::new()
            .read_info(bytes.as_slice())
            .unwrap();
        for delay in delays {
            assert_eq!(decoded.read_next_frame().unwrap().unwrap().delay, delay);
        }
        assert!(decoded.read_next_frame().unwrap().is_none());
    }
}
