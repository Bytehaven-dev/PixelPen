//! Verify our own stdio server without issuing a tool call to the live canvas.
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const PROTOCOL: &str = "2025-06-18";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_REPLY_BYTES: u64 = 512 * 1024;

fn exchange(mut input: impl Write, output: impl Read) -> Option<()> {
    let mut reader = BufReader::new(output.take(MAX_REPLY_BYTES));
    let mut reply = |id: u64| {
        let mut line = Vec::new();
        reader.read_until(b'\n', &mut line).ok()?;
        if !line.ends_with(b"\n") {
            return None;
        }
        let mut msg: Value = serde_json::from_slice(&line).ok()?;
        if msg["jsonrpc"] != "2.0" || msg["id"] != id || msg.get("error").is_some() {
            return None;
        }
        Some(msg.get_mut("result")?.take())
    };
    let init = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": PROTOCOL, "capabilities": {},
                    "clientInfo": { "name": "pixelpen-self-check", "version": VERSION } }
    });
    writeln!(input, "{init}").ok()?;
    input.flush().ok()?;
    let hello = reply(1)?;
    if hello["protocolVersion"] != PROTOCOL
        || hello["serverInfo"]["name"] != "pixelpen"
        || hello["serverInfo"]["version"] != VERSION
    {
        return None;
    }
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    )
    .ok()?;
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})
    )
    .ok()?;
    input.flush().ok()?;
    let list = reply(2)?;
    let tools = list["tools"].as_array()?;
    ["pixelpen_live_status", "pixelpen_live_create", "pixelpen_live_open", "pixelpen_live_stream", "pixelpen_art_guide"]
        .iter()
        .all(|name| tools.iter().any(|tool| tool["name"] == *name))
        .then_some(())
}

#[test]
fn live_create_and_art_guide_are_discovered_without_calling_tools() {
    let init = json!({"jsonrpc":"2.0","id":1,"result":{
        "protocolVersion":PROTOCOL,"serverInfo":{"name":"pixelpen","version":VERSION}
    }});
    let mut tools = vec![json!({"name":"pixelpen_live_status"}), json!({"name":"pixelpen_live_open"}),
        json!({"name":"pixelpen_live_stream"})];
    for next in [None, Some("pixelpen_live_create"), Some("pixelpen_art_guide")] {
        if let Some(name) = next {
            tools.push(json!({"name":name}));
        }
        let list = json!({"jsonrpc":"2.0","id":2,"result":{"tools":tools}});
        let mut input = Vec::new();
        assert_eq!(exchange(&mut input, format!("{init}\n{list}\n").as_bytes()).is_some(), next == Some("pixelpen_art_guide"));
        let requests = String::from_utf8(input).unwrap();
        assert!(requests.contains("tools/list"));
        assert!(!requests.contains("tools/call"));
    }
}

pub(super) fn check() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let deadline = Instant::now() + Duration::from_secs(5);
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
    let mut task = child
        .stdin
        .take()
        .zip(child.stdout.take())
        .and_then(|(tx, rx)| thread::Builder::new().spawn(move || exchange(tx, rx)).ok());
    let mut exchanged = None;
    if task.is_some() {
        while Instant::now() < deadline {
            if exchanged.is_none()
                && task.as_ref().is_some_and(thread::JoinHandle::is_finished)
            {
                let ok = task.take().and_then(|t| t.join().ok().flatten()).is_some();
                exchanged = Some(ok);
                if !ok {
                    // Exchange already failed; do not wait out the remaining deadline.
                    break;
                }
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    if let Some(handle) = task.take() {
                        exchanged = Some(handle.join().ok().flatten().is_some());
                    }
                    return status.success() && exchanged == Some(true);
                }
                Err(_) => break,
                _ => thread::sleep(Duration::from_millis(10)),
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    if let Some(handle) = task {
        let _ = handle.join();
    }
    false
}
