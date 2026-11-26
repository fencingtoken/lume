//! Java navigation without a language server, javac or a JDK.
//!
//! lex tokenizes (comments, strings, text blocks, char literals,
//! annotations), scan extracts declarations, scopes, imports and the
//! package, index maps packages and qualified type names to files of a
//! workspace (source roots inferred from src/main/java style layouts and
//! package declarations), nav resolves names (scopes, nested / same-file /
//! imported / same-package / wildcard types, static imports, receiver types
//! through fields, locals, calls and supertypes, overloads by argument
//! count) and query turns that into the java_* commands. Parsed files are
//! cached by path and revalidated by modification time on every use.

pub mod index;
pub mod lex;
pub mod nav;
pub mod query;
pub mod scan;

use query::{JavaDefinition, JavaHover, JavaOutlineSymbol};

/// Definition of the identifier at a UTF-16 offset of a Java document.
#[tauri::command]
pub async fn java_definition(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<JavaDefinition, String> {
    crate::blocking::run(move || Ok(query::definition_sync(&workspace_path, &path, text, offset))).await
}

/// Declared signature and Javadoc summary of the identifier at a UTF-16 offset.
#[tauri::command]
pub async fn java_hover(
    workspace_path: String,
    path: String,
    text: Option<String>,
    offset: u32,
) -> Result<Option<JavaHover>, String> {
    crate::blocking::run(move || Ok(query::hover_sync(&workspace_path, &path, text, offset))).await
}

/// Outline symbols of a Java document.
#[tauri::command]
pub async fn java_outline(path: String, text: String) -> Result<Vec<JavaOutlineSymbol>, String> {
    crate::blocking::run(move || Ok(query::outline_sync(&path, text))).await
}

/// Index and parse a workspace's Java files in the background so the first
/// jump is warm. True when an index was built.
#[tauri::command]
pub async fn java_prime(workspace_path: String) -> Result<bool, String> {
    crate::blocking::run(move || Ok(query::prime_sync(&workspace_path))).await
}

/// Drop a closed workspace's index and parsed files.
#[tauri::command]
pub async fn java_release(workspace_path: String) -> Result<(), String> {
    crate::blocking::run(move || {
        query::release_sync(&workspace_path);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod eval;
