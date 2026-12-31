//! Native failures can precede the webview (and even Tauri) in CLI/MCP mode.
//! Never write to stdout or copy an unwind payload, paths or requests into logs.
use std::{
    env, fs,
    io::{self, Write},
    panic::{self, AssertUnwindSafe, Location},
    path::{Path, PathBuf},
    sync::{LockResult, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};

const MAX_LOG_BYTES: u64 = 512 * 1024;
static LOG_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

fn directory() -> Option<PathBuf> {
    if let Some(root) = env::var_os("PIXELPEN_APP_DATA_DIR") {
        let root = PathBuf::from(root);
        return root.is_absolute().then(|| root.join("logs"));
    }
    #[cfg(target_os = "windows")]
    let root = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let root = env::var_os("HOME").map(|p| PathBuf::from(p).join("Library/Application Support"));
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let root = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state")));
    root.filter(|p| p.is_absolute())
        .map(|p| p.join("com.pixel-pen.studio/logs"))
}

pub(crate) fn install() {
    if LOG_DIR.set(directory()).is_ok() {
        // The default hook includes arbitrary panic text, possibly a document or token.
        panic::set_hook(Box::new(|info| write_event("panic", info.location())));
    }
}

fn append(dir: &Path, line: &[u8]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let path = dir.join("native.log");
    if fs::metadata(&path).is_ok_and(|m| m.len() >= MAX_LOG_BYTES) {
        // Concurrent rotation or a Windows reader may block rename. Never drop
        // the diagnostic event; continue appending to the active log instead.
        let _ = fs::rename(&path, dir.join("native.previous.log"));
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    file.write_all(line)
}

fn label(value: &str) -> &str {
    if (1..=96).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
    {
        value
    } else {
        "redacted"
    }
}

fn write_event(context: &str, location: Option<&Location<'_>>) {
    // Uninstalled in standalone test targets. Do not create files in the real
    // user profile there. The hook takes no application locks, even on poison.
    let Some(dir) = LOG_DIR.get() else { return };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let thread = std::thread::current();
    let (file, line) = location.map_or(("unknown", 0), |loc| {
        (
            loc.file().rsplit(['/', '\\']).next().unwrap_or("unknown"),
            loc.line(),
        )
    });
    let entry = format!(
        "time_ms={} pid={} thread={}/{:?} source={}:{} event={}\n",
        now.as_millis(),
        std::process::id(),
        label(thread.name().unwrap_or("unnamed")),
        thread.id(),
        label(file),
        line,
        label(context)
    );
    if dir
        .as_ref()
        .is_none_or(|dir| append(dir, entry.as_bytes()).is_err())
    {
        // In a GUI build stderr can also be unavailable. Logging must never panic.
        let _ = io::stderr().write_all(entry.as_bytes());
    }
}

/// Use only fixed operation names. No error text, user IDs, or filenames.
#[track_caller]
pub(crate) fn record(context: &str) {
    write_event(context, Some(Location::caller()));
}

#[track_caller]
pub(crate) fn checked_lock<G>(
    result: LockResult<G>,
    context: &'static str,
) -> Result<G, &'static str> {
    match result {
        Ok(guard) => Ok(guard),
        Err(poisoned) => {
            drop(poisoned);
            record(context);
            Err("INTERNAL: Shared state is unavailable.")
        }
    }
}

pub(crate) fn internal(message: &'static str) -> Value {
    json!({"ok":false, "code":"INTERNAL", "error":message, "message":message, "retryable":false})
}

/// Protect argument extraction, synchronous commands and response serialization.
/// Async work must additionally guard the body that runs after dispatch returns.
pub(crate) fn guarded_handler<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool {
    move |request| {
        let resolver = request.resolver.clone();
        invoke(|| handler(request), |error| resolver.reject(error))
    }
}

fn invoke(dispatch: impl FnOnce() -> bool, reject: impl FnOnce(Value)) -> bool {
    match panic::catch_unwind(AssertUnwindSafe(dispatch)) {
        Ok(handled) => handled,
        Err(_) => {
            record("tauri.command.panic");
            // A failure inside the responder itself can consume the one-shot
            // resolver. Never let a second unwind cross the webview callback.
            if panic::catch_unwind(AssertUnwindSafe(|| {
                reject(internal("The desktop command could not complete."))
            }))
            .is_err()
            {
                record("tauri.command.reject.failed");
            }
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synchronous_panic_is_a_single_rejection_without_payload() {
        let mut errors = Vec::new();
        assert!(invoke(|| panic!("private input"), |e| errors.push(e)));
        assert_eq!(errors.len(), 1);
        let error = &errors[0];
        assert_eq!(error["code"], "INTERNAL");
        assert_eq!(error["retryable"], false);
        assert_eq!(error["ok"], false);
        assert_eq!(error["error"], error["message"]);
        assert!(!error.to_string().contains("private input"));
        assert!(invoke(|| true, |_| panic!("unexpected rejection")));
        assert!(!invoke(|| false, |_| panic!("unexpected rejection")));
        assert!(invoke(
            || panic!("responder"),
            |_| panic!("already consumed")
        ));
    }

    #[test]
    fn poisoned_state_is_never_returned_as_a_success() {
        let state = std::sync::Mutex::new(7);
        let result = panic::catch_unwind(|| {
            let _guard = state.lock().unwrap();
            panic!("interrupted write")
        });
        assert!(result.is_err());
        let error = checked_lock(state.lock(), "test.lock").unwrap_err();
        assert!(error.starts_with("INTERNAL:"));
        assert!(state.is_poisoned());
    }

    #[test]
    fn log_rotation_keeps_the_previous_file_and_rejects_bad_directories() {
        let dir = tempfile::tempdir().unwrap();
        append(dir.path(), b"first").unwrap();
        let log = dir.path().join("native.log");
        fs::File::options()
            .write(true)
            .open(&log)
            .unwrap()
            .set_len(MAX_LOG_BYTES)
            .unwrap();
        append(dir.path(), b"second").unwrap();
        assert_eq!(fs::read(&log).unwrap(), b"second");
        assert_eq!(
            dir.path()
                .join("native.previous.log")
                .metadata()
                .unwrap()
                .len(),
            MAX_LOG_BYTES
        );
        assert!(append(&log, b"invalid").is_err());
        assert_eq!(label("hidden\nnew line"), "redacted");
        assert_eq!(label("token/secret"), "redacted");
    }
}
