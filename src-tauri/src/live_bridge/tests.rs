use super::*;

#[test]
fn stream_has_a_bounded_save_window_without_extending_edit_validity() {
    assert_eq!(edit_timeout_secs("/stream"), LIVE_OP_TIMEOUT_SECS);
    assert_eq!(reply_timeout_secs("/stream"), LIVE_OP_TIMEOUT_SECS * 2);
    for path in ["/inspect", "/preview", "/apply-ops", "/apply-ops-checked"] {
        assert_eq!(reply_timeout_secs(path), edit_timeout_secs(path));
    }
}

#[test]
fn token_generation_and_constant_time_compare_work() {
    let a = generate_token();
    let b = generate_token();
    assert_eq!(a.len(), 64);
    assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
    assert!(constant_time_eq(&a, &a));
    assert!(!constant_time_eq(&a, &b));
}

// -----------------------------------------------------------------------
// Test helpers: isolated env, mock HTTP server, discovery fixtures
// -----------------------------------------------------------------------

use serde::Serialize;
use std::ffi::OsString;
use std::net::Shutdown;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::MutexGuard;
use std::thread::JoinHandle;

static ENV_LOCK: Mutex<()> = Mutex::new(());

/// Serializes tests that touch `PIXELPEN_LIVE_SESSION_FILE` and restores
/// the outer value on drop.
struct EnvGuard {
    _lock: MutexGuard<'static, ()>,
    previous_session_file: Option<OsString>,
}

impl EnvGuard {
    fn new() -> Self {
        let lock = ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous_session_file = std::env::var_os("PIXELPEN_LIVE_SESSION_FILE");
        // Every test starts from a clean slate; Drop restores the outer state.
        unsafe { std::env::remove_var("PIXELPEN_LIVE_SESSION_FILE") };
        Self {
            _lock: lock,
            previous_session_file,
        }
    }

    fn use_session_file(&self, path: &Path) {
        unsafe { std::env::set_var("PIXELPEN_LIVE_SESSION_FILE", path) };
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        unsafe {
            match &self.previous_session_file {
                Some(value) => std::env::set_var("PIXELPEN_LIVE_SESSION_FILE", value),
                None => std::env::remove_var("PIXELPEN_LIVE_SESSION_FILE"),
            }
        }
    }
}

fn discovery(pid: u32, port: u16, token: &str, started_at_ms: u64) -> SessionDiscovery {
    SessionDiscovery {
        pid,
        port,
        token: token.to_string(),
        version: "test-1.0".to_string(),
        started_at_ms,
    }
}

#[test]
fn hub_distinguishes_an_active_listener_from_the_default_window() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("session.json");
    let local = discovery(12, 9080, "local", 100);
    assert_eq!(discovery_state(None, &path), "inactive");
    assert_eq!(discovery_state(Some(&local), &path), "unavailable");
    write_json(&path, &local);
    assert_eq!(discovery_state(Some(&local), &path), "current");
    write_json(&path, &discovery(13, 9081, "other", 101));
    assert_eq!(discovery_state(Some(&local), &path), "otherWindow");
    for stale in [discovery(12, 9080, "local", 99), discovery(12, 9080, "stale", 100),
        discovery(12, 9081, "local", 100)] {
        write_json(&path, &stale);
        assert_eq!(discovery_state(Some(&local), &path), "unavailable");
    }
    fs::write(&path, b"{").unwrap();
    assert_eq!(discovery_state(Some(&local), &path), "unavailable");
}

#[test]
fn hub_versions_are_bounded_informational_labels() {
    let mut status = json!({"version":"1.7.5"});
    add_version_notice(&mut status, None);
    add_version_notice(&mut status, Some("1.7.5"));
    assert!(status.get("connectionNotice").is_none());
    add_version_notice(&mut status, Some("1.7.1"));
    assert_eq!(status["connectionNotice"]["code"], "MCP_VERSION_MISMATCH");
    assert_eq!(status["connectionNotice"]["mcpVersion"], "1.7.1");
    assert_eq!(status_version("1.7.1-rc.1+build").as_deref(), Some("1.7.1-rc.1+build"));
    for invalid in ["", "unknown", "1.7.1\nextra", "7 1", &"9".repeat(49)] {
        assert_eq!(status_version(invalid), None);
    }
    let mut ring = AuditRing::new(1);
    let mut seen = Observation { at_ms: 42, mcp_version: status_version("1.7.1"), received: Instant::now() };
    ring.record_status(&seen);
    seen.received -= Duration::from_secs(1);
    seen.mcp_version = None;
    ring.record_status(&seen);
    assert_eq!(json!(ring.recent_status()), json!({"atMs":42, "mcpVersion":"1.7.1"}));
    seen.received = Instant::now();
    ring.record_status(&seen);
    assert_eq!(json!(ring.recent_status()), json!({"atMs":42, "mcpVersion":null}));
    ring.last_status_check.as_mut().unwrap().received -= Duration::from_secs(300);
    assert!(ring.recent_status().is_none());
}

#[test]
fn verification_requires_an_explicit_mcp_status_request() {
    let id = uuid::Uuid::new_v4();
    let parse = |headers: String| {
        let mut received = McpHeaders::default();
        for line in headers.lines() {
            let (key, value) = line.split_once(": ").unwrap();
            received.read(&key.to_ascii_lowercase(), value);
        }
        received
    };
    assert!(mcp_headers("GET", "/status", None, Some(id)).is_empty());
    assert!(mcp_headers("POST", "/inspect", None, None).is_empty());
    for family in ["codex", "antigravity", "dsh"] {
        let client = ClientConnection::for_mcp(family);
        for (method, path, requested) in [
            ("GET", "/status", None),
            ("POST", "/inspect", Some(id)),
            ("POST", "/stream", None),
            ("POST", "/control", None),
        ] {
            let received = parse(mcp_headers(method, path, Some(&client), requested));
            assert_eq!(received.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
            assert_eq!(received.identity(method == "GET"), Some((family, None)));
            assert!(received.id.is_none());
        }
        let mut received = parse(mcp_headers("GET", "/status", Some(&client), Some(id)));
        assert_eq!(received.identity(true), Some((family, Some(id))));
        assert_eq!(received.identity(false), Some((family, None)));
        received.read("x-pixelpen-mcp-verification", &id.to_string());
        assert!(received.identity(true).is_none());
    }
    let unknown = ClientConnection::for_mcp("private user-supplied name");
    let headers = mcp_headers("GET", "/status", Some(&unknown), None);
    assert_eq!(headers, concat!("X-PixelPen-MCP-Version: ", env!("CARGO_PKG_VERSION"), "\r\n"));
    assert!(parse(headers).identity(true).is_none());
}

#[test]
fn poisoned_client_connection_is_cancelled_and_unpoisoned() {
    let client = ClientConnection::for_mcp("test");
    let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = client.socket.lock().unwrap();
        panic!("injected client cancellation failure");
    }));
    assert!(panic_result.is_err());

    client.cancel();
    assert!(!client.waiting());
    assert!(!client.connected());
    assert!(!client.socket.is_poisoned());
}

#[test]
fn verification_requires_uuid_v4_and_version_and_filters_family() {
    for invalid in [
        "", "123e4567-e89b-12d3-a456-426614174000", "123e4567-e89b-42d3-7456-426614174000",
        "123e4567e89b42d3a456426614174000", "123e4567-e89b-42d3-a456-426614174000\n",
    ] {
        assert!(verification_id(invalid).is_none());
    }
    let mut received = McpHeaders::default();
    received.read("x-pixelpen-mcp-verification", "123E4567-E89B-42D3-A456-426614174000");
    assert!(received.identity(true).is_none());
    received.read("x-pixelpen-mcp-version", "1.7.1");
    assert_eq!(received.identity(true), Some(("", received.id)));
    received.read("x-pixelpen-mcp-family", "unrecognized user-supplied name");
    assert_eq!(received.identity(true), Some(("", received.id)));
    received.read("x-pixelpen-mcp-family", "codex");
    assert!(received.identity(true).is_none());

    let mut legacy = McpHeaders::default();
    legacy.read("x-pixelpen-mcp-version", "1.7.1");
    assert!(legacy.identity(true).is_none());
    legacy.read("x-pixelpen-mcp-family", "codex");
    legacy.read("x-pixelpen-mcp-version", "1.7.1");
    assert!(legacy.identity(true).is_none());

    let mut unknown = McpHeaders::default();
    unknown.read("x-pixelpen-mcp-family", "codex");
    unknown.read("x-pixelpen-mcp-verification", &uuid::Uuid::new_v4().to_string());
    assert_eq!(unknown.identity(true), Some(("codex", None)));
    unknown.read("x-pixelpen-mcp-version", "not a version");
    assert!(unknown.identity(true).is_none());
}

fn write_json(path: &Path, value: &impl Serialize) {
    if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    port
}

struct MockRequest {
    method: String,
    path: String,
    auth: String,
    mcp: McpHeaders,
    body: String,
}

enum MockReply {
    Json(u16, Value),
    Disconnect,
}

/// Minimal real TCP HTTP/1.1 mock. Every accepted connection is served on
/// its own worker thread; `Drop` stops the accept loop and joins it.
struct MockServer {
    port: u16,
    hits: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl MockServer {
    fn start<F>(responder: F) -> Self
    where
        F: Fn(&MockRequest) -> MockReply + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock listener");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let hits_bg = Arc::clone(&hits);
        let stop_bg = Arc::clone(&stop);
        let responder = Arc::new(responder);
        let thread = thread::spawn(move || {
            let mut workers: Vec<JoinHandle<()>> = Vec::new();
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        hits_bg.fetch_add(1, Ordering::SeqCst);
                        let responder = Arc::clone(&responder);
                        workers.push(thread::spawn(move || {
                            let _ = serve_mock_client(stream, &*responder);
                        }));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(2)),
                }
            }
            for worker in workers {
                let _ = worker.join();
            }
        });
        Self {
            port,
            hits,
            stop,
            thread: Some(thread),
        }
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn serve_mock_client<F>(stream: TcpStream, responder: &F) -> std::io::Result<()>
where
    F: Fn(&MockRequest) -> MockReply,
{
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut content_length = 0usize;
    let mut auth = String::new();
    let mut mcp = McpHeaders::default();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let header = line.trim();
        if header.is_empty() {
            break;
        }
        if let Some((key, value)) = header.split_once(':') {
            match key.trim().to_ascii_lowercase().as_str() {
                "content-length" => content_length = value.trim().parse().unwrap_or(0),
                "authorization" => auth = value.trim().to_string(),
                key => mcp.read(key, value.trim()),
            }
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body)?;
    }
    let request = MockRequest {
        method,
        path,
        auth,
        mcp,
        body: String::from_utf8_lossy(&body).into_owned(),
    };
    match responder(&request) {
        MockReply::Json(status, value) => {
            let payload = serde_json::to_vec(&value).unwrap();
            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                500 => "Internal Server Error",
                _ => "Status",
            };
            let head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            );
            writer.write_all(head.as_bytes())?;
            writer.write_all(&payload)?;
            writer.flush()?;
            // The mock client reads to EOF. Signal it before dropping the
            // duplicated socket handles, then let the peer close its side.
            writer.shutdown(std::net::Shutdown::Write)?;
            let _ = reader.read(&mut [0; 1]);
        }
        MockReply::Disconnect => {
            let _ = writer.shutdown(Shutdown::Both);
        }
    }
    Ok(())
}

fn status_server(pid: u32, version: &'static str) -> impl Fn(&MockRequest) -> MockReply + Send + Sync + 'static {
    move |request| {
        assert!(request.mcp.version.is_none() && request.mcp.identity(true).is_none());
        if request.method == "GET" && request.path == "/status" {
            MockReply::Json(
                200,
                json!({"ok": true, "pid": pid, "version": version, "session": {}}),
            )
        } else {
            MockReply::Json(
                404,
                json!({"ok": false, "code": "NOT_FOUND", "error": "NOT_FOUND: unexpected request"}),
            )
        }
    }
}

// -----------------------------------------------------------------------
// Single-instance client requests and streaming
// -----------------------------------------------------------------------

fn stream_op() -> Value {
    json!({"op":"setPixels","pixels":[{"x":0,"y":1,"color":"#aaaaaa"}]})
}

#[test]
fn client_get_status_reads_the_single_discovery_without_tokens() {
    let env = EnvGuard::new();
    let dir = tempfile::tempdir().unwrap();
    let main_path = dir.path().join("live-session.json");
    let server = MockServer::start(status_server(111, "ver-main"));
    let disc = discovery(111, server.port, "SECRET-main-token", 500);
    write_json(&main_path, &disc);
    env.use_session_file(&main_path);

    let reply = client_get_status().expect("status succeeds");
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["pid"], 111);
    assert_eq!(reply["session"], json!({}));
    assert!(reply.get("instances").is_none(), "single-instance status has no instance list");
    let serialized = serde_json::to_string(&reply).unwrap();
    assert!(!serialized.contains("SECRET-main-token"));
    assert!(!serialized.to_ascii_lowercase().contains("token"));
    assert_eq!(server.hits(), 1);
}

#[test]
fn client_request_live_sends_family_without_leaking_the_check_to_other_calls() {
    let env = EnvGuard::new();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("live-session.json");
    let id = uuid::Uuid::new_v4();
    let (tx, rx) = mpsc::channel();
    let server = MockServer::start(move |request| {
        assert_eq!(request.auth, "Bearer mock-live");
        assert_eq!(request.mcp.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert!(!request.body.contains(&id.to_string()));
        tx.send((request.mcp.family, request.mcp.id)).unwrap();
        MockReply::Json(200, json!({"ok":true}))
    });
    write_json(&file, &discovery(111, server.port, "mock-live", 0));
    env.use_session_file(&file);
    for (path, args, expected) in [
        ("/status", json!({"verificationId":id.to_string()}), Some(id)),
        ("/status", json!({}), None),
        ("/inspect", json!({}), None),
    ] {
        let connection = ClientConnection::for_mcp("codex");
        client_request_live(path, &args, Some(&connection)).unwrap();
        assert_eq!(rx.try_recv().unwrap(), (Some("codex"), expected));
    }
}

#[test]
fn client_request_uses_the_discovered_bridge_and_surfaces_errors() {
    for disconnect in [false, true] {
        let env = EnvGuard::new();
        let dir = tempfile::tempdir().unwrap();
        let main_path = dir.path().join("live-session.json");
        let server = MockServer::start(move |request: &MockRequest| {
            assert_eq!(request.auth, "Bearer SECRET-live");
            if disconnect {
                MockReply::Disconnect
            } else {
                MockReply::Json(
                    200,
                    json!({"ok": false, "code": "BUSY", "error": "BUSY: Editor is busy."}),
                )
            }
        });
        write_json(&main_path, &discovery(111, server.port, "SECRET-live", 500));
        env.use_session_file(&main_path);

        let error = client_request("/inspect", &json!({})).unwrap_err().to_string();
        if disconnect {
            assert!(error.contains("INVALID_RESPONSE"), "{error}");
        } else {
            assert_eq!(error, "BUSY: Editor is busy.");
        }
        assert!(!error.contains("SECRET"));
        assert_eq!(server.hits(), 1);
    }
}

fn stream_server() -> impl Fn(&MockRequest) -> MockReply + Send + Sync + 'static {
    |request| {
        if request.path != "/stream" {
            return MockReply::Json(
                404,
                json!({"ok": false, "code": "NOT_FOUND", "error": "NOT_FOUND: unexpected request"}),
            );
        }
        let Ok(body) = serde_json::from_str::<Value>(&request.body) else {
            return MockReply::Json(
                400,
                json!({"ok": false, "code": "INVALID_ARGS", "error": "INVALID_ARGS: bad body"}),
            );
        };
        match body["action"].as_str().unwrap_or("") {
            "begin" => MockReply::Json(
                200,
                json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "nextSeq": 1}),
            ),
            "append" => MockReply::Json(
                200,
                json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "nextSeq": 2}),
            ),
            "finish" => MockReply::Json(
                200,
                json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1", "revision": 1, "changed": true}),
            ),
            "interrupt" => MockReply::Json(
                200,
                json!({"ok": true, "tabId": "tab-1", "streamId": "stream-1"}),
            ),
            _ => MockReply::Json(
                400,
                json!({"ok": false, "code": "INVALID_ARGS", "error": "INVALID_ARGS: unknown action"}),
            ),
        }
    }
}

#[test]
fn stream_run_uses_the_single_discovered_bridge() {
    let env = EnvGuard::new();
    let dir = tempfile::tempdir().unwrap();
    let main_path = dir.path().join("live-session.json");
    let live = MockServer::start(stream_server());
    write_json(&main_path, &discovery(111, live.port, "SECRET-live", 500));
    env.use_session_file(&main_path);

    let input = format!("[{}]", stream_op());
    let reply = stream::run(
        json!({"tabId": "tab-1", "expectedRevision": 0, "label": "Draw"}),
        input.as_bytes(),
    )
    .expect("stream completes against the discovered bridge");
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["revision"], 1);
    assert_eq!(live.hits(), 3);
}

#[test]
fn stream_client_begin_pins_a_given_discovery_for_the_demo() {
    let server = MockServer::start(stream_server());
    let disc = discovery(111, server.port, "SECRET-demo", 0);
    let mut client = stream::Client::begin(
        &disc,
        json!({"tabId": "tab-1", "expectedRevision": 0, "label": "Demo"}),
    )
    .unwrap();
    client.append(stream_op()).unwrap();
    client.finish().unwrap();
    assert_eq!(server.hits(), 3);
}

// -----------------------------------------------------------------------
// P2-4: per-tab read-only precheck
// -----------------------------------------------------------------------

fn parse_for(endpoint: &str, body: Value) -> (LiveRequest, LiveAction) {
    parse_request(endpoint, &serde_json::to_vec(&body).unwrap()).expect("valid request")
}

fn locked_snapshot() -> LiveSessionSnapshot {
    let tab = |id: &str, locked: bool| LiveTabSummary {
        id: id.to_string(),
        agent_locked: locked,
        ..Default::default()
    };
    LiveSessionSnapshot {
        active_tab_id: Some("tab-locked".into()),
        review_mode: false,
        agent_tab_id: Some("tab-agent".into()),
        tabs: vec![
            tab("tab-locked", true),
            tab("tab-agent", false),
            tab("tab-free", false),
        ],
        updated_at_ms: 1,
        read_only: false,
    }
}

#[test]
fn live_create_requires_intent_valid_geometry_and_no_file_target() {
    let base = json!({"intent":"firstDrawing","kind":"sprite","width":32,"height":16});
    for change in [
        json!({"intent":"verify"}), json!({"width":0}), json!({"height":1025}),
        json!({"kind":"animation"}), json!({"kind":"animation","frames":513}),
        json!({"kind":"animation","frames":8,"fps":0}), json!({"tileSize":16}),
        json!({"kind":"material3d","tileSize":7}), json!({"kind":"material3d","fps":8}),
        json!({"frames":1}), json!({"path":"x.pxp"}), json!({"outputPath":"x.pxp"}),
        json!({"tabId":"existing"}), json!({"name":"  "}), json!({"expectedTabIds":["a"]}),
        json!({"intent":"newProject","expectedTabIds":["a","a"]}), json!({"operationId":"a b"}),
    ] {
        let mut input = base.clone();
        input.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        assert!(parse_request("/create", &serde_json::to_vec(&input).unwrap()).is_err(), "{input}");
    }
    for field in ["intent", "kind", "width", "height"] {
        let mut input = base.clone();
        input.as_object_mut().unwrap().remove(field);
        assert!(parse_request("/create", &serde_json::to_vec(&input).unwrap()).is_err());
    }
    for body in [
        json!({"intent":"firstDrawing","kind":"animation","width":64,"height":64,"frames":6,"fps":12}),
        json!({"intent":"firstDrawing","kind":"material3d","width":96,"height":64,"tileSize":32}),
        json!({"intent":"firstDrawing","kind":"material3d","width":128,"height":128}),
    ] {
        let (_, LiveAction::Create(spec)) = parse_for("/create", body.clone()) else { panic!() };
        assert_eq!(serde_json::to_value(spec).unwrap()["kind"], body["kind"]);
    }
}

#[test]
fn live_create_checks_the_workspace_not_the_active_tab() {
    let body = json!({"intent":"firstDrawing","kind":"sprite","width":32,"height":32,"operationId":"new-1"});
    let (req, action) = parse_for("/create", body);
    let LiveAction::Create(spec) = &action else { panic!() };
    let mut session = locked_snapshot();
    assert!(!spec.matches(&session));
    assert!(is_write_action(&action));
    assert_eq!(AuditMeta::from_action(&action, None).unwrap().source, "create");
    let (_, LiveAction::Create(explicit)) = parse_for("/create", json!({
        "intent":"newProject","kind":"sprite","width":32,"height":32,
        "expectedTabIds":["tab-free","tab-locked","tab-agent"]
    })) else { panic!() };
    assert!(explicit.matches(&session));
    session.agent_tab_id = None;
    assert!(read_only_violation(&action, &req, &session).is_none());
    session.read_only = true;
    assert!(read_only_violation(&action, &req, &session).is_some());
    session.tabs.clear();
    assert!(!spec.matches(&session));
    session.active_tab_id = None;
    assert!(spec.matches(&session));
    assert!(!explicit.matches(&session));
    for endpoint in ["/create", "/open"] {
        assert_eq!(client_reply_timeout_secs(endpoint, Some(b"{}")), 120);
    }
}

#[test]
fn read_only_precheck_blocks_writes_to_locked_tabs() {
    let snapshot = locked_snapshot();
    let op = stream_op();
    let blocked = |endpoint: &str, body: Value| -> bool {
        let (request, action) = parse_for(endpoint, body);
        read_only_violation(&action, &request, &snapshot).is_some()
    };

    // Explicit tabId wins; the error is READ_ONLY-coded for the HTTP envelope.
    let (request, action) =
        parse_for("/apply-ops", json!({"tabId": "tab-locked", "ops": [op.clone()]}));
    let message = read_only_violation(&action, &request, &snapshot).expect("locked tab blocks writes");
    assert!(message.starts_with("READ_ONLY: "), "{message}");
    assert!(blocked(
        "/apply-ops",
        json!({"tabId": "tab-locked", "ops": [op.clone()]})
    ));
    // Dry runs and unprotected tabs pass.
    assert!(!blocked(
        "/apply-ops",
        json!({"tabId": "tab-locked", "dryRun": true, "ops": [op.clone()]})
    ));
    assert!(!blocked(
        "/apply-ops",
        json!({"tabId": "tab-free", "ops": [op.clone()]})
    ));
    // No tabId and no path: agentTabId first, then the active tab.
    assert!(!blocked("/apply-ops", json!({"ops": [op.clone()]})));
    let mut active_locked = snapshot.clone();
    active_locked.agent_tab_id = None;
    let (request, action) = parse_for("/apply-ops", json!({"ops": [op.clone()]}));
    assert!(read_only_violation(&action, &request, &active_locked).is_some());
    // Path-only requests defer to the frontend's precise path match.
    let (request, action) =
        parse_for("/apply-ops", json!({"path": "C:/projects/a.pxp", "ops": [op.clone()]}));
    assert!(read_only_violation(&action, &request, &snapshot).is_none());

    // Stream writes are blocked on a locked tab, explicit or default target.
    assert!(blocked("/stream", json!({"tabId": "tab-locked", "action": "begin"})));
    assert!(blocked(
        "/stream",
        json!({"tabId": "tab-locked", "streamId": "s-1", "action": "append", "seq": 1, "ops": [stream_op()]})
    ));
    assert!(blocked(
        "/stream",
        json!({"tabId": "tab-locked", "streamId": "s-1", "action": "finish", "seq": 2})
    ));
    assert!(!blocked("/stream", json!({"tabId": "tab-free", "action": "begin"})));
    let (request, action) = parse_for("/stream", json!({"action": "begin"}));
    assert!(read_only_violation(&action, &request, &snapshot).is_none());
    let (request, action) = parse_for("/stream", json!({"action": "begin"}));
    assert!(read_only_violation(&action, &request, &active_locked).is_some());

    // Read-only endpoints and stream control messages are always allowed.
    for (endpoint, body) in [
        ("/inspect", json!({"tabId": "tab-locked"})),
        ("/preview", json!({"tabId": "tab-locked"})),
        ("/compare", json!({"tabId": "tab-locked"})),
        (
            "/stream",
            json!({"tabId": "tab-locked", "streamId": "s-1", "action": "cancel"}),
        ),
        (
            "/stream",
            json!({"tabId": "tab-locked", "streamId": "s-1", "action": "interrupt"}),
        ),
        (
            "/stream",
            json!({"tabId": "tab-locked", "streamId": "s-1", "action": "heartbeat"}),
        ),
    ] {
        assert!(!blocked(endpoint, body), "{endpoint} must stay allowed");
    }

    // /open is read-only even though it targets a path, not a tab.
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("a.pxp");
    fs::write(&project, b"pxp").unwrap();
    assert!(!blocked("/open", json!({"path": project.to_string_lossy()})));
}

#[test]
fn live_session_state_round_trips_agent_locked_camel_case() {
    let snapshot = locked_snapshot();
    let value = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(value["tabs"][0]["agentLocked"], true);
    assert_eq!(value["tabs"][1]["agentLocked"], false);
    let decoded: LiveSessionSnapshot = serde_json::from_value(value).unwrap();
    assert!(decoded.tabs[0].agent_locked);
    // An older frontend that omits the field still deserializes (default false).
    let legacy = json!({
        "activeTabId": "tab-1", "agentTabId": null, "updatedAtMs": 1, "readOnly": false,
        "tabs": [{
            "id": "tab-1", "name": "n", "tabTitle": "t", "path": null, "width": 1, "height": 1,
            "frameCount": 1, "layerCount": 1, "activeFrame": 0, "activeLayer": 0,
            "dirty": false, "revision": 0, "activeLayerId": "l", "drawing": null
        }]
    });
    let decoded: LiveSessionSnapshot = serde_json::from_value(legacy).unwrap();
    assert!(!decoded.tabs[0].agent_locked);
}

// -----------------------------------------------------------------------
// P2-4: audit ring, audit entry points and /status recentAudit data
// -----------------------------------------------------------------------

fn audit_meta(
    source: &'static str,
    tab_id: Option<&str>,
    label: Option<&str>,
    op_count: usize,
) -> AuditMeta {
    AuditMeta {
        source,
        tab_id: tab_id.map(str::to_owned),
        label: label.map(str::to_owned),
        op_count,
    }
}

fn entry_for(index: u64) -> AgentAuditEntry {
    AgentAuditEntry {
        at_ms: index,
        tab_id: Some(format!("tab-{index}")),
        label: None,
        source: "stream".into(),
        op_count: index as usize,
        result: "ok".into(),
        revision: Some(index),
        error_code: None,
    }
}

fn pending_entry(
    meta: Option<AuditMeta>,
    awaiting_commit: Option<Value>,
) -> (PendingOpEntry, mpsc::Receiver<Result<Value, String>>) {
    let (tx, rx) = mpsc::channel();
    (
        PendingOpEntry {
            action: None,
            deadline: Instant::now() + Duration::from_secs(60),
            awaiting_commit,
            draft_candidate: None,
            tx,
            meta,
        },
        rx,
    )
}

#[test]
fn poisoned_live_lock_preserves_the_protected_value() {
    let state = Mutex::new(HashMap::from([(String::from("kept"), 7u8)]));
    let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut guard = state.lock().unwrap();
        guard.insert("updated".into(), 9);
        panic!("injected live state failure");
    }));
    assert!(panic_result.is_err());

    let guard = live_lock(&state).expect("poisoned live state is recoverable");
    assert_eq!(guard.get("kept"), Some(&7));
    assert_eq!(guard.get("updated"), Some(&9));
    drop(guard);
    assert!(!state.is_poisoned());
}

#[test]
fn late_watch_reads_do_not_drop_new_tabs_or_restore_closed_paths() {
    let mut registry = WatchRegistry::default();
    let a = PathBuf::from("A.pxp");
    let b = PathBuf::from("B.pxp");
    let stamp = WatchedFile { stamp: None, missing_once: false };
    let (first, _) = registry.begin(HashSet::from([a.clone()]));
    let (latest, pending) = registry.begin(HashSet::from([a.clone(), b.clone()]));
    assert_eq!(pending.len(), 2);
    registry.complete(latest, vec![(a.clone(), stamp), (b.clone(), stamp)]);
    registry.complete(first, vec![(a.clone(), stamp)]);
    assert!(registry.files[&b].is_some());
    let (closing, pending) = registry.begin(HashSet::from([b.clone()]));
    assert!(pending.is_empty());
    assert!(!registry.files.contains_key(&a));
    registry.begin(HashSet::new());
    registry.complete(latest, vec![(a, stamp)]);
    registry.complete(closing, vec![]);
    assert!(registry.files.is_empty());
}

#[test]
fn watch_refresh_preserves_a_newer_self_save() {
    let mut registry = WatchRegistry::default();
    let path = PathBuf::from("saved.pxp");
    let (revision, _) = registry.begin(HashSet::from([path.clone()]));
    let stamp = FileStamp { modified_ns: 42, len: 16 };
    let saved = WatchedFile { stamp: Some(stamp), missing_once: false };
    registry.mark_saved(&path, saved);
    registry.complete(revision, vec![(path.clone(), WatchedFile { stamp: None, missing_once: true })]);
    assert!(!registry.files.get_mut(&path).unwrap().as_mut().unwrap().observe(Some(stamp)));
    registry.begin(HashSet::new());
    registry.mark_saved(&path, saved);
    assert!(registry.files.is_empty());
}

#[test]
fn poisoned_watch_registry_keeps_entries_for_the_next_scan() {
    let path = PathBuf::from("watch-target.pxp");
    let mut registry = WatchRegistry::default();
    let (revision, _) = registry.begin(HashSet::from([path.clone()]));
    registry.complete(revision, vec![(path.clone(), WatchedFile { stamp: None, missing_once: true })]);
    let watched = Mutex::new(registry);
    let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = watched.lock().unwrap();
        panic!("injected watcher failure");
    }));
    assert!(panic_result.is_err());

    let mut guard = live_lock(&watched).expect("poisoned watcher state is recoverable");
    let entry = guard.files.get_mut(&path).and_then(Option::as_mut).unwrap();
    assert!(entry.observe(None));
    assert!(!entry.observe(None));
    drop(guard);
    assert!(live_lock(&watched).unwrap().files[&path].is_some());
}

#[test]
fn poisoned_pending_and_audit_locks_still_complete_once() {
    let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 1)), None);
    let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
    let audit = Mutex::new(AuditRing::new(8));
    for result in [
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = pending.lock().unwrap();
            panic!("injected pending failure");
        })),
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = audit.lock().unwrap();
            panic!("injected audit failure");
        })),
    ] {
        assert!(result.is_err());
    }

    reject_gui_request(
        &pending,
        &audit,
        "r",
        "rejected after lock recovery".into(),
        None,
        None,
        None,
    )
    .expect("poisoned pending and audit state are recoverable");
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
        "rejected after lock recovery"
    );
    assert!(live_lock(&pending).unwrap().is_empty());
    assert_eq!(live_lock(&audit).unwrap().recent(8).len(), 1);

    // A frontend retry cannot create a second sender reply or audit line.
    reject_pending_entry(&pending, &audit, "r", "retry after completion".into());
    assert!(rx.try_recv().is_err());
    assert_eq!(live_lock(&audit).unwrap().recent(8).len(), 1);
}

#[test]
fn poisoned_audit_lock_still_publishes_the_operation_receipt() {
    let mut ring = AuditRing::new(8);
    ring.runtime
        .admit(
            "r",
            runtime::Admission {
                operation: Some("op".into()),
                tab: Some("target".into()),
                stream: None,
                lane: runtime::Lane::Write,
                endpoint: "apply",
                bytes: 12,
                signature: 4,
            },
        )
        .unwrap();
    let audit = Mutex::new(ring);
    let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = audit.lock().unwrap();
        panic!("injected audit receipt failure");
    }));
    assert!(panic_result.is_err());

    finish_request(&audit, "r", Err("TIMEOUT: editor did not reply"));
    let guard = live_lock(&audit).unwrap();
    assert_eq!(guard.runtime.lookup("op")["state"], "expired");
    drop(guard);
    finish_request(&audit, "r", Err("CANCELLED: duplicate completion"));
    assert_eq!(live_lock(&audit).unwrap().runtime.lookup("op")["state"], "expired");
}

#[test]
fn command_panics_and_expected_rejections_have_distinct_envelopes() {
    let failed = live_ipc::<()>(|| panic!("injected failure")).unwrap_err();
    assert_eq!(failed["code"], "INTERNAL");
    assert!(!failed.to_string().contains("injected"));
    assert_eq!(live_ipc::<()>(|| Err("EXPIRED: Too late.".into())).unwrap_err()["code"], "EXPIRED");
    assert_eq!(live_ipc(|| Ok(123)), Ok(123));
}

#[test]
fn structured_rejection_keeps_original_text_and_has_one_terminal_outcome() {
    let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 3)), None);
    let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
    let audit = Mutex::new(AuditRing::new(8));
    let message = "工程版本已变化，请重新确认。";
    for _ in 0..2 {
        reject_gui_request(
            &pending,
            &audit,
            "r",
            message.into(),
            Some("REVISION_CONFLICT".into()),
            Some(false),
            Some(json!({"revision": 9})),
        )
        .unwrap();
    }
    let reply = rx.try_recv().unwrap().unwrap();
    assert_eq!(
        reply,
        json!({"ok":false, "code":"REVISION_CONFLICT", "error":message,
        "retryable":false, "details":{"revision":9}})
    );
    assert!(rx.try_recv().is_err());
    let logged = audit.lock().unwrap().recent(8);
    assert_eq!(logged.len(), 1);
    assert_eq!(logged[0].error_code.as_deref(), Some("REVISION_CONFLICT"));
}

#[test]
fn lost_gui_ack_releases_admission_only_after_grace_and_never_claims_safe_retry() {
    let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("target"), None, 1)), None);
    let deadline = entry.deadline;
    let pending = Mutex::new(HashMap::from([("r".to_string(), entry)]));
    let mut ring = AuditRing::new(8);
    ring.runtime
        .admit(
            "r",
            runtime::Admission {
                operation: Some("op".into()),
                tab: Some("target".into()),
                stream: Some("s".into()),
                lane: runtime::Lane::Write,
                endpoint: "stream",
                bytes: 12,
                signature: 9,
            },
        )
        .unwrap();
    ring.runtime.claim("r");
    let audit = Mutex::new(ring);
    reap_orphaned_requests(&pending, &audit, deadline + Duration::from_secs(60));
    assert!(rx.try_recv().is_err());
    assert_eq!(audit.lock().unwrap().runtime.lookup("op")["state"], "committing");
    reap_orphaned_requests(&pending, &audit, deadline + Duration::from_secs(301));
    assert!(rx.try_recv().unwrap().unwrap_err().starts_with("UNKNOWN:"));
    let receipt = audit.lock().unwrap().runtime.lookup("op");
    assert_eq!(receipt["state"], "unknown");
    assert_eq!(receipt["retrySafe"], false);
    assert_eq!(audit.lock().unwrap().recent(8).len(), 1);
    assert!(pending.lock().unwrap().is_empty());
}

#[test]
fn audit_ring_keeps_the_newest_200_entries_newest_first() {
    let mut ring = AuditRing::new(AGENT_AUDIT_CAPACITY);
    assert_eq!(AGENT_AUDIT_CAPACITY, 200);
    for index in 0..205u64 {
        ring.record(entry_for(index));
    }
    let recent = ring.recent(AGENT_AUDIT_CAPACITY);
    assert_eq!(recent.len(), 200);
    assert_eq!(recent.first().unwrap().at_ms, 204);
    assert_eq!(recent.last().unwrap().at_ms, 5, "oldest entries must be evicted");
    let top = ring.recent(RECENT_AUDIT_LIMIT);
    assert_eq!(top.len(), 10);
    assert_eq!(
        top.iter().map(|entry| entry.at_ms).collect::<Vec<_>>(),
        vec![204, 203, 202, 201, 200, 199, 198, 197, 196, 195]
    );
    // The command helper (agent_audit_log) reads the same ring newest-first.
    let command_view = ring.recent(AGENT_AUDIT_CAPACITY);
    assert_eq!(command_view.first().unwrap().at_ms, 204);
    assert_eq!(command_view.len(), 200);

    // Serialized shape is camelCase with explicit nulls for absent optional data.
    let value = serde_json::to_value(AgentAuditEntry {
        at_ms: 7,
        tab_id: None,
        label: None,
        source: "open".into(),
        op_count: 0,
        result: "error".into(),
        revision: None,
        error_code: Some("READ_ONLY".into()),
    })
    .unwrap();
    assert_eq!(
        value,
        json!({
            "atMs": 7, "tabId": null, "label": null, "source": "open", "opCount": 0,
            "result": "error", "revision": null, "errorCode": "READ_ONLY"
        })
    );
}

#[test]
fn confirm_stream_records_open_and_stream_replies_with_meta_op_count() {
    let pending = Mutex::new(HashMap::new());
    let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));

    // /open: the reply has no streamId and reports its own tabId/revision.
    let (entry, rx) = pending_entry(Some(audit_meta("open", None, None, 0)), None);
    pending.lock().unwrap().insert("open-1".to_string(), entry);
    confirm_stream_entry(
        &pending,
        &audit,
        "open-1",
        json!({"ok": true, "tabId": "tab-9", "revision": 3, "created": true}),
    )
    .unwrap();
    assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());

    // /stream: per-step opCount comes from the request metadata, never the
    // editor's cumulative opCount in the reply.
    let (entry, rx) = pending_entry(
        Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 4)),
        None,
    );
    pending.lock().unwrap().insert("stream-1".to_string(), entry);
    confirm_stream_entry(
        &pending,
        &audit,
        "stream-1",
        json!({"ok": true, "action": "append", "tabId": "tab-7", "revision": 12, "opCount": 99}),
    )
    .unwrap();
    assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());
    // A reply without tabId falls back to the request's target tab.
    let (entry, rx) = pending_entry(Some(audit_meta("stream", Some("tab-2"), None, 1)), None);
    pending.lock().unwrap().insert("stream-2".to_string(), entry);
    confirm_stream_entry(&pending, &audit, "stream-2", json!({"ok": true, "revision": 13}))
        .unwrap();
    assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());
    assert!(pending.lock().unwrap().is_empty());

    let log = audit.lock().unwrap().recent(10);
    assert_eq!(log.len(), 3);
    assert_eq!(
        (
            log[2].source.as_str(),
            log[2].result.as_str(),
            log[2].tab_id.as_deref(),
            log[2].revision,
            log[2].op_count,
            log[2].error_code.as_deref()
        ),
        ("open", "ok", Some("tab-9"), Some(3), 0, None)
    );
    assert_eq!(
        (
            log[1].source.as_str(),
            log[1].tab_id.as_deref(),
            log[1].op_count,
            log[1].label.as_deref(),
            log[1].revision,
            log[1].error_code.as_deref()
        ),
        ("stream", Some("tab-7"), 4, Some("Draw"), Some(12), None)
    );
    assert_eq!(log[0].tab_id.as_deref(), Some("tab-2"));
    assert_eq!(log[0].revision, Some(13));
    assert_eq!(log[0].op_count, 1);
    assert!(log[0].error_code.is_none());
}

#[test]
fn confirm_and_reject_record_apply_audits() {
    let pending = Mutex::new(HashMap::new());
    let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));

    let (entry, rx) = pending_entry(
        Some(audit_meta("apply", Some("tab-meta"), Some("Strokes"), 3)),
        Some(json!({"ok": true, "tabId": "tab-reply", "revision": 5})),
    );
    pending.lock().unwrap().insert("apply-1".to_string(), entry);
    confirm_op_entry(&pending, &audit, "apply-1", 6, "instant").unwrap();
    let reply = rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
    assert_eq!(reply["revision"], 6);
    assert_eq!(reply["previousRevision"], 5);
    assert_eq!(reply["changed"], true);
    assert_eq!(reply["playback"], "instant");
    assert!(pending.lock().unwrap().is_empty());
    // A delayed frontend retry must be idempotent after the commit has
    // already consumed the pending sender.
    let audit_count = audit.lock().unwrap().recent(10).len();
    confirm_op_entry(&pending, &audit, "apply-1", 6, "instant").unwrap();
    assert!(rx.try_recv().is_err());
    assert_eq!(audit.lock().unwrap().recent(10).len(), audit_count);

    let (entry, rx) = pending_entry(
        Some(audit_meta("apply", Some("tab-meta"), Some("Strokes"), 2)),
        Some(json!({"ok": true, "tabId": "tab-reply", "revision": 8})),
    );
    pending.lock().unwrap().insert("apply-2".to_string(), entry);
    reject_pending_entry(
        &pending,
        &audit,
        "apply-2",
        "REVISION_CONFLICT: Expected 8, got 9.".into(),
    );
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
        "REVISION_CONFLICT: Expected 8, got 9."
    );
    assert!(pending.lock().unwrap().is_empty());

    // Confirming without an awaiting commit removes the entry and records an error.
    let (entry, rx) = pending_entry(Some(audit_meta("apply", Some("tab-meta"), None, 1)), None);
    pending.lock().unwrap().insert("apply-3".to_string(), entry);
    assert_eq!(
        confirm_op_entry(&pending, &audit, "apply-3", 2, "instant").unwrap_err(),
        "没有等待确认的画布编辑。"
    );
    assert_eq!(
        confirm_op_entry(&pending, &audit, "apply-3", 2, "instant").unwrap_err(),
        "没有等待确认的画布编辑。"
    );
    assert!(rx.try_recv().is_err());
    // Unknown and already-consumed requests do not add audit lines.
    assert!(confirm_stream_entry(&pending, &audit, "missing", json!({"ok": true})).is_err());
    assert_eq!(pending.lock().unwrap().len(), 0);

    let log = audit.lock().unwrap().recent(10);
    assert_eq!(log.len(), 3);
    assert_eq!(
        (
            log[2].source.as_str(),
            log[2].result.as_str(),
            log[2].tab_id.as_deref(),
            log[2].revision,
            log[2].op_count,
            log[2].label.as_deref(),
            log[2].error_code.as_deref()
        ),
        ("apply", "ok", Some("tab-reply"), Some(6), 3, Some("Strokes"), None)
    );
    assert_eq!(
        (
            log[1].result.as_str(),
            log[1].error_code.as_deref(),
            log[1].revision,
            log[1].tab_id.as_deref(),
            log[1].op_count,
            log[1].label.as_deref()
        ),
        ("error", Some("REVISION_CONFLICT"), Some(8), Some("tab-meta"), 2, Some("Strokes"))
    );
    assert_eq!(
        (
            log[0].result.as_str(),
            log[0].error_code.as_deref(),
            log[0].revision,
            log[0].tab_id.as_deref()
        ),
        ("error", Some("ERROR"), None, Some("tab-meta"))
    );
}

#[test]
fn completed_outcomes_and_compare_results_are_audited() {
    let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
    // Dry-run apply replies travel straight through the pending channel and
    // are audited once; inspect/preview carry no metadata and are skipped.
    record_completed_outcome(
        &audit,
        &Some(audit_meta("apply", Some("tab-1"), Some("Dry"), 2)),
        &Ok(json!({"ok": true, "tabId": "tab-2", "revision": 4, "changed": false})),
        100,
    );
    record_completed_outcome(&audit, &None, &Ok(json!({"ok": true})), 101);
    record_completed_outcome(
        &audit,
        &Some(audit_meta("apply", Some("tab-1"), None, 2)),
        &Err("PAYLOAD_TOO_LARGE: too big".to_string()),
        102,
    );
    record_compare_audit(&audit, Some("tab-c".into()), Some(9), None);
    record_compare_audit(&audit, Some("tab-c".into()), Some(9), Some("NO_BASELINE: missing"));
    record_compare_audit(&audit, Some("tab-c".into()), Some(9), Some("plain failure"));

    let log = audit.lock().unwrap().recent(10);
    assert_eq!(log.len(), 5);
    assert_eq!(
        (
            log[4].source.as_str(),
            log[4].result.as_str(),
            log[4].tab_id.as_deref(),
            log[4].revision,
            log[4].op_count,
            log[4].label.as_deref(),
            log[4].error_code.as_deref()
        ),
        ("apply", "ok", Some("tab-2"), Some(4), 2, Some("Dry"), None)
    );
    assert_eq!(
        (
            log[3].result.as_str(),
            log[3].error_code.as_deref(),
            log[3].revision,
            log[3].tab_id.as_deref(),
            log[3].op_count
        ),
        ("error", Some("PAYLOAD_TOO_LARGE"), None, Some("tab-1"), 2)
    );
    assert_eq!(
        (
            log[2].source.as_str(),
            log[2].result.as_str(),
            log[2].tab_id.as_deref(),
            log[2].revision,
            log[2].op_count,
            log[2].error_code.as_deref()
        ),
        ("compare", "ok", Some("tab-c"), Some(9), 0, None)
    );
    assert_eq!(
        (log[1].source.as_str(), log[1].result.as_str(), log[1].error_code.as_deref(), log[1].op_count, log[1].revision),
        ("compare", "error", Some("NO_BASELINE"), 0, Some(9))
    );
    assert_eq!(
        (log[0].result.as_str(), log[0].error_code.as_deref()),
        ("error", Some("ERROR"))
    );
}

#[test]
fn failed_compare_is_audited_once_and_reaches_the_http_client() {
    let pending = Mutex::new(HashMap::new());
    let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
    let (entry, rx) = pending_entry(Some(audit_meta("compare", Some("tab-meta"), None, 0)), None);
    pending.lock().unwrap().insert("compare-1".to_string(), entry);

    let message = "NO_BASELINE: 没有可用的上一版本。";
    let error = match fail_compare_request(
        &pending,
        &audit,
        "compare-1",
        Some("tab-c".into()),
        Some(9),
        message,
    ) {
        Err(error) => error,
        Ok(_) => panic!("a failed compare must return an error"),
    };
    assert_eq!(error, message);
    // The waiting HTTP client receives the same coded error the frontend's
    // reject callback used to deliver.
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
        message
    );
    assert!(pending.lock().unwrap().is_empty());

    // The frontend's catch block still calls reject; the entry is gone, so it
    // can neither send another reply nor record a duplicate audit line.
    reject_pending_entry(&pending, &audit, "compare-1", message.into());
    assert!(rx.try_recv().is_err());
    let log = audit.lock().unwrap().recent(10);
    assert_eq!(log.len(), 1);
    assert_eq!(
        (
            log[0].source.as_str(),
            log[0].result.as_str(),
            log[0].tab_id.as_deref(),
            log[0].revision,
            log[0].op_count,
            log[0].error_code.as_deref(),
            log[0].label.as_deref()
        ),
        ("compare", "error", Some("tab-c"), Some(9), 0, Some("NO_BASELINE"), None)
    );
}

// -----------------------------------------------------------------------
// Single discovery file: startup publishes it, Drop removes only its own
// -----------------------------------------------------------------------

fn bridge_for_drop(main_path: &Path, disc: SessionDiscovery) -> LiveBridge {
    LiveBridge {
        snapshot: Arc::new(Mutex::new(LiveSessionSnapshot::default())),
        pending: Arc::new(Mutex::new(HashMap::new())),
        watched: Arc::new(Mutex::new(WatchRegistry::default())),
        audit: Arc::new(Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY))),
        stream_cache: Arc::new(Mutex::new(stream_cache::StreamCache::default())),
        watcher_wake: Arc::new((Mutex::new(false), Condvar::new())),
        shutdown: Arc::new(AtomicBool::new(false)),
        discovery_path: main_path.to_path_buf(),
        discovery: Some(disc),
    }
}

#[test]
fn discovery_file_is_written_and_drop_only_removes_our_own() {
    let dir = tempfile::tempdir().unwrap();
    let main_path = dir.path().join("live-session.json");
    let ours = discovery(std::process::id(), free_port(), "SECRET-ours", 500);
    let other = discovery(std::process::id().wrapping_add(1), free_port(), "SECRET-other", 900);
    write_discovery(&main_path, &ours);
    let main_raw = read_discovery_file(&main_path).unwrap();
    assert_eq!(
        (main_raw.pid, main_raw.port, main_raw.started_at_ms),
        (ours.pid, ours.port, ours.started_at_ms)
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&main_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Another process replaced the discovery file: Drop must leave it alone.
    write_json(&main_path, &other);
    drop(bridge_for_drop(&main_path, ours.clone()));
    assert!(main_path.is_file(), "another process's discovery file must be preserved");
    assert_eq!(read_discovery_file(&main_path).unwrap().pid, other.pid);

    // When the file still names our pid and port, Drop removes it.
    let second = discovery(std::process::id(), free_port(), "SECRET-second", 700);
    write_discovery(&main_path, &second);
    drop(bridge_for_drop(&main_path, second.clone()));
    assert!(!main_path.exists());

    // A same-pid file that names a different port belongs to someone
    // else (for example a restarted process); it must not be deleted either.
    let renamed = discovery(second.pid, second.port.wrapping_add(1), "SECRET-main", 800);
    write_json(&main_path, &renamed);
    let late = discovery(std::process::id(), free_port(), "SECRET-late", 900);
    drop(bridge_for_drop(&main_path, late.clone()));
    assert!(main_path.is_file(), "pid alone must not claim the discovery file");
    assert_eq!(read_discovery_file(&main_path).unwrap().port, renamed.port);
}

// -----------------------------------------------------------------------
// P2-3: confirmed stream base cache, draft staging and large-canvas timing
// -----------------------------------------------------------------------

fn cached_candidate(name: &str) -> Project {
    agent_ops::create_project(agent_ops::CreateProjectSpec {
        name: name.into(),
        width: 8,
        height: 8,
        fps: 8,
        frames: 1,
        palette: None,
        layers: None,
        export_profiles: Vec::new(),
    })
    .unwrap()
}

fn pending_stream_entry(action: LiveAction) -> PendingOpEntry {
    let (tx, _rx) = mpsc::channel();
    PendingOpEntry {
        action: Some(action),
        deadline: Instant::now() + Duration::from_secs(60),
        awaiting_commit: None,
        draft_candidate: None,
        tx,
        meta: Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 1)),
    }
}

fn append_action() -> LiveAction {
    parse_for(
        "/stream",
        json!({"tabId":"tab-1","streamId":"s-1","action":"append","seq":1,"ops":[stream_op()]}),
    )
    .1
}

fn compact_append(request_id: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "format": "pixelpen-stream-base-v1",
        "requestId": request_id,
        "tabId": "tab-1",
        "path": null,
        "revision": 0,
        "animate": false,
        "streamDelta": true,
        "streamId": "s-1"
    }))
    .unwrap()
}

#[test]
fn brush_begin_requires_tab_revision_and_stop_uses_write_protection() {
    let mut begin = json!({"action":"begin","brushes":[
        {"id":"A","frame":0,"layer":"x"}, {"id":"B","frame":1,"layer":"x"}
    ]});
    let parse = |value: &Value| parse_request("/stream", &serde_json::to_vec(value).unwrap());
    assert!(parse(&begin).is_err());
    begin["tabId"] = json!("tab-locked");
    assert!(parse(&begin).is_err());
    begin["expectedRevision"] = json!(0);
    assert!(parse(&begin).is_ok());
    let (target, action) = parse(&json!({"action":"stopBrush","tabId":"tab-locked",
        "streamId":"s","brushId":"A"})).unwrap();
    assert!(read_only_violation(&action, &target, &locked_snapshot()).is_some());
}

fn brush_action(batches: Value) -> LiveAction {
    parse_for("/stream", json!({"action":"append","tabId":"tab-1","streamId":"s-1","seq":1,"batches":batches})).1
}

#[test]
fn brush_full_and_compact_candidates_share_ordered_tips_and_identical_pixels() {
    let base = cached_candidate("brush");
    let layer = &base.manifest.layers[0].id;
    let cel = &base.manifest.frames[0].cels[layer];
    let plan = json!([
        {"id":"right","frame":0,"layer":layer,"bounds":{"x":4,"y":0,"w":4,"h":8}},
        {"id":"left","frame":0,"layer":layer,"bounds":{"x":0,"y":0,"w":4,"h":8}}
    ]);
    let groups = json!([
        {"brushId":"right","ops":[{"op":"floodFill","x":6,"y":1,"color":"#ff0000"},
            {"op":"clearRect","x":5,"y":1,"w":1,"h":1}]},
        {"brushId":"left","ops":[{"op":"setPixels","pixels":[{"x":2,"y":0,"color":"#0000ff"}],"mirrorY":true}]}
    ]);
    let pending = Mutex::new(HashMap::new());
    let cache = Mutex::new(stream_cache::StreamCache::default());
    let shared = Arc::new(stream_cache::share(base.clone()));
    cache.lock().unwrap().store("tab-1","s-1",shared.clone());
    for mode in ["full","delta","cached"] {
        pending.lock().unwrap().insert(mode.to_string(), pending_stream_entry(brush_action(groups.clone())));
        let mut header: Value = serde_json::from_slice(&compact_append(mode)).unwrap();
        header["brushPlan"] = plan.clone();
        header["streamDelta"] = json!(mode != "full");
        let bytes = if mode == "cached" {
            serde_json::to_vec(&header).unwrap()
        } else {
            encode_project_packet(&base, Some(&header.to_string())).unwrap()
        };
        let r = prepare_agent_request(&bytes, &pending, &cache).unwrap();
        let LiveAction::Stream(args) = r.action else { panic!() };
        let (packet, draft, _) = render_stream_step(r.project, args, r.deadline,
            r.snapshot.write_scope, r.snapshot.brush_plan.as_deref()).unwrap();
        let tip: Value = serde_json::from_str(draft.tip.as_ref().unwrap()).unwrap();
        assert_eq!(tip, json!({"x":2,"y":7,"cel":cel,"tips":[
            {"id":"right","x":5,"y":1,"cel":cel},{"id":"left","x":2,"y":7,"cel":cel}
        ]}));
        if mode == "full" {
            assert_eq!(decode_project_packet(&packet).unwrap().1, draft.tip);
        } else {
            assert_eq!(&packet[..4], b"PXD1");
            let n = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
            let delta: Value = serde_json::from_slice(&packet[8..8+n]).unwrap();
            assert_eq!(delta["tip"], draft.tip.as_deref().unwrap());
        }
        for (i,pixel) in draft.project.cel_store[cel].chunks_exact(4).enumerate() {
            let expected = match (i%8,i/8) {
                (5,1) => [0;4], (4..=7,_) => [255,0,0,255],
                (2,0|7) => [0,0,255,255], _ => [0;4],
            };
            assert_eq!(pixel, expected, "{mode} pixel {i}");
        }
    }
    assert!(shared.cel_store[cel].iter().all(|&v| v == 0));
}

#[test]
fn brush_eight_pens_publish_eight_true_tips_and_one_receipt() {
    let project = cached_candidate("brush");
    let layer = &project.manifest.layers[0].id;
    let specs: Vec<Value> = (0..8).map(|i| json!({
        "id":format!("p{i}"),"frame":0,"layer":layer,"bounds":{"x":i,"y":0,"w":1,"h":8}
    })).collect();
    let plan = serde_json::from_value::<Vec<agent_ops::BrushSpec>>(json!(specs)).unwrap();
    let batches: Vec<Value> = (0..8).map(|i| json!({
        "brushId":format!("p{i}"),"ops":[{"op":"floodFill","x":i,"y":0,"color":"#00ff00"}]
    })).collect();
    let LiveAction::Stream(args) = brush_action(json!(batches)) else { panic!() };
    let (_, draft, _) = render_stream_step(stream_cache::Input::Full(Box::new(project)), args,
        Instant::now()+Duration::from_secs(5), None, Some(&plan)).unwrap();
    let tip: Value = serde_json::from_str(draft.tip.as_ref().unwrap()).unwrap();
    assert_eq!(tip["tips"].as_array().unwrap().len(), 8);
    for i in 0..8 {
        assert_eq!(tip["tips"][i]["x"], i);
        assert_eq!(tip["tips"][i]["y"], 7);
    }
    let mut rt = runtime::Runtime::default();
    rt.admit("r", runtime::Admission {
        tab:Some("t".into()),stream:Some("s".into()),operation:Some("op".into()),
        lane:runtime::Lane::Write,endpoint:"stream",bytes:64,signature:1,
    }).unwrap();
    let reply = json!({"action":"append","nextSeq":2,"opCount":8,"brushes":specs});
    rt.complete("r", Ok(&reply));
    assert_eq!(rt.lookup("op")["brushes"], reply["brushes"]);
    assert_eq!(rt.replay("op",1).unwrap()["nextSeq"], 2);
    let tab = LiveTabSummary {
        brush_policy:Some(json!({"limit":8})),
        drawing:Some(serde_json::from_value(json!({
            "mode":"stream","startedAtMs":1,"label":"test","brushes":specs
        })).unwrap()),
        ..Default::default()
    };
    assert_eq!(json!(tab)["drawing"]["brushes"], reply["brushes"]);
    assert_eq!(json!(tab)["brushPolicy"]["limit"], 8);
    assert!(json!(LiveTabSummary::default()).get("brushPolicy").is_none());
}

#[test]
fn brush_rejects_outside_geometry_and_mirrors_without_mutating_base() {
    let base = Arc::new(stream_cache::share(cached_candidate("brush")));
    let layer = &base.manifest.layers[0].id;
    let plan: Vec<agent_ops::BrushSpec> = serde_json::from_value(json!([
        {"id":"A","frame":0,"layer":layer,"bounds":{"x":0,"y":0,"w":4,"h":8}},
        {"id":"B","frame":0,"layer":layer,"bounds":{"x":4,"y":0,"w":4,"h":8}}
    ])).unwrap();
    for op in [
        json!({"op":"drawLine","x0":4,"y0":1,"x1":6,"y1":2,"color":"#ff0000","thickness":2}),
        json!({"op":"drawEllipse","cx":6,"cy":1,"rx":2,"ry":1,"color":"#ff0000"}),
        json!({"op":"drawRect","x":4,"y":0,"w":5,"h":1,"color":"#ff0000"}),
        json!({"op":"clearRect","x":4,"y":0,"w":1,"h":1,"mirrorX":true}),
        json!({"op":"setPixels","pixels":[{"x":-1,"y":0,"color":"#ff0000"}]}),
        json!({"op":"drawGrid","x":7,"rows":["00"]}),
        json!({"op":"floodFill","x":5,"y":3,"color":"#ff0000","mirrorX":true}),
    ] {
        let LiveAction::Stream(args) = brush_action(json!([
            {"brushId":"A","ops":[{"op":"drawRect","x":0,"y":0,"w":1,"h":1,"color":"#ff0000"}]},
            {"brushId":"B","ops":[op]}
        ])) else { panic!() };
        let error = render_stream_step(stream_cache::Input::Raster(base.clone()), args,
            Instant::now()+Duration::from_secs(5), None, Some(&plan)).err().unwrap();
        assert!(error.to_string().starts_with("WRITE_SCOPE:"), "{op}: {error}");
        assert!(base.cel_store.values().all(|pixels| pixels.iter().all(|&v| v == 0)));
    }
}

#[test]
fn compact_stream_miss_keeps_pending_and_full_retry_decodes_the_snapshot() {
    let pending = Mutex::new(HashMap::from([(
        "req-1".to_string(),
        pending_stream_entry(append_action()),
    )]));
    let cache = Mutex::new(stream_cache::StreamCache::default());
    let compact = compact_append("req-1");
    let error = prepare_agent_request(&compact, &pending, &cache).err().unwrap();
    assert!(error.starts_with("STREAM_CACHE_MISS:"), "{error}");
    // The action is still pending for the editor's single full retry.
    assert!(pending.lock().unwrap().get("req-1").unwrap().action.is_some());

    let project = cached_candidate("full-base");
    let header = json!({
        "requestId": "req-1", "tabId": "tab-1", "revision": 0,
        "animate": false, "streamDelta": true
    })
    .to_string();
    let packet = encode_project_packet(&project, Some(&header)).unwrap();
    let prepared = prepare_agent_request(&packet, &pending, &cache).unwrap();
    assert!(matches!(prepared.action, LiveAction::Stream(_)));
    let stream_cache::Input::Raster(base) = prepared.project else { panic!("expected shared base") };
    assert_eq!(base.manifest.name, "full-base");
    assert_eq!(base.cel_store.len(), project.cel_store.len());
    assert!(pending.lock().unwrap().get("req-1").unwrap().action.is_none());
}

#[test]
fn compact_stream_hit_uses_the_confirmed_cache_and_consumes_the_action() {
    let pending = Mutex::new(HashMap::from([(
        "req-2".to_string(),
        pending_stream_entry(append_action()),
    )]));
    let cache = Mutex::new(stream_cache::StreamCache::default());
    cache
        .lock()
        .unwrap()
        .store("tab-1", "s-1", stream_cache::share(cached_candidate("cached-base")).into());
    let prepared = prepare_agent_request(&compact_append("req-2"), &pending, &cache).unwrap();
    assert!(matches!(prepared.action, LiveAction::Stream(_)));
    let stream_cache::Input::Raster(base) = prepared.project else { panic!("expected shared base") };
    assert_eq!(base.manifest.name, "cached-base");
    assert!(Arc::ptr_eq(&base, &cache.lock().unwrap().get("tab-1", "s-1").unwrap()));
    assert_eq!(prepared.snapshot.request_id, "req-2");
    assert!(pending.lock().unwrap().get("req-2").unwrap().action.is_none());
}

#[test]
fn confirmed_stream_cache_advances_only_for_accepted_steps() {
    let pending = Mutex::new(HashMap::new());
    let audit = Mutex::new(AuditRing::new(AGENT_AUDIT_CAPACITY));
    let cache = Mutex::new(stream_cache::StreamCache::default());

    let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), Some("Draw"), 1)), None);
    entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("begin")), None));
    pending.lock().unwrap().insert("req-begin".into(), entry);
    confirm_stream_entry_with_cache(
        &pending,
        &audit,
        Some(&cache),
        "req-begin",
        json!({"ok": true, "action": "begin", "tabId": "tab-1", "streamId": "s-1", "revision": 0}),
    )
    .unwrap();
    assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

    // A rejected append must not promote its candidate; the unconfirmed
    // base stays available for the client's retry.
    let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 1)), None);
    entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("rejected")), None));
    pending.lock().unwrap().insert("req-rejected".into(), entry);
    reject_pending_entry(&pending, &audit, "req-rejected", "DRAFT_SAVE_FAILED: test".into());
    assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

    // A heartbeat confirmation does not replace the accepted base.
    let (entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 0)), None);
    pending.lock().unwrap().insert("req-heartbeat".into(), entry);
    confirm_stream_entry_with_cache(
        &pending,
        &audit,
        Some(&cache),
        "req-heartbeat",
        json!({"ok": true, "action": "heartbeat", "tabId": "tab-1", "streamId": "s-1"}),
    )
    .unwrap();
    assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");

    let (mut entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 1)), None);
    entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("append")), None));
    pending.lock().unwrap().insert("req-append".into(), entry);
    let staged = candidate_for_stage(&pending, "req-append").unwrap();
    assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "begin");
    confirm_stream_entry_with_cache(
        &pending,
        &audit,
        Some(&cache),
        "req-append",
        json!({"ok": true, "action": "append", "tabId": "tab-1", "streamId": "s-1", "revision": 0, "nextSeq": 2}),
    )
    .unwrap();
    assert_eq!(cache.lock().unwrap().get("tab-1", "s-1").unwrap().manifest.name, "append");
    let mut header: Value = serde_json::from_slice(&compact_append("req-next")).unwrap();
    header["seq"] = json!(2);
    let request = serde_json::from_value(header).unwrap();
    let confirmed = cache.lock().unwrap().lookup(&request).unwrap();
    assert!(Arc::ptr_eq(&staged, &confirmed));

    let (entry, _rx) = pending_entry(Some(audit_meta("stream", Some("tab-1"), None, 0)), None);
    pending.lock().unwrap().insert("req-finish".into(), entry);
    confirm_stream_entry_with_cache(
        &pending,
        &audit,
        Some(&cache),
        "req-finish",
        json!({"ok": true, "action": "finish", "tabId": "tab-1", "streamId": "s-1", "revision": 1}),
    )
    .unwrap();
    assert!(cache.lock().unwrap().get("tab-1", "s-1").is_none());
    assert!(pending.lock().unwrap().is_empty());
}

#[test]
fn damaged_delta_retrieves_only_the_pending_candidate_once() {
    let mut entry = pending_stream_entry(append_action());
    entry.action = None;
    let tip = r#"{"cel":"cel-1","x":1,"y":1}"#;
    entry.awaiting_commit = Some(json!({"tabId":"tab-1","revision":5}));
    entry.draft_candidate = Some(stream_cache::DraftCandidate::new(stream_cache::share(cached_candidate("unchanged")), Some(tip.into())));
    let entries = Mutex::new(HashMap::from([("r".to_owned(), entry)]));
    let get = |tab: &str, revision| full_draft_packet(delta::FullCandidateRequest {
        request_id: "r".into(), tab_id: tab.into(), revision,
    }, &entries);
    assert!(get("tab-2", 5).is_err());
    assert!(get("tab-1", 6).is_err());
    let packet = get("tab-1", 5).unwrap();
    let (draft, cursor) = decode_project_packet(&packet).unwrap();
    assert_eq!(draft.manifest.name, "unchanged");
    assert_eq!(cursor.as_deref(), Some(tip));
    assert!(get("tab-1", 5).is_err());
    let mut guard = entries.lock().unwrap();
    let pending = guard.get_mut("r").unwrap();
    assert!(pending.action.is_none());
    let candidate = pending.draft_candidate.as_mut().unwrap();
    assert_eq!(candidate.project.manifest.name, "unchanged");
    candidate.may_fetch_full = true;
    pending.deadline = Instant::now();
    drop(guard);
    assert!(get("tab-1", 5).is_err());
    entries.lock().unwrap().remove("r");
    assert!(get("tab-1", 5).is_err());
}

#[test]
fn large_canvas_stream_step_encode_decode_and_delta_benchmark() {
    let project = agent_ops::create_project(agent_ops::CreateProjectSpec {
        name: "perf".into(),
        width: 512,
        height: 512,
        fps: 8,
        frames: 4,
        palette: Some(vec!["#ff0000".into(), "#00ff00".into(), "#0000ff".into()]),
        layers: Some(vec!["Ink".into(), "Top".into()]),
        export_profiles: Vec::new(),
    })
    .unwrap();
    let full_start = Instant::now();
    let packet = encode_project_packet(&project, Some("{\"requestId\":\"bench\"}")).unwrap();
    let full_encode = full_start.elapsed();
    let decode_start = Instant::now();
    let (decoded, header) = decode_project_packet(&packet).unwrap();
    let decode = decode_start.elapsed();
    assert!(header.is_some());
    let original: crate::schema::CelStore<Vec<u8>> = decoded
        .cel_store
        .iter()
        .map(|(id, bytes)| (id.clone(), bytes.to_vec()))
        .collect();
    let base = decoded.into_owned();
    let ops: Vec<AgentOp> = serde_json::from_value(json!([
        {"op":"drawLine","frame":0,"layer":"layer-1","x0":1,"y0":1,"x1":20,"y1":5,"color":"#ff0000","thickness":2}
    ]))
    .unwrap();
    let mut trace = agent_ops::StrokeTrace::tip_only();
    let (candidate, _) = agent_ops::plan_with_strokes(base, &ops, &mut trace).unwrap();
    let delta_start = Instant::now();
    let delta = delta::encode(&original, &candidate, trace.packet_metadata().as_deref()).unwrap();
    let delta_encode = delta_start.elapsed();
    eprintln!(
        "[agent-perf] 512x512 4 frames x 2 layers: full PXP1 encode {full_encode:?} ({} bytes), Rust decode {decode:?}, PXD1 delta encode {delta_encode:?} ({} bytes)",
        packet.len(),
        delta.len()
    );
    assert!(
        delta.len() * 16 < packet.len(),
        "stream delta should stay far below the full snapshot: {} vs {}",
        delta.len(),
        packet.len()
    );
    assert!(delta.len() < 64 * 1024, "unexpectedly large delta: {}", delta.len());
}
