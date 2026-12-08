use std::{
    env,
    path::Path,
    process::Command,
};

use serde::Serialize;
use tauri::AppHandle;

pub(crate) const RELEASES_URL: &str = "https://github.com/Bytehaven-dev/PixelPen/releases/latest";
const ALLOWED_RELEASES_PREFIX: &str = "https://github.com/Bytehaven-dev/PixelPen/releases";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum InstallKind {
    Nsis,
    Portable,
    Dev,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallInfo {
    pub current_version: String,
    pub install_kind: InstallKind,
    pub can_self_update: bool,
    pub releases_url: String,
}

fn detect_install_kind(exe_dir: Option<&Path>, is_debug: bool) -> InstallKind {
    if is_debug {
        return InstallKind::Dev;
    }
    if exe_dir.is_some_and(|dir| dir.join("uninstall.exe").is_file()) {
        InstallKind::Nsis
    } else {
        InstallKind::Portable
    }
}

fn validate_release_url(url: Option<&str>) -> Result<String, String> {
    let target = match url.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => value,
        None => RELEASES_URL,
    };
    if !target.starts_with(ALLOWED_RELEASES_PREFIX) {
        return Err("仅允许打开 PixelPen 官方 GitHub Releases 页面。".into());
    }
    if !target.is_ascii()
        || target.chars().any(|ch| {
            ch.is_ascii_control()
                || ch.is_ascii_whitespace()
                || matches!(ch, '"' | '\'' | '<' | '>' | '\\' | '`' | '|' | '&' | ';' | '$')
        })
    {
        return Err("发布页链接包含无效字符。".into());
    }
    Ok(target.to_owned())
}

#[tauri::command]
pub(crate) fn update_install_info(app: AppHandle) -> InstallInfo {
    let exe_path = env::current_exe().ok();
    let exe_dir = exe_path.as_deref().and_then(Path::parent);
    let install_kind = detect_install_kind(exe_dir, cfg!(debug_assertions));
    InstallInfo {
        current_version: app.package_info().version.to_string(),
        install_kind,
        can_self_update: install_kind == InstallKind::Nsis,
        releases_url: RELEASES_URL.to_owned(),
    }
}

#[tauri::command]
pub(crate) fn open_releases_page(url: Option<String>) -> Result<(), String> {
    let target = validate_release_url(url.as_deref())?;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut command = Command::new("rundll32.exe");
        command.args(["url.dll,FileProtocolHandler", &target]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut command = Command::new("open");
        command.arg(&target);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut command = Command::new("xdg-open");
        command.arg(&target);
        command
    };
    cmd.spawn()
        .map_err(|error| format!("无法打开浏览器访问发布页面：{error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn install_kind_distinguishes_dev_nsis_and_portable() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(detect_install_kind(Some(dir.path()), true), InstallKind::Dev);
        assert_eq!(
            detect_install_kind(Some(dir.path()), false),
            InstallKind::Portable
        );
        fs::write(dir.path().join("uninstall.exe"), b"nsis").unwrap();
        assert_eq!(
            detect_install_kind(Some(dir.path()), false),
            InstallKind::Nsis
        );
        assert_eq!(detect_install_kind(Some(dir.path()), true), InstallKind::Dev);
        assert_eq!(detect_install_kind(None, false), InstallKind::Portable);
    }

    #[test]
    fn release_url_validation_allows_only_official_releases() {
        assert_eq!(validate_release_url(None).unwrap(), RELEASES_URL);
        assert_eq!(validate_release_url(Some("   ")).unwrap(), RELEASES_URL);
        assert_eq!(
            validate_release_url(Some(
                "https://github.com/Bytehaven-dev/PixelPen/releases/tag/v1.1.0"
            ))
            .unwrap(),
            "https://github.com/Bytehaven-dev/PixelPen/releases/tag/v1.1.0"
        );
        for rejected in [
            "https://example.com/releases",
            "http://github.com/Bytehaven-dev/PixelPen/releases",
            "https://github.com/Bytehaven-dev/PixelPen/releases/latest&calc.exe",
            "https://github.com/Bytehaven-dev/PixelPen/releases/latest \"foo\"",
        ] {
            assert!(validate_release_url(Some(rejected)).is_err(), "{rejected}");
        }
    }
}
