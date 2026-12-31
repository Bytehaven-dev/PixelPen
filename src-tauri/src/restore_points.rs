use std::{
    fs::{self, File},
    io::{BufReader, ErrorKind, Read},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle,
    ipc::{Request, Response},
};

use crate::{
    project_io::{
        CommandError, FileResult, Kind, atomic_write, copy_request_body, decode_project_packet,
        project_response, read_project, run_file, write_project_archive,
    },
    recovery::{directory, modified_ms},
    schema::{Project, valid_storage_id},
};

const ARCHIVE: &str = "project.pxp";
const INFO: &str = "info.json";
const MAX_INFO: u64 = 256 * 1024;

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct PointInfo {
    label: String,
    tab_id: String,
    source_path: Option<String>,
    #[serde(default)]
    project_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestorePoint {
    id: String,
    created_at_ms: u64,
    bytes: u64,
    #[serde(flatten)]
    info: PointInfo,
}

fn folder(app: &AppHandle) -> FileResult<PathBuf> {
    Ok(directory(app)?.join("points"))
}

fn point_dir(root: &Path, id: &str) -> FileResult<PathBuf> {
    if !valid_storage_id(id) || !id.starts_with("point-") {
        return Err("还原点 ID 无效。".into());
    }
    let dir = root.join(id);
    if !fs::symlink_metadata(&dir)?.is_dir() {
        return Err("还原点目录无效。".into());
    }
    Ok(dir)
}

fn save_info(dir: &Path, info: &mut PointInfo) -> FileResult<()> {
    info.label = info.label.trim().to_owned();
    if info.label.is_empty()
        || info.label.chars().count() > 64
        || info.label.chars().any(char::is_control)
    {
        return Err(Kind::InvalidInput.error("还原点名称须为 1 到 64 个字符。"));
    }
    let data = serde_json::to_vec(info)?;
    if data.len() as u64 > MAX_INFO {
        return Err(Kind::Limit.error("还原点信息过长。"));
    }
    atomic_write(&dir.join(INFO), |out| {
        use std::io::Write;
        out.write_all(&data)?;
        Ok(())
    })
}

fn read_info(dir: &Path) -> FileResult<PointInfo> {
    let path = dir.join(INFO);
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_file() {
        return Err(Kind::CorruptInput.error("还原点信息无效。"));
    }
    if meta.len() > MAX_INFO {
        return Err(Kind::Limit.error("还原点信息无效。"));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)?.take(MAX_INFO + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_INFO {
        return Err(Kind::Limit.error("还原点信息无效。"));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn describe(dir: &Path, id: String) -> FileResult<RestorePoint> {
    let meta = fs::symlink_metadata(dir.join(ARCHIVE))?;
    if !meta.is_file() {
        return Err(Kind::CorruptProject.error("还原点文件无效。"));
    }
    // Damaged display metadata must not hide a usable archive.
    let info = read_info(dir).unwrap_or_else(|_| PointInfo {
        label: id.clone(),
        ..Default::default()
    });
    Ok(RestorePoint {
        id,
        created_at_ms: modified_ms(&meta)?,
        bytes: meta.len(),
        info,
    })
}

fn create(root: &Path, packet: &[u8]) -> FileResult<RestorePoint> {
    let (project, options) = decode_project_packet(packet)?;
    let mut info: PointInfo = serde_json::from_str(options.as_deref().ok_or("缺少还原点信息。")?)?;
    info.project_name.clone_from(&project.manifest.name);
    fs::create_dir_all(root)?;
    // Publish both files together. Project names and source paths are display data only.
    let staging = tempfile::Builder::new()
        .prefix("stage-")
        .rand_bytes(16)
        .tempdir_in(root)?;
    let dir = staging.path();
    let id = dir
        .file_name()
        .ok_or_else(|| Kind::Internal.error("无法创建还原点目录。"))?
        .to_string_lossy()
        .replacen("stage-", "point-", 1);
    save_info(dir, &mut info)?;
    write_project_archive(&dir.join(ARCHIVE), &project)?;
    let meta = fs::symlink_metadata(dir.join(ARCHIVE))?;
    if !meta.is_file() {
        return Err(Kind::CorruptProject.error("还原点文件无效。"));
    }
    let result = RestorePoint {
        id,
        created_at_ms: modified_ms(&meta)?,
        bytes: meta.len(),
        info,
    };
    fs::rename(dir, root.join(&result.id))?;
    let _ = staging.keep();
    Ok(result)
}

fn list(root: &Path) -> FileResult<Vec<RestorePoint>> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let mut points = Vec::new();
    for entry in entries {
        let id = entry?.file_name();
        let Some(id) = id.to_str() else { continue };
        if let Ok(dir) = point_dir(root, id) {
            if let Ok(point) = describe(&dir, id.to_owned()) {
                points.push(point);
            }
        }
    }
    points.sort_by_key(|point| std::cmp::Reverse(point.created_at_ms));
    Ok(points)
}

fn load(root: &Path, id: &str) -> FileResult<Project> {
    let file = point_dir(root, id)?.join(ARCHIVE);
    if !fs::symlink_metadata(&file)?.is_file() {
        return Err("还原点文件无效。".into());
    }
    read_project(BufReader::new(File::open(file)?))
}

fn rename(root: &Path, id: &str, label: String) -> FileResult<()> {
    let dir = point_dir(root, id)?;
    let mut info = match read_info(&dir) {
        Ok(info) => info,
        Err(error)
            if matches!(
                error.kind,
                Kind::FileMissing | Kind::CorruptInput | Kind::InvalidArgs | Kind::Limit
            ) =>
        {
            PointInfo::default()
        }
        Err(error) => return Err(error),
    };
    info.label = label;
    save_info(&dir, &mut info)
}

fn remove(root: &Path, id: &str) -> FileResult<()> {
    let dir = point_dir(root, id)?;
    fs::remove_file(dir.join(ARCHIVE))?;
    // Never recursively remove unexpected files in this directory.
    let _ = fs::remove_file(dir.join(INFO));
    let _ = fs::remove_dir(dir);
    Ok(())
}

#[tauri::command]
pub(crate) async fn create_restore_point(
    app: AppHandle,
    request: Request<'_>,
) -> Result<RestorePoint, CommandError> {
    let root = folder(&app)?;
    let bytes = copy_request_body(request)?;
    run_file(move || create(&root, &bytes)).await
}

#[tauri::command]
pub(crate) async fn list_restore_points(app: AppHandle) -> Result<Vec<RestorePoint>, CommandError> {
    let root = folder(&app)?;
    run_file(move || list(&root)).await
}

#[tauri::command]
pub(crate) async fn load_restore_point(app: AppHandle, id: String) -> Result<Response, CommandError> {
    let root = folder(&app)?;
    run_file(move || project_response(&load(&root, &id)?)).await
}

#[tauri::command]
pub(crate) async fn rename_restore_point(
    app: AppHandle,
    id: String,
    label: String,
) -> Result<(), CommandError> {
    let root = folder(&app)?;
    run_file(move || rename(&root, &id, label)).await
}

#[tauri::command]
pub(crate) async fn delete_restore_point(app: AppHandle, id: String) -> Result<(), CommandError> {
    let root = folder(&app)?;
    run_file(move || remove(&root, &id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_io::encode_project_packet;
    use std::io::Cursor;

    fn packet() -> (Project, Vec<u8>) {
        let project = read_project(Cursor::new(include_bytes!("../assets/fox.pxp"))).unwrap();
        let options =
            serde_json::json!({"tabId":"tab-1", "label":"  上色前  ", "sourcePath":"../原稿.pxp"});
        let bytes = encode_project_packet(&project, Some(&options.to_string())).unwrap();
        (project, bytes)
    }

    #[test]
    fn named_points_survive_independently_and_round_trip_the_entire_project() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let (project, bytes) = packet();
        let first = create(root, &bytes).unwrap();
        let other = create(root, &bytes).unwrap();
        assert_ne!(first.id, other.id);
        assert_eq!(first.info.label, "上色前");
        assert_eq!(first.info.project_name, project.manifest.name);
        assert!(first.bytes > 0);
        let archive = root.join(&first.id).join(ARCHIVE);
        let before = fs::read(&archive).unwrap();
        rename(root, &first.id, "修线后".into()).unwrap();
        assert_eq!(fs::read(archive).unwrap(), before);
        assert_eq!(load(root, &first.id).unwrap(), project);
        assert_eq!(list(root).unwrap().len(), 2);
        remove(root, &other.id).unwrap();
        let points = list(root).unwrap();
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].info.label, "修线后");
        assert_eq!(points[0].created_at_ms, first.created_at_ms);
        assert_eq!(points[0].info.source_path.as_deref(), Some("../原稿.pxp"));
    }

    #[test]
    fn partial_entries_and_invalid_inputs_never_replace_a_point() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let (_, bytes) = packet();
        let point = create(root, &bytes).unwrap();
        let dir = root.join(&point.id);
        let staging = root.join("stage-unfinished");
        fs::create_dir(&staging).unwrap();
        fs::write(staging.join(ARCHIVE), b"partial").unwrap();
        assert!(create(root, &bytes[..16]).is_err());
        assert!(rename(root, &point.id, "  ".into()).is_err());
        assert!(rename(root, &point.id, "A".repeat(65)).is_err());
        assert!(remove(root, "point-abc/../other").is_err());
        assert!(remove(root, "stage-unfinished").is_err());
        assert_eq!(list(root).unwrap()[0].info.label, "上色前");
        fs::write(dir.join(INFO), b"broken").unwrap();
        assert_eq!(list(root).unwrap().len(), 1);
        assert!(load(root, &point.id).is_ok());
        rename(root, &point.id, "找回".into()).unwrap();
        fs::write(dir.join("keep.txt"), b"unrelated").unwrap();
        remove(root, &point.id).unwrap();
        assert!(dir.join("keep.txt").is_file());
        assert!(list(root).unwrap().is_empty());
    }

    #[test]
    fn command_boundary_preserves_invalid_id_and_missing_archive_codes() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let invalid: CommandError = point_dir(root, "invalid").unwrap_err().into();
        assert_eq!(invalid.code, "INVALID_INPUT");

        let (_, bytes) = packet();
        let point = create(root, &bytes).unwrap();
        fs::remove_file(root.join(&point.id).join(ARCHIVE)).unwrap();
        let missing: CommandError = load(root, &point.id).unwrap_err().into();
        assert_eq!(missing.code, "FILE_MISSING");
    }
}
