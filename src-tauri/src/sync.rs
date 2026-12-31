use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tauri::ipc::Request;

use crate::atlas::RenderCache;
use crate::exporters::ExportOptions;
use crate::project_io::{copy_request_body, decode_project_packet, disk_version, open_project, run_file,
    AppError, CommandError, FileResult, Kind, error::checked_lock};
use crate::schema::{
    BatchSyncEntry, BatchSyncReport, BatchSyncStatus, ExportProfile, Project,
    WorkspaceAssetKind, WorkspaceProfile, WorkspaceSyncStatus,
};

pub(crate) mod output_guard;
mod batch;
mod render;
mod verify;

use batch::{ExportMode, Review};
pub(crate) use batch::{macro_output_version, plan_pair, publish_macro_batches, publish_pair, ExportBatch, MacroBatch, PlannedOutput};
pub(crate) use render::{expected_files, max_atlas_memory_with_cache};
use render::prepare_batch;
use output_guard::{case_sensitive, folded_name, output_identity, SourceFile};

static EXPORT_LOCK: Mutex<()> = Mutex::new(());

/// Reuse the sprite exporter's revision checks and rollback for a material's
/// interdependent maps and descriptor. Do not accept a partial approval list.
pub(crate) fn material_package(
    directory: &Path,
    files: Vec<(String, Vec<u8>)>,
    approved: Option<Vec<PlannedOutput>>,
) -> FileResult<Vec<PlannedOutput>> {
    material_package_checked(directory, files, approved, &[])
}

pub(crate) fn material_package_checked(
    directory: &Path,
    files: Vec<(String, Vec<u8>)>,
    approved: Option<Vec<PlannedOutput>>,
    retained: &[(PathBuf, String)],
) -> FileResult<Vec<PlannedOutput>> {
    let directory = std::path::absolute(directory)?;
    let mut preview = ExportBatch::plan(directory.clone(), ExportMode::Preview, (0, 0))?;
    for (name, _) in &files {
        preview.stage(name, None, |_| Ok(()))?;
    }
    let Some(approved) = approved else {
        return Ok(preview.outputs);
    };
    if approved != preview.outputs || approved.is_empty() {
        return Err(Kind::Conflict.error("输出已变化，请重新核对。 / Outputs changed. Review the files again."));
    }
    let mut batch = ExportBatch::plan(directory, ExportMode::Reviewed(Review::Confirmed(approved)), (0, 0))?;
    for (name, bytes) in &files {
        batch.bytes(name, bytes)?;
    }
    let _guard = export_guard()?;
    batch.publish_checked(&mut Vec::new(), retained)?;
    Ok(preview.outputs)
}

fn export_guard() -> FileResult<std::sync::MutexGuard<'static, ()>> {
    checked_lock(EXPORT_LOCK.lock(), "export.publish", "导出锁异常。")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub profile_id: String,
    pub profile_name: String,
    pub success: bool,
    pub elapsed_ms: u64,
    pub files: Vec<String>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

const CANCELLED_EXPORT_MESSAGE: &str =
    "导出已取消，未执行此预设。 / Export cancelled before this profile ran.";

pub(crate) fn cancelled_export_result_fields(
    profile_id: String,
    profile_name: String,
) -> ExportResult {
    ExportResult {
        profile_id,
        profile_name,
        success: false,
        elapsed_ms: 0,
        files: Vec::new(),
        error: Some(CANCELLED_EXPORT_MESSAGE.into()),
        code: Some("CANCELLED"),
    }
}

pub(crate) fn cancelled_export_result(profile: &ExportProfile) -> ExportResult {
    cancelled_export_result_fields(profile.id.clone(), profile.name.clone())
}

pub fn run_profile<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> ExportResult {
    execute_profile(project, profile, project_path, options, ExportMode::Sync, None)
}

pub fn run_profiles<'p, P: AsRef<[u8]> + Sync>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> Vec<ExportResult> {
    run_profile_selection(project, profiles, project_path, options, None)
}

// Retrying one profile still needs the entire output plan. Dropping the other
// profiles from the request would let a retry overwrite a conflicting path.
fn run_profile_selection<'p, P: AsRef<[u8]> + Sync>(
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

fn run_checked_profiles<'p, P: AsRef<[u8]> + Sync>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
    retry: Option<usize>,
    source: Option<&SourceFile>,
) -> Vec<ExportResult> {
    let profiles: Vec<_> = profiles.into_iter().collect();
    // Presets in one sync often composite the same frames; render each only once.
    let cache = RenderCache::default();
    let mut claims = OutputClaims::default();
    for profile in &profiles {
        if crate::project_io::operation::stopped() { break; }
        // Reserve names before validating importers or staging any content.
        // A failed profile still owns its atlas, also on a single-profile retry.
        let paths = render::output_paths(project, profile, project_path, options);
        claims.register(project_path, profile, paths);
    }
    let selected: Vec<(usize, &ExportProfile)> = profiles
        .into_iter()
        .enumerate()
        .filter(|(id, _)| retry.is_none_or(|index| *id == index))
        .collect();
    let mut results: Vec<Option<ExportResult>> = (0..selected.len()).map(|_| None).collect();
    let mut ready: Vec<(usize, &ExportProfile)> = Vec::new();
    for (slot, &(id, profile)) in selected.iter().enumerate() {
        // Keep one stable row for every selected preset after cancellation.
        // The previous take_while dropped all rows after the first stop.
        if crate::project_io::operation::stopped() {
            results[slot] = Some(cancelled_export_result(profile));
            continue;
        }
        if let Some(error) = claims.errors.remove(&id) {
            results[slot] = Some(ExportResult {
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                success: false,
                elapsed_ms: 0,
                files: vec![],
                code: Some(error.code()),
                error: Some(error.to_string()),
            });
            continue;
        }
        ready.push((slot, profile));
    }
    if ready.len() >= 2 {
        let op = crate::project_io::operation::current();
        let workers = std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1)
            .min(ready.len())
            .min(4);
        let next = std::sync::atomic::AtomicUsize::new(0);
        let staged: Mutex<Vec<Option<(Instant, FileResult<ExportBatch>)>>> =
            Mutex::new((0..ready.len()).map(|_| None).collect());
        std::thread::scope(|scope| {
            for _ in 0..workers {
                let op = op.clone();
                let next = &next;
                let ready = &ready;
                let staged = &staged;
                let cache = &cache;
                scope.spawn(move || {
                    crate::project_io::operation::with_inherited(op, || loop {
                        let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= ready.len() {
                            break;
                        }
                        if crate::project_io::operation::stopped() {
                            break;
                        }
                        let (_, profile) = ready[idx];
                        let start = Instant::now();
                        let mode = source.cloned().map_or(ExportMode::Sync, ExportMode::Guarded);
                        let outcome = prepare_batch(project, profile, project_path, options, mode, Some(cache));
                        if let Ok(mut guard) = staged.lock() {
                            guard[idx] = Some((start, outcome));
                        }
                    });
                });
            }
        });
        let staged_items = staged.into_inner().unwrap_or_default();
        for ((slot, profile), prepared) in ready.into_iter().zip(staged_items) {
            let Some((start, outcome)) = prepared else {
                results[slot] = Some(cancelled_export_result(profile));
                continue;
            };
            if crate::project_io::operation::stopped() {
                results[slot] = Some(cancelled_export_result(profile));
                continue;
            }
            let mut files = Vec::new();
            let outcome = outcome.and_then(|batch| {
                let _guard = export_guard()?;
                batch.publish(&mut files)
            });
            results[slot] = Some(ExportResult {
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                success: outcome.is_ok(),
                elapsed_ms: start.elapsed().as_millis() as u64,
                files,
                code: outcome.as_ref().err().map(AppError::code),
                error: outcome.err().map(String::from),
            });
        }
    } else {
        for (slot, profile) in ready {
            if crate::project_io::operation::stopped() {
                results[slot] = Some(cancelled_export_result(profile));
                continue;
            }
            let mode = source.cloned().map_or(ExportMode::Sync, ExportMode::Guarded);
            results[slot] = Some(execute_profile(project, profile, project_path, options, mode, Some(&cache)));
        }
    }
    results.into_iter().flatten().collect()
}

/// Compare names under the real parent, even if the leaf or a subdirectory
/// doesn't exist yet. A symlinked directory and its target share one namespace.
pub(crate) fn directory_key(path: &Path) -> FileResult<PathBuf> {
    let absolute = std::path::absolute(path)?;
    validate_output_directory(&absolute)?;
    for parent in absolute.ancestors() {
        match fs::canonicalize(parent) {
            Ok(mut key) => {
                for component in absolute.strip_prefix(parent)?.components() {
                    if component == std::path::Component::ParentDir {
                        key.pop();
                    } else {
                        key.push(component);
                    }
                }
                return Ok(key);
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(AppError::from(err).at_path(parent)),
        }
    }
    Err(Kind::InvalidInput.error(format!("无法解析输出目录：{}", path.display())))
}

/// One owner per selected profile, not per source file. A failed profile never
/// suppresses unrelated jobs. Report both sides of a collision, including ties
/// with outputs that changed-only mode would otherwise consider fresh.
#[derive(Default)]
pub(crate) struct OutputClaims {
    owners: HashMap<PathBuf, usize>,
    identities: HashMap<String, usize>,
    labels: Vec<String>,
    pub(crate) errors: HashMap<usize, AppError>,
}

fn output_key(directory: &Path, name: &std::ffi::OsStr, sensitive: bool) -> PathBuf {
    let key = directory.join(name);
    if sensitive { key } else { PathBuf::from(folded_name(&key.to_string_lossy())) }
}

/// Resolve the output directory once for every file emitted by a profile.
/// Folder macros and regular sync must agree on aliases and case sensitivity.
pub(crate) fn keyed_outputs(paths: Vec<PathBuf>) -> FileResult<Vec<(PathBuf, PathBuf)>> {
    let dir = paths.first().and_then(|path| path.parent()).ok_or_else(|| Kind::InvalidInput.error("预设没有输出文件。"))?;
    let dir = directory_key(dir)?;
    let sensitive = case_sensitive(&dir);
    paths.into_iter().map(|path| {
        let key = output_key(&dir, path.file_name().ok_or_else(|| Kind::InvalidInput.error("预设缺少输出文件名。"))?, sensitive);
        Ok((path, key))
    }).collect()
}

impl OutputClaims {
    fn register(
        &mut self,
        source: Option<&Path>,
        profile: &ExportProfile,
        paths: FileResult<Vec<PathBuf>>,
    ) -> usize {
        self.register_keyed(source, profile, paths.and_then(keyed_outputs))
    }

    pub(crate) fn register_keyed(
        &mut self,
        source: Option<&Path>,
        profile: &ExportProfile,
        paths: FileResult<Vec<(PathBuf, PathBuf)>>,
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
            let same_file = output_identity(&path).and_then(|identity| self.identities.insert(identity, id));
            if let Some(other) = self.owners.insert(key, id).or(same_file) {
                let detail = format!("输出路径冲突 / Output conflict: {} · {} ↔ {}",
                    path.display(), self.labels[other], self.labels[id]);
                self.errors.entry(other).or_insert_with(|| Kind::Conflict.error(&detail));
                self.errors.entry(id).or_insert_with(|| Kind::Conflict.error(detail));
            }
        }
        id
    }
}

fn execute_profile<'a, P: AsRef<[u8]>>(
    project: &'a Project<P>,
    profile: &'a ExportProfile,
    project_path: Option<&Path>,
    options: &'a ExportOptions,
    mode: ExportMode,
    cache: Option<&'a RenderCache>,
) -> ExportResult {
    let start = Instant::now();
    let mut files = Vec::new();
    // Rendering, encoding and staging temp files in the destination directory
    // are independent per call. Only publication must be serialized so another
    // export cannot interleave files or backups between plan and rename.
    let outcome = prepare_batch(project, profile, project_path, options, mode, cache).and_then(|batch| {
        let _guard = export_guard()?;
        batch.publish(&mut files)
    });
    ExportResult {
        profile_id: profile.id.clone(),
        profile_name: profile.name.clone(),
        success: outcome.is_ok(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        files,
        code: outcome.as_ref().err().map(AppError::code),
        error: outcome.err().map(String::from),
    }
}


fn timestamps_fresh(files: &[PathBuf], source_time: SystemTime) -> bool {
    !files.is_empty()
        && files.iter().all(|path| {
            fs::metadata(path).is_ok_and(|metadata| {
                // Unity owns existing .meta files. A re-export must retain their
                // GUIDs and import overrides, including the original timestamp.
                metadata.is_file() && (path.extension().is_some_and(|ext| ext == "meta")
                    || metadata.modified().is_ok_and(|time| time >= source_time))
            })
        })
}

pub(crate) fn files_fresh(files: &[PathBuf], source_time: SystemTime) -> bool {
    timestamps_fresh(files, source_time) && render::engine_outputs_fresh(files)
}

fn profile_fresh<P: AsRef<[u8]>>(
    project: &Project<P>, profile: &ExportProfile, path: &Path, files: &[PathBuf],
    modified: SystemTime, cache: &RenderCache,
) -> bool {
    files_fresh(files, modified)
        && verify::Expected::render(project, profile, path, files, cache)
            .is_some_and(|expected| expected.matches(files))
}

pub(crate) type ProfileOutputs = Vec<(WorkspaceProfile, Vec<PathBuf>, Option<verify::Expected>)>;

fn build_workspace_profile(profile: &ExportProfile, path: &Path, files: &[PathBuf]) -> WorkspaceProfile {
    WorkspaceProfile {
        id: profile.id.clone(),
        name: profile.name.clone(),
        target: profile.target,
        auto_sync_on_save: profile.auto_sync_on_save,
        fresh: false,
        output_dir: resolve_directory(&profile.output_dir, Some(path))
            .map(|dir| dir.to_string_lossy().into_owned())
            .unwrap_or_else(|_| profile.output_dir.clone()),
        file_count: files.len(),
        output_keys: Vec::new(), // Filled on every scan, including thumbnail cache hits.
        // The drawer can check descriptors and companion maps cheaply.
        // Large sequences stay bounded here and are checked in full on submit.
        output_files: files
            .iter()
            .take(32)
            .filter_map(|file| file.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect(),
        first_file: files
            .first()
            .and_then(|file| file.file_name())
            .map(|name| name.to_string_lossy().into_owned()),
    }
}

/// Cache the source-dependent output plan and compact expected content.
/// Recheck timestamps, importers and actual output bytes on every scan.
pub(crate) fn workspace_profile_outputs_lazy(
    lazy: &mut crate::project_io::LazyPxp,
    path: &Path,
    modified: SystemTime,
) -> FileResult<ProfileOutputs> {
    let profile_count = lazy.project.manifest.export_profiles.len();
    if profile_count == 0 {
        return Ok(Vec::new());
    }
    // Check if any profile needs pixel/tilemap buffers before inflating all cels.
    let mut planned: Vec<(WorkspaceProfile, Vec<PathBuf>, bool)> = Vec::with_capacity(profile_count);
    let mut needs_full = false;
    for index in 0..profile_count {
        let is_native_map = render::native_map(lazy.project.manifest.export_profiles[index].target);
        if is_native_map {
            lazy.load_all()?;
        }
        let profile = &lazy.project.manifest.export_profiles[index];
        let files = expected_files(&lazy.project, profile, Some(path)).unwrap_or_default();
        let summary = build_workspace_profile(profile, path, &files);
        let fresh = files_fresh(&files, modified);
        needs_full |= fresh;
        planned.push((summary, files, fresh));
    }
    if needs_full {
        lazy.load_all()?;
    }
    let cache = RenderCache::default();
    let mut outputs = Vec::with_capacity(profile_count);
    for (index, (summary, files, fresh)) in planned.into_iter().enumerate() {
        let profile = &lazy.project.manifest.export_profiles[index];
        let expected = if fresh {
            verify::Expected::render(&lazy.project, profile, path, &files, &cache)
        } else {
            None
        };
        outputs.push((summary, files, expected));
    }
    Ok(outputs)
}

#[cfg(test)]
pub fn workspace_sync_status<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
    modified_at: SystemTime,
) -> WorkspaceSyncStatus {
    let cache = RenderCache::default();
    workspace_sync_status_with_cache(project, path, modified_at, &cache)
}

pub(crate) fn workspace_sync_status_with_cache<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
    modified_at: SystemTime,
    cache: &RenderCache,
) -> WorkspaceSyncStatus {
    let profiles = &project.manifest.export_profiles;
    if profiles.is_empty() {
        return WorkspaceSyncStatus::Unconfigured;
    }
    let mut claims = OutputClaims::default();
    for profile in profiles {
        let files = expected_files(project, profile, Some(path));
        if !files.as_ref().is_ok_and(|paths| profile_fresh(project, profile, path, paths, modified_at, cache)) {
            return WorkspaceSyncStatus::Stale;
        }
        claims.register(Some(path), profile, files);
        if !claims.errors.is_empty() {
            return WorkspaceSyncStatus::Stale;
        }
    }
    WorkspaceSyncStatus::Synced
}

pub fn sync_workspace(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
) -> FileResult<BatchSyncReport> {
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

fn unique_profile_ids(profiles: &[ExportProfile]) -> FileResult<HashSet<&str>> {
    let mut ids = HashSet::new();
    for profile in profiles {
        if profile.id.trim().is_empty() || !ids.insert(profile.id.as_str()) {
            return Err(Kind::InvalidInput.error("预设 ID 为空或重复，请修正后重试。 / Missing or duplicate profile IDs."));
        }
    }
    Ok(ids)
}

fn sync_workspace_jobs(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
    choices: Option<Vec<SyncChoice>>,
) -> FileResult<BatchSyncReport> {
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
    struct PendingAsset {
        row: usize,
        path: PathBuf,
        version: String,
        jobs: Vec<Job>,
        /// Keep an unresolved protected-output guard local to this project.
        missing_guard: bool,
    }
    let mut pending: Vec<PendingAsset> = Vec::new();
    let mut claims = OutputClaims::default();
    for asset in crate::workspace_scan::asset_paths(root_dir)? {
        crate::project_io::checkpoint()?;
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
            code: None,
        };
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
            entry.code = Some("FILE_CHANGED".into());
            entry.error =
                Some("Project changed after scan. Refresh and review before syncing.".into());
            entries.push(entry);
            continue;
        }
        // Keep only names and indexes between passes. Holding every decoded
        // document until the folder-wide preflight completes is unbounded.
        let observed = disk_version(&path).and_then(|version| {
            if fs::metadata(&path)?.modified()? != asset.modified {
                return Err(Kind::FileChanged.error("Project changed after scan. Refresh and review before syncing."));
            }
            let project = open_project(&path)?;
            if let Some(item) = &choice {
                let ids = unique_profile_ids(&project.manifest.export_profiles)?;
                if !item.profile_ids.is_disjoint(&item.check_only_ids)
                    || item.profile_ids.iter().chain(&item.check_only_ids).any(|id| !ids.contains(id.as_str()))
                {
                    return Err(Kind::Conflict.error("预设选择已变化，请重新预览。 / Profile selection changed. Review again."));
                }
            }
            if disk_version(&path)? != version {
                return Err(Kind::FileChanged.error("工程在读取时已变化，请刷新。"));
            }
            Ok((project, version))
        });
        let (project, version) = match observed {
            Ok(pair) => pair,
            Err(error) => {
                entry.status = Failed;
                entry.code = Some(error.code().into());
                entry.error = Some(error.to_string());
                entries.push(entry);
                continue;
            }
        };
        let mut jobs = Vec::new();
        let mut missing_guard = false;
        let cache = RenderCache::default();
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
                .is_ok_and(|files| profile_fresh(&project, profile, &path, files, asset.modified, &cache)));
            let keyed = paths.and_then(keyed_outputs);
            missing_guard |= check_only && keyed.is_err();
            let owner = claims.register_keyed(Some(&path), profile, keyed);
            jobs.push(Job { index, id: profile.id.clone(), owner, skip });
        }
        if !jobs.is_empty() {
            pending.push(PendingAsset { row: entries.len(), path, version, jobs, missing_guard });
        }
        entries.push(entry);
    }

    for asset in pending {
        crate::project_io::checkpoint()?;
        let PendingAsset { row, path, version, jobs, missing_guard } = asset;
        let entry = &mut entries[row];
        let mut errors = Vec::new();
        let mut ready = Vec::new();
        for job in jobs {
            if let Some(error) = claims.errors.remove(&job.owner) {
                entry.failed_profile_ids.push(job.id);
                entry.code.get_or_insert_with(|| error.code().into());
                let message = error.to_string();
                if !errors.contains(&message) { errors.push(message); }
            } else if !job.skip {
                ready.push(job);
            }
        }
        if missing_guard && !ready.is_empty() {
            entry.failed_profile_ids.extend(ready.drain(..).map(|job| job.id));
            entry.code.get_or_insert_with(|| "CONFLICT".into());
            errors.push("无法核对其他工程的输出，请重新预览。 / Cannot verify protected outputs. Review again.".into());
        }
        if !ready.is_empty() {
            let current = open_project(&path).and_then(|project| {
                if disk_version(&path)? != version {
                    return Err(Kind::FileChanged.error("Project changed after preflight. Refresh and review before syncing."));
                }
                Ok(project)
            });
            match current {
                Ok(project) => {
                    let cache = RenderCache::default();
                    for job in ready {
                        crate::project_io::checkpoint()?;
                        let Some(profile) = project.manifest.export_profiles.get(job.index).filter(|p| p.id == job.id) else {
                            entry.failed_profile_ids.push(job.id);
                            entry.code.get_or_insert_with(|| "CONFLICT".into());
                            errors.push("工程预设已变化，请刷新。".into());
                            continue;
                        };
                        let result = execute_profile(&project, profile, Some(&path),
                            &ExportOptions::default(), ExportMode::Sync, Some(&cache));
                        entry.status = Synced;
                        entry.files.extend(result.files);
                        if let Some(error) = result.error {
                            entry.code.get_or_insert_with(|| result.code.unwrap_or("INVALID_INPUT").into());
                            entry.failed_profile_ids.push(job.id);
                            errors.push(format!("{} · {error}", result.profile_name));
                        }
                    }
                }
                Err(err) => {
                    entry.failed_profile_ids.extend(ready.into_iter().map(|job| job.id));
                    entry.code.get_or_insert_with(|| err.code().into());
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
                code: Some("FILE_MISSING".into()),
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
) -> Result<BatchSyncReport, CommandError> {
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
pub(crate) fn validate_output_directory(directory: &Path) -> FileResult<()> {
    for parent in directory.ancestors() {
        match fs::metadata(parent) {
            Ok(info) if info.is_dir() => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound
                && !parent.ends_with("..")
                && matches!(fs::symlink_metadata(parent), Err(e) if e.kind() == io::ErrorKind::NotFound) => {}
            Err(source) => return Err(AppError::from(source).context(format!("无法访问输出目录：{}", parent.display()))),
            Ok(_) => return Err(Kind::Conflict.error(format!("无法访问输出目录：{}", parent.display()))),
        }
    }
    Err(Kind::InvalidInput.error(format!("无法解析输出目录：{}", directory.display())))
}

fn resolve_directory(value: &str, project_path: Option<&Path>) -> FileResult<PathBuf> {
    let directory = Path::new(value);
    if value.trim().is_empty() {
        return Err(Kind::InvalidInput.error("An output directory is required."));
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
        return Err(Kind::InvalidInput.error(
            "Use an absolute output directory or a path relative to the saved project.",
        ));
    }
    let project_path = project_path
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| Kind::InvalidInput.error("A relative output directory requires a saved project path."))?;
    let parent = project_path
        .parent()
        .ok_or_else(|| Kind::InvalidInput.error("The project path has no parent directory."))?;
    std::path::absolute(parent.join(directory)).map_err(Into::into)
}

fn append_suffix(base: &str, suffix: Option<&str>) -> String {
    suffix.map_or_else(|| base.into(), |suffix| format!("{base}_{suffix}"))
}

pub(crate) fn unique_labels<'a>(
    names: impl IntoIterator<Item = &'a str>,
    reserved: &[&str],
) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut used: HashSet<String> = reserved.iter().map(|label| folded_name(label)).collect();
    names
        .into_iter()
        .map(|name| {
            let label = safe_component(name, "unnamed");
            let key = folded_name(&label);
            let counter = counts.entry(key).or_default();
            loop {
                *counter += 1;
                let candidate = if *counter == 1 {
                    label.clone()
                } else {
                    format!("{label}_{counter}")
                };
                if used.insert(folded_name(&candidate)) {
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

pub(crate) fn safe_component(value: &str, fallback: &str) -> String {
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

pub(crate) fn validate_component(name: &str) -> FileResult<()> {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.encode_utf16().count() > 255
        || name.chars().any(invalid_filename_char)
        || windows_reserved(name)
    {
        return Err(Kind::InvalidInput.error(format!("Invalid output filename or base name: {name:?}.")));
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

fn command_options(request: &Request<'_>) -> FileResult<ExportOptions> {
    let Some(header) = request.headers().get("x-pixelpen-export-options") else {
        return Ok(ExportOptions::default());
    };
    let bytes = STANDARD
        .decode(header.as_bytes())
        .map_err(|error| Kind::InvalidArgs.caused_by(format!("Invalid export options: {error}"), error))?;
    serde_json::from_slice(&bytes).map_err(|error| Kind::InvalidArgs.caused_by(format!("Invalid export options: {error}"), error))
}

/// The export dialog sends the same profile, path and one-off options in both
/// packets. Put the reviewed list in the packet instead of an HTTP header so
/// long sequences can be checked file by file.
#[derive(Deserialize)]
struct DialogExport {
    path: Option<PathBuf>,
    options: ExportOptions,
    approved: Option<Vec<PlannedOutput>>,
    // Save-manager batches and their retries carry a machine-generated list.
    #[serde(default)]
    sync: bool,
}

fn dialog_packet(bytes: &[u8]) -> FileResult<(Project<&[u8]>, DialogExport)> {
    // Split and multi-skin exports can add private planes to a regular PXP1 snapshot.
    // Decode the inner project strictly. The extra planes never enter the saved manifest.
    let (packet, planes) = if let Some(body) = bytes.strip_prefix(b"PXM1") {
        let (size, body) = body.split_at_checked(4).ok_or_else(|| Kind::CorruptInput.error("Incomplete material export header."))?;
        let size = u32::from_le_bytes(size.try_into()?) as usize;
        let (packet, planes) = body.split_at_checked(size).ok_or_else(|| Kind::CorruptInput.error("Incomplete material export packet."))?;
        (packet, Some(planes))
    } else {
        (bytes, None)
    };
    let (mut project, payload) = decode_project_packet(packet)?;
    if project.manifest.export_profiles.len() != 1 {
        return Err(Kind::InvalidInput.error("A single-profile export packet must contain exactly one profile."));
    }
    let request: DialogExport = serde_json::from_str(&payload.ok_or_else(|| Kind::InvalidInput.error("Missing export options."))?)?;
    let branches = &request.options.material_branches;
    if planes.is_some() == branches.is_empty() {
        return Err(Kind::InvalidInput.error("Invalid temporary material branch header."));
    }
    if let Some(planes) = planes {
        let mut seen = HashSet::new();
        let mut ids = std::collections::BTreeSet::<&String>::new();
        for branch in branches {
            if !seen.insert((&branch.root_layer_id, &branch.item_id, &branch.variant_id)) {
                return Err(Kind::InvalidInput.error("Duplicate temporary material branch."));
            }
            let cels = &branch.cels;
            ids.extend(cels.normal.values().chain(cels.emission.values()).chain(cels.specular.values()));
        }
        let size = project.manifest.cel_byte_len();
        if size == 0 || ids.len().checked_mul(size) != Some(planes.len())
            || project.manifest.validated_buffers().map_err(|msg| Kind::CorruptProject.error(msg))?.byte_len().saturating_add(planes.len())
                > crate::schema::MAX_UNIQUE_CEL_PIXELS * 4
        {
            return Err(Kind::InvalidInput.error("Invalid temporary material pixel count."));
        }
        for (id, pixels) in ids.into_iter().zip(planes.chunks_exact(size)) {
            if id.is_empty() || !id.is_ascii() || project.cel_store.contains_key(id) {
                return Err(Kind::InvalidInput.error("Invalid temporary material cel ID."));
            }
            project.cel_store.insert(id.to_owned(), pixels);
        }
    }
    Ok((project, request))
}

#[derive(Serialize)]
pub(crate) struct ReservedOutput {
    path: PathBuf,
    key: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ExportPreview {
    Files(Vec<PlannedOutput>),
    // Never turn the names from a failed preview into a writable approval.
    Blocked { error: String, code: &'static str, reserved: Vec<ReservedOutput> },
}

fn preview_request(bytes: &[u8]) -> FileResult<ExportPreview> {
    let (project, request) = dialog_packet(bytes)?;
    let profile = &project.manifest.export_profiles[0];
    let path = request.path.as_deref();
    let mode = if request.sync { ExportMode::Reviewed(Review::SyncPreview) } else { ExportMode::Preview };
    match prepare_batch(&project, profile, path, &request.options, mode, None) {
        Ok(batch) => Ok(ExportPreview::Files(batch.outputs)),
        Err(error) if request.sync => {
            // A failed importer or ownership check must not free this profile's
            // destinations for another project. Sync always uses preset options.
            let reserved = expected_files(&project, profile, path).and_then(keyed_outputs)
                .unwrap_or_default().into_iter().map(|(path, key)| ReservedOutput {
                    identity: output_identity(&path), path, key,
                }).collect();
            Ok(ExportPreview::Blocked { code: error.code(), error: error.to_string(), reserved })
        }
        Err(error) => Err(error),
    }
}

fn publish_packet(bytes: &[u8]) -> FileResult<ExportResult> {
    let (project, request) = dialog_packet(bytes)?;
    let approved = request.approved.ok_or_else(|| Kind::InvalidInput.error("请先预览输出。"))?;
    if approved.is_empty() || approved.iter().any(|file| file.conflict.is_some()) {
        return Err(Kind::Conflict.error("请先解决输出文件冲突。"));
    }
    let review = if request.sync { Review::SyncPublish(approved) } else { Review::Confirmed(approved) };
    Ok(execute_profile(
        &project,
        &project.manifest.export_profiles[0],
        request.path.as_deref(),
        &request.options,
        ExportMode::Reviewed(review),
        None,
    ))
}

#[tauri::command]
pub(crate) async fn preview_export_profile(request: Request<'_>) -> Result<ExportPreview, CommandError> {
    let bytes = copy_request_body(request)?;
    run_file(move || preview_request(&bytes)).await
}

#[tauri::command]
pub(crate) async fn publish_export_profile(request: Request<'_>) -> Result<ExportResult, CommandError> {
    let bytes = copy_request_body(request)?;
    run_file(move || publish_packet(&bytes)).await
}

/// project = PXP1 pixel packet, profile = its sole exportProfiles entry,
/// project_path = packet destination. The profile is not written to the project.
#[tauri::command]
pub async fn run_export_profile(request: Request<'_>) -> Result<ExportResult, CommandError> {
    let options = command_options(&request)?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        let [profile] = project.manifest.export_profiles.as_slice() else {
            return Err(Kind::InvalidInput.error("A single-profile export packet must contain exactly one profile."));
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
pub async fn sync_all_profiles(request: Request<'_>) -> Result<Vec<ExportResult>, CommandError> {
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
                .map_err(|source| Kind::InvalidArgs.caused_by("Invalid retry index.", source))?
                .parse::<usize>()
                .map_err(|source| Kind::InvalidArgs.caused_by("Invalid retry index.", source))
        })
        .transpose()?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        if retry.is_some_and(|index| !manual || index >= project.manifest.export_profiles.len()) {
            return Err(Kind::InvalidInput.error("Invalid retry target."));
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
    use crate::exporters::PaletteMode;
    use super::{batch::OutputConflict, render::native_map};
    use std::fs::File;
    use std::io::Write;
    use std::sync::Arc;
    use crate::exporters::test_support::project;
    use crate::project_io::{atomic_write, encode_project_packet};
    use crate::schema::{EngineOptions, ExportTarget, LayerKind, LayerSplit, PackingLayout, PackingOptions, PaletteVariant};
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

    fn preview_packet(bytes: &[u8]) -> FileResult<Vec<PlannedOutput>> {
        match preview_request(bytes)? {
            ExportPreview::Files(files) => Ok(files),
            ExportPreview::Blocked { error, .. } => Err(error.into()),
        }
    }

    fn sync_packet(doc: &Project, path: &Path, files: Option<&[PlannedOutput]>) -> Vec<u8> {
        let request = json!({ "path": path, "options": {}, "approved": files, "sync": true });
        encode_project_packet(doc, Some(&request.to_string())).unwrap()
    }

    #[test]
    fn export_codes_survive_planning_staging_and_batch_reports() {
        use crate::exporters::media;
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path();
        let path = folder.join("input.pxp");
        let mut doc = project();
        let gif = profile("out", ExportTarget::Gif);
        let options = ExportOptions { palette_mode: PaletteMode::Lut, ..Default::default() };
        let unsupported = run_profile(&doc, &gif, Some(&path), &options);
        assert_eq!(unsupported.code, Some("UNSUPPORTED_FORMAT"));
        assert!(unsupported.error.unwrap().contains("does not support"));
        assert_eq!(media::frame_size(1024, 1024, 8).unwrap_err().code(), "LIMIT_EXCEEDED");
        assert_eq!(media::gif_delays(&[1]).unwrap_err().code(), "INVALID_INPUT");
        let mut stage = ExportBatch::new(folder.to_owned(), ExportMode::Sync, (0, 0));
        let error = stage.stage("failed.png", None, |_| Err(io::Error::other("disk full").into())).unwrap_err();
        assert_eq!(error.code(), "IO");
        assert!(error.downcast_ref::<io::Error>().is_some());
        assert!(error.to_string().contains("failed.png: disk full"));
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
        let mut duplicate = profile("out", ExportTarget::Gif);
        duplicate.id = "other".into();
        doc.manifest.export_profiles = vec![gif, duplicate];
        let report = run_profiles(&doc, &doc.manifest.export_profiles, Some(&path), &Default::default());
        assert_eq!(report.len(), 2);
        for row in report {
            let row = serde_json::to_value(row).unwrap();
            assert_eq!(row["code"], "CONFLICT");
            assert_eq!(row["success"], false);
            assert!(row["error"].as_str().unwrap().contains("Output conflict"));
        }
        assert!(!folder.join("out").exists());
    }

    #[test]
    fn cancelled_profile_sync_keeps_one_cancelled_result_per_selected_profile() {
        let mut doc = project();
        let mut first = profile("first", ExportTarget::PngSheet);
        let mut second = profile("second", ExportTarget::PngSheet);
        let mut third = profile("third", ExportTarget::PngSheet);
        first.id = "first".into();
        second.id = "second".into();
        third.id = "third".into();
        doc.manifest.export_profiles = vec![first, second, third];
        let operation = Arc::new(crate::project_io::operation::Operation::default());
        let results = operation.run(|| {
            operation.cancel();
            run_profiles(&doc, &doc.manifest.export_profiles, None, &Default::default())
        });
        assert_eq!(results.len(), 3);
        assert!(results.iter().all(|result| {
            !result.success
                && result.code == Some("CANCELLED")
                && result.files.is_empty()
                && result.error.as_deref().is_some_and(|message| message.contains("未执行此预设"))
        }));
    }

    #[cfg(windows)]
    #[test]
    fn fix171r2_09_native_names_match_windows_before_and_after_publication() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("case-probe"), b"test").unwrap();
        let sensitive = !root.join("CASE-PROBE").exists();
        assert_eq!(case_sensitive(root), sensitive);
        let source = root.join("source.pxp");
        let mut doc = project();
        let make = |stem: &str| {
            let mut p = profile("out", ExportTarget::PngSheet);
            p.id = stem.into();
            p.base_name = stem.into();
            p
        };
        let names = ["Kilo", "Kilo", "A", "a", "É", "é", "Other"];
        doc.manifest.export_profiles = names.iter().map(|s| make(s)).collect();
        if !sensitive {
            doc.manifest.export_profiles[3].output_dir = "OUT/./".into();
        }
        let run = || run_profiles(&doc, &doc.manifest.export_profiles, Some(&source), &ExportOptions::default());
        let paths = || names.iter().map(|n| root.join("out").join(format!("{n}.png"))).collect();
        let planned = keyed_outputs(paths()).unwrap();
        assert_ne!(planned[0].1, planned[1].1);
        assert_eq!(planned[2].1 != planned[3].1, sensitive);
        assert_eq!(planned[4].1 != planned[5].1, sensitive);
        for _ in 0..2 {
            let results = run();
            assert_eq!(results.iter().map(|r| r.success).collect::<Vec<_>>(),
                [true, true, sensitive, sensitive, sensitive, sensitive, true], "{results:?}");
            assert_eq!(keyed_outputs(paths()).unwrap(), planned);
            let first = output_identity(&planned[0].0).unwrap();
            let second = output_identity(&planned[1].0).unwrap();
            assert_ne!(first, second);
            assert_eq!((!sensitive).then_some(first), output_identity(&root.join("OUT/KILO.PNG")));
            assert_eq!(planned[2].0.exists(), sensitive);
            assert_eq!(planned[4].0.exists(), sensitive);
        }
        let names = unique_labels(["Kilo", "Kilo", "kilo"], &[]);
        assert_eq!(names, ["Kilo", "Kilo", "kilo_2"]);
        for (name, other) in [("Kilo", "Kilo"), ("I", "ı"), ("S", "ſ"), ("Σ", "ς"), ("ß", "ẞ"),
                               ("é", "É"), ("Σ", "σ"), ("Å", "Å"), ("µ", "μ")] {
            let a = root.join(format!("{name}.txt"));
            let b = root.join(format!("{other}.txt"));
            fs::write(&a, b"test").unwrap();
            assert_eq!(!sensitive && folded_name(name) == folded_name(other), b.exists(), "{name} / {other}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn fix171r2_09_native_batch_checks_case_and_hardlinks_independently() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let pair = |a: &str, b: &str| material_package(root,
            vec![(a.into(), vec![1]), (b.into(), vec![2])], None).unwrap();
        let preview = pair("Kilo.png", "Kilo.png");
        assert!(preview.iter().all(|p| p.conflict.is_none()));
        material_package(root, vec![("Kilo.png".into(), vec![1]), ("Kilo.png".into(), vec![2])], Some(preview)).unwrap();
        assert_eq!(fs::read(root.join("Kilo.png")).unwrap(), [1]);
        assert_eq!(fs::read(root.join("Kilo.png")).unwrap(), [2]);
        let conflict = (!case_sensitive(root)).then_some(OutputConflict::Duplicate);
        assert!(pair("Kilo.png", "kilo.PNG").iter().all(|p| p.conflict == conflict));
        fs::hard_link(root.join("Kilo.png"), root.join("alias.png")).unwrap();
        let aliases = pair("Kilo.png", "alias.png");
        assert!(aliases.iter().all(|p| p.conflict == Some(OutputConflict::Duplicate)));
        assert!(aliases[0].identity.is_some());
        assert_eq!(aliases[0].identity, aliases[1].identity);
        let mut doc = project();
        let mut a = profile(".", ExportTarget::PngSheet);
        a.base_name = "Kilo".into();
        let mut b = a.clone();
        b.base_name = "alias".into();
        b.id = "alias".into();
        doc.manifest.export_profiles = vec![a, b];
        let source = root.join("source.pxp");
        let results = run_profiles(&doc, &doc.manifest.export_profiles, Some(&source), &ExportOptions::default());
        assert!(results.iter().all(|p| !p.success && p.files.is_empty()));
        assert_eq!(fs::read(root.join("Kilo.png")).unwrap(), [1]);
        assert_eq!(fs::read(root.join("alias.png")).unwrap(), [1]);
    }

    #[cfg(windows)]
    #[test]
    fn fix171r2_09_native_approval_pins_existing_file_identity() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let source = root.join("source.pxp");
        let file = root.join("hero.png");
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile(".", ExportTarget::PngSheet)];
        fs::write(&file, b"original").unwrap();
        let version = fs::metadata(&file).unwrap().modified().unwrap();
        let preview = preview_packet(&sync_packet(&doc, &source, None)).unwrap();
        let replacement = root.join("other.png");
        fs::write(&replacement, b"replaced").unwrap();
        File::options().write(true).open(&replacement).unwrap().set_modified(version).unwrap();
        fs::rename(&replacement, &file).unwrap();
        let next = preview_packet(&sync_packet(&doc, &source, None)).unwrap();
        assert_eq!(next[0].version, preview[0].version);
        assert_eq!(next[0].key, preview[0].key);
        assert_ne!(next[0].identity, preview[0].identity);
        assert!(!publish_packet(&sync_packet(&doc, &source, Some(&preview))).unwrap().success);
        assert_eq!(fs::read(&file).unwrap(), b"replaced");
    }

    #[test]
    fn fix171r2_09_sync_never_approves_foreign_assets_even_with_a_dialog_list() {
        for (target, name) in [
            (ExportTarget::GodotSpriteframes, "hero.tres"),
            (ExportTarget::GodotSpriteframes, "hero_pbr.tscn"),
            (ExportTarget::Unity2d, "hero_pbr.prefab"),
            (ExportTarget::Unity2d, "hero_pbr.shader"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("source.pxp");
            let dir = root.path().join("sprites");
            let foreign = dir.join(name);
            let mut doc = project();
            let mut maps = doc.manifest.effective_material_maps().into_owned();
            maps.emission_enabled = true;
            doc.manifest.set_material_maps(maps);
            doc.manifest.export_profiles = vec![profile("sprites", target)];
            fs::create_dir(&dir).unwrap();
            fs::write(&foreign, "user asset").unwrap();
            let protected = preview_request(&sync_packet(&doc, &path, None)).unwrap();
            let ExportPreview::Blocked { error, reserved, .. } = protected else { panic!("approved {name}") };
            assert!(error.contains(name), "{error}");
            assert!(reserved.iter().any(|f| f.path == foreign));
            let dialog = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
            for _ in 0..2 {
                let failed = publish_packet(&sync_packet(&doc, &path, Some(&dialog))).unwrap();
                assert!(!failed.success && failed.files.is_empty());
                assert_eq!(fs::read_to_string(&foreign).unwrap(), "user asset");
                assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            }
            let explicit = publish_packet(&packet(&doc, &path, json!({}), Some(&dialog))).unwrap();
            assert!(explicit.success, "{:?}", explicit.error);
            assert_ne!(fs::read_to_string(&foreign).unwrap(), "user asset");
            let next = preview_packet(&sync_packet(&doc, &path, None)).unwrap();
            let refreshed = publish_packet(&sync_packet(&doc, &path, Some(&next))).unwrap();
            assert!(refreshed.success, "{:?}", refreshed.error);
        }
    }

    #[test]
    fn fix171r2_09_importer_failure_reserves_native_companions_without_approving_them() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let dir = root.path().join("sprites");
        let mut doc = project();
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        doc.manifest.export_profiles = vec![profile("sprites", ExportTarget::Unity2d)];
        let preview = sync_packet(&doc, &path, None);
        let initial = preview_packet(&preview).unwrap();
        assert!(!dir.exists());
        fs::create_dir(&dir).unwrap();
        let meta = dir.join("hero.png.meta");
        for contents in [
            "guid: fdc4a43dbae84743b9d8ec1bbae5d682\nTextureImporter:\n  sRGBTexture: 0\n",
            "guid: 00000000000000000000000000000000\n",
        ] {
            fs::write(&meta, contents).unwrap();
            assert!(preview_packet(&packet(&doc, &path, json!({}), None)).is_err());
            let blocked = preview_request(&preview).unwrap();
            let serialized = serde_json::to_value(&blocked).unwrap();
            assert!(serialized["error"].is_string() && serialized["reserved"].is_array());
            let ExportPreview::Blocked { reserved, .. } = blocked else { panic!("invalid importer") };
            for name in ["hero.png", "hero_e.png", "hero.pixelpen.json", "hero_pbr.prefab"] {
                let claim = reserved.iter().find(|p| p.path == dir.join(name)).unwrap();
                assert!(initial.iter().any(|p| p.key.as_ref() == Some(&claim.key)));
            }
            assert!(!publish_packet(&sync_packet(&doc, &path, Some(&initial))).unwrap().success);
            assert_eq!(fs::read_to_string(&meta).unwrap(), contents);
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
    }

    #[test]
    fn fix171r2_09_batch_pins_the_reviewed_versions_and_file_set() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let dir = root.path().join("sprites");
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("sprites", ExportTarget::GodotSpriteframes)];
        let request = sync_packet(&doc, &path, None);
        let fresh = preview_packet(&request).unwrap();
        assert!(fresh.iter().all(|file| file.key.is_some()));
        assert!(publish_packet(&sync_packet(&doc, &path, Some(&fresh))).unwrap().success);
        let saved = preview_packet(&request).unwrap();
        let image = fs::read(dir.join("hero.png")).unwrap();
        let descriptor = dir.join("hero.tres");
        let original = fs::read(&descriptor).unwrap();
        fs::write(&descriptor, "changed independently").unwrap();
        let failed = publish_packet(&sync_packet(&doc, &path, Some(&saved))).unwrap();
        assert!(!failed.success && failed.files.is_empty());
        assert_eq!(fs::read_to_string(&descriptor).unwrap(), "changed independently");
        assert_eq!(fs::read(dir.join("hero.png")).unwrap(), image);
        assert!(preview_packet(&request).is_err());
        fs::write(&descriptor, original).unwrap();
        let missing = preview_packet(&request).unwrap();
        assert!(!publish_packet(&sync_packet(&doc, &path, Some(&missing[..1]))).unwrap().success);
    }

    #[test]
    fn unity_prefab_reuses_existing_guids_and_respects_review_and_unity_import_settings() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        let preset = profile("sprites", ExportTarget::Unity2d);
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        doc.manifest.export_profiles = vec![preset.clone()];
        let expected = expected_files(&doc, &preset, Some(&path)).unwrap();
        let dir = root.path().join("sprites");
        let prefab = dir.join("hero_pbr.prefab");
        let meta = dir.join("hero.png.meta");
        let preview = || preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        let publish = |review: &[PlannedOutput]| {
            publish_packet(&packet(&doc, &path, json!({}), Some(review))).unwrap().success
        };
        let initial = preview();
        assert!(initial.iter().any(|f| f.path == prefab));
        assert!(initial.iter().any(|f| f.path == meta));
        assert!(!dir.exists());
        fs::create_dir(&dir).unwrap();
        let guid = "fdc4a43dbae84743b9d8ec1bbae5d682";
        let contents = format!("fileFormatVersion: 2\nguid: {guid}\nTextureImporter:\n  userData: keep\n");
        fs::write(&meta, &contents).unwrap();
        assert!(!publish(&initial));
        assert!(!prefab.exists());
        assert!(publish(&preview()));
        assert!(expected.iter().all(|p| p.is_file()));
        let original = fs::read_to_string(&prefab).unwrap();
        assert!(original.contains(guid));
        assert!(original.contains("SpriteRenderer:"));
        assert!(!original.contains("PixelPen.Importer"));
        let fresh = preview();
        assert!(fresh.iter().all(|f| f.path.extension().unwrap() != "meta"));
        assert!(publish(&fresh));
        assert_eq!(fs::read_to_string(&meta).unwrap(), contents);
        assert_eq!(fs::read_to_string(&prefab).unwrap(), original);
        fs::remove_file(&meta).unwrap();
        assert!(!files_fresh(&expected, SystemTime::UNIX_EPOCH));
    }

    #[test]
    fn spriteframes_edits_block_only_the_affected_preset_until_reviewed() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("hero.pxp");
        let dir = root.path().join("godot");
        let frames = dir.join("hero.tres");
        let meta = dir.join("hero.meta.json");
        let mut doc = project();
        let mut unity = profile("unity", ExportTarget::Unity2d);
        unity.id = "other".into();
        doc.manifest.export_profiles = vec![profile("godot", ExportTarget::GodotSpriteframes), unity];
        crate::project_io::write_project(&path, &doc).unwrap();
        let sync = || sync_workspace(root.path(), true, false).unwrap().entries.remove(0);
        let scan = || crate::workspace_scan::scan(root.path()).unwrap().into_iter()
            .find(|entry| entry.kind == WorkspaceAssetKind::Pxp).unwrap().sync_status;
        assert_eq!(sync().status, BatchSyncStatus::Synced);
        assert_eq!(scan(), WorkspaceSyncStatus::Synced);
        assert_eq!(sync().status, BatchSyncStatus::Skipped);
        let record: serde_json::Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
        assert!(record["pixelpenGenerated"]["hero.tres"].is_string());

        // Same length and timestamp. A warm workspace scan must notice the edit.
        let original = fs::read_to_string(&frames).unwrap();
        let time = fs::metadata(&frames).unwrap().modified().unwrap();
        let mut edit = original.clone();
        let speed = edit.find("\"speed\": ").unwrap() + "\"speed\": ".len();
        edit.replace_range(speed..speed + 1, if &original[speed..speed + 1] == "8" { "9" } else { "8" });
        fs::write(&frames, &edit).unwrap();
        File::options().write(true).open(&frames).unwrap().set_modified(time).unwrap();
        assert_eq!(scan(), WorkspaceSyncStatus::Stale);
        let previous = fs::read(&meta).unwrap();
        let atlas = fs::read(dir.join("hero.png")).unwrap();
        for preset in &mut doc.manifest.export_profiles { preset.packing_options.scale = 2; }
        crate::project_io::write_project(&path, &doc).unwrap();
        let report = sync();
        assert_eq!(report.status, BatchSyncStatus::Failed);
        assert_eq!(report.failed_profile_ids, ["local"]);
        assert_eq!(report.code.as_deref(), Some("CONFLICT"));
        assert!(report.error.unwrap().contains("hero.tres"));
        assert_ne!(fs::read(root.path().join("unity/hero.png")).unwrap(), atlas);
        assert_eq!(fs::read(&meta).unwrap(), previous);
        assert_eq!(fs::read(dir.join("hero.png")).unwrap(), atlas);
        assert_eq!(fs::read_to_string(&frames).unwrap(), edit);
        assert!(sync().files.is_empty());

        doc.manifest.export_profiles.truncate(1);
        let files = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        let result = publish_packet(&packet(&doc, &path, json!({}), Some(&files))).unwrap();
        assert!(result.success, "{result:?}");
        assert_ne!(fs::read_to_string(&frames).unwrap(), edit);
        assert_eq!(scan(), WorkspaceSyncStatus::Synced);
        assert_eq!(sync().status, BatchSyncStatus::Skipped);
    }

    #[test]
    fn spriteframes_legacy_upgrade_requires_identical_contents_and_pins_the_group() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("hero.pxp");
        let dir = root.path().join("out");
        let frames = dir.join("hero.tres");
        let meta = dir.join("hero.meta.json");
        let mut doc = project();
        let preset = profile("out", ExportTarget::GodotSpriteframes);
        let options = ExportOptions::default();
        let sync = |project: &Project| run_profile(project, &preset, Some(&path), &options);
        assert!(sync(&doc).success);
        let mut legacy: serde_json::Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
        legacy.as_object_mut().unwrap().remove("pixelpenGenerated");
        fs::write(&meta, legacy.to_string()).unwrap();
        assert!(sync(&doc).success);
        let record: serde_json::Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
        assert!(record["pixelpenGenerated"]["hero.tres"].is_string());
        let original = fs::read(&frames).unwrap();
        fs::write(&meta, legacy.to_string()).unwrap();
        doc.manifest.frames[0].duration_ms += 10;
        let blocked = sync(&doc);
        assert_eq!(blocked.code, Some("CONFLICT"));
        assert!(blocked.files.is_empty());
        assert_eq!(fs::read(&frames).unwrap(), original);
        assert_eq!(fs::read_to_string(&meta).unwrap(), legacy.to_string());
        doc.manifest.frames[0].duration_ms -= 10;
        assert!(sync(&doc).success);
        doc.manifest.frames[0].duration_ms += 10;
        assert!(sync(&doc).success);
        assert_ne!(fs::read(&frames).unwrap(), original);
        let before = fs::read(&meta).unwrap();
        let batch = prepare_batch(&doc, &preset, Some(&path), &options, ExportMode::Sync, None).unwrap();
        fs::write(&frames, "edited during sync").unwrap();
        let mut files = Vec::new();
        assert!(batch.publish(&mut files).is_err());
        assert!(files.is_empty());
        assert_eq!(fs::read_to_string(&frames).unwrap(), "edited during sync");
        assert_eq!(fs::read(&meta).unwrap(), before);
    }

    #[test]
    fn godot_emission_scene_participates_in_preview_sync_and_overwrite_guards() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        let preset = profile("sprites", ExportTarget::GodotSpriteframes);
        doc.manifest.export_profiles = vec![preset.clone()];
        let scene = root.path().join("sprites/hero_pbr.tscn");
        let expected = expected_files(&doc, &preset, Some(&path)).unwrap();
        assert!(expected.contains(&scene));
        let preview = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        assert!(preview.iter().any(|file| file.path == scene && file.size.is_none()));
        assert!(!scene.exists());
        let request = packet(&doc, &path, json!({}), Some(&preview));
        fs::create_dir_all(scene.parent().unwrap()).unwrap();
        fs::write(&scene, "changed after review").unwrap();
        assert!(!publish_packet(&request).unwrap().success);
        assert_eq!(fs::read_to_string(&scene).unwrap(), "changed after review");
        assert!(!scene.with_file_name("hero.png").exists());
        let preview = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        let request = packet(&doc, &path, json!({}), Some(&preview));
        assert!(publish_packet(&request).unwrap().success);
        assert!(fs::read_to_string(&scene).unwrap().starts_with("[gd_scene"));
        assert!(expected.iter().all(|file| file.is_file()));
        fs::remove_file(&scene).unwrap();
        assert!(!files_fresh(&expected, SystemTime::UNIX_EPOCH));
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
    fn fix171r2_07_skin_material_packets_review_and_publish_the_matching_planes() {
        let spec = serde_json::from_value(json!({
            "width": 1, "height": 1, "frames": 1, "layers": ["Body"]
        })).unwrap();
        let mut doc = crate::agent_ops::create_project(spec).unwrap();
        let frame = &doc.manifest.frames[0];
        let id = frame.id.clone();
        doc.cel_store.get_mut(&frame.cels["layer-1"]).unwrap().copy_from_slice(&[255, 0, 0, 64]);
        doc.manifest.palette = vec!["#FF000040".into()];
        doc.manifest.palette_variants = vec![PaletteVariant {
            id: "boost".into(), name: "Boost".into(), colors: vec!["#FF0000".into()],
        }];
        doc.manifest.set_material_maps(crate::schema::MaterialMapsData {
            emission_enabled: true, specular_enabled: true, ..Default::default()
        });
        for split in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("test.pxp");
            let mut preset = profile("out", ExportTarget::PngSheet);
            preset.packing_options.layer_split = if split { LayerSplit::ByTopLevelLayer } else { LayerSplit::Merged };
            doc.manifest.export_profiles = vec![preset];
            let mut base = json!({"cels":{"emission":{(id.clone()):"a"},"specular":{(id.clone()):"b"}}});
            let mut skin = json!({"variantId":"boost","cels":{"emission":{(id.clone()):"c"},"specular":{(id.clone()):"d"}}});
            if split {
                base["rootLayerId"] = json!("layer-1");
                skin["rootLayerId"] = json!("layer-1");
            }
            let wrap = |options, approved, planes: &[u8]| {
                let inner = packet(&doc, &path, options, approved);
                let mut data = b"PXM1".to_vec();
                data.extend_from_slice(&(inner.len() as u32).to_le_bytes());
                data.extend(inner);
                data.extend_from_slice(planes);
                data
            };
            let planes = [255,0,0,64, 0,0,0,64, 255,0,0,255, 0,0,0,255];
            let full = json!({"frame":0, "paletteMode":"variants", "materialBranches":[skin,base]});
            let files = preview_packet(&wrap(full.clone(), None, &planes)).unwrap();
            assert_eq!(files.len(), 6);
            assert!(!root.path().join("out").exists());
            let result = publish_packet(&wrap(full, Some(&files), &planes)).unwrap();
            assert!(result.success, "{result:?}");
            for (suffix, alpha) in [("",64),("_Boost",255)] {
                let part = if split { "_Body" } else { "" };
                for (kind, red) in [("e",255),("s",0)] {
                    let file = root.path().join(format!("out/hero{suffix}{part}_{kind}.png"));
                    assert_eq!(image::open(file).unwrap().to_rgba8().get_pixel(0,0).0, [red,0,0,alpha]);
                }
            }
            let duplicate = json!({"frame":0,"materialBranches":[base,base]});
            assert!(dialog_packet(&wrap(duplicate, None, &planes[..8])).is_err());
            if split {
                let legacy = json!({"frame":0,"variantId":"boost","materialBranches":[base]});
                assert_eq!(preview_packet(&wrap(legacy, None, &planes[8..])).unwrap().len(), 3);
            }
        }
    }

    #[test]
    fn current_frame_sequence_includes_materials_and_a_separate_unscaled_lut() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let mut doc = project();
        // Exercise the untagged "default" filename independently of the sample's animation tags.
        doc.manifest.tags.clear();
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
        // The LUT has one row for the base palette and one per skin, regardless of export scale.
        let palette_rows = 1 + doc.manifest.palette_variants.len() as u32;
        assert_eq!(files[4].size, Some([doc.manifest.palette.len() as u32, palette_rows]));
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
        let review = prepare_batch(&doc, &preset, None, &options, ExportMode::Preview, None).unwrap();
        let batch = prepare_batch(&doc, &preset, None, &options,
            ExportMode::Reviewed(Review::Confirmed(review.outputs)), None).unwrap();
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
        // Review the untracked .tres so this exercises rollback at publication,
        // after the earlier files have already been replaced.
        let doc = project();
        let options = ExportOptions::default();
        let review = prepare_batch(&doc, &preset, None, &options, ExportMode::Preview, None).unwrap();
        let result = execute_profile(&doc, &preset, None, &options,
            ExportMode::Reviewed(Review::Confirmed(review.outputs)), None);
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
    fn fresh_reservation_does_not_guard_an_unrelated_stale_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut reserved_doc = project();
        reserved_doc.manifest.export_profiles = vec![profile("reserved", ExportTarget::PngSheet)];
        let reserved = root.join("reserved.pxp");
        crate::project_io::write_project(&reserved, &reserved_doc).unwrap();

        let mut stale_doc = project();
        stale_doc.manifest.export_profiles = vec![profile("stale-output", ExportTarget::PngSheet)];
        let stale = root.join("stale.pxp");
        crate::project_io::write_project(&stale, &stale_doc).unwrap();
        let choice = |path: &Path, selected: bool| SyncChoice {
            path: path.to_owned(),
            modified_at_ms: crate::recovery::modified_ms(&fs::metadata(path).unwrap()).unwrap(),
            profile_ids: if selected { HashSet::from(["local".into()]) } else { HashSet::new() },
            check_only_ids: if selected { HashSet::new() } else { HashSet::from(["local".into()]) },
        };

        let report = sync_workspace_jobs(
            root,
            true,
            false,
            Some(vec![choice(&reserved, false), choice(&stale, true)]),
        )
        .unwrap();
        let reserved_row = report.entries.iter().find(|entry| entry.path.ends_with("reserved.pxp")).unwrap();
        let stale_row = report.entries.iter().find(|entry| entry.path.ends_with("stale.pxp")).unwrap();
        assert_eq!(reserved_row.status, BatchSyncStatus::Skipped);
        assert_eq!(stale_row.status, BatchSyncStatus::Synced);
        assert!(root.join("stale-output/hero.png").is_file());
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
    fn fix171r2_08_lut_detection_ignores_aseprite_layers_with_engine_suffixes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("source.pxp");
        let mut doc = project();
        let mut preset = profile("assets", ExportTarget::AsepriteJson);
        preset.packing_options.layer_split = LayerSplit::ByTopLevelLayer;
        doc.manifest.layers[0].name = "coat".into();
        for suffix in ["meta", "pixelpen", "ue_anim"] {
            doc.manifest.layers[1].name = format!("coat.{suffix}");
            let result = run_profile(&doc, &preset, Some(&path), &ExportOptions::default());
            assert!(result.success, "{result:?}");
            let expected = expected_files(&doc, &preset, Some(&path)).unwrap();
            assert!(expected.contains(&temp.path().join(format!("assets/hero_coat.{suffix}.json"))));
            assert!(files_fresh(&expected, SystemTime::UNIX_EPOCH), "{suffix}");
        }
    }

    #[test]
    fn fix171r2_08_unity_guid_changes_refresh_bindings_across_warm_scans() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("source.pxp");
        let dir = root.join("assets");
        let mut doc = project();
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.normal_enabled = true;
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        let mut preset = profile("assets", ExportTarget::Unity2d);
        preset.engine_options.unity_urp_lit = Some(true);
        doc.manifest.export_profiles = vec![preset];
        crate::project_io::write_project(&path, &doc).unwrap();
        let sync = || sync_workspace(root, true, true).unwrap().entries.remove(0);
        let scan = || crate::workspace_scan::scan(root).unwrap().into_iter()
            .find(|entry| entry.kind == WorkspaceAssetKind::Pxp).unwrap().sync_status;
        assert_eq!(sync().status, BatchSyncStatus::Synced);
        let script = fs::read_dir(&dir).unwrap().flatten().map(|entry| entry.path())
            .find(|p| p.extension().unwrap() == "cs").unwrap();
        for file in [
            "hero.png", "hero_n.png", "hero_e.png", "hero.pixelpen.json", "hero_pbr.mat",
            "hero_pbr.shader", script.file_name().unwrap().to_str().unwrap(),
        ] {
            assert_eq!(scan(), WorkspaceSyncStatus::Synced);
            let meta = dir.join(format!("{file}.meta"));
            let original = fs::read_to_string(&meta).unwrap();
            let old = crate::exporters::unity::prefab::existing_guid(&meta).unwrap().unwrap();
            let new = uuid::Uuid::new_v4().simple().to_string();
            let edited = original.replace(&old, &new);
            fs::write(&meta, &edited).unwrap();
            let modified = fs::metadata(&meta).unwrap().modified().unwrap();
            assert_eq!(scan(), WorkspaceSyncStatus::Stale, "{file}");
            let result = sync();
            assert_eq!(result.status, BatchSyncStatus::Synced, "{file} {result:?}");
            assert_eq!(fs::read_to_string(&meta).unwrap(), edited);
            assert_eq!(fs::metadata(&meta).unwrap().modified().unwrap(), modified);
            let links = fs::read_to_string(dir.join("hero_pbr.mat")).unwrap()
                + &fs::read_to_string(dir.join("hero_pbr.prefab")).unwrap();
            assert!(links.contains(&new) && !links.contains(&old), "{file}");
            assert_eq!(sync().status, BatchSyncStatus::Skipped);
        }
        let atlas = dir.join("hero.png.meta");
        fs::write(&atlas, fs::read_to_string(&atlas).unwrap() + "  userData: preserve\n").unwrap();
        assert_eq!(scan(), WorkspaceSyncStatus::Synced);
        assert_eq!(sync().status, BatchSyncStatus::Skipped);
    }

    #[test]
    fn fix171r2_08_changed_only_restores_all_three_diffuse_presets_even_without_lut() {
        for (target, suffix) in [
            (ExportTarget::GodotSpriteframes, "meta.json"),
            (ExportTarget::Unity2d, "pixelpen.json"),
            (ExportTarget::UnrealPaper2d, "ue_anim.json"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("source.pxp");
            let dir = temp.path().join("assets");
            let mut doc = project();
            for buffer in doc.cel_store.values_mut() { buffer.fill(0); }
            let preset = profile("assets", target);
            doc.manifest.export_profiles = vec![preset.clone()];
            crate::project_io::write_project(&path, &doc).unwrap();
            let options = ExportOptions { palette_mode: PaletteMode::Lut, ..Default::default() };
            let sync = || sync_workspace(temp.path(), true, true).unwrap().entries.remove(0);
            let scan = || crate::workspace_scan::scan(temp.path()).unwrap().into_iter()
                .find(|entry| entry.kind == WorkspaceAssetKind::Pxp).unwrap().sync_status;
            for remove in [false, true] {
                assert!(run_profile(&doc, &preset, Some(&path), &options).success);
                if remove { fs::remove_file(dir.join("hero_lut.png")).unwrap(); }
                assert_eq!(scan(), WorkspaceSyncStatus::Stale, "{target:?} {remove}");
                if target == ExportTarget::Unity2d && remove {
                    let meta = dir.join("hero.png.meta");
                    let linear = "guid: 1234567890abcdef1234567890abcdef\nTextureImporter:\n  sRGBTexture: 0\n";
                    fs::write(&meta, linear).unwrap();
                    let before = fs::read(dir.join("hero.png")).unwrap();
                    let failed = sync();
                    assert!(failed.error.unwrap().contains("Enable sRGB"));
                    assert_eq!(fs::read_to_string(&meta).unwrap(), linear);
                    assert_eq!(fs::read(dir.join("hero.png")).unwrap(), before);
                    fs::write(&meta, linear.replace("sRGBTexture: 0", "sRGBTexture: 1")).unwrap();
                }
                assert_eq!(sync().status, BatchSyncStatus::Synced);
                let descriptor = fs::read(dir.join(format!("hero.{suffix}"))).unwrap();
                assert!(serde_json::from_slice::<serde_json::Value>(&descriptor).unwrap()["lutImage"].is_null());
                assert_eq!(scan(), WorkspaceSyncStatus::Synced);
                assert_eq!(sync().status, BatchSyncStatus::Skipped);
            }
        }
    }

    #[test]
    fn fix171r2_08_unity_companion_importers_are_checked_through_publication() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.pxp");
        let dir = root.path().join("assets");
        let mut doc = project();
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        maps.normal_enabled = true;
        maps.specular_enabled = true;
        doc.manifest.set_material_maps(maps);
        let mut preset = profile("assets", ExportTarget::Unity2d);
        preset.engine_options.unity_urp_lit = Some(true);
        let options = ExportOptions::default();
        assert!(run_profile(&doc, &preset, Some(&path), &options).success);
        let expected = expected_files(&doc, &preset, Some(&path)).unwrap();
        for (file, field, bad_field) in [
            ("hero_n.png.meta", "textureType: 1", "textureType: 0"),
            ("hero_n.png.meta", "sRGBTexture: 0", "sRGBTexture: 1"),
            ("hero_e.png.meta", "sRGBTexture: 1", "sRGBTexture: 0"),
            ("hero_e.png.meta", "textureType: 0", "textureType: 1"),
            ("hero_s.png.meta", "sRGBTexture: 0", "sRGBTexture: 1"),
        ] {
            let meta = dir.join(file);
            let original = fs::read_to_string(&meta).ok();
            let before = fs::read(dir.join("hero.png")).unwrap();
            let batch = prepare_batch(&doc, &preset, Some(&path), &options, ExportMode::Sync, None).unwrap();
            let contents = original.as_deref().unwrap_or("guid: 1234567890abcdef1234567890abcdef\nTextureImporter:\n  sRGBTexture: 0\n");
            let edit = contents.replace(field, bad_field);
            fs::write(&meta, &edit).unwrap();
            assert!(!files_fresh(&expected, SystemTime::UNIX_EPOCH));
            let mut published = vec![];
            assert!(batch.publish(&mut published).unwrap_err().to_string().contains(file));
            assert!(published.is_empty());
            let failed = run_profile(&doc, &preset, Some(&path), &options);
            assert!(failed.files.is_empty() && failed.error.unwrap().contains(file));
            assert_eq!(fs::read(dir.join("hero.png")).unwrap(), before);
            assert_eq!(fs::read_to_string(&meta).unwrap(), edit);
            fs::write(&meta, contents).unwrap();
            assert!(files_fresh(&expected, SystemTime::UNIX_EPOCH));
        }
    }

    #[test]
    fn fix171r2_08_bad_importer_reserves_atlas_for_sync_retry_workspace_and_macro() {
        use crate::schema::{MacroDef, MacroStep};
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("a.pxp");
        let b = temp.path().join("b.pxp");
        let dir = temp.path().join("assets");
        let mut doc = project();
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        let unity = profile("assets", ExportTarget::Unity2d);
        let mut png = profile("assets", ExportTarget::PngSheet);
        png.id = "png".into();
        let mut safe = png.clone();
        safe.id = "safe".into();
        safe.base_name = "safe".into();
        let options = ExportOptions::default();
        doc.manifest.export_profiles = vec![unity.clone()];
        crate::project_io::write_project(&a, &doc).unwrap();
        doc.manifest.export_profiles = vec![png.clone()];
        crate::project_io::write_project(&b, &doc).unwrap();
        assert!(run_profile(&doc, &unity, Some(&a), &options).success);
        let expected = expected_files(&doc, &unity, Some(&a)).unwrap();
        assert!(files_fresh(&expected, SystemTime::UNIX_EPOCH));
        let meta = dir.join("hero.png.meta");
        let atlas = dir.join("hero.png");
        let original = fs::read_to_string(&meta).unwrap();
        let action = MacroDef { name: "batch".into(), steps: vec![MacroStep::SyncAllProfiles] };
        for (contents, reason) in [
            (original.replace("sRGBTexture: 1", "sRGBTexture: 0"), "Enable sRGB"),
            ("guid: 00000000000000000000000000000000\n".to_owned(), "Invalid Unity GUID"),
        ] {
            fs::write(&meta, &contents).unwrap();
            fs::write(&atlas, b"index atlas").unwrap();
            assert_eq!(expected_files(&doc, &unity, Some(&a)).unwrap(), expected);
            assert!(!files_fresh(&expected, SystemTime::UNIX_EPOCH));
            let alone = run_profile(&doc, &unity, Some(&a), &options);
            assert!(alone.error.as_deref().unwrap().contains(reason), "{alone:?}");
            let result = run_profiles(&doc, [&unity, &png, &safe], Some(&a), &options);
            assert!(result[..2].iter().all(|r| r.files.is_empty() && r.error.as_deref().unwrap().contains("Output conflict")));
            assert!(result[2].success && dir.join("safe.png").is_file());
            for options in [ExportOptions::default(), ExportOptions { frame: Some(1), ..Default::default() }] {
                let retry = run_profile_selection(&doc, [&unity, &png], Some(&a), &options, Some(1));
                assert_eq!(retry.len(), 1);
                assert!(retry[0].error.as_deref().unwrap().contains("hero.png"));
            }
            let report = sync_workspace(temp.path(), true, true).unwrap();
            assert_eq!(report.entries.len(), 2);
            assert!(report.entries.iter().all(|entry| entry.files.is_empty()
                && entry.error.as_deref().unwrap().contains("Output conflict")));
            let entries = crate::macro_runner::execute_path(temp.path(), &action).unwrap();
            assert_eq!(entries.len(), 2);
            assert!(entries.iter().all(|(_, entry)| entry.as_ref().unwrap_err().to_string().contains("Output conflict")));
            assert_eq!(fs::read(&atlas).unwrap(), b"index atlas");
            assert_eq!(fs::read_to_string(&meta).unwrap(), contents);
        }
    }

    #[test]
    fn fix171r2_08_oversized_companion_does_not_release_a_valid_atlas_path() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("source.pxp");
        let doc = project();
        let mut unity = profile("assets", ExportTarget::Unity2d);
        let mut png = profile("assets", ExportTarget::PngSheet);
        unity.base_name = "x".repeat(246);
        png.base_name = unity.base_name.clone();
        png.id = "png".into();
        let result = run_profiles(&doc, [&unity, &png], Some(&path), &ExportOptions::default());
        assert!(result.iter().all(|r| r.files.is_empty() && r.error.as_deref().unwrap().contains("Output conflict")));
        assert!(!temp.path().join("assets").exists());
    }

    #[test]
    fn fix171r2_08_claims_match_selected_frame_layer_tag_and_palette_outputs() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("source.pxp");
        let mut doc = project();
        for buffer in doc.cel_store.values_mut() { buffer.fill(0); }
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        doc.manifest.palette_variants.push(PaletteVariant {
            id: "red".into(), name: "red".into(), colors: doc.manifest.palette.clone(),
        });
        for target in [ExportTarget::Unity2d, ExportTarget::PngSequence, ExportTarget::GodotSpriteframes] {
            for (palette_mode, split) in [
                (PaletteMode::Lut, LayerSplit::ByTag),
                (PaletteMode::Variants, LayerSplit::ByTopLevelLayer),
            ] {
                let mut preset = profile("assets", target);
                preset.packing_options.layer_split = split;
                let options = ExportOptions { frame: Some(0), palette_mode, ..Default::default() };
                let claims = render::output_paths(&doc, &preset, Some(&path), &options).unwrap();
                let preview = prepare_batch(&doc, &preset, Some(&path), &options, ExportMode::Preview, None).unwrap();
                assert_eq!(claims.len(), preview.outputs.len());
                assert!(preview.outputs.iter().all(|out| claims.contains(&out.path)), "{target:?}");
            }
        }
        assert!(!temp.path().join("assets").exists());
    }

    #[test]
    fn fix171r2_08_orphan_material_needs_an_explicitly_requested_and_confirmed_export() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("source.pxp");
        let dir = temp.path().join("assets");
        fs::create_dir(&dir).unwrap();
        let mat = dir.join("hero_pbr.mat");
        let meta = dir.join("hero_pbr.mat.meta");
        // Even a byte-for-byte match with a generated material cannot establish
        // ownership if the only asset present uses an unrelated public shader.
        let user = include_str!("exporters/unity/Emission.mat")
            .replace("__NAME__", "\"hero_pbr\"")
            .replace("__SHADER__", "e0013b33dbcda234aa55a28091249b0b")
            .replace("__ATLAS__", "55555555555555555555555555555555")
            .replace("__NORMAL_SLOT__", "").replace("__INDEXED__", "0")
            .replace("__LUT__", "{fileID: 0}").replace("__EMISSION__", "{fileID: 0}");
        let guid = "guid: 1234567890abcdef1234567890abcdef\n";
        fs::write(&mat, &user).unwrap();
        fs::write(&meta, guid).unwrap();
        let mut doc = project();
        let preset = profile("assets", ExportTarget::Unity2d);
        doc.manifest.export_profiles = vec![preset.clone()];
        assert!(preview_packet(&packet(&doc, &path, json!({}), None)).is_err());
        let mut maps = doc.manifest.effective_material_maps().into_owned();
        maps.emission_enabled = true;
        doc.manifest.set_material_maps(maps);
        let failed = run_profile(&doc, &preset, Some(&path), &ExportOptions::default());
        assert!(failed.files.is_empty() && failed.error.unwrap().contains("Unknown engine asset"));
        assert_eq!(fs::read_to_string(&mat).unwrap(), user);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let preview = preview_packet(&packet(&doc, &path, json!({}), None)).unwrap();
        assert!(preview.iter().any(|file| file.path == mat && file.version.is_some()));
        let confirmed = publish_packet(&packet(&doc, &path, json!({}), Some(&preview))).unwrap();
        assert!(confirmed.success, "{confirmed:?}");
        assert_ne!(fs::read_to_string(&mat).unwrap(), user);
        assert_eq!(fs::read_to_string(&meta).unwrap(), guid);
    }

    #[test]
    fn fix171r2_08_legacy_companions_upgrade_but_internal_edits_survive_sync() {
        for (target, descriptor, asset, old, new) in [
            (ExportTarget::Unity2d, "hero.pixelpen.json", "hero_pbr.mat", "_EmissionStrength: 1", "_EmissionStrength: 2.5"),
            (ExportTarget::Unity2d, "hero.pixelpen.json", "hero_pbr.prefab", "m_SortingOrder: 0", "m_SortingOrder: 37"),
            (ExportTarget::GodotSpriteframes, "hero.meta.json", "hero_pbr.tscn", "texture_filter = 1", "z_index = 37\ntexture_filter = 1"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("source.pxp");
            let dir = temp.path().join("assets");
            let mut doc = project();
            let mut preset = profile("assets", target);
            if target == ExportTarget::GodotSpriteframes {
                preset.engine_options.res_prefix = Some("res://角色/".into());
            }
            // Keep the PXP older than every output, so changed-only CLI sync
            // must detect the asset edit independently of the source timestamp.
            doc.manifest.export_profiles = vec![preset.clone()];
            crate::project_io::write_project(&path, &doc).unwrap();
            if target == ExportTarget::Unity2d {
                preset.engine_options.unity_urp_lit = Some(true);
            }
            let mut maps = doc.manifest.effective_material_maps().into_owned();
            maps.emission_enabled = true;
            // Keep the untracked legacy SpriteFrames identical when disabling
            // emission so that only the edited scene blocks this upgrade.
            maps.normal_enabled = target == ExportTarget::Unity2d;
            doc.manifest.set_material_maps(maps.clone());
            let export = |doc: &Project, preset: &ExportProfile| run_profile(doc, preset, Some(&path), &ExportOptions::default());
            assert!(export(&doc, &preset).success);
            let descriptor = dir.join(descriptor);
            let mut legacy: serde_json::Value = serde_json::from_slice(&fs::read(&descriptor).unwrap()).unwrap();
            assert!(legacy.as_object_mut().unwrap().remove("pixelpenGenerated").is_some());
            fs::write(&descriptor, legacy.to_string()).unwrap();
            let legacy_outputs = expected_files(&doc, &preset, Some(&path)).unwrap();
            maps.emission_enabled = false;
            maps.normal_enabled = false;
            doc.manifest.set_material_maps(maps);
            preset.engine_options.unity_urp_lit = None;
            let expected = expected_files(&doc, &preset, Some(&path)).unwrap();
            for (mode, expected) in [("legacy", legacy_outputs), ("fingerprinted", expected)] {
                assert!(files_fresh(&expected, SystemTime::UNIX_EPOCH), "{asset} {mode}");
                let original = fs::read_to_string(dir.join(asset)).unwrap();
                let edited = original.replace(old, new);
                assert_ne!(original, edited);
                fs::write(dir.join(asset), &edited).unwrap();
                assert!(!files_fresh(&expected, SystemTime::UNIX_EPOCH), "{asset} {mode}");
                let before = fs::read(&descriptor).unwrap();
                let failed = export(&doc, &preset);
                assert!(failed.files.is_empty() && failed.error.as_deref().unwrap().contains(asset), "{mode} {failed:?}");
                let mut stdout = Vec::new();
                let code = crate::cli::run([
                    "--cli".into(), "batch-export".into(), temp.path().as_os_str().to_owned(), "--changed-only".into(),
                ], &mut stdout, &mut Vec::new());
                assert_eq!(code, 1, "{asset} {mode}");
                let stdout = String::from_utf8(stdout).unwrap();
                assert!(stdout.contains("Unknown engine asset"), "{asset} {mode} {stdout}");
                assert_eq!(fs::read_to_string(dir.join(asset)).unwrap(), edited);
                assert_eq!(fs::read(&descriptor).unwrap(), before);
                fs::write(dir.join(asset), &original).unwrap();
                let upgraded = export(&doc, &preset);
                assert!(upgraded.success, "{asset} {mode} {upgraded:?}");
                let record: serde_json::Value = serde_json::from_slice(&fs::read(&descriptor).unwrap()).unwrap();
                assert!(record["pixelpenGenerated"][asset].is_string());
                assert!(record["emissionImage"].is_null());
            }
        }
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
        let preview = prepare_batch(&project, &preset, None, &ExportOptions::default(), ExportMode::Preview, None)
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
