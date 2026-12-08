#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod atlas;
mod blend;
mod cli;
mod exporters;
mod importers;
mod lint;
mod live_fx;
mod macro_runner;
mod project_io;
mod recovery;
mod schema;
mod settings;
mod sync;
mod updater;
mod workspace_scan;

#[cfg(target_os = "windows")]
fn style_caption(app: &tauri::App) {
    use tauri::Manager;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
    };

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(handle) = window.hwnd() else {
        return;
    };
    let dark_mode = 1u32;
    let caption_color = 0x0025_1d17u32;
    let text_color = 0x00ea_eee8u32;
    for (attribute, value) in [
        (DWMWA_USE_IMMERSIVE_DARK_MODE, dark_mode),
        (DWMWA_CAPTION_COLOR, caption_color),
        (DWMWA_TEXT_COLOR, text_color),
    ] {
        // DWM reads the value during the call. Older systems keep the native fallback.
        unsafe {
            DwmSetWindowAttribute(
                handle.0,
                attribute as u32,
                std::ptr::from_ref(&value).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
}

#[cfg(all(target_os = "windows", not(debug_assertions)))]
fn attach_cli_console() {
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn AttachConsole(process_id: u32) -> i32;
        fn GetStdHandle(kind: u32) -> HANDLE;
        fn SetStdHandle(kind: u32, handle: HANDLE) -> i32;
    }

    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;

    let valid = |handle: HANDLE| !handle.is_null() && handle != INVALID_HANDLE_VALUE;
    // The GUI executable keeps its Windows subsystem. Preserve any inherited
    // pipes or redirections when attaching to an interactive parent's console.
    unsafe {
        let stdout = GetStdHandle(STD_OUTPUT_HANDLE);
        let stderr = GetStdHandle(STD_ERROR_HANDLE);
        if (!valid(stdout) || !valid(stderr)) && AttachConsole(ATTACH_PARENT_PROCESS) != 0 {
            if valid(stdout) {
                SetStdHandle(STD_OUTPUT_HANDLE, stdout);
            }
            if valid(stderr) {
                SetStdHandle(STD_ERROR_HANDLE, stderr);
            }
        }
    }
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.iter().any(|arg| arg == "--cli") {
        #[cfg(all(target_os = "windows", not(debug_assertions)))]
        attach_cli_console();

        let status = cli::run(
            args,
            &mut std::io::stdout().lock(),
            &mut std::io::stderr().lock(),
        );
        std::process::exit(status);
    }

    tauri::Builder::default()
        .setup(|_app| {
            #[cfg(target_os = "windows")]
            style_caption(_app);
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            project_io::launch_path,
            project_io::example_project,
            project_io::open_project_file,
            project_io::save_project_file,
            project_io::import_sprite_sheet,
            recovery::save_recovery_snapshot,
            recovery::list_recovery_snapshots,
            recovery::load_recovery_snapshot,
            recovery::clear_recovery_snapshot,
            settings::load_settings,
            settings::save_settings,
            importers::import_aseprite,
            importers::import_gif,
            importers::import_smart_sheet,
            importers::read_binary_file,
            workspace_scan::scan_workspace,
            sync::batch_sync_workspace,
            macro_runner::run_macro,
            sync::run_export_profile,
            sync::sync_all_profiles,
            updater::update_install_info,
            updater::open_releases_page
        ])
        .run(tauri::generate_context!())
        .expect("PixelPen could not start");
}
