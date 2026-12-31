//! Bounded bridge admission and the session's operation receipts. All state
//! transitions run under the short audit lock. No socket, filesystem or GUI
//! operation is performed while holding it.
use std::collections::HashSet;
use std::sync::atomic::AtomicUsize;

use super::*;
use serde_json::Map;

const WRITES: usize = 6;
const READS: usize = 4;
const STOPS: usize = 2;
const REQUEST_BYTES: usize = 48 * 1024 * 1024;
const HISTORY: usize = 200;
const RECEIPTS: usize = 512;

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && !id.starts_with("local.")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Waiting for a GUI response cannot consume the final ingress/control workers.
/// Each client gets one request, no per-connection OS thread or unbounded queue.
/// Workers spawn lazily on demand up to `WORKERS` so an idle desktop keeps zero
/// dormant bridge worker threads.
pub(super) fn serve(
    listener: TcpListener,
    shutdown: Arc<AtomicBool>,
    process: impl Fn(TcpStream) + Send + Sync + 'static,
) {
    const WORKERS: usize = WRITES + READS + STOPS + 4;
    let (send, receive) = mpsc::sync_channel::<(Instant, TcpStream)>(WORKERS);
    let receive = Arc::new(Mutex::new(receive));
    let process = Arc::new(process);
    let outstanding = Arc::new(AtomicUsize::new(0));
    let mut spawned = 0usize;
    let spawn_worker = |n: usize| {
        let (jobs, handle, closed, outstanding) = (
            receive.clone(),
            process.clone(),
            shutdown.clone(),
            outstanding.clone(),
        );
        let started = thread::Builder::new()
            .name(format!("live-{n}"))
            .spawn(move || {
                loop {
                    let next = match live_lock(&jobs) {
                        Ok(receiver) => receiver.recv(),
                        Err(_) => {
                            crate::diagnostics::record("live_bridge.queue_lock");
                            thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                    };
                    let Ok((at, mut socket)) = next else { break };
                    if closed.load(Ordering::Relaxed) {
                        outstanding.fetch_sub(1, Ordering::AcqRel);
                        break;
                    }
                    if at.elapsed() > Duration::from_secs(1) {
                        reject_overload(&mut socket);
                    } else {
                        serve_one(socket, handle.as_ref());
                    }
                    outstanding.fetch_sub(1, Ordering::AcqRel);
                }
            });
        if started.is_err() {
            crate::diagnostics::record("live_bridge.worker_start");
            false
        } else {
            true
        }
    };
    while !shutdown.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((mut socket, _)) => {
                if shutdown.load(Ordering::Relaxed) {
                    break;
                }
                // Count queued and running requests together. The next accept
                // can precede the first worker's recv during a burst.
                let ahead = outstanding.fetch_add(1, Ordering::AcqRel);
                if spawned < WORKERS && ahead >= spawned && spawn_worker(spawned) {
                    spawned += 1;
                }
                if spawned == 0 {
                    outstanding.fetch_sub(1, Ordering::AcqRel);
                    reject_overload(&mut socket);
                    continue;
                }
                if let Err(err) = send.try_send((Instant::now(), socket)) {
                    outstanding.fetch_sub(1, Ordering::AcqRel);
                    match err {
                        mpsc::TrySendError::Full((_, mut stream)) => reject_overload(&mut stream),
                        mpsc::TrySendError::Disconnected(_) => break,
                    }
                }
            }
            Err(_) => thread::sleep(Duration::from_millis(120)),
        }
    }
    drop(send);
    drop(receive);
}

/// The connection is the panic boundary, even for parsing before admission.
/// An isolated panic must neither strand the peer nor consume a worker.
fn serve_one(mut socket: TcpStream, handle: &impl Fn(TcpStream)) {
    let Ok(request) = socket.try_clone() else {
        reject_overload(&mut socket);
        return;
    };
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle(request))).is_err() {
        crate::diagnostics::record("live_bridge.connection");
        let _ = socket.set_nonblocking(false);
        let _ = socket.set_write_timeout(Some(Duration::from_millis(250)));
        write_http_json(
            &mut socket,
            500,
            &crate::agent_errors::envelope(
                "Live request failed. Check its operation status before retrying.",
                "INTERNAL",
            ),
        );
    }
    // The monitor and the parser hold duplicate sockets. Signal the end of
    // this single HTTP response explicitly before Winsock closes the last one.
    let _ = socket.shutdown(std::net::Shutdown::Write);
}

pub(super) fn busy(reason: &str) -> Value {
    json!({"ok":false, "code":"BUSY", "error":format!("BUSY: {reason}"),
        "stage":"admission", "retryAfterMs":120, "accepted":false})
}
fn reject_overload(stream: &mut TcpStream) {
    let _ = stream.set_write_timeout(Some(Duration::from_millis(25)));
    write_http_json(stream, 503, &busy("Live connection queue is full."));
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Lane {
    Write,
    Read,
    Stop,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    Queued,
    Confirming,
    Executing,
    Archiving,
    Reviewing,
    Committing,
}

impl Phase {
    fn name(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Confirming => "confirming",
            Self::Executing => "executing",
            Self::Archiving => "archiving",
            Self::Reviewing => "reviewing",
            Self::Committing => "committing",
        }
    }
}

pub(super) struct Admission {
    pub tab: Option<String>,
    pub stream: Option<String>,
    pub operation: Option<String>,
    pub lane: Lane,
    pub endpoint: &'static str,
    pub bytes: usize,
    pub signature: u64,
}

struct Live {
    entry: Admission,
    start: Instant,
    at: u64,
    phase: Phase,
    phase_start: Instant,
    elapsed: Map<String, Value>,
    claimed: bool,
}

impl Live {
    fn timing(&self) -> Map<String, Value> {
        let mut elapsed = self.elapsed.clone();
        let key = self.phase.name();
        let previous = elapsed.get(key).and_then(Value::as_u64).unwrap_or(0);
        elapsed.insert(
            key.to_owned(),
            json!(previous + self.phase_start.elapsed().as_micros() as u64),
        );
        elapsed
    }

    fn metrics(&self, id: &str) -> Value {
        json!({"requestId":id, "tabId":self.entry.tab, "lane":self.entry.lane,
            "source":self.entry.endpoint, "phase":self.phase, "startedAtMs":self.at,
            "elapsedMs":self.start.elapsed().as_millis() as u64, "phasesUs":self.timing(),
            "claimed":self.claimed})
    }
}

struct Receipt {
    signature: u64,
    state: Value,
}

#[derive(Default)]
pub(super) struct Runtime {
    live: HashMap<String, Live>,
    recent: VecDeque<Value>,
    results: HashMap<String, Receipt>,
    results_order: VecDeque<String>,
    retired: VecDeque<u64>,
    retired_set: HashSet<u64>,
    busy: u64,
    peak: usize,
    signature_key: std::collections::hash_map::RandomState,
}

fn code(error: &str) -> &str {
    crate::agent_errors::split_code(error).0.unwrap_or("ERROR")
}

pub(super) fn invalid(msg: &str) -> Value {
    crate::agent_errors::envelope(msg, "INVALID_ARGS")
}

impl Runtime {
    pub fn key(&self) -> std::collections::hash_map::RandomState {
        self.signature_key.clone()
    }

    fn by_operation(&self, operation: &str) -> Option<(&str, &Live)> {
        self.live
            .iter()
            .find(|(_, r)| r.entry.operation.as_deref() == Some(operation))
            .map(|(k, v)| (k.as_str(), v))
    }
    pub fn lookup(&self, operation: &str) -> Value {
        if let Some((id, row)) = self.by_operation(operation) {
            let mut state = row.metrics(id);
            state["operationId"] = json!(operation);
            state["streamId"] = json!(row.entry.stream);
            state["state"] = json!(if row.claimed { "committing" } else { "pending" });
            state["terminal"] = json!(false);
            return state;
        }
        self.results
            .get(operation)
            .map(|r| r.state.clone())
            .unwrap_or_else(|| {
                json!({"operationId":operation,"state":"unknown","terminal":false,"retrySafe":false})
            })
    }

    pub fn operation_request(&self, operation: &str) -> Option<String> {
        self.by_operation(operation)
            .filter(|(_, row)| !row.claimed)
            .map(|(id, _)| id.to_owned())
    }

    pub fn stream_request(&self, tab: &str, stream: &str) -> Option<String> {
        self.live
            .iter()
            .find(|(_, r)| {
                r.entry.lane == Lane::Write
                    && !r.claimed
                    && r.entry.tab.as_deref() == Some(tab)
                    && r.entry.stream.as_deref() == Some(stream)
            })
            .map(|(id, _)| id.clone())
    }

    pub fn replay(&self, operation: &str, signature: u64) -> Option<Value> {
        if self
            .retired_set
            .contains(&self.signature_key.hash_one(operation))
        {
            return Some(crate::agent_errors::coded(
                "UNKNOWN: Receipt expired. Inspect the current document before any further edit.",
            ));
        }
        let conflicting = || {
            crate::agent_errors::coded(
                "OPERATION_CONFLICT: operationId was used for different input.",
            )
        };
        if let Some((_, row)) = self.by_operation(operation) {
            return Some(if row.entry.signature != signature {
                conflicting()
            } else {
                json!({"ok":false,"code":"PENDING","error":"PENDING: Operation is still in progress. Query its status.","operationId":operation})
            });
        }
        self.results.get(operation).map(|r| {
            if r.signature != signature {
                return conflicting();
            }
            let mut state = r.state.clone();
            state["replayed"] = json!(true);
            state["ok"] = json!(state["state"] == "completed");
            if state["ok"] == false {
                let c = state["code"].as_str().unwrap_or("UNKNOWN").to_owned();
                state["error"] = json!(format!("{c}: See the operation receipt."));
            }
            state
        })
    }

    pub fn admit(&mut self, id: &str, entry: Admission) -> Result<(), Value> {
        if let Some(op) = entry.operation.as_deref()
            && let Some(result) = self.replay(op, entry.signature)
        {
            return Err(result);
        }
        let lane = entry.lane;
        let limit = match lane {
            Lane::Read => READS,
            Lane::Write => WRITES,
            Lane::Stop => STOPS,
        };
        let mut count = 0;
        let mut same = 0;
        let mut bytes = entry.bytes;
        for row in self.live.values() {
            if row.entry.lane == lane {
                count += 1;
                bytes += row.entry.bytes;
                if row.entry.tab == entry.tab {
                    same += 1;
                }
            } else if lane == Lane::Write
                && row.entry.lane == Lane::Stop
                && row.entry.tab == entry.tab
            {
                same += 1;
            }
        }
        // Never park a competing write behind a user decision. Every tab is
        // subject to the same per-lane cap, including aliases and pinned tabs.
        let same_full = same >= if lane == Lane::Read { 2 } else { 1 };
        if count >= limit || same_full || bytes > REQUEST_BYTES {
            self.busy += 1;
            return Err(busy(if same_full {
                "This tab already has an active request. Inspect before retrying."
            } else {
                "Live request limit reached."
            }));
        }
        let start = Instant::now();
        self.live.insert(
            id.to_owned(),
            Live {
                entry,
                start,
                at: now_ms(),
                phase: Phase::Queued,
                phase_start: start,
                elapsed: Map::new(),
                claimed: false,
            },
        );
        self.peak = self.peak.max(self.live.len());
        Ok(())
    }

    pub fn phase(&mut self, id: &str, stage: Phase, tab: Option<&str>) {
        let Some(row) = self.live.get_mut(id) else {
            return;
        };
        if row.entry.tab.is_none() {
            row.entry.tab = tab.map(str::to_owned);
        }
        if row.claimed || row.phase == stage {
            return;
        }
        row.elapsed = row.timing();
        row.phase_start = Instant::now();
        row.phase = stage;
    }

    pub fn claim(&mut self, id: &str) {
        self.phase(id, Phase::Committing, None);
        if let Some(row) = self.live.get_mut(id) {
            row.claimed = true;
        }
    }
    pub fn claimed(&self, id: &str) -> bool {
        self.live.get(id).is_some_and(|r| r.claimed)
    }

    pub fn publishing(&self, tab: &str, stream: &str) -> bool {
        self.live.values().any(|r| {
            r.claimed
                && r.entry.lane == Lane::Write
                && r.entry.tab.as_deref() == Some(tab)
                && r.entry.stream.as_deref() == Some(stream)
        })
    }

    pub fn complete(&mut self, id: &str, result: Result<&Value, &str>) {
        let Some(row) = self.live.remove(id) else {
            return;
        };
        let mut metrics = row.metrics(id);
        metrics["endedAtMs"] = json!(now_ms());
        metrics["result"] = json!(result.as_ref().err().map(|e| code(e)).unwrap_or("ok"));
        if self.recent.len() >= HISTORY {
            self.recent.pop_front();
        }
        self.recent.push_back(metrics);
        let Some(op) = row.entry.operation else {
            return;
        };
        let mut state = json!({"operationId":op,"tabId":row.entry.tab,"streamId":row.entry.stream,
            "atMs":now_ms(),"claimed":row.claimed,"terminal":true});
        match result {
            Ok(reply) => {
                state["state"] = json!("completed");
                // Never retain the project, path, operation body, prompts or an image.
                for k in [
                    "action",
                    "created",
                    "streamId",
                    "nextSeq",
                    "brushes",
                    "opCount",
                    "previousRevision",
                    "revision",
                    "changed",
                    "acceptedSeq",
                    "tabId",
                    "playback",
                    "clippedWrites",
                    "recoveryId",
                    "pendingReview",
                ] {
                    if let Some(value) = reply.get(k) {
                        state[k] = value.clone();
                    }
                }
                if let Some(kind) = reply.pointer("/autosave/kind") {
                    state["autosave"] = json!({"kind":kind});
                    if let Some(id) = reply.pointer("/autosave/recoveryId") {
                        state["autosave"]["recoveryId"] = id.clone();
                    }
                }
                if let Some(next) = reply.get("nextSeq").and_then(Value::as_u64) {
                    state["acceptedSeq"] = json!(next.saturating_sub(1));
                }
            }
            Err(error) => {
                let status = match code(error) {
                    "CANCELLED" => "cancelled",
                    "TIMEOUT" | "EXPIRED" if !row.claimed => "expired",
                    "UNKNOWN" => "unknown",
                    _ => "failed",
                };
                state["state"] = json!(status);
                state["code"] = json!(code(error));
                if status == "unknown" {
                    state["retrySafe"] = json!(false);
                    state["terminal"] = json!(false);
                }
            }
        }
        if self.results.len() >= RECEIPTS
            && let Some(old_id) = self.results_order.pop_front()
        {
            self.results.remove(&old_id);
            // Retain bounded identifiers to reject late automatic replays.
            if self.retired.len() == 8192
                && let Some(evicted) = self.retired.pop_front()
            {
                self.retired_set.remove(&evicted);
            }
            let hash = self.signature_key.hash_one(old_id);
            if self.retired_set.insert(hash) {
                self.retired.push_back(hash);
            }
        }
        if self.results.insert(
            op.clone(),
            Receipt {
                signature: row.entry.signature,
                state,
            },
        ).is_none() {
            self.results_order.push_back(op);
        }
    }

    pub fn snapshot(&self, history: usize) -> Value {
        let mut tabs: HashMap<&str, [usize; 3]> = HashMap::new();
        let mut active = Vec::new();
        for (id, r) in &self.live {
            if let Some(tab) = r.entry.tab.as_deref() {
                let counts = tabs.entry(tab).or_default();
                counts[match r.entry.lane {
                    Lane::Read => 0,
                    Lane::Write => 1,
                    Lane::Stop => 2,
                }] += 1;
            }
            active.push(r.metrics(id));
        }
        let tabs=tabs.into_iter().map(|(tab,[reads,writes,controls])|json!({
            "tabId":tab,"reads":reads,"writes":writes,"controls":controls,"inFlight":reads+writes+controls
        })).collect::<Vec<_>>();
        json!({"limits":{"writes":WRITES,"reads":READS,"stops":STOPS,"writesPerTab":1,
                "readsPerTab":2,"receiptCapacity":RECEIPTS},
            "active":active,"tabs":tabs,"busy":self.busy,"peak":self.peak,
            "recent":self.recent.iter().rev().take(history).collect::<Vec<_>>()})
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Control {
    pub action: String,
    pub operation_id: Option<String>,
    pub tab_id: Option<String>,
    pub stream_id: Option<String>,
}

impl Control {
    pub fn parse(body: &[u8]) -> Result<Self, Value> {
        let invalid = || {
            invalid(
                "Use status or cancelRequest with operationId, or stopStream with tabId and streamId.",
            )
        };
        let request: Self = serde_json::from_slice(body).map_err(|_| invalid())?;
        let allowed = match request.action.as_str() {
            "status" | "cancelRequest" => {
                request.tab_id.is_none()
                    && request.stream_id.is_none()
                    && request.operation_id.as_deref().is_some_and(valid_id)
            }
            "stopStream" => {
                request.operation_id.is_none()
                    && [&request.tab_id, &request.stream_id].into_iter().all(|s| {
                        s.as_deref()
                            .is_some_and(|v| !v.trim().is_empty() && v.len() <= 256)
                    })
            }
            _ => false,
        };
        if allowed { Ok(request) } else { Err(invalid()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(tab: &str, lane: Lane, op: &str) -> Admission {
        Admission {
            tab: Some(tab.into()),
            stream: Some("stream".into()),
            operation: if op.is_empty() {
                None
            } else {
                Some(op.to_owned())
            },
            lane,
            endpoint: "stream",
            bytes: 64,
            signature: 42,
        }
    }
    #[test]
    fn connection_unwind_replies_once_and_next_connection_works() {
        fn request(handle: impl Fn(TcpStream)) -> String {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let (socket, _) = listener.accept().unwrap();
            serve_one(socket, &handle);
            let mut reply = String::new();
            if let Err(error) = peer.read_to_string(&mut reply) {
                panic!("Did not receive a complete HTTP reply: {error}, bytes {reply:?}");
            }
            reply
        }
        let failed = request(|_| panic!("injected handler failure"));
        assert!(failed.starts_with("HTTP/1.1 500"), "{failed}");
        assert_eq!(failed.matches("HTTP/1.1").count(), 1);
        assert!(failed.contains("INTERNAL") && !failed.contains("injected"));
        assert!(
            request(|mut stream| write_http_json(&mut stream, 200, &json!({"ok":true})))
                .starts_with("HTTP/1.1 200")
        );
    }

    #[test]
    fn independent_control_read_and_write_permits() {
        let mut runtime = Runtime::default();
        runtime
            .admit("first", task("A", Lane::Write, "write"))
            .unwrap();
        let error = runtime
            .admit("second", task("A", Lane::Write, "other"))
            .unwrap_err();
        assert_eq!(error["code"], "BUSY");
        assert_eq!(error["accepted"], false);
        assert_eq!(
            runtime.stream_request("A", "stream").as_deref(),
            Some("first")
        );
        assert_eq!(runtime.stream_request("A", "another"), None);
        runtime.admit("read", task("A", Lane::Read, "")).unwrap();
        runtime.admit("read2", task("A", Lane::Read, "")).unwrap();
        assert!(runtime.admit("read3", task("A", Lane::Read, "")).is_err());
        runtime.admit("other", task("B", Lane::Write, "")).unwrap();
        runtime.admit("stop", task("A", Lane::Stop, "")).unwrap();
        runtime.complete("first", Err("CANCELLED: user"));
        assert!(runtime.admit("still", task("A", Lane::Write, "")).is_err());
        runtime.complete("stop", Ok(&json!({"ok":true})));
        runtime.admit("next", task("A", Lane::Write, "")).unwrap();
        assert_eq!(runtime.lookup("write")["state"], "cancelled");
        assert_eq!(runtime.lookup("other")["state"], "unknown");
        assert_eq!(runtime.snapshot(100)["busy"], 3);
    }

    #[test]
    fn live_create_has_one_workspace_slot_and_a_replayable_receipt() {
        let mut rt = Runtime::default();
        let create = |operation: &str| Admission {
            tab: None, stream: None, endpoint: "create", ..task("", Lane::Write, operation)
        };
        rt.admit("first", create("draw-1")).unwrap();
        assert_eq!(rt.admit("other", create("draw-2")).unwrap_err()["code"], "BUSY");
        assert_eq!(rt.replay("draw-1", 42).unwrap()["code"], "PENDING");
        assert_eq!(rt.operation_request("draw-1").as_deref(), Some("first"));
        rt.claim("first");
        assert!(rt.operation_request("draw-1").is_none());
        rt.complete("first", Ok(&json!({"created":true,"tabId":"new-tab","revision":0,"path":null})));
        let receipt = rt.replay("draw-1", 42).unwrap();
        assert_eq!(receipt["created"], true);
        assert_eq!(receipt["tabId"], "new-tab");
        assert_eq!(receipt["revision"], 0);
        assert_eq!(rt.replay("draw-1", 41).unwrap()["code"], "OPERATION_CONFLICT");
    }

    #[test]
    fn cancellation_cannot_win_after_claim_and_completed_steps_are_queryable() {
        let mut runtime = Runtime::default();
        runtime.admit("one", task("A", Lane::Write, "ink")).unwrap();
        runtime.phase("one", Phase::Confirming, Some("B"));
        assert_eq!(runtime.lookup("ink")["tabId"], "A");
        assert_eq!(runtime.replay("ink", 42).unwrap()["code"], "PENDING");
        assert!(runtime.operation_request("ink").is_some());
        runtime.claim("one");
        assert!(runtime.operation_request("ink").is_none());
        assert!(runtime.publishing("A", "stream"));
        assert_eq!(runtime.lookup("ink")["state"], "committing");
        runtime.complete(
            "one",
            Ok(
                &json!({"action":"append","opCount":7,"nextSeq":4,"private":"secret",
            "autosave":{"kind":"draft","recoveryId":"draft-1","error":"private path"}}),
            ),
        );
        runtime.complete("one", Err(cancellation::TIMEOUT));
        let replay = runtime.replay("ink", 42).unwrap();
        assert_eq!(replay["acceptedSeq"], 3);
        assert_eq!(replay["replayed"], true);
        assert_eq!(replay["autosave"]["recoveryId"], "draft-1");
        assert_eq!(
            runtime.replay("ink", 43).unwrap()["code"],
            "OPERATION_CONFLICT"
        );
        assert_eq!(runtime.lookup("ink")["state"], "completed");
        assert!(!replay.to_string().contains("private"));
        let metrics = runtime.snapshot(100);
        assert_eq!(metrics["recent"].as_array().unwrap().len(), 1);
        assert!(metrics["recent"][0]["phasesUs"]["confirming"].is_number());
        assert!(!metrics.to_string().contains("ink"));
    }

    #[test]
    fn bounded_results_block_late_replays_and_cannot_consume_control_reserve() {
        let mut rt = Runtime::default();
        for i in 0..=RECEIPTS {
            rt.admit("id", task("x", Lane::Write, &format!("op{i}")))
                .unwrap();
            rt.complete("id", Err(cancellation::TIMEOUT));
        }
        assert_eq!(rt.results.len(), RECEIPTS);
        assert_eq!(rt.recent.len(), HISTORY);
        assert_eq!(rt.lookup("op0")["retrySafe"], false);
        assert_eq!(rt.replay("op0", 42).unwrap()["code"], "UNKNOWN");
        for i in 0..WRITES {
            let id = format!("tab-{i}");
            rt.admit(&id, task(&id, Lane::Write, "")).unwrap();
        }
        assert!(rt.admit("overflow", task("Z", Lane::Write, "")).is_err());
        rt.admit("status", task("Z", Lane::Read, "")).unwrap();
        rt.admit("stop", task("tab-0", Lane::Stop, "")).unwrap();
    }

    #[test]
    fn poisoned_ingress_queue_keeps_its_receiver_and_messages() {
        let (send, receive) = mpsc::sync_channel(1);
        let jobs = Mutex::new(receive);
        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = jobs.lock().unwrap();
            panic!("injected queue worker failure");
        }));
        assert!(panic_result.is_err());

        send.send(7).unwrap();
        let receiver = live_lock(&jobs).expect("poisoned queue is recoverable");
        assert_eq!(receiver.recv().unwrap(), 7);
    }

    #[test]
    fn controls_budgets_and_target_pinning() {
        assert!(!valid_id("local.fix"));
        assert!(valid_id("draw-19.x_1"));
        assert!(Control::parse(br#"{"action":"stopStream","tabId":"a","streamId":""}"#).is_err());
        assert!(
            Control::parse(br#"{"action":"status","operationId":"valid","other":true}"#).is_err()
        );
        let mut snap = LiveSessionSnapshot {
            active_tab_id: Some("current".into()),
            agent_tab_id: Some("pinned".into()),
            tabs: vec![LiveTabSummary {
                id: "path".into(),
                path: Some("demo.pxp".into()),
                ..Default::default()
            }],
            ..Default::default()
        };
        let (mut by_path, _) = parse_request("/inspect", br#"{"path":"demo.pxp"}"#).unwrap();
        pin_target(&mut by_path, &snap);
        assert_eq!(by_path.tab_id.as_deref(), Some("path"));
        let (mut implied, _) = parse_request("/inspect", b"{}").unwrap();
        pin_target(&mut implied, &snap);
        snap.agent_tab_id = None;
        pin_target(&mut implied, &snap);
        assert_eq!(implied.tab_id.as_deref(), Some("pinned"));
        assert!(
            parse_request(
                "/stream",
                br#"{"action":"begin","approvalTimeoutMs":180001}"#
            )
            .is_err()
        );
        assert!(parse_request("/inspect", br#"{"operationId":"w"}"#).is_err());
        assert_eq!(
            client_reply_timeout_secs("/stream", Some(br#"{"action":"finish"}"#)),
            132
        );
        assert_eq!(
            client_reply_timeout_secs("/stream", Some(br#"{"action":"append"}"#)),
            24
        );
    }
}
