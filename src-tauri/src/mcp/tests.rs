use super::*;

#[test]
fn brush_plan_and_steps_are_discoverable_in_both_schemas() {
    let tools = tool_definitions();
    let stream = tools.as_array().unwrap().iter().find(|t| t["name"] == "pixelpen_live_stream").unwrap();
    let fields = &stream["inputSchema"]["properties"];
    assert_eq!(fields["brushes"]["minItems"], 2);
    assert_eq!(fields["brushes"]["maxItems"], 8);
    assert_eq!(fields["batches"]["maxItems"], 8);
    assert_eq!(fields["batches"]["items"]["properties"]["ops"]["maxItems"], 256);
    assert!(fields["action"]["enum"].as_array().unwrap().contains(&json!("stopBrush")));
    assert_eq!(agent_ops::schema_json()["live"]["stream"]["brushes"]["defaultLimit"], 3);
}

fn error_body(result: &Value) -> &Value {
    assert_eq!(result["isError"], true, "{result}");
    let body = &result["structuredContent"];
    assert_eq!(body["ok"], false, "{result}");
    assert!(body["code"].as_str().is_some_and(crate::agent_errors::is_known), "{body}");
    assert!(body["error"].as_str().is_some_and(|s| !s.is_empty()), "{body}");
    let text: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(&text, body);
    body
}

#[test]
fn live_status_rejects_invalid_verification_without_echoing_it() {
    for invalid in [json!(null), json!(123), json!("do-not-echo\r\nX-Other: value")] {
        let result = dispatch_tool("pixelpen_live_status", json!({"verificationId":invalid}), None);
        assert_eq!(error_body(&result)["code"], "INVALID_ARGS");
        assert!(!result.to_string().contains("do-not-echo"));
    }
}

#[test]
fn error_contract_keeps_structured_codes_details_and_unknown_tokens() {
    let unknown = tool_err("FUTURE_TOOL: 旧版消息");
    let body = error_body(&unknown);
    assert_eq!(body["code"], "ERROR");
    assert_eq!(body["details"]["rawCode"], "FUTURE_TOOL");
    assert_eq!(body["error"], "FUTURE_TOOL: 旧版消息");

    let original = json!({
        "ok":false, "error":"CANCELLED: verbatim", "code":"REVISION_CONFLICT",
        "operationId":"abc", "retryable":true, "details":{"expected":5}
    });
    let live = AppError::external(live_bridge::LiveClientError(original.clone()));
    assert_eq!(failure_payload(&live, "ERROR"), original);
    let mut future = original.clone();
    future["code"] = json!("FUTURE_SERVER");
    let live = AppError::external(live_bridge::LiveClientError(future));
    let payload = failure_payload(&live, "INVALID_INPUT");
    assert_eq!(payload["code"], "ERROR");
    assert_eq!(payload["details"], json!({"expected":5,"rawCode":"FUTURE_SERVER"}));
    assert_eq!(payload["error"], original["error"]);
    assert_eq!(payload["operationId"], "abc");
    assert_eq!(payload["retryable"], true);

    let io = io::Error::new(io::ErrorKind::PermissionDenied, "CANCELLED: filename");
    assert_eq!(failure_payload(&io.into(), "INVALID_INPUT"), json!({
        "ok":false, "code":"PERMISSION_DENIED", "error":"CANCELLED: filename"
    }));
    let invalid = live_image_result(json!({"pngBase64":123}), "Missing live preview PNG").unwrap();
    assert_eq!(error_body(&invalid)["code"], "INVALID_RESPONSE");
    assert_eq!(error_body(&invalid)["error"], "Missing live preview PNG");
}

#[test]
fn error_contract_import_and_export_distinguish_bad_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str| dir.path().join(name);
    let output = file("result.pxp");
    std::fs::write(file("bad.png"), b"not a png file").unwrap();
    for (input, expected) in [
        ("bad.png", "INPUT_CORRUPT"), ("missing.png", "FILE_MISSING"),
        ("bad.xyz", "UNSUPPORTED_FORMAT"),
    ] {
        let result = dispatch_tool("pixelpen_import_asset", json!({
            "inputPath":file(input), "outputPath":output
        }), None);
        assert_eq!(error_body(&result)["code"], expected, "{result}");
        assert!(!output.exists());
    }
    let args = json!({"inputPath":file("bad.png"),"outputPath":output,"cellW":2});
    assert_eq!(error_body(&dispatch_tool("pixelpen_import_asset", args, None))["code"], "INVALID_ARGS");
    std::fs::write(file("damaged.pxp"), b"broken project").unwrap();
    for (args, expected) in [
        (json!({}), "INVALID_ARGS"),
        (json!({"path":file("missing.pxp")}), "FILE_MISSING"),
        (json!({"path":file("bad.xyz")}), "UNSUPPORTED_FORMAT"),
        (json!({"path":file("damaged.pxp")}), "CORRUPT_PROJECT"),
    ] {
        let result = dispatch_tool("pixelpen_export", args, None);
        assert_eq!(error_body(&result)["code"], expected, "{result}");
    }
}

#[test]
fn error_contract_macro_and_batch_tools_expose_first_failure_and_keep_reports() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("broken.pxp");
    std::fs::write(&bad, b"broken project").unwrap();
    let run = dispatch_tool("pixelpen_run_macro", json!({
        "path":bad, "macro":{"steps":[{"kind":"cleanup","maxIslandSize":1}]}
    }), None);
    let body = error_body(&run);
    assert_eq!(body["code"], "CORRUPT_PROJECT");
    assert_eq!(body["entries"][0]["path"], json!(bad));
    assert_eq!(body["entries"][0]["success"], false);
    assert_eq!(body["entries"][0]["error"], body["error"]);
    let sync = dispatch_tool("pixelpen_batch_sync", json!({"root":dir.path()}), None);
    let body = error_body(&sync);
    assert_eq!(body["entries"][0]["status"], "failed");
    assert_eq!(body["entries"][0]["code"], body["code"]);
    assert_eq!(body["code"], "CORRUPT_PROJECT");
    let unify = dispatch_tool("pixelpen_unify_assets", json!({
        "inputPath":bad, "outputDir":dir.path().join("out")
    }), None);
    let body = error_body(&unify);
    assert_eq!(body["failed"], 1);
    assert_eq!(body["entries"][0]["error"], body["error"]);
    assert_eq!(std::fs::read(&bad).unwrap(), b"broken project");

    let doc = agent_ops::create_project(serde_json::from_value(json!({
        "width":2,"height":2,
        "exportProfiles":[
            {"id":"a","name":"One","target":"png-sheet","outputDir":"dupes","baseName":"sprite"},
            {"id":"b","name":"Two","target":"png-sheet","outputDir":"dupes","baseName":"sprite"}
        ]
    })).unwrap()).unwrap();
    let path = dir.path().join("source.pxp");
    crate::project_io::write_project(&path, &doc).unwrap();
    let export = dispatch_tool("pixelpen_export", json!({
        "path":path, "target":"png-sheet", "outputDir":""
    }), None);
    let body = error_body(&export);
    assert_ne!(body["code"], "ERROR");
    assert_eq!(body["results"][0]["code"], body["code"]);
    assert_eq!(body["results"][0]["error"], body["error"]);
    assert_eq!(body["results"][0]["success"], false);
    assert_eq!(body["results"][0]["files"], json!([]));
    let missing = dispatch_tool("pixelpen_export", json!({"path":path,"profile":"absent"}), None);
    assert_eq!(error_body(&missing)["code"], "NOT_FOUND");
    let conflict = dispatch_tool("pixelpen_export", json!({"path":path,"allProfiles":true}), None);
    let body = error_body(&conflict);
    assert_eq!(body["code"], "CONFLICT");
    let results = body["results"].as_array().unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r["code"] == "CONFLICT" && r["success"] == false));
    assert!(!dir.path().join("dupes").exists());
}

#[test]
fn error_contract_nested_partial_success_does_not_hide_a_failed_export() {
    let mut entry = json!({"path":"one.pxp","exports":[
        {"success":true,"files":["ok.png"]},
        {"success":false,"code":"LIMIT_EXCEEDED","error":"尺寸超限。","details":{"max":4096}},
        {"success":false,"error":"FUTURE: other failure"}
    ]});
    assert!(summarize_failures(&mut entry, "exports", "EXPORT_FAILED"));
    entry["success"] = json!(false);
    let report = json!({"entries":[{"path":"ok.pxp","success":true},entry]});
    let result = batch_result(report, "entries", "BATCH_FAILED");
    let body = error_body(&result);
    assert_eq!(body["code"], "LIMIT_EXCEEDED");
    assert_eq!(body["error"], "尺寸超限。");
    assert_eq!(body["details"]["max"], 4096);
    assert_eq!(body["entries"][0]["success"], true);
    assert_eq!(body["entries"][1]["exports"][0]["files"], json!(["ok.png"]));
    assert_eq!(body["entries"][1]["exports"][2]["details"]["rawCode"], "FUTURE");
    let success = json!({"entries":[{"status":"skipped"},{"status":"synced"}]});
    assert_eq!(batch_result(success.clone(), "entries", "BATCH_FAILED"), tool_ok_json(&success));
}

#[test]
fn mcp_initialize_list_create_draw_preview_and_validate_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let pxp = dir.path().join("slime.pxp");
    let preview = dir.path().join("slime_preview.png");

    let init = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": "2024-11-05" }
    }))
    .unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "pixelpen");

    let tools = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list"
    }))
    .unwrap();
    assert!(tools["result"]["tools"].as_array().unwrap().len() >= 12);

    let created = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "pixelpen_create_project",
            "arguments": {
                "outputPath": pxp,
                "name": "Slime",
                "width": 16,
                "height": 16,
                "frames": 2,
                "palette": ["#181425", "#38b764", "#a7f070", "#ffffff"]
            }
        }
    }))
    .unwrap();
    assert_eq!(created["result"]["isError"], false);

    let drawn = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "pixelpen_apply_ops",
            "arguments": {
                "path": pxp,
                "ops": [
                    {
                        "op": "drawGrid",
                        "frame": 0,
                        "x": 4,
                        "y": 6,
                        "legend": { ".": null, "#": "@0", "G": "@1", "H": "@2", "W": "@3" },
                        "rows": [
                            "..####..",
                            ".#GGGG#.",
                            "#GGHHGG#",
                            "#GWGGWG#",
                            "#GGGGGG#",
                            ".######."
                        ]
                    },
                    {
                        "op": "setTags",
                        "tags": [{ "name": "idle", "from": 0, "to": 1 }]
                    },
                    {
                        "op": "upsertBox",
                        "kind": "hitbox",
                        "name": "body",
                        "fromFrame": 0,
                        "toFrame": 1,
                        "rect": { "x": 4, "y": 6, "w": 8, "h": 6 }
                    }
                ]
            }
        }
    }))
    .unwrap();
    assert_eq!(drawn["result"]["isError"], false, "drawn failed: {drawn}");

    let rendered = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": {
            "name": "pixelpen_render_preview",
            "arguments": {
                "path": pxp,
                "outputPath": preview,
                "scale": 8,
                "grid": true,
                "overlays": true
            }
        }
    }))
    .unwrap();
    assert_eq!(rendered["result"]["isError"], false);
    assert_eq!(rendered["result"]["content"][1]["type"], "image");
    assert_eq!(rendered["result"]["content"][1]["mimeType"], "image/png");
    assert!(preview.is_file());

    let validated = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0",
        "id": 6,
        "method": "tools/call",
        "params": {
            "name": "pixelpen_validate",
            "arguments": {
                "path": pxp,
                "rules": {
                    "enforcePaletteOnly": true,
                    "requiredTags": ["idle"],
                    "forbidOutOfBoundsHitbox": true
                }
            }
        }
    }))
    .unwrap();
    let val_text = validated["result"]["content"][0]["text"].as_str().unwrap();
    let val_json: Value = serde_json::from_str(val_text).unwrap();
    assert_eq!(val_json["ok"], true);
}

// ---- P2-1: MCP 2025-06-18 protocol coverage ----

use std::io::{BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const P1_TOOL_NAMES: [&str; 22] = [
    "pixelpen_art_guide",
    "pixelpen_schema",
    "pixelpen_create_project",
    "pixelpen_import_asset",
    "pixelpen_inspect",
    "pixelpen_apply_ops",
    "pixelpen_render_preview",
    "pixelpen_validate",
    "pixelpen_run_macro",
    "pixelpen_export",
    "pixelpen_export_bmfont",
    "pixelpen_unify_assets",
    "pixelpen_batch_sync",
    "pixelpen_live_status",
    "pixelpen_live_inspect",
    "pixelpen_live_preview",
    "pixelpen_live_create",
    "pixelpen_live_open",
    "pixelpen_live_compare",
    "pixelpen_live_stream",
    "pixelpen_live_apply_ops",
    "pixelpen_live_control",
];

/// Thread-safe byte sink so the test can inspect everything run_io wrote.
#[derive(Clone)]
struct CaptureWriter {
    bytes: Arc<Mutex<Vec<u8>>>,
}

impl CaptureWriter {
    fn new() -> (Self, Arc<Mutex<Vec<u8>>>) {
        let bytes = Arc::new(Mutex::new(Vec::new()));
        (Self { bytes: Arc::clone(&bytes) }, bytes)
    }
}

impl Write for CaptureWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.bytes.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn parse_lines(bytes: &Arc<Mutex<Vec<u8>>>) -> Vec<Value> {
    let raw = String::from_utf8(bytes.lock().unwrap().clone()).unwrap();
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            serde_json::from_str(line)
                .unwrap_or_else(|err| panic!("invalid JSON line {line:?}: {err}"))
        })
        .collect()
}

/// Writer that turns each flushed newline-delimited message into a channel item so the
/// live tests can observe responses while run_io is still running.
struct LineSink {
    pending: Vec<u8>,
    tx: mpsc::Sender<String>,
}

impl LineSink {
    fn new(tx: mpsc::Sender<String>) -> Self {
        Self { pending: Vec::new(), tx }
    }
}

impl Write for LineSink {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.pending.extend_from_slice(data);
        while let Some(end) = self.pending.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let text = String::from_utf8_lossy(&line[..line.len() - 1]).trim().to_owned();
            if !text.is_empty() {
                let _ = self.tx.send(text);
            }
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Blocking stdin replacement: chunks come from a channel; closing the sender is EOF.
struct ChannelReader {
    rx: mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
    pos: usize,
}

impl ChannelReader {
    fn new(rx: mpsc::Receiver<Vec<u8>>) -> Self {
        Self { rx, pending: Vec::new(), pos: 0 }
    }
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.pos < self.pending.len() {
                let n = (self.pending.len() - self.pos).min(buf.len());
                buf[..n].copy_from_slice(&self.pending[self.pos..self.pos + n]);
                self.pos += n;
                return Ok(n);
            }
            match self.rx.recv() {
                Ok(chunk) => {
                    self.pending = chunk;
                    self.pos = 0;
                }
                Err(_) => return Ok(0),
            }
        }
    }
}

/// Deterministic start/release rendezvous for test workers (no sleep-based races).
#[derive(Default)]
struct Gate {
    state: Mutex<GateState>,
    cv: Condvar,
}

#[derive(Default)]
struct GateState {
    started: usize,
    released: bool,
}

impl Gate {
    fn mark_started(&self) {
        let mut state = self.state.lock().unwrap();
        state.started += 1;
        self.cv.notify_all();
    }

    fn wait_started(&self, count: usize, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.state.lock().unwrap();
        loop {
            if state.started >= count {
                return true;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let (next, _) = self.cv.wait_timeout(state, remaining).unwrap();
            state = next;
        }
    }

    fn wait_released(&self) {
        let mut state = self.state.lock().unwrap();
        while !state.released {
            state = self.cv.wait(state).unwrap();
        }
    }

    fn release(&self) {
        let mut state = self.state.lock().unwrap();
        state.released = true;
        self.cv.notify_all();
    }
}

fn recv_line(rx: &mpsc::Receiver<String>, what: &str) -> Value {
    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(line) => serde_json::from_str(&line)
            .unwrap_or_else(|err| panic!("invalid JSON while waiting for {what}: {err}: {line}")),
        Err(err) => panic!("timed out waiting for {what}: {err}"),
    }
}

/// Runs the real `run_io_with_dispatch` loop on a worker thread with channel-backed
/// stdin/stdout so tests can drive requests and observe replies while it is alive.
struct IoHarness {
    input: mpsc::Sender<Vec<u8>>,
    output: mpsc::Receiver<String>,
    done: mpsc::Receiver<i32>,
    thread: Option<thread::JoinHandle<()>>,
}

impl IoHarness {
    fn start<F>(dispatch: F) -> Self
    where
        F: Fn(&str, Value, &AtomicBool) -> Value + Send + Sync + 'static,
    {
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
        let (output_tx, output_rx) = mpsc::channel::<String>();
        let (done_tx, done_rx) = mpsc::channel::<i32>();
        let thread = thread::spawn(move || {
            let code = run_io_with_dispatch(
                BufReader::new(ChannelReader::new(input_rx)),
                LineSink::new(output_tx),
                dispatch,
            );
            let _ = done_tx.send(code);
        });
        Self { input: input_tx, output: output_rx, done: done_rx, thread: Some(thread) }
    }

    fn send(&self, message: Value) {
        self.input
            .send(format!("{message}\n").into_bytes())
            .unwrap_or_else(|err| panic!("run_io input closed before sending {message}: {err}"));
    }

    fn recv(&self, what: &str) -> Value {
        recv_line(&self.output, what)
    }

    /// Closes stdin (EOF), waits for run_io to join its workers, then returns the exit
    /// code plus every line that was not consumed with `recv` yet.
    fn finish(mut self) -> (i32, Vec<Value>) {
        drop(self.input);
        let code = self
            .done
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|err| panic!("run_io did not return after EOF: {err}"));
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
        let rest = self
            .output
            .try_iter()
            .map(|line| {
                serde_json::from_str(&line)
                    .unwrap_or_else(|err| panic!("invalid JSON line {line:?}: {err}"))
            })
            .collect();
        (code, rest)
    }
}

#[test]
fn task_cancellation_uses_task_handles_not_recycled_rpc_ids() {
    let gate = Arc::new(Gate::default());
    let worker = gate.clone();
    let io = IoHarness::start(move |_, _, flag| {
        worker.mark_started();
        worker.wait_released();
        if flag.load(Ordering::Acquire) {
            tool_err("CANCELLED: test dispatch withdrawn.")
        } else {
            tool_ok_json(&json!({"ok":true}))
        }
    });
    let send = |method: &str, mut params: Value, tasks: bool| {
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion":"2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": if tasks {
                json!({"extensions":{"io.modelcontextprotocol/tasks":{}}})
            } else {json!({})}
        });
        if method == "tools/call" && tasks {
            params["_meta"]["progressToken"] = json!(1);
        }
        io.send(json!({"jsonrpc":"2.0","id":20,"method":method,"params":params}));
        let response = io.recv(method);
        assert_eq!(response["id"], 20, "no progress frames for tasks");
        response
    };
    let export = json!({"name":"pixelpen_export","arguments":{"path":"sample.pxp","outputPath":"test.png"}});
    let created = send("tools/call", export.clone(), true);
    let handle = &created["result"]["taskId"];
    assert!(handle.is_string() && created["result"].get("task").is_none());
    assert_eq!(created["result"]["resultType"], "task");
    assert!(gate.wait_started(1, Duration::from_secs(10)));
    io.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":20}}));
    let args = json!({"taskId":handle});
    assert_eq!(send("tasks/cancel", args.clone(), false)["error"]["code"], -32021);
    let waiting = send("tasks/get", args.clone(), true);
    assert_eq!(waiting["result"]["status"], "working");
    assert_eq!(waiting["result"]["statusMessage"], "running");
    let cancelled = send("tasks/cancel", args.clone(), true);
    gate.release();
    assert_eq!(cancelled["result"]["resultType"], "complete");
    // This request has no task capability. It cannot inherit the previous one.
    let synchronous = send("tools/call", export, false);
    assert_eq!(synchronous["result"]["resultType"], "complete");
    assert_eq!(synchronous["result"]["isError"], false);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let detail = send("tasks/get", args.clone(), true);
        if detail["result"]["status"] == "cancelled" {
            assert!(detail["result"].get("result").is_none());
            break;
        }
        assert_eq!(detail["result"]["status"], "working");
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    assert_eq!(send("tasks/get", json!({"taskId":"missing"}), true)["error"]["code"], -32602);
    assert_eq!(io.finish(), (0, vec![]));
}

#[test]
fn modern_stdio_is_self_describing_and_keeps_legacy_results_separate() {
    let meta = json!({
        "io.modelcontextprotocol/protocolVersion":"2026-07-28",
        "io.modelcontextprotocol/clientCapabilities":{}
    });
    let batch = [
        json!({"method":"server/discover","params":{"_meta":meta}}),
        json!({"method":"tools/call","params":{"name":"pixelpen_art_guide","arguments":{"topic":"light"},"_meta":meta}}),
        json!({"method":"resources/read","params":{"uri":"pixelpen://diagnostics","_meta":meta}}),
        json!({"method":"tools/list","params":{}}),
        json!({"method":"tools/call","params":{"name":"pixelpen_live_create","_meta":{
            "io.modelcontextprotocol/protocolVersion":"2099-01-01","io.modelcontextprotocol/clientCapabilities":{}
        }}}),
        json!({"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}),
        json!({"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
        json!({"method":"tools/list","params":{}}),
    ];
    let mut input = Vec::new();
    for (i, mut request) in batch.into_iter().enumerate() {
        request["id"] = json!(i);
        request["jsonrpc"] = json!("2.0");
        writeln!(&mut input, "{request}").unwrap();
    }
    let (writer, captured) = CaptureWriter::new();
    assert_eq!(run_io(std::io::Cursor::new(input), writer), 0);
    let mut replies = parse_lines(&captured);
    replies.sort_by_key(|r| r["id"].as_u64());
    assert_eq!(replies.len(), 8);
    for result in replies.iter().take(3).map(|r| &r["result"]) {
        assert_eq!(result["resultType"], "complete");
        assert_eq!(result["_meta"]["io.modelcontextprotocol/serverInfo"]["version"], env!("CARGO_PKG_VERSION"));
    }
    assert_eq!(replies[0]["result"]["supportedVersions"], json!(["2026-07-28"]));
    assert!(replies[0]["result"]["ttlMs"].as_u64().unwrap() > 0);
    assert_eq!(replies[1]["result"]["isError"], false);
    assert!(replies[1]["result"].get("ttlMs").is_none());
    assert_eq!(replies[2]["result"]["ttlMs"], 0);
    assert_eq!(replies[3]["error"]["code"], -32602);
    assert_eq!(replies[4]["error"]["code"], -32022);
    assert_eq!(replies[5]["error"]["code"], -32602);
    assert_eq!(replies[6]["result"]["protocolVersion"], "2025-11-25");
    assert!(replies[7]["result"].get("ttlMs").is_none());
    assert!(replies[7]["result"].get("resultType").is_none());
    assert!(replies[7]["result"]["tools"].is_array());
}

#[test]
fn mcp_protocol_version_negotiates_legacy_versions_and_advertises_capabilities() {
    let default_init = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}
    }))
    .unwrap();
    assert_eq!(default_init["result"]["protocolVersion"], "2025-11-25");
    assert_eq!(default_init["result"]["capabilities"]["tools"]["listChanged"], false);
    assert_eq!(default_init["result"]["capabilities"]["resources"]["listChanged"], false);

    for requested in ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] {
        let reply = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 2, "method": "initialize",
            "params": { "protocolVersion": requested }
        }))
        .unwrap();
        assert_eq!(reply["result"]["protocolVersion"], requested, "requested {requested}");
    }
    let fallback = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "initialize",
        "params": { "protocolVersion": "1999-01-01" }
    }))
    .unwrap();
    assert_eq!(fallback["result"]["protocolVersion"], "2025-11-25");

    let instructions = default_init["result"]["instructions"].as_str().unwrap();
    for needle in [
        "structuredContent",
        "annotations",
        "progressToken",
        "notifications/cancelled",
        "resources/templates/list",
        "pixelpen://guide/{topic}",
        "pixelpen://guide-en/{topic}",
        // P1 drawing / live bridge guidance stays intact
        "pixelpen_live_create",
        "firstDrawing",
        "newProject",
        "expectedTabIds",
        "pixelpen_live_stream",
        "pixelpen_live_inspect",
        "pixelpen_live_compare",
        "pixelpen_live_preview",
        "pixelpen_art_guide",
        "pixelpen_schema",
        "Stop on CANCELLED.",
    ] {
        assert!(instructions.contains(needle), "instructions missing {needle:?}: {instructions}");
    }
}

#[test]
fn mcp_tools_list_annotates_every_tool_and_keeps_p1_catalog() {
    let reply = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/list"
    }))
    .unwrap();
    let tools = reply["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), P1_TOOL_NAMES.len(), "P1 tool catalog must stay complete");
    for expected in P1_TOOL_NAMES {
        assert!(
            tools.iter().any(|tool| tool["name"] == expected),
            "missing P1 tool {expected}"
        );
    }
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        let title = tool["title"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: missing top-level title"));
        assert!(!title.trim().is_empty(), "{name}: empty top-level title");
        let annotations = tool["annotations"]
            .as_object()
            .unwrap_or_else(|| panic!("{name}: missing annotations"));
        for key in ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] {
            assert!(annotations.contains_key(key), "{name}: annotations missing {key}");
        }
        let annotation_title = annotations["title"].as_str().unwrap();
        assert_eq!(annotation_title, title, "{name}: titles must agree");
        assert!(!annotation_title.trim().is_empty(), "{name}: empty annotations.title");
        for key in ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] {
            assert!(annotations[key].is_boolean(), "{name}: {key} must be a boolean");
        }
        assert_eq!(annotations["openWorldHint"], false, "{name}: openWorldHint must be false");
        assert_eq!(tool["outputSchema"], json!({"type": "object"}), "{name}: outputSchema");
        assert!(tool["description"].as_str().is_some_and(|text| !text.is_empty()), "{name}: description");
        assert!(tool["inputSchema"].is_object(), "{name}: inputSchema");
    }
    let by_name = |name: &str| {
        tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("missing tool {name}"))
    };
    let status = &by_name("pixelpen_live_status")["inputSchema"];
    assert!(status.get("required").is_none());
    assert_eq!(status["properties"]["verificationId"]["type"], "string");
    assert_eq!(status["properties"]["lang"]["enum"], json!(["zh", "en"]));
    assert_eq!(status["properties"]["lang"]["default"], "zh");
    for name in [
        "pixelpen_art_guide",
        "pixelpen_schema",
        "pixelpen_inspect",
        "pixelpen_live_status",
        "pixelpen_live_inspect",
        "pixelpen_live_preview",
        "pixelpen_live_compare",
    ] {
        let annotations = &by_name(name)["annotations"];
        assert_eq!(annotations["readOnlyHint"], true, "{name}");
        assert_eq!(annotations["destructiveHint"], false, "{name}");
        assert_eq!(annotations["idempotentHint"], true, "{name}");
    }
    for name in [
        "pixelpen_apply_ops",
        "pixelpen_render_preview",
        "pixelpen_run_macro",
        "pixelpen_export",
        "pixelpen_export_bmfont",
        "pixelpen_unify_assets",
        "pixelpen_batch_sync",
        "pixelpen_live_stream",
        "pixelpen_live_apply_ops",
        "pixelpen_validate",
    ] {
        let annotations = &by_name(name)["annotations"];
        assert_eq!(annotations["readOnlyHint"], false, "{name}");
        assert_eq!(annotations["destructiveHint"], true, "{name}");
        assert!(annotations["idempotentHint"].is_boolean(), "{name}");
    }
    for name in ["pixelpen_create_project", "pixelpen_import_asset"] {
        let annotations = &by_name(name)["annotations"];
        assert_eq!(annotations["readOnlyHint"], false, "{name}");
        assert_eq!(annotations["destructiveHint"], true, "{name}");
        assert_eq!(annotations["idempotentHint"], false, "{name}");
    }
    let create = by_name("pixelpen_live_create");
    assert_eq!(create["annotations"]["readOnlyHint"], false);
    assert_eq!(create["annotations"]["destructiveHint"], false);
    assert_eq!(create["annotations"]["idempotentHint"], false);
    assert_eq!(create["inputSchema"]["required"], json!(["intent","kind","width","height"]));
    let props = &create["inputSchema"]["properties"];
    assert!(props.get("outputPath").is_none() && props.get("path").is_none());
    assert_eq!(props["kind"]["enum"], json!(["sprite","animation","material3d"]));
    for name in ["pixelpen_live_create", "pixelpen_live_open"] {
        assert!(pool::Lane::classify(name, &json!({})) == pool::Lane::LiveWrite);
        assert_eq!(by_name(name)["inputSchema"]["properties"]["operationId"]["type"], "string");
        assert_eq!(by_name(name)["inputSchema"]["properties"]["approvalTimeoutMs"]["maximum"], 180000);
    }
    let live_open = &by_name("pixelpen_live_open")["annotations"];
    assert_eq!(live_open["readOnlyHint"], false);
    assert_eq!(live_open["destructiveHint"], false);
    assert_eq!(live_open["idempotentHint"], true);
}

#[test]
fn annotate_tools_falls_back_for_unknown_and_malformed_entries() {
    let annotated = annotate_tools(json!([
        {"name": "custom_magic_tool", "description": "test"},
        {"name": "pixelpen_unknown_thing"},
        {"description": "missing name"},
        "not-an-object",
        17
    ]));
    let tools = annotated.as_array().unwrap();
    assert_eq!(tools.len(), 5);
    assert_eq!(tools[0]["title"], "Custom Magic Tool");
    let annotations = &tools[0]["annotations"];
    for key in ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] {
        assert!(annotations.get(key).is_some(), "fallback annotations missing {key}");
    }
    assert_eq!(annotations["title"], tools[0]["title"]);
    assert_eq!(annotations["readOnlyHint"], false);
    assert_eq!(annotations["destructiveHint"], true);
    assert_eq!(annotations["idempotentHint"], false);
    assert_eq!(annotations["openWorldHint"], false);
    assert_eq!(tools[0]["outputSchema"], json!({"type": "object"}));
    assert_eq!(tools[1]["title"], "Unknown Thing");
    assert_eq!(tools[1]["annotations"]["title"], "Unknown Thing");
    assert_eq!(tools[1]["annotations"]["openWorldHint"], false);
    // Malformed entries are left alone instead of panicking.
    assert_eq!(tools[2]["title"], Value::Null);
    assert_eq!(tools[3], json!("not-an-object"));
    assert_eq!(tools[4], json!(17));
}

#[test]
fn structured_content_matches_text_for_success_images_and_errors() {
    let schema = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "pixelpen_schema", "arguments": {} }
    }))
    .unwrap();
    let result = &schema["result"];
    assert_eq!(result["isError"], false);
    let text_json: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], text_json);
    assert!(result["structuredContent"].is_object());
    assert_eq!(result["structuredContent"], agent_ops::schema_json());

    let guide = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "pixelpen_art_guide", "arguments": { "topic": "style" } }
    }))
    .unwrap();
    let result = &guide["result"];
    assert_eq!(result["isError"], false);
    let text_json: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], text_json);
    assert_eq!(result["structuredContent"]["topic"], "style");
    assert_eq!(result["structuredContent"]["lang"], "zh");
    assert!(!result["structuredContent"]["guide"].as_str().unwrap().is_empty());

    // Non-object success results must not get a structuredContent field.
    let list = tool_ok_json(&json!([1, 2, 3]));
    assert!(list.get("structuredContent").is_none());
    assert_eq!(list["isError"], false);
    let scalar = tool_ok_json(&json!("plain"));
    assert!(scalar.get("structuredContent").is_none());

    // Image result built directly: structuredContent mirrors the summary text.
    let summary = json!({"ok": true, "width": 4, "height": 4, "frames": 1});
    let image = image_result(summary.clone(), Value::String("iVBORw0KGgo=".into())).unwrap();
    assert_eq!(image["structuredContent"], summary);
    let text_json: Value =
        serde_json::from_str(image["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(image["structuredContent"], text_json);
    assert_eq!(image["isError"], false);
    assert_eq!(image["content"][1]["type"], "image");
    assert_eq!(image["content"][1]["mimeType"], "image/png");

    // A partial failure includes the same fields in both response forms.
    let flipped = batch_result(json!({
        "entries":[{"success":false,"error":"IO: write failed"}]
    }), "entries", "BATCH_FAILED");
    assert_eq!(flipped["structuredContent"]["code"], "IO");
    let text_json: Value =
        serde_json::from_str(flipped["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(flipped["structuredContent"], text_json);
    assert_eq!(flipped["structuredContent"]["ok"], false);
    assert_eq!(flipped["isError"], true);

    // Unknown tool error.
    let unknown = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "pixelpen_does_not_exist", "arguments": {} }
    }))
    .unwrap();
    let result = &unknown["result"];
    assert_eq!(result["isError"], true);
    let err_json: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], err_json);
    assert_eq!(result["structuredContent"]["ok"], false);
    assert_eq!(result["structuredContent"]["code"], "NOT_FOUND");
    assert!(
        result["structuredContent"]["error"]
            .as_str()
            .unwrap()
            .contains("pixelpen_does_not_exist")
    );

    // Invalid argument error.
    let bad_lang = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "pixelpen_art_guide", "arguments": { "lang": "fr" } }
    }))
    .unwrap();
    let result = &bad_lang["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["ok"], false);
    assert_eq!(result["structuredContent"]["code"], "INVALID_ARGS");
    let err_json: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], err_json);

    // Real image tool through tools/call (render_preview on a temp project).
    let dir = tempfile::tempdir().unwrap();
    let pxp = dir.path().join("dot.pxp");
    let created = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 5, "method": "tools/call",
        "params": {
            "name": "pixelpen_create_project",
            "arguments": { "outputPath": pxp, "name": "Dot", "width": 4, "height": 4 }
        }
    }))
    .unwrap();
    assert_eq!(created["result"]["isError"], false, "create failed: {created}");
    let rendered = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 6, "method": "tools/call",
        "params": {
            "name": "pixelpen_render_preview",
            "arguments": { "path": pxp, "scale": 2 }
        }
    }))
    .unwrap();
    let result = &rendered["result"];
    assert_eq!(result["isError"], false, "render failed: {rendered}");
    let image_summary: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], image_summary);
    assert_eq!(image_summary["ok"], true);
    // width/height describe the rendered PNG at the requested scale (4x4 * 2 = 8x8).
    assert_eq!(image_summary["width"], 8);
    assert_eq!(image_summary["height"], 8);
    assert_eq!(image_summary["scale"], 2);
    assert_eq!(result["content"][1]["type"], "image");
}

#[test]
fn art_guide_discovery_exposes_exclusive_topic_choices_and_opt_in_cache() {
    let reply = handle_jsonrpc_message(&json!({
        "jsonrpc":"2.0", "id":1, "method":"tools/list"
    })).unwrap();
    let tool = reply["result"]["tools"].as_array().unwrap().iter()
        .find(|t| t["name"] == "pixelpen_art_guide").unwrap();
    let description = tool["description"].as_str().unwrap();
    for hint in ["built-in", "no installation", "status.artGuide.guide", "includeOverview=false"] {
        assert!(description.contains(hint), "missing {hint} in {description}");
    }
    let schema = &tool["inputSchema"];
    assert!(schema.get("required").is_none());
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["not"]["required"], json!(["topic", "topics"]));
    assert_eq!(schema["if"]["required"], json!(["includeOverview"]));
    assert_eq!(schema["then"]["required"], json!(["topics"]));
    let fields = &schema["properties"];
    let keys: Vec<_> = art_guide::TOPICS.iter().map(|(key, _)| *key).collect();
    assert_eq!(fields["topic"]["enum"], json!(keys));
    assert!(fields["topic"].get("default").is_none());
    assert_eq!(fields["topics"]["items"]["enum"], json!(&keys[1..]));
    assert_eq!(fields["topics"]["minItems"], 1);
    assert_eq!(fields["topics"]["maxItems"], 3);
    assert_eq!(fields["topics"]["uniqueItems"], true);
    assert_eq!(fields["includeOverview"]["type"], "boolean");
    assert!(fields["includeOverview"].get("default").is_none());
    assert_eq!(fields["lang"]["enum"], json!(["zh", "en"]));
    assert_eq!(fields["lang"]["default"], "zh");
    assert_eq!(fields["knownCacheKey"]["type"], "string");
    assert!(fields["knownCacheKey"].get("default").is_none());
}

fn art_guide_body(arguments: Value) -> Value {
    let reply = handle_jsonrpc_message(&json!({
        "jsonrpc":"2.0", "id":1, "method":"tools/call",
        "params":{"name":"pixelpen_art_guide", "arguments":arguments}
    })).unwrap();
    let result = &reply["result"];
    assert_eq!(result["isError"], false, "{reply}");
    let text: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], text);
    text
}

#[test]
fn art_guide_legacy_calls_keep_their_text_until_an_explicit_cache_hit() {
    let omitted = handle_jsonrpc_message(&json!({
        "jsonrpc":"2.0", "id":1, "method":"tools/call", "params":{"name":"pixelpen_art_guide"}
    })).unwrap();
    let overview = art_guide_body(json!({}));
    assert_eq!(omitted["result"]["structuredContent"], overview);
    assert_eq!(overview, art_guide_body(json!({"topic":"overview", "lang":"zh"})));
    assert_eq!(overview["guide"], art_guide::SKILL);
    assert_eq!(art_guide_body(json!({"lang":"en"}))["guide"], art_guide::EN_SKILL);
    let single = art_guide_body(json!({"topic":"light"}));
    let hit = art_guide_body(json!({"topic":"light", "knownCacheKey":single["cacheKey"]}));
    assert_eq!(hit["notModified"], true);
    assert_eq!(hit["cacheKey"], single["cacheKey"]);
    assert!(hit.get("guide").is_none());
    assert_eq!(art_guide_body(json!({"topic":"light"})), single);
}

#[test]
fn art_guide_topics_can_skip_an_already_available_overview() {
    let topics = ["light", "character", "style"];
    let bundle = art_guide_body(json!({"topics":topics, "lang":"en"}));
    let expected: Vec<_> = topics.iter().map(|key| {
        let single = art_guide_body(json!({"topic":key, "lang":"en"}));
        json!({"topic":key, "guide":single["guide"]})
    }).collect();
    assert_eq!(bundle["guide"], art_guide::EN_SKILL);
    assert_eq!(bundle["topics"], json!(expected));
    assert_eq!(bundle, art_guide_body(json!({"topics":topics, "lang":"en", "includeOverview":true})));
    let mut args = json!({
        "topics":topics, "lang":"en", "includeOverview":false, "knownCacheKey":bundle["cacheKey"]
    });
    let references = art_guide_body(args.clone());
    assert!(references.get("guide").is_none() && references.get("topic").is_none());
    assert_eq!(references["topics"], bundle["topics"]);
    assert_ne!(references["cacheKey"], bundle["cacheKey"]);
    args["knownCacheKey"] = references["cacheKey"].clone();
    let hit = art_guide_body(args);
    assert_eq!(hit["notModified"], true);
    assert_eq!(hit["requestedTopics"], json!(topics));
    assert!(hit.get("guide").is_none() && hit.get("topics").is_none());
}

#[test]
fn art_guide_cache_misses_return_text_for_the_new_language_or_selection() {
    let previous = art_guide_body(json!({"topics":["light"]}));
    for mut args in [json!({"topics":["light"], "lang":"en"}), json!({"topics":["style"]})] {
        let expected = art_guide_body(args.clone());
        args["knownCacheKey"] = previous["cacheKey"].clone();
        let actual = art_guide_body(args);
        assert_eq!(actual, expected);
        assert_eq!(actual["guideVersion"], previous["guideVersion"]);
        assert_ne!(actual["cacheKey"], previous["cacheKey"]);
        assert!(actual["topics"][0]["guide"].is_string());
    }
}

#[test]
fn art_guide_invalid_selectors_return_structured_errors_even_with_a_cache_key() {
    let previous = art_guide_body(json!({}));
    for mut args in [
        json!({"topic":["style"]}), json!({"lang":null}), json!({"topics":"light"}),
        json!({"topics":[]}), json!({"topics":["character","style","light","motion"]}),
        json!({"topics":["overview"]}), json!({"topics":["style","style"]}),
        json!({"topics":["missing"]}), json!({"topic":"overview","topics":["light"]}),
        json!({"includeOverview":true}), json!({"topic":"style","includeOverview":false}),
        json!({"topics":["light"],"includeOverview":"false"}),
        json!({"unexpected":true}), json!({"knownGuideVersion":previous["guideVersion"]}),
    ] {
        args["knownCacheKey"] = previous["cacheKey"].clone();
        let result = dispatch_tool("pixelpen_art_guide", args, None);
        assert_eq!(error_body(&result)["code"], "INVALID_ARGS");
    }
}

#[test]
fn resources_templates_and_topic_reads_use_art_guide_lookup() {
    let list = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "resources/list"
    }))
    .unwrap();
    let resources = list["result"]["resources"].as_array().unwrap();
    assert_eq!(resources.len(), 4);
    let uris: Vec<&str> = resources.iter().map(|item| item["uri"].as_str().unwrap()).collect();
    assert_eq!(uris, vec!["pixelpen://schema", "pixelpen://guide", "pixelpen://diagnostics", "pixelpen://guide-en"]);

    let templates = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "resources/templates/list"
    }))
    .unwrap();
    let templates = templates["result"]["resourceTemplates"].as_array().unwrap();
    assert_eq!(templates.len(), 2);
    assert_eq!(templates[0]["uriTemplate"], "pixelpen://guide/{topic}");
    assert_eq!(templates[1]["uriTemplate"], "pixelpen://guide-en/{topic}");
    for template in templates {
        assert!(!template["name"].as_str().unwrap().trim().is_empty());
        assert!(!template["description"].as_str().unwrap().trim().is_empty());
        assert_eq!(template["mimeType"], "text/markdown");
    }

    for (base, lang, catalog) in [
        ("pixelpen://guide", "zh", art_guide::TOPICS),
        ("pixelpen://guide-en", "en", art_guide::EN_TOPICS),
    ] {
        for &(topic, expected) in catalog {
            let uri = format!("{base}/{topic}");
            let reply = handle_jsonrpc_message(&json!({
                "jsonrpc": "2.0", "id": 3, "method": "resources/read",
                "params": { "uri": uri }
            })).unwrap();
            assert!(reply.get("error").is_none(), "{uri}: {reply}");
            let contents = reply["result"]["contents"].as_array().unwrap();
            assert_eq!(contents.len(), 1);
            assert_eq!(contents[0]["uri"], uri);
            assert_eq!(contents[0]["mimeType"], "text/markdown");
            assert_eq!(contents[0]["text"], expected, "{uri}");
            let single = art_guide_body(json!({"lang":lang, "topic":topic}));
            assert_eq!(single["guide"], contents[0]["text"], "{uri}");
            assert_eq!(single["topic"], topic);
            assert_eq!(single["lang"], lang);
            assert_eq!(single["guideVersion"], art_guide::guide_version());
            assert!(single["cacheKey"].as_str().is_some_and(|key| !key.is_empty()));
            assert!(single.get("topics").is_none());
        }
    }

    for uri in [
        "pixelpen://guide/",
        "pixelpen://guide-en/",
        "pixelpen://guide/definitely-not-a-topic",
        "pixelpen://guide-en/nope",
        "pixelpen://guide/style/extra",
        "pixelpen://guide-x/style",
    ] {
        let reply = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 4, "method": "resources/read",
            "params": { "uri": uri }
        }))
        .unwrap();
        assert!(reply["result"].is_null(), "{uri} should be a JSON-RPC error: {reply}");
        assert_eq!(reply["error"]["code"], -32602, "{uri}: {reply}");
        assert_eq!(reply["id"], 4);
    }

    let exact = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 5, "method": "resources/read",
        "params": { "uri": "pixelpen://guide" }
    }))
    .unwrap();
    assert_eq!(exact["result"]["contents"][0]["text"], art_guide::SKILL);
    let exact_en = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 6, "method": "resources/read",
        "params": { "uri": "pixelpen://guide-en" }
    }))
    .unwrap();
    assert_eq!(exact_en["result"]["contents"][0]["text"], art_guide::EN_SKILL);
    let schema = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 7, "method": "resources/read",
        "params": { "uri": "pixelpen://schema" }
    }))
    .unwrap();
    assert_eq!(schema["result"]["contents"][0]["mimeType"], "application/json");
    let schema_json: Value =
        serde_json::from_str(schema["result"]["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(schema_json, agent_ops::schema_json());
}

#[test]
fn run_io_emits_progress_notifications_before_the_final_response() {
    let requests = [
        json!({"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pixelpen_schema","arguments":{},"_meta":{"progressToken":42}}}),
        json!({"jsonrpc":"2.0","id":"call-3","method":"tools/call","params":{"name":"pixelpen_art_guide","arguments":{"topic":"light"},"_meta":{"progressToken":"token-abc"}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"pixelpen_unknown_tool","arguments":{},"_meta":{"progressToken":"err-token"}}}),
        json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"pixelpen_schema","arguments":{},"_meta":{"progressToken":null}}}),
        json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"pixelpen_schema","arguments":{},"_meta":{"progressToken":true}}}),
    ];
    let mut input = String::new();
    for request in &requests {
        input.push_str(&request.to_string());
        input.push('\n');
    }
    let (writer, captured) = CaptureWriter::new();
    let code = run_io(std::io::Cursor::new(input.into_bytes()), writer);
    assert_eq!(code, 0);
    let lines = parse_lines(&captured);
    assert_eq!(lines.len(), 12, "init + 6 progress + 5 tool responses: {lines:#?}");
    assert_eq!(lines[0]["id"], "init");
    assert_eq!(lines[0]["result"]["protocolVersion"], "2025-06-18");

    let progress_for = |token: &Value| -> Vec<Value> {
        lines
            .iter()
            .filter(|line| {
                line["method"] == "notifications/progress"
                    && line["params"]["progressToken"] == *token
            })
            .cloned()
            .collect()
    };
    for (token, id) in [
        (json!(42), json!(2)),
        (json!("token-abc"), json!("call-3")),
        (json!("err-token"), json!(4)),
    ] {
        let notifications = progress_for(&token);
        assert_eq!(notifications.len(), 2, "token {token}: {notifications:?}");
        for (index, notification) in notifications.iter().enumerate() {
            assert_eq!(notification["jsonrpc"], "2.0");
            assert_eq!(notification["method"], "notifications/progress");
            assert_eq!(notification["params"]["progressToken"], token);
            assert_eq!(notification["params"]["progress"], index as u64);
            assert_eq!(notification["params"]["total"], 1);
            assert!(
                notification.get("id").is_none(),
                "progress notification must not carry an id: {notification}"
            );
        }
        let last_progress = lines
            .iter()
            .rposition(|line| {
                line["method"] == "notifications/progress"
                    && line["params"]["progressToken"] == token
            })
            .unwrap();
        let response = lines
            .iter()
            .position(|line| &line["id"] == &id && line.get("result").is_some())
            .unwrap_or_else(|| panic!("missing response for {id}: {lines:#?}"));
        assert!(
            last_progress < response,
            "progress must precede the final response for {id}: {lines:#?}"
        );
    }

    // Both token kinds keep their original JSON type.
    assert!(progress_for(&json!(42))[0]["params"]["progressToken"].is_number());
    assert!(progress_for(&json!("token-abc"))[0]["params"]["progressToken"].is_string());

    // Response ids keep their original JSON type; structuredContent mirrors the text.
    let schema_response = lines.iter().find(|line| line["id"] == 2).expect("numeric id 2 response");
    assert!(schema_response["id"].is_number());
    assert_eq!(schema_response["result"]["isError"], false);
    let parsed: Value =
        serde_json::from_str(schema_response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(schema_response["result"]["structuredContent"], parsed);

    let guide_response = lines
        .iter()
        .find(|line| line["id"] == "call-3")
        .expect("string id response");
    assert!(guide_response["id"].is_string());
    assert_eq!(guide_response["result"]["structuredContent"]["topic"], "light");
    assert_eq!(guide_response["result"]["structuredContent"]["lang"], "zh");

    let error_response = lines.iter().find(|line| line["id"] == 4).expect("error response");
    assert_eq!(error_response["result"]["isError"], true);
    assert_eq!(error_response["result"]["structuredContent"]["ok"], false);
    assert_eq!(error_response["result"]["structuredContent"]["code"], "NOT_FOUND");

    // Non string/number progress tokens are ignored: only the normal response is written.
    for id in [json!(5), json!(6)] {
        let responses: Vec<&Value> = lines
            .iter()
            .filter(|line| &line["id"] == &id && line.get("result").is_some())
            .collect();
        assert_eq!(responses.len(), 1, "missing response for {id}");
        assert!(responses[0]["result"]["structuredContent"].is_object());
    }
    assert_eq!(
        lines.iter().filter(|line| line["method"] == "notifications/progress").count(),
        6
    );
}

#[test]
fn cancelled_tool_call_sends_no_response_and_no_final_progress() {
    let gate = Arc::new(Gate::default());
    let harness = {
        let gate = Arc::clone(&gate);
        IoHarness::start(move |name, args, cancelled| {
            if name == "test_blocking_tool" {
                gate.mark_started();
                gate.wait_released();
                if cancelled.load(Ordering::SeqCst) {
                    return tool_err("CANCELLED: test worker cancelled");
                }
                return tool_ok_json(&json!({"ok": true, "blocked": true}));
            }
            dispatch_tool(name, args, Some(cancelled))
        })
    };
    harness.send(json!({
        "jsonrpc": "2.0", "id": 7, "method": "tools/call",
        "params": {"name": "test_blocking_tool", "arguments": {}, "_meta": {"progressToken": "cancel-token"}}
    }));
    assert!(gate.wait_started(1, Duration::from_secs(10)), "worker never reached the blocking tool");

    // notifications/cancelled gets no reply; the following ping is the sync point proving
    // the main loop has already processed the cancellation.
    harness.send(json!({
        "jsonrpc": "2.0", "method": "notifications/cancelled",
        "params": {"requestId": 7, "reason": "test cancel"}
    }));
    harness.send(json!({"jsonrpc": "2.0", "id": 8, "method": "ping"}));

    let mut seen_start = false;
    let mut seen_ping = false;
    while !(seen_start && seen_ping) {
        let line = harness.recv("progress start and ping while worker is blocked");
        if line["method"] == "notifications/progress" {
            assert_eq!(line["params"]["progressToken"], "cancel-token");
            assert_eq!(
                line["params"]["progress"], 0,
                "only the opening progress is allowed after a cancel: {line}"
            );
            seen_start = true;
        } else if line["id"] == 8 {
            assert_eq!(line["result"], json!({}));
            seen_ping = true;
        } else {
            panic!("unexpected output while the worker is blocked: {line}");
        }
    }

    // Release only after the cancel flag is set: the worker must stay silent.
    gate.release();
    let (code, rest) = harness.finish();
    assert_eq!(code, 0, "EOF must join workers and return 0");
    assert!(rest.is_empty(), "cancelled request must stay silent: {rest:?}");
}

#[test]
fn request_id_types_are_distinct_for_inflight_cancellation_and_responses() {
    let gate = Arc::new(Gate::default());
    let harness = {
        let gate = Arc::clone(&gate);
        IoHarness::start(move |name, args, cancelled| {
            if name == "test_echo_tool" {
                gate.mark_started();
                gate.wait_released();
                if cancelled.load(Ordering::SeqCst) {
                    return tool_err("CANCELLED: test echo cancelled");
                }
                return tool_ok_json(&json!({
                    "ok": true,
                    "echo": args.get("value").cloned().unwrap_or(Value::Null)
                }));
            }
            dispatch_tool(name, args, Some(cancelled))
        })
    };
    harness.send(json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "test_echo_tool", "arguments": {"value": "number-one"}}
    }));
    harness.send(json!({
        "jsonrpc": "2.0", "id": "1", "method": "tools/call",
        "params": {"name": "test_echo_tool", "arguments": {"value": "string-one"}}
    }));
    assert!(gate.wait_started(2, Duration::from_secs(10)), "both workers must be in flight");

    // Cancel only the string id; the numeric id 1 must survive.
    harness.send(json!({
        "jsonrpc": "2.0", "method": "notifications/cancelled",
        "params": {"requestId": "1"}
    }));
    harness.send(json!({"jsonrpc": "2.0", "id": 9, "method": "ping"}));
    let ping = harness.recv("ping sync point");
    assert_eq!(ping["id"], 9);
    assert_eq!(ping["result"], json!({}));

    gate.release();
    let (code, rest) = harness.finish();
    assert_eq!(code, 0);
    assert_eq!(rest.len(), 1, "only the numeric-id request may answer: {rest:?}");
    assert_eq!(rest[0]["id"], json!(1));
    assert!(rest[0]["id"].is_number(), "id type must be preserved: {}", rest[0]);
    assert_eq!(
        rest[0]["result"]["structuredContent"],
        json!({"ok": true, "echo": "number-one"})
    );
}

#[test]
fn concurrent_tool_calls_keep_ids_and_payloads_apart() {
    let gate = Arc::new(Gate::default());
    let harness = {
        let gate = Arc::clone(&gate);
        IoHarness::start(move |name, args, cancelled| {
            if name == "test_echo_tool" {
                gate.mark_started();
                gate.wait_released();
                return tool_ok_json(&json!({
                    "ok": true,
                    "echo": args.get("value").cloned().unwrap_or(Value::Null)
                }));
            }
            dispatch_tool(name, args, Some(cancelled))
        })
    };
    let calls = [
        (json!(1), json!({"value": "numeric"})),
        (json!("1"), json!({"value": ["string"]})),
        (json!(2), json!({"value": {"nested": 3}})),
    ];
    for (id, arguments) in &calls {
        harness.send(json!({
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": {"name": "test_echo_tool", "arguments": arguments}
        }));
    }
    assert!(
        gate.wait_started(3, Duration::from_secs(10)),
        "all three workers must be in flight before release"
    );
    gate.release();
    let (code, lines) = harness.finish();
    assert_eq!(code, 0);
    assert_eq!(lines.len(), 3, "one response per call: {lines:?}");
    let response_for = |id: &Value| {
        lines
            .iter()
            .find(|line| &line["id"] == id)
            .unwrap_or_else(|| panic!("missing response for {id}: {lines:?}"))
    };
    assert_eq!(
        response_for(&json!(1))["result"]["structuredContent"],
        json!({"ok": true, "echo": "numeric"})
    );
    assert_eq!(
        response_for(&json!("1"))["result"]["structuredContent"],
        json!({"ok": true, "echo": ["string"]})
    );
    assert_eq!(
        response_for(&json!(2))["result"]["structuredContent"],
        json!({"ok": true, "echo": {"nested": 3}})
    );
    assert!(response_for(&json!(1))["id"].is_number());
    assert!(response_for(&json!("1"))["id"].is_string());
}

#[test]
fn run_io_answers_ping_and_tools_list_while_a_tool_worker_is_blocked() {
    let gate = Arc::new(Gate::default());
    let harness = {
        let gate = Arc::clone(&gate);
        IoHarness::start(move |name, args, cancelled| {
            if name == "test_blocking_tool" {
                gate.mark_started();
                gate.wait_released();
                return tool_ok_json(&json!({"ok": true, "unblocked": true}));
            }
            dispatch_tool(name, args, Some(cancelled))
        })
    };
    harness.send(json!({
        "jsonrpc": "2.0", "id": 10, "method": "tools/call",
        "params": {"name": "test_blocking_tool", "arguments": {}}
    }));
    assert!(gate.wait_started(1, Duration::from_secs(10)), "blocking worker never started");

    // The worker is still blocked: synchronous methods must be answered immediately.
    harness.send(json!({"jsonrpc": "2.0", "id": 11, "method": "ping"}));
    let ping = harness.recv("ping while worker is blocked");
    assert_eq!(ping["id"], 11);
    assert_eq!(ping["result"], json!({}));

    harness.send(json!({"jsonrpc": "2.0", "id": 12, "method": "tools/list"}));
    let listed = harness.recv("tools/list while worker is blocked");
    assert_eq!(listed["id"], 12);
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), P1_TOOL_NAMES.len());
    assert!(
        tools
            .iter()
            .all(|tool| tool["title"].is_string() && tool["annotations"]["openWorldHint"] == false)
    );

    // Another tools/call completes on its own worker while the first is blocked.
    harness.send(json!({
        "jsonrpc": "2.0", "id": 13, "method": "tools/call",
        "params": {"name": "pixelpen_schema", "arguments": {}}
    }));
    let schema = harness.recv("second tools/call while worker is blocked");
    assert_eq!(schema["id"], 13);
    assert_eq!(schema["result"]["isError"], false);
    assert!(schema["result"]["structuredContent"].is_object());

    gate.release();
    let (code, rest) = harness.finish();
    assert_eq!(code, 0);
    assert_eq!(rest.len(), 1, "only the blocked call should remain: {rest:?}");
    assert_eq!(rest[0]["id"], 10);
    assert_eq!(
        rest[0]["result"]["structuredContent"],
        json!({"ok": true, "unblocked": true})
    );
}

fn catalog_result(method: &str, mut params: Value) -> Value {
    params["_meta"] = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    let mut reply = handle_jsonrpc_message(&json!({
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params
    })).unwrap();
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(reply["result"]["resultType"], "complete");
    reply["result"].take()
}

#[test]
fn catalog_cache_preserves_legacy_order_and_sorts_modern_lists() {
    for (method, list, key) in [
        ("tools/list", "tools", "name"),
        ("resources/list", "resources", "uri"),
        ("resources/templates/list", "resourceTemplates", "uriTemplate"),
    ] {
        let first = catalog_result(method, json!({}));
        assert_eq!(first["cacheScope"], "private");
        assert!(first["ttlMs"].as_u64().unwrap() > 0);
        assert_eq!(first, catalog_result(method, json!({})));
        let entries = first[list].as_array().unwrap();
        assert!(entries.windows(2).all(|pair|
            pair[0][key].as_str().unwrap() < pair[1][key].as_str().unwrap()
        ), "{method}");

        let legacy = handle_jsonrpc_message(&json!({
            "jsonrpc": "2.0", "id": 2, "method": method
        })).unwrap();
        assert!(legacy["result"].get("ttlMs").is_none());
        assert!(legacy["result"].get("cacheScope").is_none());
        let original = legacy["result"][list].as_array().unwrap();
        assert_eq!(entries.len(), original.len());
        let mut names: Vec<_> = original.iter().map(|item| item[key].as_str().unwrap()).collect();
        if list == "tools" {
            assert_eq!(names, P1_TOOL_NAMES);
        }
        names.sort_unstable();
        assert!(entries.iter().map(|item| item[key].as_str().unwrap()).eq(names));
    }
}

#[test]
fn catalog_cache_distinguishes_embedded_resources_and_dynamic_results() {
    let version = "com.pixel-pen.studio/guideVersion";
    for method in ["server/discover", "resources/list", "resources/templates/list"] {
        let result = catalog_result(method, json!({}));
        assert_eq!(result["_meta"][version], art_guide::guide_version());
        assert_eq!(result["cacheScope"], "private");
        assert!(result["ttlMs"].as_u64().unwrap() > 0);
    }
    for uri in [
        "pixelpen://guide", "pixelpen://guide-en", "pixelpen://guide/light",
        "pixelpen://guide-en/light", "pixelpen://schema", "pixelpen://diagnostics",
    ] {
        let result = catalog_result("resources/read", json!({"uri":uri}));
        assert_eq!(result["contents"][0]["uri"], uri);
        assert_eq!(result["cacheScope"], "private");
        assert_eq!(result["ttlMs"].as_u64().unwrap() > 0, uri != "pixelpen://diagnostics");
        assert_eq!(result["_meta"][version].as_str(),
            uri.starts_with("pixelpen://guide").then(art_guide::guide_version));
    }
    for params in [json!({"inputResponses":{}}), json!({"requestState":"resume"})] {
        let mut result = json!({"resultType":"complete","resources":[]});
        cache::annotate("resources/list", &params, &mut result);
        assert_eq!(result["cacheScope"], "private");
        assert_eq!(result["ttlMs"], 0);
    }
    let mut interim = json!({"resultType":"input_required"});
    cache::annotate("resources/read", &json!({"uri":"pixelpen://guide"}), &mut interim);
    assert_eq!(interim, json!({"resultType":"input_required"}));
}

#[test]
fn catalog_guide_keys_reduce_repeat_payloads_and_refetch_on_version_change() {
    let call = |known: Option<&str>| {
        let mut args = json!({"topics":["character","style","light"],"includeOverview":false});
        if let Some(key) = known {
            args["knownCacheKey"] = json!(key);
        }
        let result = catalog_result("tools/call", json!({"name":"pixelpen_art_guide","arguments":args}));
        assert!(result.get("ttlMs").is_none() && result.get("cacheScope").is_none());
        assert_eq!(result["isError"], false);
        result
    };
    let full = call(None);
    let key = full["structuredContent"]["cacheKey"].as_str().unwrap();
    let hit = call(Some(key));
    assert_eq!(hit["structuredContent"]["notModified"], true);
    let stale = key.replacen(art_guide::guide_version(), "previous", 1);
    assert_eq!(call(Some(&stale)), full);
    let (full_len, hit_len) = (full.to_string().len(), hit.to_string().len());
    println!("Guide result UTF-8 bytes: full={full_len}, knownCacheKey hit={hit_len}");
    assert!(hit_len < full_len);
}

#[test]
fn catalog_schemas_have_named_object_inputs_and_compatible_defaults() {
    let tools = TOOLS_CATALOG.as_array().unwrap();
    let mut names = std::collections::HashSet::new();
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        assert!((1..=128).contains(&name.len()) && names.insert(name));
        assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')));
        let schema = &tool["inputSchema"];
        assert_eq!(schema["type"], "object", "{name}");
        let fields = schema["properties"].as_object().unwrap();
        assert!(fields.values().all(Value::is_object), "{name}");
        if let Some(required) = schema.get("required") {
            for key in required.as_array().unwrap() {
                assert!(fields.contains_key(key.as_str().unwrap()), "{name}: {key}");
            }
        }
        if fields.contains_key("expectedRevision") {
            assert_eq!(schema["dependentRequired"]["expectedRevision"], json!(["tabId"]));
            if fields.contains_key("streamId") {
                assert_eq!(schema["dependentRequired"]["streamId"], json!(["tabId"]));
            }
        }
        if name == "pixelpen_live_create" {
            assert!(fields["fps"].get("default").is_none());
        }
        if name == "pixelpen_import_asset" {
            assert_eq!(schema["dependentRequired"], json!({"cellW":["cellH"],"cellH":["cellW"]}));
        }
    }
}

#[test]
fn catalog_argument_hints_do_not_echo_input_or_block_legacy_calls() {
    for (name, args, expected) in [
        ("pixelpen_art_guide", json!({"topic":"PRIVATE"}), "overview"),
        ("pixelpen_art_guide", json!({"topics":["PRIVATE"]}), "character"),
        ("pixelpen_schema", json!({"extra":"PRIVATE"}), "{}"),
        ("pixelpen_live_status", json!({"topic":"PRIVATE"}), "pixelpen_art_guide"),
        ("pixelpen_live_open", json!({"path":"PRIVATE.png"}), ".pxp"),
        ("pixelpen_live_create", json!({"outputPath":"PRIVATE.pxp"}), "expectedTabIds"),
        ("pixelpen_live_create", json!({"kind":"animation"}), "frames"),
        ("pixelpen_live_create", json!({"kind":"material3d","fps":8}), "fps"),
        ("pixelpen_live_create", json!({}), "intent"),
        ("pixelpen_live_preview", json!({"streamId":"PRIVATE"}), "tabId"),
        ("pixelpen_live_inspect", json!({"expectedRevision":0}), "tabId"),
        ("pixelpen_live_stream", json!({"action":"append","tabId":"a","streamId":"PRIVATE"}), "nextSeq"),
        ("pixelpen_live_stream", json!({"action":"PRIVATE"}), "action"),
        ("pixelpen_live_stream", json!({"action":"append","tabId":"a","streamId":"b","seq":1,"ops":[],"batches":[]}), "batches"),
        ("pixelpen_live_apply_ops", json!({"ops":[]}), "ops"),
        ("pixelpen_apply_ops", json!({"ops":[{}],"dryRun":"false"}), "boolean"),
        ("pixelpen_validate", json!({"autoFix":1}), "boolean"),
    ] {
        let result = catalog_result("tools/call", json!({"name":name,"arguments":args}));
        let body = error_body(&result);
        assert_eq!(body["code"], "INVALID_ARGS");
        assert!(result.get("ttlMs").is_none() && result.get("cacheScope").is_none());
        assert!(body["error"].as_str().unwrap().contains(expected), "{name}: {body}");
        assert!(!result.to_string().contains("PRIVATE"));
    }
    for (name, args) in [
        ("pixelpen_schema", json!({})),
        ("pixelpen_live_status", json!({"lang":"en"})),
        ("pixelpen_live_open", json!({"path":"relative.PXP"})),
        ("pixelpen_live_create", json!({"intent":"firstDrawing","kind":"material3d","width":8,"height":8})),
        ("pixelpen_live_preview", json!({"path":"relative.pxp"})),
        ("pixelpen_live_inspect", json!({"tabId":"t","expectedRevision":0})),
        ("pixelpen_live_stream", json!({"action":"begin"})),
        ("pixelpen_live_stream", json!({"action":"interrupt","tabId":"t","streamId":"s"})),
        ("pixelpen_live_control", json!({"action":"status","operationId":"local.test"})),
        ("pixelpen_validate", json!({"path":"x.pxp","autoFix":false})),
        ("pixelpen_unknown", json!({"autoFix":1})),
    ] {
        assert_eq!(catalog::argument_error(name, &args), None, "{name}");
    }
}

#[test]
fn catalog_stdio_distinguishes_invalid_arguments_from_unknown_tools() {
    let mut input = Vec::new();
    for message in [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
        }}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":"pixelpen_live_status","arguments":{"topic":"style"}}}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pixelpen_unknown","arguments":{}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"pixelpen_schema","arguments":[]}}),
    ] {
        writeln!(&mut input, "{message}").unwrap();
    }
    let (writer, captured) = CaptureWriter::new();
    assert_eq!(run_io(input.as_slice(), writer), 0);
    let mut replies = parse_lines(&captured);
    replies.sort_by_key(|reply| reply["id"].as_u64());
    assert_eq!(replies.len(), 4);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-11-25");
    let result = &replies[1]["result"];
    assert_eq!(error_body(result)["code"], "INVALID_ARGS");
    assert!(result.get("resultType").is_none() && result.get("cacheScope").is_none());
    for reply in &replies[2..] {
        assert_eq!(reply["error"]["code"], -32602);
        assert!(reply.get("result").is_none());
    }
}

mod elicitation_tests {
    use super::*;
    use super::super::elicitation::Pending;

    const CREATE: &str = "pixelpen_live_create";

    fn meta() -> Value {
        json!({
            (wire::VERSION): MODERN_PROTOCOL_VERSION,
            (wire::CAPS): {"elicitation":{"form":{}}},
            (wire::CLIENT): {"name":"PRIVATE-client","version":"1"}
        })
    }

    fn original() -> Value {
        json!({"intent":"firstDrawing","askUser":true})
    }

    fn answer(state: &Value) -> Value {
        json!({"_meta":meta(),"requestState":state,"inputResponses":{"canvas":{
            "action":"accept","content":{"kind":"sprite","width":32,"height":16}
        }}})
    }

    fn begin(pending: &mut Pending, args: &Value) -> Value {
        let form = pending.prepare(CREATE, &json!({"_meta":meta()}), &mut args.clone(), true, &json!(1)).unwrap();
        assert_eq!(form["resultType"], "input_required", "{form}");
        assert!(form["requestState"].is_string());
        answer(&form["requestState"])
    }

    #[test]
    fn stdio_asks_before_dispatch_and_schedules_only_one_accepted_create() {
        let (sent, received) = mpsc::channel();
        let io = IoHarness::start(move |name, args, _| {
            sent.send((name.to_owned(), args)).unwrap();
            tool_ok_json(&json!({"ok":true}))
        });
        let args = json!({
            "askUser":true,"intent":"newProject","expectedTabIds":["PRIVATE-tab"],
            "operationId":"PRIVATE-id","approvalTimeoutMs":12345,"name":"PRIVATE-art",
            "kind":"animation","width":48
        });
        let call = |id, params| {
            io.send(json!({"jsonrpc":"2.0","method":"tools/call","id":id,"params":params}));
            let reply = io.recv("canvas form");
            assert_eq!(reply["id"], id, "{reply}");
            assert_eq!(reply["result"]["_meta"]["io.modelcontextprotocol/serverInfo"], wire::identity());
            reply["result"].clone()
        };
        let mut params = json!({"name":CREATE,"_meta":meta(),"arguments":args});
        let prompt = call(1, params.clone());
        assert_eq!(prompt["resultType"], "input_required");
        assert!(prompt.get("content").is_none() && !prompt.to_string().contains("PRIVATE"));
        assert_eq!(prompt["requestState"].as_str().unwrap().len(), 36);
        let request = &prompt["inputRequests"]["canvas"];
        assert_eq!(request["method"], "elicitation/create");
        assert_eq!(request["params"]["mode"], "form");
        assert!(request["params"]["message"].as_str().unwrap().contains("新画布"));
        let schema = &request["params"]["requestedSchema"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["required"], json!(["kind","width","height"]));
        let fields = &schema["properties"];
        assert_eq!(fields.as_object().unwrap().len(), 4);
        assert_eq!(fields["kind"]["enum"], json!(["sprite","animation","material3d"]));
        assert_eq!(fields["kind"]["default"], "animation");
        assert_eq!(fields["width"]["default"], 48);
        assert_eq!(fields["height"]["maximum"], crate::schema::MAX_SIDE);
        assert_eq!(fields["frames"]["maximum"], crate::schema::MAX_FRAMES);
        assert!(received.try_recv().is_err());

        params["requestState"] = prompt["requestState"].clone();
        params["inputResponses"] = json!({"canvas":{"action":"accept","content":{
            "kind":"animation","width":32,"height":32,"frames":8
        }}});
        let complete = call(2, params.clone());
        assert_eq!(complete["resultType"], "complete");
        assert_eq!(complete["isError"], false);
        assert_eq!(received.try_recv().unwrap(), (CREATE.into(), json!({
            "intent":"newProject","expectedTabIds":["PRIVATE-tab"],
            "operationId":"PRIVATE-id","approvalTimeoutMs":12345,"name":"PRIVATE-art",
            "kind":"animation","width":32,"height":32,"frames":8
        })));
        assert_eq!(error_body(&call(3, params.clone()))["code"], "EXPIRED");
        params["arguments"] = json!({"intent":"firstDrawing","kind":"sprite","width":16,"height":16});
        params.as_object_mut().unwrap().remove("requestState");
        assert_eq!(error_body(&call(4, params))["code"], "EXPIRED");
        for (id, response, code) in [
            (5, json!({"action":"cancel"}), "CANCELLED"),
            (7, json!({"action":"decline"}), "CANCELLED"),
            (9, json!({"error":{"code":-32603,"message":"PRIVATE"}}), "INVALID_ARGS"),
        ] {
            let mut params = json!({"name":CREATE,"_meta":meta(),"arguments":original()});
            let prompt = call(id, params.clone());
            params["requestState"] = prompt["requestState"].clone();
            params["inputResponses"] = json!({"canvas":response});
            let stopped = call(id + 1, params);
            assert_eq!(stopped["resultType"], "complete");
            assert_eq!(error_body(&stopped)["code"], code);
            assert!(!stopped.to_string().contains("PRIVATE"));
        }
        assert_eq!(io.finish(), (0, vec![]));
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn english_form_requires_a_fresh_typed_request_id_and_keeps_the_live_operation_id() {
        let mut pending = Pending::default();
        let mut params = json!({"_meta":meta()});
        params["_meta"]["openai/locale"] = json!("en-GB");
        let mut args = json!({"askUser":true,"intent":"firstDrawing","operationId":"same-live-id"});
        let form = pending.prepare(CREATE, &params, &mut args, true, &json!(1)).unwrap();
        let request = &form["inputRequests"]["canvas"]["params"];
        assert!(request["message"].as_str().unwrap().contains("PixelPen"));
        assert!(request.to_string().is_ascii());
        assert_eq!(request["requestedSchema"]["properties"]["width"]["title"], "Width (pixels)");
        let reply = answer(&form["requestState"]);
        let error = pending.prepare(CREATE, &reply, &mut args, true, &json!(1)).unwrap();
        assert_eq!(error_body(&error)["code"], "INVALID_ARGS");
        let used = pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).unwrap();
        assert_eq!(error_body(&used)["code"], "EXPIRED");
        let reply = begin(&mut pending, &args);
        assert!(pending.prepare(CREATE, &reply, &mut args, true, &json!("1")).is_none());
        assert_eq!(args["operationId"], "same-live-id");
    }

    #[test]
    fn only_an_explicit_opt_in_with_this_requests_form_capability_can_prompt() {
        let mut pending = Pending::default();
        for modern in [false, true] {
            let mut args = json!({"intent":"firstDrawing","kind":"sprite","width":1,"height":1});
            let unchanged = args.clone();
            assert!(pending.prepare(CREATE, &json!({}), &mut args, modern, &json!(1)).is_none());
            args["askUser"] = json!(false);
            assert!(pending.prepare(CREATE, &json!({}), &mut args, modern, &json!(1)).is_none());
            assert_eq!(args, unchanged);
        }
        for (modern, caps) in [
            (false, json!({"elicitation":{"form":{}}})),
            (true, json!({})), (true, json!({"elicitation":{"url":{}}})),
            (true, json!({"elicitation":{"form":true}})),
        ] {
            let params = json!({"_meta":{(wire::CAPS):caps}});
            let result = pending.prepare(CREATE, &params, &mut original(), modern, &json!(1)).unwrap();
            let message = error_body(&result)["error"].as_str().unwrap();
            assert!(message.contains("Ask the user") && message.contains("remove askUser"));
        }
        let mut params = json!({"_meta":{(wire::CAPS):{"elicitation":{}}}});
        let state = pending.prepare(CREATE, &params, &mut original(), true, &json!(1)).unwrap();
        assert_eq!(state["resultType"], "input_required");
        params["requestState"] = state["requestState"].clone();
        params["inputResponses"] = answer(&state["requestState"])["inputResponses"].clone();
        let mut args = original();
        assert!(pending.prepare(CREATE, &params, &mut args, true, &json!(2)).is_none());
        assert_eq!(args, json!({"intent":"firstDrawing","kind":"sprite","width":32,"height":16}));
    }

    #[test]
    fn retries_bind_all_original_fields_client_and_tool_but_allow_form_edits() {
        let mut pending = Pending::default();
        let original = json!({"askUser":true,"intent":"newProject","expectedTabIds":["a","b"],
            "operationId":"original","approvalTimeoutMs":500,"kind":"animation","frames":8,"width":12});
        for (key, value) in [
            ("intent", json!("firstDrawing")), ("expectedTabIds", json!(["b","a"])),
            ("operationId", json!("changed")), ("approvalTimeoutMs", json!(501)),
            ("askUser", json!(false)), ("name", json!("PRIVATE")),
            ("width", json!(32)), ("kind", json!("sprite")), ("frames", json!(1)),
        ] {
            let reply = begin(&mut pending, &original);
            let mut changed = original.clone();
            changed[key] = value;
            let result = pending.prepare(CREATE, &reply, &mut changed, true, &json!(2)).unwrap();
            assert_eq!(error_body(&result)["code"], "INVALID_ARGS", "{key}");
            assert!(!result.to_string().contains("PRIVATE"));
            assert!(pending.prepare(CREATE, &reply, &mut original.clone(), true, &json!(2)).is_some());
        }
        for field in ["name", "version"] {
            let mut reply = begin(&mut pending, &original);
            reply["_meta"][wire::CLIENT][field] = json!("changed");
            assert!(pending.prepare(CREATE, &reply, &mut original.clone(), true, &json!(2)).is_some());
        }
        let reply = begin(&mut pending, &original);
        assert!(pending.prepare("pixelpen_live_open", &reply, &mut original.clone(), true, &json!(2)).is_some());
        let mut reply = begin(&mut pending, &original);
        reply["_meta"][wire::CAPS] = json!({});
        let result = pending.prepare(CREATE, &reply, &mut original.clone(), true, &json!(2)).unwrap();
        assert!(error_body(&result)["error"].as_str().unwrap().contains("remove askUser"));
        let reply = begin(&mut pending, &original);
        let mut args = original.clone();
        assert!(pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).is_none());
        assert_eq!(args, json!({"intent":"newProject","expectedTabIds":["a","b"],"operationId":"original",
            "approvalTimeoutMs":500,"kind":"sprite","width":32,"height":16}));
    }

    #[test]
    fn original_timing_and_material_settings_limit_the_choices_and_survive_submission() {
        let mut pending = Pending::default();
        for (fixed, options, accepted, rejected) in [
            (json!({"fps":12}), json!(["sprite","animation"]), "sprite", "material3d"),
            (json!({"tileSize":8}), json!(["material3d"]), "material3d", "sprite"),
        ] {
            let mut args = original();
            args.as_object_mut().unwrap().extend(fixed.as_object().unwrap().clone());
            let form = pending.prepare(CREATE, &json!({"_meta":meta()}), &mut args, true, &json!(1)).unwrap();
            let schema = &form["inputRequests"]["canvas"]["params"]["requestedSchema"];
            assert_eq!(schema["properties"]["kind"]["enum"], options);
            let mut reply = answer(&form["requestState"]);
            reply["inputResponses"]["canvas"]["content"]["kind"] = json!(rejected);
            assert!(pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).is_some());
            let mut reply = begin(&mut pending, &args);
            reply["inputResponses"]["canvas"]["content"]["kind"] = json!(accepted);
            assert!(pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).is_none());
            for (key, value) in fixed.as_object().unwrap() {
                assert_eq!(&args[key], value);
            }
        }
    }

    #[test]
    fn cancelled_rejected_and_invalid_responses_consume_state_without_writing() {
        let mut pending = Pending::default();
        let mut args = original();
        for (action, code) in [("cancel","CANCELLED"), ("decline","CANCELLED"), ("bad","INVALID_ARGS")] {
            let mut reply = begin(&mut pending, &args);
            reply["inputResponses"]["canvas"] = json!({"action":action});
            let result = pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).unwrap();
            assert_eq!(error_body(&result)["code"], code);
            assert!(pending.prepare(CREATE, &answer(&reply["requestState"]), &mut args, true, &json!(2)).is_some());
        }
        for change in [
            json!({"width":0}), json!({"width":"32"}), json!({"height":2.5}), json!({"height":1025}),
            json!({"kind":"unknown"}), json!({"kind":"animation"}), json!({"kind":"animation","frames":513}),
            json!({"frames":1}), json!({"operationId":"PRIVATE"}), json!({"intent":"newProject"}),
            json!({"expectedTabIds":[]}), json!({"path":"PRIVATE"}), json!({"fps":12}),
        ] {
            let mut reply = begin(&mut pending, &args);
            reply["inputResponses"]["canvas"]["content"].as_object_mut().unwrap()
                .extend(change.as_object().unwrap().clone());
            let result = pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).unwrap();
            assert_eq!(error_body(&result)["code"], "INVALID_ARGS", "{change}");
            assert!(!result.to_string().contains("PRIVATE"));
            assert_eq!(args, original());
        }
        for bad in [json!(null), json!({}), json!({"canvas":{"error":"PRIVATE"}}),
            json!({"canvas":{"action":"accept","content":{}}}), json!({"unrelated":{"action":"accept"}})] {
            let mut reply = begin(&mut pending, &args);
            reply["inputResponses"] = bad;
            assert!(pending.prepare(CREATE, &reply, &mut args, true, &json!(2)).is_some());
        }
        for params in [json!({"requestState":null}), json!({"inputResponses":null}),
            json!({"inputResponses":{},"_meta":meta()})] {
            let result = pending.prepare(CREATE, &params, &mut args, true, &json!(1)).unwrap();
            assert_eq!(error_body(&result)["code"], "EXPIRED");
        }
    }

    #[test]
    fn local_state_is_short_lived_bounded_and_never_exposes_large_inputs() {
        let mut pending = Pending::default();
        let params = json!({"_meta":meta()});
        for invalid in [
            json!({"intent":"verify"}), json!({"expectedTabIds":["a"]}), json!({"askUser":"true"}),
            json!({"operationId":"local.test"}), json!({"operationId":"a b"}), json!({"path":"PRIVATE"}),
            json!({"kind":"PRIVATE"}), json!({"width":0}), json!({"height":-1}), json!({"frames":0}),
        ] {
            let mut args = original();
            args.as_object_mut().unwrap().extend(invalid.as_object().unwrap().clone());
            let error = pending.prepare(CREATE, &params, &mut args, true, &json!(1)).unwrap();
            assert_eq!(error_body(&error)["code"], "INVALID_ARGS");
            assert!(!error.to_string().contains("PRIVATE"));
        }
        let mut args = original();
        args["name"] = json!("PRIVATE".repeat(10000));
        let result = pending.prepare(CREATE, &params, &mut args, true, &json!(1)).unwrap();
        assert_eq!(error_body(&result)["code"], "PAYLOAD_TOO_LARGE");
        assert!(!result.to_string().contains("PRIVATE"));
        let mut args = original();
        let first = begin(&mut pending, &args);
        assert!(Pending::default().prepare(CREATE, &first, &mut args, true, &json!(2)).is_some());
        for _ in 1..32 {
            assert_ne!(first["requestState"], begin(&mut pending, &args)["requestState"]);
        }
        let busy = pending.prepare(CREATE, &params, &mut args, true, &json!(1)).unwrap();
        assert_eq!(error_body(&busy)["code"], "BUSY");
        pending.expire(Instant::now() + Duration::from_secs(301));
        let expired = pending.prepare(CREATE, &first, &mut args, true, &json!(2)).unwrap();
        assert_eq!(error_body(&expired)["code"], "EXPIRED");
        begin(&mut pending, &args);
    }
}
