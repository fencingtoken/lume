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
//! * **Ignore noise.** Whatever the file tree hides (the effective ignore
//!   patterns and the git rules, unless the user shows ignored files), editor
//!   swap files and VCS internals are dropped in Rust so they never cross the
//!   IPC boundary. Open tabs, rule files and tracked files always report. The
//!   filter follows the tree's settings without restarting the watcher.
//! * **Cap the payload.** At most [`MAX_PATHS`] workspace-relative paths per event.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use crate::files::ignore_rules::{self, Chain, FolderRules, Outer};

use globset::GlobSet;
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

/// Filter for callers that do not pass the tree's patterns: the same list as
/// the renderer's default ignore patterns (`DEFAULT_IGNORE_PATTERNS`).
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

/// Upper bound for the open-tab exemption list of one root.
const MAX_OPEN: usize = 500;

/// Bound for the per-watcher folder rule memo; reaching it starts over.
const RULE_MEMO_LIMIT: usize = 20_000;

/// The renderer's tree settings for one watched root, mirroring `fs_list_dir`:
/// the same glob matcher over workspace-relative paths, and nothing hidden
/// while the user shows ignored files. A change the tree cannot show is not
/// worth an IPC round trip; a change it can show must never be dropped.
/// `open` holds the workspace-relative paths of open tabs, which always
/// report: a file opened from a hidden folder still reloads.
#[derive(Clone)]
struct WatchSettings {
    globs: GlobSet,
    show_ignored: bool,
    open: HashSet<String>,
}

impl WatchSettings {
    fn new(ignore: &[String], show_ignored: bool) -> Self {
        // Showing ignored files hides nothing, so the patterns are not compiled.
        let patterns: &[String] = if show_ignored { &[] } else { ignore };
        Self {
            globs: crate::files::build_globs(patterns),
            show_ignored,
            open: HashSet::new(),
        }
    }

    /// Open tab paths arrive absolute; keep those below `root` (canonical) or
    /// `raw_root` (as the renderer spells it), workspace-relative.
    fn with_open(mut self, root: &Path, raw_root: &str, open: Vec<String>) -> Self {
        let raw_root = Path::new(raw_root.trim());
        self.open = open
            .iter()
            .filter_map(|path| {
                let path = Path::new(path);
                let relative = path
                    .strip_prefix(root)
                    .or_else(|_| path.strip_prefix(raw_root))
                    .ok()?;
                let relative = relative.to_string_lossy().replace('\\', "/");
                (!relative.is_empty()).then_some(relative)
            })
            .take(MAX_OPEN)
            .collect();
        self
    }

    /// Missing arguments keep the behaviour of callers that predate the filter.
    fn from_args(ignore: Option<Vec<String>>, show_ignored: Option<bool>) -> Self {
        let show_ignored = show_ignored.unwrap_or(false);
        match ignore {
            Some(ignore) => Self::new(&ignore, show_ignored),
            None => {
                let defaults: Vec<String> =
                    IGNORED_NAMES.iter().map(|name| name.to_string()).collect();
                Self::new(&defaults, show_ignored)
            }
        }
    }

    /// True when the tree does not list the entry at `prefix` (a
    /// workspace-relative path whose last component is `name`).
    fn hides(&self, prefix: &str, name: &str) -> bool {
        !self.show_ignored && (name == ".DS_Store" || self.globs.is_match(prefix))
    }
}

/// Lazily loaded git rules of one watched root.
struct RuleMemo {
    root: PathBuf,
    outer: Outer,
    /// Rules per workspace-relative folder ("" is the root), loaded when a
    /// change below that folder first arrives; cleared on a rule file change.
    rules: HashMap<String, FolderRules>,
}

impl RuleMemo {
    fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            outer: ignore_rules::outer_rules(root),
            rules: HashMap::new(),
        }
    }

    /// Append the rules of `folder` (workspace-relative, `level` bytes long).
    fn push_rules(&mut self, chain: &mut Chain, folder: &str, level: usize) {
        let rules = match self.rules.get(folder) {
            Some(rules) => rules.clone(),
            None => {
                if self.rules.len() >= RULE_MEMO_LIMIT {
                    self.rules.clear();
                }
                let absolute = if folder.is_empty() {
                    self.root.clone()
                } else {
                    self.root.join(folder)
                };
                let rules = ignore_rules::folder_rules(&absolute);
                self.rules.insert(folder.to_string(), rules.clone());
                rules
            }
        };
        if !rules.is_empty() {
            chain.push((level, rules));
        }
    }

    /// No rule applies anywhere below this folder chain.
    fn idle(&self, chain: &Chain) -> bool {
        chain.is_empty() && self.outer.is_empty()
    }

    /// Build in `chain` the rules for the entries of `folder`; true when the
    /// git rules hide `folder` itself or a folder above it.
    fn load_chain(&mut self, chain: &mut Chain, folder: &str) -> bool {
        chain.clear();
        self.push_rules(chain, "", 0);
        let mut end = 0usize;
        for name in folder.split('/').filter(|name| !name.is_empty()) {
            end = if end == 0 {
                name.len()
            } else {
                end + 1 + name.len()
            };
            let prefix = &folder[..end];
            if !self.idle(chain) && ignore_rules::hidden(&self.outer, chain, prefix, true) {
                return true;
            }
            self.push_rules(chain, prefix, end);
        }
        false
    }

    /// True when the git rules hide `folder` or, with `entry` (a path below
    /// `folder` and its absolute path), that entry.
    fn hides(&mut self, chain: &mut Chain, folder: &str, entry: Option<(&str, &Path)>) -> bool {
        let hidden = self.load_chain(chain, folder);
        match entry {
            // The kind matters only for folder-only patterns ("logs/"); the
            // stat is skipped for the common folder without any rules. Like
            // the tree listing, a symlink to a folder is not a folder.
            Some((rel, path)) if !hidden && !self.idle(chain) => {
                let is_dir = std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir());
                ignore_rules::hidden(&self.outer, chain, rel, is_dir)
            }
            _ => hidden,
        }
    }
}

type Stamp = (Option<SystemTime>, u64);

/// A rebuild of the tracked set. It reads the repository index, which takes a
/// moment in a large repository, so it runs without holding the filter lock.
struct TrackedJob {
    root: PathBuf,
    /// The rules changed: rebuild even if the index did not move.
    force: bool,
    previous: Option<Stamp>,
}

impl TrackedJob {
    /// The new index stamp and tracked set; `None` when nothing moved.
    fn run(self) -> Option<TrackedSet> {
        let mut tracked = HashSet::new();
        let Ok(repo) = git2::Repository::discover(&self.root) else {
            return Some((None, tracked, None));
        };
        let git_dir = dunce::canonicalize(repo.path()).unwrap_or_else(|_| repo.path().to_path_buf());
        let index_path = git_dir.join("index");
        let stamp = index_stamp(&index_path);
        // A worktree or submodule (.git is a file) or an enclosing repository
        // keeps its index outside the watched root.
        let outside = (!index_path.starts_with(&self.root)).then_some(index_path);
        if !self.force && stamp == self.previous {
            return None;
        }
        let (Some(workdir), Ok(index)) = (repo.workdir(), repo.index()) else {
            return Some((stamp, tracked, outside));
        };
        let workdir = dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
        // The workspace can be a folder inside the repository.
        let Ok(prefix) = self.root.strip_prefix(&workdir) else {
            return Some((stamp, tracked, outside));
        };
        let prefix = prefix.to_string_lossy().replace('\\', "/");
        let mut memo = RuleMemo::new(&self.root);
        let mut chain = Chain::new();
        // Index entries are sorted, so one folder's files are contiguous and
        // its chain is built once.
        let mut folder = String::new();
        let mut folder_hidden = memo.load_chain(&mut chain, "");
        for entry in index.iter() {
            let Ok(path) = std::str::from_utf8(&entry.path) else {
                continue;
            };
            let rel = if prefix.is_empty() {
                path
            } else {
                match path
                    .strip_prefix(prefix.as_str())
                    .and_then(|rest| rest.strip_prefix('/'))
                {
                    Some(rel) => rel,
                    None => continue,
                }
            };
            let parent = rel.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("");
            if parent != folder {
                folder.clear();
                folder.push_str(parent);
                folder_hidden = memo.load_chain(&mut chain, parent);
            }
            if folder_hidden
                || (!memo.idle(&chain) && ignore_rules::hidden(&memo.outer, &chain, rel, false))
            {
                tracked.insert(rel.to_string());
            }
        }
        Some((stamp, tracked, outside))
    }
}

/// Index stamp, tracked set and the index path when it lies outside the root.
type TrackedSet = (Option<Stamp>, HashSet<String>, Option<PathBuf>);

fn index_stamp(path: &Path) -> Option<Stamp> {
    std::fs::metadata(path)
        .ok()
        .map(|metadata| (metadata.modified().ok(), metadata.len()))
}

/// Settings plus the git rule state of one watched root. The rule state is
/// filled lazily from the changes that arrive and survives `configure`.
struct WatchFilter {
    settings: WatchSettings,
    memo: RuleMemo,
    /// The repository's shared git dir when it lies outside the watched root
    /// (linked worktree, or a workspace inside a repository). The watcher
    /// also watches it, so external `git add` / commit / branch switches and
    /// `.git/info/exclude` edits still reach this workspace. `None` when the
    /// root is the repository top: its own recursive watch already covers
    /// `.git`.
    git_common: Option<PathBuf>,
    /// Scratch chain reused across events so filtering does not allocate.
    chain: Chain,
    /// Tracked files the git rules match. Git keeps tracking a file a rule
    /// matches, so its edits change Git status and must be reported.
    tracked: HashSet<String>,
    index_stamp: Option<Stamp>,
    /// The repository index when no watch event reports its writes.
    outside_index: Option<PathBuf>,
    /// The rules changed (or were never applied) since `tracked` was built.
    tracked_stale: bool,
}

type SharedFilter = Arc<Mutex<WatchFilter>>;

impl WatchFilter {
    fn new(root: &Path, settings: WatchSettings) -> Self {
        Self {
            settings,
            memo: RuleMemo::new(root),
            git_common: external_git_dir(root),
            chain: Chain::new(),
            tracked: HashSet::new(),
            index_stamp: None,
            outside_index: None,
            tracked_stale: true,
        }
    }

    /// Rule files are looked up below the same root the events are stripped by.
    fn set_root(&mut self, root: &Path) {
        if self.memo.root != root {
            self.memo = RuleMemo::new(root);
            self.git_common = external_git_dir(root);
            self.tracked_stale = true;
        }
    }

    fn set_settings(&mut self, settings: WatchSettings) {
        // While ignored files were shown the tracked set was not maintained.
        if self.settings.show_ignored && !settings.show_ignored {
            self.tracked_stale = true;
        }
        self.settings = settings;
    }

    /// A rule file changed: forget every loaded rule before the batch that
    /// carries the change is filtered, so files it un-hides are reported.
    fn rules_changed(&mut self) {
        self.memo = RuleMemo::new(&self.memo.root);
        self.tracked_stale = true;
    }

    /// Rule files above the workspace root are not watched, so they are
    /// re-checked per batch (a few stats; parsing is cached by mtime).
    fn refresh_outer(&mut self) {
        let outer = ignore_rules::outer_rules(&self.memo.root);
        if !outer.same(&self.memo.outer) {
            self.memo.outer = outer;
            self.tracked_stale = true;
        }
    }

    fn git_hides(&mut self, folder: &str, entry: Option<(&str, &Path)>) -> bool {
        let mut chain = std::mem::take(&mut self.chain);
        let hidden = self.memo.hides(&mut chain, folder, entry);
        self.chain = chain;
        hidden
    }

    fn tracked_job(&mut self, index_changed: bool) -> Option<TrackedJob> {
        if self.settings.show_ignored || !(index_changed || self.tracked_stale) {
            return None;
        }
        let force = std::mem::replace(&mut self.tracked_stale, false);
        Some(TrackedJob {
            root: self.memo.root.clone(),
            force,
            previous: self.index_stamp,
        })
    }

    fn install_tracked(&mut self, (stamp, tracked, outside): TrackedSet) {
        self.index_stamp = stamp;
        self.tracked = tracked;
        self.outside_index = outside;
    }

    /// An index outside the root is checked per batch with one stat.
    fn outside_index_moved(&self) -> bool {
        self.outside_index
            .as_deref()
            .is_some_and(|path| index_stamp(path) != self.index_stamp)
    }
}

/// The shared git dir of the repository a workspace root belongs to when that
/// dir lies *outside* the root: a linked worktree (.git there is a gitdir:
/// file), a submodule, or a workspace opened on a folder inside a repository.
/// The recursive watch of the root never reaches those files, so the watcher
/// also watches this dir to see external index/HEAD/ref/exclude changes.
/// None for a repository top whose .git is a directory (its own recursive
/// watch already covers it) and for folders outside any repository.
fn external_git_dir(root: &Path) -> Option<PathBuf> {
    let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let repo = git2::Repository::discover(&root).ok()?;
    let common = dunce::canonicalize(repo.commondir())
        .unwrap_or_else(|_| repo.commondir().to_path_buf());
    // A repository top's .git directory is already inside the watched root.
    if common.starts_with(&root) {
        None
    } else {
        Some(common)
    }
}

/// One running watcher and the filter its event callback reads.
struct WatchEntry {
    _debouncer: Watcher,
    /// Keeps the worktree dirty-flag cache coverage alive as long as this
    /// watcher runs; dropping the entry stops both.
    _coverage: crate::git::WatchCoverage,
    filter: SharedFilter,
}

/// Managed state: one recursive debounced watcher per open workspace root.
#[derive(Default)]
pub struct WatchState {
    watchers: Mutex<HashMap<PathBuf, WatchEntry>>,
}

impl WatchState {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, WatchEntry>> {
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
    fn insert(&self, root: PathBuf, entry: WatchEntry) -> bool {
        let mut watchers = self.lock();
        if watchers.contains_key(&root) {
            return false;
        }
        watchers.insert(root, entry);
        true
    }

    /// Swap the settings of a running watcher. Returns `false` for unknown roots.
    fn configure(&self, root: &Path, settings: WatchSettings) -> bool {
        let watchers = self.lock();
        let Some(entry) = watchers.get(root) else {
            return false;
        };
        entry
            .filter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .set_settings(settings);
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
    let canonical = dunce::canonicalize(trimmed)
        .map_err(|error| format!("This folder can no longer be watched ({error})"))?;
    if !canonical.is_dir() {
        return Err("Only folders can be watched".into());
    }
    if !crate::files::scope::is_allowed(&canonical) {
        return Err("This folder is outside the opened workspaces".into());
    }
    Ok(canonical)
}

/// Marker path reported for Git metadata changes (see `relative_event_path`).
const GIT_MARKER: &str = ".git";

/// Editor swap / backup / atomic-save leftovers: `file~`, `.#lock`,
/// `file.swp`, vim's numeric write probe. These are file names, so only the
/// last component is tested; a folder named `tmp` or `2024` holds real files.
fn is_editor_leftover(name: &str) -> bool {
    name.ends_with('~')
        || name.starts_with(".#")
        || name.starts_with(".~")
        || matches!(
            name.rsplit_once('.').map(|(_, extension)| extension),
            Some("swp" | "swx" | "tmp" | "temp")
        )
        || is_vim_write_probe(name)
}

/// Vim checks that a folder is writable with a file named 4913, trying 5036,
/// 5159, ... (4913 + 123n) while the name is taken.
fn is_vim_write_probe(name: &str) -> bool {
    name.bytes().all(|byte| byte.is_ascii_digit())
        && name
            .parse::<u64>()
            .map(|number| number >= 4913 && (number - 4913) % 123 == 0)
            .unwrap_or(false)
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
        // Worktree metadata: git worktree add/remove/lock rewrites files under
        // .git/worktrees/<name>/, and a removal can surface only the folder
        // event. Treat the whole subtree as metadata so the popover refreshes.
        || name == "worktrees"
}
/// Convert an absolute event path into a workspace-relative, forward-slash path.
/// Returns `None` for the root itself, for paths outside the root (a symlinked
/// sibling can surface here) and for paths the tree hides.
fn relative_event_path(root: &Path, path: &Path, filter: &mut WatchFilter) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let parts: Vec<_> = relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect();
    let last = parts.last()?;
    let joined = parts.join("/");
    // Git metadata is handled below whatever the tree settings say; only the
    // folders above it are subject to the tree's visibility.
    let git = parts
        .iter()
        .position(|name| name.eq_ignore_ascii_case(GIT_MARKER));
    // The tree lists an entry only when every folder above it is listed too.
    // Testing prefixes root-first lets a storm inside a hidden top-level folder
    // (cargo writing target/) stop at the first component. The prefixes are
    // slices of `joined`, so this allocates nothing per component.
    // Open tabs report whatever the tree shows; a rule file always reports so
    // the tree can re-list what it governs.
    let open = filter.settings.open.contains(joined.as_str());
    let mut end = 0usize;
    for (index, name) in parts[..git.unwrap_or(parts.len())].iter().enumerate() {
        if index > 0 {
            end += 1;
        }
        end += name.len();
        if !open && filter.settings.hides(&joined[..end], name) {
            return None;
        }
    }
    let git_rules = !open
        && !filter.settings.show_ignored
        && ignore_rules::rule_folder(&joined).is_none()
        && !filter.tracked.contains(joined.as_str());
    if let Some(index) = git {
        // Git rules apply to the folder that holds the repository metadata.
        if git_rules && filter.git_hides(&joined[..end], None) {
            return None;
        }
        if parts[index] == GIT_MARKER {
            let rest = &parts[index + 1..];
            // The exclude file is a rule file: report it by path so the tree
            // re-lists what it governs (`build_event` adds the Git marker).
            if rest.len() == 2 && rest[0] == "info" && rest[1] == "exclude" {
                return Some(joined);
            }
            // A command-line add/commit/branch switch only touches metadata
            // below .git; surface one marker so the renderer refreshes Git
            // without refreshing the file tree.
            if rest.is_empty() || rest.iter().any(|part| is_git_metadata(part)) {
                return Some(GIT_MARKER.to_string());
            }
        }
        return None;
    }
    if is_editor_leftover(last) {
        return None;
    }
    if git_rules {
        let folder = joined
            .rsplit_once('/')
            .map(|(folder, _)| folder)
            .unwrap_or("");
        if filter.git_hides(folder, Some((&joined, path))) {
            return None;
        }
    }
    Some(joined)
}

/// Apply the rule and index changes a batch carries before any of its paths
/// is filtered: a .gitignore edit and the files it un-hides often arrive
/// together. Returns a tracked-set rebuild to run outside the lock. This pass
/// only compares file names.
fn prepare_batch(
    root: &Path,
    events: &[DebouncedEvent],
    filter: &mut WatchFilter,
) -> Option<TrackedJob> {
    let mut rules_changed = false;
    let mut index_changed = false;
    for event in events {
        let Ok(relative) = event.path.strip_prefix(root) else {
            continue;
        };
        let name = relative.file_name().and_then(|name| name.to_str());
        if name == Some(ignore_rules::RULE_FILE) || relative.ends_with(ignore_rules::EXCLUDE_PATH) {
            // Events from an external shared git dir arrive as workspace-
            // relative .git/... paths, but the parsed exclude file is cached
            // under the real path the gitdir/commondir chain resolves to.
            if relative.ends_with(ignore_rules::EXCLUDE_PATH) {
                if let Some(real) = ignore_rules::exclude_path(root) {
                    ignore_rules::invalidate(&real);
                }
            }
            ignore_rules::invalidate(&event.path);
            rules_changed = true;
        } else if name == Some("index")
            && relative
                .components()
                .any(|part| part.as_os_str() == std::ffi::OsStr::new(GIT_MARKER))
        {
            index_changed = true;
        }
    }
    if rules_changed {
        filter.rules_changed();
    } else {
        filter.refresh_outer();
    }
    let index_changed = index_changed || filter.outside_index_moved();
    filter.tracked_job(index_changed)
}

/// One debounced batch end to end. The filter is locked per step, so a slow
/// index read never blocks `fs_watch_configure` on the main thread.
fn process_batch(
    workspace: &str,
    root: &Path,
    events: &[DebouncedEvent],
    filter: &Mutex<WatchFilter>,
) -> Option<FsChangeEvent> {
    let lock = || {
        filter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    let job = prepare_batch(root, events, &mut lock());
    if let Some(result) = job.and_then(TrackedJob::run) {
        lock().install_tracked(result);
    }
    build_event(workspace, root, events, &mut lock())
}

/// Collapse one debounced batch into a single renderer event.
fn build_event(
    workspace: &str,
    root: &Path,
    events: &[DebouncedEvent],
    filter: &mut WatchFilter,
) -> Option<FsChangeEvent> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut paths: Vec<String> = Vec::new();
    let mut git_marker = false;
    let mut total = 0usize;
    let mut existing = 0usize;

    for event in events {
        let Some(relative) = relative_event_path(root, &event.path, filter) else {
            continue;
        };
        if !seen.insert(relative.clone()) {
            continue;
        }
        total += 1;
        if event.path.exists() {
            existing += 1;
        }
        if relative == GIT_MARKER {
            git_marker = true;
            continue;
        }
        // Exclude rules also change which files Git lists as untracked.
        if relative.ends_with(ignore_rules::EXCLUDE_PATH) {
            git_marker = true;
        }
        if paths.len() < MAX_PATHS {
            paths.push(relative);
        }
    }
    // Batches arrive in hash order, so a capped batch (a large checkout) could
    // drop the marker and Git would never refresh. It always keeps a slot.
    if git_marker {
        paths.truncate(MAX_PATHS - 1);
        paths.push(GIT_MARKER.to_string());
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

/// Fold raw backend events into a single namespace: events from the shared
/// git dir outside the root become workspace-relative `.git/...` paths so the
/// existing filter maps them to the git refresh marker / exclude rule. Events
/// already below the root (and anything outside the common dir) pass through.
fn fold_git_dir_events(
    root: &Path,
    git_common: Option<&Path>,
    events: Vec<DebouncedEvent>,
) -> Vec<DebouncedEvent> {
    let Some(common) = git_common else {
        return events;
    };
    events
        .into_iter()
        .map(|event| match event.path.strip_prefix(common) {
            Ok(rel) => DebouncedEvent::new(root.join(GIT_MARKER).join(rel), event.kind),
            Err(_) => event,
        })
        .collect()
}

/// Build a recursive debounced watcher for `root` and forward batches to `emit`.
///
/// Also watches the other worktrees of the same repository (best effort) so a
/// file change in an unopened linked checkout still invalidates its cached
/// dirty flag. Events outside `root` never reach `emit`: the filter drops
/// them; they only evict cache entries.
///
/// Kept free of Tauri types so it can be unit-tested without a GUI event loop.
/// Returns the coverage guard the caller must keep alive with the watcher.
fn watch_workspace<F>(
    root: &Path,
    filter: SharedFilter,
    emit: F,
) -> Result<(Watcher, crate::git::WatchCoverage), String>
where
    F: Fn(FsChangeEvent) + Send + 'static,
{
    // FSEvents reports the *resolved* path, so strip against the canonical root
    // even if a caller passed a symlinked one (macOS `/var` → `/private/var`).
    let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let workspace = root.to_string_lossy().to_string();
    let root_for_events = root.clone();
    let git_common = {
        let mut guard = filter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.set_root(&root);
        guard.git_common.clone()
    };
    let root_for_git = root.clone();
    let git_for_events = git_common.clone();
    let mut debouncer = new_debouncer(DEBOUNCE, move |result: DebounceEventResult| match result {
        Ok(events) => {
            crate::git::blame_invalidate_paths(events.iter().map(|event| event.path.as_path()));
            // Raw paths, before folding: the cache knows each worktree root
            // and the per-worktree/shared git dirs, and an edit in a sibling
            // worktree is outside this workspace root on purpose.
            crate::git::worktree_cache_invalidate_paths(
                events.iter().map(|event| event.path.as_path()),
            );
            // Events from the shared git dir outside the workspace are folded
            // into workspace-relative .git/... paths, so one filter maps both
            // sources onto the same git refresh marker and exclude rule. The
            // per-worktree git dir lives inside that common dir
            // (.git/worktrees/<name>), so its index/HEAD events translate too.
            let events = fold_git_dir_events(&root_for_git, git_for_events.as_deref(), events);
            // Locked per batch step, not per event: a settings change applies
            // to the next batch.
            if let Some(event) = process_batch(&workspace, &root_for_events, &events, &filter) {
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
    // The other worktrees of this repository: their dirty flags are shown in
    // the branch popover even when the checkout is not open as a workspace.
    // Watching them is best effort and read-only; a failure only means that
    // worktree is not cached (its flag is walked fresh each listing).
    let worktrees = crate::git::worktree_watch_roots(&root);
    let exact = worktrees.iter().any(|worktree| worktree == &root);
    let mut covered = vec![root.clone()];
    if exact {
        for worktree in &worktrees {
            if worktree == &root {
                continue;
            }
            if debouncer
                .watcher()
                .watch(worktree, RecursiveMode::Recursive)
                .is_ok()
            {
                covered.push(worktree.clone());
            }
        }
    }
    if let Some(common) = &git_common {
        // Best effort: an unwatchable git dir must not take the workspace
        // watcher down; the app still refreshes on its own writes and on focus.
        let _ = debouncer.watcher().watch(common, RecursiveMode::Recursive);
    }

    // Only worktrees whose full root is watched may serve cached flags: a
    // workspace opened on a subfolder is watched, but its parent checkout is
    // not covered outside that subfolder and must keep walking fresh.
    let covered = if exact {
        covered
    } else {
        Vec::new()
    };
    Ok((debouncer, crate::git::WatchCoverage::new(covered)))
}

/// Start watching an opened workspace. Duplicate starts are idempotent; one
/// that carries tree settings applies them to the running watcher.
///
/// `ignore`/`show_ignored` are the tree's effective ignore patterns and its
/// "show ignored files" switch; `open` lists the absolute paths of open tabs
/// below this root. Without them the default pattern list applies.
#[tauri::command]
pub fn fs_watch_start(
    app: AppHandle,
    state: State<'_, WatchState>,
    path: String,
    ignore: Option<Vec<String>>,
    show_ignored: Option<bool>,
    open: Option<Vec<String>>,
) -> Result<(), String> {
    let root = canonical_workspace(&path)?;
    let configured = ignore.is_some() || show_ignored.is_some() || open.is_some();
    let settings = WatchSettings::from_args(ignore, show_ignored).with_open(
        &root,
        &path,
        open.unwrap_or_default(),
    );
    // Cheap pre-check before spawning a debouncer thread per call.
    if state.lock().contains_key(&root) {
        if configured {
            state.configure(&root, settings);
        }
        return Ok(());
    }
    let filter: SharedFilter = Arc::new(Mutex::new(WatchFilter::new(&root, settings.clone())));
    let handle = app.clone();
    let (debouncer, coverage) = watch_workspace(&root, filter.clone(), move |event| {
        let _ = handle.emit(FS_CHANGE_EVENT, event);
    })?;
    // A concurrent start won the race: ours is dropped (and stopped) here, and
    // the winner takes this call's settings so they are not lost.
    let entry = WatchEntry {
        _debouncer: debouncer,
        _coverage: coverage,
        filter,
    };
    if !state.insert(root.clone(), entry) && configured {
        state.configure(&root, settings);
    }
    Ok(())
}

/// Follow a change of the tree's ignore patterns, its "show ignored files"
/// switch or the open tabs without restarting the watcher. `open` omitted
/// keeps the current tab list. Unknown roots are a no-op, like
/// `fs_watch_stop`: the next start carries the settings anyway.
#[tauri::command]
pub fn fs_watch_configure(
    state: State<'_, WatchState>,
    path: String,
    ignore: Vec<String>,
    show_ignored: bool,
    open: Option<Vec<String>>,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let root = dunce::canonicalize(trimmed).unwrap_or_else(|_| PathBuf::from(trimmed));
    let mut settings = WatchSettings::new(&ignore, show_ignored);
    match open {
        Some(open) => settings = settings.with_open(&root, trimmed, open),
        None => {
            if let Some(entry) = state.lock().get(&root) {
                let filter = entry
                    .filter
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                settings.open = filter.settings.open.clone();
            }
        }
    }
    state.configure(&root, settings);
    Ok(())
}

/// Stop watching a workspace. Safe to call for unknown paths.
#[tauri::command]
pub fn fs_watch_stop(state: State<'_, WatchState>, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let root = dunce::canonicalize(trimmed).unwrap_or_else(|_| PathBuf::from(trimmed));
    state.stop(&root);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify_debouncer_mini::DebouncedEventKind;
    use std::sync::mpsc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn with(root: &Path, settings: WatchSettings) -> WatchFilter {
        WatchFilter::new(root, settings)
    }

    fn defaults(root: &Path) -> WatchFilter {
        with(root, WatchSettings::from_args(None, None))
    }

    fn shared(filter: WatchFilter) -> SharedFilter {
        Arc::new(Mutex::new(filter))
    }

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
        let mut filter = defaults(&root);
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
                relative_event_path(&root, &root.join(path), &mut filter).is_none(),
                "{path} should be ignored"
            );
        }
        for path in [
            ".git/index",
            ".git/HEAD",
            ".git/refs/heads/main",
            ".git",
            ".git/worktrees",
            ".git/worktrees/review",
            ".git/worktrees/review/index",
            ".git/worktrees/review/gitdir",
        ] {
            assert_eq!(
                relative_event_path(&root, &root.join(path), &mut filter),
                Some(".git".to_string()),
                "{path} should surface as the git refresh marker"
            );
        }
        assert_eq!(
            relative_event_path(&root, &root.join("src/main.rs"), &mut filter),
            Some("src/main.rs".to_string())
        );
        // Leftover rules describe file names, not the folders above them.
        for path in [
            "notes/2024/jan.md",
            "notes/2024",
            "01/intro.md",
            "tmp/scratch.md",
            "temp/a.md",
            "build.tmp/log.md",
            "chapter~/draft.md",
        ] {
            assert_eq!(
                relative_event_path(&root, &root.join(path), &mut filter),
                Some(path.to_string()),
                "{path} should be reported"
            );
        }
        for path in ["src/5036", "src/notes.md.tmp", "src/.notes.md.swp", "4913"] {
            assert!(
                relative_event_path(&root, &root.join(path), &mut filter).is_none(),
                "{path} should be ignored"
            );
        }
        // Metadata of a nested repository refreshes Git too; its objects do not.
        assert_eq!(
            relative_event_path(&root, &root.join("vendor/lib/.git/index"), &mut filter),
            Some(".git".to_string())
        );
        assert!(
            relative_event_path(&root, &root.join("vendor/lib/.git/objects/ab"), &mut filter)
                .is_none()
        );
        // The root itself is not a file change.
        assert!(relative_event_path(&root, &root, &mut filter).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn filter_follows_the_tree_patterns() {
        let root = unique_dir("patterns");
        let report = |filter: &mut WatchFilter, path: &str| {
            relative_event_path(&root, &root.join(path), filter)
        };

        // Only what the tree hides is dropped: a custom list without "target".
        let mut custom = with(
            &root,
            WatchSettings::new(&["build".to_string(), "*.d".to_string()], false),
        );
        for path in [
            "build/main.go",
            "pkg/build/gen.go",
            "x.d/file.go",
            "x.d",
            "src/.DS_Store",
        ] {
            assert!(
                report(&mut custom, path).is_none(),
                "{path} should be hidden"
            );
        }
        for path in [
            "target/debug/app",
            "node_modules/pkg/index.js",
            "src/main.go",
        ] {
            assert_eq!(
                report(&mut custom, path),
                Some(path.to_string()),
                "{path} should be reported"
            );
        }

        // A name removed from the defaults (a Go repo whose build/ holds sources).
        let without_build: Vec<String> = IGNORED_NAMES
            .iter()
            .filter(|name| **name != "build")
            .map(|name| name.to_string())
            .collect();
        let mut removed = with(&root, WatchSettings::new(&without_build, false));
        assert_eq!(
            report(&mut removed, "build/gen.go"),
            Some("build/gen.go".to_string())
        );
        assert!(report(&mut removed, "node_modules/pkg/index.js").is_none());
        assert!(report(&mut defaults(&root), "build/gen.go").is_none());

        // Showing ignored files hides nothing the tree lists.
        let mut shown = with(&root, WatchSettings::from_args(None, Some(true)));
        for path in [
            "node_modules/pkg/index.js",
            "target/debug/app",
            "src/.DS_Store",
            ".vscode/settings.json",
        ] {
            assert_eq!(
                report(&mut shown, path),
                Some(path.to_string()),
                "{path} should be reported"
            );
        }
        // Editor leftovers and the .git rules do not depend on the tree settings.
        assert!(report(&mut shown, "src/main.swp").is_none());
        for filter in [&mut shown, &mut custom, &mut removed] {
            assert_eq!(report(filter, ".git/index"), Some(".git".to_string()));
            assert_eq!(
                report(filter, "vendor/lib/.git/HEAD"),
                Some(".git".to_string())
            );
            assert!(report(filter, ".git/objects/ab/cdef").is_none());
        }
        // Metadata of a repository inside a hidden folder stays hidden.
        assert!(report(&mut defaults(&root), "node_modules/pkg/.git/index").is_none());
        assert_eq!(
            report(&mut shown, "node_modules/pkg/.git/index"),
            Some(".git".to_string())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    fn any_event(path: PathBuf) -> DebouncedEvent {
        DebouncedEvent::new(path, DebouncedEventKind::Any)
    }

    #[test]
    fn git_rules_follow_the_tree() {
        let root = dunce::canonicalize(unique_dir("git-rules")).unwrap();
        std::fs::create_dir_all(root.join("pkg/gen")).unwrap();
        std::fs::create_dir_all(root.join(".git/info")).unwrap();
        std::fs::write(root.join(".gitignore"), "bin/\n*.log\n").unwrap();
        std::fs::write(root.join("pkg/.gitignore"), "gen/\n").unwrap();
        std::fs::write(root.join(".git/info/exclude"), "scratch.md\n").unwrap();
        let report = |filter: &mut WatchFilter, path: &str| {
            relative_event_path(&root, &root.join(path), filter)
        };

        let mut filter = defaults(&root);
        for path in [
            "bin/app",
            "a.log",
            "pkg/b.log",
            "pkg/gen/x.go",
            "scratch.md",
        ] {
            assert!(
                report(&mut filter, path).is_none(),
                "{path} should be hidden"
            );
        }
        for path in [
            "src/main.go",
            "gen/x.go",
            ".gitignore",
            "pkg/.gitignore",
            ".git/info/exclude",
        ] {
            assert_eq!(
                report(&mut filter, path),
                Some(path.to_string()),
                "{path} should be reported"
            );
        }

        // Open tabs report even below hidden folders.
        let open = vec![
            path_string(&root.join("bin/app")),
            path_string(&root.join("node_modules/m.js")),
        ];
        let mut tabs = with(
            &root,
            WatchSettings::from_args(None, None).with_open(&root, "", open),
        );
        assert_eq!(report(&mut tabs, "bin/app"), Some("bin/app".to_string()));
        assert_eq!(
            report(&mut tabs, "node_modules/m.js"),
            Some("node_modules/m.js".to_string())
        );
        assert!(report(&mut tabs, "bin/other").is_none());

        // Showing ignored files bypasses the git rules too.
        let mut shown = with(&root, WatchSettings::from_args(None, Some(true)));
        assert_eq!(
            report(&mut shown, "pkg/gen/x.go"),
            Some("pkg/gen/x.go".to_string())
        );

        // Editing a rule file un-hides what it governs in the same batch, and
        // the exclude file also refreshes Git.
        std::fs::write(root.join("pkg/.gitignore"), "old/\n").unwrap();
        let events = vec![
            any_event(root.join("pkg/gen/x.go")),
            any_event(root.join("pkg/.gitignore")),
            any_event(root.join(".git/info/exclude")),
        ];
        let filter = Mutex::new(filter);
        let event = process_batch("/workspace", &root, &events, &filter).expect("event");
        for path in [
            "pkg/gen/x.go",
            "pkg/.gitignore",
            ".git/info/exclude",
            ".git",
        ] {
            assert!(
                event.paths.iter().any(|item| item == path),
                "{path}: {:?}",
                event.paths
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn folder_only_rules_skip_symlinks_like_the_tree() {
        let root = dunce::canonicalize(unique_dir("symlink-rules")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("cache")).unwrap();
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::os::unix::fs::symlink(root.join("target"), root.join("linked")).unwrap();
        std::fs::write(root.join(".gitignore"), "cache/
linked/
").unwrap();
        let mut filter = defaults(&root);
        assert!(relative_event_path(&root, &root.join("cache"), &mut filter).is_none());
        // fs_list_dir lists the link (it is not a folder), so its events report.
        assert_eq!(
            relative_event_path(&root, &root.join("linked"), &mut filter),
            Some("linked".to_string())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn workspace_rules_follow_git_inside_and_outside_a_repository() {
        // A folder inside a repository: the top's rules and exclude apply.
        let repo = dunce::canonicalize(unique_dir("outer-repo")).unwrap();
        git2::Repository::init(&repo).unwrap();
        std::fs::create_dir_all(repo.join(".git/info")).unwrap();
        std::fs::write(repo.join(".gitignore"), "app/secret.txt\n*.log\n").unwrap();
        std::fs::write(repo.join(".git/info/exclude"), "scratch.md\n").unwrap();
        let root = repo.join("app");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let mut filter = defaults(&root);
        for path in ["secret.txt", "a.log", "src/b.log", "scratch.md"] {
            assert!(
                relative_event_path(&root, &root.join(path), &mut filter).is_none(),
                "{path} should be hidden"
            );
        }
        assert_eq!(
            relative_event_path(&root, &root.join("src/x.go"), &mut filter),
            Some("src/x.go".to_string())
        );

        // A folder outside any repository applies its own .gitignore files.
        let plain = dunce::canonicalize(unique_dir("plain-rules")).unwrap();
        std::fs::write(plain.join(".gitignore"), "out.txt\n").unwrap();
        let mut filter = defaults(&plain);
        assert!(relative_event_path(&plain, &plain.join("out.txt"), &mut filter).is_none());
        assert_eq!(
            relative_event_path(&plain, &plain.join("keep.txt"), &mut filter),
            Some("keep.txt".to_string())
        );
        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&plain);
    }

    #[test]
    fn tracked_files_report_even_when_a_rule_matches() {
        let root = dunce::canonicalize(unique_dir("tracked")).unwrap();
        let repo = git2::Repository::init(&root).unwrap();
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join("bin/tool.sh"), "echo").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("bin/tool.sh")).unwrap();
        index.write().unwrap();
        std::fs::write(root.join(".gitignore"), "bin/\n").unwrap();

        let filter = Mutex::new(defaults(&root));
        let events = vec![
            any_event(root.join("bin/tool.sh")),
            any_event(root.join("bin/out.o")),
        ];
        let event = process_batch("/workspace", &root, &events, &filter).expect("event");
        assert_eq!(event.paths, vec!["bin/tool.sh".to_string()]);

        // `git add -f`: the index batch updates the tracked set before the
        // file's own change in the same batch is filtered.
        std::fs::write(root.join("bin/new.sh"), "echo").unwrap();
        index.add_path(Path::new("bin/new.sh")).unwrap();
        index.write().unwrap();
        let events = vec![
            any_event(root.join("bin/new.sh")),
            any_event(root.join(".git/index")),
        ];
        let event = process_batch("/workspace", &root, &events, &filter).expect("event");
        assert!(
            event.paths.iter().any(|path| path == "bin/new.sh"),
            "{:?}",
            event.paths
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn tracked_set_rebuilds_when_the_index_is_outside_the_root() {
        // A workspace inside a repository: no event reports .git/index.
        let top = dunce::canonicalize(unique_dir("outside-index")).unwrap();
        let repo = git2::Repository::init(&top).unwrap();
        let root = top.join("app");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join(".gitignore"), "bin/
").unwrap();
        std::fs::write(root.join("bin/new.sh"), "echo").unwrap();

        let filter = Mutex::new(defaults(&root));
        let events = vec![any_event(root.join("bin/new.sh"))];
        assert!(process_batch("/workspace", &root, &events, &filter).is_none());

        // `git add -f app/bin/new.sh` from outside the workspace.
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("app/bin/new.sh")).unwrap();
        index.write().unwrap();
        let event = process_batch("/workspace", &root, &events, &filter).expect("event");
        assert_eq!(event.paths, vec!["bin/new.sh".to_string()]);
        let _ = std::fs::remove_dir_all(&top);
    }

    fn path_string(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    #[test]
    fn patterns_match_workspace_relative_paths_only() {
        // A workspace below a folder named like a pattern still reports changes.
        let parent = unique_dir("relative");
        let root = parent.join("build").join("app");
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(
            relative_event_path(&root, &root.join("src/main.go"), &mut defaults(&root)),
            Some("src/main.go".to_string())
        );
        let _ = std::fs::remove_dir_all(&parent);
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

        let event = build_event("/workspace", &root, &events, &mut defaults(&root)).expect("event");
        assert_eq!(event.paths.len(), MAX_PATHS);
        assert_eq!(event.paths[0], "file-0.md");
        assert_eq!(event.kind, "deleted");
        let unique: HashSet<&String> = event.paths.iter().collect();
        assert_eq!(unique.len(), event.paths.len());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn git_marker_survives_the_path_cap() {
        let root = unique_dir("marker-cap");
        let mut events: Vec<DebouncedEvent> = (0..(MAX_PATHS + 50))
            .map(|index| {
                DebouncedEvent::new(
                    root.join(format!("file-{index}.md")),
                    DebouncedEventKind::Any,
                )
            })
            .collect();
        // Debounced batches come out of a HashMap: the marker can be last.
        events.push(DebouncedEvent::new(
            root.join(".git/index"),
            DebouncedEventKind::Any,
        ));
        let event = build_event("/workspace", &root, &events, &mut defaults(&root)).expect("event");
        assert_eq!(event.paths.len(), MAX_PATHS);
        assert!(event.paths.iter().any(|path| path == ".git"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn debouncer_batches_a_file_write_into_one_event() {
        let root = unique_dir("debounce");
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let (watcher, _coverage) = watch_workspace(&root, shared(defaults(&root)), move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");

        // Two writes inside the debounce window must produce one batch.
        std::fs::write(root.join("note.md"), "first").unwrap();
        std::fs::write(root.join("note.md"), "second").unwrap();

        let event = receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("expected a debounced fs change event");
        let canonical = dunce::canonicalize(&root).unwrap_or_else(|_| root.clone());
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
        let (watcher, _coverage) = watch_workspace(&root, shared(defaults(&root)), move |event| {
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

    #[test]
    fn configure_updates_a_running_watcher() {
        let root = unique_dir("configure");
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        let canonical = dunce::canonicalize(&root).unwrap_or_else(|_| root.clone());
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let filter = shared(defaults(&root));
        let (watcher, _coverage) = watch_workspace(&root, filter.clone(), move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");
        let state = WatchState::default();
        assert!(state.insert(
            canonical.clone(),
            WatchEntry {
                _debouncer: watcher,
                _coverage,
                filter,
            },
        ));
        assert!(!state.configure(&root.join("elsewhere"), WatchSettings::new(&[], true)));
        // No restart: the running watcher reads the new filter on its next batch.
        assert!(state.configure(&canonical, WatchSettings::new(&[], true)));

        std::fs::write(root.join("node_modules/pkg.js"), "x").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut seen = false;
        while std::time::Instant::now() < deadline && !seen {
            if let Ok(event) = receiver.recv_timeout(Duration::from_millis(500)) {
                seen = event.paths.iter().any(|path| path == "node_modules/pkg.js");
            }
        }
        assert!(
            seen,
            "a shown folder must report its changes after configure"
        );
        state.stop_all();
        while receiver.try_recv().is_ok() {}
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A linked worktree's git dir and index live in the main repository's
    /// .git/worktrees/<name>; the root's recursive watch never sees them.
    #[test]
    fn external_git_dir_points_at_the_shared_common_dir_for_a_linked_worktree() {
        let main = dunce::canonicalize(unique_dir("wt-common")).unwrap();
        let repo = git2::Repository::init(&main).unwrap();
        {
            let mut config = repo.config().unwrap();
            config.set_str("user.name", "Test Author").unwrap();
            config.set_str("user.email", "test@example.com").unwrap();
        }
        std::fs::write(main.join("a.txt"), "one\n").unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.com").unwrap();
        let commit_id = {
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "base", &tree, &[]).unwrap()
        };
        {
            let commit = repo.find_commit(commit_id).unwrap();
            repo.branch("wt-branch", &commit, false).unwrap();
        }
        let parent = unique_dir("wt-common-parent");
        let linked = dunce::canonicalize(&parent).unwrap().join("linked");
        {
            let head = repo.find_reference("refs/heads/wt-branch").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&head));
            repo.worktree("linked", &linked, Some(&options)).unwrap();
        }
        // The main worktree's .git is a directory inside the root: the
        // recursive watch already covers it, so no second watch is added.
        assert_eq!(external_git_dir(&main), None);
        // The linked worktree's common dir is outside its root.
        let common = external_git_dir(&linked).expect("linked worktree common dir");
        assert_eq!(common, main.join(".git"));
        // A folder inside the main repository: its index is outside as well.
        let sub = main.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(external_git_dir(&sub), Some(main.join(".git")));
        // A folder outside any repository has nothing extra to watch.
        let plain = unique_dir("wt-common-plain");
        assert_eq!(external_git_dir(&plain), None);

        // Its index / HEAD events translate onto the workspace git marker; a
        // per-worktree state file (MERGE_HEAD) does too, object churn does not.
        let folded = fold_git_dir_events(
            &linked,
            Some(&common),
            vec![
                any_event(common.join("worktrees")),
                any_event(common.join("worktrees/linked")),
                any_event(common.join("worktrees/linked/index")),
                any_event(common.join("worktrees/linked/HEAD")),
                any_event(common.join("worktrees/linked/MERGE_HEAD")),
                any_event(common.join("worktrees/linked/gitdir")),
                any_event(common.join("info/exclude")),
                any_event(common.join("objects/ab/cdef")),
                any_event(linked.join("src/main.go")),
                any_event(linked.join(".git")),
            ],
        );
        let filter = Mutex::new(defaults(&linked));
        let event = process_batch("/workspace", &linked, &folded, &filter).expect("event");
        assert!(
            event.paths.iter().any(|path| path == ".git"),
            "git metadata change must emit the marker: {:?}",
            event.paths
        );
        assert!(
            event.paths.iter().any(|path| path == "src/main.go"),
            "worktree file change still reports: {:?}",
            event.paths
        );
        assert!(
            !event.paths.iter().any(|path| path.contains("objects")),
            "object churn stays out: {:?}",
            event.paths
        );

        // An exclude edit made through the shared dir is a rule file: the
        // files it un-hides report in the same batch and Git refreshes.
        std::fs::create_dir_all(common.join("info")).unwrap();
        std::fs::write(common.join("info/exclude"), "scratch.md\n").unwrap();
        // A new rule file is announced by its own event; the following batch
        // sees the snapshot from before the edit, the next one after it.
        let announce = fold_git_dir_events(
            &linked,
            Some(&common),
            vec![any_event(common.join("info/exclude"))],
        );
        let _ = process_batch("/workspace", &linked, &announce, &filter);
        // The exclude file exists now; start from a filter that has seen it.
        let filter = Mutex::new(defaults(&linked));
        std::fs::write(linked.join("scratch.md"), "x").unwrap();
        let hidden_batch = fold_git_dir_events(
            &linked,
            Some(&common),
            vec![any_event(linked.join("scratch.md"))],
        );
        assert!(
            process_batch("/workspace", &linked, &hidden_batch, &filter).is_none(),
            "scratch.md is hidden by the shared exclude before the edit"
        );
        std::fs::write(common.join("info/exclude"), "only-other.md\n").unwrap();
        let batch = fold_git_dir_events(
            &linked,
            Some(&common),
            vec![
                any_event(linked.join("scratch.md")),
                any_event(common.join("info/exclude")),
            ],
        );
        let event = process_batch("/workspace", &linked, &batch, &filter).expect("event");
        assert!(
            event.paths.iter().any(|path| path == "scratch.md"),
            "rule edit reports governed paths: {:?}",
            event.paths
        );
        assert!(
            event.paths.iter().any(|path| path == ".git"),
            "exclude edit refreshes git: {:?}",
            event.paths
        );

        let _ = std::fs::remove_dir_all(&parent);
        let _ = std::fs::remove_dir_all(&main);
        let _ = std::fs::remove_dir_all(&plain);
    }

    /// A live watcher on a linked worktree reports an external git command
    /// that only touches the shared git dir (no worktree file changed).
    #[test]
    fn linked_worktree_external_git_metadata_reaches_the_watcher() {
        let main = dunce::canonicalize(unique_dir("wt-live")).unwrap();
        let repo = git2::Repository::init(&main).unwrap();
        {
            let mut config = repo.config().unwrap();
            config.set_str("user.name", "Test Author").unwrap();
            config.set_str("user.email", "test@example.com").unwrap();
        }
        std::fs::write(main.join("a.txt"), "one\n").unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.com").unwrap();
        let commit_id = {
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "base", &tree, &[]).unwrap()
        };
        {
            let commit = repo.find_commit(commit_id).unwrap();
            repo.branch("wt-branch", &commit, false).unwrap();
        }
        let parent = unique_dir("wt-live-parent");
        let linked = dunce::canonicalize(&parent).unwrap().join("linked");
        {
            let head = repo.find_reference("refs/heads/wt-branch").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&head));
            repo.worktree("linked", &linked, Some(&options)).unwrap();
        }
        assert_eq!(external_git_dir(&linked), Some(main.join(".git")));
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let (watcher, _coverage) = watch_workspace(&linked, shared(defaults(&linked)), move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");
        // Clear anything the start itself produced.
        std::thread::sleep(Duration::from_millis(400));
        while receiver.try_recv().is_ok() {}

        // Like an external `git add a.txt`: only the index in the shared git
        // dir moves; no file below the worktree root is touched.
        let linked_repo = git2::Repository::open(&linked).unwrap();
        let mut index = linked_repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.write().unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut marker_seen = false;
        while std::time::Instant::now() < deadline {
            if let Ok(event) = receiver.recv_timeout(Duration::from_millis(500)) {
                if event.paths.iter().any(|path| path == ".git") {
                    marker_seen = true;
                    break;
                }
            }
        }
        assert!(
            marker_seen,
            "an external index write in the linked worktree git dir must emit the .git marker"
        );
        while receiver.try_recv().is_ok() {}
        drop(watcher);
        let _ = std::fs::remove_dir_all(&parent);
        let _ = std::fs::remove_dir_all(&main);
    }

    /// A workspace opened on the main checkout also covers its linked
    /// worktrees (best effort), so an edit in an unopened linked checkout
    /// evicts only that worktree's cached dirty flag and never emits an event
    /// for the main workspace.
    #[test]
    fn sibling_worktree_edits_invalidate_only_the_sibling_cache_entry() {
        let main = dunce::canonicalize(unique_dir("wt-cache-main")).unwrap();
        // `git_branches_sync` (like every read command) requires the opened
        // root to be registered; only the main checkout is a workspace here.
        crate::files::scope::register(&main);
        let repo = git2::Repository::init(&main).unwrap();
        {
            let mut config = repo.config().unwrap();
            config.set_str("user.name", "Test Author").unwrap();
            config.set_str("user.email", "test@example.com").unwrap();
        }
        std::fs::write(main.join("a.txt"), "one\n").unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.com").unwrap();
        let commit_id = {
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "base", &tree, &[]).unwrap()
        };
        {
            let commit = repo.find_commit(commit_id).unwrap();
            repo.branch("wt-branch", &commit, false).unwrap();
        }
        let parent = unique_dir("wt-cache-parent");
        let linked = dunce::canonicalize(&parent).unwrap().join("linked");
        {
            let head = repo.find_reference("refs/heads/wt-branch").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&head));
            repo.worktree("linked", &linked, Some(&options)).unwrap();
        }
        let linked = dunce::canonicalize(&linked).unwrap();
        let (sender, receiver) = mpsc::channel::<FsChangeEvent>();
        let (watcher, _coverage) = watch_workspace(&main, shared(defaults(&main)), move |event| {
            let _ = sender.send(event);
        })
        .expect("watcher starts");
        // Let the start-up events drain.
        std::thread::sleep(Duration::from_millis(400));
        while receiver.try_recv().is_ok() {}

        assert!(crate::git::worktree_cache_is_covered(&main));
        assert!(
            crate::git::worktree_cache_is_covered(&linked),
            "the linked worktree root must be covered by the main workspace's watcher"
        );
        let list = |workspace: &Path| {
            crate::git::git_branches_sync(workspace.to_string_lossy().to_string(), None)
                .expect("branches")
                .worktrees
        };
        crate::git::worktree_cache_reset_scans(&[&main, &linked]);
        let first = list(&main);
        assert!(first.iter().all(|worktree| !worktree.dirty));
        assert_eq!(crate::git::worktree_cache_scans_for(&main), 1);
        assert_eq!(crate::git::worktree_cache_scans_for(&linked), 1);
        crate::git::worktree_cache_reset_scans(&[&main, &linked]);
        assert!(list(&main).iter().all(|worktree| !worktree.dirty));
        assert_eq!(crate::git::worktree_cache_scans_for(&main), 0);
        assert_eq!(crate::git::worktree_cache_scans_for(&linked), 0);

        // A tracked edit in the unopened linked worktree: no index or HEAD
        // move. The cache must be evicted by the extra root's watcher.
        std::fs::write(linked.join("a.txt"), "edited in linked\n").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut dirty_linked = false;
        while std::time::Instant::now() < deadline {
            let rows = list(&main);
            if rows.iter().any(|worktree| worktree.name == "linked" && worktree.dirty) {
                dirty_linked = true;
                assert!(rows.iter().any(|worktree| worktree.is_main && !worktree.dirty));
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(dirty_linked, "an edit in the sibling worktree must reach its dirty flag");
        assert_eq!(
            crate::git::worktree_cache_scans_for(&main),
            0,
            "the main worktree's cached flag must survive the sibling edit"
        );
        // Sibling edits never reach the renderer for the opened workspace.
        while let Ok(event) = receiver.try_recv() {
            assert!(
                !event.paths.iter().any(|path| path == "a.txt"),
                "a sibling worktree edit must not be reported as a main-workspace change: {:?}",
                event.paths
            );
        }
        drop(watcher);
        let _ = std::fs::remove_dir_all(&parent);
        let _ = std::fs::remove_dir_all(&main);
    }
}
