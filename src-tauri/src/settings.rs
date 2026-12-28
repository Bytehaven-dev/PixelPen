use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
    project_io::{atomic_write, run_file, FileResult},
    schema::MAX_SIDE,
};

pub const MAX_RECENT_FILES: usize = 15;
const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;
const APP_DATA_DIR_ENV: &str = "PIXELPEN_APP_DATA_DIR";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Locale {
    #[default]
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemeChecker {
    Light,
    Dark,
    #[default]
    Slate,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemeMode {
    #[default]
    Dark,
    Light,
    System,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ControlBarPosition {
    Top,
    #[default]
    Bottom,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RightClickAction {
    #[default]
    Bg,
    Eraser,
    Picker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFile {
    pub path: String,
    pub opened_at_ms: u64,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DefaultCanvas {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

impl Default for DefaultCanvas {
    fn default() -> Self {
        Self {
            width: 32,
            height: 32,
            fps: 8,
        }
    }
}

fn enabled_by_default() -> bool {
    true
}

fn default_last_tool() -> String {
    "pencil".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub locale: Locale,
    pub recent_files: Vec<RecentFile>,
    #[serde(default = "default_last_tool")]
    pub last_tool: String,
    /// Zero disables periodic snapshots.
    pub recovery_interval_sec: u32,
    pub custom_keymap: BTreeMap<String, String>,
    pub default_canvas: DefaultCanvas,
    pub theme_checker: ThemeChecker,
    #[serde(default)]
    pub theme_mode: ThemeMode,
    #[serde(default)]
    pub control_bar_position: ControlBarPosition,
    #[serde(default)]
    pub right_click_action: RightClickAction,
    #[serde(default = "enabled_by_default")]
    pub fast_startup: bool,
    #[serde(default = "enabled_by_default")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub onboarding_completed: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            locale: Locale::default(),
            recent_files: Vec::new(),
            last_tool: default_last_tool(),
            recovery_interval_sec: 30,
            custom_keymap: BTreeMap::new(),
            default_canvas: DefaultCanvas::default(),
            theme_checker: ThemeChecker::default(),
            theme_mode: ThemeMode::default(),
            control_bar_position: ControlBarPosition::default(),
            right_click_action: RightClickAction::default(),
            fast_startup: true,
            auto_check_updates: true,
            onboarding_completed: false,
        }
    }
}

impl Settings {
    fn valid_canvas(&self) -> bool {
        let canvas = self.default_canvas;
        (1..=MAX_SIDE).contains(&canvas.width)
            && (1..=MAX_SIDE).contains(&canvas.height)
            && canvas.fps > 0
    }
}

/// Optional process-local root for settings and recovery snapshots.
pub(crate) fn app_data_dir_override() -> Result<Option<PathBuf>, String> {
    parse_app_data_dir(env::var_os(APP_DATA_DIR_ENV))
}

fn parse_app_data_dir(value: Option<OsString>) -> Result<Option<PathBuf>, String> {
    let path = value.map(PathBuf::from);
    if path.as_ref().is_some_and(|path| !path.is_absolute()) {
        return Err(format!("{APP_DATA_DIR_ENV} 必须是绝对目录。"));
    }
    Ok(path)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(directory) = app_data_dir_override()? {
        return Ok(directory.join("settings.json"));
    }
    let local_data = match env::var_os("LOCALAPPDATA").filter(|path| !path.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => app
            .path()
            .local_data_dir()
            .map_err(|error| error.to_string())?,
    };
    Ok(local_data.join("PixelPen").join("settings.json"))
}

fn read(path: &Path) -> FileResult<Settings> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Settings::default()),
        Err(error) => return Err(format!("无法读取 PixelPen 设置文件：{error}").into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        return Err("PixelPen 设置文件过大。".into());
    }
    let mut settings: Settings = serde_json::from_slice(&bytes)
        .map_err(|error| format!("PixelPen 设置文件格式无效：{error}"))?;
    if !settings.valid_canvas() {
        return Err("默认画布宽高须在 1 到 1024 像素之间，帧率须大于 0。".into());
    }
    settings.recent_files.truncate(MAX_RECENT_FILES);
    Ok(settings)
}

fn write(path: &Path, mut settings: Settings, expected: &Settings) -> FileResult<Option<Settings>> {
    if !settings.valid_canvas() {
        return Err("默认画布宽高须在 1 到 1024 像素之间，帧率须大于 0。".into());
    }
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent)?;
    }
    // Atomic replacement changes the settings file's identity. Keep the lock on a stable
    // sibling across the comparison and rename, including when settings.json is absent.
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))?;
    lock.lock()?;
    let current = read(path)?;
    if &current != expected {
        return Ok(Some(current));
    }
    settings.recent_files.truncate(MAX_RECENT_FILES);
    let bytes = serde_json::to_vec_pretty(&settings)?;
    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        return Err("PixelPen 设置文件过大。".into());
    }
    atomic_write(path, |file| {
        file.write_all(&bytes)?;
        Ok(())
    })?;
    Ok(None)
}

/// Match the native launch surface to the saved preference before showing the WebView.
/// The normal settings load still reports I/O errors to the editor.
pub(crate) fn startup_theme(app: &AppHandle) -> ThemeMode {
    settings_path(app)
        .ok()
        .and_then(|path| read(&path).ok())
        .map(|settings| settings.theme_mode)
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn reveal_project_file(path: PathBuf) -> Result<(), String> {
    run_file(move || {
        use std::process::Command;
        if !path.is_absolute() || !path.is_file() {
            return Err("PIXELPEN_FILE_MISSING".into());
        }
        #[cfg(target_os = "windows")]
        Command::new("explorer.exe").arg("/select,").arg(&path).spawn()?;
        #[cfg(target_os = "macos")]
        Command::new("open").arg("-R").arg(&path).spawn()?;
        #[cfg(all(unix, not(target_os = "macos")))]
        Command::new("xdg-open").arg(path.parent().ok_or("No parent directory")?).spawn()?;
        Ok(())
    }).await
}

#[tauri::command]
pub(crate) async fn load_settings(app: AppHandle) -> Result<Settings, String> {
    let path = settings_path(&app)?;
    run_file(move || read(&path)).await
}

#[tauri::command]
pub(crate) async fn save_settings(
    app: AppHandle,
    settings: Settings,
    expected: Settings,
) -> Result<Option<Settings>, String> {
    let path = settings_path(&app)?;
    run_file(move || write(&path, settings, &expected)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_data_override_never_falls_back_for_an_invalid_path() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("隔离数据");
        assert_eq!(parse_app_data_dir(None).unwrap(), None);
        assert_eq!(
            parse_app_data_dir(Some(directory.clone().into_os_string())).unwrap(),
            Some(directory)
        );
        for path in ["", "relative/app-data"] {
            assert!(parse_app_data_dir(Some(path.into()))
                .unwrap_err()
                .contains(APP_DATA_DIR_ENV));
        }
    }

    #[test]
    fn settings_write_is_atomic_and_caps_recent_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("PixelPen").join("settings.json");
        let mut settings = Settings {
            locale: Locale::EnUs,
            last_tool: "line".into(),
            theme_checker: ThemeChecker::Dark,
            theme_mode: ThemeMode::Light,
            control_bar_position: ControlBarPosition::Right,
            right_click_action: RightClickAction::Eraser,
            recovery_interval_sec: 0,
            fast_startup: false,
            auto_check_updates: false,
            onboarding_completed: true,
            default_canvas: DefaultCanvas {
                width: 64,
                height: 128,
                fps: 12,
            },
            custom_keymap: BTreeMap::from([("undo".into(), "Ctrl+Z".into())]),
            recent_files: (0..20)
                .map(|index| RecentFile {
                    path: format!("E:/角色/{index}.pxp"),
                    opened_at_ms: 20 - index,
                    pinned: index == 0,
                })
                .collect(),
        };
        assert_eq!(write(&path, settings.clone(), &Settings::default()).unwrap(), None);
        settings.recent_files.truncate(15);
        assert_eq!(read(&path).unwrap(), settings);
        let old_bytes = fs::read(&path).unwrap();
        let invalid = Settings {
            default_canvas: DefaultCanvas {
                width: 1025,
                ..settings.default_canvas
            },
            ..settings.clone()
        };
        assert!(write(&path, invalid, &settings).is_err());
        assert_eq!(fs::read(&path).unwrap(), old_bytes);

        // A stale window gets the exact state to merge against, without touching the file.
        let stale = Settings::default();
        assert_eq!(write(&path, stale.clone(), &stale).unwrap(), Some(settings.clone()));
        assert_eq!(fs::read(&path).unwrap(), old_bytes);
        let previous = settings.clone();
        settings.locale = Locale::ZhCn;
        assert_eq!(write(&path, settings.clone(), &previous).unwrap(), None);
        assert_eq!(read(&path).unwrap(), settings);
        assert!(path.with_extension("lock").is_file());
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 2);
    }

    #[test]
    fn only_missing_settings_use_defaults_and_invalid_files_are_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(read(&path).unwrap(), Settings::default());
        for contents in [
            r#"{"locale":"en-US"#,
            r#"{"locale":"xx-XX"}"#,
            r#"{"defaultCanvas":{"width":0}}"#,
            r#"{"locale":"en-US","defaultCanvas":{"width":1025},"customKeymap":{"undo":"Ctrl+Y"}}"#,
            r#"{"defaultCanvas":{"height":1025}}"#,
            r#"{"defaultCanvas":{"fps":0}}"#,
            r#"{"onboardingCompleted":"false"}"#,
        ] {
            atomic_write(&path, |file| {
                file.write_all(contents.as_bytes())?;
                Ok(())
            })
            .unwrap();
            assert!(read(&path).is_err());
            let dismissed = Settings {
                onboarding_completed: true,
                ..Settings::default()
            };
            assert!(write(&path, dismissed, &Settings::default()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        }

        let oversized = vec![b' '; MAX_SETTINGS_BYTES as usize + 1];
        fs::write(&path, &oversized).unwrap();
        assert!(read(&path).is_err());
        assert!(write(&path, Settings::default(), &Settings::default()).is_err());
        assert_eq!(fs::read(&path).unwrap(), oversized);

        // Legacy settings without autoCheckUpdates default to enabled.
        atomic_write(&path, |file| {
            file.write_all(br#"{"locale":"en-US","themeChecker":"dark"}"#)?;
            Ok(())
        })
        .unwrap();
        let legacy = read(&path).unwrap();
        assert_eq!(legacy.locale, Locale::EnUs);
        assert_eq!(legacy.theme_checker, ThemeChecker::Dark);
        assert_eq!(legacy.theme_mode, ThemeMode::Dark);
        assert_eq!(legacy.control_bar_position, ControlBarPosition::Bottom);
        assert_eq!(legacy.right_click_action, RightClickAction::Bg);
        assert!(legacy.fast_startup);
        assert!(legacy.auto_check_updates);
        assert!(!legacy.onboarding_completed);
    }
}
