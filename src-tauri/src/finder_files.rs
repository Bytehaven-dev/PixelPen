use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager};

use crate::{diagnostics, project_io::has_extension, schema::PROJECT_EXTENSION};

// Finder can send Opened before the webview subscribes. Keep paths here until
// the editor is ready and use the event only as a wake-up signal.
#[derive(Default)]
pub(crate) struct Pending(Mutex<Vec<PathBuf>>);

pub(crate) fn enqueue<R: tauri::Runtime>(app: &tauri::AppHandle<R>, urls: Vec<tauri::Url>) {
    let paths: Vec<_> = urls
        .into_iter()
        .filter(|url| url.scheme() == "file")
        .filter_map(|url| url.to_file_path().ok())
        .filter(|path| path.to_str().is_some() && has_extension(path, PROJECT_EXTENSION))
        .collect();
    if paths.is_empty() {
        return;
    }
    let pending = app.state::<Pending>();
    // Wake the editor even on poison so take_finder_files reports the failed
    // handoff instead of silently returning an empty list.
    match diagnostics::checked_lock(pending.0.lock(), "finder.enqueue.lock") {
        Ok(mut queue) => queue.extend(paths),
        Err(_) => diagnostics::record("finder.enqueue.failed"),
    }
    if app.emit_to("main", "pixelpen://finder-files", ()).is_err() {
        diagnostics::record("finder.notify.failed");
    }
}

#[tauri::command]
pub(crate) fn take_finder_files(
    pending: tauri::State<'_, Pending>,
) -> Result<Vec<PathBuf>, serde_json::Value> {
    let mut paths = diagnostics::checked_lock(pending.0.lock(), "finder.take.lock")
        .map_err(diagnostics::internal)?;
    Ok(std::mem::take(&mut *paths))
}
