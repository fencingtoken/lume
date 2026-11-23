mod fsx;
mod git;
mod protocol;
mod scope;
mod search;
mod state;
mod workspace;

use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    platform: String,
    arch: String,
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
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .setup(|app| {
            // Standard macOS Edit menu so copy / paste / select-all keep working inside the WebView.
            let menu = tauri::menu::Menu::default(app.handle())?;
            app.set_menu(menu)?;
            Ok(())
        })
        .register_uri_scheme_protocol("lume", |_app, request| protocol::handle(request))
        .invoke_handler(tauri::generate_handler![
            app_info,
            state::state_load,
            state::state_save,
            workspace::workspace_open,
            workspace::workspace_close,
            fsx::fs_list_dir,
            fsx::fs_read_file,
            fsx::fs_file_index,
            search::search_text,
            git::git_info,
            git::git_status,
            git::git_log,
            git::git_commit_detail,
            git::git_worktree_diff,
            git::git_commit_diff,
            git::git_file_history,
        ])
        .run(tauri::generate_context!())
        .expect("error while running lume");
}
