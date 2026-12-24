use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{BufReader, ErrorKind},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use tauri::{
    AppHandle, Manager,
    ipc::{Request, Response},
};

use crate::{
    project_io::{
        FileResult, copy_request_body, decode_project_packet, project_response, read_project,
        run_file, write_project_archive,
    },
    schema::{Project, valid_storage_id},
    settings::app_data_dir_override,
};

const SNAPSHOT_SUFFIX: &str = ".pxp.bak";
const PREVIOUS_VERSIONS: u8 = 2;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviousVersion {
    version: u8,
    modified_at_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoverySnapshot {
    doc_id: String,
    version: u8,
    modified_at_ms: u64,
    previous: Vec<PreviousVersion>,
}

pub(crate) fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(directory) = app_data_dir_override()? {
        return Ok(directory.join("recovery"));
    }
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("recovery"))
        .map_err(|error| error.to_string())
}

fn snapshot_path(folder: &Path, doc_id: &str) -> FileResult<PathBuf> {
    if !valid_storage_id(doc_id) {
        return Err("恢复文档 ID 无效。".into());
    }
    Ok(folder.join(format!("{doc_id}{SNAPSHOT_SUFFIX}")))
}

fn version_path(path: &Path, version: u8) -> FileResult<PathBuf> {
    match version {
        0 => Ok(path.to_owned()),
        1..=PREVIOUS_VERSIONS => Ok(path.with_extension(format!("bak.{version}"))),
        _ => Err("恢复版本无效。".into()),
    }
}

fn save<P: AsRef<[u8]>>(folder: &Path, doc_id: &str, project: &Project<P>) -> FileResult<()> {
    let path = snapshot_path(folder, doc_id)?;
    fs::create_dir_all(folder)?;
    if !path.try_exists()? {
        return write_project_archive(&path, project);
    }
    // Finish validating and writing the new archive before rotating. Keep the
    // current file readable until the final atomic replace, even on a crash.
    let staging = tempfile::tempdir_in(folder)?;
    let next = staging.path().join("next");
    let old = staging.path().join("old");
    write_project_archive(&next, project)?;
    if fs::hard_link(&path, &old).is_err() {
        fs::copy(&path, &old)?;
    }
    let previous = version_path(&path, 1)?;
    if previous.try_exists()? {
        fs::rename(&previous, version_path(&path, 2)?)?;
    }
    fs::rename(old, previous)?;
    fs::rename(next, path)?;
    Ok(())
}

pub(crate) fn modified_ms(metadata: &fs::Metadata) -> FileResult<u64> {
    Ok(metadata
        .modified()?
        .duration_since(UNIX_EPOCH)
        .map_or(0, |age| u64::try_from(age.as_millis()).unwrap_or(u64::MAX)))
}

fn list(folder: &Path) -> FileResult<Vec<RecoverySnapshot>> {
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
                .push(PreviousVersion {
                    version,
                    modified_at_ms: modified_ms(&metadata)?,
                });
        }
    }
    let mut snapshots = Vec::new();
    for (doc_id, mut previous) in groups {
        previous.sort_by_key(|v| v.version);
        let first = previous.remove(0);
        snapshots.push(RecoverySnapshot {
            doc_id,
            version: first.version,
            modified_at_ms: first.modified_at_ms,
            previous,
        });
    }
    snapshots.sort_by(|a, b| {
        b.modified_at_ms
            .cmp(&a.modified_at_ms)
            .then_with(|| a.doc_id.cmp(&b.doc_id))
    });
    Ok(snapshots)
}

fn load(folder: &Path, doc_id: &str, version: u8) -> FileResult<Project> {
    let path = version_path(&snapshot_path(folder, doc_id)?, version)?;
    read_project(BufReader::new(File::open(path)?))
}

fn clear(folder: &Path, doc_id: &str) -> FileResult<()> {
    let path = snapshot_path(folder, doc_id)?;
    for version in (0..=PREVIOUS_VERSIONS).rev() {
        match fs::remove_file(version_path(&path, version)?) {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn save_recovery_snapshot(
    app: AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let folder = directory(&app)?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, doc_id) = decode_project_packet(&bytes)?;
        let doc_id = doc_id.as_deref().ok_or("缺少恢复文档 ID。")?;
        save(&folder, doc_id, &project)
    })
    .await
}

#[tauri::command]
pub(crate) async fn list_recovery_snapshots(
    app: AppHandle,
) -> Result<Vec<RecoverySnapshot>, String> {
    let folder = directory(&app)?;
    run_file(move || list(&folder)).await
}

#[tauri::command]
pub(crate) async fn load_recovery_snapshot(
    app: AppHandle,
    doc_id: String,
    version: Option<u8>,
) -> Result<Response, String> {
    let folder = directory(&app)?;
    run_file(move || project_response(&load(&folder, &doc_id, version.unwrap_or(0))?)).await
}

#[tauri::command]
pub(crate) async fn clear_recovery_snapshot(app: AppHandle, doc_id: String) -> Result<(), String> {
    let folder = directory(&app)?;
    run_file(move || clear(&folder, &doc_id)).await
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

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
}
