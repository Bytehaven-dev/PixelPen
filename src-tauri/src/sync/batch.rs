use std::collections::HashMap;
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tempfile::{NamedTempFile, TempPath};

use crate::exporters::{media, ExportOptions};
use crate::project_io::{disk_version, FileResult, Kind, error::io_kind};
use crate::schema::{ExportProfile, Project};

use super::output_guard::{case_sensitive, folded_name, has_other_links, output_identity, PublishedVersion, SourceFile};
use super::render::{prepare_batch, profile_location};
use super::verify::{DigestWriter, OutputWriter, Signatures};
use super::{
    directory_key, keyed_outputs, output_key, validate_component,
    cancelled_export_result_fields, validate_output_directory, ExportResult,
};

pub(super) enum ExportMode {
    Preview,
    // Render to a digest only, without creating a directory or staging files.
    Verify(Signatures),
    Reviewed(Review),
    Guarded(SourceFile),
    // Macro steps stage real files in order, but publish only after all steps
    // succeed. Pin the resolved parent as well as every destination version.
    Staged(PathBuf, HashMap<PathBuf, String>),
    Sync,
}

// All three use canonical directory keys and per-file versions. Only a list
// approved in the export dialog can authorize replacing a foreign companion.
pub(super) enum Review {
    Confirmed(Vec<PlannedOutput>),
    SyncPreview,
    SyncPublish(Vec<PlannedOutput>),
}

impl ExportMode {
    pub(super) fn is_preview(&self) -> bool {
        matches!(self, Self::Preview | Self::Reviewed(Review::SyncPreview))
    }

    fn approved(&self) -> Option<&[PlannedOutput]> {
        match self {
            Self::Reviewed(Review::Confirmed(files) | Review::SyncPublish(files)) => Some(files),
            _ => None,
        }
    }

    pub(super) fn allows_explicit_overwrite(&self) -> bool {
        matches!(self, Self::Preview | Self::Reviewed(Review::Confirmed(_)))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum OutputConflict {
    Duplicate,
    NotFile,
    Symlink,
    ReadOnly,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlannedOutput {
    pub(super) path: PathBuf,
    // A batch can span projects under different aliases of the same directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) key: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) identity: Option<String>,
    pub(super) size: Option<[u32; 2]>,
    pub(super) first_frame: usize,
    pub(super) last_frame: usize,
    // None is a new file. Keep timestamp precision across the JS round trip.
    pub(super) version: Option<String>,
    pub(super) conflict: Option<OutputConflict>,
}

// Even an automatic sync may refresh an old scene after its map was disabled.
// Pin the version we inspected before deciding it was safe to replace.
pub(super) fn engine_companion(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
        name.ends_with(crate::exporters::godot::EMISSION_SCENE_SUFFIX)
            || name.ends_with("_pbr.prefab") || name.ends_with("_pbr.mat")
            || name.ends_with("_pbr.shader") || (name.starts_with("PixelPenSprite_") && name.ends_with(".cs"))
    })
}

fn inspect_output(path: &Path, sync: bool) -> FileResult<(Option<String>, Option<OutputConflict>)> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((None, None)),
        Err(error) => return Err(io_kind(&error).caused_by(format!("Could not inspect {}: {error}", path.display()), error)),
    };
    let conflict = if info.is_symlink() {
        Some(OutputConflict::Symlink)
    } else if !info.is_file() {
        Some(OutputConflict::NotFile)
    } else if info.permissions().readonly() {
        Some(OutputConflict::ReadOnly)
    } else {
        None
    };
    // Sync skips version approval, but must reject blocked destinations
    // before replacing any other files in the same package.
    if sync {
        return Ok((None, conflict));
    }
    let stamp = crate::project_io::file_time_ns(info.modified()?);
    Ok((Some(format!("{stamp}-{}", info.len())), conflict))
}

pub(crate) fn macro_output_version(path: &Path) -> FileResult<Option<String>> {
    match inspect_output(path, false)? {
        (version, None) => Ok(version),
        (_, Some(reason)) => Err(Kind::Conflict.error(format!("输出冲突 / Output conflict ({reason:?}): {}", path.display()))),
    }
}

/// Buffers staged writes and computes the sequential `DefaultHasher` digest
/// inline so `publish_checked` does not re-read temporary files from disk.
/// Writers that seek backward (such as animated WebP patching RIFF headers)
/// invalidate the streaming digest and fall back to reading the staged file.
struct StagedWriter<W: Write + Seek> {
    inner: BufWriter<W>,
    hash: DefaultHasher,
    position: u64,
    length: u64,
    sequential: bool,
}

impl<W: Write + Seek> StagedWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner: BufWriter::with_capacity(64 * 1024, inner),
            hash: DefaultHasher::new(),
            position: 0,
            length: 0,
            sequential: true,
        }
    }

    fn finish(mut self) -> io::Result<Option<u64>> {
        self.inner.flush()?;
        Ok(self.sequential.then(|| self.hash.finish()))
    }
}

impl<W: Write + Seek> Write for StagedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        if self.sequential {
            self.hash.write(&buf[..written]);
        }
        self.position += written as u64;
        self.length = self.length.max(self.position);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Write + Seek> Seek for StagedWriter<W> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let next = self.inner.seek(pos)?;
        if next != self.position {
            self.sequential = false;
        }
        self.position = next;
        Ok(next)
    }
}

pub(crate) struct ExportBatch {
    pub(super) directory: PathBuf,
    // SpriteFrames publishes the ownership record and its resources together.
    // A concurrent change to any of these files invalidates the whole group.
    pub(super) pin_versions: bool,
    review_directory: Option<PathBuf>,
    sensitive: bool,
    names: HashMap<String, usize>,
    identities: HashMap<String, usize>,
    pub(super) mode: ExportMode,
    pub(super) range: (usize, usize),
    pub(super) outputs: Vec<PlannedOutput>,
    pub(super) pending: Vec<TempPath>,
    staged_hashes: Vec<Option<u64>>,
    pub(super) unity_dependencies: crate::exporters::unity::prefab::Dependencies,
}

impl ExportBatch {
    pub(crate) fn is_preview(&self) -> bool {
        self.mode.is_preview()
    }

    /// Sprite, material and font reviews must use the same native keys even
    /// for new files, where there is no file identity to compare yet.
    pub(super) fn plan(directory: PathBuf, mode: ExportMode, range: (usize, usize)) -> FileResult<Self> {
        let mut batch = Self::new(directory, mode, range);
        match batch.mode {
            ExportMode::Preview | ExportMode::Reviewed(_) => {
                batch.review_directory = Some(directory_key(&batch.directory)?);
            }
            ExportMode::Sync => {}
            _ => validate_output_directory(&batch.directory)?,
        }
        Ok(batch)
    }

    pub(super) fn new(directory: PathBuf, mode: ExportMode, range: (usize, usize)) -> Self {
        let sensitive = case_sensitive(&directory);
        Self { directory, pin_versions: false, review_directory: None, mode, range, sensitive,
            names: HashMap::new(), identities: HashMap::new(), outputs: Vec::new(),
            pending: Vec::new(), staged_hashes: Vec::new(), unity_dependencies: HashMap::new() }
    }

    pub(crate) fn stage(
        &mut self,
        name: &str,
        size: Option<[u32; 2]>,
        write: impl FnOnce(&mut dyn OutputWriter) -> FileResult<()>,
    ) -> FileResult<()> {
        validate_component(name)?;
        let path = self.directory.join(name);
        if let ExportMode::Guarded(source) = &self.mode {
            source.check_output(&path)?;
        }
        let sync = matches!(self.mode, ExportMode::Sync | ExportMode::Guarded(_));
        let (version, mut conflict) = inspect_output(&path, sync && !self.pin_versions && !engine_companion(&path))?;
        // Keep the existing case-insensitive package check on non-Windows hosts.
        let name_key = if cfg!(windows) && self.sensitive { name.to_owned() } else { folded_name(name) };
        let identity = if sync || version.is_some() { output_identity(&path) } else { None };
        let alias = identity.as_ref().and_then(|id| self.identities.insert(id.clone(), self.outputs.len()));
        if let Some(previous) = self.names.insert(name_key, self.outputs.len()).or(alias) {
            self.outputs[previous].conflict = Some(OutputConflict::Duplicate);
            conflict = Some(OutputConflict::Duplicate);
        }
        let output = PlannedOutput {
            path,
            key: self.review_directory.as_deref().map(|dir| output_key(dir, name.as_ref(), self.sensitive)),
            identity,
            size,
            first_frame: self.range.0,
            last_frame: self.range.1,
            version,
            conflict,
        };
        if self.mode.is_preview() {
            self.outputs.push(output);
            return Ok(());
        }
        if let ExportMode::Verify(signatures) = &mut self.mode {
            if output.conflict.is_some_and(|c| c != OutputConflict::ReadOnly) {
                return Err(Kind::Conflict.error(format!("Output conflict: {}", output.path.display())));
            }
            if super::verify::needs_digest(&output.path) {
                let mut digest = DigestWriter::default();
                write(&mut digest)?;
                signatures.insert(output.path.clone(), digest.finish());
            }
            // Paperdoll descriptors include the names staged for each part.
            self.outputs.push(output);
            return Ok(());
        }
        let path = &output.path;
        if conflict == Some(OutputConflict::Duplicate) {
            return Err(Kind::Conflict.error(format!("The export would write {name} more than once.")));
        }
        if let Some(conflict) = output.conflict {
            return Err(Kind::Conflict.error(format!("Output conflict ({conflict:?}): {}", path.display())));
        }
        if let Some(approved) = self.mode.approved()
            && approved.get(self.outputs.len()) != Some(&output)
        {
            return Err(Kind::Conflict.error(format!("输出已变化，请重新预览：{}", path.display())));
        }
        crate::project_io::checkpoint()?;
        if self.pending.is_empty() {
            fs::create_dir_all(&self.directory)
                .map_err(|error| io_kind(&error).caused_by(format!("Could not create {}: {error}", self.directory.display()), error))?;
        }
        let mut temp = NamedTempFile::new_in(&self.directory)
            .map_err(|error| io_kind(&error).caused_by(format!("Could not stage {}: {error}", path.display()), error))?;
        let mut writer = StagedWriter::new(crate::project_io::operation::Checked(temp.as_file_mut()));
        write(&mut writer)
            .map_err(|error| error.at_path(path))?;
        let staged_hash = writer
            .finish()
            .map_err(|error| io_kind(&error).caused_by(format!("Could not flush {}: {error}", path.display()), error))?;
        crate::project_io::checkpoint()?;
        temp.as_file()
            .sync_all()
            .map_err(|error| io_kind(&error).caused_by(format!("Could not flush {}: {error}", path.display()), error))?;
        self.outputs.push(output);
        self.pending.push(temp.into_temp_path());
        self.staged_hashes.push(staged_hash);
        Ok(())
    }

    pub(crate) fn png(&mut self, name: &str, png: &RgbaImage) -> FileResult<()> {
        self.stage(name, Some([png.width(), png.height()]), |file| {
            media::write_png(file, png)
        })
    }

    pub(crate) fn bytes(&mut self, name: &str, value: &[u8]) -> FileResult<()> {
        self.stage(name, None, |file| {
            file.write_all(value).map_err(Into::into)
        })
    }

    fn previous_version(&self, path: &Path) -> FileResult<Option<TempPath>> {
        let mut source = match File::open(path) {
            Ok(source) => source,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(io_kind(&error).caused_by(
                    format!("Could not open {} for backup: {error}", path.display()), error,
                ))
            }
        };
        let backup = (|| -> io::Result<_> {
            // A byte copy alone would detach a hard-linked output on rollback.
            if has_other_links(&source) {
                let backup = tempfile::Builder::new().make_in(&self.directory, |name| fs::hard_link(path, name))?;
                return Ok(backup.into_temp_path());
            }
            let modified = source.metadata()?.modified()?;
            let mut backup = NamedTempFile::new_in(&self.directory)?;
            io::copy(&mut source, backup.as_file_mut())?;
            // Changed-only sync checks mtime. A rollback must not make stale pixels look fresh.
            backup.as_file().set_modified(modified)?;
            backup.as_file().sync_all()?;
            Ok(backup.into_temp_path())
        })()
        .map_err(|error| io_kind(&error).caused_by(format!("Could not back up {}: {error}", path.display()), error))?;
        Ok(Some(backup))
    }

    pub(super) fn publish(self, files: &mut Vec<String>) -> FileResult<()> {
        self.publish_checked(files, &[])
    }

    pub(super) fn publish_checked(self, files: &mut Vec<String>, retained: &[(PathBuf, String)]) -> FileResult<()> {
        if self.mode.is_preview() || matches!(self.mode, ExportMode::Verify(_)) {
            return Err(Kind::Internal.error("Cannot publish a preview."));
        }
        let pin_versions = self.pin_versions || matches!(self.mode, ExportMode::Reviewed(_) | ExportMode::Staged(..));
        // Earlier macro steps can legitimately replace an output's file ID.
        let pin_identity = pin_versions && !matches!(self.mode, ExportMode::Staged(..));
        let parent = match &self.mode {
            ExportMode::Staged(parent, _) => Some(parent),
            _ => self.review_directory.as_ref(),
        };
        if let Some(parent) = parent {
            if directory_key(&self.directory)? != *parent {
                return Err(Kind::Conflict.error("输出目录已变化，请重新预览。 / Output folder changed. Review again."));
            }
        }
        if let Some(approved) = self.mode.approved() {
            if approved != self.outputs.as_slice() {
                return Err(Kind::Conflict.error("输出清单已变化，请重新预览。"));
            }
        }
        // Prepare both versions before touching any destination paths. The
        // staged list puts image dependencies before their descriptors.
        let backups: Vec<_> = self
            .outputs
            .iter()
            .map(|output| {
                if (pin_versions || engine_companion(&output.path)) && output.version.is_none() {
                    Ok(None)
                } else {
                    self.previous_version(&output.path)
                }
            })
            .collect::<Result<_, _>>()?;
        // The final file has no later publish that could trigger a rollback.
        let versions = self.pending.iter().zip(&self.staged_hashes).take(self.pending.len().saturating_sub(1))
            .map(|(temp, &hash)| PublishedVersion::read_with_hash(temp, hash)
                .map_err(|err| io_kind(&err).caused_by(format!("无法核对临时文件 / Could not verify staged output: {err}"), err)))
            .collect::<Result<Vec<_>, _>>()?;
        // A failed earlier step or a concurrent Unity import must never leave a
        // descriptor pointing to a different or missing resource.
        for (path, (guid, role)) in &self.unity_dependencies {
            if crate::exporters::unity::prefab::checked_guid(path, *role)?.as_ref() != guid.as_ref() {
                return Err(Kind::Conflict.error(format!("Unity 引用已变化，请重新同步 / Unity GUID changed: {}", path.display())));
            }
        }
        // Material descriptors and import settings may have changed while
        // encoding or staging the maps. They are never part of the write set.
        for (path, expected) in retained {
            use std::io::Read;
            let len = expected.len() as u64;
            let mut bytes = Vec::with_capacity(expected.len());
            if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == len)
                || File::open(path).and_then(|file| file.take(len + 1).read_to_end(&mut bytes)).is_err()
                || bytes != expected.as_bytes()
            {
                return Err(Kind::Conflict.error(format!(
                    "材质引用已变化，请重新预览。 / Material dependency changed. Review again. {}", path.display()
                )));
            }
        }
        let mut published = Vec::new();
        // A descriptor and its images are one unit. Check cancellation after
        // staging, backup and lock acquisition. Once claimed, always finish
        // the unit or roll back all of its previously published files.
        let mut publication = None;
        for ((output, temporary), backup) in self.outputs.into_iter().zip(self.pending).zip(backups) {
            let path = output.path;
            // A file may have appeared or changed during rendering or backup.
            let guard = match &self.mode {
                ExportMode::Guarded(source) => source.check_output(&path),
                _ => Ok(()),
            };
            let result = guard.and_then(|_| {
                let pinned = pin_versions || engine_companion(&path);
                // Never replace a GUID created between planning and publication.
                let new_only = path.extension().is_some_and(|ext| ext == "meta") ||
                    (pinned && output.version.is_none());
                if !new_only && pinned && (backup.is_none()
                    || (pin_identity && output.identity != output_identity(&path))
                    || !matches!(inspect_output(&path, false)?, (version, None) if version == output.version))
                {
                    return Err(Kind::Conflict.error("输出已变化，请重新预览。"));
                }
                if publication.is_none() {
                    publication = Some(crate::project_io::claim_publication()?);
                }
                if new_only {
                    temporary.persist_noclobber(&path).map_err(|e| e.error.into())
                } else {
                    temporary.persist(&path).map_err(|e| e.error.into())
                }
            });
            if let Err(error) = result {
                let mut message = format!("Could not publish {}: {error}", path.display());
                let before = files.len();
                rollback(published, versions, files, &mut message);
                if files.len() != before && let Some(unit) = publication { unit.uncertain(); }
                return Err(error.context(message));
            }
            published.push((path, backup));
        }
        if let Some(publication) = publication {
            publication.committed("export", published.iter().map(|(path, _)| path));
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
    pub(crate) fn stage(
        project: &Project,
        profile: &ExportProfile,
        profile_index: usize,
        source: Option<&Path>,
        planned_meta: &mut HashMap<PathBuf, String>,
        cache: Option<&crate::atlas::RenderCache>,
    ) -> FileResult<Self> {
        let start = Instant::now();
        let (directory, _) = profile_location(&project.manifest, profile, source)?;
        let mode = ExportMode::Staged(directory_key(&directory)?, std::mem::take(planned_meta));
        let mut batch = prepare_batch(project, profile, source, &ExportOptions::default(), mode, cache)?;
        if let ExportMode::Staged(_, created) = &mut batch.mode {
            *planned_meta = std::mem::take(created);
        }
        let result = ExportResult {
            profile_id: profile.id.clone(), profile_name: profile.name.clone(),
            success: false, elapsed_ms: start.elapsed().as_millis() as u64,
            files: Vec::new(), error: None, code: None,
        };
        Ok(Self { profile_index, batch, result })
    }

    pub(crate) fn destinations(&self) -> FileResult<Vec<(PathBuf, PathBuf, Option<String>)>> {
        let paths = keyed_outputs(self.batch.outputs.iter().map(|out| out.path.clone()).collect())?;
        paths.into_iter().zip(&self.batch.outputs).map(|((path, key), out)| {
            if macro_output_version(&path)? != out.version {
                return Err(Kind::Conflict.error(format!("输出已变化 / Output changed: {}", path.display())));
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
        if let Err(error) = published {
            self.result.code = Some(error.code());
            self.result.error = Some(error.to_string());
        }
        self.result
    }
}

pub(crate) fn publish_macro_batches(batches: Vec<(MacroBatch, bool)>, saved: Option<SystemTime>) -> Vec<ExportResult> {
    let _guard = match super::export_guard() {
        Ok(guard) => guard,
        Err(error) => return batches.into_iter().map(|(mut batch, _)| {
            batch.result.code = Some(error.code());
            batch.result.error = Some(error.to_string());
            batch.result
        }).collect(),
    };
    let mut versions = HashMap::new();
    let mut results = Vec::with_capacity(batches.len());
    for (batch, terminal) in batches {
        if crate::project_io::operation::stopped() {
            results.push(cancelled_export_result_fields(
                batch.result.profile_id.clone(), batch.result.profile_name.clone()));
            continue;
        }
        results.push(batch.publish(&mut versions, if terminal { saved } else { None }));
    }
    results
}

/// BMFont uses the same no-clobber, version check and rollback as the export
/// dialog. Use metadata alone for preview so it never has to build an atlas.
pub(crate) fn plan_pair(
    directory: &Path,
    names: [&str; 2],
    overwrite: bool,
) -> FileResult<Vec<PlannedOutput>> {
    let directory = std::path::absolute(directory)?;
    let mut batch = ExportBatch::plan(directory, ExportMode::Preview, (0, 0))?;
    for name in names {
        batch.stage(name, None, |_| Ok(()))?;
    }
    for output in &batch.outputs {
        if let Some(conflict) = output.conflict {
            return Err(Kind::Conflict.error(format!("Output conflict ({conflict:?}): {}", output.path.display())));
        }
        if !overwrite && output.version.is_some() {
            return Err(Kind::Conflict.error(format!("目标已存在，需要明确允许覆盖 (--overwrite / overwrite=true)：{}", output.path.display())));
        }
    }
    Ok(batch.outputs)
}

pub(crate) fn publish_pair(
    directory: &Path,
    image: (&str, &RgbaImage),
    descriptor: (&str, &[u8]),
    approved: Vec<PlannedOutput>,
) -> FileResult<()> {
    let _guard = super::export_guard()?;
    let directory = std::path::absolute(directory)?;
    if plan_pair(&directory, [image.0, descriptor.0], true)? != approved {
        return Err(Kind::Conflict.error("输出已变化，请重新核对。"));
    }
    let mut batch = ExportBatch::plan(directory, ExportMode::Reviewed(Review::Confirmed(approved)), (0, 0))?;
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
