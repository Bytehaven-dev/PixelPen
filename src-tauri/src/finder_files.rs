use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager};

use crate::{project_io::has_extension, schema::PROJECT_EXTENSION};

// Finder can send Opened before the webview subscribes. Keep paths here until
// the editor is ready and use the event only as a wake-up signal.
#[derive(Default)]
pub(crate) struct Pending(Mutex<Vec<PathBuf>>);

pub(crate) fn enqueue(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    let paths: Vec<_> = urls
        .into_iter()
        .filter(|url| url.scheme() == "file")
        .filter_map(|url| url.to_file_path().ok())
        .filter(|path| path.to_str().is_some() && has_extension(path, PROJECT_EXTENSION))
        .collect();
    if paths.is_empty() {
        return;
    }
    app.state::<Pending>()
        .0
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .extend(paths);
    let _ = app.emit_to("main", "pixelpen://finder-files", ());
}

#[tauri::command]
pub(crate) fn take_finder_files(pending: tauri::State<'_, Pending>) -> Vec<PathBuf> {
    let mut paths = pending.0.lock().unwrap_or_else(|err| err.into_inner());
    std::mem::take(&mut *paths)
}
