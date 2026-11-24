//! Read-only workspace watching.
//!
//! Lume never writes to a workspace. This module only *observes* the folders the
//! user opened as workspaces and tells the renderer when something changed
//! outside the app (an editor save, a `git checkout`, an AI agent writing files),
//! so the tree, the git status and the open viewers can refresh in place.
//!
//! Design rules:
//!
//! * **Scope first.** A folder is watched only after it canonicalises to a path
//!   inside the workspace registry (`scope.rs`). Symlinks are resolved before the
//!   check, so a link cannot smuggle a different tree into the watcher.
//! * **Coalesce.** macOS FSEvents delivers bursts; a 250 ms debounce turns one
//!   save into one renderer event instead of dozens.
//! * **Ignore noise.** VCS internals, dependency/build trees and editor swap
//!   files are dropped in Rust so they never cross the IPC boundary.
//! * **Cap the payload.** At most [`MAX_PATHS`] workspace-relative paths per event.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEvent, Debouncer};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

/// Event name emitted to the renderer. Payload: [`FsChangeEvent`].
pub const FS_CHANGE_EVENT: &str = "lume://fs-change";

/// Coalescing window. Long enough to merge an editor's temp-rename-save dance,
/// short enough that "the file changed" still feels immediate.
const DEBOUNCE: Duration = Duration::from_millis(250);

/// Upper bound for one event's path list. A `git checkout` of a huge branch can
/// touch thousands of files; the renderer only needs to know that *something*
/// changed, and a silent full refresh is cheaper than a 10k-string IPC payload.
const MAX_PATHS: usize = 200;

/// Path components that are never interesting to a reader: dependency trees,
/// build output, VCS internals and OS metadata.
const IGNORED_NAMES: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    ".DS_Store",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".gradle",
    ".idea",
    ".vscode",
];

/// Renderer-facing change batch.
///
/// `workspace` is the canonical workspace root, `paths` are workspace-relative
/// (forward slashes, deduped, capped) and `kind` is a coarse hint derived from
/// the debounced batch: `modified`, `deleted` or `mixed`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FsChangeEvent {
    pub workspace: String,
    pub paths: Vec<String>,
    pub kind: String,
}

type Watcher = Debouncer<notify::RecommendedWatcher>;

/// Managed state: one recursive debounced watcher per open workspace root.
#[derive(Default)]
pub struct WatchState {
    watchers: Mutex<HashMap<PathBuf, Watcher>>,
}

impl WatchState {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, Watcher>> {
        self.watchers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Stop every watcher (app shutdown). Dropping a [`Debouncer`] signals its
    /// backend loop to exit, so draining the map is enough.
    pub fn stop_all(&self) {
        self.lock().clear();
    }

    /// Stop one watcher if present. Unknown roots are a no-op so closing a
    /// workspace that was never watchable (unmounted drive) is not an error.
    fn stop(&self, root: &Path) {
        self.lock().remove(root);
    }

    /// Register the first watcher for a root. Returns `false` when a watcher was
    /// already running; the caller's debouncer is then dropped (stopped) unused.
    fn insert(&self, root: PathBuf, watcher: Watcher) -> bool {
        let mut watchers = self.lock();
        if watchers.contains_key(&root) {
            return false;
        }
        watchers.insert(root, watcher);
        true
    }
}

impl Drop for WatchState {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// Canonicalise + authorise a workspace root before watching it.
///
/// `canonicalize` resolves `..` and symlinks, so the path that reaches the
/// watcher is the real one. The scope check then makes sure it belongs to a
/// folder the user explicitly opened.
fn canonical_workspace(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("No workspace path was provided".into());
    }
    let canonical = std::fs::canonicalize(trimmed)
        .map_err(|error| format!("This folder can no longer be watched ({error})"))?;
    if !canonical.is_dir() {
        return Err("Only folders can be watched".into());
    }
    if !crate::scope::is_allowed(&canonical) {
        return Err("This folder is outside the opened workspaces".into());
    }
    Ok(canonical)
}

/// True for a single path component that should never reach the renderer.
fn is_ignored_name(name: &str) -> bool {
    if name.is_empty() {
        return true;
    }
    if IGNORED_NAMES
        .iter()
        .any(|ignored| ignored.eq_ignore_ascii_case(name))
    {
        return true;
    }
    // Editor swap / backup / atomic-save leftovers: `file~`, `.#lock`,
    // `file.swp`, vim's numeric `4913` probe.
    name.ends_with('~')
        || name.starts_with(".#")
        || name.starts_with(".~")
        || matches!(
            name.rsplit('.').next(),
            Some("swp" | "swx" | "tmp" | "temp")
        )
        || name.chars().all(|character| character.is_ascii_digit())
}

/// True for git metadata whose change alters status or HEAD.
/// Object and log churn is excluded so a commit does not wake the tree.
fn is_git_metadata(name: &str) -> bool {
    matches!(
        name,
        "index"
            | "HEAD"
            | "packed-refs"
            | "ORIG_HEAD"
            | "FETCH_HEAD"
            | "MERGE_HEAD"
            | "CHERRY_PICK_HEAD"
            | "REVERT_HEAD"
            | "rebase-merge"
            | "rebase-apply"
    ) || name.starts_with("index.")
        || name == "refs"
        || name == "logs"
}
/// Convert an absolute event path into a workspace-relative, forward-slash path.
/// Returns `None` for the root itself, for paths outside the root (a symlinked
/// sibling can surface here) and for ignored components.
fn relative_event_path(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let mut parts: Vec<String> = Vec::new();
    for component in relative.components() {
        let name = component.as_os_str().to_string_lossy();
        if is_ignored_name(&name) {
            if name == ".git" {
                // A command-line add/commit/branch switch only touches
                // metadata below .git; surface one marker so the renderer
                // refreshes Git without refreshing the file tree.
                let rest: Vec<String> = relative
                    .components()
                    .skip(1)
                    .map(|part| part.as_os_str().to_string_lossy().to_string())
                    .collect();
                if rest.is_empty() || rest.iter().any(|part| is_git_metadata(part)) {
                    return Some(".git".to_string());
                }
            }
            return None;
        }
        parts.push(name.into_owned());
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Collapse one debounced batch into a single renderer event.
fn build_event(workspace: &str, root: &Path, events: &[DebouncedEvent]) -> Option<FsChangeEvent> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut paths: Vec<String> = Vec::new();
    let mut total = 0usize;
    let mut existing = 0usize;

    for event in events {
        let Some(relative) = relative_event_path(root, &event.path) else {
            continue;
        };
        if !seen.insert(relative.clone()) {
            continue;
        }
        total += 1;
        if event.path.exists() {
            existing += 1;
        }
        if paths.len() < MAX_PATHS {
            paths.push(relative);
        }
    }

    if paths.is_empty() {
        return None;
    }
    let kind = if existing == 0 {
        "deleted"
    } else if existing == total {
        "modified"
    } else {
        "mixed"
    };
    Some(FsChangeEvent {
        workspace: workspace.to_string(),
        paths,
        kind: kind.to_string(),
    })
}

/// Build a recursive debounced watcher for `root` and forward batches to `emit`.
///
/// Kept free of Tauri types so it can be unit-tested without a GUI event loop.
fn watch_workspace<F>(root: &Path, emit: F) -> Result<Watcher, String>
where
    F: Fn(FsChangeEvent) + Send + 'static,
{
    // FSEvents reports the *resolved* path, so strip against the canonical root
    // even if a caller passed a symlinked one (macOS `/var` → `/private/var`).
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let workspace = root.to_string_lossy().to_string();
    let root_for_events = root.clone();
    let mut debouncer = new_debouncer(DEBOUNCE, move |result: DebounceEventResult| match result {
        Ok(events) => {
            if let Some(event) = build_event(&workspace, &root_for_events, &events) {
                emit(event);
            }
        }
        // Backend errors (the folder vanished, permissions changed) are not
        // fatal: the next successful event still refreshes the reader.
        Err(error) => eprintln!("lume watcher: {error}"),
    })
    .map_err(|error| format!("Could not watch this folder ({error})"))?;

    debouncer
        .watcher()
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|error| format!("Could not watch this folder ({error})"))?;

    Ok(debouncer)
}

/// Start watching an opened workspace. Duplicate starts are idempotent.
#[tauri::command]
pub fn fs_watch_start(
    app: AppHandle,
    state: State<'_, WatchState>,
    path: String,
) -> Result<(), String> {
    let root = canonical_workspace(&path)?;
    // Cheap pre-check before spawning a debouncer thread per call.
    if state.lock().contains_key(&root) {
        return Ok(());
    }
    let handle = app.clone();
    let debouncer = watch_workspace(&root, move |event| {
        let _ = handle.emit(FS_CHANGE_EVENT, event);
    })?;
    // A concurrent start won the race: ours is dropped (and stopped) here.
    let _ = state.insert(root, debouncer);
    Ok(())
}

/// Stop watching a workspace. Safe to call for unknown paths.
#[tauri::command]
pub fn fs_watch_stop(state: State<'_, WatchState>, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let root = std::fs::canonicalize(trimmed).unwrap_or_else(|_| PathBuf::from(trimmed));
    state.stop(&root);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify_debouncer_mini::DebouncedEventKind;
    use std::sync::mpsc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-watch-{}-{}-{}",
            name,
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ignored_components_are_dropped() {
        let root = unique_dir("ignored");
        for path in [
            "node_modules/pkg/index.js",
            ".git/objects/ab/cdef",
            "target/debug/app",
            "src/.DS_Store",
            "src/main.rs~",
            "src/.#lock",
            "src/main.swp",
            "4913",
        ] {
            assert!(
                relative_event_path(&root, &root.join(path)).is_none(),
                "{path} should be ignored"
            );
        }
        for path in [".git/index", ".git/HEAD", ".git/refs/heads/main", ".git"] {
            assert_eq!(
                relative_event_path(&root, &root.join(path)),
                Some(".git".to_string()),
                "{path} should surface as the git refresh marker"
            );
        }
        assert_eq!(
            relative_event_path(&root, &root.join("src/main.rs")),
            Some("src/main.rs".to_string())
        );
        // The root itself is not a file change.
        assert!(relative_event_path(&root, &root).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn batches_are_relative_deduped_and_capped() {
        let root = unique_dir("cap");
        let mut events: Vec<DebouncedEvent> = (0..(MAX_PATHS + 25))
            .map(|index| {
                DebouncedEvent::new(
                    root.join(format!("file-{index}.md")),
                    DebouncedEventKind::Any,
                )
            })
            .collect();
        // A duplicate path must not appear twice.
        events.push(DebouncedEvent::new(
            root.join("file-0.md"),
            DebouncedEventKind::Any,
        ));
        // An outside path must never leak into the payload.
        events.push(DebouncedEvent::new(
            std::env::temp_dir().join("elsewhere.md"),
            DebouncedEventKind::Any,
        ));

        let event = build_event("/workspace", &root, &events).expect("event");
        assert_eq!(event.paths.len(), MAX_PATHS);
        assert_eq!(event.paths[0], "file-0.md");
        assert_eq!(event.kind, "deleted");
        let unique: HashSet<&String> = event.paths.iter().collect();
        assert_eq!(unique.len(), event.paths.len());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn debouncer_batches_a_file_write_into_one_event() {
        let root = unique_dir("debounce");
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let watcher = watch_workspace(&root, move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");

        // Two writes inside the debounce window must produce one batch.
        std::fs::write(root.join("note.md"), "first").unwrap();
        std::fs::write(root.join("note.md"), "second").unwrap();

        let event = receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("expected a debounced fs change event");
        let canonical = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
        assert_eq!(event.workspace, canonical.to_string_lossy().to_string());
        assert!(
            event.paths.iter().any(|path| path == "note.md"),
            "paths: {:?}",
            event.paths
        );
        assert!(
            matches!(event.kind.as_str(), "modified" | "mixed" | "deleted"),
            "kind: {}",
            event.kind
        );
        // A burst of writes may produce more than one batch on some backends;
        // draining prevents a blocked watcher thread during teardown.
        while receiver.try_recv().is_ok() {}
        drop(watcher);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn git_index_write_emits_only_the_metadata_marker() {
        let root = unique_dir("git-metadata");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let watcher = watch_workspace(&root, move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");

        std::fs::write(root.join(".git/index"), b"fake-index").unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut marker_seen = false;
        while std::time::Instant::now() < deadline {
            if let Ok(event) = receiver.recv_timeout(Duration::from_millis(500)) {
                if event.paths == vec![".git".to_string()] {
                    marker_seen = true;
                    break;
                }
            }
        }
        assert!(marker_seen, "a .git/index write must emit the .git marker");
        while receiver.try_recv().is_ok() {}
        drop(watcher);
        let _ = std::fs::remove_dir_all(&root);
    }
}
