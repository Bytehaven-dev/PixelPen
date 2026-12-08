use std::{
    fs::{self, File},
    io::{BufReader, ErrorKind},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use tauri::{
    ipc::{Request, Response},
    AppHandle, Manager,
};

use crate::{
    project_io::{
        copy_request_body, decode_project_packet, project_response, read_project, run_file,
        write_project_archive, FileResult,
    },
    schema::{valid_storage_id, Project},
    settings::app_data_dir_override,
};

const SNAPSHOT_SUFFIX: &str = ".pxp.bak";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoverySnapshot {
    doc_id: String,
    modified_at_ms: u64,
}

fn directory(app: &AppHandle) -> Result<PathBuf, String> {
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

fn save<P: AsRef<[u8]>>(folder: &Path, doc_id: &str, project: &Project<P>) -> FileResult<()> {
    let path = snapshot_path(folder, doc_id)?;
    fs::create_dir_all(folder)?;
    write_project_archive(&path, project)
}

fn list(folder: &Path) -> FileResult<Vec<RecoverySnapshot>> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut snapshots = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(doc_id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(SNAPSHOT_SUFFIX))
        else {
            continue;
        };
        if !valid_storage_id(doc_id) {
            continue;
        }
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.is_file() {
            let modified_at_ms = metadata
                .modified()?
                .duration_since(UNIX_EPOCH)
                .map_or(0, |age| u64::try_from(age.as_millis()).unwrap_or(u64::MAX));
            snapshots.push(RecoverySnapshot {
                doc_id: doc_id.to_owned(),
                modified_at_ms,
            });
        }
    }
    snapshots.sort_by(|a, b| {
        b.modified_at_ms
            .cmp(&a.modified_at_ms)
            .then_with(|| a.doc_id.cmp(&b.doc_id))
    });
    Ok(snapshots)
}

fn load(folder: &Path, doc_id: &str) -> FileResult<Project> {
    read_project(BufReader::new(File::open(snapshot_path(folder, doc_id)?)?))
}

fn clear(folder: &Path, doc_id: &str) -> FileResult<()> {
    match fs::remove_file(snapshot_path(folder, doc_id)?) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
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
) -> Result<Response, String> {
    let folder = directory(&app)?;
    run_file(move || project_response(&load(&folder, &doc_id)?)).await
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
    fn snapshot_write_list_load_overwrite_and_clear() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("recovery");
        let mut project =
            read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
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
        assert_eq!(load(&folder, doc_id).unwrap(), project);
        assert_eq!(load(&folder, doc_id).unwrap().manifest.version, crate::schema::PROJECT_VERSION);

        project.manifest.name = "未保存的修订".into();
        save(&folder, doc_id, &project).unwrap();
        assert_eq!(list(&folder).unwrap().len(), 1);
        assert_eq!(load(&folder, doc_id).unwrap(), project);
        assert!(save(&folder, "../escape", &project).is_err());
        assert!(load(&folder, "../escape").is_err());
        assert!(clear(&folder, "../escape").is_err());

        clear(&folder, doc_id).unwrap();
        clear(&folder, doc_id).unwrap();
        assert!(list(&folder).unwrap().is_empty());
        assert!(load(&folder, doc_id).is_err());
    }
}
