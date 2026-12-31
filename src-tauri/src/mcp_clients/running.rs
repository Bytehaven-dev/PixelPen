//! A client can keep its old stdio child long after its config has been updated.
//! This is a hint for the connection hub, never proof of which process made a call.
use super::{Client, ClientInfo};
use std::{
    io::Read,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

// Use only Windows' local provider, scoped to this desktop session. Never send
// command lines, paths, user names or process IDs to the webview. A generic
// node.exe (or dsh.exe with an unknown profile) isn't enough to attribute a row.
const QUERY: &str = r#"
$ErrorActionPreference = 'Stop'
$sid = [Diagnostics.Process]::GetCurrentProcess().SessionId
$filter = "Name='pixelpen.exe' AND SessionId=$sid"
$children = Get-CimInstance Win32_Process -Filter $filter -Property CommandLine,ParentProcessId,CreationDate,ExecutablePath -OperationTimeoutSec 1
foreach ($p in $children) {
    if ($p.CommandLine -notmatch '^(?:"[^"]+"|[^\s"]+)\s+(?:"--mcp"|--mcp)\s*$' -or $p.ExecutablePath -notmatch '^[a-z]:\\') { continue }
    try {
        $owner = Get-Process -Id $p.ParentProcessId
        if ($owner.SessionId -ne $sid -or $owner.StartTime -gt $p.CreationDate) { continue }
        $family = switch ($owner.ProcessName) {
            'codex' { 'codex' }
            'Antigravity' { 'antigravity' }
            'Antigravity IDE' { 'antigravity' }
            'agy' { 'antigravity' }
            'DeepSeek Harness' { 'dshDesktop' }
        }
        if (!$family) { continue }
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($p.ExecutablePath)
        if ($info.ProductName -eq 'PixelPen' -and $info.ProductVersion -match '^\d+\.\d+\.\d+$') {
            "$family $($info.ProductVersion)"
        }
    } catch { continue }
}
"#;

fn scan() -> Option<String> {
    let powershell = std::path::PathBuf::from(std::env::var_os("SystemRoot")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    if !super::discovery::local_root(&powershell) {
        return None;
    }
    let mut child = Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-Command", QUERY])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                // Only our short-lived query helper belongs to us.
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut text = String::new();
    child
        .stdout
        .take()?
        .take(4096)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

fn release(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let version = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    parts.next().is_none().then_some(version)
}

pub(super) fn older_clients(report: &str, desktop: &str) -> Vec<Client> {
    let Some(current) = release(desktop) else {
        return Vec::new();
    };
    report
        .lines()
        .filter_map(|line| {
            let (family, version) = line.split_once(' ')?;
            if release(version)? >= current {
                return None;
            }
            match family {
                "codex" => Some(Client::Codex),
                "antigravity" => Some(Client::Antigravity),
                "dshDesktop" => Some(Client::DshDesktop),
                _ => None,
            }
        })
        .collect()
}

pub(super) fn annotate(rows: &mut [ClientInfo]) {
    if cfg!(debug_assertions) && std::env::var_os("PIXELPEN_APP_DATA_DIR").is_some() {
        return;
    }
    if let Some(report) = scan() {
        for client in older_clients(&report, env!("CARGO_PKG_VERSION")) {
            if let Some(row) = rows.iter_mut().find(|r| r.client == client) {
                row.stale_process_count += 1;
            }
        }
    }
}
