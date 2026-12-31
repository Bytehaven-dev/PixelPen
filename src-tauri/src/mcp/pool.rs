use super::output::Output;
use super::*;
use crate::diagnostics::{checked_lock, record};
use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Condvar, LazyLock};
use std::thread::{Builder, JoinHandle};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Lane {
    Read,
    Write,
    LiveRead,
    LiveWrite,
    Status,
    Control,
}

const MIB: usize = 1024 * 1024;
const LANES: [(Lane, &str, usize, usize, usize); 6] = [
    // Lane, diagnostic name, worker count, waiting capacity, memory budget.
    (Lane::Read, "read", 3, 8, 64 * MIB),
    (Lane::Write, "write", 1, 8, 64 * MIB),
    (Lane::LiveRead, "liveRead", 3, 8, 48 * MIB),
    // Interactive writes must not wait here and miss the desktop deadline.
    (Lane::LiveWrite, "liveWrite", 3, 0, 64 * MIB),
    (Lane::Status, "status", 1, 4, MIB),
    (Lane::Control, "control", 2, 4, MIB),
];

impl Lane {
    pub(super) fn classify(name: &str, args: &Value) -> Self {
        match name {
            "pixelpen_live_control" => Self::Control,
            "pixelpen_live_status" => Self::Status,
            "pixelpen_live_stream"
                if matches!(
                    args["action"].as_str(),
                    Some("cancel" | "interrupt" | "heartbeat")
                ) =>
            {
                Self::Control
            }
            "pixelpen_live_apply_ops" if args["dryRun"] == true => Self::LiveRead,
            "pixelpen_live_stream" | "pixelpen_live_apply_ops" | "pixelpen_live_open" | "pixelpen_live_create" => {
                Self::LiveWrite
            }
            "pixelpen_live_inspect" | "pixelpen_live_compare" | "pixelpen_live_preview" => {
                Self::LiveRead
            }
            "pixelpen_render_preview" if args["outputPath"].is_string() => Self::Write,
            "pixelpen_validate" if args["autoFix"] != true => Self::Read,
            "pixelpen_apply_ops" if args["dryRun"] == true => Self::Read,
            "pixelpen_create_project"
            | "pixelpen_import_asset"
            | "pixelpen_apply_ops"
            | "pixelpen_validate"
            | "pixelpen_run_macro"
            | "pixelpen_export"
            | "pixelpen_export_bmfont"
            | "pixelpen_unify_assets"
            | "pixelpen_batch_sync" => Self::Write,
            _ => Self::Read,
        }
    }

    pub(super) fn live(self) -> bool {
        !matches!(self, Self::Read | Self::Write)
    }
}

pub(super) struct Job {
    pub name: String,
    pub args: Value,
    pub call: Arc<ToolCall>,
    pub bytes: usize,
    pub target: Option<u64>,
}

impl Job {
    // A scheduling hint only. GUI ownership, permissions and idempotency
    // always use actual identities, never this process-private hash.
    pub(super) fn target(args: &Value) -> Option<u64> {
        static HASHER: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        ["tabId", "path", "outputPath", "root"]
            .into_iter()
            .find_map(|k| args[k].as_str().map(|s| HASHER.hash_one((k, s))))
    }

    fn execute(self, output: &Output, dispatch: &DispatchFn) {
        let call = self.call.clone();
        let op = &call.operation;
        let started = !op.stopped();
        // Guard the entire request, including progress and result assembly.
        // Only the stdout writer can claim this call's final response.
        if catch_unwind(AssertUnwindSafe(|| self.respond(output, dispatch, started))).is_err() {
            record("mcp.worker.panic");
            op.finish(Some("INTERNAL"));
            let mut payload = crate::agent_errors::coded(
                "INTERNAL: Tool execution failed. Check operation status before retrying.",
            );
            if let Some(id) = &call.local_id {
                payload["operation"] = op.report(id);
            }
            output.finish(call, structured_error(&payload), started);
        }
    }

    fn respond(self, output: &Output, dispatch: &DispatchFn, started: bool) {
        let call = self.call;
        let op = &call.operation;
        let mut result = if !started {
            tool_err("CANCELLED: Operation withdrawn before execution.")
        } else {
            output.opening(&call);
            op.run(|| {
                if op.stopped() {
                    return tool_err("CANCELLED: Operation withdrawn before execution.");
                }
                dispatch(&self.name, self.args, &call)
            })
        };
        let error = (result["isError"] == true).then(|| {
            result["structuredContent"]["code"]
                .as_str()
                .unwrap_or("ERROR")
        });
        op.finish(error);
        if op.invalidated() {
            result = tool_err(
                "INTERNAL: Operation outcome unknown. Check committed units before retrying.",
            );
        }
        if let Some(id) = &call.local_id {
            let status = op.report(id);
            if matches!(status["state"].as_str(), Some("cancelled" | "partial")) && op.stopped() {
                result = tool_err(
                    "CANCELLED: Local operation stopped. Check the committed units before retrying.",
                );
            }
            // Keep original text/structured content in agreement, including
            // image results whose first content block may be a PNG.
            if result["structuredContent"].is_object() {
                result["structuredContent"]["operation"] = status;
                let Ok(text) = serde_json::to_string_pretty(&result["structuredContent"]) else {
                    record("mcp.worker.receipt.failed");
                    output.finish(
                        call,
                        tool_err("INTERNAL: Could not encode the operation receipt."),
                        started,
                    );
                    return;
                };
                if let Some(block) = result["content"]
                    .as_array_mut()
                    .and_then(|blocks| blocks.iter_mut().find(|b| b["type"] == "text"))
                {
                    block["text"] = Value::String(text);
                }
            }
        }
        output.finish(call, result, started);
    }
}

#[derive(Default)]
struct TargetStats {
    key: u64,
    ordinal: u64,
    longest_wait_us: u128,
    peak_queued: usize,
    started: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    wait_us: u128,
    execution_us: u128,
    publish_us: u128,
    cancel_us: Option<u128>,
    code: &'static str,
}

#[derive(Default)]
struct Queue {
    recent: VecDeque<Sample>,
    pending: VecDeque<Job>,
    rotation: VecDeque<Option<u64>>,
    active_targets: HashMap<u64, usize>,
    targets: VecDeque<TargetStats>,
    next_target: u64,
    peak_queued: usize,
    active: usize,
    spawned: usize,
    bytes: usize,
    closed: bool,
    peak_bytes: usize,
    peak_jobs: usize,
    rejected: u64,
    withdrawn: u64,
    completed: u64,
    max_wait_us: u128,
    max_run_us: u128,
    max_publish_us: u128,
    max_cancel_us: u128,
}

struct Pool {
    state: Mutex<Queue>,
    wake: Condvar,
    label: &'static str,
    lane: Lane,
    workers: usize,
    waiting: usize,
    limit: usize,
}

impl Pool {
    fn eligible(&self, q: &Queue, key: Option<u64>) -> bool {
        // Reserve a read slot for a different tab. Anonymous jobs aren't
        // assumed to share a tab. The bridge resolves aliases.
        self.lane != Lane::LiveRead
            || key.is_none_or(|key| {
                q.active_targets.get(&key).copied().unwrap_or(0) < self.workers - 1
            })
    }

    fn take(&self) -> Result<Option<Job>, &'static str> {
        let mut q = checked_lock(self.state.lock(), "mcp.queue.take.lock")?;
        loop {
            if q.closed && q.pending.is_empty() {
                return Ok(None);
            }
            if let Some(index) = q.rotation.iter().position(|key| self.eligible(&q, *key)) {
                let key = q.rotation.remove(index).ok_or("mcp.queue.rotation")?;
                let job = q
                    .pending
                    .iter()
                    .position(|job| job.target == key)
                    .and_then(|i| q.pending.remove(i))
                    .ok_or("mcp.queue.missing")?;
                if q.pending.iter().any(|job| job.target == key) {
                    q.rotation.push_back(key);
                }
                let wait = job.call.received.elapsed().as_micros();
                q.active += 1;
                if let Some(target) = key {
                    *q.active_targets.entry(target).or_default() += 1;
                    if let Some(stats) = q.targets.iter_mut().find(|row| row.key == target) {
                        stats.longest_wait_us = stats.longest_wait_us.max(wait);
                        stats.started += 1;
                    }
                }
                q.max_wait_us = q.max_wait_us.max(wait);
                return Ok(Some(job));
            }
            q = checked_lock(self.wake.wait(q), "mcp.queue.wait.lock")?;
        }
    }

    fn run_worker(&self, output: &Output, dispatch: &DispatchFn) {
        // A failure in the scheduler invalidates this session. Job::execute
        // already isolates individual tool failures and reports their outcome.
        match catch_unwind(AssertUnwindSafe(|| self.work(output, dispatch))) {
            Ok(Ok(())) => {}
            Ok(Err(_)) => output.fail("mcp.worker.queue.failed"),
            Err(payload) => {
                output.fail("mcp.worker.loop.panic");
                std::panic::resume_unwind(payload);
            }
        }
    }

    fn work(&self, output: &Output, dispatch: &DispatchFn) -> Result<(), &'static str> {
        while let Some(job) = self.take()? {
            let started = Instant::now();
            let wait_us = started.duration_since(job.call.received).as_micros();
            let bytes = job.bytes;
            let target = job.target;
            let op = job.call.operation.clone();
            job.execute(output, dispatch);
            let (published, cancelled, code) = op.timing();
            let execution_us = started.elapsed().as_micros();
            let mut q = checked_lock(self.state.lock(), "mcp.queue.complete.lock")?;
            q.active -= 1;
            if let Some(key) = target
                && let Some(active) = q.active_targets.get_mut(&key)
            {
                *active -= 1;
                if *active == 0 {
                    q.active_targets.remove(&key);
                }
            }
            self.wake.notify_one();
            q.bytes -= bytes;
            q.completed += 1;
            if q.recent.len() == 16 {
                q.recent.pop_front();
            }
            q.recent.push_back(Sample {
                wait_us,
                execution_us,
                publish_us: published.as_micros(),
                cancel_us: cancelled.map(|duration| duration.as_micros()),
                code,
            });
            q.max_run_us = q.max_run_us.max(execution_us);
            q.max_publish_us = q.max_publish_us.max(published.as_micros());
            if let Some(delay) = cancelled {
                q.max_cancel_us = q.max_cancel_us.max(delay.as_micros());
                q.withdrawn += 1;
            }
        }
        Ok(())
    }

    fn admit(&self, job: Job) -> Result<(), Value> {
        let mut q = checked_lock(self.state.lock(), "mcp.queue.admit.lock").map_err(tool_err)?;
        let count = q.pending.len() + q.active;
        let key = job.target;
        let same = q.pending.iter().filter(|p| p.target == key).count();
        let active = key
            .and_then(|k| q.active_targets.get(&k))
            .copied()
            .unwrap_or(0);
        // One hot target cannot occupy every admission slot.
        let target_full = key.is_some()
            && match self.lane {
                Lane::LiveWrite => active + same >= self.workers - 1,
                Lane::LiveRead => active + same >= self.workers + 1,
                Lane::Read | Lane::Write => active + same >= self.workers + self.waiting / 2,
                _ => false,
            };
        if target_full || count >= self.workers + self.waiting || job.bytes > self.limit - q.bytes {
            q.rejected += 1;
            drop(q);
            return Err(busy(self.label));
        }
        q.bytes += job.bytes;
        q.peak_bytes = q.peak_bytes.max(q.bytes);
        q.peak_jobs = q.peak_jobs.max(count + 1);
        if same == 0 {
            q.rotation.push_back(key);
        }
        if let Some(key) = key {
            let prior = q
                .targets
                .iter()
                .position(|s| s.key == key)
                .and_then(|i| q.targets.remove(i));
            let mut stats = prior.unwrap_or_else(|| {
                q.next_target += 1;
                TargetStats {
                    key,
                    ordinal: q.next_target,
                    ..TargetStats::default()
                }
            });
            stats.peak_queued = stats.peak_queued.max(same + 1);
            if q.targets.len() == 64 {
                q.targets.pop_front();
            }
            q.targets.push_back(stats);
        }
        q.pending.push_back(job);
        q.peak_queued = q.peak_queued.max(q.pending.len());
        self.wake.notify_one();
        Ok(())
    }

    fn diagnostics(&self) -> Value {
        let q = match checked_lock(self.state.lock(), "mcp.queue.diagnostics.lock") {
            Ok(q) => q,
            Err(error) => {
                return json!({"name":self.label,"ok":false,"code":"INTERNAL","error":error});
            }
        };
        let targets = q.targets.iter().map(|t| json!({
            "target":t.ordinal,"started":t.started,"peakQueued":t.peak_queued,"longestWaitUs":t.longest_wait_us
        })).collect::<Vec<_>>();
        json!({
            "peakQueued":q.peak_queued,"recentTargets":targets,"recent":q.recent,
            "name":self.label,"workers":self.workers,"waitingCapacity":self.waiting,"maxBytes":self.limit,
            "active":q.active,"queued":q.pending.len(),"bytes":q.bytes,
            "peakInFlight":q.peak_jobs,"peakBytes":q.peak_bytes,"completed":q.completed,
            "busy":q.rejected,"cancelled":q.withdrawn,"longestWaitUs":q.max_wait_us,
            "longestExecutionUs":q.max_run_us,"longestPublishUs":q.max_publish_us,
            "longestCancelUs":q.max_cancel_us
        })
    }
}

#[derive(Default)]
pub(super) struct Pools {
    groups: Vec<Arc<Pool>>,
    workers: Vec<JoinHandle<()>>,
    output: Option<Arc<Output>>,
    dispatch: Option<Arc<DispatchFn>>,
}

impl Pools {
    pub(super) fn start(output: &Arc<Output>, dispatch: Arc<DispatchFn>) -> io::Result<Self> {
        let mut pools = Self {
            groups: Vec::with_capacity(LANES.len()),
            workers: Vec::new(),
            output: Some(output.clone()),
            dispatch: Some(dispatch),
        };
        // Spawn worker threads lazily on first demand per lane so self-checks
        // and idle MCP processes do not allocate 13 dormant OS threads.
        for (lane, label, workers, waiting, limit) in LANES {
            debug_assert_eq!(pools.groups.len(), lane as usize);
            pools.groups.push(Arc::new(Pool {
                state: Mutex::default(),
                wake: Condvar::new(),
                label,
                lane,
                workers,
                waiting,
                limit,
            }));
        }
        Ok(pools)
    }

    pub(super) fn admit(&mut self, lane: Lane, job: Job) -> Result<(), Value> {
        let pool = &self.groups[lane as usize];
        let need_worker = {
            let q = checked_lock(pool.state.lock(), "mcp.queue.spawn.lock").map_err(tool_err)?;
            q.spawned < pool.workers && q.active + q.pending.len() >= q.spawned
        };
        if need_worker
            && let (Some(output), Some(dispatch)) = (self.output.clone(), self.dispatch.clone())
        {
            let worker_pool = pool.clone();
            match Builder::new()
                .name(format!("pixelpen-mcp-{}", pool.label))
                .spawn(move || worker_pool.run_worker(&output, &*dispatch))
            {
                Ok(handle) => {
                    if let Ok(mut q) = checked_lock(pool.state.lock(), "mcp.queue.spawn.lock") {
                        q.spawned += 1;
                    }
                    self.workers.push(handle);
                }
                Err(_) => {
                    record("mcp.worker.start.failed");
                }
            }
        }
        pool.admit(job)
    }

    pub(super) fn withdraw(
        &self,
        op: &Arc<Operation>,
    ) -> Result<Option<Arc<ToolCall>>, &'static str> {
        for group in &self.groups {
            let mut q = checked_lock(group.state.lock(), "mcp.queue.withdraw.lock")?;
            if let Some(i) = q
                .pending
                .iter()
                .position(|j| Arc::ptr_eq(&j.call.operation, op))
            {
                let job = q
                    .pending
                    .remove(i)
                    .ok_or("INTERNAL: Pending operation unavailable.")?;
                if !q.pending.iter().any(|other| other.target == job.target) {
                    q.rotation.retain(|key| *key != job.target);
                }
                q.bytes -= job.bytes;
                q.withdrawn += 1;
                drop(q);
                op.finish(Some("CANCELLED"));
                return Ok(Some(job.call));
            }
        }
        Ok(None)
    }

    pub(super) fn diagnostics(&self) -> Vec<Value> {
        self.groups.iter().map(|p| p.diagnostics()).collect()
    }

    pub(super) fn shutdown(&mut self) -> bool {
        let mut clean = true;
        for pool in self.groups.drain(..) {
            // Shutdown can close a poisoned queue but must never dispatch from it.
            lock(&pool.state).closed = true;
            pool.wake.notify_all();
            clean &= !pool.state.is_poisoned();
        }
        for worker in self.workers.drain(..) {
            if worker.join().is_err() {
                record("mcp.worker.join.failed");
                clean = false;
            }
        }
        clean
    }
}

impl Drop for Pools {
    fn drop(&mut self) {
        // Also reap already-created workers if a later spawn fails.
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_reports_a_failed_join_and_still_reaps_the_other_workers() {
        let mut pools = Pools::default();
        let (tx, rx) = std::sync::mpsc::channel();
        pools
            .workers
            .push(std::thread::spawn(|| panic!("worker exited")));
        pools
            .workers
            .push(std::thread::spawn(move || tx.send(()).unwrap()));
        assert!(!pools.shutdown());
        assert!(pools.workers.is_empty());
        assert_eq!(rx.try_recv(), Ok(()));
        assert!(pools.shutdown());
    }
}
