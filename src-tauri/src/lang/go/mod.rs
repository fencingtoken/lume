//! Go import resolution and declaration search without an LSP or gopls.
//!
//! The code viewer jumps from an import path, a qualified name such as
//! http.Header or a selector such as client.Do to source on disk. Finding a
//! package only needs the module files around the current file:
//!
//! * the nearest go.mod: the local module, its requirements and its replace
//!   directives (inline and block forms),
//! * the nearest go.work: its used modules and replace directives win over
//!   every other copy of a module,
//! * vendor/modules.txt, which makes vendor/<import path> authoritative (this
//!   is also how GOROOT/src and GOROOT/src/cmd ship golang.org/x packages),
//! * GOROOT for the standard library and GOMODCACHE for downloaded modules,
//!   falling back to the newest cached version when go.mod pins nothing that
//!   is on disk.
//!
//! This is deliberately not a module graph: there is no minimal version
//! selection and no toolchain switching. Declarations come from the std-only
//! scanner in decl, which also judges file names and //go:build lines
//! against the current GOOS/GOARCH so matching files rank first. Every
//! filesystem or toolchain miss becomes dir: null or an empty hit list (never
//! a hard IPC error) so the viewer can show its definition-not-found toast.

mod decl;
mod modules;
mod symbols;

use modules::{detected_go_env, resolve_import_sync, GoImportResolution};
use symbols::{
    find_symbols_sync, package_entry_sync, resolve_qualifier_with_env, GoPackageEntry, GoSymbolHit,
    SymbolQuery,
};

/// Resolve a Go import path for a file inside a workspace.
#[tauri::command]
pub async fn go_resolve_import(
    workspace_path: String,
    file_path: String,
    import_path: String,
) -> Result<GoImportResolution, String> {
    crate::blocking::run(move || resolve_import_sync(&workspace_path, &file_path, &import_path))
        .await
}

/// Find declarations of an exact name in one package directory. Without an
/// owner: top-level funcs, types, vars and consts plus methods (unless
/// include_methods is false). With an owner: only its methods, fields and
/// interface methods, including members promoted through same-package
/// embedded fields; an empty name then lists the owner's embedded fields.
#[tauri::command]
pub async fn go_find_symbols(
    dir: String,
    name: String,
    include_methods: Option<bool>,
    owner: Option<String>,
    include_tests: Option<bool>,
) -> Result<Vec<GoSymbolHit>, String> {
    crate::blocking::run(move || {
        let query = SymbolQuery {
            name: &name,
            include_methods: include_methods.unwrap_or(true),
            owner: owner.as_deref(),
            include_tests: include_tests.unwrap_or(false),
        };
        find_symbols_sync(&dir, &query)
    })
    .await
}

/// Resolve a package qualifier (an import alias or a package clause name) as
/// seen from one Go file on disk, e.g. "http" inside a dependency file. None
/// when no import of that file provides the qualifier.
#[tauri::command]
pub async fn go_resolve_qualifier(
    workspace_path: String,
    file_path: String,
    qualifier: String,
) -> Result<Option<GoImportResolution>, String> {
    crate::blocking::run(move || {
        Ok(resolve_qualifier_with_env(
            &workspace_path,
            &file_path,
            &qualifier,
            &detected_go_env,
        ))
    })
    .await
}

/// Best file to open for a Go package directory; None without Go source.
#[tauri::command]
pub async fn go_package_entry(dir: String) -> Result<Option<GoPackageEntry>, String> {
    crate::blocking::run(move || Ok(package_entry_sync(&dir))).await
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
