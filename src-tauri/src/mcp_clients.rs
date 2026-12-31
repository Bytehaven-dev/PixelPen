//! Only the desktop UI may install the current PixelPen as a local stdio server.
//! The webview supplies a client id and an opaque revision, never paths or commands.
mod antigravity;
mod codex;
mod discovery;
mod dsh;
mod probe;
#[cfg(windows)]
mod running;
mod storage;
#[cfg(test)]
mod tests;
mod verification;

pub(crate) use verification::{Observation, known_family};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, hash_map::RandomState},
    hash::BuildHasher,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{Emitter, Manager, State};

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Client {
    Codex,
    Antigravity,
    DshDesktop,
    DshWeb,
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Entry {
    Missing,
    Ready,
    Outdated,
    Disabled,
    Conflict,
    Invalid,
    Unsupported,
    Inaccessible,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Failure {
    Changed,
    Access,
    UnsafeFile,
    Blocked,
    Unavailable,
    ProbeFailed,
    Unverified,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Configure,
    Undo,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientInfo {
    client: Client,
    installed: bool,
    has_config: bool,
    config_path: String,
    previous_command: Option<String>,
    entry: Entry,
    revision: String,
    can_configure: bool,
    can_undo: bool,
    receipt: Option<verification::Receipt>,
    last_seen: Option<Observation>,
    #[cfg(windows)]
    stale_process_count: usize,
}

fn classify(command: &str, exe: &str) -> Entry {
    let clean = |s: &str| {
        if cfg!(windows) {
            s.replace('\\', "/").to_ascii_lowercase()
        } else {
            s.to_owned()
        }
    };
    let cmd = clean(command);
    if cmd == clean(exe) {
        Entry::Ready
    } else if Path::new(&cmd).is_absolute()
        && cmd
            .rsplit('/')
            .next()
            .is_some_and(|n| n.eq_ignore_ascii_case("pixelpen.exe") || n.eq_ignore_ascii_case("pixelpen"))
        && !cmd.chars().any(char::is_control)
    {
        Entry::Outdated
    } else {
        Entry::Conflict
    }
}

pub(super) fn refers_to_pixelpen_exe(path: &str, exe: &str) -> bool {
    let file = path
        .trim()
        .trim_matches(['"', '\''])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    path == exe || file.eq_ignore_ascii_case("pixelpen") || file.eq_ignore_ascii_case("pixelpen.exe")
}

// A standard stdio command must not compete with a different launcher or HTTP settings.
fn alternate_launch_field(key: &str) -> bool {
    matches!(
        key.trim().replace(['-', '_'], "").to_ascii_lowercase().as_str(),
        "url"
            | "serverurl"
            | "httpurl"
            | "sseurl"
            | "headers"
            | "oauth"
            | "authprovider"
            | "httpheadershelper"
            | "httpheaders"
            | "envhttpheaders"
            | "bearertokenenvvar"
            | "arguments"
            | "argv"
            | "commandargs"
            | "commandline"
            | "executable"
    )
}

struct Target {
    client: Client,
    path: PathBuf,
    installed: bool,
    ambiguous: bool,
}

impl Target {
    fn inspect_with_previous(&self, original: &str, exe: &str) -> (Entry, Option<String>) {
        if self.ambiguous {
            return (Entry::Unsupported, None);
        }
        let text = original.strip_prefix('\u{feff}').unwrap_or(original);
        match self.client {
            Client::Codex => codex::inspect_with_previous(text, exe),
            Client::Antigravity => antigravity::inspect_with_previous(text, exe),
            Client::DshDesktop | Client::DshWeb => dsh::inspect_with_previous(text, exe),
        }
    }

    fn inspect(&self, original: &str, exe: &str) -> Entry {
        self.inspect_with_previous(original, exe).0
    }

    fn updated(&self, original: &str, exe: &str) -> Result<String, Failure> {
        let (bom, text) = match original.strip_prefix('\u{feff}') {
            Some(text) => ("\u{feff}", text),
            None => ("", original),
        };
        let next = match self.client {
            Client::Codex => codex::set(text, exe),
            Client::Antigravity => antigravity::set(text, exe),
            Client::DshDesktop | Client::DshWeb => dsh::set(text, exe),
        }
        .ok_or(Failure::Blocked)?;
        let result = format!("{bom}{next}");
        if self.inspect(&result, exe) != Entry::Ready {
            return Err(Failure::Blocked);
        }
        Ok(result)
    }
}

fn targets(
    home: &Path,
    codex_home: PathBuf,
    dsh_home: PathBuf,
    detected: discovery::Detected,
    exe: &str,
) -> Vec<Target> {
    let current = home.join(".gemini/config/mcp_config.json");
    let legacy = home.join(".gemini/antigravity/mcp_config.json");
    let mut items = vec![
        Target {
            client: Client::Codex,
            installed: detected.codex,
            ambiguous: !discovery::local_root(&codex_home),
            path: codex_home.join("config.toml"),
        },
        Target {
            client: Client::Antigravity,
            installed: detected.antigravity,
            ambiguous: !discovery::local_root(home) || legacy.try_exists().unwrap_or(true),
            path: current,
        },
    ];
    // Profile-specific rows require a host shipping MCP Manager. Do not assume
    // support from the mere presence of the CLI, or shadow a global definition.
    let manager = matches!(
        detected.dsh_version.as_deref(),
        Some("0.3.0-rc.1" | "0.4.0-rc.1" | "0.4.0-rc.2")
    );
    let safe = manager
        && discovery::local_root(&dsh_home)
        && match storage::read(&dsh_home.join("cordis.patch.yml")) {
            Ok(None) => true,
            Ok(Some(file)) => dsh::inspect(file.text.trim_start_matches('\u{feff}'), exe) == Entry::Missing,
            Err(_) => false,
        };
    for (client, profile) in [(Client::DshDesktop, "desktop"), (Client::DshWeb, "web")] {
        let dir = dsh_home.join("profiles").join(profile);
        let initialized = discovery::local_root(&dir) && dir.is_dir();
        if client == Client::DshWeb && !initialized {
            continue;
        }
        items.push(Target {
            client,
            path: dir.join("cordis.patch.yml"),
            installed: detected.dsh_version.is_some(),
            ambiguous: !safe || !initialized,
        });
    }
    items
}

fn directories() -> Result<(PathBuf, PathBuf, PathBuf), Failure> {
    // An isolated development profile must not change the developer's real clients.
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("PIXELPEN_APP_DATA_DIR").filter(|v| !v.is_empty()) {
        let home = PathBuf::from(dir).join("client-home");
        if !home.is_absolute() {
            return Err(Failure::Unavailable);
        }
        return Ok((home.clone(), home.join(".codex"), home.join(".dsh")));
    }
    let home = std::env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or(Failure::Unavailable)?;
    let codex = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let dsh = std::env::var_os("DSH_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".dsh"));
    Ok((home, codex, dsh))
}

fn locate() -> Result<(String, Vec<Target>), Failure> {
    let (home, codex, dsh) = directories()?;
    let exe = std::env::current_exe().map_err(|_| Failure::Unavailable)?;
    let exe = exe
        .to_str()
        .ok_or(Failure::Unavailable)?
        .replace(std::path::MAIN_SEPARATOR, "/");
    let targets = targets(&home, codex, dsh, discovery::discover(), &exe);
    Ok((exe, targets))
}

// Keep only the inverse edit in process memory. No copy of unrelated client settings
// is persisted. A revision covers the exact original bytes, including BOM and comments.
struct Undo {
    revision: String,
    inverse: Option<(std::ops::Range<usize>, String)>,
}

impl Undo {
    fn new(revision: String, before: Option<&str>, after: &str) -> Self {
        let inverse = before.map(|before| {
            let mut left = before
                .bytes()
                .zip(after.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(left) {
                left -= 1;
            }
            let mut right = before[left..]
                .bytes()
                .rev()
                .zip(after[left..].bytes().rev())
                .take_while(|(a, b)| a == b)
                .count();
            while !before.is_char_boundary(before.len() - right)
                || !after.is_char_boundary(after.len() - right)
            {
                right -= 1;
            }
            (
                left..after.len() - right,
                before[left..before.len() - right].to_string(),
            )
        });
        Self { revision, inverse }
    }

    fn restore(&self, current: &str) -> Option<String> {
        self.inverse.as_ref().map(|(range, prior)| {
            let mut restored = current.to_string();
            restored.replace_range(range.clone(), prior);
            restored
        })
    }
}

#[derive(Default)]
struct Registry {
    revisions: RandomState,
    undo: HashMap<Client, Undo>,
}

impl Registry {
    fn revision(&self, target: &Target, data: Option<&storage::Snapshot>) -> String {
        format!(
            "{:016x}",
            self.revisions
                .hash_one((target.client, &target.path, target.ambiguous, data))
        )
    }

    fn info_from_read(
        &self,
        target: &Target,
        exe: &str,
        input: Result<Option<storage::Snapshot>, Failure>,
    ) -> ClientInfo {
        let has_config = matches!(input, Ok(Some(_)));
        let (entry, previous_command) = match input.as_ref() {
            Ok(file) => target.inspect_with_previous(file.as_ref().map_or("", |s| &s.text), exe),
            Err(Failure::UnsafeFile) => (Entry::Unsupported, None),
            Err(_) => (Entry::Inaccessible, None),
        };
        let input = input.ok().flatten();
        let revision = self.revision(target, input.as_ref());
        let can_undo = has_config
            && self
                .undo
                .get(&target.client)
                .is_some_and(|item| item.revision == revision);
        let can_configure = matches!(entry, Entry::Missing | Entry::Outdated)
            && (target.installed || has_config)
            && is_stable_exe(exe);
        ClientInfo {
            client: target.client,
            installed: target.installed,
            has_config,
            config_path: target.path.to_string_lossy().into_owned(),
            previous_command,
            entry,
            revision,
            can_configure,
            can_undo,
            receipt: None,
            last_seen: None,
            #[cfg(windows)]
            stale_process_count: 0,
        }
    }

    #[cfg(test)]
    fn info(&self, target: &Target, exe: &str) -> ClientInfo {
        let input = read_target(target);
        self.info_from_read(target, exe, input)
    }

    fn change(
        &mut self,
        target: &Target,
        exe: &str,
        revision: &str,
        action: Action,
    ) -> Result<Option<storage::Snapshot>, Failure> {
        if !discovery::local_root(&target.path) || target.ambiguous {
            return Err(Failure::Blocked);
        }
        let input = storage::read(&target.path)?;
        let before = input.as_ref().map(|s| s.text.as_str());
        if self.revision(target, input.as_ref()) != revision {
            return Err(Failure::Changed);
        }
        let original = before.unwrap_or_default();
        match action {
            Action::Configure => {
                if !is_stable_exe(exe) || (!target.installed && before.is_none()) {
                    return Err(Failure::Blocked);
                }
                match target.inspect(original, exe) {
                    Entry::Ready => return Ok(input),
                    Entry::Missing | Entry::Outdated => {}
                    _ => return Err(Failure::Blocked),
                }
                let after = target.updated(original, exe)?;
                let published = storage::publish(&target.path, input.as_ref(), Some(&after))?;
                let revision = self.revision(target, published.as_ref());
                self.undo
                    .insert(target.client, Undo::new(revision, before, &after));
                Ok(published)
            }
            Action::Undo => {
                let previous = self
                    .undo
                    .get(&target.client)
                    .filter(|s| s.revision == revision && before.is_some())
                    .ok_or(Failure::Changed)?;
                let published = storage::publish(
                    &target.path,
                    input.as_ref(),
                    previous.restore(original).as_deref(),
                )?;
                self.undo.remove(&target.client);
                Ok(published)
            }
        }
    }
}

fn read_target(target: &Target) -> Result<Option<storage::Snapshot>, Failure> {
    if discovery::local_root(&target.path) {
        storage::read(&target.path)
    } else {
        Err(Failure::UnsafeFile)
    }
}

fn is_stable_exe(exe: &str) -> bool {
    let temp = std::env::temp_dir();
    // Windows may return the same temporary or build directory with different casing.
    #[cfg(windows)]
    let (exe, temp) = (&exe.to_ascii_lowercase(), temp.as_os_str().to_ascii_lowercase());
    let path = Path::new(exe);
    discovery::local_root(path)
        && path.file_name().and_then(|p| p.to_str()).is_some_and(|name| {
            name.eq_ignore_ascii_case("pixelpen.exe") || name.eq_ignore_ascii_case("pixelpen")
        })
        && !exe.chars().any(char::is_control)
        && !path.starts_with(temp)
        && !exe.contains("/src-tauri/target/")
        && !exe.split('/').any(|p| p.eq_ignore_ascii_case("test-results"))
}

#[derive(Default, Clone)]
pub(crate) struct ClientRegistry {
    registry: Arc<Mutex<Registry>>,
    checks: Arc<Mutex<verification::Checks>>,
    probing: Arc<Mutex<()>>,
}

type Catalog = Result<Vec<ClientInfo>, Failure>;

fn lock_registry<'a, T>(
    mutex: &'a Mutex<T>,
    context: &'static str,
) -> Result<std::sync::MutexGuard<'a, T>, Failure> {
    mutex.lock().map_err(|_| {
        crate::diagnostics::record(context);
        Failure::Unavailable
    })
}

async fn run(state: &ClientRegistry, change: Option<(Client, String, Action)>) -> Catalog {
    let shared = state.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (exe, targets) = locate()?;
        let changed = if let Some((id, revision, action)) = change {
            let mut registry = lock_registry(&shared.registry, "mcp_clients.registry.lock")?;
            let target = targets
                .iter()
                .find(|t| t.client == id)
                .ok_or(Failure::Unavailable)?;
            let snapshot = registry.change(target, &exe, &revision, action)?;
            drop(registry);
            lock_registry(&shared.checks, "mcp_clients.checks.lock")?.clear(id);
            Some((id, snapshot))
        } else {
            None
        };
        // Perform read-only disk reads outside the registry mutex so concurrent
        // discovery/checks are never blocked on filesystem I/O.
        let mut changed_snap = changed;
        let reads: Vec<Result<Option<storage::Snapshot>, Failure>> = targets
            .iter()
            .map(|t| {
                if let Some((id, _)) = &changed_snap
                    && *id == t.client
                    && let Some((_, snapshot)) = changed_snap.take()
                {
                    return Ok(snapshot);
                }
                read_target(t)
            })
            .collect();
        let registry = lock_registry(&shared.registry, "mcp_clients.registry.lock")?;
        let mut rows = targets
            .iter()
            .zip(reads)
            .map(|(t, input)| registry.info_from_read(t, &exe, input))
            .collect::<Vec<_>>();
        drop(registry);
        #[cfg(windows)]
        running::annotate(&mut rows);
        let mut checks = lock_registry(&shared.checks, "mcp_clients.checks.lock")?;
        checks.annotate(&mut rows);
        Ok(rows)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

#[tauri::command]
pub(crate) async fn discover_mcp_clients(state: State<'_, ClientRegistry>) -> Catalog {
    run(&state, None).await
}

#[tauri::command]
pub(crate) async fn change_mcp_client(
    state: State<'_, ClientRegistry>,
    client: Client,
    revision: String,
    action: Action,
) -> Catalog {
    run(&state, Some((client, revision, action))).await
}

#[tauri::command]
pub(crate) async fn begin_mcp_check(
    state: State<'_, ClientRegistry>,
    client: Client,
    revision: String,
) -> Result<String, Failure> {
    let shared = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = shared.probing.try_lock().map_err(|_| Failure::Unavailable)?;
        if !probe::check() {
            return Err(Failure::ProbeFailed);
        }
        let (exe, targets) = locate()?;
        let target = targets
            .iter()
            .find(|t| t.client == client)
            .ok_or(Failure::Changed)?;
        let input = read_target(target);
        let current = {
            let registry = lock_registry(&shared.registry, "mcp_clients.registry.lock")?;
            registry.info_from_read(target, &exe, input)
        };
        if current.entry != Entry::Ready || current.revision != revision {
            return Err(Failure::Changed);
        }
        let mut checks = lock_registry(&shared.checks, "mcp_clients.checks.lock")?;
        Ok(checks.start(client, revision))
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

fn update_checks(app: &tauri::AppHandle, update: impl FnOnce(&mut verification::Checks) -> bool) {
    let Some(state) = app.try_state::<ClientRegistry>() else {
        return;
    };
    let changed = match lock_registry(&state.checks, "mcp_clients.checks.lock") {
        Ok(mut checks) => update(&mut checks),
        Err(_) => return,
    };
    if changed {
        let _ = app.emit("pixelpen://mcp-client-check", ());
    }
}

pub(crate) fn observe(
    app: &tauri::AppHandle,
    family: &'static str,
    observation: Observation,
    verification: Option<uuid::Uuid>,
) {
    update_checks(app, |checks| checks.observe(family, observation, verification));
}

pub(crate) fn expire_checks(app: &tauri::AppHandle) {
    update_checks(app, verification::Checks::expire);
}
