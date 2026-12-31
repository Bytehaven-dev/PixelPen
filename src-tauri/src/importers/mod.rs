pub mod aseprite;
pub mod gif;
pub mod smart_slice;

use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
};

use tauri::ipc::Response;

use crate::project_io::{import_png, project_response, run_file, AppError, CommandError, FileResult, Kind};
use crate::schema::{
    Frame, Layer, Project, ProjectManifest, SmartSheetOptions, MAX_FRAMES, MAX_UNIQUE_CEL_PIXELS,
    PROJECT_EXTENSION, PROJECT_FORMAT, PROJECT_VERSION,
};

pub const MAX_IMPORT_BYTES: u64 = (MAX_UNIQUE_CEL_PIXELS * 4 + 16 * 1024 * 1024) as u64;
const IMAGE_DURATION_MS: u32 = 125;

pub(crate) fn extension(path: &Path, suffix: &str) -> bool {
    path.extension()
        .is_some_and(|part| part.eq_ignore_ascii_case(suffix))
}

pub(crate) fn read_limited(path: &Path, limit: u64) -> FileResult<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(Kind::Limit.error("输入文件大小超出上限。"));
    }
    Ok(bytes)
}

pub(crate) fn file_name(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("导入素材")
        .chars()
        .take(128)
        .collect()
}

fn make_project(name: String, width: u32, height: u32, layers: Vec<Layer>) -> Project {
    let active_layer = layers
        .iter()
        .rposition(|layer| layer.kind == crate::schema::LayerKind::Raster)
        .unwrap_or(0);
    Project::from_cels(
        ProjectManifest {
            format: PROJECT_FORMAT.into(),
            version: PROJECT_VERSION,
            name,
            width,
            height,
            fps: 8,
            active_frame: 0,
            active_layer,
            palette: Vec::new(),
            palette_variants: Vec::new(),
            layers,
            frames: Vec::new(),
            tags: Vec::new(),
            metadata: Default::default(),
            tile_config: Default::default(),
            normal_map: Default::default(),
            export_profiles: Vec::new(),
            tilesets: Vec::new(),
            outfit_presets: Vec::new(),
            custom_brushes: Vec::new(),
            material_maps: Some(Default::default()),
            audio_track: None,
            material3d: None,
        },
        BTreeMap::new(),
    )
}

fn image_project(name: String, width: u32, height: u32) -> Project {
    make_project(
        name,
        width,
        height,
        vec![Layer {
            id: "import-layer".into(),
            name: "导入图层".into(),
            visible: true,
            opacity: 100,
            ..Layer::default()
        }],
    )
}

fn next_frame(index: usize, duration_ms: u32) -> Frame {
    Frame {
        id: format!("frame-{index}"),
        duration_ms,
        cels: BTreeMap::new(),
        events: Vec::new(),
        marker: None,
    }
}

fn append_image(project: &mut Project, pixels: Vec<u8>, duration_ms: u32, link_previous: bool) -> FileResult<()> {
    append_image_cow(project, std::borrow::Cow::Owned(pixels), duration_ms, link_previous)
}

fn append_image_slice(project: &mut Project, pixels: &[u8], duration_ms: u32, link_previous: bool) -> FileResult<()> {
    append_image_cow(project, std::borrow::Cow::Borrowed(pixels), duration_ms, link_previous)
}

fn append_image_cow(
    project: &mut Project,
    pixels: std::borrow::Cow<'_, [u8]>,
    duration_ms: u32,
    link_previous: bool,
) -> FileResult<()> {
    if pixels.is_empty() || pixels.len() != project.manifest.cel_byte_len() {
        return Err(Kind::CorruptInput.error("导入动画的帧尺寸无效。"));
    }
    let index = project.manifest.frames.len();
    if index >= MAX_FRAMES {
        return Err(Kind::Limit.error("导入动画的帧数超出工程上限。"));
    }
    let cel_id = match project
        .manifest
        .frames
        .last()
        .and_then(|frame| frame.cels.get("import-layer"))
    {
        Some(id) if link_previous && project.cel_store[id].as_slice() == pixels.as_ref() => id.clone(),
        _ => {
            if project.cel_store.len() >= MAX_UNIQUE_CEL_PIXELS / (pixels.len() / 4) {
                return Err(Kind::Limit.error("导入动画的总像素数超出工程上限。"));
            }
            let id = format!("import-{index}");
            project.cel_store.insert(id.clone(), pixels.into_owned());
            id
        }
    };
    let mut frame = next_frame(index, duration_ms);
    frame.cels.insert("import-layer".into(), cel_id);
    project.manifest.frames.push(frame);
    Ok(())
}

fn color_string([r, g, b, a]: [u8; 4]) -> String {
    if a == 255 {
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        format!("#{r:02x}{g:02x}{b:02x}{a:02x}")
    }
}

#[tauri::command]
pub async fn import_aseprite(path: PathBuf) -> Result<Response, CommandError> {
    run_file(move || {
        let decoded = aseprite::import_for_review(&path)?;
        let bytes = crate::project_io::encode_packet(&decoded.project, None, None, decoded.clipped_frames)?;
        Ok(Response::new(bytes))
    }).await
}

#[tauri::command]
pub async fn import_gif(path: PathBuf) -> Result<Response, CommandError> {
    run_file(move || project_response(&gif::import(&path)?)).await
}

#[tauri::command]
pub async fn import_smart_sheet(
    path: PathBuf,
    options: SmartSheetOptions,
) -> Result<Response, CommandError> {
    run_file(move || {
        let project = match options {
            SmartSheetOptions::Grid { cell_w, cell_h } => {
                import_png(&path, Some((cell_w, cell_h)))?
            }
            SmartSheetOptions::AutoDetect => smart_slice::import(&path)?,
        };
        project_response(&project)
    })
    .await
}

#[tauri::command]
pub async fn read_binary_file(path: PathBuf) -> Result<Response, CommandError> {
    run_file(move || {
        let info = path.metadata().map_err(|source| {
            AppError::from(source).context("请选择有效的本地附件文件。".into())
        })?;
        if !info.is_file() {
            return Err(Kind::InvalidInput.error("请选择有效的本地附件文件。"));
        }
        // Keep arbitrary local files outside the attachment command's URI-free surface.
        if ![
            PROJECT_EXTENSION, "png", "gif", "wav", "ogg", "mp3", "flac", "m4a", "aac", "opus", "aiff", "webm",
        ]
        .iter()
        .any(|suffix| extension(&path, suffix))
        {
            return Err(Kind::Unsupported.error("附件须为 PNG、GIF、PixelPen 工程或受支持的音频文件。"));
        }
        let limit = if extension(&path, PROJECT_EXTENSION) {
            MAX_IMPORT_BYTES
        } else {
            64 * 1024 * 1024
        };
        Ok(Response::new(read_limited(&path, limit)?))
    })
    .await
}

pub(crate) fn open_png(path: &Path, max_pixels: u64) -> FileResult<image::RgbaImage> {
    use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};

    let decoder = ImageReader::with_format(BufReader::new(File::open(path)?), ImageFormat::Png)
        .into_decoder()
        .map_err(|source| {
            let message = format!("无法解析 PNG：{source}");
            AppError::decoding(source).context(message)
        })?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > max_pixels {
        return Err(Kind::Limit.error("PNG 图集的总像素数超出上限。"));
    }
    Ok(DynamicImage::from_decoder(decoder).map_err(AppError::decoding)?.into_rgba8())
}

#[cfg(test)]
mod error_tests {
    use super::*;
    use std::{error::Error, fs};

    #[test]
    fn imports_keep_decoder_causes_and_distinguish_format_size_and_missing_files() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("broken.gif");
        assert_eq!(gif::import(&path).unwrap_err().code(), "FILE_MISSING");
        assert_eq!(aseprite::import(&path).unwrap_err().code(), "UNSUPPORTED_FORMAT");
        fs::write(&path, b"broken GIF").unwrap();
        assert_eq!(read_limited(&path, 3).unwrap_err().code(), "LIMIT_EXCEEDED");
        let gif_error = gif::import(&path).unwrap_err();
        assert_eq!(gif_error.code(), "INPUT_CORRUPT");
        assert!(gif_error.source().unwrap().is::<::gif::DecodingError>());
        assert!(gif_error.to_string().starts_with("无法解析 GIF："));
        let path = tmp.path().join("broken.png");
        fs::write(&path, b"broken PNG").unwrap();
        for png_error in [open_png(&path, 16).unwrap_err(), import_png(&path, None).unwrap_err()] {
            assert_eq!(png_error.code(), "INPUT_CORRUPT");
            assert!(png_error.source().unwrap().is::<image::ImageError>());
        }
        fs::write(&path, b"\x89PNG\r\n\x1a\n").unwrap();
        let short = import_png(&path, None).unwrap_err();
        assert_eq!(short.code(), "INPUT_CORRUPT");
        assert!(short.source().unwrap().is::<image::ImageError>());
        assert_eq!(aseprite::decode(b"short", "bad".into()).unwrap_err().code(), "INPUT_CORRUPT");
        let mut header = vec![0; 128];
        header[0..4].copy_from_slice(&128u32.to_le_bytes());
        header[4..6].copy_from_slice(&0xa5e0u16.to_le_bytes());
        for index in [6, 8, 10] { header[index] = 1; }
        assert_eq!(aseprite::decode(&header, "bad".into()).unwrap_err().code(), "UNSUPPORTED_FORMAT");
        header[8..10].copy_from_slice(&1025u16.to_le_bytes());
        assert_eq!(aseprite::decode(&header, "bad".into()).unwrap_err().code(), "LIMIT_EXCEEDED");
    }
}
