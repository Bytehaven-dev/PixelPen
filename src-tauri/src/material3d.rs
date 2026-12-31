//! Flat texture packages are independent of the trimmed sprite atlas pipeline.
use crate::project_io::{copy_request_body, run_file, CommandError, FileResult, Kind};
use crate::sync::{self, PlannedOutput};
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::ipc::Request;

mod godot;
mod unity;

type Files = Vec<(String, Vec<u8>)>;

// Keep the exact text used for binding checks. These files remain owned by
// the engine and must never enter the list of outputs to replace.
#[derive(Default)]
struct EnginePackage {
    outputs: Files,
    retained: Vec<(PathBuf, String)>,
}

pub(super) struct MaterialInput<'a> {
    pub name: &'a str,
    pub directory: &'a Path,
    pub width: u32,
    pub height: u32,
    pub atlas: bool,
    pub encode_pngs: bool,
    pub base: &'a [u8],
    pub normal: &'a [u8],
    pub orm: &'a [u8],
    pub emission: &'a [u8],
}

impl MaterialInput<'_> {
    fn png(&self, rgba: &[u8]) -> FileResult<Vec<u8>> {
        use image::{ExtendedColorType, ImageEncoder, codecs::png};
        if rgba.len() != self.base.len() {
            return Err(Kind::InvalidInput.error("贴图尺寸不一致。"));
        }
        if !self.encode_pngs {
            return Ok(Vec::new());
        }
        let mut result = Vec::new();
        png::PngEncoder::new_with_quality(
            &mut result,
            png::CompressionType::Fast,
            png::FilterType::Adaptive,
        )
        .write_image(rgba, self.width, self.height, ExtendedColorType::Rgba8)?;
        Ok(result)
    }

    pub(super) fn encode_maps(&self, maps: [&[u8]; 4]) -> FileResult<[Vec<u8>; 4]> {
        for rgba in maps {
            if rgba.len() != self.base.len() {
                return Err(Kind::InvalidInput.error("贴图尺寸不一致。"));
            }
        }
        if !self.encode_pngs {
            return Ok(std::array::from_fn(|_| Vec::new()));
        }
        let op = crate::project_io::operation::current();
        let results: Vec<FileResult<Vec<u8>>> = std::thread::scope(|scope| {
            let handles: Vec<_> = maps
                .into_iter()
                .map(|rgba| {
                    let op = op.clone();
                    scope.spawn(move || {
                        crate::project_io::operation::with_inherited(op, || {
                            crate::project_io::checkpoint()?;
                            self.png(rgba)
                        })
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .unwrap_or_else(|_| Err(Kind::Internal.error("Material PNG worker panicked.")))
                })
                .collect()
        });
        let mut iter = results.into_iter();
        Ok([
            iter.next().ok_or_else(|| Kind::Internal.error("Missing base map"))??,
            iter.next().ok_or_else(|| Kind::Internal.error("Missing normal map"))??,
            iter.next().ok_or_else(|| Kind::Internal.error("Missing orm map"))??,
            iter.next().ok_or_else(|| Kind::Internal.error("Missing emission map"))??,
        ])
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    name: String,
    directory: PathBuf,
    width: u32,
    height: u32,
    atlas: bool,
    target: String,
    approved: Option<Vec<PlannedOutput>>,
}

fn package(packet: &[u8]) -> FileResult<Vec<PlannedOutput>> {
    const INVALID: &str = "无效的材质数据。 / Invalid material data.";
    let length = u32::from_le_bytes(packet.get(..4).ok_or_else(|| Kind::CorruptInput.error(INVALID))?.try_into()?) as usize;
    if length > 128 * 1024 {
        return Err(Kind::Limit.error(INVALID));
    }
    let header = packet.get(4..4 + length).ok_or_else(|| Kind::CorruptInput.error(INVALID))?;
    let opt: Options = serde_json::from_slice(header)?;
    let payload = &packet[4 + length..];
    if opt.width > crate::schema::MAX_SIDE || opt.height > crate::schema::MAX_SIDE {
        return Err(Kind::Limit.error(INVALID));
    }
    if opt.width == 0 || opt.height == 0 || payload.len() != (opt.width * opt.height * 16) as usize
        || !opt.directory.is_absolute()
    {
        return Err(Kind::InvalidInput.error(INVALID));
    }
    sync::validate_component(&opt.name)?;
    sync::validate_output_directory(&opt.directory)?;
    let (base, rest) = payload.split_at(payload.len() / 4);
    let (normal, rest) = rest.split_at(base.len());
    let (orm, emission) = rest.split_at(base.len());
    let input = MaterialInput {
        name: &opt.name,
        directory: &opt.directory,
        width: opt.width,
        height: opt.height,
        atlas: opt.atlas,
        encode_pngs: opt.approved.is_some(),
        base,
        normal,
        orm,
        emission,
    };
    let package = match opt.target.as_str() {
        "godot" => godot::files(&input)?,
        "unity" => unity::files(&input)?,
        "png" => {
            let encoded = input.encode_maps([base, normal, orm, emission])?;
            let files = ["BaseColor", "Normal", "ORM", "Emission"]
                .into_iter()
                .zip(encoded)
                .map(|(kind, png)| (format!("{}_{kind}.png", opt.name), png))
                .collect::<Files>();
            return sync::material_package(&opt.directory, files, opt.approved);
        }
        _ => return Err(Kind::Unsupported.error(INVALID)),
    };
    sync::material_package_checked(&opt.directory, package.outputs, opt.approved, &package.retained)
}

#[tauri::command]
pub(crate) async fn material_3d_package(request: Request<'_>) -> Result<Vec<PlannedOutput>, CommandError> {
    let packet = copy_request_body(request)?;
    run_file(move || package(&packet)).await
}

#[tauri::command]
pub(crate) async fn save_material_glb(request: Request<'_>) -> Result<(), CommandError> {
    let encoded = request.headers().get("x-pixelpen-path").and_then(|v| v.to_str().ok())
        .ok_or("Missing GLB path")?;
    let decoded = percent_encoding::percent_decode_str(encoded).decode_utf8()
        .map_err(|source| Kind::InvalidArgs.caused_by(source.to_string(), source))?;
    let path = PathBuf::from(decoded.as_ref());
    let data = copy_request_body(request)?;
    run_file(move || write_glb(&path, &data)).await
}

// PixelPen exports one JSON chunk and one embedded BIN. Check both before
// replacing a previous copy, without decoding geometry or images a second time.
fn write_glb(path: &Path, data: &[u8]) -> FileResult<()> {
    #[derive(Deserialize)]
    struct Model { asset: Asset, buffers: [Buffer; 1] }
    #[derive(Deserialize)]
    struct Asset { version: String }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Buffer { byte_length: usize, uri: Option<serde::de::IgnoredAny> }

    const INVALID: &str = "无效的 GLB 模型。 / Invalid GLB model.";
    if !path.is_absolute() || !path.extension().is_some_and(|v| v.eq_ignore_ascii_case("glb")) {
        return Err(Kind::InvalidInput.error("无效的 GLB 文件名。 / Invalid GLB file name."));
    }
    if data.len() > 64 * 1024 * 1024 {
        return Err(Kind::Limit.error("GLB 模型最大为 64 MB。 / Maximum GLB size is 64 MB."));
    }
    if data.len() < 32 || !data.len().is_multiple_of(4) || &data[..4] != b"glTF"
        || data[4..8] != 2u32.to_le_bytes() || data[8..12] != (data.len() as u32).to_le_bytes()
        || &data[16..20] != b"JSON"
    {
        return Err(Kind::CorruptInput.error(INVALID));
    }
    let size = u32::from_le_bytes(data[12..16].try_into()?) as usize;
    let (json, bin) = data[20..].split_at_checked(size).ok_or_else(|| Kind::CorruptInput.error(INVALID))?;
    if !size.is_multiple_of(4) || bin.len() < 8 || &bin[4..8] != b"BIN\0"
        || bin[..4] != ((bin.len() - 8) as u32).to_le_bytes()
    {
        return Err(Kind::CorruptInput.error(INVALID));
    }
    let Model { asset, buffers: [buffer] } = serde_json::from_slice(json)
        .map_err(|e| Kind::CorruptInput.caused_by(INVALID, e))?;
    let bytes = bin.len() - 8;
    if asset.version != "2.0" || buffer.uri.is_some() || buffer.byte_length == 0
        || buffer.byte_length > bytes || bytes - buffer.byte_length > 3
    {
        return Err(Kind::CorruptInput.error(INVALID));
    }
    crate::project_io::atomic_write(path, |file| {
        file.write_all(data)?;
        Ok(())
    })
}
