//! Cross-references for Go on top of the reading-oriented type checker:
//! definition, hover, implementations and references, served by a
//! long-lived per-workspace session (see state). Only source files on disk
//! are read; no go command and no language server is ever started.
//!
//! Every command takes the workspace root, the file path, the editor's
//! unsaved text of that file (None reads the disk) and a UTF-16 offset, and
//! answers locations with code-point and UTF-16 columns (see locate).

// Parts are consumed by the CLI benchmark harness and by later tasks.
#![allow(dead_code)]

mod checker;
pub mod cli;
pub mod engine;
mod impls;
pub mod index;
pub mod locate;
pub mod queries;
mod refs;
pub mod state;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_checker;
#[cfg(test)]
mod tests_goroot;

pub use locate::GoLocation;
pub use queries::{GoHover, GoImplementation, GoReference};
pub use state::{Request, XrefState};

use engine::Engine;
use std::path::Path;
use std::sync::{Arc, OnceLock};

/// Watcher event name (files::watcher::FS_CHANGE_EVENT; a test pins it).
pub const FS_CHANGE_EVENT: &str = "lume://fs-change";

/// go env for the checker: files only (types::file_only_env via
/// modules::detected_go_env); no go command is ever run.
fn app_go_env() -> crate::lang::go::types::GoEnv {
    Arc::new(super::modules::detected_go_env)
}

/// The engine the app runs on.
pub fn default_engine(workspace: &Path) -> Box<dyn Engine> {
    Box::new(checker::CheckerEngine::new(workspace, app_go_env()))
}

pub fn app_state() -> XrefState {
    XrefState::new(Arc::new(default_engine))
}

/// Process-wide state for hosts without Tauri managed state (the CLI).
pub fn shared_state() -> &'static XrefState {
    static STATE: OnceLock<XrefState> = OnceLock::new();
    STATE.get_or_init(app_state)
}

pub fn definition_sync(
    state: &XrefState,
    client: &str,
    request: Request,
) -> Result<Vec<GoLocation>, String> {
    let ticket = state.ticket(client, "definition");
    state.run(request, &ticket, Vec::new(), |q, file, offset| {
        q.definition(file, offset)
    })
}

pub fn hover_sync(
    state: &XrefState,
    client: &str,
    request: Request,
) -> Result<Option<GoHover>, String> {
    let ticket = state.ticket(client, "hover");
    state.run(request, &ticket, None, |q, file, offset| {
        q.hover(file, offset)
    })
}

pub fn implementations_sync(
    state: &XrefState,
    client: &str,
    request: Request,
) -> Result<Vec<GoImplementation>, String> {
    let ticket = state.ticket(client, "implementations");
    state.run(request, &ticket, Vec::new(), |q, file, offset| {
        q.implementations(file, offset)
    })
}

pub fn references_sync(
    state: &XrefState,
    client: &str,
    request: Request,
) -> Result<Vec<GoReference>, String> {
    let ticket = state.ticket(client, "references");
    state.run(request, &ticket, Vec::new(), |q, file, offset| {
        q.references(file, offset)
    })
}

#[derive(serde::Deserialize)]
struct FsChangePayload {
    workspace: String,
    #[serde(default)]
    paths: Vec<String>,
}

/// Follow the workspace file watcher: every change batch invalidates the
/// affected packages. Listens to the event the watcher already emits, so
/// the watcher itself is unchanged.
pub fn listen_fs_changes<R: tauri::Runtime>(app: &tauri::AppHandle<R>, state: XrefState) {
    use tauri::Listener;
    app.listen_any(FS_CHANGE_EVENT, move |event| {
        if let Ok(payload) = serde_json::from_str::<FsChangePayload>(event.payload()) {
            state.on_fs_change(&payload.workspace, &payload.paths);
        }
    });
}
