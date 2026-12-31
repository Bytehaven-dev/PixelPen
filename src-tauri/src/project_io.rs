use std::{
    collections::BTreeMap,
    error::Error,
    fmt,
    fs::File,
    io::{BufReader, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
};

use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request, Response};
use tempfile::NamedTempFile;
use zip::{result::ZipError, write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::schema::{
    validate_size, BufferLayout, CelLocation, Frame, Layer, MacroDef, Project, ProjectManifest,
    EXTENDED_ARCHIVE_VERSION, MAX_FRAMES, MAX_UNIQUE_CEL_PIXELS, PROJECT_EXTENSION, PROJECT_FORMAT,
    PROJECT_VERSION,
};

#[path = "mcp/operation.rs"]
pub(crate) mod operation;

#[path = "project_io/error.rs"]
pub(crate) mod error;
pub(crate) use error::{AppError, CommandError, Kind};

pub type FileResult<T> = Result<T, AppError>;

pub(crate) fn checkpoint() -> FileResult<()> {
    operation::checkpoint().map_err(|message| Kind::Cancelled.error(message))
}

pub(crate) fn claim_publication() -> FileResult<operation::Publication> {
    operation::claim().map_err(|message| {
        // A nested publication is an invariant violation. The cancellation
        // checkpoint is deliberately disabled while a publication owns commit.
        let kind = if operation::stopped() { Kind::Cancelled } else { Kind::Internal };
        kind.error(message)
    })
}

fn archive_error(message: impl Into<String>, source: ZipError) -> AppError {
    AppError::from(source).context(message.into())
}

fn read_entry_error(message: impl Into<String>, source: std::io::Error) -> AppError {
    let kind = match source.kind() {
        _ if operation::stopped() => Kind::Cancelled,
        std::io::ErrorKind::PermissionDenied => Kind::PermissionDenied,
        std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof => Kind::CorruptProject,
        _ => Kind::Io,
    };
    kind.caused_by(message, source)
}

const MAX_MANIFEST_BYTES: usize = 16 * 1024 * 1024;
const PACKET_MAGIC: &[u8; 4] = b"PXP1";
const PACKET_PREFIX: usize = 8;
pub(crate) const PALETTE: [&str; 24] = [
    "#26232F", "#47404C", "#78646A", "#BBA89C", "#E6D8BB", "#FFF0D1", "#713D41", "#A74E3D",
    "#C7653D", "#E88A48", "#F6AA60", "#FFD382", "#343D42", "#48605B", "#69856A", "#93AA76",
    "#B7CB8A", "#D7DC9A", "#235057", "#337878", "#52A298", "#80C4AF", "#637D99", "#B0B6CC",
];

fn read_cel(
    reader: &mut ZipArchive<impl Read + Seek>,
    name: &str,
    size: usize,
) -> FileResult<Vec<u8>> {
    checkpoint()?;
    let entry = reader.by_name(name).map_err(|source| {
        let message = match source {
            ZipError::FileNotFound => format!("工程缺少所引用的 Cel 像素文件 {name}。"),
            _ => format!("无法读取工程的 Cel 像素文件 {name}。"),
        };
        archive_error(message, source)
    })?;
    if entry.size() != size as u64 {
        return Err(Kind::CorruptProject.error(format!("工程像素数据尺寸不符：{name}")));
    }
    let mut pixels = Vec::with_capacity(size);
    operation::Checked(entry)
        .take(size as u64 + 1)
        .read_to_end(&mut pixels)
        .map_err(|source| {
            read_entry_error(format!("无法读取工程的 Cel 像素文件 {name}。"), source)
        })?;
    if pixels.len() != size {
        return Err(Kind::CorruptProject.error(format!("工程像素数据不完整：{name}")));
    }
    Ok(pixels)
}

fn cel_path(id: &str, location: CelLocation) -> String {
    let folder = match location {
        CelLocation::Raster => "cels",
        CelLocation::Normal => "materials/normal",
        CelLocation::Emission => "materials/emission",
        CelLocation::Specular => "materials/specular",
    };
    format!("{folder}/{id}.rgba")
}

fn tilemap_path(id: &str) -> String {
    format!("tilemaps/{id}.tmap")
}

fn tile_pixels_path(id: &str) -> String {
    format!("tilesets/{id}.rgba")
}

fn decode_tilemap(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks_exact(4)
        .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
        .collect()
}

// Lint can inspect the rejected snapshot without reopening the file or constructing a Project.
#[derive(Debug)]
pub(crate) struct ManifestValidationError {
    message: &'static str,
    pub(crate) frame_count: usize,
    pub(crate) sockets: Vec<crate::schema::Socket>,
}

impl fmt::Display for ManifestValidationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl Error for ManifestValidationError {}

// Keep the already size-limited, version-checked bytes only on a failed typed
// decode. Lint can locate bad map keys without a second open or a partial Project.
pub(crate) struct RejectedManifest {
    pub(crate) bytes: Vec<u8>,
    error: AppError,
}

impl fmt::Debug for RejectedManifest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.error, f)
    }
}

impl fmt::Display for RejectedManifest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.error, f)
    }
}

impl Error for RejectedManifest {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.error.source()
    }
}

fn read_linked_project(
    archive: &mut ZipArchive<impl Read + Seek>,
    manifest: ProjectManifest,
) -> FileResult<Project> {
    let manifest = manifest.with_material_maps();
    let layout = match manifest.validated_buffers() {
        Ok(layout) => layout,
        Err(message) => {
            return Err(ManifestValidationError {
                message,
                frame_count: manifest.frames.len(),
                sockets: manifest.metadata.sockets,
            }
            .into());
        }
    };
    let mut cel_store = BTreeMap::new();
    for (&id, &(size, location)) in &layout.cels {
        let pixels = read_cel(archive, &cel_path(id, location), size.bytes())?;
        cel_store.insert(id.into(), pixels);
    }
    let mut tilemap_store = BTreeMap::new();
    for (&id, map) in &layout.tilemaps {
        let path = tilemap_path(id);
        let cells = decode_tilemap(&read_cel(archive, &path, map.size.bytes())?);
        layout
            .validate_tilemap(id, &cells)
            .map_err(|error| Kind::CorruptProject.error(format!("{error} · {path}")))?;
        tilemap_store.insert(id.into(), cells);
    }
    let mut tile_pixel_store = BTreeMap::new();
    for (&id, &size) in &layout.tile_pixels {
        let pixels = read_cel(archive, &tile_pixels_path(id), size.bytes())?;
        tile_pixel_store.insert(id.into(), pixels);
    }
    Ok(Project {
        manifest,
        cel_store,
        tilemap_store,
        tile_pixel_store,
    })
}

fn parse_manifest<T: DeserializeOwned>(bytes: &[u8]) -> FileResult<T> {
    serde_json::from_slice(bytes).map_err(|source| {
        let description = match source.classify() {
            serde_json::error::Category::Data => "缺少必要字段或字段值无效",
            serde_json::error::Category::Eof => "的 JSON 内容不完整",
            _ => "的 JSON 格式有误",
        };
        let message = format!(
            "工程描述文件 project.json {description}（第 {} 行，第 {} 列）。",
            source.line(),
            source.column()
        );
        Kind::CorruptProject.caused_by(message, source)
    })
}

pub fn read_project(reader: impl Read + Seek) -> FileResult<Project> {
    read_project_archive(reader).map(|(project, _)| project)
}

fn open_archive<R: Read + Seek>(reader: R) -> FileResult<ZipArchive<R>> {
    checkpoint()?;
    ZipArchive::new(reader).map_err(|source| {
        archive_error("无法解析工程压缩包。请选择完整、有效的 .pxp 文件。", source)
    })
}

fn read_manifest_bytes(archive: &mut ZipArchive<impl Read + Seek>) -> FileResult<Vec<u8>> {
    let entry = archive.by_name("project.json").map_err(|source| {
        let message = match source {
            ZipError::FileNotFound => "工程压缩包缺少描述文件 project.json。",
            _ => "无法读取工程描述文件 project.json。",
        };
        archive_error(message, source)
    })?;
    if entry.size() > MAX_MANIFEST_BYTES as u64 {
        return Err(Kind::Limit.error("工程描述文件过大。"));
    }
    let mut data = Vec::with_capacity(entry.size().min(256 * 1024) as usize);
    operation::Checked(entry)
        .take(MAX_MANIFEST_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|source| {
            read_entry_error("无法读取工程描述文件 project.json。", source)
        })?;
    if data.len() > MAX_MANIFEST_BYTES {
        return Err(Kind::Limit.error("工程描述文件过大。"));
    }
    Ok(data)
}

fn check_archive_format(format: &str, version: u32) -> FileResult<u32> {
    if format != PROJECT_FORMAT {
        return Err(Kind::Unsupported.error("无法识别此工程格式，请选择有效的 .pxp 文件。"));
    }
    if !matches!(version, PROJECT_VERSION | EXTENDED_ARCHIVE_VERSION) {
        return Err(Kind::Unsupported.error("无法识别此 .pxp 工程版本。"));
    }
    Ok(version)
}

fn archive_header(archive: &mut ZipArchive<impl Read + Seek>) -> FileResult<(Vec<u8>, u32)> {
    #[derive(Deserialize)]
    struct VersionHeader {
        format: String,
        version: u32,
    }

    let manifest_bytes = read_manifest_bytes(archive)?;
    let header: VersionHeader = parse_manifest(&manifest_bytes)?;
    let version = check_archive_format(&header.format, header.version)?;
    Ok((manifest_bytes, version))
}

fn parse_and_normalize_manifest(
    archive: &mut ZipArchive<impl Read + Seek>,
) -> FileResult<(ProjectManifest, u32)> {
    #[derive(Deserialize)]
    struct VersionHeader {
        format: String,
        version: u32,
    }

    let manifest_bytes = read_manifest_bytes(archive)?;
    let mut manifest: ProjectManifest = match parse_manifest(&manifest_bytes) {
        Ok(manifest) => manifest,
        Err(error) => {
            if let Ok(header) = parse_manifest::<VersionHeader>(&manifest_bytes) {
                check_archive_format(&header.format, header.version)?;
            }
            return Err(RejectedManifest { bytes: manifest_bytes, error }.into());
        }
    };
    let version = check_archive_format(&manifest.format, manifest.version)?;
    // Both archive versions decode into the same validated editor/IPC manifest.
    manifest.version = PROJECT_VERSION;
    // Earlier setTags versions accepted duplicate IDs. Keep every clip and
    // give ambiguous IDs a stable replacement without stealing a later ID.
    let needs_tag_repair = {
        let mut seen = std::collections::HashSet::with_capacity(manifest.tags.len());
        manifest
            .tags
            .iter()
            .any(|tag| tag.id.trim().is_empty() || !seen.insert(tag.id.as_str()))
    };
    if needs_tag_repair {
        let mut reserved: std::collections::HashSet<_> =
            manifest.tags.iter().map(|t| t.id.clone()).collect();
        let mut seen = std::collections::HashSet::with_capacity(manifest.tags.len());
        let mut serial = 0;
        for tag in &mut manifest.tags {
            if tag.id.trim().is_empty() || !seen.insert(tag.id.clone()) {
                loop {
                    serial += 1;
                    let id = format!("legacy-tag-{serial}");
                    if reserved.insert(id.clone()) {
                        tag.id = id;
                        break;
                    }
                }
            }
        }
    }
    Ok((manifest, version))
}

// The normalized editor manifest and the version actually read from this
// archive have different lifetimes. Keep the latter out of editable state.
fn read_project_archive(reader: impl Read + Seek) -> FileResult<(Project, u32)> {
    let mut archive = open_archive(reader)?;
    let (manifest, version) = parse_and_normalize_manifest(&mut archive)?;
    Ok((read_linked_project(&mut archive, manifest)?, version))
}

pub(crate) fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|part| part.to_str())
        .is_some_and(|part| part.eq_ignore_ascii_case(extension))
}

pub fn open_project(path: &Path) -> FileResult<Project> {
    open_project_with_archive_version(path).map(|(project, _)| project)
}

pub(crate) fn open_project_with_archive_version(path: &Path) -> FileResult<(Project, Option<u32>)> {
    checkpoint()?;
    if has_extension(path, PROJECT_EXTENSION) {
        let (project, version) = read_project_archive(BufReader::new(File::open(path)?))?;
        Ok((project, Some(version)))
    } else if has_extension(path, "png") {
        Ok((import_png(path, None)?, None))
    } else {
        Err(Kind::Unsupported.error("请选择 .pxp 工程或 .png 图像。"))
    }
}

pub fn import_png(path: &Path, cell_size: Option<(u32, u32)>) -> FileResult<Project> {
    if !has_extension(path, "png") {
        return Err(Kind::Unsupported.error("请选择 .png 图像。"));
    }
    let decoder = ImageReader::with_format(BufReader::new(File::open(path)?), ImageFormat::Png)
        .into_decoder().map_err(AppError::decoding)?;
    let (sheet_w, sheet_h) = decoder.dimensions();
    let (width, height) = cell_size.unwrap_or((sheet_w, sheet_h));
    validate_size(width, height, 1, 1).map_err(|msg| {
        if width == 0 || height == 0 { Kind::InvalidInput.error(msg) } else { Kind::Limit.error(msg) }
    })?;
    if sheet_w % width != 0 || sheet_h % height != 0 {
        return Err(Kind::InvalidInput.error("PNG 图集的宽高须能被单元格尺寸整除。"));
    }
    let columns = sheet_w / width;
    let frame_count = u64::from(columns) * u64::from(sheet_h / height);
    if frame_count == 0
        || frame_count > MAX_FRAMES as u64
        || u64::from(sheet_w) * u64::from(sheet_h) > MAX_UNIQUE_CEL_PIXELS as u64
    {
        return Err(Kind::Limit.error("PNG 图集的帧数或总像素数超出上限。"));
    }
    let image = DynamicImage::from_decoder(decoder).map_err(AppError::decoding)?.into_rgba8();
    let name = path
        .file_stem()
        .and_then(|part| part.to_str())
        .unwrap_or("导入图像");
    let layer_id = "lyr_0";
    let mut cel_store = BTreeMap::new();
    let mut frames = Vec::with_capacity(frame_count as usize);
    if frame_count == 1 && cell_size.is_none() {
        let pixels = image.into_raw();
        let mut cels = BTreeMap::new();
        if pixels.iter().any(|&byte| byte != 0) {
            let id = "cel_0_0".to_owned();
            cels.insert(layer_id.into(), id.clone());
            cel_store.insert(id, pixels);
        }
        frames.push(Frame {
            id: "frm_0".into(),
            duration_ms: 125,
            cels,
            events: Vec::new(),
            marker: None,
        });
    } else {
        let raw = image.as_raw();
        let sheet_stride = sheet_w as usize * 4;
        let row_bytes = width as usize * 4;
        for frame in 0..frame_count as u32 {
            let x = (frame % columns * width) as usize * 4;
            let y0 = (frame / columns * height) as usize;
            let non_empty = (0..height as usize).any(|row| {
                let start = (y0 + row) * sheet_stride + x;
                raw[start..start + row_bytes].iter().any(|&byte| byte != 0)
            });
            let mut cels = BTreeMap::new();
            // A missing Cel reconstructs transparent black. Keep RGB at alpha zero.
            if non_empty {
                let mut pixels = Vec::with_capacity(row_bytes * height as usize);
                for row in 0..height as usize {
                    let start = (y0 + row) * sheet_stride + x;
                    pixels.extend_from_slice(&raw[start..start + row_bytes]);
                }
                let id = format!("cel_{frame}_0");
                cels.insert(layer_id.into(), id.clone());
                cel_store.insert(id, pixels);
            }
            frames.push(Frame {
                id: format!("frm_{frame}"),
                duration_ms: 125,
                cels,
                events: Vec::new(),
                marker: None,
            });
        }
    }
    let manifest = ProjectManifest {
        format: PROJECT_FORMAT.into(),
        version: PROJECT_VERSION,
        name: name.chars().take(128).collect(),
        width,
        height,
        fps: 8,
        active_frame: 0,
        active_layer: 0,
        palette: PALETTE.iter().map(|color| (*color).into()).collect(),
        layers: vec![Layer {
            id: layer_id.into(),
            name: "导入图层".into(),
            visible: true,
            opacity: 100,
            ..Layer::default()
        }],
        frames,
        tags: Vec::new(),
        palette_variants: Vec::new(),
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
    };
    manifest.validated_buffers().map_err(|msg| Kind::CorruptProject.error(msg))?;
    Ok(Project::from_cels(manifest, cel_store))
}

pub fn atomic_write(
    path: &Path,
    write: impl FnOnce(&mut File) -> FileResult<()>,
) -> FileResult<()> {
    // Even a generic byte write to a PXP must use the project's publication
    // guard. Other formats have their own overwrite policies.
    let expected = has_extension(path, PROJECT_EXTENSION).then(|| disk_version(path)).transpose()?;
    atomic_write_checked(path, expected.as_deref(), write)
}

const FILE_CHANGED: &str = "PIXELPEN_FILE_CHANGED";
const FILE_MISSING: &str = "PIXELPEN_FILE_MISSING";

// Restored archives can have a valid modification time before 1970.
pub(crate) fn file_time_ns(time: std::time::SystemTime) -> i128 {
    match time.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => after.as_nanos() as i128,
        Err(before) => -(before.duration().as_nanos() as i128),
    }
}

fn file_stamp(metadata: &std::fs::Metadata) -> FileResult<String> {
    let modified = file_time_ns(metadata.modified()?);
    // Keep sub-millisecond precision across the JSON bridge.
    Ok(format!("{modified}-{}", metadata.len()))
}

fn metadata_version(path: &Path) -> FileResult<String> {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FILE_MISSING.to_owned()),
        Err(e) => return Err(e.into()),
    };
    file_stamp(&metadata)
}

// A file copied back from a backup can have the exact same time and length.
// Only the opaque, in-session PXP stamp needs content identity. Read the
// compressed archive in bounded blocks, never decode a second pixel store.
pub(crate) fn project_fingerprint(file: &mut File) -> FileResult<u64> {
    use std::hash::{DefaultHasher, Hasher};
    use std::io::{Read, Seek};

    file.rewind()?;
    let mut hash = DefaultHasher::new();
    let mut buf = [0u8; 64 * 1024];
    let mut remaining = file.metadata()?.len();
    while remaining != 0 {
        let n = remaining.min(buf.len() as u64) as usize;
        checkpoint()?;
        file.read_exact(&mut buf[..n])?;
        hash.write(&buf[..n]);
        remaining -= n as u64;
    }
    Ok(hash.finish())
}

/// Hashes every byte accepted by the inner writer, so the staged archive's
/// fingerprint is known without reading the temporary file back. `DefaultHasher`
/// streams input, so the result matches `project_fingerprint` for any chunking.
struct HashingWriter<W> {
    inner: W,
    hash: std::hash::DefaultHasher,
}

impl<W: Write> HashingWriter<W> {
    fn new(inner: W) -> Self {
        Self { inner, hash: std::hash::DefaultHasher::new() }
    }

    fn finish(mut self) -> std::io::Result<(W, u64)> {
        use std::hash::Hasher;
        self.inner.flush()?;
        Ok((self.inner, self.hash.finish()))
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        use std::hash::Hasher;
        let written = self.inner.write(buf)?;
        self.hash.write(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

// Keep the in-session PXP version no longer than FILE_MISSING (21 bytes).
// Otherwise a first save near the packet limit could produce a file that
// cannot be reopened. The prefix only rejects obvious changes before encoding.
// The final comparison always includes the full metadata and content hash.
fn project_version(stamp: &str, content: Option<u64>) -> String {
    use std::hash::{DefaultHasher, Hasher};

    if stamp == FILE_MISSING {
        return stamp.to_owned();
    }
    let mut hash = DefaultHasher::new();
    hash.write(stamp.as_bytes());
    let prefix = hash.finish() as u16;
    if let Some(content) = content {
        hash.write_u64(content);
        format!("{prefix:04x}:{:016x}", hash.finish())
    } else {
        format!("{prefix:04x}:")
    }
}

pub(crate) fn disk_version(path: &Path) -> FileResult<String> {
    let stamp = metadata_version(path)?;
    // Temporary export files share their metadata stamp with the published output.
    if stamp == FILE_MISSING || !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pxp")) {
        return Ok(stamp);
    }
    read_project_version(path, &stamp, &mut open_versioned_file(path)?)
}

fn open_versioned_file(path: &Path) -> FileResult<File> {
    match File::open(path) {
        Ok(file) => Ok(file),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(Kind::FileChanged.caused_by(FILE_CHANGED, e)),
        Err(e) => Err(e.into()),
    }
}

fn read_project_version(path: &Path, stamp: &str, file: &mut File) -> FileResult<String> {
    // A concurrent truncation can interrupt read_exact. Report the conflict
    // before propagating an I/O error from an otherwise unchanged file.
    let content = project_fingerprint(file);
    if metadata_version(path)? != stamp {
        return Err(Kind::FileChanged.error(FILE_CHANGED));
    }
    Ok(project_version(stamp, Some(content?)))
}

fn check_version(path: &Path, expected: Option<&str>) -> FileResult<()> {
    if let Some(expected) = expected {
        if disk_version(path)? != expected {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
    }
    Ok(())
}

// MoveFileEx cannot replace a destination held open even with FILE_SHARE_DELETE.
// Use an exclusive, delete-on-close sibling in the resolved directory so even
// writers with independent app data locations agree on the same lock. Never
// open or remove a pre-existing sibling. A crash closes the handle too.
#[cfg(windows)]
fn lock_publication(path: &Path) -> FileResult<File> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_HIDDEN, FILE_FLAG_DELETE_ON_CLOSE,
    };
    let path = std::fs::canonicalize(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound { Kind::FileChanged.caused_by(FILE_CHANGED, error) }
        else { error.into() }
    })?;
    let mut hash = DefaultHasher::new();
    path.file_name().ok_or_else(|| Kind::FileChanged.error(FILE_CHANGED))?.to_string_lossy().to_lowercase().hash(&mut hash);
    let guard = path.with_file_name(format!(".pixelpen-{:016x}.lock", hash.finish()));
    match File::options().write(true).create_new(true).share_mode(0)
        .attributes(FILE_ATTRIBUTE_HIDDEN).custom_flags(FILE_FLAG_DELETE_ON_CLOSE).open(&guard)
    {
        Ok(file) => Ok(file),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists || guard.exists() => Err(Kind::FileChanged.caused_by(FILE_CHANGED, e)),
        Err(e) => Err(e.into()),
    }
}

#[cfg(not(windows))]
fn lock_publication(path: &Path) -> FileResult<File> {
    let file = open_versioned_file(path)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(Kind::FileChanged.error(FILE_CHANGED)),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

// Use the same absolute name for both sides of a Save As / Open race.
// For a new file the existing parent still resolves directory links and "..".
pub(crate) fn project_path(path: &Path) -> FileResult<PathBuf> {
    let canonical = match std::fs::canonicalize(path) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let absolute = std::path::absolute(path)?;
            let parent = absolute.parent().ok_or_else(|| Kind::InvalidInput.error("缺少工程目录。"))?;
            std::fs::canonicalize(parent)?.join(absolute.file_name().ok_or_else(|| Kind::InvalidInput.error("缺少文件名。"))?)
        }
        Err(error) => return Err(error.into()),
    };
    #[cfg(windows)]
    if let Some(name) = canonical.to_str() {
        // Native dialogs and recent files use regular drive and UNC names.
        if let Some(share) = name.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{share}")));
        }
        if let Some(drive) = name.strip_prefix(r"\\?\") {
            if Path::new(drive).is_absolute() {
                return Ok(PathBuf::from(drive));
            }
        }
    }
    Ok(canonical)
}

fn atomic_write_checked(
    path: &Path,
    expected: Option<&str>,
    write: impl FnOnce(&mut File) -> FileResult<()>,
) -> FileResult<()> {
    write_target(path, expected, false, None, write).map(|_| ())
}

fn persist_with_retry(mut temp: NamedTempFile, path: &Path) -> FileResult<File> {
    #[cfg(windows)]
    let mut delays_ms = [2u64, 5, 12, 25, 50].into_iter();
    loop {
        match temp.persist(path) {
            Ok(file) => return Ok(file),
            #[cfg(windows)]
            Err(error) if matches!(error.error.raw_os_error(), Some(5 | 32)) => {
                let Some(ms) = delays_ms.next() else {
                    return Err(error.into());
                };
                temp = error.file;
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn archive_upgrade_conflict(manifest: &ProjectManifest) -> AppError {
    let features = manifest.v2_features().collect::<Vec<_>>();
    Kind::Conflict.caused_by(
        format!(
            "需升级至 PXP v2，请另存副本或在编辑器中确认。 / PXP v2 required. Save a copy or confirm in the editor. · {}",
            features.join(", ")
        ),
        error::ArchiveUpgrade(features),
    )
}

fn write_target(
    path: &Path,
    expected: Option<&str>,
    stage: bool,
    review_upgrade: Option<&ProjectManifest>,
    write: impl FnOnce(&mut File) -> FileResult<()>,
) -> FileResult<String> {
    // Fail fast on a missing/replaced target. Pay for one full comparison
    // immediately before publication, including when only the bytes changed.
    let initial = if let Some(version) = expected {
        let stamp = metadata_version(path)?;
        if !version.starts_with(&project_version(&stamp, None)) {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
        Some((stamp, version))
    } else {
        None
    };
    // Avoid compressing and fsyncing a large archive when an unapproved v1 -> v2
    // upgrade can already be rejected against the unchanged destination.
    if let (Some(manifest), Some((stamp, version))) = (review_upgrade, initial.as_ref())
        && *version != FILE_MISSING
    {
        let mut file = open_versioned_file(path)?;
        let before = publication_stamp(&file)?;
        let archive = {
            let mut zip = open_archive(BufReader::new(&mut file))?;
            archive_header(&mut zip).map(|(_, ver)| ver)
        };
        let actual = read_project_version(path, stamp, &mut file)?;
        if actual != *version || publication_stamp(&open_versioned_file(path)?)? != before {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
        if archive? == PROJECT_VERSION {
            return Err(archive_upgrade_conflict(manifest));
        }
    }
    let folder = path
        .parent()
        .filter(|part| !part.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    checkpoint()?;
    let mut temp = NamedTempFile::new_in(folder)?;
    write(temp.as_file_mut())?;
    checkpoint()?;
    temp.as_file().sync_all()?;
    let Some((stamp, version)) = initial else {
        // The style pipeline's unversioned archive is a temporary file.
        // The pair's actual no-clobber publish owns its single commit.
        checkpoint()?;
        let publication = (!stage).then(claim_publication).transpose()?;
        let file = persist_with_retry(temp, path)?;
        if let Some(publication) = publication {
            publication.committed("file", [path]);
        }
        return file_stamp(&file.metadata()?);
    };
    if version == FILE_MISSING {
        if metadata_version(path)? != FILE_MISSING {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
        let publication = claim_publication()?;
        let file = match temp.persist_noclobber(path) {
            Ok(file) => file,
            Err(error) => {
                if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                    return Err(Kind::FileChanged.caused_by(FILE_CHANGED, error.error));
                }
                return Err(error.error.into());
            }
        };
        publication.committed("project", [path]);
        return file_stamp(&file.metadata()?);
    }

    let _publishing = lock_publication(path)?;
    #[cfg(windows)]
    let mut delays_ms = [2, 5, 12, 25, 50].into_iter();
    loop {
        // Recheck the original version on every attempt, under the same lock.
        if metadata_version(path)? != stamp {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
        {
            // A rename can leave the fingerprint reader on the old file for
            // the entire scan. Compare that handle to the current path.
            let mut file = open_versioned_file(path)?;
            let before = publication_stamp(&file)?;
            #[cfg(not(windows))]
            if publication_stamp(&_publishing)? != before {
                return Err(Kind::FileChanged.error(FILE_CHANGED));
            }
            // Inspect only the manifest on the same locked target as the fingerprint.
            // A concurrent replacement must surface as FILE_CHANGED before any review.
            let archive = review_upgrade.map(|_| {
                let mut archive = open_archive(BufReader::new(&mut file))?;
                archive_header(&mut archive).map(|(_, version)| version)
            });
            let actual = read_project_version(path, &stamp, &mut file)?;
            if actual != version || publication_stamp(&open_versioned_file(path)?)? != before {
                return Err(Kind::FileChanged.error(FILE_CHANGED));
            }
            if let (Some(manifest), Some(PROJECT_VERSION)) = (review_upgrade, archive.transpose()?) {
                return Err(archive_upgrade_conflict(manifest));
            }
        }
        let publication = claim_publication()?;
        match temp.persist(path) {
            Ok(file) => {
                let saved_stamp = file_stamp(&file.metadata()?);
                publication.committed("project", [path]);
                return saved_stamp;
            }
            // A concurrent reader can temporarily prevent MoveFileEx. Do not
            // convert genuine permission failures to version conflicts.
            #[cfg(windows)]
            Err(error) if matches!(error.error.raw_os_error(), Some(5 | 32)) => {
                let Some(ms) = delays_ms.next() else { return Err(error.into()); };
                drop(publication);
                temp = error.file;
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub(crate) fn publication_stamp(file: &File) -> FileResult<impl PartialEq + use<>> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let info = file.metadata()?;
        Ok((info.dev(), info.ino(), info.ctime(), info.ctime_nsec()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo,
            GetFileInformationByHandle, GetFileInformationByHandleEx,
        };
        let mut id = BY_HANDLE_FILE_INFORMATION::default();
        let mut info = FILE_BASIC_INFO::default();
        // SAFETY: the handle is live and both output buffers match the requested types.
        unsafe {
            if GetFileInformationByHandle(file.as_raw_handle(), &mut id) == 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            // Older volumes may report only file identity and last-write time.
            if GetFileInformationByHandleEx(
                file.as_raw_handle(), FileBasicInfo, (&mut info as *mut FILE_BASIC_INFO).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0 {
                info.ChangeTime = 0;
            }
        }
        Ok((id.dwVolumeSerialNumber, id.nFileIndexHigh, id.nFileIndexLow, info.ChangeTime))
    }
}

fn validate_pixels<P: AsRef<[u8]>>(
    store: &BTreeMap<String, P>,
    id: &str,
    bytes: usize,
) -> FileResult<()> {
    if store
        .get(id)
        .is_some_and(|pixels| pixels.as_ref().len() == bytes)
    {
        Ok(())
    } else {
        Err(Kind::CorruptProject.error(format!("工程像素数据缺失或尺寸不符：{id}")))
    }
}

pub(crate) fn validate_project_buffers<P: AsRef<[u8]>>(project: &Project<P>) -> FileResult<BufferLayout<'_>> {
    let layout = project.manifest.validated_buffers().map_err(|msg| Kind::CorruptProject.error(msg))?;
    for (&id, &(size, _)) in &layout.cels {
        validate_pixels(&project.cel_store, id, size.bytes())?;
    }
    for &id in layout.tilemaps.keys() {
        let cells = project
            .tilemap_store
            .get(id)
            .ok_or_else(|| Kind::CorruptProject.error(format!("工程缺少瓦片地图缓冲：{id}")))?;
        layout
            .validate_tilemap(id, cells)
            .map_err(|error| Kind::CorruptProject.error(format!("{error} · {id}")))?;
    }
    for (&id, &size) in &layout.tile_pixels {
        validate_pixels(&project.tile_pixel_store, id, size.bytes())?;
    }
    Ok(layout)
}

/// Capture the destination before reading/computing a replacement, including an
/// explicit --out that aliases the input. Never refresh this version on write.
pub(crate) struct ProjectTarget<'a> {
    path: &'a Path,
    version: String,
}

impl<'a> ProjectTarget<'a> {
    pub(crate) fn capture(path: &'a Path) -> FileResult<Self> {
        if !has_extension(path, PROJECT_EXTENSION) {
            return Err(Kind::Unsupported.error("工程文件扩展名须为 .pxp。"));
        }
        Ok(Self { path, version: disk_version(path)? })
    }

    pub(crate) fn open(path: &'a Path) -> FileResult<(Project, Self)> {
        if !has_extension(path, PROJECT_EXTENSION) {
            return Err(Kind::Unsupported.error("工程文件扩展名须为 .pxp。"));
        }
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(Kind::FileMissing.error(FILE_MISSING));
            }
            Err(e) => return Err(e.into()),
        };
        let before = publication_stamp(&file)?;
        let stamp = file_stamp(&file.metadata()?)?;
        let content = project_fingerprint(&mut file)?;
        file.rewind()?;
        let (project, _) = read_project_archive(BufReader::new(&mut file))?;
        let after = open_versioned_file(path)?;
        if publication_stamp(&after)? != before || metadata_version(path)? != stamp {
            return Err(Kind::FileChanged.error(FILE_CHANGED));
        }
        let target = Self {
            path,
            version: project_version(&stamp, Some(content)),
        };
        Ok((project, target))
    }

    pub(crate) fn verify(&self) -> FileResult<()> {
        check_version(self.path, Some(&self.version))
    }

    /// CLI --out and MCP outputPath have the same attachment semantics as Save As.
    /// Resolve relative references even when the referenced asset is currently offline.
    pub(crate) fn write_from(&self, source: &Path, project: &mut Project) -> FileResult<()> {
        if source != self.path {
            let from = project_path(source)?;
            let to = project_path(self.path)?;
            if let (Some(from), Some(to)) = (from.parent(), to.parent()) && from != to {
                for item in &mut project.manifest.metadata.socket_attachments {
                    rebase_asset(&mut item.source_path, from, to)?;
                }
                if let Some(track) = &mut project.manifest.audio_track {
                    rebase_asset(&mut track.path, from, to)?;
                }
                for layer in &mut project.manifest.layers {
                    let Some(image) = &mut layer.ref_image else { continue };
                    if image.path.is_empty() || image.path.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("data:")) {
                        continue;
                    }
                    rebase_asset(&mut image.path, from, to)?;
                }
            }
        }
        self.write(project)
    }

    pub(crate) fn write<P: AsRef<[u8]>>(&self, project: &Project<P>) -> FileResult<()> {
        write_checked_archive(self.path, project, Some(&self.version), None, false, false)
            .map(|_| ())
            .map_err(|err| err.at_path(self.path))
    }
}

fn rebase_asset(reference: &mut String, from: &Path, to: &Path) -> FileResult<()> {
    let portable = reference.replace('\\', "/");
    // Leave absolute paths (including non-native drive and UNC roots) intact.
    if portable.starts_with('/') || portable.as_bytes().get(1) == Some(&b':') {
        return Ok(());
    }
    let mut asset = from.to_path_buf();
    for part in portable.split('/') {
        match part {
            "" | "." => {}
            ".." => { asset.pop(); }
            name => asset.push(name),
        }
    }
    let shared = asset.components().zip(to.components()).take_while(|(a, b)| a == b).count();
    let path = if shared == 0 {
        asset // Separate drives or UNC shares.
    } else {
        let mut relative = PathBuf::new();
        for _ in to.components().skip(shared) {
            relative.push("..");
        }
        relative.extend(asset.components().skip(shared));
        if relative.as_os_str().is_empty() { asset } else { relative }
    };
    *reference = path.to_str().ok_or_else(|| Kind::InvalidInput.error("无法表示工程资源路径。"))?.replace('\\', "/");
    Ok(())
}

#[cfg(test)]
pub fn write_project<P: AsRef<[u8]>>(path: &Path, project: &Project<P>) -> FileResult<()> {
    ProjectTarget::capture(path)?.write(project)
}

pub(crate) fn write_project_archive<P: AsRef<[u8]>>(
    path: &Path,
    project: &Project<P>,
) -> FileResult<()> {
    write_archive_with_fingerprint(path, project).map(|_| ())
}

pub(crate) fn write_archive_with_fingerprint<P: AsRef<[u8]>>(
    path: &Path,
    project: &Project<P>,
) -> FileResult<u64> {
    let mut digest = 0;
    write_checked_archive(path, project, None, Some(&mut digest), false, true)?;
    Ok(digest)
}

fn write_checked_archive<P: AsRef<[u8]>>(
    path: &Path,
    project: &Project<P>,
    expected: Option<&str>,
    saved_content: Option<&mut u64>,
    allow_upgrade: bool,
    fast_compression: bool,
) -> FileResult<String> {
    let layout = validate_project_buffers(project)?;
    let archive_ver = project.manifest.archive_version();
    let manifest = serialize_manifest(&project.manifest, archive_ver)?;
    if manifest.len() > MAX_MANIFEST_BYTES {
        return Err(Kind::Limit.error("工程描述文件过大。"));
    }
    let review = (!allow_upgrade && archive_ver == EXTENDED_ARCHIVE_VERSION).then_some(&project.manifest);
    write_target(path, expected, expected.is_none(), review, |output| {
        let mut options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        if fast_compression {
            options = options.compression_level(Some(1));
        }
        // Write sequentially (data descriptors instead of patching local headers)
        // so the writer can fingerprint the exact staged bytes on the way out.
        let mut archive = ZipWriter::new_stream(BufWriter::with_capacity(
            64 * 1024,
            HashingWriter::new(output),
        ));
        archive.start_file("project.json", options)?;
        let encode = |archive: &mut dyn Write, bytes: &[u8]| -> FileResult<()> {
            for block in bytes.chunks(128 * 1024) {
                checkpoint()?;
                archive.write_all(block)?;
            }
            Ok(())
        };
        encode(&mut archive, &manifest)?;
        for (&id, &(_, location)) in &layout.cels {
            archive.start_file(cel_path(id, location), options)?;
            encode(&mut archive, project.cel_store[id].as_ref())?;
        }
        let mut tile_chunk = [0u8; 4096];
        for &id in layout.tilemaps.keys() {
            archive.start_file(tilemap_path(id), options)?;
            for cells in project.tilemap_store[id].chunks(tile_chunk.len() / 4) {
                checkpoint()?;
                for (dst, &cell) in tile_chunk.chunks_exact_mut(4).zip(cells) {
                    dst.copy_from_slice(&cell.to_le_bytes());
                }
                archive.write_all(&tile_chunk[..cells.len() * 4])?;
            }
        }
        for &id in layout.tile_pixels.keys() {
            archive.start_file(tile_pixels_path(id), options)?;
            encode(&mut archive, project.tile_pixel_store[id].as_ref())?;
        }
        let hashing = archive
            .finish()?
            .into_inner()
            .into_inner()
            .map_err(|err| err.into_error())?;
        let (_, content) = hashing.finish()?;
        if let Some(saved) = saved_content {
            // Fingerprint our staged bytes. Reading the destination after the
            // rename could silently adopt the next writer's file as our own.
            *saved = content;
        }
        Ok(())
    })
}

fn serialize_manifest(manifest: &ProjectManifest, version: u32) -> FileResult<Vec<u8>> {
    if manifest.version == version && manifest.material_maps.is_some() {
        return Ok(serde_json::to_vec(manifest)?);
    }
    let mut header = manifest.clone().with_material_maps();
    header.version = version;
    Ok(serde_json::to_vec(&header)?)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PacketHeader<M, D> {
    manifest: M,
    #[serde(skip_serializing_if = "Option::is_none")]
    destination: Option<D>,
    #[serde(skip_serializing_if = "Option::is_none")]
    macro_def: Option<MacroDef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_version: Option<String>,
    // Import review travels with these exact pixels, never in the editable manifest.
    #[serde(skip_deserializing, skip_serializing_if = "BTreeMap::is_empty")]
    clipped_frames: BTreeMap<usize, Vec<usize>>,
}

/// PXP1, little-endian JSON length, UTF-8 header and zero padding to four bytes.
/// After the header: RGBA cels (including materials and brushes), LE u32 tilemaps,
/// RGBA tile pixels. Each section uses ASCII ID order with sizes derived from the manifest.
pub fn encode_project_packet<P: AsRef<[u8]>>(
    project: &Project<P>,
    destination: Option<&str>,
) -> FileResult<Vec<u8>> {
    encode_versioned_packet(project, destination, None)
}

pub(crate) fn encode_versioned_packet<P: AsRef<[u8]>>(
    project: &Project<P>,
    destination: Option<&str>,
    disk_version: Option<String>,
) -> FileResult<Vec<u8>> {
    encode_packet(project, destination, disk_version, BTreeMap::new())
}

pub(crate) fn encode_packet<P: AsRef<[u8]>>(
    project: &Project<P>,
    destination: Option<&str>,
    disk_version: Option<String>,
    clipped_frames: BTreeMap<usize, Vec<usize>>,
) -> FileResult<Vec<u8>> {
    let layout = validate_project_buffers(project)?;
    let normalized = (project.manifest.material_maps.is_none())
        .then(|| project.manifest.clone().with_material_maps());
    let manifest_ref = normalized.as_ref().unwrap_or(&project.manifest);
    let header = serde_json::to_vec(&PacketHeader {
        manifest: manifest_ref,
        destination,
        macro_def: None,
        disk_version,
        clipped_frames,
    })?;
    if header.len() > MAX_MANIFEST_BYTES {
        return Err(Kind::Limit.error("IPC 工程描述过大。"));
    }
    let pixel_start = (PACKET_PREFIX + header.len()).next_multiple_of(4);
    let mut packet = Vec::with_capacity(pixel_start + layout.byte_len());
    packet.extend_from_slice(PACKET_MAGIC);
    packet.extend_from_slice(&(header.len() as u32).to_le_bytes());
    packet.extend_from_slice(&header);
    packet.resize(pixel_start, 0);
    for &id in layout.cels.keys() {
        packet.extend_from_slice(project.cel_store[id].as_ref());
    }
    for &id in layout.tilemaps.keys() {
        for cell in &project.tilemap_store[id] {
            packet.extend_from_slice(&cell.to_le_bytes());
        }
    }
    for &id in layout.tile_pixels.keys() {
        packet.extend_from_slice(project.tile_pixel_store[id].as_ref());
    }
    Ok(packet)
}

pub fn decode_project_packet(data: &[u8]) -> FileResult<(Project<&[u8]>, Option<String>)> {
    let (project, header) = decode_packet(data)?;
    Ok((project, header.destination))
}

pub fn decode_macro_packet(data: &[u8]) -> FileResult<(Project<&[u8]>, MacroDef, Option<String>)> {
    let (project, header) = decode_packet(data)?;
    let macro_def = header.macro_def.ok_or_else(|| Kind::InvalidInput.error("缺少动作宏定义。"))?;
    Ok((project, macro_def, header.destination))
}

struct PacketOptions {
    disk_version: Option<String>,
    destination: Option<String>,
    macro_def: Option<MacroDef>,
}

fn decode_packet(data: &[u8]) -> FileResult<(Project<&[u8]>, PacketOptions)> {
    if data.len() < PACKET_PREFIX || !data.starts_with(PACKET_MAGIC) {
        return Err(Kind::CorruptProject.error("IPC 工程数据标识无效。"));
    }
    let header_len = u32::from_le_bytes(data[4..8].try_into()?) as usize;
    if header_len > MAX_MANIFEST_BYTES {
        return Err(Kind::Limit.error("IPC 工程描述过大。"));
    }
    let header_end = PACKET_PREFIX + header_len;
    let pixel_start = header_end.next_multiple_of(4);
    if pixel_start > data.len() || data[header_end..pixel_start].iter().any(|&byte| byte != 0) {
        return Err(Kind::CorruptProject.error("IPC 工程数据头无效。"));
    }
    let PacketHeader {
        manifest,
        destination,
        macro_def,
        disk_version,
        ..
    }: PacketHeader<ProjectManifest, String> = parse_manifest(&data[PACKET_PREFIX..header_end])?;
    let manifest = manifest.with_material_maps();
    let layout = manifest.validated_buffers().map_err(|msg| Kind::CorruptProject.error(msg))?;
    let mut payload = &data[pixel_start..];
    if payload.len() != layout.byte_len() {
        return Err(Kind::CorruptProject.error("IPC 像素数据长度与工程不符。"));
    }
    let mut cel_store = BTreeMap::new();
    for (&id, &(size, _)) in &layout.cels {
        let (bytes, rest) = payload.split_at(size.bytes());
        payload = rest;
        cel_store.insert(id.into(), bytes);
    }
    let mut tilemap_store = BTreeMap::new();
    for (&id, map) in &layout.tilemaps {
        let (bytes, rest) = payload.split_at(map.size.bytes());
        payload = rest;
        let cells = decode_tilemap(bytes);
        layout
            .validate_tilemap(id, &cells)
            .map_err(|error| Kind::CorruptProject.error(format!("{error} · {id}")))?;
        tilemap_store.insert(id.into(), cells);
    }
    let mut tile_pixel_store = BTreeMap::new();
    for (&id, &size) in &layout.tile_pixels {
        let (bytes, rest) = payload.split_at(size.bytes());
        payload = rest;
        tile_pixel_store.insert(id.into(), bytes);
    }
    Ok((
        Project {
            manifest,
            cel_store,
            tilemap_store,
            tile_pixel_store,
        },
        PacketOptions {
            disk_version,
            destination,
            macro_def,
        },
    ))
}

const MAX_PACKET_BYTES: usize = PACKET_PREFIX + MAX_MANIFEST_BYTES + MAX_UNIQUE_CEL_PIXELS * 4;

// Stream and recovery requests may compress the same PXP1 snapshot. Never
// allocate based on a client-declared length or relax the decoded size limit.
/// Decompress a gzip-wrapped IPC snapshot without assuming the inner layout.
/// Used by multi-document requests such as live comparison.
pub(crate) fn unpack_snapshot_stream(bytes: Vec<u8>) -> FileResult<Vec<u8>> {
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return Ok(bytes);
    }
    let limit = MAX_PACKET_BYTES as u64 * 2 + 64;
    let mut packet = Vec::new();
    flate2::read::GzDecoder::new(bytes.as_slice())
        .take(limit + 1)
        .read_to_end(&mut packet)
        .map_err(|source| Kind::CorruptProject.caused_by(source.to_string(), source))?;
    if packet.len() as u64 > limit {
        return Err(Kind::Limit.error("Agent 工程快照过大。"));
    }
    Ok(packet)
}

pub(crate) fn unpack_agent_snapshot(bytes: Vec<u8>) -> FileResult<Vec<u8>> {
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return Ok(bytes);
    }
    let mut packet = Vec::new();
    flate2::read::GzDecoder::new(bytes.as_slice())
        .take(MAX_PACKET_BYTES as u64 + 1)
        .read_to_end(&mut packet)
        .map_err(|source| Kind::CorruptProject.caused_by(source.to_string(), source))?;
    if packet.len() > MAX_PACKET_BYTES || !packet.starts_with(PACKET_MAGIC) {
        let kind = if packet.len() > MAX_PACKET_BYTES { Kind::Limit } else { Kind::CorruptProject };
        return Err(kind.error("Agent 工程快照无效或过大。"));
    }
    Ok(packet)
}

pub(crate) fn copy_request_body(request: Request<'_>) -> Result<Vec<u8>, CommandError> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(Kind::InvalidArgs.error("工程 IPC 请求须使用二进制数据。").into());
    };
    if bytes.len() > MAX_PACKET_BYTES {
        return Err(Kind::Limit.error("IPC 工程数据过大。").into());
    }
    Ok(bytes.clone())
}

// Binary command payloads are decoded by the desktop and the CLI. The
// standalone archive/packet fixture does not need the base64 dependency.
impl From<base64::DecodeError> for AppError {
    fn from(source: base64::DecodeError) -> Self {
        Kind::InvalidArgs.caused_by(source.to_string(), source)
    }
}

fn file_worker<T>(work: impl FnOnce() -> FileResult<T>) -> FileResult<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        Ok(result) => result,
        Err(_) => Err(error::internal("file.worker.panic", "文件处理遇到内部错误。")),
    }
}

fn joined_file<T>(result: tauri::Result<FileResult<T>>) -> Result<T, CommandError> {
    match result {
        Ok(result) => result.map_err(Into::into),
        Err(_) => Err(error::internal("file.worker.join", "文件处理任务未能完成。").into()),
    }
}

// Older commands still return strings. Convert only at that final boundary.
pub(crate) async fn run_file<T: Send + 'static, E: From<CommandError>>(
    work: impl FnOnce() -> FileResult<T> + Send + 'static,
) -> Result<T, E> {
    let task = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tauri::async_runtime::spawn_blocking(move || file_worker(work))
    }));
    let result = match task {
        Ok(task) => joined_file(task.await),
        Err(_) => Err(error::internal("file.worker.dispatch", "无法启动文件处理任务。").into()),
    };
    result.map_err(Into::into)
}

pub(crate) fn project_response<P: AsRef<[u8]>>(project: &Project<P>) -> FileResult<Response> {
    Ok(Response::new(encode_project_packet(project, None)?))
}

/// Opens a `.pxp` archive and parses/validates `project.json` without inflating
/// cel buffers upfront. Callers can load a single frame for previews or inflate
/// all remaining buffers from the same open archive when needed.
pub(crate) struct LazyPxp {
    archive: ZipArchive<BufReader<File>>,
    pub(crate) project: Project,
    loaded_all: bool,
}

impl LazyPxp {
    pub(crate) fn open(path: &Path) -> FileResult<Self> {
        checkpoint()?;
        let mut archive = open_archive(BufReader::new(File::open(path)?))?;
        let (manifest, _version) = parse_and_normalize_manifest(&mut archive)?;
        let manifest = manifest.with_material_maps();
        if let Err(message) = manifest.validated_buffers() {
            return Err(ManifestValidationError {
                message,
                frame_count: manifest.frames.len(),
                sockets: manifest.metadata.sockets,
            }
            .into());
        }
        Ok(Self {
            archive,
            project: Project {
                manifest,
                cel_store: BTreeMap::new(),
                tilemap_store: BTreeMap::new(),
                tile_pixel_store: BTreeMap::new(),
            },
            loaded_all: false,
        })
    }

    pub(crate) fn load_frame(&mut self, frame_index: usize) -> FileResult<()> {
        use crate::schema::LayerKind;

        if self.loaded_all {
            return Ok(());
        }
        let layout = self
            .project
            .manifest
            .validated_buffers()
            .map_err(|msg| Kind::CorruptProject.error(msg))?;
        let frame = self
            .project
            .manifest
            .frames
            .get(frame_index)
            .ok_or_else(|| Kind::CorruptProject.error("帧索引无效。"))?;
        let mut tile_cels_needed: Vec<(&str, crate::schema::BufferSize)> = Vec::new();
        for layer in &self.project.manifest.layers {
            let Some(cel_id) = frame.cels.get(&layer.id) else {
                continue;
            };
            // Raster and tilemap Cels have independent ID namespaces in the archive.
            if layer.kind == LayerKind::Raster
                && let Some(&(size, location)) = layout.cels.get(cel_id.as_str())
            {
                if !self.project.cel_store.contains_key(cel_id) {
                    let pixels =
                        read_cel(&mut self.archive, &cel_path(cel_id, location), size.bytes())?;
                    self.project.cel_store.insert(cel_id.clone(), pixels);
                }
            } else if layer.kind == LayerKind::Tilemap
                && let Some(map) = layout.tilemaps.get(cel_id.as_str())
            {
                let cells = if let Some(existing) = self.project.tilemap_store.get(cel_id) {
                    existing
                } else {
                    let path = tilemap_path(cel_id);
                    let cells =
                        decode_tilemap(&read_cel(&mut self.archive, &path, map.size.bytes())?);
                    layout
                        .validate_tilemap(cel_id, &cells)
                        .map_err(|error| Kind::CorruptProject.error(format!("{error} · {path}")))?;
                    self.project.tilemap_store.entry(cel_id.clone()).or_insert(cells)
                };
                if let Some(ts_id) = layer.tileset_id.as_deref()
                    && let Some(tileset) = self.project.manifest.tilesets.iter().find(|t| t.id == ts_id)
                {
                    let mut used_indices = std::collections::HashSet::new();
                    for &cell in cells {
                        let idx = cell & crate::schema::TILE_INDEX_MASK;
                        if idx != 0 {
                            used_indices.insert(idx);
                        }
                    }
                    for tile in &tileset.tiles {
                        if used_indices.contains(&tile.index)
                            && !self.project.tile_pixel_store.contains_key(&tile.cel_id)
                            && let Some(&size) = layout.tile_pixels.get(tile.cel_id.as_str())
                        {
                            tile_cels_needed.push((tile.cel_id.as_str(), size));
                        }
                    }
                }
            }
        }
        for (id, size) in tile_cels_needed {
            if !self.project.tile_pixel_store.contains_key(id) {
                let pixels = read_cel(&mut self.archive, &tile_pixels_path(id), size.bytes())?;
                self.project.tile_pixel_store.insert(id.into(), pixels);
            }
        }
        Ok(())
    }

    pub(crate) fn load_all(&mut self) -> FileResult<()> {
        if self.loaded_all {
            return Ok(());
        }
        let layout = self
            .project
            .manifest
            .validated_buffers()
            .map_err(|msg| Kind::CorruptProject.error(msg))?;
        for (&id, &(size, location)) in &layout.cels {
            if !self.project.cel_store.contains_key(id) {
                let pixels = read_cel(&mut self.archive, &cel_path(id, location), size.bytes())?;
                self.project.cel_store.insert(id.into(), pixels);
            }
        }
        for (&id, map) in &layout.tilemaps {
            if !self.project.tilemap_store.contains_key(id) {
                let path = tilemap_path(id);
                let cells =
                    decode_tilemap(&read_cel(&mut self.archive, &path, map.size.bytes())?);
                layout
                    .validate_tilemap(id, &cells)
                    .map_err(|error| Kind::CorruptProject.error(format!("{error} · {path}")))?;
                self.project.tilemap_store.insert(id.into(), cells);
            }
        }
        for (&id, &size) in &layout.tile_pixels {
            if !self.project.tile_pixel_store.contains_key(id) {
                let pixels = read_cel(&mut self.archive, &tile_pixels_path(id), size.bytes())?;
                self.project.tile_pixel_store.insert(id.into(), pixels);
            }
        }
        self.loaded_all = true;
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveTarget {
    path: PathBuf,
    disk_version: String,
}

#[tauri::command]
pub(crate) async fn inspect_project_target(path: PathBuf) -> Result<SaveTarget, CommandError> {
    run_file(move || {
        let path = project_path(&path)?;
        let disk_version = ProjectTarget::capture(&path)?.version;
        Ok(SaveTarget { path, disk_version })
    })
    .await
}

#[tauri::command]
pub(crate) async fn launch_path() -> Option<PathBuf> {
    tauri::async_runtime::spawn_blocking(|| {
        std::env::args_os()
            .skip(1)
            .map(PathBuf::from)
            .find(|path| {
                path.is_file()
                    && (has_extension(path, PROJECT_EXTENSION) || has_extension(path, "png"))
            })
            .map(|path| project_path(&path).unwrap_or(path))
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub(crate) async fn example_project(sample: Option<String>) -> Result<Response, CommandError> {
    run_file(move || {
        let bytes: &[u8] = match sample.as_deref().unwrap_or("fox") {
            "fox" => include_bytes!("../assets/fox.pxp"),
            "harbor" => include_bytes!("../assets/harbor.pxp"),
            "potion" => include_bytes!("../assets/potion.pxp"),
            _ => return Err(Kind::InvalidInput.error("Unknown sample")),
        };
        let project = read_project(std::io::Cursor::new(bytes))?;
        project_response(&project)
    })
    .await
}

fn open_file_packet(path: &Path) -> FileResult<Vec<u8>> {
    if !has_extension(path, PROJECT_EXTENSION) {
        return encode_project_packet(&open_project(path)?, None);
    }
    let path = project_path(path)?;
    let (project, target) = ProjectTarget::open(&path)?;
    encode_versioned_packet(&project, path.to_str(), Some(target.version))
}

fn save_file_packet(bytes: &[u8], allow_upgrade: bool) -> FileResult<String> {
    let (project, header) = decode_packet(bytes)?;
    let path = Path::new(header.destination.as_deref().ok_or_else(|| Kind::InvalidInput.error("缺少保存路径。"))?);
    if !has_extension(path, PROJECT_EXTENSION) {
        return Err(Kind::Unsupported.error("工程文件扩展名须为 .pxp。"));
    }
    // Never turn a missing stamp into permission to overwrite an existing file.
    let expected = header.disk_version.as_deref().unwrap_or(FILE_MISSING);
    let mut content = 0;
    let stamp = write_checked_archive(
        path,
        &project,
        Some(expected),
        Some(&mut content),
        allow_upgrade,
        false,
    )?;
    if stamp == FILE_MISSING {
        return Err(Kind::FileChanged.error(FILE_CHANGED));
    }
    Ok(project_version(&stamp, Some(content)))
}

#[tauri::command]
pub(crate) async fn open_project_file(path: PathBuf) -> Result<Response, CommandError> {
    run_file(move || Ok(Response::new(open_file_packet(&path)?))).await
}

#[tauri::command]
pub(crate) async fn save_project_file(request: Request<'_>) -> Result<String, CommandError> {
    let allow_upgrade = request.headers().get("x-pixelpen-upgrade-v1").is_some_and(|v| v == "2");
    let bytes = copy_request_body(request)?;
    run_file(move || save_file_packet(&bytes, allow_upgrade)).await
}

#[tauri::command]
pub(crate) async fn import_sprite_sheet(
    path: PathBuf,
    cell_w: u32,
    cell_h: u32,
) -> Result<Response, CommandError> {
    run_file(move || project_response(&import_png(&path, Some((cell_w, cell_h)))?)).await
}

#[cfg(test)]
#[path = "project_io/error_tests.rs"]
mod error_tests;

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use image::{Rgba, RgbaImage};
    use serde_json::{json, Value};

    use super::*;
    use crate::schema::{
        GameMetadata, LayerKind, TileConfig, MAX_LAYERS, MAX_SIDE, TILE_FLIP_H, TILE_FLIP_V,
        TILE_ROT_90,
    };

    const FOX: &[u8] = include_bytes!("../assets/fox.pxp");

    #[test]
    fn publication_lock_rejects_a_second_writer_through_an_alias_without_blocking_reads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("target.pxp");
        std::fs::write(&path, FOX).unwrap();
        let alias = dir.path().join(".").join("target.pxp");
        let (mut project, target) = ProjectTarget::open(&alias).unwrap();
        let publishing = lock_publication(&path).unwrap();
        assert_eq!(open_project(&path).unwrap(), project);
        project.manifest.frames[0].duration_ms = 179;
        assert!(target.write(&project).unwrap_err().to_string().contains(FILE_CHANGED));
        assert_eq!(std::fs::read(&path).unwrap(), FOX);
        drop(publishing);
        target.write(&project).unwrap();
        assert_eq!(open_project(&path).unwrap(), project);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    #[cfg(windows)]
    fn transient_reader_retries_but_persistent_denial_preserves_project_and_error() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reader.pxp");
        std::fs::write(&path, FOX).unwrap();
        let original = disk_version(&path).unwrap();
        let reader = File::options().read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(&path).unwrap();
        let publish = || atomic_write_checked(&path, Some(&original), |out| {
            out.write_all(b"next")?;
            Ok(())
        });
        let denied = publish().unwrap_err();
        let failure = denied.downcast_ref::<tempfile::PersistError>().unwrap();
        assert!(matches!(failure.error.raw_os_error(), Some(5 | 32)));
        let pending = failure.file.path().to_owned();
        assert_eq!(std::fs::read(&pending).unwrap(), b"next");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2); // No lock left behind.
        drop(denied); // PersistError owns the failed temporary file.
        assert!(!pending.exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(std::fs::read(&path).unwrap(), FOX);
        let closing = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            drop(reader);
        });
        publish().unwrap();
        closing.join().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"next");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn save_as_keeps_offline_asset_locations() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("源");
        let to = root.path().join("导出").join("子目录");
        for (reference, expected) in [
            ("wrist.pxp", "../../源/wrist.pxp"),
            (r"..\音轨\节奏.wav", "../../音轨/节奏.wav"),
            ("./missing/../hat.pxp", "../../源/hat.pxp"),
            ("D:/Assets/hat.pxp", "D:/Assets/hat.pxp"),
            ("//server/share/hat.pxp", "//server/share/hat.pxp"),
        ] {
            let mut asset = reference.to_owned();
            rebase_asset(&mut asset, &from, &to).unwrap();
            assert_eq!(asset, expected);
        }
    }

    #[test]
    fn archive_upgrade_lists_each_feature_once_and_ignores_disabled_presets() {
        let (mut value, _) = raster_fixture();
        value["exportProfiles"][0]["engineOptions"]["godotCanvasSpecular"] = json!(false);
        value["exportProfiles"][0]["engineOptions"]["unityUrpLit"] = json!(false);
        let plain: ProjectManifest = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(plain.archive_version(), PROJECT_VERSION);
        assert_eq!(plain.v2_features().count(), 0);
        value["material3d"] = json!({"layers":{"base":"s"},"normalSource":"height","strength":1,"tileSize":1,"atlas":false});
        value["layers"][0]["groupMode"] = json!("slot");
        value["layers"][0]["frameOrder"] = json!({"0":"front","1":"back"});
        value["metadata"]["socketAttachments"] = json!([{
            "socketId":"p","sourcePath":"hat.png","offsetX":0,"offsetY":0,"angleOffset":0,
            "zOrder":"front","visible":true,"frameOrder":{"0":"back"}
        }]);
        value["materialMaps"]["normalInvertY"] = json!(true);
        value["exportProfiles"][0]["engineOptions"]["godotCanvasSpecular"] = json!(true);
        value["exportProfiles"][0]["engineOptions"]["unityUrpLit"] = json!(true);
        let mut extended: ProjectManifest = serde_json::from_value(value).unwrap();
        extended.export_profiles.push(extended.export_profiles[0].clone());
        assert_eq!(extended.archive_version(), EXTENDED_ARCHIVE_VERSION);
        assert_eq!(extended.v2_features().collect::<Vec<_>>(),
            ["material3d", "normalInvertY", "layerFrameOrder", "socketFrameOrder", "godotCanvasSpecular", "unityUrpLit"]);
    }

    #[test]
    fn archive_upgrade_keeps_original_and_requires_the_reviewed_stamp() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hero.pxp");
        let copy = dir.path().join("hero-v2.pxp");
        let (_, mut doc) = raster_fixture();
        write_project(&path, &doc).unwrap();
        let original = std::fs::read(&path).unwrap();
        let stamp = disk_version(&path).unwrap();
        let packet = |doc, path: &Path, stamp| encode_versioned_packet(doc, path.to_str(), stamp).unwrap();
        assert_eq!(doc.manifest.archive_version(), 1);
        doc.manifest.material_maps.as_mut().unwrap().normal_invert_y = true;
        doc.manifest.export_profiles[0].engine_options.unity_urp_lit = Some(true);
        let save = packet(&doc, &path, Some(stamp));
        let refusal = CommandError::from(save_file_packet(&save, false).unwrap_err());
        assert_eq!(refusal.code, "CONFLICT");
        assert_eq!(serde_json::to_value(refusal).unwrap()["detail"]["archiveUpgrade"],
            json!(["normalInvertY", "unityUrpLit"]));
        assert_eq!(ProjectTarget::capture(&path).unwrap().write(&doc).unwrap_err().code(), "CONFLICT");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(std::fs::read(&path).unwrap(), original);

        // New copies and recovery archives never require consent to change a source.
        save_file_packet(&packet(&doc, &copy, None), false).unwrap();
        let snapshot = dir.path().join("snapshot");
        write_project_archive(&snapshot, &doc).unwrap();
        assert_eq!(read_project_archive(File::open(snapshot).unwrap()).unwrap().1, 2);
        assert_eq!(open_project_with_archive_version(&copy).unwrap().1, Some(2));
        assert_eq!(std::fs::read(&path).unwrap(), original);

        // Explicit consent affects one write. A v2 resave and a downgrade are ordinary saves.
        let saved = save_file_packet(&save, true).unwrap();
        let (reopened, version) = open_project_with_archive_version(&path).unwrap();
        assert_eq!(version, Some(2));
        assert!(reopened.manifest.effective_material_maps().normal_invert_y);
        let saved = save_file_packet(&packet(&doc, &path, Some(saved)), false).unwrap();
        let (_, plain) = raster_fixture();
        save_file_packet(&packet(&plain, &path, Some(saved)), false).unwrap();
        assert_eq!(open_project_with_archive_version(&path).unwrap().1, Some(1));
        let pending = packet(&doc, &path, Some(disk_version(&path).unwrap()));
        assert_eq!(save_file_packet(&pending, false).unwrap_err().code(), "CONFLICT");
        std::fs::write(&path, b"outside edit").unwrap();
        assert_eq!(save_file_packet(&pending, true).unwrap_err().code(), "FILE_CHANGED");
        assert_eq!(std::fs::read(&path).unwrap(), b"outside edit");
    }

    #[test]
    fn project_packet_guards_changed_and_deleted_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("精灵.pxp");
        std::fs::write(&path, FOX).unwrap();
        let packet = open_file_packet(&path).unwrap();
        let (project, header) = decode_packet(&packet).unwrap();
        let version = header.disk_version.unwrap();
        assert_eq!(version, disk_version(&path).unwrap());
        let save = encode_versioned_packet(&project, path.to_str(), Some(version)).unwrap();
        std::fs::write(&path, b"external edit").unwrap();
        assert_eq!(
            save_file_packet(&save, false).unwrap_err().to_string(),
            FILE_CHANGED
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"external edit");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(
            save_file_packet(&save, false).unwrap_err().to_string(),
            FILE_CHANGED
        );
        assert_eq!(
            open_file_packet(&path).unwrap_err().to_string(),
            FILE_MISSING
        );
        assert!(!path.exists());

        let new_file = encode_project_packet(&project, path.to_str()).unwrap();
        let saved = save_file_packet(&new_file, false).unwrap();
        assert_eq!(saved, disk_version(&path).unwrap());
        let next = encode_versioned_packet(&project, path.to_str(), Some(saved)).unwrap();
        save_file_packet(&next, false).unwrap();
        assert_eq!(open_project(&path).unwrap().manifest, project.manifest);
    }

    #[test]
    fn file_protection_update_guards_deleted_new_and_aliased_destinations() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("target.pxp");
        let alias = folder.path().join(".").join("target.pxp");
        let new_target = ProjectTarget::capture(&path).unwrap();
        std::fs::write(&path, FOX).unwrap();
        let (project, loaded) = ProjectTarget::open(&alias).unwrap();
        assert!(new_target.write(&project).unwrap_err().to_string().contains(FILE_CHANGED));
        assert_eq!(std::fs::read(&path).unwrap(), FOX);
        std::fs::remove_file(&path).unwrap();
        assert!(loaded.write(&project).unwrap_err().to_string().contains(FILE_CHANGED));
        assert!(!path.exists());
        let fresh = ProjectTarget::capture(&path).unwrap();
        fresh.write(&project).unwrap();
        assert!(open_project(&path).is_ok());
    }

    #[test]
    fn external_save_during_encoding_wins_over_the_staged_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.pxp");
        std::fs::write(&path, b"original").unwrap();
        let version = disk_version(&path).unwrap();
        let result = atomic_write_checked(&path, Some(&version), |temp| {
            temp.write_all(b"staged")?;
            std::fs::write(&path, b"edited elsewhere")?;
            Ok(())
        });
        assert_eq!(result.unwrap_err().to_string(), FILE_CHANGED);
        assert_eq!(std::fs::read(&path).unwrap(), b"edited elsewhere");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn unpack_agent_snapshot_accepts_raw_and_gzip_and_rejects_damaged_data() {
        let raw = b"PXP1\0\0\0\0";
        assert_eq!(unpack_agent_snapshot(raw.to_vec()).unwrap(), raw);
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(raw).unwrap();
        let mut packed = encoder.finish().unwrap();
        assert_eq!(unpack_agent_snapshot(packed.clone()).unwrap(), raw);
        packed.pop();
        assert!(unpack_agent_snapshot(packed).is_err());
    }

    fn fixture_zip(manifest: &Value, files: &[(&str, &[u8])]) -> Cursor<Vec<u8>> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default();
        zip.start_file("project.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(manifest).unwrap())
            .unwrap();
        for &(path, data) in files {
            zip.start_file(path, options).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap()
    }

    fn saved_manifest(zip: &mut ZipArchive<File>) -> Value {
        let mut json = String::new();
        zip.by_name("project.json")
            .unwrap()
            .read_to_string(&mut json)
            .unwrap();
        let fields: BTreeMap<String, Box<serde_json::value::RawValue>> =
            serde_json::from_str(&json).unwrap();
        assert!(!fields.contains_key("normalMap"));
        // Parsing as generic Value can round a decimal differently from the manifest reader.
        serde_json::to_value(serde_json::from_str::<ProjectManifest>(&json).unwrap()).unwrap()
    }

    #[test]
    fn project_read_errors_localize_the_failed_step_and_preserve_the_cause() {
        let archive = |manifest: Option<&[u8]>| {
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            if let Some(manifest) = manifest {
                zip.start_file("project.json", SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(manifest).unwrap();
            }
            zip.finish().unwrap().into_inner()
        };

        let (mut normal_manifest, _) = raster_fixture();
        for frame in normal_manifest["frames"].as_array_mut().unwrap() {
            frame["cels"] = json!({});
        }
        normal_manifest["materialMaps"]["cels"]["normal"] = json!({ "fr_a": "normal" });
        let normal_manifest = serde_json::to_vec(&normal_manifest).unwrap();
        let cases = [
            (b"not a ZIP".to_vec(), "无法解析工程压缩包"),
            (FOX[..FOX.len() - 30].to_vec(), "无法解析工程压缩包"),
            (archive(None), "工程压缩包缺少描述文件 project.json"),
            (
                archive(Some(br#"{"format":"pixel-pen","version":"#)),
                "project.json 的 JSON 内容不完整",
            ),
            (
                archive(Some(br#"{"format":"pixel-pen","version":1}"#)),
                "project.json 缺少必要字段或字段值无效",
            ),
            (
                archive(Some(&normal_manifest)),
                "工程缺少所引用的 Cel 像素文件 materials/normal/normal.rgba",
            ),
        ];

        for (bytes, expected) in cases {
            let error = read_project(Cursor::new(bytes)).unwrap_err();
            let message = error.to_string();
            assert!(message.contains(expected), "{expected}: {message}");
            let source = error.source().expect("a diagnostic cause");
            assert!(!message.contains(&source.to_string()));
        }
    }

    #[test]
    fn frame_markers_survive_archives_without_creating_game_events() {
        let mut project = read_project(Cursor::new(FOX)).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("markers.pxp");
        assert!(project.manifest.frames[0].marker.is_none());
        project.manifest.frames[0].marker = Some("落地".into());
        project.manifest.frames[1].marker = Some(String::new());
        write_project(&path, &project).unwrap();
        let loaded = read_project(BufReader::new(File::open(&path).unwrap())).unwrap();
        assert_eq!(loaded.manifest.frames, project.manifest.frames);
        project.manifest.frames[0].marker = Some("笔".repeat(161));
        assert!(write_project(&path, &project).is_err());
    }

    #[test]
    fn bundled_fox_pxp_round_trips_all_cels_and_metadata() {
        let project = read_project(Cursor::new(FOX)).unwrap();
        let manifest = &project.manifest;
        let mut original = ZipArchive::new(Cursor::new(FOX)).unwrap();

        assert_eq!(manifest.format, PROJECT_FORMAT);
        assert_eq!(manifest.version, PROJECT_VERSION);
        assert_eq!((manifest.width, manifest.height, manifest.fps), (48, 48, 8));
        assert_eq!((manifest.layers.len(), manifest.frames.len()), (3, 6));
        assert_eq!((manifest.active_frame, manifest.active_layer), (0, 1));
        assert_eq!(manifest.metadata, GameMetadata::default());
        assert_eq!(manifest.tile_config, TileConfig::default());
        assert_eq!(project.cel_store.len(), 18);
        for frame in &manifest.frames {
            assert_eq!(frame.duration_ms, 125);
            for id in frame.cels.values() {
                let mut pixels = Vec::new();
                let path = format!("cels/{id}.rgba");
                original.by_name(&path).unwrap().read_to_end(&mut pixels).unwrap();
                assert_eq!(pixels.len(), 9216);
                assert_eq!(project.cel_store[id], pixels, "{path}");
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fox-round-trip.pxp");
        write_project(&path, &project).unwrap();
        assert_eq!(open_project(&path).unwrap(), project);
        let mut zip = ZipArchive::new(File::open(&path).unwrap()).unwrap();
        let written = saved_manifest(&mut zip);
        assert_eq!(written["format"], PROJECT_FORMAT);
        assert_eq!(written["version"], PROJECT_VERSION);
    }

    fn raster_fixture() -> (Value, Project) {
        let manifest = json!({
            "format": PROJECT_FORMAT, "version": PROJECT_VERSION, "name": "角色 🍃", "width": 2, "height": 1, "fps": 8,
            "activeFrame": 1, "activeLayer": 1, "palette": ["#4D4256", "#F47B52"],
            "paletteVariants": [{ "id": "var_night", "name": "夜", "colors": ["#14121D", "#637D99"] }],
            "layers": [
                {
                    "id": "g", "name": "组", "kind": "group", "parentId": null, "visible": true,
                    "opacity": 100, "locked": false, "alphaLock": false, "blendMode": "normal", "collapsed": false
                },
                {
                    "id": "s", "name": "主体", "kind": "raster", "parentId": "g", "visible": true,
                    "opacity": 75, "locked": false, "alphaLock": true, "blendMode": "softLight"
                },
                {
                    "id": "r", "name": "参考", "kind": "reference", "parentId": null, "visible": false,
                    "opacity": 80, "locked": true, "alphaLock": false, "blendMode": "multiply",
                    "refImage": { "x": -2.5, "y": 3.0, "scale": 1.25, "path": "img/原稿.png", "opacity": 65 }
                }
            ],
            "frames": [
                { "id": "fr_a", "durationMs": 10, "cels": { "s": "Cel_linked" }, "events": [{ "name": "step", "payload": "leaf" }] },
                { "id": "fr_b", "durationMs": 10000, "cels": { "s": "Cel_linked" }, "events": [{ "name": "finish" }] }
            ],
            "tags": [{ "id": "tag_a", "name": "idle", "from": 0, "to": 1, "direction": "pingpong", "loop": true, "color": "#80C4AF" }],
            "metadata": {
                "pivot": { "x": 0.9032661882475729, "y": 0.75, "normalized": true },
                "slice9": { "l": 1, "r": 0, "t": 0, "b": 0 },
                "boxes": [
                    {
                        "id": "box01", "kind": "hitbox", "name": "刀", "fromFrame": 0, "toFrame": 1,
                        "rect": { "x": -1.0, "y": 0.0, "w": 2.0, "h": 1.0 },
                        "props": { "damage": 20, "class": "heavy", "custom": [true, null, { "k": 0.9032661882475729 }] }
                    }
                ],
                "sockets": [{ "id": "p", "name": "hand_r", "keyframes": { "0": { "x": 1.0, "y": 0.5, "angle": 22.5 } } }]
            },
            "tileConfig": { "gridW": 8, "gridH": 16, "showGrid": true, "wrapX": true, "wrapY": false, "autoTileMode": "blob47" },
            "materialMaps": {
                "normalEnabled": true, "emissionEnabled": false, "specularEnabled": false,
                "cels": { "normal": { "fr_a": "normal", "fr_b": "Cel_linked" }, "emission": {}, "specular": {} }
            },
            "exportProfiles": [
                {
                    "id": "pr", "name": "Unity", "target": "unity-2d", "outputDir": "../引擎",
                    "baseName": "hero", "autoSyncOnSave": true,
                    "packingOptions": {
                        "layout": "stripH", "pot": true, "square": false, "columns": 2, "trim": true,
                        "padding": 1, "extrude": 1, "dedup": true, "layerSplit": "byTopLevelLayer", "scale": 2
                    },
                    "engineOptions": { "ppu": 16.0, "resPrefix": "res://hero/" }
                }
            ]
        });
        let project = Project::from_cels(
            serde_json::from_value::<ProjectManifest>(manifest.clone()).unwrap().with_material_maps(),
            BTreeMap::from([
                ("Cel_linked".into(), vec![5, 3, 7, 255, 77, 90, 2, 0]),
                (
                    "normal".into(),
                    vec![128, 128, 255, 255, 128, 128, 255, 255],
                ),
                ("orphan".into(), vec![0; 8]),
            ]),
        );
        (manifest, project)
    }

    #[test]
    fn pxp_archive_round_trips_linked_raster_normals_and_metadata() {
        let (expected, fixture) = raster_fixture();
        let project = read_project(fixture_zip(
            &expected,
            &[
                ("cels/Cel_linked.rgba", &fixture.cel_store["Cel_linked"]),
                ("materials/normal/normal.rgba", &fixture.cel_store["normal"]),
                ("cels/orphan.rgba", &fixture.cel_store["orphan"]),
            ],
        ))
        .unwrap();
        assert_eq!(project.manifest, fixture.manifest);
        assert_eq!(project.manifest.frames[0].cels["s"], project.manifest.frames[1].cels["s"]);
        assert_eq!(project.cel_store["Cel_linked"], fixture.cel_store["Cel_linked"]);
        assert_eq!(project.cel_store["normal"], fixture.cel_store["normal"]);
        assert!(!project.cel_store.contains_key("orphan"));

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("角色.pxp");
        write_project(&path, &project).unwrap();
        let mut zip = ZipArchive::new(File::open(&path).unwrap()).unwrap();
        assert_eq!(saved_manifest(&mut zip), expected);
        assert_eq!(zip.len(), 3);
        assert!(zip.by_name("cels/Cel_linked.rgba").is_ok());
        assert!(zip.by_name("materials/normal/normal.rgba").is_ok());
        assert!(zip.by_name("materials/normal/Cel_linked.rgba").is_err());
        assert_eq!(open_project(&path).unwrap(), project);
    }

    fn full_fixture() -> (Value, Project) {
        let (mut manifest, mut project) = raster_fixture();
        manifest["materialMaps"]["emissionEnabled"] = json!(true);
        manifest["materialMaps"]["cels"]["emission"] = json!({ "fr_a": "emission" });
        manifest["materialMaps"]["cels"]["specular"] = json!({ "fr_b": "specular" });
        manifest["layers"][0]["groupMode"] = json!("slot");
        let layer = &mut manifest["layers"][1];
        layer["blendMode"] = json!("colorDodge");
        layer["clippingMask"] = json!(true);
        layer["heightBias"] = json!(-7);
        layer["liveFx"] = json!([
            { "kind": "outline", "id": "Outline-a", "enabled": true, "mode": "selOut", "connectivity": 8, "inner": false, "thickness": 2, "color": "#000011" },
            { "kind": "dropShadow", "id": "shadow", "enabled": true, "offsetX": -1, "offsetY": 2, "color": "#202030", "opacity": 83 },
            { "kind": "colorOverlay", "id": "flash", "enabled": false, "color": "#eeeeee", "opacity": 72 }
        ]);
        manifest["layers"].as_array_mut().unwrap().push(json!({
            "id": "map", "name": "地图", "kind": "tilemap", "tilesetId": "stone", "parentId": null,
            "visible": true, "locked": false, "alphaLock": false, "opacity": 100, "blendMode": "normal"
        }));
        manifest["frames"][0]["cels"]["map"] = json!("MapA");
        manifest["frames"][1]["cels"]["map"] = json!("MapA");
        manifest["tilesets"] = json!([
            { "id": "stone", "name": "石板", "tileW": 1, "tileH": 1, "autoTileMode": "blob16", "tiles": [
                { "index": 2, "celId": "zTile", "collision": "customRect", "terrainMask": 0,
                    "collisionRect": { "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0 }, "props": { "surface": "stone" } }
            ] },
            { "id": "ice", "name": "霜", "tileW": 2, "tileH": 1, "autoTileMode": "none", "tiles": [
                { "index": 65535, "celId": "A-tile", "collision": "slopeL", "props": {} }
            ] }
        ]);
        manifest["outfitPresets"] = json!([{ "id": "winter", "name": "冬装", "activeItems": { "g": "s" }, "variantId": "var_night" }]);
        manifest["customBrushes"] = json!([{ "id": "stamp", "name": "印章", "w": 1, "h": 1, "celId": "brush", "tintMode": "fgTint", "spacing": 4 }]);
        manifest["tileConfig"]["gridKind"] = json!("isometric");
        manifest["metadata"]["framePivots"] =
            json!({ "1": { "x": 0.25, "y": 0.95, "normalized": true } });
        manifest["metadata"]["socketAttachments"] = json!([{
            "socketId": "p", "sourcePath": "./剑.pxp", "frame": 0, "anchorX": 4.0, "anchorY": 12.0,
            "offsetX": -0.5, "offsetY": 0.0, "angleOffset": 90.0, "zOrder": "front", "visible": true
        }]);
        manifest["audioTrack"] =
            json!({ "path": "./攻击.ogg", "offsetMs": -72.5, "volume": 0.8, "muted": false });
        project.manifest = serde_json::from_value::<ProjectManifest>(manifest.clone())
            .unwrap()
            .with_material_maps();
        project
            .cel_store
            .insert("brush".into(), vec![10, 20, 30, 40]);
        project.cel_store.insert("emission".into(), vec![51; 8]);
        project.cel_store.insert("specular".into(), vec![79; 8]);
        project.tilemap_store = BTreeMap::from([
            (
                "MapA".into(),
                vec![TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90 | 2, 0],
            ),
            ("orphan".into(), vec![u32::MAX]),
        ]);
        project.tile_pixel_store = BTreeMap::from([
            ("A-tile".into(), vec![12, 1, 2, 3, 4, 5, 6, 7]),
            ("zTile".into(), vec![94, 50, 99, 0]),
            ("orphan".into(), vec![0; 4]),
        ]);
        (manifest, project)
    }

    #[test]
    fn lazy_frame_loads_raster_and_tilemap_with_the_same_cel_id() {
        let (_, mut project) = full_fixture();
        let cells = project.tilemap_store.remove("MapA").unwrap();
        project.tilemap_store.insert("Cel_linked".into(), cells);
        for frame in &mut project.manifest.frames {
            frame.cels.insert("map".into(), "Cel_linked".into());
        }
        project.manifest.frames[1].cels.remove("s");
        project.tile_pixel_store.get_mut("zTile").unwrap()[3] = 255;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared-id.pxp");
        write_project(&path, &project).unwrap();
        let full = open_project(&path).unwrap();
        let render = |doc: &Project, index| {
            crate::blend::composite_frame(doc, index, Default::default()).unwrap()
        };

        let mut lazy = LazyPxp::open(&path).unwrap();
        lazy.load_frame(0).unwrap();
        assert_eq!(lazy.project.cel_store["Cel_linked"], full.cel_store["Cel_linked"]);
        assert_eq!(lazy.project.tilemap_store, full.tilemap_store);
        assert!(!lazy.project.tile_pixel_store.contains_key("A-tile"));
        assert_eq!(render(&lazy.project, 0), render(&full, 0));
        lazy.load_all().unwrap();
        assert_eq!(lazy.project, full);

        // The active frame only uses the map. Its namesake in frame 0 must stay lazy.
        let mut active = LazyPxp::open(&path).unwrap();
        active.load_frame(1).unwrap();
        assert!(active.project.cel_store.is_empty());
        assert_eq!(render(&active.project, 1), render(&full, 1));
    }

    #[test]
    fn full_pxp_archive_round_trip_discards_orphans_and_keeps_all_channels() {
        let (expected_json, mut project) = full_fixture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("冬装.pxp");
        write_project(&path, &project).unwrap();

        let mut zip = ZipArchive::new(File::open(&path).unwrap()).unwrap();
        assert_eq!(saved_manifest(&mut zip), expected_json);
        assert_eq!(zip.len(), 9);
        let mut tilemap = Vec::new();
        zip.by_name("tilemaps/MapA.tmap")
            .unwrap()
            .read_to_end(&mut tilemap)
            .unwrap();
        assert_eq!(tilemap, [2, 0, 0, 0xe0, 0, 0, 0, 0]);
        for path in [
            "cels/orphan.rgba",
            "tilemaps/orphan.tmap",
            "tilesets/orphan.rgba",
            "materials/specular/orphan.rgba",
        ] {
            assert!(zip.by_name(path).is_err(), "{path}");
        }
        project.cel_store.remove("orphan");
        project.tilemap_store.remove("orphan");
        project.tile_pixel_store.remove("orphan");
        assert_eq!(open_project(&path).unwrap(), project);
    }

    #[test]
    fn binary_packet_validates_length_and_borrows_aligned_pixel_data() {
        let (json, project) = full_fixture();
        let packet = encode_project_packet(&project, Some("E:/角色.pxp")).unwrap();
        assert_eq!(&packet[..4], b"PXP1");
        let header_len = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
        let header: PacketHeader<ProjectManifest, String> =
            serde_json::from_slice(&packet[8..8 + header_len]).unwrap();
        assert_eq!(
            serde_json::to_value(header).unwrap(),
            json!({ "manifest": json, "destination": "E:/角色.pxp" })
        );
        let start = (8 + header_len).next_multiple_of(4);
        assert_eq!(packet.len(), start + 36 + 8 + 12);
        let (decoded, destination) = decode_project_packet(&packet).unwrap();
        assert_eq!(destination.as_deref(), Some("E:/角色.pxp"));
        assert_eq!(decoded.manifest, project.manifest);
        assert_eq!(
            decoded.cel_store["Cel_linked"].as_ptr(),
            packet[start..].as_ptr()
        );
        assert_eq!(
            decoded.cel_store["Cel_linked"],
            project.cel_store["Cel_linked"]
        );
        assert_eq!(decoded.cel_store["normal"], project.cel_store["normal"]);
        assert!(!decoded.cel_store.contains_key("orphan"));
        assert_eq!(
            decoded.tilemap_store,
            BTreeMap::from([("MapA".into(), project.tilemap_store["MapA"].clone())])
        );
        assert_eq!(&packet[start + 36..start + 44], [2, 0, 0, 0xe0, 0, 0, 0, 0]);
        assert_eq!(
            decoded.tile_pixel_store["A-tile"].as_ptr(),
            packet[start + 44..].as_ptr()
        );
        assert_eq!(
            decoded.tile_pixel_store["zTile"],
            project.tile_pixel_store["zTile"]
        );
        assert!(!decoded.tile_pixel_store.contains_key("orphan"));
        assert!(decode_project_packet(&packet[..packet.len() - 1]).is_err());
        let mut extra = packet;
        extra.push(0);
        assert!(decode_project_packet(&extra).is_err());
    }

    fn fixture_packet(magic: &[u8; 4], header: Value, bytes: &[&[u8]]) -> Vec<u8> {
        let json = serde_json::to_vec(&header).unwrap();
        let mut packet = magic.to_vec();
        packet.extend_from_slice(&(json.len() as u32).to_le_bytes());
        packet.extend_from_slice(&json);
        packet.resize(packet.len().next_multiple_of(4), 0);
        for part in bytes {
            packet.extend_from_slice(part);
        }
        packet
    }

    #[test]
    fn project_packet_rejects_old_magic_and_unrecognized_version() {
        let (mut manifest, project) = raster_fixture();
        let packet = encode_project_packet(&project, None).unwrap();
        for magic in [b"PXL2", b"PXL3"] {
            let mut old = packet.clone();
            old[..4].copy_from_slice(magic);
            let error = decode_project_packet(&old).unwrap_err();
            assert!(error.to_string().contains("标识无效"));
        }
        manifest["version"] = json!(PROJECT_VERSION + 1);
        let unknown = fixture_packet(PACKET_MAGIC, json!({ "manifest": manifest }), &[]);
        assert!(decode_project_packet(&unknown).is_err());
    }

    #[test]
    fn macro_header_reuses_pxp_project_packet() {
        let (manifest, project) = raster_fixture();
        let macro_def = json!({ "name": "像素清理", "steps": [{"kind": "cleanup", "maxIslandSize": 2}, {"kind": "generateNormals", "bevel": 3}] });
        let packet = fixture_packet(
            PACKET_MAGIC,
            json!({ "manifest": manifest, "macroDef": macro_def, "destination": "project.pxp" }),
            &[
                &project.cel_store["Cel_linked"],
                &project.cel_store["normal"],
            ],
        );
        let (decoded, def, destination) = decode_macro_packet(&packet).unwrap();
        assert_eq!(serde_json::to_value(def).unwrap(), macro_def);
        assert_eq!(destination.as_deref(), Some("project.pxp"));
        assert_eq!(decoded.cel_store["normal"], project.cel_store["normal"]);
        assert!(decode_macro_packet(&encode_project_packet(&project, None).unwrap()).is_err());
    }

    #[test]
    fn tilemap_only_canvas_supports_256_square_grid_and_rejects_bad_cells() {
        let (mut manifest, mut project) = full_fixture();
        let map = manifest["layers"][3].clone();
        manifest["layers"] = json!([map]);
        manifest["activeLayer"] = json!(0);
        manifest["frames"][0]["cels"] = json!({ "map": "MapA" });
        manifest["frames"][1]["cels"] = json!({});
        manifest["materialMaps"] = json!({});
        manifest["tilesets"][0]["tileW"] = json!(16);
        manifest["tilesets"][0]["tileH"] = json!(16);
        manifest["width"] = json!(4096);
        manifest["height"] = json!(4096);
        project.manifest = serde_json::from_value::<ProjectManifest>(manifest)
            .unwrap()
            .with_material_maps();
        project
            .tile_pixel_store
            .insert("zTile".into(), vec![7; 16 * 16 * 4]);
        project
            .tilemap_store
            .insert("MapA".into(), vec![TILE_ROT_90 | 2; 256 * 256]);
        assert!(encode_project_packet(&project, None).is_ok());
        project.manifest.width += 1;
        assert!(encode_project_packet(&project, None)
            .unwrap_err()
            .to_string()
            .contains("256 格"));
        project.manifest.width -= 1;
        project.tilemap_store.get_mut("MapA").unwrap()[0] = (1 << 28) | 2;
        assert!(encode_project_packet(&project, None)
            .unwrap_err()
            .to_string()
            .contains("索引或标志位"));
        project.tilemap_store.get_mut("MapA").unwrap()[0] = 65535;
        assert!(encode_project_packet(&project, None)
            .unwrap_err()
            .to_string()
            .contains("索引或标志位"));
        project.tilemap_store.get_mut("MapA").unwrap().pop();
        assert!(encode_project_packet(&project, None)
            .unwrap_err()
            .to_string()
            .contains("瓦片地图缓冲尺寸"));
        project.manifest.layers.push(Layer {
            id: "raster".into(),
            ..Layer::default()
        });
        assert!(encode_project_packet(&project, None)
            .unwrap_err()
            .to_string()
            .contains("1024 像素"));
    }

    #[test]
    fn canvas_limits_count_unique_referenced_cels() {
        let (_, mut project) = raster_fixture();
        let manifest = &mut project.manifest;
        manifest.width = MAX_SIDE;
        manifest.height = MAX_SIDE;
        manifest.layers.truncate(1);
        manifest.layers[0].kind = LayerKind::Raster;
        manifest.active_layer = 0;
        manifest.set_material_maps(Default::default());
        manifest.frames = (0..MAX_FRAMES)
            .map(|index| Frame {
                id: format!("frame_{index}"),
                duration_ms: 125,
                cels: BTreeMap::from([("g".into(), "Cel_linked".into())]),
                events: Vec::new(),
                marker: None,
            })
            .collect();
        assert_eq!(manifest.validated_buffers().unwrap().cels.len(), 1);
        for (index, frame) in manifest.frames.iter_mut().take(MAX_LAYERS).enumerate() {
            frame.cels.insert("g".into(), format!("cel_{index}"));
        }
        assert!(manifest.validated_buffers().is_err()); // 64 independent buffers and one linked buffer.
        manifest.frames[0]
            .cels
            .insert("g".into(), "Cel_linked".into());
        assert_eq!(manifest.validated_buffers().unwrap().cels.len(), 64);
    }

    #[test]
    fn png_single_and_sheet_import_preserve_rgba_in_row_major_frame_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("图集.PNG");
        let image = RgbaImage::from_fn(4, 4, |x, y| {
            let cell = (y / 2 * 2 + x / 2) as u8;
            match cell {
                1 => Rgba([0; 4]),
                3 => Rgba([x as u8, y as u8, cell, 0]),
                _ => Rgba([x as u8, y as u8, cell, 255]),
            }
        });
        atomic_write(&path, |out| {
            image.write_to(out, ImageFormat::Png)?;
            Ok(())
        })
        .unwrap();

        let single = open_project(&path).unwrap();
        assert_eq!(single.manifest.frames.len(), 1);
        assert_eq!(&single.cel_store["cel_0_0"], image.as_raw());

        let sheet = import_png(&path, Some((2, 2))).unwrap();
        assert_eq!(
            (
                sheet.manifest.width,
                sheet.manifest.height,
                sheet.manifest.frames.len()
            ),
            (2, 2, 4)
        );
        assert!(sheet.manifest.frames[1].cels.is_empty());
        for (index, frame) in sheet.manifest.frames.iter().enumerate() {
            let mut expected = Vec::new();
            let x = index as u32 % 2 * 2;
            let y = index as u32 / 2 * 2;
            for row in y..y + 2 {
                for col in x..x + 2 {
                    expected.extend_from_slice(&image.get_pixel(col, row).0);
                }
            }
            let blank = vec![0; 16];
            let actual = frame
                .cels
                .get("lyr_0")
                .map(|id| &sheet.cel_store[id])
                .unwrap_or(&blank);
            assert_eq!(*actual, expected, "frame {index}");
        }
        assert!(import_png(&path, Some((3, 2))).is_err());
        assert!(import_png(&path, Some((0, 2))).is_err());
    }

    #[test]
    fn failed_atomic_write_keeps_previous_contents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("atomic.pxp");
        atomic_write(&path, |out| Ok(out.write_all(b"previous")?)).unwrap();
        let failed = atomic_write(&path, |out| {
            out.write_all(b"incomplete replacement")?;
            Err("test: cancel after write".into())
        });
        assert!(failed.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"previous");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        atomic_write(&path, |out| Ok(out.write_all(b"replacement")?)).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
    }
}
