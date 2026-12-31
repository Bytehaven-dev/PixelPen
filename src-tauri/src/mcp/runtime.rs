use super::output::Output;
use super::pool::{Job, Lane, Pools};
use super::*;
use crate::diagnostics::{checked_lock, record};
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};

const MAX_INPUT: usize = 32 * 1024 * 1024;
const MAX_HEADER: usize = 8192;
const MAX_TOKEN: usize = 4096;

fn valid_id(id: &Value) -> bool {
    id.is_number() || id.as_str().is_some_and(|s| s.len() <= MAX_TOKEN)
}

// A peer can close its stdout reader while keeping stdin open. A blocking
// stdin read must not prevent shutdown after the writer reports failure.
// The rendezvous channel allows at most one extra bounded frame in the reader.
pub(super) fn serve_stdio(dispatch: Arc<DispatchFn>) -> i32 {
    use std::sync::mpsc::{self, RecvTimeoutError};
    use std::time::Duration;

    let (tx, rx) = mpsc::sync_channel(0);
    let input = std::thread::Builder::new()
        .name("pixelpen-mcp-stdin".into())
        .spawn(move || {
            let mut reader = BufReader::new(io::stdin().lock());
            loop {
                let frame = next_request(&mut reader);
                let last = !matches!(frame, Ok(Some(_)));
                if tx.send(frame).is_err() || last {
                    break;
                }
            }
        });
    let Ok(input) = input else {
        record("mcp.stdin.start.failed");
        return 1;
    };
    let status = serve(
        |output| loop {
            match rx.recv_timeout(Duration::from_millis(250)) {
                Ok(frame) => break frame,
                Err(RecvTimeoutError::Timeout) if output.failed() => break Ok(None),
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break Err(io::ErrorKind::BrokenPipe.into()),
            }
        },
        io::stdout(),
        dispatch,
    );
    // On transport failure only the stdin thread may still be blocked. The
    // --mcp entry point exits the process after all tool workers are reaped.
    if status == 0 && input.join().is_err() {
        record("mcp.stdin.join.failed");
        return 1;
    }
    status
}

pub(super) fn serve(
    mut read_frame: impl FnMut(&Output) -> io::Result<Option<Vec<u8>>>,
    writer: impl Write + Send + 'static,
    dispatch: Arc<DispatchFn>,
) -> i32 {
    let inflight = InFlight::default();
    let Ok((output, done)) = Output::start(writer, inflight.clone()) else {
        record("mcp.stdout.start.failed");
        return 1;
    };
    let Ok(pools) = Pools::start(&output, dispatch) else {
        record("mcp.worker.start.failed");
        drop(output);
        output::drained(done);
        return 1;
    };
    let mut server = Session {
        output,
        inflight,
        pools,
        registry: local::Registry::default(),
        tasks: tasks::Registry::default(),
        forms: elicitation::Pending::default(),
        family: "",
        legacy_current: false,
        modern_only: false,
    };
    let mut session = false;
    let mut failed = false;
    while !server.output.failed() {
        let data = match catch_unwind(AssertUnwindSafe(|| read_frame(&server.output))) {
            Ok(Ok(Some(data))) => data,
            Ok(Ok(None)) => break,
            Ok(Err(_)) => {
                record("mcp.stdin.read.failed");
                failed = true;
                break;
            }
            Err(_) => {
                record("mcp.stdin.panic");
                failed = true;
                break;
            }
        };
        let request = match serde_json::from_slice::<Value>(&data) {
            Ok(msg) => msg,
            Err(err) => {
                server.output.send(jsonrpc_error(
                    Value::Null,
                    -32700,
                    format!("Parse error: {err}"),
                ));
                continue;
            }
        };
        if request["jsonrpc"] != "2.0" || !request["method"].is_string() {
            server.output.send(jsonrpc_error(
                request.get("id").filter(|id| valid_id(id)).cloned().unwrap_or(Value::Null),
                -32600,
                "Invalid JSON-RPC request".into(),
            ));
            continue;
        }
        let bytes = data.len().max(resident(&request));
        drop(data);
        session |= request["params"]["_meta"].get(wire::VERSION).is_some() || matches!(
            request["method"].as_str(),
            Some("initialize" | "notifications/initialized")
        );
        server.accept(request, bytes);
    }
    // Legacy clients can supply a single line and EOF before the socket
    // connects. Once connected, EOF withdraws that exchange. Never suppress
    // an already completed reply queued solely behind a slow stdout reader.
    server.withdraw_pending(failed, session);
    server.tasks.cancel_pending(&server.pools);
    failed |= !server.pools.shutdown();
    drop(server);
    if output::drained(done) && !failed {
        0
    } else {
        1
    }
}

pub(super) fn next_request(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut data = Vec::new();
    loop {
        data.clear();
        if reader
            .by_ref()
            .take(MAX_INPUT as u64 + 1)
            .read_until(b'\n', &mut data)?
            == 0
        {
            return Ok(None);
        }
        if data.len() > MAX_INPUT {
            return Err(io::Error::other("MCP frame too large"));
        }
        let line = data.trim_ascii();
        if line.is_empty() {
            continue;
        }
        let parse_content_length = |line: &[u8]| -> Option<usize> {
            let prefix = line.get(..15)?;
            if !prefix.eq_ignore_ascii_case(b"content-length:") {
                return None;
            }
            std::str::from_utf8(line[15..].trim_ascii())
                .ok()
                .and_then(|n| n.parse::<usize>().ok())
        };
        let is_header = line.starts_with(b"Content-Length:")
            || line.starts_with(b"content-length:")
            || line.get(..15).is_some_and(|p| p.eq_ignore_ascii_case(b"content-length:"))
            || line.get(..13).is_some_and(|p| p.eq_ignore_ascii_case(b"content-type:"));
        if is_header {
            let mut content_length = if line.get(..15).is_some_and(|p| p.eq_ignore_ascii_case(b"content-length:")) {
                Some(
                    parse_content_length(line)
                        .filter(|n| (1..=MAX_INPUT).contains(n))
                        .ok_or_else(|| io::Error::other("Invalid MCP Content-Length"))?,
                )
            } else {
                None
            };
            let mut remaining = MAX_HEADER;
            loop {
                data.clear();
                let size = reader
                    .by_ref()
                    .take(remaining as u64)
                    .read_until(b'\n', &mut data)?;
                if size == 0 || size == remaining {
                    return Err(io::Error::other("Invalid MCP headers"));
                }
                remaining -= size;
                let trimmed = data.trim_ascii();
                if trimmed.is_empty() {
                    break;
                }
                if trimmed.get(..15).is_some_and(|p| p.eq_ignore_ascii_case(b"content-length:")) {
                    let parsed = parse_content_length(trimmed)
                        .filter(|n| (1..=MAX_INPUT).contains(n))
                        .ok_or_else(|| io::Error::other("Invalid MCP Content-Length"))?;
                    if content_length.replace(parsed).is_some() {
                        return Err(io::Error::other("Duplicate MCP Content-Length"));
                    }
                }
            }
            let len = content_length
                .ok_or_else(|| io::Error::other("Missing MCP Content-Length"))?;
            let mut body = Vec::with_capacity(len.min(64 * 1024));
            reader.by_ref().take(len as u64).read_to_end(&mut body)?;
            if body.len() != len {
                return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
            }
            return Ok(Some(body));
        }
        return Ok(Some(data));
    }
}

// Charge decoded arrays and object keys as well as the serialized input.
// Unknown fields count too. This is an admission budget, not an RSS limit.
pub(super) fn resident(v: &Value) -> usize {
    std::mem::size_of::<Value>()
        + match v {
            Value::String(s) => s.capacity(),
            Value::Array(a) => a.iter().map(resident).sum(),
            Value::Object(o) => o.iter().map(|(k, v)| 80 + k.capacity() + resident(v)).sum(),
            _ => 0,
        }
}

struct Session {
    output: Arc<Output>,
    inflight: InFlight,
    pools: Pools,
    registry: local::Registry,
    tasks: tasks::Registry,
    forms: elicitation::Pending,
    family: &'static str,
    legacy_current: bool,
    modern_only: bool,
}

// clientInfo is self-reported. Keep only a known family label in the session.
fn client_family(name: &str) -> &'static str {
    if name.len() > 64 {
        return "";
    }
    match name.trim().to_ascii_lowercase().replace([' ', '_'], "-").as_str() {
        "codex" | "openai-codex" | "codex-cli" | "codex-cli-rs" | "codex-desktop"
        | "codex-mcp-client" | "codex-rmcp-client" => "codex",
        "antigravity" | "google-antigravity" | "antigravity-cli" | "antigravity-ide"
        | "antigravity-app" | "antigravity-client" | "antigravity-mcp-client" => "antigravity",
        "dsh" | "deepseek-harness" | "dsh-mcp-client" | "@deepseek-ai/dsh-mcp-client" => "dsh",
        _ => "",
    }
}

impl Session {
    fn table(&self) -> Option<MutexGuard<'_, HashMap<RequestIdKey, Arc<ToolCall>>>> {
        match checked_lock(self.inflight.lock(), "mcp.inflight.lock") {
            Ok(table) => Some(table),
            Err(_) => {
                // Do not accept IDs against an untrusted cancellation table.
                self.output.fail("mcp.inflight.failed");
                None
            }
        }
    }

    fn withdraw_pending(&self, failed: bool, session: bool) {
        let Some(table) = self.table() else { return };
        let pending = table.values().cloned().collect::<Vec<_>>();
        drop(table);
        for call in pending {
            if failed
                || self.output.failed()
                || call
                    .live
                    .as_ref()
                    // Check in connection order so a socket attached between
                    // the two observations cannot escape session teardown.
                    .is_some_and(|conn| (session && conn.waiting()) || conn.connected())
            {
                self.withdraw(&call.key);
            }
        }
    }

    fn withdraw(&self, key: &RequestIdKey) {
        let Some(mut table) = self.table() else {
            return;
        };
        let call = table.remove(key);
        drop(table);
        if let Some(call) = call {
            call.cancel();
            if self.pools.withdraw(&call.operation).is_err() {
                self.output.fail("mcp.withdraw.failed");
            }
        }
    }

    fn respond(&self, id: Value, mut result: Value, modern: bool) {
        if modern {
            wire::complete(&mut result);
        }
        self.output
            .send(json!({"jsonrpc":"2.0","id":id,"result":result}));
    }

    fn local_control(&self, id: &str, action: &str) -> Value {
        let Some(op) = self.registry.find(id) else {
            return tool_ok_json(&json!({"ok":true,"operationId":id,"scope":"local",
                "state":"unknown","terminal":false,"retrySafe":false}));
        };
        if action == "cancelRequest" {
            op.cancel();
            match self.pools.withdraw(op) {
                Ok(Some(call)) => {
                    let mut payload =
                        crate::agent_errors::coded("CANCELLED: Withdrawn from the local queue.");
                    payload["operation"] = op.report(id);
                    self.output.finish(call, structured_error(&payload), false);
                }
                Ok(None) => {}
                Err(error) => return tool_err(error),
            }
        }
        let mut receipt = op.report(id);
        if action == "cancelRequest" {
            receipt["cancelled"] = json!(receipt["state"] == "cancelled");
        }
        tool_ok_json(&receipt)
    }

    fn accept(&mut self, mut msg: Value, bytes: usize) {
        let method = msg["method"].as_str().unwrap_or("");
        if msg.get("id").is_none() {
            if method == "notifications/cancelled"
                && let Some(id) = msg["params"].get("requestId").filter(|id| valid_id(id))
            {
                self.withdraw(&RequestIdKey::from_value(id));
            }
            return;
        }
        if !valid_id(&msg["id"]) {
            self.output.send(jsonrpc_error(
                Value::Null,
                -32600,
                "Invalid request ID".into(),
            ));
            return;
        }
        let id = msg["id"].clone();
        let key = RequestIdKey::from_value(&id);
        let Some(table) = self.table() else { return };
        let duplicate = table.contains_key(&key);
        drop(table);
        if duplicate {
            // This invalid message has no unambiguous response ID. Preserve
            // the existing request and its cancellation slot.
            self.output.send(jsonrpc_error(
                Value::Null,
                -32600,
                "Duplicate in-flight request ID".into(),
            ));
            return;
        }
        if method.starts_with("notifications/") {
            self.output.send(jsonrpc_error(id, -32600, "Notifications must omit id".into()));
            return;
        }
        let modern = match wire::modern(method, &msg["params"], &id) {
            Ok(value) => value,
            Err(error) => {
                self.output.send(error);
                return;
            }
        };
        if modern {
            self.modern_only = true;
        } else if method == "initialize" {
            self.modern_only = false;
        } else if self.modern_only {
            self.output.send(jsonrpc_error(id, -32602,
                "Missing per-request MCP metadata. Legacy clients must initialize first.".into()));
            return;
        }
        if modern && matches!(method, "tasks/get" | "tasks/cancel" | "tasks/update") {
            if !tasks::supported(&msg["params"]) {
                let mut error = jsonrpc_error(id, -32021, "Missing required client capability".into());
                error["error"]["data"] = json!({
                    "requiredCapabilities":{"extensions":{(tasks::EXTENSION):{}}}
                });
                self.output.send(error);
                return;
            }
            match self.tasks.request(method, &msg["params"], &self.pools) {
                Ok(result) => self.respond(id, result, true),
                Err((code, reason)) => self.output.send(jsonrpc_error(id, code, reason.into())),
            }
            return;
        }
        if method == "resources/read" && msg["params"]["uri"] == "pixelpen://diagnostics" {
            let snapshot = json!({"scope":"mcp","groups":self.pools.diagnostics(),
                "output":self.output.diagnostics(),"localOperations":self.registry.diagnostics(),
                "tasks":self.tasks.diagnostics()});
            let mut result = resource_contents("pixelpen://diagnostics", "application/json", &snapshot.to_string());
            if modern {
                wire::complete(&mut result);
                cache::annotate(method, &msg["params"], &mut result);
            }
            self.respond(id, result, false);
            return;
        }
        if method != "tools/call" {
            if let Some(mut response) = handle_jsonrpc_message(&msg) {
                if method == "initialize" && response.get("result").is_some() {
                    self.family = client_family(msg["params"]["clientInfo"]["name"].as_str().unwrap_or_default());
                    self.legacy_current = response["result"]["protocolVersion"] == SUPPORTED_PROTOCOL_VERSION;
                } else if method == "tools/list" && self.legacy_current && !modern {
                    wire::tools(&mut response["result"], false);
                }
                self.output.send(response);
            }
            return;
        }
        let received = Instant::now();
        let name = match wire::tool_name(&msg["params"], modern || self.legacy_current) {
            Ok(name) => name.to_owned(),
            Err(error) => {
                self.output.send(jsonrpc_error(id, -32602, error.into()));
                return;
            }
        };
        let params = &mut msg["params"];
        let family = if modern {
            client_family(params["_meta"][wire::CLIENT]["name"].as_str().unwrap_or_default())
        } else {
            self.family
        };
        let mut args = params.get_mut("arguments").map(Value::take).unwrap_or_else(|| json!({}));
        // Complete any client form before reserving an operation or scheduling
        // a write. A rejected or stale reply never consumes a worker slot.
        if let Some(result) = self.forms.prepare(&name, params, &mut args, modern, &id) {
            self.respond(id, result, modern);
            return;
        }
        if (modern || self.legacy_current) && let Some(hint) = catalog::argument_error(&name, &args) {
            self.respond(id, tool_err(hint), modern);
            return;
        }
        let progress = params
            .get("_meta")
            .and_then(|m| m.get("progressToken"))
            .filter(|t| t.is_number() || t.as_str().is_some_and(|s| s.len() <= MAX_TOKEN))
            .cloned();
        let lane = Lane::classify(&name, &args);
        let operation = Arc::new(Operation::with_diagnostics(record));
        let mut replay = None;
        // Leave all guide fields intact for validation. A receipt must never replace the text.
        let local_id = if !lane.live() && name != "pixelpen_art_guide" {
            match self.registry.reserve(&name, &mut args, &operation) {
                Ok(id) => id,
                Err(result) if result["structuredContent"]["scope"] == "local" => {
                    replay = Some(result);
                    None
                }
                Err(result) => {
                    self.respond(id, result, modern);
                    return;
                }
            }
        } else {
            None
        };
        // The extension is optional per request. Fall back to the ordinary
        // result when the retained task budget is full, never evict a receipt.
        let asynchronous = modern && replay.is_none() && tasks::eligible(&name, params, &args)
            && self.tasks.available();
        let call = Arc::new(ToolCall {
            id,
            modern,
            task: asynchronous.then(tasks::Task::new),
            key: key.clone(),
            flag: AtomicBool::new(false),
            operation,
            live: lane.live().then(|| live_bridge::ClientConnection::for_mcp(family)),
            local_id,
            received,
            progress,
        });
        if !asynchronous {
            let Some(mut table) = self.table() else { return };
            table.insert(key, call.clone());
        }
        if self.output.failed() {
            self.withdraw(&call.key);
            return;
        }
        if let Some(receipt) = replay {
            self.output.opening(&call);
            self.output.finish(call, receipt, true);
            return;
        }
        if name == "pixelpen_live_control"
            && let Some(id) = args["operationId"]
                .as_str()
                .filter(|id| id.starts_with(local::PREFIX))
        {
            self.output.opening(&call);
            let result = if let Some(action @ ("status" | "cancelRequest")) =
                args["action"].as_str()
                && local::valid_id(id)
                && id.len() > local::PREFIX.len()
                && args.as_object().is_some_and(|o| o.len() == 2)
            {
                self.local_control(id, action)
            } else {
                tool_err("INVALID_ARGS: Use status or cancelRequest with a local operationId.")
            };
            self.output.finish(call, result, true);
            return;
        }
        let target = Job::target(&args);
        if let Err(failure) = self.pools.admit(
            lane,
            Job {
                name,
                args,
                bytes,
                target,
                call: call.clone(),
            },
        ) {
            if let Some(id) = &call.local_id {
                self.registry.unreserve(id);
            }
            if asynchronous {
                self.respond(call.id.clone(), failure, true);
            } else {
                self.output.finish(call, failure, false);
            }
        } else if let Some(task) = &call.task {
            let handle = self.tasks.publish(&call, task);
            self.respond(call.id.clone(), handle, true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs, process::Command, sync::mpsc, thread, time::Duration};

    struct Lines(mpsc::Sender<Value>);

    #[test]
    fn client_identity_is_reduced_to_known_labels() {
        assert_eq!(client_family("codex-mcp-client"), "codex");
        assert_eq!(client_family("antigravity-client"), "antigravity");
        assert_eq!(client_family("Google Antigravity"), "antigravity");
        assert_eq!(client_family("dsh-mcp-client"), "dsh");
        for name in ["", "dsh-mcp-probe", "unrelated-codex", "Antigravity\r\nExtra: header"] {
            assert_eq!(client_family(name), "");
        }
    }

    impl Write for Lines {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            for line in bytes.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
                self.0.send(serde_json::from_slice(line).unwrap()).unwrap();
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn tool_panic_is_logged_and_the_same_worker_can_answer_again() {
        // A hook is process-wide. Install it only in a child with its own log
        // directory; parallel tests must retain libtest's normal panic hook.
        const CHILD: &str = "PIXELPEN_TEST_MCP_PANIC_CHILD";
        if env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let output = Command::new(env::current_exe().unwrap())
                .args(["--exact", "mcp::runtime::tests::tool_panic_is_logged_and_the_same_worker_can_answer_again"])
                .env(CHILD, "1")
                .env("PIXELPEN_APP_DATA_DIR", dir.path())
                .output().unwrap();
            assert!(output.status.success(), "{output:?}");
            let log = fs::read_to_string(dir.path().join("logs/native.log")).unwrap();
            assert!(
                log.lines()
                    .any(|line| line.contains("thread=pixelpen-mcp-write/")
                        && line.contains("source=runtime.rs:")
                        && line.ends_with("event=panic")),
                "{log}"
            );
            assert!(log.contains("event=mcp.worker.panic"));
            assert!(!log.contains("PRIVATE_PAYLOAD") && !log.contains("local.sensitive"));
            assert!(!String::from_utf8_lossy(&output.stderr).contains("PRIVATE_PAYLOAD"));
            return;
        }
        crate::diagnostics::install();
        // The write lane has one worker. Neither the panic nor partial
        // publication may suppress the reply or discard the following job.
        let request = |id, args, meta| {
            json!({
                "jsonrpc":"2.0", "id":id, "method":"tools/call",
                "params":{"name":"pixelpen_export","arguments":args,"_meta":meta}
            })
        };
        let first = request(
            1,
            json!({"operationId":"local.sensitive","fault":true}),
            json!({"progressToken":"progress"}),
        );
        let second = request(2, json!({"operationId":"local.next"}), Value::Null);
        let input = format!("{first}\n{second}\n");
        let (tx, rx) = mpsc::channel();
        let (done, exit) = mpsc::channel();
        let server = thread::spawn(move || {
            let status = run_io_with_calls(input.as_bytes(), Lines(tx), |_, args, _| {
                if args["fault"] == true {
                    crate::project_io::operation::claim()
                        .unwrap()
                        .committed("image", ["one.png"]);
                    panic!("PRIVATE_PAYLOAD");
                }
                assert!(!crate::project_io::operation::stopped());
                tool_ok_json(&json!({"ok":true}))
            });
            done.send(status).unwrap();
        });
        assert_eq!(exit.recv_timeout(Duration::from_secs(10)).unwrap(), 0);
        server.join().unwrap();
        let replies = rx.try_iter().collect::<Vec<_>>();
        assert_eq!(replies.len(), 4, "{replies:?}");
        assert_eq!(replies[0]["params"]["progress"], 0);
        assert_eq!(replies[1]["params"]["progress"], 1);
        assert_eq!(replies[2]["id"], 1);
        let failure = &replies[2]["result"];
        assert_eq!(failure["isError"], true);
        let payload = &failure["structuredContent"];
        assert_eq!(payload["code"], "INTERNAL");
        assert_eq!(payload["ok"], false);
        assert_eq!(payload["operation"]["state"], "partial");
        assert_eq!(payload["operation"]["committedCount"], 1);
        assert_eq!(payload["operation"]["errorCode"], "INTERNAL");
        assert_eq!(payload["operation"]["retrySafe"], false);
        assert_eq!(
            serde_json::from_str::<Value>(failure["content"][0]["text"].as_str().unwrap()).unwrap(),
            *payload
        );
        assert!(!failure.to_string().contains("PRIVATE_PAYLOAD"));
        assert_eq!(replies[3]["id"], 2);
        assert_eq!(
            replies[3]["result"]["structuredContent"]["operation"]["state"],
            "completed"
        );
    }

    #[test]
    fn transport_errors_and_unwinds_fail_the_session() {
        struct Broken(bool);
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                if self.0 {
                    panic!("reader unavailable");
                }
                Err(io::ErrorKind::BrokenPipe.into())
            }
        }
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                if self.0 {
                    panic!("writer unavailable");
                }
                Err(io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        for panic in [false, true] {
            let input = b"{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":1}\n";
            assert_eq!(run_io(input.as_slice(), Broken(panic)), 1);
            assert_eq!(run_io(BufReader::new(Broken(panic)), io::sink()), 1);
        }
    }
}
