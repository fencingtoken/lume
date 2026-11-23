//! Workspace containment for filesystem access.
//!
//! Lume is a local reader, but "local" must not mean "any file on the machine".
//! Only folders the user explicitly opened as workspaces may be read through the
//! read-only IPC surface and the `lume://` asset protocol.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

fn roots() -> &'static Mutex<Vec<PathBuf>> {
    static ROOTS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    ROOTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn lock_roots() -> std::sync::MutexGuard<'static, Vec<PathBuf>> {
    roots()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Register a workspace root. The path is canonicalised so symlinked workspaces
/// are compared by their real location.
pub fn register(path: &Path) {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mut list = lock_roots();
    if !list.iter().any(|root| root == &canonical) {
        list.push(canonical);
    }
}

/// Remove a workspace root when the user removes the workspace from the app.
pub fn unregister(path: &Path) {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mut list = lock_roots();
    list.retain(|root| root != &canonical);
}

/// True when the canonical path lives inside one of the registered workspaces.
pub fn is_allowed(path: &Path) -> bool {
    let canonical = match path.canonicalize() {
        Ok(canonical) => canonical,
        Err(_) => return false,
    };
    let list = lock_roots();
    list.iter().any(|root| canonical.starts_with(root))
}

pub fn require(path: &Path) -> Result<(), String> {
    if is_allowed(path) {
        Ok(())
    } else {
        Err("This file is outside the opened workspaces".into())
    }
}

/// Canonical root of the deepest registered workspace that contains `path`.
///
/// File operations need the owning root to (a) report workspace-relative paths
/// and (b) reject deleting or renaming a workspace root itself. Read commands do
/// not need it, so it lives here next to the containment check.
pub fn root_for(path: &Path) -> Option<PathBuf> {
    let canonical = path.canonicalize().ok()?;
    let list = lock_roots();
    let mut best: Option<&PathBuf> = None;
    for root in list.iter() {
        if !canonical.starts_with(root) {
            continue;
        }
        let deeper = best
            .map(|current| root.components().count() > current.components().count())
            .unwrap_or(true);
        if deeper {
            best = Some(root);
        }
    }
    best.cloned()
}

/// True when `path` is exactly one of the opened workspace roots.
pub fn is_root(path: &Path) -> bool {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    lock_roots().iter().any(|root| root == &canonical)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn unique_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-scope-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_registered_workspace_descendants_are_allowed() {
        let root = unique_dir("root");
        let outside = unique_dir("outside");
        let inside_file = root.join("README.md");
        let outside_file = outside.join("secret.json");
        std::fs::write(&inside_file, "hello").unwrap();
        std::fs::write(&outside_file, "{}").unwrap();

        register(&root);
        assert!(is_allowed(&inside_file));
        assert!(is_allowed(&root));
        assert!(!is_allowed(&outside_file));
        assert!(require(&outside_file).is_err());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn sibling_prefix_paths_are_not_allowed() {
        let root = unique_dir("prefix");
        let sibling = PathBuf::from(format!("{}-evil", root.to_string_lossy()));
        std::fs::create_dir_all(&sibling).unwrap();
        let file = sibling.join("note.md");
        std::fs::write(&file, "x").unwrap();

        register(&root);
        assert!(!is_allowed(&file));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&sibling);
    }
}
