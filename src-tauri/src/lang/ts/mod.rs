//! TypeScript / JavaScript navigation without a language server or tsc.
//!
//! lex tokenizes (template literals, regex vs division, JSX/TSX, comments),
//! scan extracts declarations, scopes, imports and exports, resolve finds
//! modules the way TypeScript's bundler/node16 resolution does for the
//! common cases, nav follows names, imports, re-exports and members with
//! explicit receiver types, and query turns that into the ts_* commands.
//! Parsed files are cached by realpath and revalidated by modification time
//! and size on every use, so edits on disk are picked up without a watcher
//! hook; the open document's unsaved text overlays its file.

pub mod lex;
pub mod nav;
pub mod query;
pub mod resolve;
pub mod scan;

use query::{TsDefinition, TsHover, TsOutlineSymbol};

/// Definition of the identifier at a UTF-16 offset of a TS/JS document.
#[tauri::command]
pub async fn ts_definition(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<TsDefinition, String> {
    crate::blocking::run(move || Ok(query::definition_sync(&workspace_path, &path, text, offset)))
        .await
}

/// Declared signature and JSDoc of the identifier at a UTF-16 offset.
#[tauri::command]
pub async fn ts_hover(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Option<TsHover>, String> {
    crate::blocking::run(move || Ok(query::hover_sync(&workspace_path, &path, text, offset))).await
}

/// Outline symbols of a TS/JS document.
#[tauri::command]
pub async fn ts_outline(path: String, text: String) -> Result<Vec<TsOutlineSymbol>, String> {
    crate::blocking::run(move || Ok(query::outline_sync(&path, text))).await
}

/// Build the workspace's global index in the background (on the blocking
/// pool) so the first jump is warm. True when an index was built.
#[tauri::command]
pub async fn ts_prime(workspace_path: String) -> Result<bool, String> {
    crate::blocking::run(move || Ok(query::prime_sync(&workspace_path))).await
}

/// Drop a closed workspace's global index.
#[tauri::command]
pub async fn ts_release(workspace_path: String) -> Result<(), String> {
    crate::blocking::run(move || {
        query::release_sync(&workspace_path);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod tests_depth;

#[cfg(test)]
mod eval;
