use std::{
    env,
    path::Path,
    process::Command,
    sync::OnceLock,
};

use serde::Serialize;
use tauri::AppHandle;

use crate::project_io::run_file;

pub(crate) const RELEASES_URL: &str = "https://github.com/Bytehaven-dev/PixelPen/releases/latest";
const ALLOWED_RELEASES_PREFIX: &str = "https://github.com/Bytehaven-dev/PixelPen/releases";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum InstallKind {
    Nsis,
    AppBundle,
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

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn detect_windows_install_kind(exe_dir: Option<&Path>, is_debug: bool) -> InstallKind {
    if is_debug {
        return InstallKind::Dev;
    }
    if exe_dir.is_some_and(|dir| dir.join("uninstall.exe").is_file()) {
        InstallKind::Nsis
    } else {
        InstallKind::Portable
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn detect_macos_install_kind(exe_path: Option<&Path>, is_debug: bool) -> InstallKind {
    if is_debug {
        return InstallKind::Dev;
    }
    if exe_path.is_some_and(is_macos_app_bundle) {
        InstallKind::AppBundle
    } else {
        InstallKind::Portable
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_macos_app_bundle(exe_path: &Path) -> bool {
    let Some(macos_dir) = exe_path.parent() else {
        return false;
    };
    let Some(contents_dir) = macos_dir.parent() else {
        return false;
    };
    let Some(app_dir) = contents_dir.parent() else {
        return false;
    };
    macos_dir.file_name().is_some_and(|name| name == "MacOS")
        && contents_dir
            .file_name()
            .is_some_and(|name| name == "Contents")
        && app_dir
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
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
    static INSTALL_KIND: OnceLock<InstallKind> = OnceLock::new();
    let install_kind = *INSTALL_KIND.get_or_init(|| {
        let exe_path = env::current_exe().ok();
        #[cfg(target_os = "macos")]
        {
            detect_macos_install_kind(exe_path.as_deref(), cfg!(debug_assertions))
        }
        #[cfg(target_os = "windows")]
        {
            detect_windows_install_kind(
                exe_path.as_deref().and_then(Path::parent),
                cfg!(debug_assertions),
            )
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = exe_path;
            if cfg!(debug_assertions) {
                InstallKind::Dev
            } else {
                InstallKind::Portable
            }
        }
    });

    InstallInfo {
        current_version: app.package_info().version.to_string(),
        install_kind,
        can_self_update: matches!(install_kind, InstallKind::Nsis | InstallKind::AppBundle),
        releases_url: RELEASES_URL.to_owned(),
    }
}

#[tauri::command]
pub(crate) async fn open_releases_page(url: Option<String>) -> Result<(), String> {
    let target = validate_release_url(url.as_deref())?;
    run_file(move || {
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
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn windows_install_kind_distinguishes_dev_nsis_and_portable() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            detect_windows_install_kind(Some(dir.path()), true),
            InstallKind::Dev
        );
        assert_eq!(
            detect_windows_install_kind(Some(dir.path()), false),
            InstallKind::Portable
        );
        fs::write(dir.path().join("uninstall.exe"), b"nsis").unwrap();
        assert_eq!(
            detect_windows_install_kind(Some(dir.path()), false),
            InstallKind::Nsis
        );
        assert_eq!(
            detect_windows_install_kind(Some(dir.path()), true),
            InstallKind::Dev
        );
        assert_eq!(
            detect_windows_install_kind(None, false),
            InstallKind::Portable
        );
    }

    #[test]
    fn macos_install_kind_distinguishes_dev_app_bundle_and_portable() {
        let app_exe = Path::new("/Applications/PixelPen.app/Contents/MacOS/pixelpen");
        let standalone = Path::new("/usr/local/bin/pixelpen");
        assert_eq!(
            detect_macos_install_kind(Some(app_exe), true),
            InstallKind::Dev
        );
        assert_eq!(
            detect_macos_install_kind(Some(app_exe), false),
            InstallKind::AppBundle
        );
        assert_eq!(
            detect_macos_install_kind(Some(standalone), false),
            InstallKind::Portable
        );
        assert_eq!(detect_macos_install_kind(None, false), InstallKind::Portable);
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
