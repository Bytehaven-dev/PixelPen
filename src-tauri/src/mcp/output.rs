//! One writer for complete JSON lines. A terminal frame contains the final
//! progress and result together. A slow reader never owns the in-flight lock.
use super::*;
use crate::diagnostics::{checked_lock, record};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Condvar, atomic::AtomicUsize, mpsc};
use std::thread::JoinHandle;
use std::time::Duration;

const BYTES: usize = 64 * 1024 * 1024;
const SLOTS: usize = 512;

const MAX_RESPONSE: usize = 32 * 1024 * 1024;

struct Limited<'a>(&'a mut Vec<u8>);

impl Write for Limited<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > MAX_RESPONSE.saturating_sub(self.0.len()) {
            return Err(io::Error::other("MCP response exceeds byte budget"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Frame {
    data: Vec<u8>,
    call: Option<Arc<ToolCall>>,
    queued: Instant,
}

#[derive(Default)]
struct State {
    failed: AtomicBool,
    pending_bytes: AtomicUsize,
    peak_bytes: AtomicUsize,
    peak_wait_us: AtomicUsize,
    peak_write_us: AtomicUsize,
    frames: AtomicUsize,
    inflight: InFlight,
    budget_lock: Mutex<()>,
    budget_freed: Condvar,
}

impl State {
    fn fail(&self, context: &'static str) {
        if !self.failed.swap(true, Ordering::AcqRel) {
            record(context);
            self.budget_freed.notify_all();
            // Only teardown may reclaim a poisoned table. Cancel outside its
            // lock: a cancellation can close a socket or touch another lock.
            let abandoned = std::mem::take(&mut *lock(&self.inflight));
            for call in abandoned.into_values() {
                call.cancel();
            }
        }
    }

    fn send(&self, output: &mut impl Write, frame: Frame) -> io::Result<()> {
        self.peak_wait_us.fetch_max(
            frame.queued.elapsed().as_micros() as usize,
            Ordering::Relaxed,
        );
        if let Some(call) = frame.call {
            // Claim the delivery before writing any bytes. A cancellation that
            // wins this lock suppresses the entire pair, even after dispatch.
            let mut table = checked_lock(self.inflight.lock(), "mcp.delivery.lock")
                .map_err(io::Error::other)?;
            if !table.get(&call.key).is_some_and(|v| Arc::ptr_eq(v, &call)) {
                return Ok(());
            }
            table.remove(&call.key);
        }
        let start = Instant::now();
        output.write_all(&frame.data)?;
        output.flush()?;
        self.peak_write_us
            .fetch_max(start.elapsed().as_micros() as usize, Ordering::Relaxed);
        self.frames.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

pub(super) struct Output {
    tx: mpsc::SyncSender<Frame>,
    state: Arc<State>,
}

pub(super) struct Drain {
    done: mpsc::Receiver<()>,
    worker: JoinHandle<bool>,
}

impl Output {
    pub(super) fn start(
        mut writer: impl Write + Send + 'static,
        inflight: InFlight,
    ) -> io::Result<(Arc<Self>, Drain)> {
        let (tx, rx) = mpsc::sync_channel::<Frame>(SLOTS);
        let (finished, done) = mpsc::channel();
        let state = Arc::new(State {
            inflight,
            ..State::default()
        });
        let output = Arc::new(Self {
            tx,
            state: state.clone(),
        });
        let worker = std::thread::Builder::new()
            .name("pixelpen-mcp-stdout".into())
            .spawn(move || {
                let result = catch_unwind(AssertUnwindSafe(|| -> io::Result<()> {
                    for frame in rx {
                        let len = frame.data.len();
                        state.send(&mut writer, frame)?;
                        state.pending_bytes.fetch_sub(len, Ordering::AcqRel);
                        state.budget_freed.notify_all();
                    }
                    drop(writer);
                    Ok(())
                }));
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => state.fail("mcp.stdout.write.failed"),
                    Err(_) => state.fail("mcp.stdout.panic"),
                }
                if finished.send(()).is_err() {
                    record("mcp.stdout.drain.abandoned");
                }
                !state.failed.load(Ordering::Acquire)
            })?;
        Ok((output, Drain { done, worker }))
    }

    pub(super) fn fail(&self, context: &'static str) {
        self.state.fail(context);
    }

    pub(super) fn failed(&self) -> bool {
        self.state.failed.load(Ordering::Acquire)
    }

    fn enqueue(&self, data: Vec<u8>, call: Option<Arc<ToolCall>>, allow_wait: bool) {
        if self.failed() {
            return;
        }
        let bytes = data.len();
        let deadline = allow_wait.then(|| Instant::now() + Duration::from_secs(5));
        let mut total;
        loop {
            total = self.state.pending_bytes.fetch_add(bytes, Ordering::AcqRel) + bytes;
            if total <= BYTES {
                break;
            }
            self.state.pending_bytes.fetch_sub(bytes, Ordering::AcqRel);
            let Some(end) = deadline else {
                self.state.fail("mcp.stdout.enqueue.failed");
                return;
            };
            let remaining = end.saturating_duration_since(Instant::now());
            if remaining.is_zero() || self.failed() {
                self.state.fail("mcp.stdout.enqueue.failed");
                return;
            }
            let Ok(guard) = self.state.budget_lock.lock() else {
                self.state.fail("mcp.stdout.enqueue.failed");
                return;
            };
            if self.state.pending_bytes.load(Ordering::Acquire) + bytes > BYTES && !self.failed() {
                let _ = self
                    .state
                    .budget_freed
                    .wait_timeout(guard, remaining.min(Duration::from_millis(50)));
            }
        }
        if self
            .tx
            .try_send(Frame {
                data,
                call,
                queued: Instant::now(),
            })
            .is_err()
        {
            // Never silently drop a terminal response and keep accepting work.
            self.state.pending_bytes.fetch_sub(bytes, Ordering::AcqRel);
            self.state.budget_freed.notify_all();
            self.state.fail("mcp.stdout.enqueue.failed");
        } else {
            self.state.peak_bytes.fetch_max(total, Ordering::Relaxed);
        }
    }

    pub(super) fn send(&self, value: Value) {
        if let Some(data) = self.line(&value) {
            self.enqueue(data, None, false);
        }
    }

    fn line(&self, value: &Value) -> Option<Vec<u8>> {
        let Ok(mut data) = serde_json::to_vec(value) else {
            self.fail("mcp.stdout.encode.failed");
            return None;
        };
        data.push(b'\n');
        Some(data)
    }

    pub(super) fn opening(&self, call: &Arc<ToolCall>) {
        if let Some(token) = &call.progress
            && call.task.is_none()
            && !call.flag.load(Ordering::Acquire)
        {
            // Once dispatched the opening notification is an established
            // fact. A late cancellation suppresses only the terminal pair.
            self.send(progress_notification(token, 0, Some(1)));
        }
    }

    pub(super) fn finish(&self, call: Arc<ToolCall>, result: Value, started: bool) {
        // Local control, admission failures and validation errors never
        // attach a socket. Retire their waiting handle too, or EOF treats
        // an already queued reply behind slow stdout as pending live work.
        if let Some(connection) = &call.live {
            connection.cancel();
        }
        if let Some(task) = &call.task {
            task.finish(&call, result);
            return;
        }
        if call.flag.load(Ordering::Acquire) {
            return;
        }
        let mut data = if started && let Some(token) = &call.progress {
            let Some(data) = self.line(&progress_notification(token, 1, Some(1))) else {
                return;
            };
            data
        } else {
            Vec::new()
        };
        let mut reply = json!({"jsonrpc":"2.0","id":call.id});
        reply["result"] = result;
        if call.modern {
            wire::complete(&mut reply["result"]);
        }
        let start = data.len();
        if serde_json::to_writer(Limited(&mut data), &reply).is_err() {
            data.truncate(start);
            reply["result"] = tool_err(
                "PAYLOAD_TOO_LARGE: MCP result exceeds 32 MiB. Check operation status before retrying any write.",
            );
            if call.modern {
                wire::complete(&mut reply["result"]);
            }
            if serde_json::to_writer(&mut data, &reply).is_err() {
                self.fail("mcp.stdout.fallback.failed");
                return;
            }
            data.shrink_to_fit();
        }
        data.push(b'\n');
        self.enqueue(data, Some(call), true);
    }

    pub(super) fn diagnostics(&self) -> Value {
        let s = &self.state;
        json!({
            "capacity": SLOTS, "maxBytes": BYTES, "bufferedBytes": s.pending_bytes.load(Ordering::Relaxed),
            "peakBytes": s.peak_bytes.load(Ordering::Relaxed), "frames":s.frames.load(Ordering::Relaxed),
            "longestWaitUs": s.peak_wait_us.load(Ordering::Relaxed),
            "longestWriteUs": s.peak_write_us.load(Ordering::Relaxed)
        })
    }
}

// The real stdio process exits after this function. Don't hang indefinitely
// on EOF if the peer abandoned both input and output without closing stdout.
pub(super) fn drained(drain: Drain) -> bool {
    if matches!(
        drain.done.recv_timeout(Duration::from_secs(5)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ) {
        record("mcp.stdout.drain.timeout");
        return false;
    }
    match drain.worker.join() {
        Ok(ok) => ok,
        Err(_) => {
            record("mcp.stdout.join.failed");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poisoned_delivery_table_cancels_unclaimed_calls_and_fails_drain() {
        let inflight = InFlight::default();
        let call = Arc::new(ToolCall {
            id: json!(1),
            modern: false,
            task: None,
            key: RequestIdKey::from_value(&json!(1)),
            operation: Arc::new(Operation::default()),
            flag: AtomicBool::new(false),
            local_id: None,
            received: Instant::now(),
            live: None,
            progress: None,
        });
        assert!(
            catch_unwind(AssertUnwindSafe(|| {
                let mut table = inflight.lock().unwrap();
                table.insert(call.key.clone(), call.clone());
                panic!("interrupted table update");
            }))
            .is_err()
        );
        let (output, drain) = Output::start(io::sink(), inflight.clone()).unwrap();
        output.finish(call.clone(), tool_ok_json(&json!({"ok":true})), true);
        drop(output);
        assert!(!drained(drain));
        assert!(call.flag.load(Ordering::Acquire));
        assert!(call.operation.stopped());
        assert!(lock(&inflight).is_empty());
    }
}
