mod fsx;
mod git;
mod menu;
mod protocol;
mod scope;
mod search;
mod state;
mod terminal;
mod watcher;
mod workspace;

use serde::Serialize;
use tauri::{Emitter, Manager};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    platform: String,
    arch: String,
}

#[tauri::command]
fn set_app_language(app: tauri::AppHandle, language: String) -> Result<(), String> {
    let menu = menu::build(&app, &language).map_err(|error| error.to_string())?;
    app.set_menu(menu).map_err(|error| error.to_string())?;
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if matches!(
                id,
                "open-file"
                    | "open-workspace-file"
                    | "open-folder"
                    | "refresh"
                    | "save"
                    | "save-all"
                    | "toggle-sidebar"
                    | "toggle-outline"
                    | "shortcuts"
            ) {
                let _ = app.emit("lume://menu", id);
            }
        })
        .setup(|app| {
            // Live PTY sessions; the reader threads remove themselves when a shell exits.
            app.manage(terminal::TerminalState::default());
            // Read-only filesystem watchers, one per opened workspace.
            app.manage(watcher::WatchState::default());
            // Localized menu; rebuilt by set_app_language when the UI language changes.
            let menu = menu::build(app.handle(), "zh")?;
            app.set_menu(menu)?;
            Ok(())
        })
        .register_uri_scheme_protocol("lume", |_app, request| protocol::handle(request))
        .invoke_handler(tauri::generate_handler![
            app_info,
            set_app_language,
            state::state_load,
            state::state_save,
            workspace::workspace_open,
            workspace::workspace_close,
            workspace::workspace_read_spec,
            watcher::fs_watch_start,
            watcher::fs_watch_stop,
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            fsx::fs_list_dir,
            fsx::fs_read_file,
            fsx::fs_read_binary,
            fsx::fs_file_index,
            fsx::fs_write,
            fsx::fs_create,
            fsx::fs_rename,
            fsx::fs_delete_to_trash,
            search::search_text,
            git::git_info,
            git::git_status,
            git::git_log,
            git::git_commit_detail,
            git::git_worktree_diff,
            git::git_commit_diff,
            git::git_file_history,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_branches,
            git::git_checkout,
        ])
        .build(tauri::generate_context!())
        .expect("error while building lume");

    app.run(|handle, event| {
        // Stop every watcher thread before the process tears down.
        if let tauri::RunEvent::Exit = event {
            handle.state::<watcher::WatchState>().stop_all();
        }
    });
}
