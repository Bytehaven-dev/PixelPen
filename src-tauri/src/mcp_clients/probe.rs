//! Verify our own stdio server without issuing a tool call to the live canvas.
use crate::mcp::{MODERN_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSION};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_REPLY_BYTES: u64 = 512 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Protocol {
    Modern,
    Legacy,
}

fn is_pixelpen(info: &Value) -> bool {
    info["name"] == "pixelpen" && info["version"] == VERSION
}

fn exchange(protocol: Protocol, mut input: impl Write, output: impl Read) -> Option<()> {
    let mut send = |message: Value| {
        writeln!(input, "{message}").ok()?;
        input.flush().ok()
    };
    let mut reader = BufReader::new(output.take(MAX_REPLY_BYTES));
    let mut reply = |id: u64| {
        let mut line = Vec::new();
        reader.read_until(b'\n', &mut line).ok()?;
        if !line.ends_with(b"\n") {
            return None;
        }
        let mut msg: Value = serde_json::from_slice(&line).ok()?;
        if msg["jsonrpc"] != "2.0"
            || msg["id"] != id
            || msg.get("error").is_some()
            || msg.get("method").is_some()
        {
            return None;
        }
        let result = msg.get_mut("result")?.take();
        // Check our own server's modern envelope on both responses. A legacy
        // tools/list reply alone would otherwise look like a working upgrade.
        if protocol == Protocol::Modern
            && (result["resultType"] != "complete"
                || !is_pixelpen(&result["_meta"]["io.modelcontextprotocol/serverInfo"]))
        {
            return None;
        }
        Some(result)
    };
    let client = json!({"name":"pixelpen-self-check", "version":VERSION});
    let (method, params) = match protocol {
        Protocol::Modern => (
            "server/discover",
            json!({"_meta":{
                "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": client
            }}),
        ),
        Protocol::Legacy => (
            "initialize",
            json!({
                "protocolVersion": SUPPORTED_PROTOCOL_VERSION, "capabilities": {}, "clientInfo": client
            }),
        ),
    };
    send(json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params}))?;
    let hello = reply(1)?;
    if !hello["capabilities"]["tools"].is_object() {
        return None;
    }
    let list_params = match protocol {
        Protocol::Modern => {
            let versions = hello["supportedVersions"].as_array()?;
            if !versions.iter().any(|v| v == MODERN_PROTOCOL_VERSION) {
                return None;
            }
            params
        }
        Protocol::Legacy => {
            if hello["protocolVersion"] != SUPPORTED_PROTOCOL_VERSION
                || !is_pixelpen(&hello["serverInfo"])
            {
                return None;
            }
            send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
            json!({})
        }
    };
    send(json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":list_params}))?;
    let list = reply(2)?;
    let tools = list["tools"].as_array()?;
    [
        "pixelpen_live_status",
        "pixelpen_live_create",
        "pixelpen_live_open",
        "pixelpen_live_stream",
        "pixelpen_art_guide",
    ]
    .iter()
    .all(|name| tools.iter().any(|tool| tool["name"] == *name))
    .then_some(())
}

pub(super) fn check() -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    // Both protocols must work. Never initialize a process used for discovery.
    check_protocol(&exe, Protocol::Modern, deadline)
        && check_protocol(&exe, Protocol::Legacy, deadline)
}

fn check_protocol(exe: &Path, protocol: Protocol, deadline: Instant) -> bool {
    if Instant::now() >= deadline {
        return false;
    }
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let Ok(mut child) = cmd
        .arg("--mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };

    // Keep blocking pipe I/O off the thread that owns the deadline and child.
    // Returning from exchange closes stdin, allowing normal stdio shutdown.
    let task = child
        .stdin
        .take()
        .zip(child.stdout.take())
        .and_then(|(tx, rx)| {
            thread::Builder::new()
                .spawn(move || exchange(protocol, tx, rx))
                .ok()
        });
    let mut status = None;
    if task.is_some() {
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(exit)) => {
                    status = Some(exit);
                    break;
                }
                Err(_) => break,
                Ok(None) => thread::sleep(
                    deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(10)),
                ),
            }
        }
    }
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let exchanged = task
        .and_then(|handle| handle.join().ok().flatten())
        .is_some();
    exchanged && status.is_some_and(|exit| exit.success()) && Instant::now() < deadline
}

// Use the same read-only handlers as --mcp for the expected transcript, so
// both the probe's requests and the server's actual catalog are checked.
#[cfg(test)]
fn transcript(protocol: Protocol) -> (Vec<Value>, [Value; 2]) {
    let client = json!({"name":"pixelpen-self-check","version":VERSION});
    let requests = match protocol {
        Protocol::Modern => {
            let params = json!({"_meta":{
                "io.modelcontextprotocol/protocolVersion":"2026-07-28",
                "io.modelcontextprotocol/clientCapabilities":{},
                "io.modelcontextprotocol/clientInfo":client
            }});
            vec![
                json!({"jsonrpc":"2.0","id":1,"method":"server/discover","params":params}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":params}),
            ]
        }
        Protocol::Legacy => vec![
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":client
            }}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
        ],
    };
    let replies = requests
        .iter()
        .filter_map(crate::mcp::handle_jsonrpc_message)
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    (requests, replies)
}

#[test]
fn live_create_and_art_guide_are_discovered_without_calling_tools() {
    for protocol in [Protocol::Modern, Protocol::Legacy] {
        let (expected, [hello, list]) = transcript(protocol);
        let mut input = Vec::new();
        let output = format!("{hello}\n{list}\n");
        assert_eq!(exchange(protocol, &mut input, output.as_bytes()), Some(()));
        assert!(input.ends_with(b"\n"));
        let sent: Vec<Value> = String::from_utf8(input)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(sent, expected);

        for missing in [
            "pixelpen_live_status",
            "pixelpen_live_create",
            "pixelpen_live_open",
            "pixelpen_live_stream",
            "pixelpen_art_guide",
        ] {
            let mut incomplete = list.clone();
            incomplete["result"]["tools"]
                .as_array_mut()
                .unwrap()
                .retain(|t| t["name"] != missing);
            let output = format!("{hello}\n{incomplete}\n");
            assert_eq!(
                exchange(protocol, Vec::new(), output.as_bytes()),
                None,
                "{protocol:?} {missing}"
            );
        }
    }
}

#[test]
fn invalid_discovery_or_initialization_stops_before_listing_tools() {
    for protocol in [Protocol::Modern, Protocol::Legacy] {
        let (expected, [hello, list]) = transcript(protocol);
        let reject = |bad: Value| {
            let output = format!("{bad}\n{list}\n");
            let mut input = Vec::new();
            assert_eq!(exchange(protocol, &mut input, output.as_bytes()), None);
            assert_eq!(
                String::from_utf8(input).unwrap(),
                format!("{}\n", expected[0])
            );
        };
        let mut no_tools = hello.clone();
        no_tools["result"]["capabilities"] = json!({});
        reject(no_tools);
        let mut wrong_protocol = hello.clone();
        let mut wrong_server = hello;
        match protocol {
            Protocol::Modern => {
                wrong_protocol["result"]["supportedVersions"] = json!(["2025-11-25"]);
                wrong_server["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"] =
                    json!("other");
            }
            Protocol::Legacy => {
                wrong_protocol["result"]["protocolVersion"] = json!("2025-06-18");
                wrong_server["result"]["serverInfo"]["version"] = json!("0.0.0");
            }
        }
        reject(wrong_protocol);
        reject(wrong_server);
        reject(
            json!({"jsonrpc":"2.0","id":1,"error":{"code":-32022,"message":"Unsupported protocol version"}}),
        );
    }
}

#[test]
fn modern_list_requires_a_complete_matching_bounded_response() {
    let (_, [hello, list]) = transcript(Protocol::Modern);
    let reject = |reply: &str| {
        let output = format!("{hello}\n{reply}");
        assert_eq!(
            exchange(Protocol::Modern, Vec::new(), output.as_bytes()),
            None
        );
    };
    let (_, [_, legacy]) = transcript(Protocol::Legacy);
    reject(&format!("{legacy}\n"));
    let mut bad = list.clone();
    bad["result"]["resultType"] = json!("input_required");
    reject(&format!("{bad}\n"));
    bad = list.clone();
    bad["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["version"] = json!("0.0.0");
    reject(&format!("{bad}\n"));
    bad = list.clone();
    bad["id"] = json!("2");
    reject(&format!("{bad}\n"));
    reject(&list.to_string());
    // Each reply fits individually, but together they exceed the process budget.
    let framed = format!("{list}\n");
    let padding = " ".repeat(MAX_REPLY_BYTES as usize - framed.len());
    reject(&format!("{padding}{framed}"));
}
