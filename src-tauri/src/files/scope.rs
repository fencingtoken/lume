//! Workspace containment for filesystem access.
//!
//! Lume is a local reader, but "local" must not mean "any file on the machine".
//! Only folders the user explicitly opened as workspaces may be read through the
//! read-only IPC surface and the `lume://` asset protocol. A single file reached
//! by navigation (a dependency or standard-library source) can additionally be
//! granted for reading, never for writing.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

#[derive(Default)]
struct Registry {
    /// Canonical workspace folders; everything below them is in scope.
    roots: Vec<PathBuf>,
    /// Canonical single files outside the workspaces that may be read but never
    /// written (dependency and standard-library sources opened by navigation).
    read_grants: HashSet<PathBuf>,
    /// Canonical folders whose files may be read (never listed, searched,
    /// watched or written): the folder of a file dropped from Finder outside
    /// every workspace, so its Markdown can show relative images.
    read_dirs: Vec<PathBuf>,
    /// Canonical single outside files (sensitive or too-broad folders).
    outside_files: HashSet<PathBuf>,
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

fn lock() -> MutexGuard<'static, Registry> {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Register a workspace root. The path is canonicalised so symlinked workspaces
/// are compared by their real location.
///
/// A path that cannot be resolved is ignored: `Path::starts_with("")` holds for
/// every path, so a raw empty or relative fallback would put the whole disk in
/// scope. A file is never a workspace root; it only receives the read-only
/// grant of [`grant_read`].
pub fn register(path: &Path) {
    let Ok(canonical) = dunce::canonicalize(&path) else {
        return;
    };
    if !canonical.is_dir() {
        grant_canonical_file(canonical);
        return;
    }
    let mut registry = lock();
    if !registry.roots.iter().any(|root| root == &canonical) {
        registry.roots.push(canonical);
    }
}

/// Allow reading one file outside the workspaces, e.g. a standard-library
/// source opened by go-to-definition. Only that canonical file is granted (no
/// parent folder), and it stays read-only: saves and file operations check
/// [`require_workspace`], which ignores grants.
pub fn grant_read(path: &Path) {
    if let Ok(canonical) = dunce::canonicalize(&path) {
        grant_canonical_file(canonical);
    }
}

fn grant_canonical_file(canonical: PathBuf) {
    if canonical.is_file() {
        lock().read_grants.insert(canonical);
    }
}

/// Remove a workspace root when the user removes the workspace from the app.
pub fn unregister(path: &Path) {
    let canonical = dunce::canonicalize(&path).unwrap_or_else(|_| path.to_path_buf());
    lock().roots.retain(|root| root != &canonical);
}

/// True when the canonical path may be read: it lives inside one of the
/// registered workspaces or is a file granted by [`grant_read`].
pub fn is_allowed(path: &Path) -> bool {
    let Ok(canonical) = dunce::canonicalize(&path) else {
        return false;
    };
    let registry = lock();
    registry.read_grants.contains(&canonical)
        || registry
            .roots
            .iter()
            .any(|root| canonical.starts_with(root))
}

pub fn require(path: &Path) -> Result<(), String> {
    if is_allowed(path) {
        Ok(())
    } else {
        Err("This file is outside the opened workspaces".into())
    }
}

/// Replace the read-only grants for files opened from outside every
/// workspace (see `files::outside`): `dirs` are folders whose files may be
/// read, `files` single files. Neither is listed, searched, watched or
/// written; both are rebuilt wholesale, so closing a tab revokes its grant.
pub fn set_outside_reads(dirs: Vec<PathBuf>, files: Vec<PathBuf>) {
    let mut registry = lock();
    registry.read_dirs = dirs;
    registry.outside_files = files.into_iter().collect();
}

/// Single-file reads (file content, binary, `lume://` assets): everything
/// [`is_allowed`] accepts plus the outside grants of [`set_outside_reads`].
pub fn is_readable_file(path: &Path) -> bool {
    if is_allowed(path) {
        return true;
    }
    let Ok(canonical) = dunce::canonicalize(&path) else {
        return false;
    };
    if !canonical.is_file() {
        return false;
    }
    let registry = lock();
    registry.outside_files.contains(&canonical) || registry.read_dirs.iter().any(|dir| canonical.starts_with(dir))
}

pub fn require_readable_file(path: &Path) -> Result<(), String> {
    if is_readable_file(path) {
        Ok(())
    } else {
        Err("This file is outside the opened workspaces".into())
    }
}

/// True when the canonical path lives inside a registered workspace folder.
/// Unlike [`is_allowed`], read grants do not count.
pub fn is_in_workspace(path: &Path) -> bool {
    let Ok(canonical) = dunce::canonicalize(&path) else {
        return false;
    };
    lock().roots.iter().any(|root| canonical.starts_with(root))
}

/// Gate for saves and file operations: the target must be inside an opened
/// workspace, a read-only grant is not enough.
pub fn require_workspace(path: &Path) -> Result<(), String> {
    if is_in_workspace(path) {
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
    let canonical = dunce::canonicalize(&path).ok()?;
    let registry = lock();
    let mut best: Option<&PathBuf> = None;
    for root in registry.roots.iter() {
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
    let canonical = dunce::canonicalize(&path).unwrap_or_else(|_| path.to_path_buf());
    lock().roots.iter().any(|root| root == &canonical)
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

    #[test]
    fn read_grants_cover_one_file_and_never_count_as_workspace() {
        let outside = unique_dir("grant");
        let granted = outside.join("print.go");
        let neighbour = outside.join("scan.go");
        std::fs::write(&granted, "package fmt").unwrap();
        std::fs::write(&neighbour, "package fmt").unwrap();

        grant_read(&granted);
        assert!(is_allowed(&granted));
        assert!(!is_allowed(&neighbour));
        assert!(!is_allowed(&outside));
        // Read-only: no saves, renames or deletes, and never an owning root.
        assert!(!is_in_workspace(&granted));
        assert!(require_workspace(&granted).is_err());
        assert!(!is_root(&granted));
        assert!(root_for(&granted).is_none());

        // The registration path used by the grant command must not widen it.
        register(&neighbour);
        assert!(is_allowed(&neighbour));
        assert!(!is_in_workspace(&neighbour));
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn unresolvable_paths_are_never_registered() {
        // Path::starts_with("") is true for every path, so a raw empty or
        // relative fallback root would open the whole disk.
        let outside = unique_dir("empty-root");
        let file = outside.join("secret.txt");
        std::fs::write(&file, "x").unwrap();
        register(Path::new(""));
        register(Path::new("definitely-missing-relative-root"));
        assert!(!is_allowed(&file));
        assert!(!is_in_workspace(&file));
        let _ = std::fs::remove_dir_all(&outside);
    }
}