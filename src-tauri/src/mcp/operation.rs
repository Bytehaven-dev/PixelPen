//! A disk tool runs synchronously on one MCP worker. Scope its cancellation
//! context to that dispatch only. GUI/CLI users of project_io have no context.
//! This module belongs to project_io so the CLI integration fixtures that
//! import project_io.rs directly need no dependency on the MCP server.
use serde_json::{Value, json};
use std::cell::RefCell;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{Shutdown, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

thread_local! {
    static CURRENT: RefCell<Option<Arc<Operation>>> = const { RefCell::new(None) };
}

pub(crate) fn current() -> Option<Arc<Operation>> {
    CURRENT.with(|slot| slot.borrow().clone())
}

pub(crate) fn with_inherited<T>(op: Option<Arc<Operation>>, work: impl FnOnce() -> T) -> T {
    struct Restore(Option<Arc<Operation>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.set(self.0.take());
        }
    }
    let _reset = Restore(CURRENT.replace(op));
    work()
}

const CANCELLED: &str = "CANCELLED: Local operation withdrawn.";
// Keep the ledger bounded even for a workspace with many output files.
const FILE_BYTES: usize = 64 * 1024;
const MAX_GROUPS: usize = 256;

#[derive(Default)]
pub(crate) struct Operation {
    cancelled: AtomicBool,
    committing: AtomicBool,
    interrupted: AtomicBool,
    diagnostic: Option<fn(&str)>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    running: bool,
    scope_query: Option<TcpStream>,
    terminal: Option<&'static str>,
    code: Option<String>,
    requested: Option<Instant>,
    published: usize,
    groups: Vec<Value>,
    bytes: usize,
    truncated: bool,
    uncertain: bool,
    commit_time: Duration,
}

impl Operation {
    // This module is also built by standalone project_io consumers, which do
    // not install the desktop panic hook or link the MCP server.
    pub(crate) fn with_diagnostics(record: fn(&str)) -> Self {
        Self {
            diagnostic: Some(record),
            ..Self::default()
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| {
            // Retain evidence of already published groups. Never approve a
            // further commit or report success from a half-written ledger.
            let mut state = poisoned.into_inner();
            self.cancelled.store(true, Ordering::Release);
            state.uncertain = true;
            state.truncated = true;
            state.code = Some("INTERNAL".into());
            state.terminal = Some("unknown");
            self.state.clear_poison();
            if let Some(record) = self.diagnostic {
                record("mcp.operation.lock");
            }
            state
        })
    }

    pub(crate) fn cancel(&self) {
        // Serialize cancellation with the transition into a single publish
        // unit. No IO, encoding, rollback or waiting on stdout under this lock.
        let mut state = self.state();
        if state.terminal.is_none() && state.requested.is_none() {
            state.requested = Some(Instant::now());
            self.cancelled.store(true, Ordering::Release);
            let scope_query = state.scope_query.take();
            drop(state);
            if let Some(stream) = scope_query {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }

    pub(crate) fn stopped(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(crate) fn invalidated(&self) -> bool {
        self.stopped() && self.state().terminal == Some("unknown")
    }

    pub(crate) fn run<T>(self: &Arc<Self>, work: impl FnOnce() -> T) -> T {
        struct Restore(Option<Arc<Operation>>);
        impl Drop for Restore {
            fn drop(&mut self) {
                CURRENT.set(self.0.take());
            }
        }
        self.state().running = true;
        let _reset = Restore(CURRENT.replace(Some(self.clone())));
        work()
    }

    pub(crate) fn finish(&self, error: Option<&str>) {
        let mut state = self.state();
        if state.terminal.is_some() {
            return;
        }
        let cancelled = self.stopped()
            && (self.interrupted.load(Ordering::Acquire)
                || state.published == 0
                || error == Some("CANCELLED"));
        let result = if state.uncertain {
            "unknown"
        } else if cancelled && state.published == 0 {
            "cancelled"
        } else if error.is_some() || cancelled {
            if state.published == 0 {
                "failed"
            } else {
                "partial"
            }
        } else if state.published == 0 {
            "completed"
        } else {
            "committed"
        };
        state.code = if cancelled {
            Some("CANCELLED".into())
        } else {
            error.map(String::from)
        };
        state.terminal = Some(result);
    }

    pub(crate) fn timing(&self) -> (Duration, Option<Duration>, &'static str) {
        let state = self.state();
        // Diagnostic exports never copy arbitrary editor messages, paths or
        // strings supplied by a peer. The direct tool response keeps its code.
        let code = match state.code.as_deref() {
            _ if state.uncertain => "UNKNOWN",
            None => "OK",
            Some("BUSY") => "BUSY",
            Some("TIMEOUT") => "TIMEOUT",
            Some("EXPIRED") => "EXPIRED",
            Some("CANCELLED") => "CANCELLED",
            Some("WRITE_SCOPE") => "WRITE_SCOPE",
            Some("REVISION_CONFLICT") => "REVISION_CONFLICT",
            Some("OPERATION_CONFLICT") => "OPERATION_CONFLICT",
            Some("INVALID_ARGS") => "INVALID_ARGS",
            Some("PAYLOAD_TOO_LARGE") => "PAYLOAD_TOO_LARGE",
            Some("DESKTOP_UNAVAILABLE") => "DESKTOP_UNAVAILABLE",
            Some("INTERNAL") => "INTERNAL",
            Some(_) => "ERROR",
        };
        (
            state.commit_time,
            state.requested.map(|at| at.elapsed()),
            code,
        )
    }

    pub(crate) fn report(&self, id: &str) -> Value {
        let state = self.state();
        let phase = state.terminal.unwrap_or_else(|| {
            if self.committing.load(Ordering::Acquire) {
                "committing"
            } else if self.stopped() {
                "cancelling"
            } else if state.running {
                "running"
            } else {
                "queued"
            }
        });
        json!({
            "ok": true, "operationId": id, "scope": "local", "state": phase, "retrySafe": false,
            "terminal": state.terminal.is_some(), "cancelRequested": state.requested.is_some(),
            "committedCount": state.published, "committedUnits": state.groups,
            "truncated": state.truncated, "errorCode": state.code
        })
    }
}

pub(crate) fn stopped() -> bool {
    CURRENT.with_borrow(|op| {
        op.as_ref().is_some_and(|op| {
            if op.stopped() && !op.committing.load(Ordering::Acquire) {
                op.interrupted.store(true, Ordering::Release);
                return true;
            }
            false
        })
    })
}

pub(crate) fn checkpoint() -> Result<(), &'static str> {
    if stopped() { Err(CANCELLED) } else { Ok(()) }
}

// A local write may query the desktop's scope marker. Its HTTP GET has
// no ordinary Live ToolCall handle, but must wake on cancellation too.
pub(crate) struct ScopeQuery(Arc<Operation>);

pub(crate) fn watch_scope_query(stream: &TcpStream) -> io::Result<Option<ScopeQuery>> {
    let Some(op) = CURRENT.with_borrow(Clone::clone) else {
        return Ok(None);
    };
    let mut state = op.state();
    if op.stopped() {
        return Err(io::Error::other(CANCELLED));
    }
    state.scope_query = Some(stream.try_clone()?);
    drop(state);
    Ok(Some(ScopeQuery(op)))
}

impl Drop for ScopeQuery {
    fn drop(&mut self) {
        self.0.state().scope_query = None;
    }
}

/// Bound the IO done between cooperative cancellation points when codecs
/// consume entire buffers. Leave seek and flush semantics intact.
pub(crate) struct Checked<T>(pub(crate) T);

impl<T: Read> Read for Checked<T> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        checkpoint().map_err(io::Error::other)?;
        let n = bytes.len().min(128 * 1024);
        self.0.read(&mut bytes[..n])
    }
}

impl<T: Write> Write for Checked<T> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        checkpoint().map_err(io::Error::other)?;
        self.0.write(&bytes[..bytes.len().min(128 * 1024)])
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl<T: Seek> Seek for Checked<T> {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.0.seek(position)
    }
}

/// Acquire immediately before the first persist. A cancellation that arrives
/// after this point is observed at the next unit, never mid-group.
pub(crate) fn claim() -> Result<Publication, &'static str> {
    let current = CURRENT.with_borrow(Clone::clone);
    if let Some(op) = &current {
        let _state = op.state();
        if op.stopped() {
            op.interrupted.store(true, Ordering::Release);
            return Err(CANCELLED);
        }
        if op.committing.swap(true, Ordering::AcqRel) {
            return Err("INTERNAL: Nested publication.");
        }
    }
    Ok(Publication {
        op: current,
        at: Instant::now(),
    })
}

pub(crate) struct Publication {
    op: Option<Arc<Operation>>,
    at: Instant,
}

impl Publication {
    pub(crate) fn committed(
        self,
        kind: &'static str,
        files: impl IntoIterator<Item = impl AsRef<Path>>,
    ) {
        if let Some(op) = &self.op {
            let mut state = op.state();
            state.published += 1;
            if state.groups.len() >= MAX_GROUPS {
                state.truncated = true;
                return;
            }
            let mut paths = Vec::new();
            for path in files {
                let path = path.as_ref().to_string_lossy();
                if state.bytes + path.len() + 32 > FILE_BYTES {
                    state.truncated = true;
                    break;
                }
                state.bytes += path.len() + 32;
                paths.push(path.into_owned());
            }
            state.groups.push(json!({"kind":kind,"files":paths}));
        }
    }

    pub(crate) fn uncertain(&self) {
        if let Some(op) = &self.op {
            op.state().uncertain = true;
        }
    }
}

impl Drop for Publication {
    fn drop(&mut self) {
        if let Some(op) = &self.op {
            let mut state = op.state();
            state.commit_time += self.at.elapsed();
            state.uncertain |= std::thread::panicking();
            op.committing.store(false, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poison_invalidates_the_receipt_and_blocks_publication() {
        static RECORDED: AtomicBool = AtomicBool::new(false);
        let op = Arc::new(Operation::with_diagnostics(|context| {
            assert_eq!(context, "mcp.operation.lock");
            RECORDED.store(true, Ordering::SeqCst);
        }));
        op.run(|| claim().unwrap().committed("image", ["existing.png"]));
        assert!(
            std::panic::catch_unwind(|| {
                let _guard = op.state();
                panic!("interrupted ledger update");
            })
            .is_err()
        );
        op.finish(None);
        let receipt = op.report("local.test");
        assert!(RECORDED.load(Ordering::SeqCst));
        assert!(op.invalidated());
        assert_eq!(receipt["state"], "unknown");
        assert_eq!(receipt["errorCode"], "INTERNAL");
        assert_eq!(receipt["committedCount"], 1);
        assert_eq!(receipt["retrySafe"], false);
        assert_eq!(receipt["truncated"], true);
        op.run(|| assert!(claim().is_err()));
    }
}
