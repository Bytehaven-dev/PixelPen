use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tauri::ipc::Request;
use tempfile::{NamedTempFile, TempPath};

use crate::atlas::{self, AtlasBuilder, FrameRenderer, MaterialImages, PaletteLut, Size};
use crate::exporters::{
    aseprite, godot, media, paperdoll, tiled, tilemap::MapExport, unity, unreal,
};
use crate::exporters::{clips, ExportOptions, PaletteMode, SheetExport};
use crate::project_io::{copy_request_body, decode_project_packet, disk_version, open_project, run_file, FileResult};
use crate::schema::{
    BatchSyncEntry, BatchSyncReport, BatchSyncStatus, ExportProfile, ExportTarget, LayerKind,
    LayerSplit, Project, ProjectManifest, WorkspaceAssetKind, WorkspaceProfile,
    WorkspaceSyncStatus,
};

pub(crate) mod output_guard;
use output_guard::{PublishedVersion, SourceFile};

static EXPORT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub profile_id: String,
    pub profile_name: String,
    pub success: bool,
    pub elapsed_ms: u64,
    pub files: Vec<String>,
    pub error: Option<String>,
}

pub fn run_profile<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> ExportResult {
    let _guard = EXPORT_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    execute_profile(project, profile, project_path, options, ExportMode::Sync)
}

pub fn run_profiles<'p, P: AsRef<[u8]>>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> Vec<ExportResult> {
    run_profile_selection(project, profiles, project_path, options, None)
}

// Retrying one profile still needs the entire output plan. Dropping the other
// profiles from the request would let a retry overwrite a conflicting path.
fn run_profile_selection<'p, P: AsRef<[u8]>>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
    retry: Option<usize>,
) -> Vec<ExportResult> {
    run_checked_profiles(project, profiles, project_path, options, retry, None)
}

/// The MCP disk tools also accept PNG inputs. Check the actual outputs of
/// each profile independently, including all companion files.
pub(crate) fn run_mcp_profiles(
    project: &Project,
    profiles: &[ExportProfile],
    path: &Path,
) -> FileResult<Vec<ExportResult>> {
    let source = SourceFile::open(path)?;
    Ok(run_checked_profiles(
        project, profiles, Some(path), &ExportOptions::default(), None, Some(&source),
    ))
}

fn run_checked_profiles<'p, P: AsRef<[u8]>>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
    retry: Option<usize>,
    source: Option<&SourceFile>,
) -> Vec<ExportResult> {
    let _guard = EXPORT_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let profiles: Vec<_> = profiles.into_iter().collect();
    let mut claims = OutputClaims::default();
    for profile in &profiles {
        // The compact file list covers normal sync without rendering a second time.
        // Use the real one-off planner for partial sequences, variants and LUTs.
        let paths = if options.frame.is_none() && options.palette_mode == PaletteMode::Diffuse {
            expected_files(project, profile, project_path)
        } else {
            prepare_batch(project, profile, project_path, options, ExportMode::Preview)
                .map(|batch| batch.outputs.into_iter().map(|file| file.path).collect())
        };
        claims.register(project_path, profile, paths);
    }
    profiles
        .into_iter()
        .enumerate()
        .filter(|(id, _)| retry.is_none_or(|index| *id == index))
        .map(|(id, profile)| {
            if let Some(error) = claims.errors.remove(&id) {
                return ExportResult {
                    profile_id: profile.id.clone(),
                    profile_name: profile.name.clone(),
                    success: false,
                    elapsed_ms: 0,
                    files: vec![],
                    error: Some(error),
                };
            }
            let mode = source.cloned().map_or(ExportMode::Sync, ExportMode::Guarded);
            execute_profile(project, profile, project_path, options, mode)
        })
        .collect()
}

/// Compare names under the real parent, even if the leaf or a subdirectory
/// doesn't exist yet. A symlinked directory and its target share one namespace.
pub(crate) fn directory_key(path: &Path) -> Result<PathBuf, String> {
    let absolute = std::path::absolute(path).map_err(|err| err.to_string())?;
    validate_output_directory(&absolute)?;
    for parent in absolute.ancestors() {
        match fs::canonicalize(parent) {
            Ok(mut key) => {
                for component in absolute.strip_prefix(parent).unwrap().components() {
                    if component == std::path::Component::ParentDir {
                        key.pop();
                    } else {
                        key.push(component);
                    }
                }
                return Ok(key);
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("{}: {err}", parent.display())),
        }
    }
    Err(format!("无法解析输出目录：{}", path.display()))
}

/// One owner per selected profile, not per source file. A failed profile never
/// suppresses unrelated jobs. Report both sides of a collision, including ties
/// with outputs that changed-only mode would otherwise consider fresh.
#[derive(Default)]
pub(crate) struct OutputClaims {
    owners: HashMap<PathBuf, usize>,
    labels: Vec<String>,
    pub(crate) errors: HashMap<usize, String>,
}

fn output_key(directory: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let key = directory.join(name);
    #[cfg(any(windows, target_os = "macos"))]
    let key = PathBuf::from(key.to_string_lossy().to_lowercase());
    key
}

/// Resolve the output directory once for every file emitted by a profile.
/// Folder macros and regular sync must agree on aliases and case sensitivity.
pub(crate) fn keyed_outputs(paths: Vec<PathBuf>) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let dir = paths.first().and_then(|path| path.parent()).ok_or("预设没有输出文件。")?;
    let dir = directory_key(dir)?;
    paths.into_iter().map(|path| {
        let key = output_key(&dir, path.file_name().ok_or("预设缺少输出文件名。")?);
        Ok((path, key))
    }).collect()
}

impl OutputClaims {
    fn register(
        &mut self,
        source: Option<&Path>,
        profile: &ExportProfile,
        paths: Result<Vec<PathBuf>, String>,
    ) -> usize {
        self.register_keyed(source, profile, paths.and_then(keyed_outputs))
    }

    pub(crate) fn register_keyed(
        &mut self,
        source: Option<&Path>,
        profile: &ExportProfile,
        paths: Result<Vec<(PathBuf, PathBuf)>, String>,
    ) -> usize {
        let id = self.labels.len();
        self.labels.push(format!("{} · {} ({})",
            source.map(|p| p.display().to_string()).unwrap_or_default(), profile.name, profile.id));
        let paths = match paths {
            Ok(pair) => pair,
            Err(err) => {
                self.errors.insert(id, err);
                return id;
            }
        };
        for (path, key) in paths {
            if let Some(&other) = self.owners.get(&key) {
                let detail = format!("输出路径冲突 / Output conflict: {} · {} ↔ {}",
                    path.display(), self.labels[other], self.labels[id]);
                self.errors.entry(other).or_insert_with(|| detail.clone());
                self.errors.entry(id).or_insert(detail);
            } else {
                self.owners.insert(key, id);
            }
        }
        id
    }
}

fn execute_profile<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
    mode: ExportMode,
) -> ExportResult {
    let start = Instant::now();
    let mut files = Vec::new();
    let outcome = prepare_batch(project, profile, project_path, options, mode)
        .and_then(|batch| batch.publish(&mut files));
    ExportResult {
        profile_id: profile.id.clone(),
        profile_name: profile.name.clone(),
        success: outcome.is_ok(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        files,
        error: outcome.err(),
    }
}

enum ExportMode {
    Preview,
    Reviewed(Vec<PlannedOutput>),
    Guarded(SourceFile),
    // Macro steps stage real files in order, but publish only after all steps
    // succeed. Pin the resolved parent as well as every destination version.
    Staged(PathBuf),
    Sync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum OutputConflict {
    Duplicate,
    NotFile,
    Symlink,
    ReadOnly,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlannedOutput {
    path: PathBuf,
    // A batch can span projects under different aliases of the same directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<PathBuf>,
    size: Option<[u32; 2]>,
    first_frame: usize,
    last_frame: usize,
    // None is a new file. Keep timestamp precision across the JS round trip.
    version: Option<String>,
    conflict: Option<OutputConflict>,
}

fn inspect_output(path: &Path, sync: bool) -> Result<(Option<String>, Option<OutputConflict>), String> {
    let metadata = if sync { fs::metadata(path) } else { fs::symlink_metadata(path) };
    let info = match metadata {
        Ok(info) => info,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((None, None)),
        Err(error) => return Err(format!("Could not inspect {}: {error}", path.display())),
    };
    // Keep existing automatic and workspace sync semantics. Only the export
    // dialog needs per-file revisions and an explicit overwrite decision.
    if sync {
        if !info.is_file() {
            return Err(format!("{} is already a directory.", path.display()));
        }
        return Ok((None, None));
    }
    let conflict = if info.is_symlink() {
        Some(OutputConflict::Symlink)
    } else if !info.is_file() {
        Some(OutputConflict::NotFile)
    } else if info.permissions().readonly() {
        Some(OutputConflict::ReadOnly)
    } else {
        None
    };
    let modified = info.modified().map_err(|error| error.to_string())?;
    let stamp = modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    Ok((Some(format!("{stamp}-{}", info.len())), conflict))
}

pub(crate) fn macro_output_version(path: &Path) -> Result<Option<String>, String> {
    match inspect_output(path, false)? {
        (version, None) => Ok(version),
        (_, Some(reason)) => Err(format!("输出冲突 / Output conflict ({reason:?}): {}", path.display())),
    }
}

pub(crate) struct ExportBatch {
    directory: PathBuf,
    review_directory: Option<PathBuf>,
    names: HashMap<String, usize>,
    mode: ExportMode,
    range: (usize, usize),
    outputs: Vec<PlannedOutput>,
    pending: Vec<TempPath>,
}

impl ExportBatch {
    fn new(directory: PathBuf, mode: ExportMode, range: (usize, usize)) -> Self {
        Self { directory, review_directory: None, mode, range, names: HashMap::new(), outputs: Vec::new(), pending: Vec::new() }
    }

    pub(crate) fn stage(
        &mut self,
        name: &str,
        size: Option<[u32; 2]>,
        write: impl FnOnce(&mut File) -> Result<(), String>,
    ) -> Result<(), String> {
        validate_component(name)?;
        let path = self.directory.join(name);
        if let ExportMode::Guarded(source) = &self.mode {
            source.check_output(&path)?;
        }
        let (version, mut conflict) = inspect_output(&path, matches!(self.mode, ExportMode::Sync | ExportMode::Guarded(_)))?;
        if let Some(previous) = self.names.insert(name.to_lowercase(), self.outputs.len()) {
            self.outputs[previous].conflict = Some(OutputConflict::Duplicate);
            conflict = Some(OutputConflict::Duplicate);
        }
        let output = PlannedOutput {
            path,
            key: self.review_directory.as_deref().map(|dir| output_key(dir, name.as_ref())),
            size,
            first_frame: self.range.0,
            last_frame: self.range.1,
            version,
            conflict,
        };
        if matches!(self.mode, ExportMode::Preview) {
            self.outputs.push(output);
            return Ok(());
        }
        let path = &output.path;
        if conflict == Some(OutputConflict::Duplicate) {
            return Err(format!("The export would write {name} more than once."));
        }
        if let Some(conflict) = output.conflict {
            return Err(format!("Output conflict ({conflict:?}): {}", path.display()));
        }
        if let ExportMode::Reviewed(approved) = &self.mode {
            if approved.get(self.outputs.len()) != Some(&output) {
                return Err(format!("输出已变化，请重新预览：{}", path.display()));
            }
        }
        if self.pending.is_empty() {
            fs::create_dir_all(&self.directory)
                .map_err(|error| format!("Could not create {}: {error}", self.directory.display()))?;
        }
        let mut temp = NamedTempFile::new_in(&self.directory)
            .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
        write(temp.as_file_mut()).map_err(|error| format!("{}: {error}", path.display()))?;
        temp.as_file()
            .sync_all()
            .map_err(|error| format!("Could not flush {}: {error}", path.display()))?;
        self.outputs.push(output);
        self.pending.push(temp.into_temp_path());
        Ok(())
    }

    pub(crate) fn png(&mut self, name: &str, png: &RgbaImage) -> Result<(), String> {
        self.stage(name, Some([png.width(), png.height()]), |file| {
            media::write_png(file, png)
        })
    }

    pub(crate) fn bytes(&mut self, name: &str, value: &[u8]) -> Result<(), String> {
        self.stage(name, None, |file| {
            file.write_all(value).map_err(|error| error.to_string())
        })
    }

    fn previous_version(&self, path: &Path) -> Result<Option<TempPath>, String> {
        let mut source = match File::open(path) {
            Ok(source) => source,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "Could not open {} for backup: {error}",
                    path.display()
                ))
            }
        };
        let backup = (|| -> io::Result<_> {
            let mut backup = NamedTempFile::new_in(&self.directory)?;
            io::copy(&mut source, backup.as_file_mut())?;
            backup.as_file().sync_all()?;
            Ok(backup.into_temp_path())
        })()
        .map_err(|error| format!("Could not back up {}: {error}", path.display()))?;
        Ok(Some(backup))
    }

    fn publish(self, files: &mut Vec<String>) -> Result<(), String> {
        if matches!(self.mode, ExportMode::Preview) {
            return Err("Cannot publish a preview.".into());
        }
        let reviewed = matches!(self.mode, ExportMode::Reviewed(_) | ExportMode::Staged(_));
        let parent = match &self.mode {
            ExportMode::Staged(parent) => Some(parent),
            _ => self.review_directory.as_ref(),
        };
        if let Some(parent) = parent {
            if directory_key(&self.directory)? != *parent {
                return Err("输出目录已变化，请重新预览。 / Output folder changed. Review again.".into());
            }
        }
        if let ExportMode::Reviewed(approved) = &self.mode {
            if approved != &self.outputs {
                return Err("输出清单已变化，请重新预览。".into());
            }
        }
        // Prepare both versions before touching any destination paths. The
        // staged list puts image dependencies before their descriptors.
        let backups: Vec<_> = self
            .outputs
            .iter()
            .map(|output| {
                if reviewed && output.version.is_none() {
                    Ok(None)
                } else {
                    self.previous_version(&output.path)
                }
            })
            .collect::<Result<_, _>>()?;
        // The final file has no later publish that could trigger a rollback.
        let versions = self.pending.iter().take(self.pending.len().saturating_sub(1))
            .map(|temp| PublishedVersion::read(temp)
                .map_err(|err| format!("无法核对临时文件 / Could not verify staged output: {err}")))
            .collect::<Result<Vec<_>, _>>()?;
        let mut published = Vec::new();
        for ((output, temporary), backup) in self.outputs.into_iter().zip(self.pending).zip(backups) {
            let path = output.path;
            // A file may have appeared or changed during rendering or backup.
            let result = if let ExportMode::Guarded(source) = &self.mode {
                source.check_output(&path)
                    .and_then(|_| temporary.persist(&path).map_err(|e| e.error.to_string()))
            } else if reviewed && output.version.is_none() {
                temporary.persist_noclobber(&path).map_err(|e| e.error.to_string())
            } else if reviewed && (backup.is_none()
                || !matches!(inspect_output(&path, false), Ok((version, None)) if version == output.version))
            {
                Err("输出已变化，请重新预览。".into())
            } else {
                temporary.persist(&path).map_err(|e| e.error.to_string())
            };
            if let Err(error) = result {
                let mut message = format!("Could not publish {}: {error}", path.display());
                rollback(published, versions, files, &mut message);
                return Err(message);
            }
            published.push((path, backup));
        }
        files.extend(
            published
                .into_iter()
                .map(|(path, _)| path.display().to_string()),
        );
        Ok(())
    }
}

/// A macro may intentionally sync the same profile before and after a transform.
/// Keep the encoded data on disk; only our own earlier publication can advance
/// an approved destination's version between steps.
pub(crate) struct MacroBatch {
    pub(crate) profile_index: usize,
    batch: ExportBatch,
    result: ExportResult,
}

impl MacroBatch {
    pub(crate) fn stage(project: &Project, profile: &ExportProfile, profile_index: usize, source: Option<&Path>) -> Result<Self, String> {
        let start = Instant::now();
        let (directory, _) = profile_location(&project.manifest, profile, source)?;
        let mode = ExportMode::Staged(directory_key(&directory)?);
        let batch = prepare_batch(project, profile, source, &ExportOptions::default(), mode)?;
        let result = ExportResult {
            profile_id: profile.id.clone(), profile_name: profile.name.clone(),
            success: false, elapsed_ms: start.elapsed().as_millis() as u64,
            files: Vec::new(), error: None,
        };
        Ok(Self { profile_index, batch, result })
    }

    pub(crate) fn destinations(&self) -> Result<Vec<(PathBuf, PathBuf, Option<String>)>, String> {
        let paths = keyed_outputs(self.batch.outputs.iter().map(|out| out.path.clone()).collect())?;
        paths.into_iter().zip(&self.batch.outputs).map(|((path, key), out)| {
            if macro_output_version(&path)? != out.version {
                return Err(format!("输出已变化 / Output changed: {}", path.display()));
            }
            Ok((path, key, out.version.clone()))
        }).collect()
    }

    fn publish(mut self, versions: &mut HashMap<PathBuf, String>, modified: Option<SystemTime>) -> ExportResult {
        let start = Instant::now();
        let published = (|| -> FileResult<()> {
            let mut next = Vec::new();
            for (output, temp) in self.batch.outputs.iter_mut().zip(&self.batch.pending) {
                if let Some(version) = versions.get(&output.path) {
                    output.version = Some(version.clone());
                }
                // A terminal sync belongs to the newly committed PXP. Renaming
                // a temporary file alone would retain its older timestamp.
                if let Some(time) = modified {
                    File::options().write(true).open(temp)?.set_modified(time)?;
                }
                next.push((output.path.clone(), disk_version(temp)?));
            }
            self.batch.publish(&mut self.result.files)?;
            versions.extend(next);
            Ok(())
        })();
        self.result.elapsed_ms += start.elapsed().as_millis() as u64;
        self.result.success = published.is_ok();
        self.result.error = published.err().map(|e| e.to_string());
        self.result
    }
}

pub(crate) fn publish_macro_batches(batches: Vec<(MacroBatch, bool)>, saved: Option<SystemTime>) -> Vec<ExportResult> {
    let _guard = EXPORT_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut versions = HashMap::new();
    batches.into_iter().map(|(batch, terminal)| {
        batch.publish(&mut versions, if terminal { saved } else { None })
    }).collect()
}

/// BMFont uses the same no-clobber, version check and rollback as the export
/// dialog. Use metadata alone for preview so it never has to build an atlas.
pub(crate) fn plan_pair(
    directory: &Path,
    names: [&str; 2],
    overwrite: bool,
) -> Result<Vec<PlannedOutput>, String> {
    let directory = std::path::absolute(directory).map_err(|err| err.to_string())?;
    validate_output_directory(&directory)?;
    let mut batch = ExportBatch::new(directory, ExportMode::Preview, (0, 0));
    for name in names {
        batch.stage(name, None, |_| Ok(()))?;
    }
    for output in &batch.outputs {
        if let Some(conflict) = output.conflict {
            return Err(format!("Output conflict ({conflict:?}): {}", output.path.display()));
        }
        if !overwrite && output.version.is_some() {
            return Err(format!("目标已存在，需要明确允许覆盖 (--overwrite / overwrite=true)：{}", output.path.display()));
        }
    }
    Ok(batch.outputs)
}

pub(crate) fn publish_pair(
    directory: &Path,
    image: (&str, &RgbaImage),
    descriptor: (&str, &[u8]),
    approved: Vec<PlannedOutput>,
) -> Result<(), String> {
    let _guard = EXPORT_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let directory = std::path::absolute(directory).map_err(|err| err.to_string())?;
    if plan_pair(&directory, [image.0, descriptor.0], true)? != approved {
        return Err("输出已变化，请重新核对。".into());
    }
    let mut batch = ExportBatch::new(directory, ExportMode::Reviewed(approved), (0, 0));
    batch.stage(image.0, None, |file| media::write_png(file, image.1))?;
    batch.bytes(descriptor.0, descriptor.1)?;
    batch.publish(&mut Vec::new())
}

fn rollback(
    published: Vec<(PathBuf, Option<TempPath>)>,
    versions: Vec<PublishedVersion>,
    files: &mut Vec<String>,
    message: &mut String,
) {
    for ((path, backup), version) in published.into_iter().zip(versions).rev() {
        if let Err(error) = version.rollback(&path, backup) {
            let path = path.display().to_string();
            message.push_str(&format!("\n无法恢复 / Could not restore {path}: {error}"));
            files.push(path);
        }
    }
}

struct Selection<'a> {
    layer: Option<&'a str>,
    slot: Option<&'a str>,
    suffix: Option<String>,
    tag: Option<usize>,
    first: usize,
    last: usize,
}

fn prepare_batch<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
    mode: ExportMode,
) -> Result<ExportBatch, String> {
    atlas::validate_options(&profile.packing_options)?;
    let manifest = &project.manifest;
    manifest.validated_buffers()?;
    let selected_tag = if let Some(id) = &options.tag_id {
        if !animated_media(profile.target) || options.frame.is_some()
            || profile.packing_options.layer_split != LayerSplit::Merged
        {
            return Err("请选择合并图层的动画格式，并只指定一项帧范围。 / Select a single range for a merged animation.".into());
        }
        Some(manifest.tags.iter().position(|tag| &tag.id == id)
            .ok_or("动画 Tag 已不存在，请重新选择。 / The animation tag no longer exists.")?)
    } else {
        None
    };
    let range = if let Some(index) = selected_tag {
        let tag = &manifest.tags[index];
        (tag.from, tag.to)
    } else {
        options.frame.map(|frame| (frame, frame)).unwrap_or((0, manifest.frames.len() - 1))
    };
    if range.1 >= manifest.frames.len() {
        return Err(format!("Frame {} does not exist.", range.1));
    }
    let (output_dir, base) = profile_location(manifest, profile, project_path)?;

    let tag_labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)?
    } else {
        Vec::new()
    };
    let selections = if let Some(tag) = selected_tag {
        vec![Selection {
            layer: None,
            slot: None,
            suffix: None,
            tag: Some(tag),
            first: range.0,
            last: range.1,
        }]
    } else {
        profile_selections(manifest, profile, range, &tag_labels, &parts)
    };
    if selections.is_empty() {
        return Err("There are no visible top-level layers to export.".into());
    }
    let variants = variants(manifest, options)?;
    let target = profile.target;
    if options.palette_mode == PaletteMode::Lut && animated_media(target) {
        return Err(
            "Animated media does not support palette-index frames and a separate shader LUT."
                .into(),
        );
    }
    if native_map(target)
        && (split == LayerSplit::BySlotItem
            || options.palette_mode != PaletteMode::Diffuse
            || options.variant_id.is_some())
    {
        return Err("原生地图导出使用原色瓦片和常规图层拆分。".into());
    }

    if !matches!(mode, ExportMode::Sync) {
        validate_output_directory(&output_dir)?;
    }
    let mut batch = ExportBatch::new(output_dir, mode, range);
    if matches!(batch.mode, ExportMode::Preview | ExportMode::Reviewed(_)) {
        batch.review_directory = Some(directory_key(&batch.directory)?);
    }
    let mut part_exports = Vec::new();
    for (variant, variant_label) in variants {
        let variant_base = append_suffix(&base, variant_label.as_deref());
        for selection in &selections {
            let export_base = append_suffix(&variant_base, selection.suffix.as_deref());
            let start = batch.outputs.len();
            let use_frame = selected_frame(manifest, selection, options);
            batch.range = if native_map(target)
                || matches!(target, ExportTarget::GodotTileset | ExportTarget::TiledTsx)
            {
                (use_frame, use_frame)
            } else {
                (selection.first, selection.last)
            };
            if native_map(target) {
                MapExport::new(project, profile, &export_base, use_frame, selection.layer)?
                    .stage(&mut batch, project, profile)?;
                continue;
            }
            let renderer = match (selection.slot, selection.layer) {
                (Some(slot), Some(item)) => FrameRenderer::slot_item(project, slot, item, variant),
                _ => FrameRenderer::new(project, selection.layer, variant),
            };
            let lut = (options.palette_mode == PaletteMode::Lut)
                .then(|| PaletteLut::new(manifest))
                .transpose()?;
            match profile.target {
                ExportTarget::GodotTileset | ExportTarget::TiledTsx => {
                    stage_tiles(
                        &mut batch,
                        &export_base,
                        profile,
                        manifest,
                        &renderer,
                        use_frame,
                        lut.as_ref(),
                    )?;
                }
                ExportTarget::PngSequence => {
                    let prefix = if selection.tag.is_some() {
                        &variant_base
                    } else {
                        &export_base
                    };
                    stage_sequence(
                        &mut batch,
                        prefix,
                        manifest,
                        profile,
                        selection,
                        &tag_labels,
                        &renderer,
                        lut.as_ref(),
                    )?;
                }
                ExportTarget::Gif | ExportTarget::Apng | ExportTarget::Webp => stage_animation(
                    &mut batch,
                    &export_base,
                    manifest,
                    profile,
                    selection,
                    &renderer,
                )?,
                ExportTarget::PngSheet if options.frame.is_some() => {
                    let (mut diffuse, materials) = renderer.frame(selection.first)?;
                    if let Some(lut) = lut.as_ref() {
                        lut.encode(&mut diffuse)?;
                    }
                    stage_media_frame(
                        &mut batch,
                        &format!("{export_base}.png"),
                        (diffuse, materials),
                        profile.packing_options.scale,
                    )?;
                    if let Some(lut) = lut.as_ref() {
                        batch.png(&format!("{export_base}_lut.png"), lut.image())?;
                    }
                }
                _ => {
                    let mut builder = AtlasBuilder::new(&profile.packing_options)?;
                    for index in selection.first..=selection.last {
                        let (mut image, mut materials) = renderer.frame(index)?;
                        if let Some(lut) = lut.as_ref() {
                            lut.encode(&mut image)?;
                        }
                        if target == ExportTarget::UnrealPaper2d {
                            if let Some(normal) = &mut materials.normal {
                                normal
                                    .pixels_mut()
                                    .filter(|pixel| pixel[3] != 0)
                                    .for_each(|pixel| pixel[1] = 255 - pixel[1]);
                            }
                        }
                        builder.push_materials(index, image, materials)?;
                    }
                    let atlas = builder.finish()?;
                    let mut clips = clips(manifest, selection.first, selection.last, selection.tag);
                    if matches!(target, ExportTarget::GodotSpriteframes | ExportTarget::Unity2d) {
                        crate::exporters::expand_engine_repeats(
                            &mut clips,
                            profile.engine_options.allow_single_cycle == Some(true),
                            (target == ExportTarget::Unity2d)
                                .then_some(&manifest.frames[selection.first..=selection.last]),
                        )?;
                    }
                    let export = SheetExport {
                        manifest,
                        atlas: &atlas,
                        base: &export_base,
                        clips: &clips,
                        layer_root: selection.layer,
                        has_lut: lut.is_some(),
                        scale: profile.packing_options.scale,
                        aseprite_format: options.aseprite_format,
                    };
                    stage_atlas(&mut batch, profile, &export, lut.as_ref())?;
                }
            }
            if split == LayerSplit::BySlotItem {
                if let Some(id) = selection.layer {
                    let files = batch.outputs[start..]
                        .iter()
                        .filter_map(|output| {
                            output.path.file_name()
                                .map(|name| name.to_string_lossy().into_owned())
                        })
                        .collect();
                    part_exports.push(paperdoll::PartExport {
                        layer_id: id,
                        variant_id: variant,
                        files,
                    });
                }
            }
        }
    }
    if split == LayerSplit::BySlotItem {
        batch.range = range;
        batch.bytes(
            &format!("{base}.paperdoll.json"),
            &paperdoll::serialize(manifest, &parts, &part_exports, target, range)?,
        )?;
    }
    Ok(batch)
}

fn selected_frame(
    manifest: &ProjectManifest,
    selection: &Selection<'_>,
    options: &ExportOptions,
) -> usize {
    let frame = options.frame.unwrap_or(manifest.active_frame);
    if (selection.first..=selection.last).contains(&frame) {
        frame
    } else {
        selection.first
    }
}

fn native_map(target: ExportTarget) -> bool {
    matches!(
        target,
        ExportTarget::TiledTmx | ExportTarget::GodotTilemap | ExportTarget::LdtkJson
    )
}

fn animated_media(target: ExportTarget) -> bool {
    matches!(
        target,
        ExportTarget::Gif | ExportTarget::Apng | ExportTarget::Webp
    )
}

fn tag_labels(manifest: &ProjectManifest) -> Vec<String> {
    unique_labels(
        manifest.tags.iter().map(|tag| tag.name.as_str()),
        &["default"],
    )
}

fn sequence_tags<'a>(
    manifest: &ProjectManifest,
    frame: usize,
    tag: Option<usize>,
    labels: &'a [String],
) -> Vec<&'a str> {
    let mut names: Vec<_> = manifest
        .tags
        .iter()
        .enumerate()
        .filter(|&(index, candidate)| {
            (candidate.from..=candidate.to).contains(&frame) && tag.is_none_or(|tag| tag == index)
        })
        .map(|(index, _)| labels[index].as_str())
        .collect();
    if names.is_empty() {
        names.push("default");
    }
    names
}

fn stage_atlas(
    batch: &mut ExportBatch,
    profile: &ExportProfile,
    export: &SheetExport<'_>,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    batch.png(&export.image(), &export.atlas.sheet)?;
    if let (Some(name), Some(image)) = (export.normal_image(), &export.atlas.normal_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(image)) = (export.emission_image(), &export.atlas.emission_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(image)) = (export.specular_image(), &export.atlas.specular_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(lut)) = (export.lut_image(), lut) {
        batch.png(&name, lut.image())?;
    }

    let base = export.base;
    match profile.target {
        ExportTarget::GodotSpriteframes => {
            let resource =
                godot::sprite_frames(export, profile.engine_options.res_prefix.as_deref());
            batch.bytes(
                &format!("{base}.meta.json"),
                &godot::sprite_metadata(export)?,
            )?;
            batch.bytes(&format!("{base}.tres"), &resource)?;
        }
        ExportTarget::Unity2d => batch.bytes(
            &format!("{base}.pixelpen.json"),
            &unity::serialize(export, profile.engine_options.ppu)?,
        )?,
        ExportTarget::UnrealPaper2d => {
            batch.bytes(&format!("{base}.ue_anim.json"), &unreal::animation(export)?)?;
            batch.bytes(&format!("{base}.paper2dsprites"), &unreal::sprites(export)?)?;
        }
        ExportTarget::AsepriteJson => {
            batch.bytes(
                &format!("{base}.json"),
                &aseprite::serialize(export, export.aseprite_format)?,
            )?;
        }
        ExportTarget::PngSheet => {}
        _ => unreachable!("other targets are dispatched before packing an animation atlas"),
    }
    Ok(())
}

fn stage_tiles<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    profile: &ExportProfile,
    manifest: &ProjectManifest,
    renderer: &FrameRenderer<'_, P>,
    frame: usize,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    let tile_config = &manifest.tile_config;
    let cell = Size {
        w: tile_config.grid_w,
        h: tile_config.grid_h,
    };
    if cell.w == 0 || cell.h == 0 || manifest.width % cell.w != 0 || manifest.height % cell.h != 0 {
        return Err("The canvas must be exactly divisible by the tile grid size.".into());
    }
    let topology = tiled::TileTopology::new(
        tile_config.auto_tile_mode,
        manifest.width / cell.w,
        manifest.height / cell.h,
    )?;
    let (mut diffuse, materials) = renderer.frame(frame)?;
    let has_lut = lut.is_some();
    if let Some(lut) = lut {
        lut.encode(&mut diffuse)?;
        batch.png(&format!("{base}_lut.png"), lut.image())?;
    }
    let tiles = atlas::pack_tile_materials(
        &diffuse,
        materials.named(),
        cell,
        topology.count,
        &profile.packing_options,
    )?;
    batch.png(&format!("{base}.png"), &tiles.sheet)?;
    for (suffix, map) in tiles.named_materials() {
        if let Some(image) = map {
            batch.png(&format!("{base}_{suffix}.png"), image)?;
        }
    }
    match profile.target {
        ExportTarget::GodotTileset => {
            let data = godot::tileset(
                base,
                &tiles,
                &topology,
                profile.engine_options.res_prefix.as_deref(),
                has_lut,
            );
            batch.bytes(&format!("{base}_tileset.tres"), &data)
        }
        ExportTarget::TiledTsx => batch.bytes(
            &format!("{base}.tsx"),
            &tiled::serialize(base, &tiles, &topology, has_lut)?,
        ),
        _ => unreachable!(),
    }
}

fn stage_media_frame(
    batch: &mut ExportBatch,
    name: &str,
    (diffuse, materials): (RgbaImage, MaterialImages),
    scale: u32,
) -> Result<(), String> {
    batch.png(name, &media::scale(diffuse, scale)?)?;
    let stem = name.strip_suffix(".png").unwrap_or(name);
    for (suffix, map) in materials.named() {
        if let Some(image) = map {
            batch.png(
                &format!("{stem}_{suffix}.png"),
                &media::scale(image.clone(), scale)?,
            )?;
        }
    }
    Ok(())
}

fn stage_sequence<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    tag_labels: &[String],
    renderer: &FrameRenderer<'_, P>,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    for index in selection.first..=selection.last {
        batch.range = (index, index);
        let (mut diffuse, materials) = renderer.frame(index)?;
        if let Some(lut) = lut {
            lut.encode(&mut diffuse)?;
        }
        let diffuse = media::scale(diffuse, profile.packing_options.scale)?;
        let mut maps = Vec::new();
        for (suffix, image) in materials.named() {
            if let Some(image) = image {
                maps.push((
                    suffix,
                    media::scale(image.clone(), profile.packing_options.scale)?,
                ));
            }
        }
        for tag in sequence_tags(manifest, index, selection.tag, tag_labels) {
            let name = media::sequence_name(base, tag, index + 1);
            batch.png(&name, &diffuse)?;
            for (suffix, image) in &maps {
                batch.png(
                    &format!("{}_{suffix}.png", name.strip_suffix(".png").unwrap()),
                    image,
                )?;
            }
        }
    }
    batch.range = (selection.first, selection.last);
    if let Some(lut) = lut {
        let base = if let Some(tag) = selection.tag {
            append_suffix(base, Some(&tag_labels[tag]))
        } else {
            base.into()
        };
        batch.png(&format!("{base}_lut.png"), lut.image())?;
    }
    Ok(())
}

fn stage_animation<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    renderer: &FrameRenderer<'_, P>,
) -> Result<(), String> {
    let (order, plays) = if let Some(tag) = selection.tag {
        let mut clip = clips(manifest, selection.first, selection.last, Some(tag)).remove(0);
        // An explicit one-play count overrides a saved loop flag. A one-shot
        // ping-pong ends on its first pose, just as in the editor preview.
        if clip.plays == 1
            && clip.direction == crate::schema::AnimationDirection::Pingpong
            && clip.frame_indices.last() != Some(&clip.from)
        {
            clip.frame_indices.push(clip.from);
        }
        (
            clip.frame_indices
                .into_iter()
                .map(|index| index + selection.first)
                .collect::<Vec<_>>(),
            clip.plays,
        )
    } else {
        ((selection.first..=selection.last).collect(), manifest.metadata.animation_plays.unwrap_or(0))
    };
    let plays = media::PlayCount(plays);
    // Preview skips the writer. Check the effective count before staging either format.
    if profile.target == ExportTarget::Gif {
        plays.gif()?;
    } else if profile.target == ExportTarget::Webp {
        plays.webp()?;
    }
    let durations: Vec<_> = order
        .iter()
        .map(|&index| manifest.frames[index].duration_ms)
        .collect();
    let frames = order
        .into_iter()
        .map(|index| media::scale(renderer.diffuse(index)?, profile.packing_options.scale));
    let extension = match profile.target {
        ExportTarget::Gif => "gif",
        ExportTarget::Apng => "apng",
        _ => "webp",
    };
    let size = media::frame_size(manifest.width, manifest.height, profile.packing_options.scale)?;
    batch.stage(&format!("{base}.{extension}"), Some([size.w, size.h]), |file| {
        match profile.target {
            ExportTarget::Gif => media::write_gif(file, &durations, frames, plays),
            ExportTarget::Apng => media::write_apng(file, &durations, frames, plays),
            _ => media::write_webp(file, &durations, frames, plays),
        }
    })
}

fn selections<'a>(
    manifest: &'a ProjectManifest,
    split: LayerSplit,
    (first, last): (usize, usize),
    tag_labels: &[String],
    parts: &[paperdoll::Part<'a>],
) -> Vec<Selection<'a>> {
    match split {
        LayerSplit::ByTopLevelLayer => {
            let layers: Vec<_> = manifest
                .layers
                .iter()
                .filter(|layer| {
                    layer.parent_id.is_none()
                        && layer.visible
                        && layer.kind != LayerKind::Reference
                        && layer.clipping_mask != Some(true)
                })
                .collect();
            let labels = unique_labels(layers.iter().map(|layer| layer.name.as_str()), &[]);
            layers
                .into_iter()
                .zip(labels)
                .map(|(layer, label)| Selection {
                    layer: Some(&layer.id),
                    slot: None,
                    suffix: Some(label),
                    tag: None,
                    first,
                    last,
                })
                .collect()
        }
        LayerSplit::ByTag => {
            let selections: Vec<_> = manifest
                .tags
                .iter()
                .enumerate()
                .filter_map(|(i, tag)| {
                    let start = first.max(tag.from);
                    let end = last.min(tag.to);
                    (start <= end).then(|| Selection {
                        layer: None,
                        slot: None,
                        suffix: Some(tag_labels[i].clone()),
                        tag: Some(i),
                        first: start,
                        last: end,
                    })
                })
                .collect();
            if selections.is_empty() {
                vec![Selection {
                    layer: None,
                    slot: None,
                    suffix: None,
                    tag: None,
                    first,
                    last,
                }]
            } else {
                selections
            }
        }
        LayerSplit::Merged => vec![Selection {
            layer: None,
            slot: None,
            suffix: None,
            tag: None,
            first,
            last,
        }],
        LayerSplit::BySlotItem => parts
            .iter()
            .map(|part| Selection {
                layer: Some(&part.layer.id),
                slot: part.slot.map(|slot| slot.id.as_str()),
                suffix: Some(part.label.clone()),
                tag: None,
                first,
                last,
            })
            .collect(),
    }
}

fn profile_selections<'a>(
    manifest: &'a ProjectManifest,
    profile: &ExportProfile,
    range: (usize, usize),
    tag_labels: &[String],
    parts: &[paperdoll::Part<'a>],
) -> Vec<Selection<'a>> {
    let mut selected = selections(
        manifest,
        profile.packing_options.layer_split,
        range,
        tag_labels,
        parts,
    );
    if native_map(profile.target) {
        selected.retain(|selection| {
            manifest.layers.iter().any(|layer| {
                layer.kind == LayerKind::Tilemap
                    && selection
                        .layer
                        .is_none_or(|root| crate::exporters::under_layer(manifest, layer, root))
            })
        });
    }
    selected
}

fn variants<'a>(
    manifest: &'a ProjectManifest,
    options: &'a ExportOptions,
) -> Result<Vec<(Option<&'a str>, Option<String>)>, String> {
    if let Some(id) = &options.variant_id {
        if options.palette_mode != PaletteMode::Diffuse {
            return Err(
                "Select a variant with diffuse mode, or choose variants or LUT mode.".into(),
            );
        }
        if !manifest
            .palette_variants
            .iter()
            .any(|variant| &variant.id == id)
        {
            return Err(format!("Palette variant {id:?} does not exist."));
        }
        return Ok(vec![(Some(id), None)]);
    }
    let mut exports = vec![(None, None)];
    if options.palette_mode == PaletteMode::Variants {
        let labels = unique_labels(
            manifest
                .palette_variants
                .iter()
                .map(|variant| variant.name.as_str()),
            &[],
        );
        exports.extend(
            manifest
                .palette_variants
                .iter()
                .zip(labels)
                .map(|(variant, label)| (Some(variant.id.as_str()), Some(label))),
        );
    }
    Ok(exports)
}

fn profile_location(
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    path: Option<&Path>,
) -> Result<(PathBuf, String), String> {
    let directory = resolve_directory(&profile.output_dir, path)?;
    let base = if profile.base_name.is_empty() {
        let name = path
            .and_then(Path::file_stem)
            .and_then(|name| name.to_str())
            .unwrap_or(&manifest.name);
        safe_component(name, "pixelpen")
    } else {
        profile.base_name.clone()
    };
    validate_component(&base)?;
    Ok((directory, base))
}

pub(crate) fn expected_files<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    path: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    let manifest = &project.manifest;
    let (directory, base) = profile_location(manifest, profile, path)?;
    let labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)?
    } else {
        Vec::new()
    };
    let selections = profile_selections(
        manifest,
        profile,
        (0, manifest.frames.len() - 1),
        &labels,
        &parts,
    );
    if selections.is_empty() {
        return Err("导出预设没有可用图层。".into());
    }
    let maps = manifest.effective_material_maps();
    let map_suffixes = [
        ("n", maps.normal_enabled),
        ("e", maps.emission_enabled),
        ("s", maps.specular_enabled),
    ];
    let mut names = Vec::new();
    for selection in selections {
        let stem = append_suffix(&base, selection.suffix.as_deref());
        let mut sheet = |stem: &str| {
            names.push(format!("{stem}.png"));
            for (suffix, enabled) in map_suffixes {
                if enabled {
                    names.push(format!("{stem}_{suffix}.png"));
                }
            }
        };
        match profile.target {
            ExportTarget::Gif => names.push(format!("{stem}.gif")),
            ExportTarget::Apng => names.push(format!("{stem}.apng")),
            ExportTarget::Webp => names.push(format!("{stem}.webp")),
            ExportTarget::PngSequence => {
                let stem = if selection.tag.is_some() {
                    &base
                } else {
                    &stem
                };
                for index in selection.first..=selection.last {
                    for tag in sequence_tags(manifest, index, selection.tag, &labels) {
                        let name = media::sequence_name(stem, tag, index + 1);
                        sheet(name.strip_suffix(".png").unwrap());
                    }
                }
            }
            target if native_map(target) => {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let map = MapExport::new(project, profile, &stem, frame, selection.layer)?;
                names.extend(map.files().map(str::to_owned));
            }
            target => {
                sheet(&stem);
                let descriptors: &[&str] = match target {
                    ExportTarget::GodotSpriteframes => &[".tres", ".meta.json"],
                    ExportTarget::GodotTileset => &["_tileset.tres"],
                    ExportTarget::Unity2d => &[".pixelpen.json"],
                    ExportTarget::UnrealPaper2d => &[".ue_anim.json", ".paper2dsprites"],
                    ExportTarget::AsepriteJson => &[".json"],
                    ExportTarget::TiledTsx => &[".tsx"],
                    _ => &[],
                };
                names.extend(descriptors.iter().map(|suffix| format!("{stem}{suffix}")));
            }
        }
    }
    if split == LayerSplit::BySlotItem {
        names.push(format!("{base}.paperdoll.json"));
    }
    names
        .into_iter()
        .map(|name| {
            validate_component(&name)?;
            Ok(directory.join(name))
        })
        .collect()
}

pub(crate) fn files_fresh(files: &[PathBuf], source_time: SystemTime) -> bool {
    !files.is_empty()
        && files.iter().all(|path| {
            fs::metadata(path).is_ok_and(|metadata| {
                metadata.is_file() && metadata.modified().is_ok_and(|time| time >= source_time)
            })
        })
}

/// Cache the source-dependent output plan. Recheck output timestamps on every scan.
pub(crate) fn workspace_profile_outputs<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
) -> Vec<(WorkspaceProfile, Vec<PathBuf>)> {
    project
        .manifest
        .export_profiles
        .iter()
        .map(|profile| {
            let files = expected_files(project, profile, Some(path)).unwrap_or_default();
            let summary = WorkspaceProfile {
                id: profile.id.clone(),
                name: profile.name.clone(),
                target: profile.target,
                auto_sync_on_save: profile.auto_sync_on_save,
                fresh: false,
                output_dir: resolve_directory(&profile.output_dir, Some(path))
                    .map(|dir| dir.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| profile.output_dir.clone()),
                file_count: files.len(),
                // The drawer can check descriptors and companion maps cheaply.
                // Large sequences stay bounded here and are checked in full on submit.
                output_files: files.iter().take(32)
                    .filter_map(|file| file.file_name())
                    .map(|name| name.to_string_lossy().into_owned())
                    .collect(),
                first_file: files
                    .first()
                    .and_then(|file| file.file_name())
                    .map(|name| name.to_string_lossy().into_owned()),
            };
            (summary, files)
        })
        .collect()
}

pub fn workspace_sync_status<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
    modified_at: SystemTime,
) -> WorkspaceSyncStatus {
    let profiles = &project.manifest.export_profiles;
    if profiles.is_empty() {
        return WorkspaceSyncStatus::Unconfigured;
    }
    let mut claims = OutputClaims::default();
    for profile in profiles {
        let files = expected_files(project, profile, Some(path));
        if !files.as_ref().is_ok_and(|paths| files_fresh(paths, modified_at)) {
            return WorkspaceSyncStatus::Stale;
        }
        claims.register(Some(path), profile, files);
        if !claims.errors.is_empty() {
            return WorkspaceSyncStatus::Stale;
        }
    }
    WorkspaceSyncStatus::Synced
}

pub(crate) fn max_atlas_memory<P: AsRef<[u8]>>(project: &Project<P>) -> Result<u64, String> {
    use crate::schema::{EngineOptions, PackingLayout, PackingOptions};

    let default = ExportProfile {
        id: "lint".into(),
        name: "默认图集".into(),
        target: ExportTarget::PngSheet,
        output_dir: ".".into(),
        base_name: String::new(),
        packing_options: PackingOptions {
            layout: PackingLayout::Packed,
            pot: false,
            square: None,
            columns: None,
            trim: true,
            padding: 1,
            extrude: 0,
            dedup: true,
            layer_split: LayerSplit::Merged,
            scale: 1,
        },
        engine_options: EngineOptions::default(),
        auto_sync_on_save: false,
    };
    let manifest = &project.manifest;
    let profiles: Vec<_> = manifest
        .export_profiles
        .iter()
        .filter(|profile| {
            !animated_media(profile.target) && profile.target != ExportTarget::PngSequence
        })
        .collect();
    let profiles = if profiles.is_empty() {
        vec![&default]
    } else {
        profiles
    };
    let labels = tag_labels(manifest);
    let mut max = 0;
    for profile in profiles {
        let parts = if profile.packing_options.layer_split == LayerSplit::BySlotItem {
            paperdoll::parts(manifest)?
        } else {
            Vec::new()
        };
        for selection in profile_selections(
            manifest,
            profile,
            (0, manifest.frames.len() - 1),
            &labels,
            &parts,
        ) {
            if native_map(profile.target) {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let map = MapExport::new(project, profile, "lint", frame, selection.layer)?;
                max = max.max(map.texture_memory(&profile.packing_options)?);
                continue;
            }
            let renderer = match (selection.slot, selection.layer) {
                (Some(slot), Some(item)) => FrameRenderer::slot_item(project, slot, item, None),
                _ => FrameRenderer::new(project, selection.layer, None),
            };
            if matches!(
                profile.target,
                ExportTarget::TiledTsx | ExportTarget::GodotTileset
            ) {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let (image, materials) = renderer.frame(frame)?;
                let grid = &manifest.tile_config;
                if grid.grid_w == 0 || grid.grid_h == 0 {
                    return Err("瓦片网格尺寸无效。".into());
                }
                let topology = tiled::TileTopology::new(
                    grid.auto_tile_mode,
                    manifest.width / grid.grid_w,
                    manifest.height / grid.grid_h,
                )?;
                let sheet = atlas::pack_tile_materials(
                    &image,
                    materials.named(),
                    Size {
                        w: grid.grid_w,
                        h: grid.grid_h,
                    },
                    topology.count,
                    &profile.packing_options,
                )?;
                let channels = 1 + sheet
                    .named_materials()
                    .iter()
                    .filter(|(_, image)| image.is_some())
                    .count() as u64;
                max = max.max(
                    u64::from(sheet.sheet.width()) * u64::from(sheet.sheet.height()) * 4 * channels,
                );
                continue;
            }
            let mut builder = AtlasBuilder::new(&profile.packing_options)?;
            for index in selection.first..=selection.last {
                let (diffuse, materials) = renderer.frame(index)?;
                builder.push_materials(index, diffuse, materials)?;
            }
            max = max.max(builder.memory_bytes()?);
        }
    }
    Ok(max)
}

pub fn sync_workspace(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
) -> Result<BatchSyncReport, String> {
    sync_workspace_jobs(root_dir, changed_only, all_profiles, None)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChoice {
    path: PathBuf,
    modified_at_ms: u64,
    profile_ids: HashSet<String>,
    /// Selected fresh profiles reserve paths, without allowing new writes if
    /// a file disappears between reviewing the plan and submitting it.
    #[serde(default)]
    check_only_ids: HashSet<String>,
}

fn unique_profile_ids(profiles: &[ExportProfile]) -> Result<HashSet<&str>, String> {
    let mut ids = HashSet::new();
    for profile in profiles {
        if profile.id.trim().is_empty() || !ids.insert(profile.id.as_str()) {
            return Err("预设 ID 为空或重复，请修正后重试。 / Missing or duplicate profile IDs.".into());
        }
    }
    Ok(ids)
}

fn sync_workspace_jobs(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
    choices: Option<Vec<SyncChoice>>,
) -> Result<BatchSyncReport, String> {
    use BatchSyncStatus::{Failed, Skipped, Synced};
    // Only a directory scan can supply input paths. An empty explicit list must never mean "all".
    let mut selection = choices.map(|list| {
        list.into_iter()
            .map(|item| (item.path.clone(), item))
            .collect::<BTreeMap<_, _>>()
    });
    struct Job {
        index: usize,
        id: String,
        owner: usize,
        skip: bool,
    }
    let mut entries = Vec::new();
    let mut pending = Vec::new();
    let mut claims = OutputClaims::default();
    let mut missing_guard = false;
    for asset in crate::workspace_scan::asset_paths(root_dir)? {
        if asset.kind != WorkspaceAssetKind::Pxp {
            continue;
        }
        let path = asset.path;
        let choice = if let Some(selected) = &mut selection {
            let Some(choice) = selected.remove(&path) else {
                continue;
            };
            Some(choice)
        } else {
            None
        };
        let mut entry = BatchSyncEntry {
            path: path.to_string_lossy().into_owned(),
            status: Skipped,
            files: Vec::new(),
            failed_profile_ids: Vec::new(),
            error: None,
        };
        let protects_outputs = choice.as_ref().is_some_and(|item| !item.check_only_ids.is_empty());
        // A long-running job can outlive the original directory listing.
        if choice.as_ref().is_some_and(|item| {
            fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .map(|time| {
                    time != asset.modified
                        || time
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64
                            != item.modified_at_ms
                })
                .unwrap_or(true)
        }) {
            entry.status = Failed;
            entry.error =
                Some("Project changed after scan. Refresh and review before syncing.".into());
            missing_guard |= protects_outputs;
            entries.push(entry);
            continue;
        }
        // Keep only names and indexes between passes. Holding every decoded
        // document until the folder-wide preflight completes is unbounded.
        let observed = disk_version(&path).and_then(|version| {
            if fs::metadata(&path)?.modified()? != asset.modified {
                return Err("Project changed after scan. Refresh and review before syncing.".into());
            }
            let project = open_project(&path)?;
            if let Some(item) = &choice {
                let ids = unique_profile_ids(&project.manifest.export_profiles)?;
                if !item.profile_ids.is_disjoint(&item.check_only_ids)
                    || item.profile_ids.iter().chain(&item.check_only_ids).any(|id| !ids.contains(id.as_str()))
                {
                    return Err("预设选择已变化，请重新预览。 / Profile selection changed. Review again.".into());
                }
            }
            if disk_version(&path)? != version {
                return Err("工程在读取时已变化，请刷新。".into());
            }
            Ok((project, version))
        });
        let (project, version) = match observed {
            Ok(pair) => pair,
            Err(error) => {
                missing_guard |= protects_outputs;
                entry.status = Failed;
                entry.error = Some(error.to_string());
                entries.push(entry);
                continue;
            }
        };
        let mut jobs = Vec::new();
        for (index, profile) in project.manifest.export_profiles.iter().enumerate() {
            let check_only = match &choice {
                Some(item) if item.profile_ids.contains(&profile.id) => false,
                Some(item) if item.check_only_ids.contains(&profile.id) => true,
                Some(_) => continue,
                None if all_profiles || profile.auto_sync_on_save => false,
                None => continue,
            };
            let paths = expected_files(&project, profile, Some(&path));
            let skip = check_only || (changed_only && paths.as_ref()
                .is_ok_and(|files| files_fresh(files, asset.modified)));
            let keyed = paths.and_then(keyed_outputs);
            missing_guard |= check_only && keyed.is_err();
            let owner = claims.register_keyed(Some(&path), profile, keyed);
            jobs.push(Job { index, id: profile.id.clone(), owner, skip });
        }
        if !jobs.is_empty() {
            pending.push((entries.len(), path, version, jobs));
        }
        entries.push(entry);
    }

    missing_guard |= selection.as_ref().is_some_and(|items| items.values().any(|item| !item.check_only_ids.is_empty()));
    for (row, path, version, jobs) in pending {
        let entry = &mut entries[row];
        let mut errors = Vec::new();
        let mut ready = Vec::new();
        for job in jobs {
            if let Some(error) = claims.errors.remove(&job.owner) {
                entry.failed_profile_ids.push(job.id);
                if !errors.contains(&error) { errors.push(error); }
            } else if !job.skip {
                ready.push(job);
            }
        }
        if missing_guard && !ready.is_empty() {
            entry.failed_profile_ids.extend(ready.drain(..).map(|job| job.id));
            errors.push("无法核对其他工程的输出，请重新预览。 / Cannot verify protected outputs. Review again.".into());
        }
        if !ready.is_empty() {
            let _guard = EXPORT_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let current = open_project(&path).and_then(|project| {
                if disk_version(&path)? != version {
                    return Err("Project changed after preflight. Refresh and review before syncing.".into());
                }
                Ok(project)
            });
            match current {
                Ok(project) => for job in ready {
                    let Some(profile) = project.manifest.export_profiles.get(job.index).filter(|p| p.id == job.id) else {
                        entry.failed_profile_ids.push(job.id);
                        errors.push("工程预设已变化，请刷新。".into());
                        continue;
                    };
                    let result = execute_profile(&project, profile, Some(&path),
                        &ExportOptions::default(), ExportMode::Sync);
                    entry.status = Synced;
                    entry.files.extend(result.files);
                    if let Some(error) = result.error {
                        entry.failed_profile_ids.push(job.id);
                        errors.push(format!("{} · {error}", result.profile_name));
                    }
                },
                Err(err) => {
                    entry.failed_profile_ids.extend(ready.into_iter().map(|job| job.id));
                    errors.push(err.to_string());
                }
            }
        }
        if !errors.is_empty() {
            entry.status = Failed;
            entry.error = Some(errors.join("\n"));
        }
    }
    if let Some(missing) = selection {
        for (path, _) in missing {
            entries.push(BatchSyncEntry {
                path: path.to_string_lossy().into_owned(),
                status: Failed,
                files: Vec::new(),
                failed_profile_ids: Vec::new(),
                error: Some(
                    "Project missing from this folder. Refresh and review before syncing.".into(),
                ),
            });
        }
    }
    Ok(BatchSyncReport { entries })
}

#[tauri::command]
pub async fn batch_sync_workspace(
    root_dir: PathBuf,
    changed_only: bool,
    choices: Option<Vec<SyncChoice>>,
) -> Result<BatchSyncReport, String> {
    run_file(move || {
        Ok(sync_workspace_jobs(
            &root_dir,
            changed_only,
            false,
            choices,
        )?)
    })
    .await
}

/// Walk to the nearest existing ancestor without creating directories.
/// Don't allow a dangling link, or a missing component followed by '..' that
/// can resolve to an existing target only *after* create_dir_all on Unix.
pub(crate) fn validate_output_directory(directory: &Path) -> Result<(), String> {
    for parent in directory.ancestors() {
        match fs::metadata(parent) {
            Ok(info) if info.is_dir() => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound
                && !parent.ends_with("..")
                && matches!(fs::symlink_metadata(parent), Err(e) if e.kind() == io::ErrorKind::NotFound) => {}
            _ => return Err(format!("无法访问输出目录：{}", parent.display())),
        }
    }
    Err(format!("无法解析输出目录：{}", directory.display()))
}

fn resolve_directory(value: &str, project_path: Option<&Path>) -> Result<PathBuf, String> {
    let directory = Path::new(value);
    if value.trim().is_empty() {
        return Err("An output directory is required.".into());
    }
    if directory.is_absolute() {
        return Ok(directory.into());
    }
    if directory.has_root()
        || matches!(
            directory.components().next(),
            Some(std::path::Component::Prefix(_))
        )
    {
        return Err(
            "Use an absolute output directory or a path relative to the saved project.".into(),
        );
    }
    let project_path = project_path
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or("A relative output directory requires a saved project path.")?;
    let parent = project_path
        .parent()
        .ok_or("The project path has no parent directory.")?;
    std::path::absolute(parent.join(directory)).map_err(|error| error.to_string())
}

fn append_suffix(base: &str, suffix: Option<&str>) -> String {
    suffix.map_or_else(|| base.into(), |suffix| format!("{base}_{suffix}"))
}

pub(crate) fn unique_labels<'a>(
    names: impl IntoIterator<Item = &'a str>,
    reserved: &[&str],
) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut used: HashSet<String> = reserved.iter().map(|label| label.to_lowercase()).collect();
    names
        .into_iter()
        .map(|name| {
            let label = safe_component(name, "unnamed");
            let key = label.to_lowercase();
            let counter = counts.entry(key).or_default();
            loop {
                *counter += 1;
                let candidate = if *counter == 1 {
                    label.clone()
                } else {
                    format!("{label}_{counter}")
                };
                if used.insert(candidate.to_lowercase()) {
                    break candidate;
                }
            }
        })
        .collect()
}

fn invalid_filename_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\u{fffe}' | '\u{ffff}'
        )
}

fn safe_component(value: &str, fallback: &str) -> String {
    let name: String = value
        .chars()
        .map(|c| if invalid_filename_char(c) { '_' } else { c })
        .collect();
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        fallback.into()
    } else if windows_reserved(name) {
        format!("_{name}")
    } else {
        name.into()
    }
}

pub(crate) fn validate_component(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.encode_utf16().count() > 255
        || name.chars().any(invalid_filename_char)
        || windows_reserved(name)
    {
        return Err(format!("Invalid output filename or base name: {name:?}."));
    }
    Ok(())
}

fn windows_reserved(name: &str) -> bool {
    let prefix = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        prefix.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || prefix
        .strip_prefix("COM")
        .or_else(|| prefix.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

fn command_options(request: &Request<'_>) -> Result<ExportOptions, String> {
    let Some(header) = request.headers().get("x-pixelpen-export-options") else {
        return Ok(ExportOptions::default());
    };
    let bytes = STANDARD
        .decode(header.as_bytes())
        .map_err(|error| format!("Invalid export options: {error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid export options: {error}"))
}

/// The export dialog sends the same profile, path and one-off options in both
/// packets. Put the reviewed list in the packet instead of an HTTP header so
/// long sequences can be checked file by file.
#[derive(Deserialize)]
struct DialogExport {
    path: Option<PathBuf>,
    options: ExportOptions,
    approved: Option<Vec<PlannedOutput>>,
}

fn dialog_packet(bytes: &[u8]) -> FileResult<(Project<&[u8]>, DialogExport)> {
    let (project, payload) = decode_project_packet(bytes)?;
    if project.manifest.export_profiles.len() != 1 {
        return Err("A single-profile export packet must contain exactly one profile.".into());
    }
    let request = serde_json::from_str(&payload.ok_or("Missing export options.")?)?;
    Ok((project, request))
}

fn preview_packet(bytes: &[u8]) -> FileResult<Vec<PlannedOutput>> {
    let (project, request) = dialog_packet(bytes)?;
    let batch = prepare_batch(
        &project,
        &project.manifest.export_profiles[0],
        request.path.as_deref(),
        &request.options,
        ExportMode::Preview,
    )?;
    Ok(batch.outputs)
}

fn publish_packet(bytes: &[u8]) -> FileResult<ExportResult> {
    let (project, request) = dialog_packet(bytes)?;
    let approved = request.approved.ok_or("请先预览输出。")?;
    if approved.is_empty() || approved.iter().any(|file| file.conflict.is_some()) {
        return Err("请先解决输出文件冲突。".into());
    }
    let _guard = EXPORT_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    Ok(execute_profile(
        &project,
        &project.manifest.export_profiles[0],
        request.path.as_deref(),
        &request.options,
        ExportMode::Reviewed(approved),
    ))
}

#[tauri::command]
pub(crate) async fn preview_export_profile(request: Request<'_>) -> Result<Vec<PlannedOutput>, String> {
    let bytes = copy_request_body(request)?;
    run_file(move || preview_packet(&bytes)).await
}

#[tauri::command]
pub(crate) async fn publish_export_profile(request: Request<'_>) -> Result<ExportResult, String> {
    let bytes = copy_request_body(request)?;
    run_file(move || publish_packet(&bytes)).await
}

/// project = PXP1 pixel packet, profile = its sole exportProfiles entry,
/// project_path = packet destination. The profile is not written to the project.
#[tauri::command]
pub async fn run_export_profile(request: Request<'_>) -> Result<ExportResult, String> {
    let options = command_options(&request)?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        let [profile] = project.manifest.export_profiles.as_slice() else {
            return Err("A single-profile export packet must contain exactly one profile.".into());
        };
        Ok(run_profile(
            &project,
            profile,
            destination.as_deref().map(Path::new),
            &options,
        ))
    })
    .await
}

#[tauri::command]
pub async fn sync_all_profiles(request: Request<'_>) -> Result<Vec<ExportResult>, String> {
    let options = command_options(&request)?;
    let manual = request
        .headers()
        .get("x-pixelpen-all-profiles")
        .is_some_and(|value| value == "1");
    let retry = request
        .headers()
        .get("x-pixelpen-retry-index")
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or("Invalid retry index.")
        })
        .transpose()?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        if retry.is_some_and(|index| !manual || index >= project.manifest.export_profiles.len()) {
            return Err("Invalid retry target.".into());
        }
        if retry.is_some() {
            unique_profile_ids(&project.manifest.export_profiles)?;
        }
        let enabled = project
            .manifest
            .export_profiles
            .iter()
            .filter(|profile| manual || profile.auto_sync_on_save);
        Ok(run_profile_selection(
            &project,
            enabled,
            destination.as_deref().map(Path::new),
            &options,
            retry,
        ))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::project;
    use crate::project_io::{atomic_write, encode_project_packet};
    use crate::schema::{EngineOptions, PackingLayout, PackingOptions, PaletteVariant};
    use serde_json::json;

    fn profile(output: &str, target: ExportTarget) -> ExportProfile {
        ExportProfile {
            id: "local".into(),
            name: "Test profile".into(),
            target,
            output_dir: output.into(),
            base_name: "hero".into(),
            packing_options: PackingOptions {
                layout: PackingLayout::Packed,
                pot: false,
                square: None,
                columns: None,
                trim: true,
                padding: 1,
                extrude: 0,
                dedup: true,
                layer_split: LayerSplit::Merged,
                scale: 1,
            },
            engine_options: EngineOptions::default(),
            auto_sync_on_save: true,
        }
    }

    fn packet(
        doc: &Project,
        path: &Path,
        options: serde_json::Value,
        approved: Option<&[PlannedOutput]>,
    ) -> Vec<u8> {
        let request = json!({ "path": path, "options": options, "approved": approved });
        encode_project_packet(doc, Some(&request.to_string())).unwrap()
    }

    #[test]
    fn tileset_plan_uses_the_authored_grid_and_a_single_source_frame() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        doc.manifest.active_frame = 3;
        for target in [ExportTarget::GodotTileset, ExportTarget::TiledTsx] {
            let mut preset = profile("tiles", target);
            preset.packing_options.layout = PackingLayout::Grid;
            preset.packing_options.extrude = 1;
            preset.packing_options.columns = Some(1);
            doc.manifest.export_profiles = vec![preset];
            let plan = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
            assert_eq!(plan.len(), 2);
            assert_eq!(plan[0].size, Some([56, 56]));
            assert!(plan.iter().all(|output| (output.first_frame, output.last_frame) == (3, 3)));
            let explicit = preview_packet(&packet(&doc, &path, json!({"frame": 0}), None)).unwrap();
            assert_eq!(explicit[0].size, Some([56, 56]));
            assert_eq!((explicit[0].first_frame, explicit[0].last_frame), (0, 0));
            assert!(!root.path().join("tiles").exists());
        }
    }

    #[test]
    fn animation_tag_is_explicit_and_shared_by_preview_and_publication() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        doc.manifest.tags = vec![crate::schema::AnimationTag {
            id: "tag_jump".into(),
            name: "Jump".into(),
            from: 1,
            to: 4,
            direction: crate::schema::AnimationDirection::Reverse,
            r#loop: false,
            color: "#30d158".into(),
        }];
        let options = json!({"tagId":"tag_jump"});
        for target in [ExportTarget::Gif, ExportTarget::Apng, ExportTarget::Webp] {
            doc.manifest.export_profiles = vec![profile("clips", target)];
            let plan = preview_packet(&packet(&doc, &path, options.clone(), None)).unwrap();
            assert_eq!(plan.len(), 1);
            assert_eq!((plan[0].first_frame, plan[0].last_frame), (1, 4));
            assert!(!plan[0].path.exists());
            let result = publish_packet(&packet(&doc, &path, options.clone(), Some(&plan))).unwrap();
            assert!(result.success, "{:?}", result.error);
            assert!(plan[0].path.exists());
            let all = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
            assert_eq!((all[0].first_frame, all[0].last_frame), (0, 5));
        }
        for invalid in [json!({"tagId":"removed"}), json!({"frame":0,"tagId":"tag_jump"})] {
            assert!(preview_packet(&packet(&doc, &path, invalid, None)).is_err());
        }
        doc.manifest.export_profiles[0].packing_options.layer_split = LayerSplit::ByTag;
        assert!(preview_packet(&packet(&doc, &path, options.clone(), None)).is_err());
        doc.manifest.export_profiles = vec![profile("sprites", ExportTarget::PngSheet)];
        assert!(preview_packet(&packet(&doc, &path, options, None)).is_err());
    }

    #[test]
    fn preview_keeps_files_and_directory_unchanged_and_honors_current_frame() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("out", ExportTarget::PngSheet)];
        let dir = root.path().join("out");
        let png = dir.join("hero.png");
        fs::create_dir(&dir).unwrap();
        fs::write(&png, b"original image").unwrap();
        let modified = |p: &Path| fs::metadata(p).unwrap().modified().unwrap();
        let before = (modified(&dir), modified(&png));

        let all = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].size, Some([260, 45]));
        assert_eq!((all[0].first_frame, all[0].last_frame), (0, 5));
        let options = json!({ "frame": 2, "paletteMode": "diffuse" });
        let request = packet(&doc, &path, options.clone(), None);
        let current = preview_packet(&request).unwrap();
        assert_eq!(current.len(), 1);
        assert_eq!(current[0].path, png);
        assert_eq!(current[0].size, Some([48, 48]));
        assert_eq!((current[0].first_frame, current[0].last_frame), (2, 2));
        assert!(current[0].version.is_some() && current[0].conflict.is_none());
        assert!(publish_packet(&request).is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(fs::read(&png).unwrap(), b"original image");
        assert_eq!(before, (modified(&dir), modified(&png)));

        let approved = packet(&doc, &path, options.clone(), Some(&current));
        fs::write(&png, b"changed after approval").unwrap();
        assert!(!publish_packet(&approved).unwrap().success);
        assert_eq!(fs::read(&png).unwrap(), b"changed after approval");
        let updated = preview_packet(&request).unwrap();
        let result = publish_packet(&packet(&doc, &path, options, Some(&updated))).unwrap();
        assert!(result.success, "{result:?}");
        assert_eq!(result.files, [png.display().to_string()]);
        assert_eq!(image::image_dimensions(&png).unwrap(), (48, 48));
    }

    #[test]
    fn preview_lists_every_file_and_image_size_for_each_export_target() {
        use ExportTarget::*;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        for target in [PngSheet, PngSequence, Gif, Apng, Webp, GodotSpriteframes, GodotTileset,
            Unity2d, UnrealPaper2d, AsepriteJson, TiledTsx, TiledTmx, GodotTilemap, LdtkJson]
        {
            let mut doc = if native_map(target) {
                open_project(&Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/harbor.pxp")).unwrap()
            } else {
                project()
            };
            let folder = format!("{target:?}/new");
            let mut preset = profile(&folder, target);
            preset.packing_options.scale = 2;
            doc.manifest.export_profiles = vec![preset];
            let options = json!({ "asepriteFormat": "array" });
            let files = preview_packet(&packet(&doc, &path, options.clone(), None)).unwrap();
            assert!(!files.is_empty());
            let predicted = expected_files(&doc, &doc.manifest.export_profiles[0], Some(&path)).unwrap();
            assert_eq!(predicted.into_iter().collect::<HashSet<_>>(),
                files.iter().map(|file| file.path.clone()).collect::<HashSet<_>>(), "{target:?}");
            assert!(!root.path().join(format!("{target:?}")).exists());
            assert!(files.iter().all(|f| f.version.is_none() && f.conflict.is_none()));
            let result = publish_packet(&packet(&doc, &path, options, Some(&files))).unwrap();
            assert!(result.success, "{target:?}: {result:?}");
            assert_eq!(result.files.len(), fs::read_dir(root.path().join(&folder)).unwrap().count());
            assert_eq!(result.files, files.iter().map(|f| f.path.display().to_string()).collect::<Vec<_>>());
            for file in files {
                let size = match file.path.extension().unwrap().to_str().unwrap() {
                    "gif" => {
                        let decoder = gif::DecodeOptions::new().read_info(File::open(&file.path).unwrap()).unwrap();
                        Some([u32::from(decoder.width()), u32::from(decoder.height())])
                    }
                    "png" | "apng" | "webp" => {
                        let (w, h) = image::ImageReader::new(io::Cursor::new(fs::read(&file.path).unwrap()))
                            .with_guessed_format().unwrap().into_dimensions().unwrap();
                        Some([w, h])
                    }
                    _ => None,
                };
                assert_eq!(file.size, size, "{}", file.path.display());
            }
        }
    }

    #[test]
    fn current_frame_sequence_includes_materials_and_a_separate_unscaled_lut() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        for buffer in doc.cel_store.values_mut() {
            buffer.fill(0);
        }
        let mut preset = profile("out", ExportTarget::PngSequence);
        preset.packing_options.scale = 3;
        doc.manifest.export_profiles = vec![preset];
        doc.manifest.set_material_maps(crate::schema::MaterialMapsData {
            normal_enabled: true,
            emission_enabled: true,
            specular_enabled: true,
            ..Default::default()
        });
        let options = json!({ "paletteMode": "lut", "frame": 3 });
        let files = preview_packet(&packet(&doc, &path, options.clone(), None)).unwrap();
        assert!(!root.path().join("out").exists());
        assert_eq!(files.len(), 5);
        for file in &files[..4] {
            assert_eq!(file.size, Some([144, 144]));
            assert_eq!((file.first_frame, file.last_frame), (3, 3));
            assert!(file.path.file_name().unwrap().to_string_lossy().contains("default_04"));
        }
        assert_eq!(files[4].size, Some([doc.manifest.palette.len() as u32, 1]));
        assert!(files[4].path.ends_with("hero_lut.png"));
        let result = publish_packet(&packet(&doc, &path, options, Some(&files))).unwrap();
        assert!(result.success, "{result:?}");
        for file in files {
            let (w, h) = image::image_dimensions(&file.path).unwrap();
            assert_eq!(file.size, Some([w, h]));
        }
    }

    #[test]
    fn preview_surfaces_directory_and_duplicate_variant_conflicts() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        let mut preset = profile("out", ExportTarget::PngSheet);
        preset.packing_options.layer_split = LayerSplit::ByTopLevelLayer;
        doc.manifest.export_profiles = vec![preset];
        doc.manifest.layers[0].name = "coat".into();
        doc.manifest.layers[1].name = "red_coat".into();
        doc.manifest.palette_variants.push(PaletteVariant {
            id: "red".into(), name: "red".into(), colors: doc.manifest.palette.clone(),
        });
        let dir = root.path().join("out");
        fs::create_dir_all(dir.join("hero_coat.png")).unwrap();
        let options = json!({ "paletteMode": "variants", "frame": 0 });
        let files = preview_packet(&packet(&doc, &path, options.clone(), None)).unwrap();
        assert!(files.iter().any(|f| f.conflict == Some(OutputConflict::NotFile)));
        assert_eq!(files.iter().filter(|f| f.conflict == Some(OutputConflict::Duplicate)).count(), 2);
        assert!(publish_packet(&packet(&doc, &path, options, Some(&files))).is_err());
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn a_new_destination_after_staging_is_never_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let doc = project();
        let preset = profile(root.path().to_str().unwrap(), ExportTarget::GodotSpriteframes);
        let options = ExportOptions::default();
        let review = prepare_batch(&doc, &preset, None, &options, ExportMode::Preview).unwrap();
        let batch = prepare_batch(&doc, &preset, None, &options, ExportMode::Reviewed(review.outputs)).unwrap();
        let descriptor = root.path().join("hero.tres");
        fs::write(&descriptor, b"created elsewhere").unwrap();
        let mut files = vec![];
        assert!(batch.publish(&mut files).is_err());
        assert!(files.is_empty());
        assert_eq!(fs::read(&descriptor).unwrap(), b"created elsewhere");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn an_unpublishable_descriptor_keeps_the_previous_image_and_reports_failure() {
        let temp = tempfile::tempdir().unwrap();
        let project_path = temp.path().join("project.pxp");
        let output = temp.path().join("game/sprites");
        fs::create_dir_all(output.join("hero.tres")).unwrap();
        let png = output.join("hero.png");
        atomic_write(&png, |file| {
            file.write_all(b"earlier version")?;
            Ok(())
        })
        .unwrap();
        let project = project();
        let preset = profile("game/sprites", ExportTarget::GodotSpriteframes);
        let result = run_profile(
            &project,
            &preset,
            Some(&project_path),
            &ExportOptions::default(),
        );
        assert!(!result.success);
        assert!(result.files.is_empty());
        assert!(result.error.as_deref().unwrap().contains("hero.tres"));
        assert_eq!(fs::read(&png).unwrap(), b"earlier version");
        assert_eq!(fs::read_dir(&output).unwrap().count(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_descriptor_rolls_back_already_published_files() {
        use std::os::windows::fs::OpenOptionsExt;
        let output = tempfile::tempdir().unwrap();
        let png = output.path().join("hero.png");
        let descriptor = output.path().join("hero.tres");
        for path in [&png, &descriptor] {
            atomic_write(path, |file| {
                file.write_all(b"previous asset")?;
                Ok(())
            })
            .unwrap();
        }
        // Allow readers, but withhold FILE_SHARE_DELETE so atomic replacement fails.
        let guard = File::options()
            .read(true)
            .share_mode(1)
            .open(&descriptor)
            .unwrap();
        let preset = profile(
            output.path().to_str().unwrap(),
            ExportTarget::GodotSpriteframes,
        );
        let result = run_profile(&project(), &preset, None, &ExportOptions::default());
        assert!(!result.success);
        assert!(result
            .error
            .as_deref()
            .unwrap()
            .contains("Could not publish"));
        assert!(result.files.is_empty());
        assert_eq!(fs::read(&png).unwrap(), b"previous asset");
        assert_eq!(fs::read(&descriptor).unwrap(), b"previous asset");
        assert_eq!(fs::read_dir(output.path()).unwrap().count(), 2);
        drop(guard);
    }

    #[test]
    fn one_failed_profile_does_not_prevent_a_later_profile_from_publishing() {
        let temp = tempfile::tempdir().unwrap();
        let project_path = temp.path().join("project.pxp");
        let project = project();
        let invalid = profile("", ExportTarget::GodotSpriteframes);
        let valid = profile("assets/sprites", ExportTarget::PngSheet);
        let result = run_profiles(
            &project,
            [&invalid, &valid],
            Some(&project_path),
            &ExportOptions {
                frame: Some(0),
                ..Default::default()
            },
        );
        assert_eq!(result.len(), 2);
        assert!(!result[0].success);
        assert!(result[1].success);
        assert_eq!(result[1].files.len(), 1);
        let png = image::open(temp.path().join("assets/sprites/hero.png")).unwrap();
        assert_eq!((png.width(), png.height()), (48, 48));
    }

    #[test]
    fn file_protection_profiles_block_companions_and_keep_unrelated_exports() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("character.pxp");
        let mut doc = project();
        doc.manifest.set_material_maps(crate::schema::MaterialMapsData {
            normal_enabled: true, ..Default::default()
        });
        let mut other = profile("build/./", ExportTarget::PngSheet);
        other.id = "other".into();
        other.base_name = "hero_n".into();
        let mut unique = profile("build", ExportTarget::PngSheet);
        unique.id = "unique".into();
        unique.base_name = "independent".into();
        doc.manifest.export_profiles = vec![profile("build", ExportTarget::GodotSpriteframes), other, unique];
        crate::project_io::write_project(&path, &doc).unwrap();
        let retried = run_profile_selection(
            &doc, &doc.manifest.export_profiles, Some(&path), &ExportOptions::default(), Some(0),
        );
        assert_eq!(retried.len(), 1);
        assert!(!retried[0].success);
        assert!(!temp.path().join("build/hero_n.png").exists());
        assert!(!temp.path().join("build/independent.png").exists());
        let outputs = run_profiles(&doc, &doc.manifest.export_profiles, Some(&path), &ExportOptions::default());
        assert_eq!(outputs.iter().map(|r| r.success).collect::<Vec<_>>(), [false, false, true]);
        for result in &outputs[..2] {
            let error = result.error.as_deref().unwrap();
            assert!(error.contains("hero_n.png") && error.contains("local") && error.contains("other"), "{error}");
            assert!(result.files.is_empty());
        }
        let dir = temp.path().join("build");
        assert!(dir.join("independent.png").exists());
        assert!(dir.join("independent_n.png").exists());
        assert!(!dir.join("hero.tres").exists());
        assert!(!dir.join("hero.png").exists());
        assert!(!dir.join("hero_n.png").exists());

        let response = crate::mcp::handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 1, "method":"tools/call",
            "params": {"name":"pixelpen_export", "arguments":{"path":path, "allProfiles":true}}
        })).unwrap();
        assert_eq!(response["result"]["isError"], true);
        let mut stdout = Vec::new();
        let code = crate::cli::run(["--cli".into(), "export".into(), path.into_os_string(), "--all-profiles".into()],
            &mut stdout, &mut Vec::new());
        assert_eq!(code, 1);
        assert!(String::from_utf8(stdout).unwrap().contains("hero_n.png"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    }

    #[test]
    fn file_protection_workspace_conflicts_precede_freshness_and_never_touch_old_assets() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("out", ExportTarget::PngSheet)];
        let a = root.join("a.pxp");
        let b = root.join("b.pxp");
        let c = root.join("c.pxp");
        crate::project_io::write_project(&a, &doc).unwrap();
        doc.manifest.export_profiles[0].packing_options.scale = 2;
        doc.manifest.export_profiles[0].output_dir = root.join("out").display().to_string();
        crate::project_io::write_project(&b, &doc).unwrap();
        doc.manifest.export_profiles[0].base_name = "safe".into();
        crate::project_io::write_project(&c, &doc).unwrap();
        let shared = root.join("out/hero.png");
        let independent = root.join("out/safe.png");
        for changed_only in [true, false, true] {
            let report = sync_workspace(root, changed_only, false).unwrap();
            assert_eq!(report.entries.len(), 3);
            for item in &report.entries[..2] {
                assert_eq!(item.status, BatchSyncStatus::Failed, "{item:?}");
                let reason = item.error.as_deref().unwrap();
                assert!(reason.contains("a.pxp") && reason.contains("b.pxp") && reason.contains("hero.png"));
                assert!(item.files.is_empty());
            }
            assert_ne!(report.entries[2].status, BatchSyncStatus::Failed);
            assert!(independent.is_file());
            if shared.exists() {
                assert_eq!(fs::read(&shared).unwrap(), b"untouched");
            } else {
                fs::write(&shared, b"untouched").unwrap();
            }
        }
        let mut stdout = Vec::new();
        let code = crate::cli::run(["--cli".into(), "batch-export".into(), root.as_os_str().to_owned(), "--changed-only".into()],
            &mut stdout, &mut Vec::new());
        assert_eq!(code, 1);
        let result: serde_json::Value = serde_json::from_slice(&stdout).unwrap();
        assert_eq!(result["entries"][0]["status"], "failed");
        assert_eq!(result["entries"][1]["status"], "failed");
        assert_eq!(result["entries"][2]["status"], "skipped");
        let choice = |p: &Path, guard: bool| SyncChoice {
            path: p.to_owned(),
            modified_at_ms: crate::recovery::modified_ms(&fs::metadata(p).unwrap()).unwrap(),
            profile_ids: if guard { HashSet::new() } else { HashSet::from(["local".into()]) },
            check_only_ids: if guard { HashSet::from(["local".into()]) } else { HashSet::new() },
        };
        let choices = vec![choice(&a, false), choice(&b, true)];
        let reviewed = sync_workspace_jobs(root, true, false, Some(choices)).unwrap();
        assert!(reviewed.entries.iter().all(|entry| entry.status == BatchSyncStatus::Failed));
        assert_eq!(fs::read(&shared).unwrap(), b"untouched");
        fs::remove_file(&shared).unwrap();
        let reserved = sync_workspace_jobs(root, true, false, Some(vec![choice(&b, true)])).unwrap();
        assert_eq!(reserved.entries[0].status, BatchSyncStatus::Skipped);
        assert!(!shared.exists());
        let one = sync_workspace_jobs(root, true, false, Some(vec![choice(&a, false)])).unwrap();
        assert_eq!(one.entries[0].status, BatchSyncStatus::Synced);
        assert!(shared.exists());
    }

    #[test]
    fn file_protection_cross_project_descriptor_collision_is_not_a_fresh_sync() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut doc = project();
        let godot = profile("assets", ExportTarget::GodotSpriteframes);
        let mut json = profile("assets", ExportTarget::AsepriteJson);
        json.base_name = "hero.meta".into();
        json.id = "json".into();
        doc.manifest.export_profiles = vec![godot.clone()];
        let path = root.join("a.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        doc.manifest.export_profiles = vec![json.clone()];
        crate::project_io::write_project(&root.join("b.pxp"), &doc).unwrap();
        let report = sync_workspace(root, false, false).unwrap();
        assert!(report.entries.iter().all(|item| item.status == BatchSyncStatus::Failed
            && item.error.as_deref().unwrap().contains("hero.meta.json")));
        assert!(!root.join("assets").exists());
        doc.manifest.export_profiles = vec![godot, json];
        for profile in &doc.manifest.export_profiles {
            assert!(run_profile(&doc, profile, Some(&path), &ExportOptions::default()).success);
        }
        assert_eq!(workspace_sync_status(&doc, &path, SystemTime::UNIX_EPOCH), WorkspaceSyncStatus::Stale);
    }

    #[test]
    fn file_protection_lut_and_explicit_frame_are_checked_as_rendered() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("colors.pxp");
        let mut doc = project();
        for buffer in doc.cel_store.values_mut() { buffer.fill(0); }
        let left = profile("out", ExportTarget::PngSheet);
        let mut right = left.clone();
        right.base_name = "hero_lut".into();
        right.id = "lut".into();
        let options = ExportOptions { palette_mode: PaletteMode::Lut, frame: Some(0), ..Default::default() };
        let result = run_profiles(&doc, [&left, &right], Some(&path), &options);
        assert!(result.iter().all(|r| !r.success && r.error.as_deref().unwrap().contains("hero_lut.png")));
        assert!(!temp.path().join("out").exists());
    }

    #[test]
    fn file_protection_folder_macro_rejects_cross_project_claims_before_writing() {
        use crate::macro_runner::{folder_plan, FolderSource};
        use crate::schema::{MacroDef, MacroStep};
        use crate::project_io::write_project;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let a = root.join("A.pxp");
        let b = root.join("art/B.pxp");
        fs::create_dir(root.join("art")).unwrap();
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("out", ExportTarget::PngSheet)];
        write_project(&a, &doc).unwrap();
        doc.manifest.export_profiles[0].output_dir = "../out".into();
        doc.manifest.export_profiles[0].auto_sync_on_save = false;
        write_project(&b, &doc).unwrap();
        let original = [fs::read(&a).unwrap(), fs::read(&b).unwrap()];
        let source = |path: &Path| FolderSource { path: path.to_path_buf(), disk_version: disk_version(path).unwrap() };
        let both = || Some(vec![source(&a), source(&b)]);
        let mut action = MacroDef { name: "batch".into(), steps: vec![MacroStep::SyncAllProfiles] };
        for mixed in [false, true] {
            if mixed { action.steps.insert(0, MacroStep::AutoTrim { margin: 0 }); }
            let plan = folder_plan(root, &action, None).unwrap();
            assert_eq!(plan.len(), 2);
            assert!(plan.iter().all(|entry| entry.outputs.iter().any(|file| file.path.ends_with("hero.png"))));
            let failure = folder_plan(root, &action, both()).unwrap_err().to_string();
            assert!(failure.contains("Output conflict") && failure.contains("A.pxp") && failure.contains("B.pxp"));
            let one = folder_plan(root, &action, Some(vec![source(&a)])).unwrap();
            assert_eq!(one.len(), 1);
            assert_eq!(one[0].path, a);
            assert!(folder_plan(root, &action, Some(vec![])).unwrap().is_empty());
            assert_eq!([fs::read(&a).unwrap(), fs::read(&b).unwrap()], original);
            assert!(!root.join("out").exists());
        }
        // A later sync acquires a new normal map. A previous sync of the same
        // profile is intentional and must not conflict with itself.
        doc.manifest.export_profiles[0].base_name = "hero_n".into();
        write_project(&b, &doc).unwrap();
        action.steps = vec![MacroStep::SyncAllProfiles, MacroStep::GenerateNormals { bevel: 2 }];
        assert!(folder_plan(root, &action, both()).is_ok());
        action.steps.push(MacroStep::SyncAllProfiles);
        let failure = folder_plan(root, &action, both()).unwrap_err().to_string();
        assert!(failure.contains("hero_n.png"));
        assert!(folder_plan(root, &action, Some(vec![source(&a)])).is_ok());
        let stale = source(&a);
        write_project(&a, &doc).unwrap();
        assert!(folder_plan(root, &action, Some(vec![stale])).is_err());
        fs::remove_file(&b).unwrap();
        assert!(folder_plan(root, &action, Some(vec![source(&b)])).is_err());
        assert!(!root.join("out").exists());
    }

    #[test]
    fn failed_workspace_profile_ids_do_not_include_successful_siblings() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut doc = project();
        let mut blocked = profile("blocked", ExportTarget::PngSheet);
        blocked.id = "blocked".into();
        doc.manifest.export_profiles = vec![profile("ok", ExportTarget::PngSheet), blocked];
        let path = root.join("a.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        fs::write(root.join("blocked"), b"existing file").unwrap();
        let report = sync_workspace(root, false, true).unwrap();
        assert_eq!(report.entries[0].status, BatchSyncStatus::Failed);
        assert_eq!(report.entries[0].failed_profile_ids, vec!["blocked".to_owned()]);
        assert!(root.join("ok/hero.png").is_file());
    }

    #[test]
    fn selected_workspace_sync_only_writes_reviewed_projects_and_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut doc = project();
        let auto = profile("auto", ExportTarget::PngSheet);
        let mut manual = profile("manual", ExportTarget::PngSheet);
        manual.id = "manual".into();
        manual.name = "Manual".into();
        manual.auto_sync_on_save = false;
        doc.manifest.export_profiles = vec![auto, manual];
        let path = root.join("a.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        doc.manifest.export_profiles[1].output_dir = "other".into();
        crate::project_io::write_project(&root.join("b.pxp"), &doc).unwrap();
        let asset = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|item| item.name == "a.pxp")
            .unwrap();
        assert_eq!(asset.profiles.len(), 2);
        assert_eq!(asset.profiles[0].first_file.as_deref(), Some("hero.png"));
        assert!(!asset.profiles[1].auto_sync_on_save);
        let choose = || SyncChoice {
            path: path.clone(),
            modified_at_ms: asset.modified_at_ms,
            profile_ids: HashSet::from(["manual".into()]),
            check_only_ids: HashSet::new(),
        };
        let sync = |choices| {
            sync_workspace_jobs(root, true, false, Some(choices))
                .unwrap()
                .entries
        };
        assert!(sync(vec![]).is_empty());
        let entries = sync(vec![choose(), choose()]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].status, BatchSyncStatus::Synced);
        assert!(root.join("manual/hero.png").is_file());
        assert!(!root.join("auto").exists());
        assert!(!root.join("other").exists());
        assert_eq!(sync(vec![choose()])[0].status, BatchSyncStatus::Skipped);
        let updated = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|item| item.name == "a.pxp")
            .unwrap();
        assert!(!updated.profiles[0].fresh && updated.profiles[1].fresh);
    }

    #[test]
    fn selected_workspace_sync_rejects_changes_and_unscanned_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("export", ExportTarget::PngSheet)];
        let path = root.join("hero.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        let choice = |path| SyncChoice {
            path,
            modified_at_ms: 0,
            profile_ids: HashSet::from(["local".into()]),
            check_only_ids: HashSet::new(),
        };
        let inputs = vec![
            choice(path),
            choice(root.join("missing.pxp")),
            choice(root.join("../hidden.pxp")),
        ];
        let report = sync_workspace_jobs(root, false, true, Some(inputs)).unwrap();
        assert_eq!(report.entries.len(), 3);
        assert!(report
            .entries
            .iter()
            .all(|entry| entry.status == BatchSyncStatus::Failed));
        assert!(!root.join("export").exists());
    }

    #[test]
    fn workspace_skips_fresh_projects_and_detects_a_missing_companion() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut project = project();
        let path = root.join("hero.pxp");
        project.manifest.export_profiles = vec![profile("export", ExportTarget::GodotSpriteframes)];
        crate::project_io::write_project(&path, &project).unwrap();
        for skipped in [".git", "node_modules", "target"] {
            let folder = root.join(skipped);
            fs::create_dir(&folder).unwrap();
            crate::project_io::write_project(&folder.join("skipped.pxp"), &project).unwrap();
        }
        let first = sync_workspace(root, true, false).unwrap();
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.entries[0].status, BatchSyncStatus::Synced);
        let second = sync_workspace(root, true, false).unwrap();
        assert_eq!(second.entries[0].status, BatchSyncStatus::Skipped);
        let card = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|asset| asset.kind == WorkspaceAssetKind::Pxp)
            .unwrap();
        assert_eq!(card.sync_status, WorkspaceSyncStatus::Synced);
        assert!(card.thumbnail_png.unwrap().starts_with(b"\x89PNG"));
        fs::remove_file(root.join("export/hero.meta.json")).unwrap();
        assert_eq!(
            sync_workspace(root, true, false).unwrap().entries[0].status,
            BatchSyncStatus::Synced
        );
    }

    #[test]
    fn paperdoll_exports_hidden_slot_items_and_retains_presets() {
        use crate::schema::{GroupMode, Layer, OutfitPreset};

        let dir = tempfile::tempdir().unwrap();
        let mut project = project();
        let m = &mut project.manifest;
        let first = m.layers[0].id.clone();
        let second = m.layers[1].id.clone();
        let slot_id = "equipment".to_owned();
        for (idx, name) in ["Copper", "Silver"].into_iter().enumerate() {
            m.layers[idx].parent_id = Some(slot_id.clone());
            m.layers[idx].name = name.into();
            m.layers[idx].visible = idx == 0;
            m.layers[idx].opacity = 100;
        }
        m.layers.insert(
            0,
            Layer {
                id: slot_id.clone(),
                name: "Equipment".into(),
                kind: LayerKind::Group,
                visible: true,
                opacity: 100,
                group_mode: Some(GroupMode::Slot),
                ..Layer::default()
            },
        );
        m.outfit_presets.push(OutfitPreset {
            id: "silver".into(),
            name: "Silver".into(),
            active_items: [(slot_id, Some(second.clone()))].into(),
            variant_id: None,
        });
        let mut preset = profile(
            dir.path().to_str().unwrap(),
            ExportTarget::GodotSpriteframes,
        );
        preset.packing_options.layer_split = LayerSplit::BySlotItem;
        let preview = prepare_batch(&project, &preset, None, &ExportOptions::default(), ExportMode::Preview)
            .unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        let result = run_profile(&project, &preset, None, &ExportOptions::default());
        assert!(result.success, "{:?}", result.error);
        assert_eq!(result.files, preview.outputs.iter()
            .map(|file| file.path.display().to_string()).collect::<Vec<_>>());
        let meta: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("hero.paperdoll.json")).unwrap())
                .unwrap();
        let slot = &meta["slots"][0];
        assert_eq!(slot["activeItem"], first);
        assert_eq!(slot["items"][1]["id"], second);
        assert_eq!(
            meta["outfitPresets"][0]["activeItems"]["equipment"],
            slot["items"][1]["id"]
        );
        let file = slot["items"][1]["exports"][0]["files"][0].as_str().unwrap();
        let sheet = image::open(dir.path().join(file)).unwrap().into_rgba8();
        assert!(sheet.pixels().any(|pixel| pixel[3] != 0));
    }
}
