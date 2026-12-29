//! Go navigation without an LSP, gopls or the go command: a reading-oriented
//! front end over source files on disk.
//!
//! * syntax: error-tolerant lexer and parser with byte offsets,
//! * types: package loading, scopes, method sets, generics and expression
//!   typing (go env from files only, see types::file_only_env),
//! * xref: definition, hover, implementations and references with
//!   per-package caching, behind the Tauri commands below,
//! * modules: import paths to directories (vendor, go.work, go.mod, GOROOT,
//!   GOMODCACHE) and toolchain selection from go/toolchain directives,
//! * build: file name and //go:build matching for the current GOOS/GOARCH.

mod build;
mod modules;
mod outline;
pub mod syntax;
pub mod types;
pub mod xref;


fn xref_request(
    workspace_path: String,
    file_path: String,
    text: Option<String>,
    offset: u32,
) -> xref::Request {
    xref::Request { workspace: workspace_path, path: file_path, text, offset }
}

/// Outline symbols of a Go document, in source order.
#[tauri::command]
pub async fn go_outline(path: String, text: String) -> Result<Vec<crate::lang::OutlineSymbol>, String> {
    let _ = path;
    crate::blocking::run(move || Ok(outline::outline_sync(&text))).await
}

/// Type-checked definition of the identifier at a UTF-16 offset of the
/// file's current text (the unsaved buffer when given). Empty when nothing
/// resolves or a newer go_definition from the same window superseded it.
#[tauri::command]
pub async fn go_definition(
    window: tauri::Window,
    state: tauri::State<'_, xref::XrefState>,
    workspace_path: String,
    file_path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Vec<xref::GoLocation>, String> {
    let state = state.inner().clone();
    let client = window.label().to_string();
    let request = xref_request(workspace_path, file_path, text, offset);
    crate::blocking::run(move || xref::definition_sync(&state, &client, request)).await
}

/// Signature, type and doc of the identifier at the offset.
#[tauri::command]
pub async fn go_hover(
    window: tauri::Window,
    state: tauri::State<'_, xref::XrefState>,
    workspace_path: String,
    file_path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Option<xref::GoHover>, String> {
    let state = state.inner().clone();
    let client = window.label().to_string();
    let request = xref_request(workspace_path, file_path, text, offset);
    crate::blocking::run(move || xref::hover_sync(&state, &client, request)).await
}

/// Interface type or method -> implementing types or methods; concrete
/// type or method -> the interfaces it satisfies.
#[tauri::command]
pub async fn go_implementations(
    window: tauri::Window,
    state: tauri::State<'_, xref::XrefState>,
    workspace_path: String,
    file_path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Vec<xref::GoImplementation>, String> {
    let state = state.inner().clone();
    let client = window.label().to_string();
    let request = xref_request(workspace_path, file_path, text, offset);
    crate::blocking::run(move || xref::implementations_sync(&state, &client, request)).await
}

/// Semantic references of the symbol at the offset, declaration included.
#[tauri::command]
pub async fn go_references(
    window: tauri::Window,
    state: tauri::State<'_, xref::XrefState>,
    workspace_path: String,
    file_path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Vec<xref::GoReference>, String> {
    let state = state.inner().clone();
    let client = window.label().to_string();
    let request = xref_request(workspace_path, file_path, text, offset);
    crate::blocking::run(move || xref::references_sync(&state, &client, request)).await
}

/// Drop the cached checker of a closed workspace.
#[tauri::command]
pub fn go_xref_close(state: tauri::State<'_, xref::XrefState>, workspace_path: String) {
    state.close(&workspace_path);
}

#[cfg(test)]
mod test_support {
    //! Temporary module trees and fake go env lookups shared by the Go tests.
    use super::modules::{resolve_import_with_env, GoImportResolution};
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    pub(super) fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lume-go-nav-{label}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Write a file below root, creating parent directories.
    pub(super) fn put(root: &Path, relative: &str, content: &str) -> PathBuf {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        path
    }

    pub(super) fn resolve_in(
        workspace: &Path,
        file: &Path,
        import_path: &str,
        env: &dyn Fn(&str) -> Option<PathBuf>,
    ) -> GoImportResolution {
        resolve_import_with_env(
            &workspace.to_string_lossy(),
            &file.to_string_lossy(),
            import_path,
            env,
        )
        .unwrap()
    }

    pub(super) fn text(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    pub(super) fn env_map(entries: &[(&str, PathBuf)]) -> impl Fn(&str) -> Option<PathBuf> {
        let map: HashMap<String, PathBuf> = entries
            .iter()
            .map(|(key, value)| (key.to_string(), value.clone()))
            .collect();
        move |key| map.get(key).cloned()
    }
}
