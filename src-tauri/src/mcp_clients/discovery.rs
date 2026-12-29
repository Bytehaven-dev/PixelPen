//! Installation hints only. Never run a candidate or inspect its configuration.
use std::env;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(super) struct Detected {
    pub(super) codex: bool,
    pub(super) antigravity: bool,
    pub(super) dsh_version: Option<String>,
}

pub(super) fn local_root(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // Do not access UNC servers, device paths, or drive-relative PATH entries.
        matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
            && path.is_absolute()
    }
    #[cfg(not(windows))]
    path.is_absolute()
}

fn root(var: &str) -> Option<PathBuf> {
    env::var_os(var).map(PathBuf::from).filter(|p| local_root(p))
}

impl Detected {
    fn commands(&mut self, dir: &Path) {
        self.check_commands(dir, Path::is_file);
    }

    fn check_commands(&mut self, dir: &Path, is_file: impl Fn(&Path) -> bool) {
        if !local_root(dir) {
            return;
        }
        let exists = |name: &str| {
            #[cfg(windows)]
            {
                ["exe", "cmd", "ps1", "bat"]
                    .iter()
                    .any(|ext| is_file(&dir.join(name).with_extension(ext)))
            }
            #[cfg(not(windows))]
            {
                is_file(&dir.join(name))
            }
        };
        self.codex = self.codex || exists("codex");
        self.antigravity = self.antigravity || exists("agy") || exists("antigravity");
        if self.dsh_version.is_none() && exists("dsh") {
            self.dsh_version = Some(String::new());
        }
    }

    fn applications(&mut self, base: &Path, codex: &[&str], antigravity: &[&str], dsh: &[&str]) {
        let found = |names: &[&str]| names.iter().any(|name| base.join(name).is_file());
        self.codex = self.codex || found(codex);
        self.antigravity = self.antigravity || found(antigravity);
        if self.dsh_version.is_none() && found(dsh) {
            self.dsh_version = Some(String::new());
        }
    }
}

pub(super) fn discover() -> Detected {
    let mut detected = Detected::default();
    #[cfg(windows)]
    windows::installed(&mut detected);
    if let Some(path) = env::var_os("PATH") {
        for dir in env::split_paths(&path) {
            detected.commands(&dir);
        }
    }

    #[cfg(windows)]
    {
        if let Some(home) = root("USERPROFILE") {
            detected.commands(&home.join(".local/bin"));
        }
        if let Some(roaming) = root("APPDATA") {
            detected.commands(&roaming.join("npm"));
        }
        for base in [
            root("LOCALAPPDATA").map(|p| p.join("Programs")),
            root("ProgramFiles"),
            root("ProgramFiles(x86)"),
        ]
        .into_iter()
        .flatten()
        {
            detected.applications(
                &base,
                &["OpenAI/Codex/bin/codex.exe", "Codex/Codex.exe"],
                &[
                    "Antigravity/Antigravity.exe",
                    "Antigravity IDE/Antigravity IDE.exe",
                    "Google/Antigravity/Antigravity.exe",
                ],
                &[
                    "DeepSeek Harness/DeepSeek Harness.exe",
                    "deepseek-harness/DeepSeek Harness.exe",
                ],
            );
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(home) = root("HOME") {
            detected.commands(&home.join(".local/bin"));
            detected.commands(&home.join(".npm-global/bin"));
        }
        for dir in ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"] {
            detected.commands(Path::new(dir));
        }
        #[cfg(target_os = "macos")]
        for base in [
            Some(PathBuf::from("/Applications")),
            root("HOME").map(|p| p.join("Applications")),
        ]
        .into_iter()
        .flatten()
        {
            detected.applications(
                &base,
                &[
                    "Codex.app/Contents/MacOS/Codex",
                    "ChatGPT.app/Contents/Resources/codex",
                ],
                &[
                    "Antigravity.app/Contents/MacOS/Antigravity",
                    "Antigravity.app/Contents/MacOS/Electron",
                    "Antigravity IDE.app/Contents/MacOS/Electron",
                ],
                &["DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"],
            );
        }
        #[cfg(not(target_os = "macos"))]
        detected.applications(
            Path::new("/opt"),
            &["codex/codex"],
            &["antigravity/antigravity", "Antigravity/antigravity"],
            &[
                "DeepSeek Harness/deepseek-harness",
                "deepseek-harness/deepseek-harness",
            ],
        );
    }
    detected
}

#[cfg(windows)]
mod windows {
    use super::*;
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY};

    const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    const APP_PATHS: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths";

    fn codex_package(name: &str) -> bool {
        name.split_once('_')
            .is_some_and(|(id, rest)| id.eq_ignore_ascii_case("OpenAI.Codex") && !rest.is_empty())
    }

    fn version_tag(s: &str) -> bool {
        let core = s.split(['-', '+']).next().unwrap_or_default();
        s.len() <= 64
            && (2..=4).contains(&core.split('.').count())
            && core
                .split('.')
                .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
            && s.ends_with(|c: char| c.is_ascii_alphanumeric())
    }

    fn registration(result: &mut Detected, title: &str, version: impl FnOnce() -> String) {
        let name = title.trim().to_ascii_lowercase();
        let name = name
            .strip_suffix(" (user)")
            .or_else(|| name.strip_suffix(" (system)"))
            .unwrap_or(&name);
        let (name, suffix) = match name.rsplit_once(' ') {
            Some((product, suffix)) if version_tag(suffix) => (product, suffix),
            _ => (name, ""),
        };
        match name {
            "openai codex" | "codex" | "openai.codex" | "codex cli" => result.codex = true,
            "google antigravity"
            | "antigravity"
            | "antigravity ide"
            | "google antigravity ide"
            | "antigravity cli" => result.antigravity = true,
            "deepseek harness" | "deepseek-harness" | "deepseekharness" => {
                let version = version();
                // A desktop may only put its version in DisplayName. Disagreeing
                // registrations must never select a newer configuration format.
                let version = match version.trim() {
                    "" => suffix,
                    v if version_tag(v) && (suffix.is_empty() || suffix.eq_ignore_ascii_case(v)) => v,
                    _ => "",
                };
                match &mut result.dsh_version {
                    None => result.dsh_version = Some(version.to_owned()),
                    Some(old) if old != version => old.clear(),
                    _ => {}
                }
            }
            _ => {}
        }
    }

    pub(super) fn installed(result: &mut Detected) {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        // Current-user registrations only. A provisioned package might belong to another user.
        for path in [
            r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages",
            r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Families",
            r"Software\Classes\ActivatableClasses\Package",
        ] {
            if let Ok(key) = user.open_subkey(path)
                && key.enum_keys().flatten().any(|name| codex_package(&name))
            {
                result.codex = true;
                break;
            }
        }
        let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
        let mut dsh_path = false;
        for (hive, view) in [
            (&user, 0),
            (&machine, KEY_WOW64_64KEY),
            (&machine, KEY_WOW64_32KEY),
        ] {
            if let Ok(paths) = hive.open_subkey_with_flags(APP_PATHS, KEY_READ | view) {
                let has = |name: &str| {
                    paths
                        .open_subkey(name)
                        .ok()
                        .and_then(|key| key.get_value::<String, _>("").ok())
                        .is_some_and(|s| {
                            let path = Path::new(s.trim_matches('"'));
                            local_root(path) && path.is_file()
                        })
                };
                result.codex = result.codex || has("Codex.exe");
                result.antigravity =
                    result.antigravity || has("Antigravity.exe") || has("Antigravity IDE.exe");
                dsh_path = dsh_path || has("DeepSeek Harness.exe");
            }
            let Ok(entries) = hive.open_subkey_with_flags(UNINSTALL, KEY_READ | view) else {
                continue;
            };
            for id in entries.enum_keys().flatten() {
                let Ok(key) = entries.open_subkey(id) else {
                    continue;
                };
                if let Ok(title) = key.get_value::<String, _>("DisplayName") {
                    registration(result, &title, || {
                        key.get_value("DisplayVersion").unwrap_or_default()
                    });
                }
            }
        }
        if dsh_path && result.dsh_version.is_none() {
            result.dsh_version = Some(String::new());
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_exact_product_names_and_local_paths_match() {
            assert!(codex_package("OpenAI.Codex_1.0_x64__publisher"));
            assert!(!codex_package("OpenAI.CodexTool_1.0_x64__publisher"));
            assert!(!codex_package("OpenAI.ChatGPT-Desktop_1.0_x64__publisher"));
            assert!(!local_root(Path::new(r"\\host\share")));
            assert!(!local_root(Path::new("relative")));
            assert!(local_root(Path::new(r"C:\Programs")));
            let mut result = Detected::default();
            for name in ["Codex Helper", "Antigravity Tools", "DeepSeek", "DSH"] {
                registration(&mut result, name, || unreachable!());
            }
            assert!(!result.codex && !result.antigravity && result.dsh_version.is_none());
            for name in ["Codex", "Google Antigravity (User)", "DeepSeek Harness"] {
                registration(&mut result, name, || "0.4.1-alpha.1".into());
            }
            assert!(result.codex && result.antigravity);
            assert_eq!(result.dsh_version.as_deref(), Some("0.4.1-alpha.1"));
            registration(&mut result, "DeepSeek Harness", || "0.2.0".into());
            assert_eq!(result.dsh_version.as_deref(), Some(""));
        }

        #[test]
        fn versioned_display_names_are_recognized_without_guessing_from_the_cli() {
            let mut result = Detected::default();
            for other in [
                "Antigravity 2beta",
                "DeepSeek Harness Preview 0.4.0",
                "Codex 3Tools",
            ] {
                registration(&mut result, other, || unreachable!());
            }
            assert!(!result.codex && !result.antigravity && result.dsh_version.is_none());
            registration(&mut result, "Antigravity 2.43.1", || unreachable!());
            assert!(result.antigravity);
            registration(&mut result, "DeepSeek Harness 0.4.0-rc.2", String::new);
            assert_eq!(result.dsh_version.as_deref(), Some("0.4.0-rc.2"));
            registration(&mut result, "DeepSeek Harness 0.4.0-rc.2", || "0.4.0-rc.2".into());
            assert_eq!(result.dsh_version.as_deref(), Some("0.4.0-rc.2"));
            registration(&mut result, "DeepSeek Harness 0.4.0-rc.2", || "0.4.0".into());
            assert_eq!(result.dsh_version.as_deref(), Some(""));
        }

        #[test]
        fn path_candidates_are_probed_without_running_them() {
            let mut result = Detected::default();
            for path in [r"\\host\share", "C:relative", ""] {
                result.check_commands(Path::new(path), |_| unreachable!());
            }
            let dir = Path::new(r"C:\mock bin");
            let commands = ["codex.ps1", "agy.exe", "dsh.cmd"].map(|file| dir.join(file));
            result.check_commands(dir, |file| commands.iter().any(|candidate| candidate == file));
            assert!(result.codex && result.antigravity);
            assert_eq!(result.dsh_version.as_deref(), Some(""));

            let mut desktop = Detected::default();
            registration(&mut desktop, "DeepSeek Harness 0.4.0", || "0.4.0".into());
            desktop.check_commands(dir, |_| true);
            assert_eq!(desktop.dsh_version.as_deref(), Some("0.4.0"));
        }
    }
}
