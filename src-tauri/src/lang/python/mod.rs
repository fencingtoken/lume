//! Python import resolution and declaration search.

mod decl;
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

#[cfg(test)]
mod tests;
