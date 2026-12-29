//! Python import resolution and declaration search.

mod decl;
mod outline;
pub(crate) mod nav;
pub mod scope;
pub mod resolve;
pub mod query;

pub use query::{PyDefinition, PyHover};

/// Definition of the identifier at a UTF-16 offset of a Python document.
#[tauri::command]
pub async fn py_definition(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<PyDefinition, String> {
    crate::blocking::run(move || Ok(query::definition_sync(&workspace_path, &path, text, offset)))
        .await
}

/// Declared signature and docstring of the identifier at a UTF-16 offset.
#[tauri::command]
pub async fn py_hover(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Option<PyHover>, String> {
    crate::blocking::run(move || Ok(query::hover_sync(&workspace_path, &path, text, offset))).await
}

/// Outline symbols of a Python document, in source order.
#[tauri::command]
pub async fn py_outline(path: String, text: String) -> Result<Vec<crate::lang::OutlineSymbol>, String> {
    let _ = path;
    crate::blocking::run(move || Ok(outline::outline_sync(&text))).await
}

#[cfg(test)]
mod tests;
