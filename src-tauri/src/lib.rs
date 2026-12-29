mod app;
mod blocking;
mod files;
mod git;
#[cfg(test)]
mod ipc_contract;
mod lang;
mod terminal;
mod text_stats;
mod workspace;

use serde::Serialize;
use tauri::{Emitter, Manager};

/// Menu item ids that are forwarded to the renderer as a "lume://menu" event.
///
/// "quit" is handled natively in on_menu_event instead: it runs the window
/// close flow, not a renderer command. Keep this list in step with the custom
/// items app::menu builds; app::menu::tests checks every id is either here or
/// "quit", because a missing entry silently drops the item's click/accelerator.
pub(crate) const MENU_EMIT_IDS: &[&str] = &[
    "open-file",
    "open-workspace-file",
    "open-folder",
    "open-folder-as-workspace",
    "refresh",
    "save",
    "save-all",
    "reopen-closed-tab",
    "toggle-sidebar",
    "toggle-outline",
    "toggle-terminal",
    "go-back",
    "go-forward",
    "shortcuts",
    "undo",
    "redo",
    "find",
    "zoom-in",
    "zoom-out",
    "zoom-reset",
    "cli-install",
    "cli-uninstall",
];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    platform: String,
    arch: String,
}

#[tauri::command]
fn set_app_language(app: tauri::AppHandle, language: String) -> Result<(), String> {
    // Windows has no native menu bar (the renderer draws the title bar), so
    // there is nothing to rebuild; remembering the language keeps localized
    // command errors right.
    #[cfg(target_os = "windows")]
    {
        let _ = &app;
        app::menu::remember_language(&language);
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let menu = app::menu::build(&app, &language).map_err(|error| error.to_string())?;
        app.set_menu(menu).map_err(|error| error.to_string())?;
        #[cfg(target_os = "macos")]
        app::menu::remove_system_edit_items();
        Ok(())
    }
}

/// Perform the macOS titlebar double-click action on the key window.
///
/// Tauri's toggleMaximize is a no-op for our Overlay titlebar, while AppKit's
/// performZoom is the same native action as Window -> Zoom.
#[tauri::command]
fn macos_titlebar_double_click(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut action = "zoom".to_string();
        if let Ok(output) = std::process::Command::new("defaults")
            .args(["read", "-g", "AppleActionOnDoubleClick"])
            .output()
        {
            let value = String::from_utf8_lossy(&output.stdout)
                .trim()
                .to_lowercase();
            if value == "none" {
                return Ok(());
            }
            if value == "minimize" {
                action = "minimize".to_string();
            }
        }
        app.run_on_main_thread(move || {
            use objc2::MainThreadMarker;
            use objc2_app_kit::NSApplication;
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let application = NSApplication::sharedApplication(mtm);
            let window = application.keyWindow().or_else(|| application.mainWindow());
            let Some(window) = window else { return };
            if action == "minimize" {
                window.performMiniaturize(None);
            } else {
                window.performZoom(None);
            }
        })
        .map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

/// Grant read-only access to one dependency/stdlib file outside the workspace.
/// The scope is narrowed to the canonical file itself; no parent directory.
#[tauri::command]
fn fs_grant_read(path: String) -> Result<(), String> {
    let canonical = dunce::canonicalize(path.trim()).map_err(|error| error.to_string())?;
    if !canonical.is_file() {
        return Err("Not a file".into());
    }
    crate::files::scope::grant_read(&canonical);
    Ok(())
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
    }
}

pub fn run() {
    // Windows launches a second process for every Explorer association and
    // `lume <path>`; the plugin forwards its arguments to the running window
    // instead. Registered first so the second process exits before it builds a
    // window. macOS keeps its own behavior: the OS routes opens through
    // `RunEvent::Opened` and the same bundle is not launched twice, so the
    // plugin stays off there.
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    #[cfg(target_os = "windows")]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            app::open_request::handle_second_instance(app, &argv, &cwd);
        }));
    }
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        // Reached only through app::updater's commands (no updater:* permission).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "quit" {
                app::menu::request_quit(app);
                return;
            }
            if MENU_EMIT_IDS.contains(&id) {
                let _ = app.emit("lume://menu", id);
            }
        })
        // Finder drops: remember the dropped paths so the explorer (and the
        // Markdown asset import) may copy exactly those sources into a workspace.
        .on_window_event(|_window, event| {
            if let tauri::WindowEvent::DragDrop(drag) = event {
                files::clipboard::track_native_drag(drag);
            }
        })
        .on_webview_event(|_webview, event| {
            if let tauri::WebviewEvent::DragDrop(drag) = event {
                files::clipboard::track_native_drag(drag);
            }
        })
        // A (re)loading page is not listening for open requests yet; they
        // queue until it calls open_requests_ready.
        .on_page_load(|_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                app::open_request::page_loading();
            }
        })
        .setup(|app| {
            // Live PTY sessions; the reader threads remove themselves when a shell exits.
            app.manage(terminal::TerminalState::default());
            // Read-only filesystem watchers, one per opened workspace.
            app.manage(files::watcher::WatchState::default());
            // The update the status bar offers, and its bytes once downloaded.
            app.manage(app::updater::UpdateState::default());
            // Go cross-references: per-workspace checker sessions, kept in
            // step with the watcher's change events.
            let xref_state = lang::go::xref::app_state();
            lang::go::xref::listen_fs_changes(app.handle(), xref_state.clone());
            app.manage(xref_state);
            // Localized menu; rebuilt by set_app_language when the UI language
            // changes. Windows draws its own title bar, so it has no native
            // menu bar at all: every menu command also lives in the command
            // palette (src/features/command/commands.ts).
            #[cfg(not(target_os = "windows"))]
            {
                let menu = app::menu::build(app.handle(), "zh")?;
                app.set_menu(menu)?;
                #[cfg(target_os = "macos")]
                app::menu::remove_system_edit_items();
            }
            #[cfg(target_os = "windows")]
            app::menu::remember_language("zh");
            // Dock/AppleScript quits run the same close flow as the Quit item.
            #[cfg(target_os = "macos")]
            app::menu::install_terminate_hook(app.handle());
            // Persisted read grants for files dropped from outside the workspaces.
            files::outside::init(app);
            // Windows: paths passed on this cold launch (Explorer association,
            // `lume <path>`). They queue until the renderer reports ready.
            app::open_request::handle_launch_args(app.handle());
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("lume", |_ctx, request, responder| {
            files::protocol::handle_async(request, responder)
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            macos_titlebar_double_click,
            set_app_language,
            app::cli_install::cli_install,
            app::cli_install::cli_uninstall,
            app::state::state_load,
            app::state::state_save,
            app::updater::update_check,
            app::updater::update_download,
            app::updater::update_cancel,
            app::updater::update_install,
            app::updater::update_restart,
            app::updater::update_location,
            workspace::workspace_open,
            workspace::workspace_close,
            workspace::workspace_read_spec,
            workspace::workspace_create_spec,
            workspace::workspace_update_spec,
            files::watcher::fs_watch_start,
            files::watcher::fs_watch_configure,
            files::watcher::fs_watch_stop,
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            terminal::terminal_foreground,
            files::fs_list_dir,
            fs_grant_read,
            files::fs_read_file,
            files::fs_read_binary,
            files::archive::zip_list,
            files::archive::zip_read_entry,
            files::fs_file_index,
            files::fs_write,
            files::fs_stat,
            files::fs_copy,
            files::fs_create,
            files::fs_rename,
            files::fs_delete_to_trash,
            files::clipboard::os_clipboard_read,
            files::clipboard::os_clipboard_peek,
            files::clipboard::os_clipboard_copy_file,
            files::clipboard::os_clipboard_save_image,
            files::clipboard::os_clipboard_write_files,
            files::clipboard::os_clipboard_change_count,
            files::clipboard::os_drop_describe,
            files::outside::fs_grant_read_dir,
            files::outside::fs_outside_retain,
            app::open_request::open_requests_ready,
            files::assets::md_asset_write,
            files::assets::md_asset_import,
            files::assets::md_asset_remove,
            files::assets::md_asset_pick,
            lang::go::go_definition,
            lang::go::go_hover,
            lang::go::go_implementations,
            lang::go::go_references,
            lang::go::go_outline,
            lang::go::go_xref_close,
            lang::python::py_definition,
            lang::python::py_hover,
            lang::python::py_outline,
            lang::ts::ts_definition,
            lang::ts::ts_hover,
            lang::ts::ts_outline,
            lang::ts::ts_prime,
            lang::ts::ts_release,
            lang::java::java_definition,
            lang::java::java_hover,
            lang::java::java_outline,
            lang::java::java_prime,
            lang::java::java_release,
            files::search::search_text,
            files::fs_diff_stats,
            git::git_info,
            git::git_status,
            git::git_status_and_info,
            git::git_head_text,
            git::git_log,
            git::git_commit_detail,
            git::git_worktree_diff,
            git::git_worktree_hunks,
            git::git_apply_hunk,
            git::git_commit_diff,
            git::git_diff_range,
            git::git_diff_range_file,
            git::git_file_history,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_amend,
            git::git_sync,
            git::git_branches,
            git::git_checkout,
            git::git_blame,
            git::git_file_at,
            git::git_line_before,
        ])
        .build(tauri::generate_context!())
        .expect("error while building lume");

    app.run(|handle, event| {
        // Finder "Open With", `open -a`, the lume command: queued until the
        // renderer is ready on a cold launch, delivered at once afterwards.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = &event {
            app::open_request::handle_opened(handle, urls);
        }
        // Stop every watcher thread before the process tears down, and give
        // the last saved state the full flush that per-save fsyncs skip.
        if let tauri::RunEvent::Exit = event {
            handle.state::<files::watcher::WatchState>().stop_all();
            app::state::flush_on_exit(handle);
        }
    });
}
