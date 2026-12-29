#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

mod agent_errors;
mod agent_ops;
mod agent_preview;
mod art_guide;
mod atlas;
mod blend;
mod cli;
mod diagnostics;
mod exporters;
#[cfg(target_os = "macos")]
mod finder_files;
mod importers;
mod lint;
mod live_bridge;
mod live_fx;
mod macro_runner;
mod material3d;
mod mcp;
mod mcp_clients;
mod project_io;
mod recovery;
mod restore_points;
mod schema;
mod settings;
mod style_pipeline;
mod sync;
mod updater;
mod window_frame;
mod workspace_scan;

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

#[cfg(target_os = "macos")]
fn macos_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};

    // The predefined Quit item calls NSApplication.terminate: directly. Send
    // Cmd+Q through the same CloseRequested guard as the window's close button.
    let menu = Menu::default(app)?;
    let title = PredefinedMenuItem::quit(app, None)?.text()?;
    if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
        for (index, item) in application.items()?.iter().enumerate() {
            let MenuItemKind::Predefined(native) = item else {
                continue;
            };
            if native.text()? != title {
                continue;
            }
            let quit = MenuItem::new(app, title, true, Some("CmdOrCtrl+Q"))?;
            let id = quit.id().clone();
            application.remove(native)?;
            application.insert(&quit, index)?;
            app.on_menu_event(move |app, event| {
                if event.id() == &id
                    && let Some(window) = app.get_webview_window("main")
                    && window.close().is_err()
                {
                    diagnostics::record("desktop.quit.failed");
                }
            });
            return Ok(menu);
        }
    }
    diagnostics::record("desktop.quit.itemMissing");
    Ok(menu)
}

fn main() -> std::process::ExitCode {
    diagnostics::install();
    project_io::error::set_diagnostic_sink(diagnostics::record);
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.iter().any(|arg| arg == "--mcp") {
        let status = mcp::run_stdio();
        std::process::exit(status);
    }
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

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(finder_files::Pending::default())
        .menu(macos_menu);
    let app = builder
        .setup(|app| {
            window_frame::setup(app);
            app.manage(live_bridge::WriteClients::default());
            app.manage(mcp_clients::ClientRegistry::default());
            app.manage(live_bridge::LiveBridge::start(app.handle().clone()));
            app.manage(recovery::AgentStages::default());
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(diagnostics::guarded_handler(tauri::generate_handler![
            project_io::launch_path,
            #[cfg(target_os = "macos")]
            finder_files::take_finder_files,
            project_io::example_project,
            project_io::open_project_file,
            project_io::inspect_project_target,
            project_io::save_project_file,
            project_io::import_sprite_sheet,
            recovery::save_recovery_snapshot,
            recovery::resolve_agent_snapshot,
            recovery::list_recovery_snapshots,
            recovery::load_recovery_snapshot,
            recovery::clear_recovery_snapshot,
            restore_points::create_restore_point,
            restore_points::list_restore_points,
            restore_points::load_restore_point,
            restore_points::rename_restore_point,
            restore_points::delete_restore_point,
            settings::load_settings,
            settings::save_settings,
            settings::reveal_project_file,
            importers::import_aseprite,
            importers::import_gif,
            importers::import_smart_sheet,
            importers::read_binary_file,
            workspace_scan::scan_workspace,
            workspace_scan::list_workspace_projects,
            workspace_scan::recent_project_thumbnail,
            lint::validate_workspace,
            sync::batch_sync_workspace,
            macro_runner::preview_folder_macro,
            macro_runner::run_folder_macro_file,
            macro_runner::run_macro,
            macro_runner::save_macro_file,
            sync::preview_export_profile,
            sync::publish_export_profile,
            sync::run_export_profile,
            sync::sync_all_profiles,
            updater::update_install_info,
            updater::open_releases_page,
            window_frame::set_snap_overlay_rect,
            live_bridge::update_live_session_state,
            live_bridge::watch_open_paths,
            live_bridge::mark_self_saved_path,
            live_bridge::check_agent_write,
            live_bridge::complete_agent_op_request,
            live_bridge::complete_agent_compare_request,
            live_bridge::confirm_agent_op_request,
            live_bridge::confirm_agent_stream,
            live_bridge::stage_agent_draft,
            live_bridge::reject_agent_op_request,
            live_bridge::agent_connect_info,
            mcp_clients::discover_mcp_clients,
            mcp_clients::change_mcp_client,
            mcp_clients::begin_mcp_check,
            live_bridge::agent_audit_log,
            live_bridge::agent_phase,
            live_bridge::agent_diagnostics,
            live_bridge::agent_operation_status,
            live_bridge::export_agent_diagnostics,
            live_bridge::agent_drawing_demo,
            live_bridge::export_skill_file,
            art_guide::export_skill_archive,
            exporters::bmfont::preview_bmfont_output,
            exporters::bmfont::export_bmfont_packet,
            material3d::material_3d_package,
            material3d::save_material_glb,
            style_pipeline::preview_style_pipeline,
            style_pipeline::run_style_pipeline
        ]))
        .build(tauri::generate_context!());
    let Ok(app) = app else {
        diagnostics::record("desktop.start.failed");
        return std::process::ExitCode::FAILURE;
    };
    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            finder_files::enqueue(_app, urls);
        }
    });
    std::process::ExitCode::SUCCESS
}
