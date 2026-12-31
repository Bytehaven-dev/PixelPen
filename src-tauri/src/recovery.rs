use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{BufReader, ErrorKind, Seek},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock, Weak},
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, State,
    ipc::{Request, Response},
};

use crate::{
    project_io::{
        CommandError, FileResult, Kind, error::checked_lock,
        copy_request_body, decode_project_packet, encode_versioned_packet, file_time_ns,
        project_fingerprint, publication_stamp, read_project, run_file, unpack_agent_snapshot,
        write_archive_with_fingerprint,
    },
    schema::{Project, valid_storage_id},
    settings::app_data_dir_override,
};

mod transaction;
use transaction::Moves;

const SNAPSHOT_SUFFIX: &str = ".pxp.bak";
const PREVIOUS_VERSIONS: u8 = 2;
const RECOVERY_CHANGED: &str = "PIXELPEN_RECOVERY_CHANGED";
// A lease excludes other processes. Within this process reserve each affected
// archive in stable order. Never hold the registry while waiting or doing I/O.
static DOCUMENTS: Mutex<BTreeMap<PathBuf, Weak<Mutex<()>>>> = Mutex::new(BTreeMap::new());
// A directory scan must not see a half-rotated set. Independent publications
// share this gate. Encoding, preview reads and fingerprinting need no scan lock.
static INVENTORY: RwLock<()> = RwLock::new(());
const LOCK_ERROR: &str = "Recovery lock unavailable";

fn with_documents<'a, T>(
    folder: &Path,
    ids: impl IntoIterator<Item = &'a str>,
    work: impl FnOnce() -> FileResult<T>,
) -> FileResult<T> {
    let paths = ids.into_iter().map(|id| snapshot_path(folder, &id.to_ascii_lowercase()))
        .collect::<FileResult<BTreeSet<_>>>()?;
    let locks: Vec<_> = {
        let mut registry = checked_lock(DOCUMENTS.lock(), "recovery.documents", LOCK_ERROR)?;
        registry.retain(|_, weak| weak.strong_count() > 0);
        paths.into_iter().map(|path| {
            let slot = registry.entry(path).or_default();
            slot.upgrade().unwrap_or_else(|| {
                let lock = Arc::new(Mutex::new(()));
                *slot = Arc::downgrade(&lock);
                lock
            })
        }).collect()
    };
    let _guards = locks.iter().map(|lock| checked_lock(lock.lock(), "recovery.document", LOCK_ERROR))
        .collect::<Result<Vec<_>, _>>()?;
    work()
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviousVersion {
    version: u8,
    modified_at_ms: u64,
    stamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoverySnapshot {
    doc_id: String,
    version: u8,
    modified_at_ms: u64,
    stamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
    previous: Vec<PreviousVersion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Removal {
    doc_id: String,
    expected_versions: Option<Vec<PreviousVersion>>,
}

pub(crate) fn directory(app: &AppHandle) -> FileResult<PathBuf> {
    if let Some(directory) = app_data_dir_override()? {
        return Ok(directory.join("recovery"));
    }
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("recovery"))
        .map_err(|source| Kind::Io.caused_by(source.to_string(), source))
}

fn snapshot_path(folder: &Path, doc_id: &str) -> FileResult<PathBuf> {
    if !valid_storage_id(doc_id) {
        return Err(Kind::InvalidInput.error("恢复文档 ID 无效。"));
    }
    Ok(folder.join(format!("{doc_id}{SNAPSHOT_SUFFIX}")))
}

fn version_path(path: &Path, version: u8) -> FileResult<PathBuf> {
    match version {
        0 => Ok(path.to_owned()),
        1..=PREVIOUS_VERSIONS => Ok(path.with_extension(format!("bak.{version}"))),
        _ => Err(Kind::InvalidInput.error("恢复版本无效。")),
    }
}

// Rotation replaces the archive. Lock a stable sibling for the lifetime of the draft.
// A crash closes the handle, so the next process can claim the surviving draft.
struct RecoveryOwners(Mutex<BTreeMap<PathBuf, File>>);
static OWNERS: RecoveryOwners = RecoveryOwners(Mutex::new(BTreeMap::new()));

#[derive(PartialEq, Eq)]
enum Lease {
    Acquired,
    Held,
    Detached,
}

impl RecoveryOwners {
    fn lease_path(folder: &Path, doc_id: &str) -> FileResult<PathBuf> {
        Ok(snapshot_path(folder, &doc_id.to_ascii_lowercase())?.with_extension("lease"))
    }

    fn claim(&self, folder: &Path, doc_id: &str) -> FileResult<Lease> {
        let key = Self::lease_path(folder, doc_id)?;
        let mut held = checked_lock(self.0.lock(), "recovery.owners", LOCK_ERROR)?;
        if held.contains_key(&key) {
            return Ok(Lease::Held);
        }
        fs::create_dir_all(folder)?;
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&key)?;
        match file.try_lock() {
            Ok(()) => {
                held.insert(key, file);
                Ok(Lease::Acquired)
            }
            Err(fs::TryLockError::WouldBlock) => Ok(Lease::Detached),
            Err(fs::TryLockError::Error(error)) => Err(error.into()),
        }
    }

    fn require(&self, folder: &Path, doc_id: &str) -> FileResult<()> {
        if self.claim(folder, doc_id)? == Lease::Detached {
            return Err(Kind::RecoveryInUse.error("PIXELPEN_RECOVERY_IN_USE"));
        }
        Ok(())
    }

    fn remove(&self, folder: &Path, removals: &[Removal]) -> FileResult<()> {
        let mut leases = BTreeMap::new();
        let result = (|| {
            for row in removals {
                let id = row.doc_id.as_str();
                let path = snapshot_path(folder, id)?;
                if leases.contains_key(id) {
                    return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
                }
                if row.expected_versions.is_none() && !path.with_extension("lease").try_exists()?
                    && slots(&path, false)?.is_empty()
                {
                    continue;
                }
                let lease = self.claim(folder, id)?;
                if lease == Lease::Detached {
                    return Err(Kind::RecoveryInUse.error("PIXELPEN_RECOVERY_IN_USE"));
                }
                leases.insert(id, lease);
            }
            let mut files = Vec::new();
            for row in removals.iter().filter(|r| leases.contains_key(r.doc_id.as_str())) {
                let path = snapshot_path(folder, &row.doc_id)?;
                let current = slots(&path, false)?;
                let reviewed = row.expected_versions.as_deref();
                if let Some(versions) = reviewed
                    && (versions.is_empty() || versions.len() != current.len()
                        || versions.iter().zip(&current).any(|(v, actual)| {
                            v.fingerprint.is_none() || !actual.matches(v)
                        }))
                {
                    return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
                }
                for (i, v) in current.iter().enumerate() {
                    files.push((version_path(&path, v.version)?, reviewed.map(|values| &values[i])));
                }
            }
            if files.is_empty() {
                return Ok(());
            }
            let _inventory = checked_lock(INVENTORY.read(), "recovery.inventory.read", LOCK_ERROR)?;
            Moves::run(tempfile::tempdir_in(folder)?, |txn| {
                for (file, expected) in files {
                    let parked = txn.park(&file)?;
                    // Check the exact bytes we moved, closing the window between
                    // review and rename even if the old timestamps were preserved.
                    if let Some(expected) = expected
                        && fingerprint(&mut File::open(parked)?)? != expected.fingerprint.as_deref().ok_or_else(|| Kind::RecoveryChanged.error(RECOVERY_CHANGED))?
                    {
                        return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
                    }
                }
                Ok(())
            })
        })();
        // A failed discard must neither steal another window's draft nor
        // release a lease that still belongs to an open recovered tab.
        for (id, lease) in leases {
            if result.is_ok() || lease == Lease::Acquired {
                self.release(folder, id)?;
            }
        }
        result
    }

    fn release(&self, folder: &Path, doc_id: &str) -> FileResult<()> {
        let key = Self::lease_path(folder, doc_id)?;
        let mut held = checked_lock(self.0.lock(), "recovery.owners", LOCK_ERROR)?;
        // Drop the locked handle before removing on Windows so the lease path
        // is not left delete-pending; a leftover unlocked lease is harmless.
        if let Some(file) = held.remove(&key) {
            drop(file);
            let _ = fs::remove_file(&key);
        }
        Ok(())
    }
}

// Only accepted steps may enter the recovery list, including its older versions.
// A staged archive lives outside the list and is dropped on rejection.
struct StagedArchive {
    directory: tempfile::TempDir,
    digest: u64,
}

#[derive(Clone, Default)]
pub(crate) struct AgentStages(Arc<Mutex<BTreeMap<String, StagedArchive>>>);

fn stage<P: AsRef<[u8]>>(folder: &Path, project: &Project<P>) -> FileResult<(tempfile::TempDir, u64)> {
    fs::create_dir_all(folder)?;
    let staging = tempfile::tempdir_in(folder)?;
    let digest = write_archive_with_fingerprint(&staging.path().join("next"), project)?;
    Ok((staging, digest))
}

fn publish(path: &Path, staging: tempfile::TempDir) -> FileResult<()> {
    let _inventory = checked_lock(INVENTORY.read(), "recovery.inventory.read", LOCK_ERROR)?;
    let next = staging.path().join("next");
    if !path.try_exists()? {
        transaction::rename_with_retry(&next, path)?;
        return Ok(());
    }
    // Keep the current file readable until the final atomic replace.
    let old = staging.path().join("old");
    if fs::hard_link(path, &old).is_err() {
        fs::copy(path, &old)?;
    }
    let previous = version_path(path, 1)?;
    Moves::run(staging, |txn| {
        if previous.try_exists()? {
            let oldest = version_path(path, 2)?;
            if oldest.try_exists()? {
                txn.park(&oldest)?;
            }
            txn.rename(&previous, &oldest)?;
        }
        txn.rename(&old, &previous)?;
        transaction::rename_with_retry(&next, path)?;
        Ok(())
    })
}

/// Stage an already decoded Agent step candidate for the same ownership check
/// and atomic publish used by `saveAgentDraft`. The pending request retains
/// its immutable project until the editor confirms ownership.
pub(crate) fn stage_agent_project<P: AsRef<[u8]>>(
    app: &AppHandle,
    stages: &AgentStages,
    doc_id: &str,
    project: &Project<P>,
) -> FileResult<()> {
    let folder = directory(app)?;
    stage_agent_project_in(&folder, stages, doc_id, project)
}

fn stage_agent_project_in<P: AsRef<[u8]>>(
    folder: &Path,
    stages: &AgentStages,
    doc_id: &str,
    project: &Project<P>,
) -> FileResult<()> {
    if !doc_id.starts_with("agent-") || !valid_storage_id(doc_id) {
        return Err(Kind::InvalidInput.error("Agent 草稿 ID 无效。"));
    }
    with_documents(folder, [doc_id], || {
        let (directory, digest) = stage(folder, project)?;
        // Never replace an undecided candidate from an earlier request.
        let mut pending = checked_lock(stages.0.lock(), "recovery.stages", "Agent 草稿暂存异常。")?;
        let std::collections::btree_map::Entry::Vacant(slot) = pending.entry(doc_id.to_owned()) else {
            return Err(Kind::Busy.error("BUSY: An Agent draft is awaiting publication."));
        };
        slot.insert(StagedArchive { directory, digest });
        Ok(())
    })
}

fn save<P: AsRef<[u8]>>(folder: &Path, doc_id: &str, project: &Project<P>) -> FileResult<String> {
    let path = snapshot_path(folder, doc_id)?;
    with_documents(folder, [doc_id], || {
        let (archive, digest) = stage(folder, project)?;
        OWNERS.require(folder, doc_id)?;
        publish(&path, archive)?;
        Ok(format!("{digest:016x}"))
    })
}

pub(crate) fn modified_ms(metadata: &fs::Metadata) -> FileResult<u64> {
    Ok(metadata
        .modified()?
        .duration_since(UNIX_EPOCH)
        .map_or(0, |age| u64::try_from(age.as_millis()).unwrap_or(u64::MAX)))
}

fn version_info(version: u8, metadata: &fs::Metadata) -> FileResult<PreviousVersion> {
    // Rotation reuses the same slot numbers. Keep sub-millisecond precision
    // across the JS bridge without decoding every project on startup.
    let modified = file_time_ns(metadata.modified()?);
    let created = metadata.created().map(file_time_ns).unwrap_or_default();
    Ok(PreviousVersion {
        version,
        modified_at_ms: modified_ms(metadata)?,
        stamp: format!("{modified}:{created}:{}", metadata.len()),
        fingerprint: None,
    })
}

impl PreviousVersion {
    fn matches(&self, expected: &Self) -> bool {
        self.version == expected.version && self.stamp == expected.stamp
            && self.modified_at_ms == expected.modified_at_ms
    }
}

fn fingerprint(file: &mut File) -> FileResult<String> {
    let before = publication_stamp(file)?;
    let digest = project_fingerprint(file)?;
    if before != publication_stamp(file)? {
        return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
    }
    Ok(format!("{digest:016x}"))
}

fn slots(path: &Path, with_content: bool) -> FileResult<Vec<PreviousVersion>> {
    let mut current = Vec::new();
    for version in 0..=PREVIOUS_VERSIONS {
        let slot = version_path(path, version)?;
        let metadata = match fs::symlink_metadata(&slot) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED)),
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        let mut info = version_info(version, &metadata)?;
        if with_content {
            let mut file = File::open(&slot)?;
            info.fingerprint = Some(fingerprint(&mut file)?);
            if !info.matches(&version_info(version, &file.metadata()?)?)
                || publication_stamp(&file)? != publication_stamp(&File::open(&slot)?)?
            {
                return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
            }
        }
        current.push(info);
    }
    Ok(current)
}

fn list(folder: &Path) -> FileResult<Vec<RecoverySnapshot>> {
    let _inventory = checked_lock(INVENTORY.write(), "recovery.inventory.write", LOCK_ERROR)?;
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    // Enumerate the surviving files, even when the newest archive is missing.
    let mut groups: BTreeMap<String, Vec<PreviousVersion>> = BTreeMap::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((doc_id, suffix)) = name.split_once(SNAPSHOT_SUFFIX) else {
            continue;
        };
        if !valid_storage_id(doc_id) {
            continue;
        }
        let version = match suffix.as_bytes() {
            [] => 0,
            [b'.', digit @ b'1'..=b'9'] if digit - b'0' <= PREVIOUS_VERSIONS => digit - b'0',
            _ => continue,
        };
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.is_file() {
            groups
                .entry(doc_id.to_owned())
                .or_default()
                .push(version_info(version, &metadata)?);
        }
    }
    Ok(group_snapshots(groups))
}

fn group_snapshots(groups: BTreeMap<String, Vec<PreviousVersion>>) -> Vec<RecoverySnapshot> {
    let mut snapshots = Vec::new();
    for (doc_id, mut previous) in groups {
        if previous.is_empty() { continue; }
        previous.sort_by_key(|v| v.version);
        let first = previous.remove(0);
        snapshots.push(RecoverySnapshot {
            doc_id,
            version: first.version,
            modified_at_ms: first.modified_at_ms,
            stamp: first.stamp,
            fingerprint: first.fingerprint,
            previous,
        });
    }
    snapshots.sort_by(|a, b| {
        b.modified_at_ms
            .cmp(&a.modified_at_ms)
            .then_with(|| a.doc_id.cmp(&b.doc_id))
    });
    snapshots
}

#[cfg(test)]
fn load(folder: &Path, doc_id: &str, version: u8) -> FileResult<Project> {
    let path = version_path(&snapshot_path(folder, doc_id)?, version)?;
    read_project(BufReader::new(File::open(path)?))
}

// The preview's fingerprint travels in the existing optional packet version
// field. Decode from the same handle that supplied the fingerprint.
fn load_packet(
    folder: &Path, doc_id: &str, version: u8, owner: Option<&str>, expected: Option<&PreviousVersion>,
) -> FileResult<Vec<u8>> {
    let path = version_path(&snapshot_path(folder, doc_id)?, version)?;
    let mut file = match File::open(&path) {
        Err(e) if expected.is_some() && e.kind() == ErrorKind::NotFound => return Err(Kind::RecoveryChanged.caused_by(RECOVERY_CHANGED, e)),
        result => result?,
    };
    let before = publication_stamp(&file)?;
    let digest = fingerprint(&mut file)?;
    if let Some(expected) = expected
        && (!version_info(version, &file.metadata()?)?.matches(expected)
            || expected.fingerprint.as_ref().is_some_and(|v| v != &digest))
    {
        return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
    }
    file.rewind()?;
    let project = read_project(BufReader::new(&file))?;
    if before != publication_stamp(&File::open(path)?)? {
        return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
    }
    encode_versioned_packet(&project, owner, Some(digest))
}

#[cfg(test)]
fn clear(folder: &Path, doc_id: &str) -> FileResult<()> {
    OWNERS.remove(folder, &[Removal { doc_id: doc_id.to_owned(), expected_versions: None }])
}

#[tauri::command]
pub(crate) async fn save_recovery_snapshot(
    app: AppHandle,
    stages: State<'_, AgentStages>,
    request: Request<'_>,
) -> Result<Option<String>, CommandError> {
    let folder = directory(&app)?;
    let bytes = copy_request_body(request)?;
    let stages = stages.inner().clone();
    run_file(move || {
        let bytes = unpack_agent_snapshot(bytes)?;
        let (project, doc_id) = decode_project_packet(&bytes)?;
        let doc_id = doc_id.as_deref().ok_or_else(|| Kind::InvalidInput.error("缺少恢复文档 ID。"))?;
        // ':' is not a valid storage ID character. Ordinary saves of a recovered
        // agent-* document must still use the normal immediate save path.
        if let Some(id) = doc_id.strip_prefix("stage:") {
            stage_agent_project_in(&folder, &stages, id, &project)?;
            return Ok(None);
        }
        save(&folder, doc_id, &project).map(Some)
    }).await
}

fn resolve_stage(folder: &Path, stages: &AgentStages, doc_id: &str, accept: bool) -> FileResult<Option<String>> {
    with_documents(folder, [doc_id], || {
        let archive = checked_lock(stages.0.lock(), "recovery.stages", "Agent 草稿暂存异常。")?
            .remove(doc_id).ok_or_else(|| Kind::InvalidInput.error("Agent 暂存草稿不存在。"))?;
        if accept {
            OWNERS.require(folder, doc_id)?;
            publish(&snapshot_path(folder, doc_id)?, archive.directory)?;
            // Bind the receipt to these exact archive bytes after publication.
            // A later scan could already be looking at a different slot.
            return Ok(Some(format!("{:016x}", archive.digest)));
        }
        Ok(None)
    })
}

#[tauri::command]
pub(crate) async fn resolve_agent_snapshot(
    app: AppHandle,
    stages: State<'_, AgentStages>,
    doc_id: String,
    accept: bool,
) -> Result<Option<String>, CommandError> {
    let stages = stages.inner().clone();
    let folder = directory(&app)?;
    run_file(move || resolve_stage(&folder, &stages, &doc_id, accept)).await
}

#[tauri::command]
pub(crate) async fn list_recovery_snapshots(
    app: AppHandle,
    fingerprint_ids: Option<Vec<String>>,
) -> Result<Vec<RecoverySnapshot>, CommandError> {
    let folder = directory(&app)?;
    run_file(move || {
        let Some(ids) = fingerprint_ids else { return list(&folder); };
        with_documents(&folder, ids.iter().map(String::as_str), || {
            let mut groups = BTreeMap::new();
            for id in &ids {
                let versions = slots(&snapshot_path(&folder, id)?, true)?;
                groups.insert(id.clone(), versions);
            }
            Ok(group_snapshots(groups))
        })
    }).await
}

#[tauri::command]
pub(crate) async fn load_recovery_snapshot(
    app: AppHandle,
    doc_id: String,
    version: Option<u8>,
    claim: Option<bool>,
    expected: Option<PreviousVersion>,
) -> Result<Response, CommandError> {
    let folder = directory(&app)?;
    run_file(move || with_documents(&folder, [doc_id.as_str()], || {
        // Preview and older branches never acquire a lease. Another instance's
        // active draft remains readable, but must open with a new document ID.
        let lease = if claim == Some(true) {
            OWNERS.claim(&folder, &doc_id)?
        } else {
            Lease::Detached
        };
        let id = (lease != Lease::Detached).then_some(doc_id.as_str());
        let packet = load_packet(&folder, &doc_id, version.unwrap_or(0), id, expected.as_ref());
        if packet.is_err() && lease == Lease::Acquired {
            OWNERS.release(&folder, &doc_id)?;
        }
        packet.map(Response::new)
    }))
    .await
}

#[tauri::command]
pub(crate) async fn clear_recovery_snapshot(
    app: AppHandle,
    doc_id: String,
    expected_versions: Option<Vec<PreviousVersion>>,
    additional: Option<Vec<Removal>>,
) -> Result<(), CommandError> {
    let folder = directory(&app)?;
    let mut removals = vec![Removal { doc_id, expected_versions }];
    removals.extend(additional.unwrap_or_default());
    run_file(move || with_documents(&folder, removals.iter().map(|row| row.doc_id.as_str()),
        || OWNERS.remove(&folder, &removals))).await
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    fn reviewed(folder: &Path, id: &str) -> Removal {
        Removal {
            doc_id: id.into(),
            expected_versions: Some(slots(&snapshot_path(folder, id).unwrap(), true).unwrap()),
        }
    }

    #[test]
    fn poisoned_ownership_is_not_a_detached_lease_and_cannot_discard_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let owners = RecoveryOwners(Mutex::new(BTreeMap::new()));
        let file = snapshot_path(dir.path(), "snapshot").unwrap();
        fs::write(&file, b"draft").unwrap();
        let _ = std::panic::catch_unwind(|| {
            let _guard = owners.0.lock().unwrap();
            panic!("simulated interrupted owner update");
        });
        let error = owners.require(dir.path(), "snapshot").unwrap_err();
        assert_eq!(error.code(), "INTERNAL");
        let error = owners.remove(dir.path(), &[Removal {
            doc_id: "snapshot".into(), expected_versions: None,
        }]).unwrap_err();
        assert_eq!(error.code(), "INTERNAL");
        assert_eq!(fs::read(file).unwrap(), b"draft");
    }

    #[test]
    fn review_and_preview_check_content_even_when_the_stamp_and_slot_are_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let data = include_bytes!("../assets/fox.pxp");
        let first = folder.join("first.pxp.bak");
        let older = folder.join("last.pxp.bak.1");
        fs::write(&first, data).unwrap();
        fs::write(&older, data).unwrap();
        let batch = [reviewed(folder, "first"), reviewed(folder, "last")];
        let before = &batch[1].expected_versions.as_ref().unwrap()[0];
        assert!(load_packet(folder, "last", 1, None, Some(before)).is_ok());
        let mtime = older.metadata().unwrap().modified().unwrap();
        let mut changed = data.to_vec();
        changed[0] ^= 1;
        fs::write(&older, &changed).unwrap();
        File::options().write(true).open(&older).unwrap().set_modified(mtime).unwrap();
        let new = reviewed(folder, "last");
        let after = &new.expected_versions.as_ref().unwrap()[0];
        assert!(before.matches(after));
        assert_ne!(before.fingerprint, after.fingerprint);
        assert_eq!(load_packet(folder, "last", 1, None, Some(before)).unwrap_err().to_string(), RECOVERY_CHANGED);
        let error = OWNERS.remove(folder, &batch).unwrap_err();
        assert_eq!(error.code(), "RECOVERY_CHANGED");
        assert_eq!(error.to_string(), RECOVERY_CHANGED);
        assert_eq!(fs::read(&first).unwrap(), data);
        assert_eq!(fs::read(&older).unwrap(), changed);
        assert_eq!(fs::read_dir(folder).unwrap().count(), 2);
        OWNERS.remove(folder, &[reviewed(folder, "first"), new]).unwrap();
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
    }

    #[cfg(windows)]
    fn block_rename(path: &Path) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        File::options().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(path).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn failed_rotations_and_batch_discards_restore_every_archive_then_retry() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let mut project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        for id in ["a", "b"] {
            for name in ["oldest", "earlier", "current"] {
                project.manifest.name = name.into();
                let published = save(folder, id, &project).unwrap();
                let listed = reviewed(folder, id).expected_versions.unwrap();
                assert_eq!(listed[0].fingerprint.as_ref().unwrap(), &published);
            }
        }
        let batch = [reviewed(folder, "a"), reviewed(folder, "b")];
        let reader = block_rename(&folder.join("b.pxp.bak"));
        project.manifest.name = "next".into();
        for _ in 0..2 {
            assert!(save(folder, "b", &project).is_err());
            assert!(OWNERS.remove(folder, &batch).is_err());
            for original in &batch {
                assert_eq!(reviewed(folder, &original.doc_id).expected_versions, original.expected_versions);
            }
        }
        drop(reader);
        save(folder, "b", &project).unwrap();
        for (slot, expected) in ["next", "current", "earlier"].iter().enumerate() {
            assert_eq!(&load(folder, "b", slot as u8).unwrap().manifest.name, expected);
        }
        OWNERS.remove(folder, &[reviewed(folder, "a"), reviewed(folder, "b")]).unwrap();
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
    }

    #[test]
    fn earlier_versions_are_listed_without_the_latest_archive() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let data = include_bytes!("../assets/fox.pxp");
        for name in [
            "a.pxp.bak.1",
            "a.pxp.bak.2",
            "b.pxp.bak.2",
            "noise.pxp.bak.03",
            "c.pxp.bak.0",
        ] {
            fs::write(folder.join(name), data).unwrap();
        }
        let rows = list(folder).unwrap();
        assert_eq!(rows.len(), 2);
        let first = rows.iter().find(|s| s.doc_id == "a").unwrap();
        assert_eq!(first.version, 1);
        assert_eq!(first.previous.len(), 1);
        assert_eq!(first.previous[0].version, 2);
        let second = rows.iter().find(|s| s.doc_id == "b").unwrap();
        assert_eq!(second.version, 2);
        assert!(load(folder, &second.doc_id, second.version).is_ok());
        clear(folder, &first.doc_id).unwrap();
        assert_eq!(list(folder).unwrap().len(), 1);
    }

    #[test]
    fn snapshot_write_list_load_overwrite_and_clear() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("recovery");
        let mut project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        project.manifest.audio_track = Some(crate::schema::AudioTrackRef {
            path: "./sfx.ogg".into(),
            offset_ms: -10.0,
            volume: 0.5,
            muted: true,
        });
        let doc_id = "recovery-test_01";

        assert!(list(&folder).unwrap().is_empty());
        save(&folder, doc_id, &project).unwrap();
        assert!(folder.join("recovery-test_01.pxp.bak").is_file());
        let entries = list(&folder).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].doc_id, doc_id);
        assert!(entries[0].modified_at_ms > 0);
        assert_eq!(load(&folder, doc_id, 0).unwrap(), project);
        assert_eq!(
            load(&folder, doc_id, 0).unwrap().manifest.version,
            crate::schema::PROJECT_VERSION
        );

        project.manifest.name = "未保存的修订".into();
        save(&folder, doc_id, &project).unwrap();
        assert_eq!(list(&folder).unwrap().len(), 1);
        assert_eq!(load(&folder, doc_id, 0).unwrap(), project);
        assert!(save(&folder, "../escape", &project).is_err());
        assert!(load(&folder, "../escape", 0).is_err());
        assert!(clear(&folder, "../escape").is_err());

        for name in ["second", "third", "fourth"] {
            project.manifest.name = name.into();
            save(&folder, doc_id, &project).unwrap();
        }
        assert_eq!(list(&folder).unwrap()[0].previous.len(), 2);
        assert_eq!(load(&folder, doc_id, 0).unwrap().manifest.name, "fourth");
        fs::write(snapshot_path(&folder, doc_id).unwrap(), b"broken").unwrap();
        assert!(load(&folder, doc_id, 0).is_err());
        assert_eq!(load(&folder, doc_id, 1).unwrap().manifest.name, "third");
        assert_eq!(load(&folder, doc_id, 2).unwrap().manifest.name, "second");
        assert!(load(&folder, doc_id, 3).is_err());

        clear(&folder, doc_id).unwrap();
        clear(&folder, doc_id).unwrap();
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        assert!(list(&folder).unwrap().is_empty());
        assert!(load(&folder, doc_id, 0).is_err());
    }

    #[test]
    fn independent_archives_can_publish_while_an_overlapping_batch_waits() {
        use std::{sync::mpsc, thread, time::Duration};
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let (enter, events) = mpsc::channel();
        thread::scope(|scope| {
            with_documents(folder, ["b", "a"], || {
                scope.spawn(|| with_documents(folder, ["a", "b"], || {
                    enter.send("batch").unwrap();
                    Ok(())
                }).unwrap());
                scope.spawn(|| with_documents(folder, ["c"], || {
                    enter.send("independent").unwrap();
                    Ok(())
                }).unwrap());
                assert_eq!(events.recv_timeout(Duration::from_secs(5)).unwrap(), "independent");
                assert!(events.try_recv().is_err());
                Ok(())
            }).unwrap();
            assert_eq!(events.recv_timeout(Duration::from_secs(5)).unwrap(), "batch");
        });
    }

    #[test]
    fn withdrawn_or_duplicate_stage_cannot_override_an_accepted_archive() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let stages = AgentStages::default();
        let doc = "agent-retry";
        let mut project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        project.manifest.name = "base".into();
        save(folder, doc, &project).unwrap();
        let previous = reviewed(folder, doc);
        project.manifest.name = "withdrawn".into();
        stage_agent_project_in(folder, &stages, doc, &project).unwrap();
        project.manifest.name = "retry".into();
        assert!(stage_agent_project_in(folder, &stages, doc, &project).is_err());
        assert_eq!(resolve_stage(folder, &stages, doc, false).unwrap(), None);
        assert!(resolve_stage(folder, &stages, doc, true).is_err());
        assert_eq!(reviewed(folder, doc).expected_versions, previous.expected_versions);
        #[cfg(windows)]
        {
            let reader = block_rename(&snapshot_path(folder, doc).unwrap());
            stage_agent_project_in(folder, &stages, doc, &project).unwrap();
            assert!(resolve_stage(folder, &stages, doc, true).is_err());
            drop(reader);
            assert_eq!(reviewed(folder, doc).expected_versions, previous.expected_versions);
        }
        stage_agent_project_in(folder, &stages, doc, &project).unwrap();
        let digest = resolve_stage(folder, &stages, doc, true).unwrap().unwrap();
        let latest = slots(&snapshot_path(folder, doc).unwrap(), true).unwrap();
        assert_eq!(latest[0].fingerprint.as_deref(), Some(digest.as_str()));
        assert_ne!(latest[0].fingerprint, latest[1].fingerprint);
        assert_eq!(load(folder, doc, 0).unwrap().manifest.name, "retry");
        assert_eq!(load(folder, doc, 1).unwrap().manifest.name, "base");
        assert!(load(folder, doc, 2).is_err());
        clear(folder, doc).unwrap();
    }

    #[test]
    fn staged_agent_project_uses_the_shared_archive_queue_and_publish_path() {
        let folder = tempfile::tempdir().unwrap();
        let project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        let stages = AgentStages::default();
        let shared = stages.clone();
        let doc_id = "agent-staged";
        assert!(stage_agent_project_in(folder.path(), &stages, "../escape", &project).is_err());
        stage_agent_project_in(folder.path(), &stages, doc_id, &project).unwrap();
        assert!(shared.0.lock().unwrap().contains_key(doc_id));
        let archive = stages.0.lock().unwrap().remove(doc_id).unwrap();
        publish(&snapshot_path(folder.path(), doc_id).unwrap(), archive.directory).unwrap();
        assert_eq!(load(folder.path(), doc_id, 0).unwrap(), project);
    }
}
