//! In-memory cache for the per-worktree dirty flag shown in the branch popover.
//!
//! The flag answers "does `git status` have anything to say in this checkout?"
//! and a fresh answer means walking that checkout (index, worktree and ignore
//! rules). Repeating that walk for every worktree on every popover open or
//! watcher burst is what this cache removes: an entry is reused while
//!
//! * a running watcher covers the worktree root (so a file change in that
//!   checkout reaches [`invalidate_paths`] and drops the entry),
//! * the cheap metadata fingerprint matches: the index file, the resolved
//!   HEAD commit and the ignore-rule files (`.git/info/exclude`, local/global
//!   config, `core.excludesfile` / XDG ignore), and
//! * the entry is younger than [`TRUST_TTL`].
//!
//! Why not just the index mtime: the index only moves for staged content. A
//! tracked file edited in place, an untracked file appearing or a
//! `.gitignore` edit never touches it, yet each changes the answer. Those
//! arrive through the watcher, which covers every worktree of an opened
//! repository (see `files::watcher`). `HEAD` moving without the index (a soft
//! reset) and ignore-rule edits are caught by the fingerprint as well. A
//! worktree that is not watched is never cached; it falls back to a fresh walk
//! every time. The TTL is the last line of defence: FSEvents can coalesce or
//! lose events under heavy churn (the debouncer drops pathless rescans), so an
//! entry older than a minute is re-verified once instead of trusted forever.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use git2::{Oid, Repository};

/// Maximum time a cached flag is trusted without a fresh walk. Keeps the
/// common path (open popover, watcher refresh) cheap while bounding staleness
/// if an OS notification is lost.
const TRUST_TTL: Duration = Duration::from_secs(60);
/// Bound on remembered worktrees; enough for a few large repositories, small
/// enough that a long-running session cannot grow this without limit.
const MAX_ENTRIES: usize = 512;

/// Metadata stamp of one file: missing, or modification time, size and (on
/// Unix) inode, so an atomic replace that keeps the old timestamp still
/// reads as a change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    exists: bool,
    modified_ns: u128,
    len: u64,
    #[cfg(unix)]
    inode: u64,
}

impl FileStamp {
    fn capture(path: &Path) -> FileStamp {
        match std::fs::metadata(path) {
            Ok(meta) => FileStamp {
                exists: true,
                modified_ns: meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|duration| duration.as_nanos())
                    .unwrap_or(0),
                len: meta.len(),
                #[cfg(unix)]
                inode: {
                    use std::os::unix::fs::MetadataExt;
                    meta.ino()
                },
            },
            Err(_) => FileStamp {
                exists: false,
                modified_ns: 0,
                len: 0,
                #[cfg(unix)]
                inode: 0,
            },
        }
    }
}

/// Everything outside the worktree files that can change its status without
/// the watcher reporting a worktree path. Captured once per lookup; comparing
/// the whole value is the cache's metadata invalidation layer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Stamp {
    index: FileStamp,
    /// Resolved HEAD commit (detached or through its branch); `None` only for
    /// an unborn branch.
    head: Option<Oid>,
    rules: Vec<FileStamp>,
}

impl Stamp {
    /// Snapshot the cheap metadata of one worktree repository.
    pub(super) fn capture(repo: &Repository) -> Stamp {
        let common = repo.commondir();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|home| home.join(".config")));
        let global_config = std::env::var_os("GIT_CONFIG_GLOBAL")
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|home| home.join(".gitconfig")));
        let xdg_config = xdg.as_ref().map(|dir| dir.join("git").join("config"));
        let xdg_ignore = xdg.as_ref().map(|dir| dir.join("git").join("ignore"));
        // libgit2 reads `core.excludesfile` from the layered config; when it is
        // unset the XDG ignore file is the fallback. Both are stamped, and so
        // is the config that decides between them.
        let excludes_file = repo
            .config()
            .ok()
            .and_then(|config| config.get_string("core.excludesfile").ok())
            .map(|raw| match raw.strip_prefix("~/") {
                Some(rest) => home
                    .as_ref()
                    .map(|home| home.join(rest))
                    .unwrap_or_else(|| PathBuf::from(&raw)),
                None => PathBuf::from(&raw),
            })
            .or(xdg_ignore);
        let mut rules = vec![
            FileStamp::capture(&common.join("config")),
            // Optional per-worktree config (extensions.worktreeConfig).
            FileStamp::capture(&repo.path().join("config.worktree")),
            FileStamp::capture(&common.join("info").join("exclude")),
        ];
        if let Some(path) = global_config {
            rules.push(FileStamp::capture(&path));
        }
        if let Some(path) = xdg_config {
            rules.push(FileStamp::capture(&path));
        }
        if let Some(path) = excludes_file {
            rules.push(FileStamp::capture(&path));
        }
        Stamp {
            index: FileStamp::capture(&repo.path().join("index")),
            head: repo.head().ok().and_then(|head| head.target()),
            rules,
        }
    }
}

struct Entry {
    stamp: Stamp,
    /// Common git dir of the repository; a change to shared metadata below it
    /// (refs, `info/exclude`, config) can change every worktree of the repo.
    common: PathBuf,
    /// Git dir of this checkout: `common` for the main worktree,
    /// `common/worktrees/<name>` for a linked one. Events under this dir only
    /// affect this checkout; events under another worktree's dir do not.
    git_dir: PathBuf,
    dirty: bool,
    verified_at: Instant,
}

#[derive(Default)]
struct State {
    entries: HashMap<PathBuf, Entry>,
    /// Worktree roots currently covered by a watcher, reference-counted:
    /// several opened workspaces of one repository may each cover the same
    /// checkouts.
    coverage: HashMap<PathBuf, usize>,
    /// Per-root invalidation generation. A walk that started before an event
    /// for its root was handled must not store its possibly stale result.
    epochs: HashMap<PathBuf, u64>,
    /// `(common git dir, checkout git dir)` of covered roots, remembered
    /// before the first walk stores an entry. A walk in flight has no entry
    /// yet, but its invalidation still has to be exact: an unrelated temp
    /// file or another repository's write must not bump it.
    identities: HashMap<PathBuf, (PathBuf, PathBuf)>,
}

fn state() -> MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE
        .get_or_init(|| Mutex::new(State::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Serialises cacheable status walks against git write commands, while
/// letting the walks of one listing run in parallel. A shared read guard is
/// held for a walk, an exclusive write guard for a repository write; a walk
/// therefore never observes a half-applied checkout and caches that.
static WALK_GATE: RwLock<()> = RwLock::new(());

pub(crate) fn read_guard() -> std::sync::RwLockReadGuard<'static, ()> {
    WALK_GATE.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn write_guard() -> std::sync::RwLockWriteGuard<'static, ()> {
    WALK_GATE.write().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn bump(state: &mut State, root: &Path) {
    let epoch = state.epochs.entry(root.to_path_buf()).or_insert(0);
    *epoch = epoch.wrapping_add(1);
}

/// Invalidation generation of a covered root, read before walking it.
pub(super) fn epoch_for(root: &Path) -> u64 {
    state().epochs.get(root).copied().unwrap_or(0)
}

/// True when a running watcher reports file changes for this worktree root.
pub(crate) fn is_covered(worktree: &Path) -> bool {
    state().coverage.contains_key(worktree)
}

/// Cached flag for a covered worktree whose metadata fingerprint still
/// matches and whose entry is fresh. `None` means: walk the worktree.
pub(super) fn lookup(worktree: &Path, stamp: &Stamp) -> Option<bool> {
    let state = state();
    if !state.coverage.contains_key(worktree) {
        return None;
    }
    let entry = state.entries.get(worktree)?;
    if entry.stamp != *stamp || entry.verified_at.elapsed() >= TRUST_TTL {
        return None;
    }
    Some(entry.dirty)
}

/// Remember a freshly walked flag. Only covered worktrees are stored, so an
/// unwatched checkout never becomes trusted later just because another one in
/// the same repository is. `epoch` is the value read before the walk: if an
/// event for this root was handled meanwhile the result is dropped.
pub(super) fn store(
    worktree: &Path,
    common: &Path,
    git_dir: &Path,
    stamp: Stamp,
    dirty: bool,
    epoch: u64,
) {
    let mut state = state();
    if !state.coverage.contains_key(worktree) || state.epochs.get(worktree).copied().unwrap_or(0) != epoch {
        return;
    }
    if state.entries.len() >= MAX_ENTRIES && !state.entries.contains_key(worktree) {
        if let Some(oldest) = state
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.verified_at)
            .map(|(root, _)| root.clone())
        {
            state.entries.remove(&oldest);
        }
    }
    state.entries.insert(
        worktree.to_path_buf(),
        Entry {
            stamp,
            common: common.to_path_buf(),
            git_dir: git_dir.to_path_buf(),
            dirty,
            verified_at: Instant::now(),
        },
    );
}

/// Keeps a set of worktree roots covered while a watcher is alive. Creating
/// it drops flags verified under an older watcher; dropping it forgets the
/// coverage and the entries, so edits made while nothing watched are never
/// served from an old flag.
pub(crate) struct WatchCoverage(Vec<PathBuf>);

fn root_identity(root: &Path) -> Option<(PathBuf, PathBuf)> {
    let repo = Repository::discover(root).ok()?;
    let common = dunce::canonicalize(repo.commondir()).unwrap_or_else(|_| repo.commondir().to_path_buf());
    let git_dir = dunce::canonicalize(repo.path()).unwrap_or_else(|_| repo.path().to_path_buf());
    Some((common, git_dir))
}

impl WatchCoverage {
    pub(crate) fn new(roots: Vec<PathBuf>) -> WatchCoverage {
        let identities: Vec<(PathBuf, (PathBuf, PathBuf))> = roots
            .iter()
            .filter_map(|root| root_identity(root).map(|identity| (root.clone(), identity)))
            .collect();
        let mut state = state();
        for (root, identity) in identities {
            state.identities.insert(root, identity);
        }
        for root in &roots {
            *state.coverage.entry(root.clone()).or_insert(0) += 1;
            bump(&mut state, root);
            state.entries.remove(root);
        }
        WatchCoverage(roots)
    }
}

impl Drop for WatchCoverage {
    fn drop(&mut self) {
        let mut state = state();
        for root in &self.0 {
            let Some(count) = state.coverage.get_mut(root) else {
                continue;
            };
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.coverage.remove(root);
                state.entries.remove(root);
                state.identities.remove(root);
            }
            bump(&mut state, root);
        }
    }
}

/// Drop cached flags affected by raw watcher paths: anything inside a worktree
/// root, that checkout's own git dir, and shared repository metadata that can
/// change every worktree (refs, `info/exclude`, config). A linked worktree's
/// index event only drops that worktree. Called per debounced batch before
/// paths are folded into workspace-relative form.
pub(crate) fn invalidate_paths<'a>(paths: impl IntoIterator<Item = &'a Path>) {
    let paths: Vec<&Path> = paths.into_iter().collect();
    if paths.is_empty() {
        return;
    }
    let mut state = state();
    let mut affected: Vec<PathBuf> = Vec::new();
    state.entries.retain(|root, entry| {
        let touched = paths.iter().any(|path| touches(entry, root, path));
        if touched {
            affected.push(root.clone());
        }
        !touched
    });
    // A first walk may still be in flight before any entry exists: use the
    // git dirs remembered at coverage time so its result is dropped only
    // when this event could actually have changed it. Existing entries keep
    // the same per-path accounting via `touches`.
    let pending: Vec<PathBuf> = state
        .coverage
        .keys()
        .filter(|root| {
            !state.entries.contains_key(*root)
                && paths.iter().any(|path| match state.identities.get(*root) {
                    Some((common, git_dir)) => touches_identity(common, git_dir, root, path),
                    None => path.starts_with(root),
                })
        })
        .cloned()
        .collect();
    affected.extend(pending);
    for root in affected {
        bump(&mut state, &root);
    }
}

/// Whether a raw event path can change this cached worktree's status.
fn touches(entry: &Entry, root: &Path, path: &Path) -> bool {
    touches_identity(&entry.common, &entry.git_dir, root, path)
}

fn touches_identity(common: &Path, git_dir: &Path, root: &Path, path: &Path) -> bool {
    // Metadata first: the main checkout's `.git` lives inside its worktree
    // root, so root-prefix alone would blame it for another worktree's index.
    if let Ok(relative) = path.strip_prefix(common) {
        if git_dir == common {
            // The main checkout owns the common dir, but `worktrees/<name>/`
            // belongs to the linked checkouts; their index/HEAD is not ours.
            return !relative.starts_with("worktrees");
        }
        if path.starts_with(git_dir) {
            return true;
        }
        if relative.starts_with("worktrees") {
            return false;
        }
        // The common dir's top-level `index`/`HEAD` belong to the main
        // worktree; refs, packed-refs, info/exclude and config are shared.
        if relative == "index" || relative.starts_with("index.") || relative == "HEAD" {
            return false;
        }
        return true;
    }
    path.starts_with(root)
}

/// Drop every cached flag. Used after a git write command we initiated
/// ourselves: those are rare user actions, and rescanning once on the next
/// listing is cheaper than reasoning about which paths a checkout or discard
/// touched.
pub(crate) fn invalidate_all() {
    let mut state = state();
    let mut roots: Vec<PathBuf> = state.entries.keys().cloned().collect();
    for root in state.coverage.keys() {
        if !roots.contains(root) {
            roots.push(root.clone());
        }
    }
    for root in roots {
        bump(&mut state, &root);
    }
    state.entries.clear();
}

/// Drop cached flags of worktrees this repository no longer lists (removed or
/// moved with `git worktree remove/move`), keeping the map bounded by what is
/// actually shown.
pub(super) fn retain_worktrees(common: &Path, listed: &[PathBuf]) {
    let mut state = state();
    state.entries.retain(|root, entry| entry.common != common || listed.contains(root));
}

/// Every worktree root of the repository a workspace belongs to (the main
/// checkout first). Empty for a non-git folder or a bare repository. The
/// watcher watches these roots so a file change in a linked checkout that is
/// not itself open as a workspace still invalidates its cached dirty flag.
pub(crate) fn watch_roots(workspace: &Path) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let Ok(repo) = Repository::discover(workspace) else {
        return roots;
    };
    let mut push = |workdir: &Path| {
        let path = dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
        if path.is_dir() && !roots.contains(&path) {
            roots.push(path);
        }
    };
    if let Ok(main) = Repository::open(repo.commondir()) {
        if let Some(workdir) = main.workdir() {
            push(workdir);
        }
    }
    if let Ok(names) = repo.worktrees() {
        for name in names.iter().flatten() {
            if let Ok(worktree) = repo.find_worktree(name) {
                if let Ok(linked) = Repository::open_from_worktree(&worktree) {
                    if let Some(workdir) = linked.workdir() {
                        push(workdir);
                    }
                }
            }
        }
    }
    roots
}

#[cfg(test)]
static SCANS: OnceLock<Mutex<HashMap<PathBuf, usize>>> = OnceLock::new();

/// Count a real `has_changes` walk per worktree (tests assert hits skip it).
#[cfg(test)]
pub(super) fn note_scan(worktree: &Path) {
    let scans = SCANS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut scans = scans.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *scans.entry(worktree.to_path_buf()).or_insert(0) += 1;
}

#[cfg(test)]
pub(crate) fn scans_for(worktree: &Path) -> usize {
    SCANS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(worktree)
        .copied()
        .unwrap_or(0)
}

#[cfg(test)]
pub(crate) fn reset_scans(worktrees: &[&Path]) {
    let scans = SCANS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut scans = scans.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for worktree in worktrees {
        scans.remove(*worktree);
    }
}

#[cfg(test)]
mod tests {
    use super::super::branch::git_branches_sync;
    use super::super::test_support::*;
    use super::*;
    use std::fs;

    fn repo_with_linked() -> (TempDir, TempDir, Repository, PathBuf, PathBuf) {
        let main = TempDir::new();
        let repo = init_repo(&main);
        write_file(&repo, "a.txt", "base\n");
        commit_all(&repo, "base");
        {
            let commit = repo.find_commit(head_id(&repo)).unwrap();
            repo.branch("feature", &commit, false).unwrap();
        }
        let linked_parent = TempDir::new();
        let linked = linked_parent.path().join("linked");
        {
            let reference = repo.find_reference("refs/heads/feature").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&reference));
            repo.worktree("linked", &linked, Some(&options)).unwrap();
        }
        let main_root = dunce::canonicalize(main.path()).unwrap();
        let linked_root = dunce::canonicalize(&linked).unwrap();
        (main, linked_parent, repo, main_root, linked_root)
    }

    fn listing(workspace: &Path) -> Vec<super::super::types::GitWorktree> {
        git_branches_sync(workspace.to_string_lossy().to_string(), None)
            .expect("branches")
            .worktrees
    }

    fn dirty_of(rows: &[super::super::types::GitWorktree], name: &str) -> bool {
        rows.iter()
            .find(|worktree| worktree.name == name)
            .expect("row")
            .dirty
    }

    fn dirty_main(rows: &[super::super::types::GitWorktree]) -> bool {
        rows.iter().find(|worktree| worktree.is_main).expect("main row").dirty
    }

    fn scans(main_root: &Path, linked_root: &Path) -> (usize, usize) {
        (scans_for(main_root), scans_for(linked_root))
    }

    fn reset(main_root: &Path, linked_root: &Path) {
        reset_scans(&[main_root, linked_root]);
    }

    #[test]
    fn covered_worktrees_are_reused_and_index_or_head_changes_rescan_only_that_one() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        let _coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        reset(&main_root, &linked_root);

        // First look walks both checkouts; the second reuses both flags.
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert_eq!(scans(&main_root, &linked_root), (1, 1), "cold listing walks both");
        reset(&main_root, &linked_root);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert_eq!(scans(&main_root, &linked_root), (0, 0), "warm listing walks none");

        // Staging in the linked worktree moves its index; only that one is walked.
        let linked_repo = git2::Repository::open(&linked_root).unwrap();
        write_file(&linked_repo, "a.txt", "staged\n");
        {
            let mut index = linked_repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
        }
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert!(!dirty_main(&rows));
        assert_eq!(scans(&main_root, &linked_root), (0, 1), "only the moved index is walked");

        // Committing moves the index and HEAD again; it clears in one walk.
        reset(&main_root, &linked_root);
        commit_all(&linked_repo, "staged");
        let rows = listing(&main_root);
        assert!(!dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 1));

        // A soft reset moves HEAD only, with the index and files untouched: the
        // HEAD stamp alone has to notice that the staged tree now differs.
        reset(&main_root, &linked_root);
        let feature_tip = linked_repo
            .find_reference("refs/heads/feature")
            .unwrap()
            .target()
            .unwrap();
        let parent = linked_repo
            .find_commit(feature_tip)
            .unwrap()
            .parent(0)
            .unwrap()
            .id();
        linked_repo
            .find_reference("refs/heads/feature")
            .unwrap()
            .set_target(parent, "test: soft reset")
            .unwrap();
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"), "soft reset makes the index differ from HEAD");
        assert_eq!(scans(&main_root, &linked_root), (0, 1), "the HEAD stamp invalidates without an index change");
    }

    #[test]
    fn worktree_events_invalidate_only_their_own_checkout() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        let _coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));

        // A tracked edit does not move the index: the cache would still say
        // clean until the watcher reports the file path, then only that
        // checkout is walked again.
        reset(&main_root, &linked_root);
        fs::write(linked_root.join("a.txt"), "edited outside\n").unwrap();
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert_eq!(scans(&main_root, &linked_root), (0, 0), "an unreported edit is still within the TTL");
        invalidate_paths([linked_root.join("a.txt").as_path()]);
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert!(!dirty_main(&rows));
        assert_eq!(scans(&main_root, &linked_root), (0, 1), "only the linked checkout is walked");

        // An untracked file appearing is also invisible to the index.
        reset(&main_root, &linked_root);
        fs::write(linked_root.join("new.txt"), "new\n").unwrap();
        invalidate_paths([linked_root.join("new.txt").as_path()]);
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 1));

        // Editing .gitignore changes what counts as untracked: once ignored,
        // the same working tree is clean.
        reset(&main_root, &linked_root);
        fs::write(linked_root.join("a.txt"), "base\n").unwrap();
        // The rule file ignores the untracked file and itself, so no untracked
        // entry is left to keep the checkout dirty.
        fs::write(linked_root.join(".gitignore"), "new.txt\n.gitignore\n").unwrap();
        invalidate_paths([
            linked_root.join("a.txt").as_path(),
            linked_root.join(".gitignore").as_path(),
        ]);
        let rows = listing(&main_root);
        assert!(!dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 1));
    }

    #[test]
    fn shared_git_metadata_invalidates_every_worktree_of_that_repository_only() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        let _coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        // A second, unrelated repository must keep its own cached flags.
        let other = TempDir::new();
        let other_repo = init_repo(&other);
        write_file(&other_repo, "b.txt", "other\n");
        commit_all(&other_repo, "other");
        let other_root = dunce::canonicalize(other.path()).unwrap();
        let _other_coverage = WatchCoverage::new(vec![other_root.clone()]);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert!(listing(&other_root).iter().all(|worktree| !worktree.dirty));

        // New untracked files make every worktree of the repository dirty.
        fs::write(main_root.join("scratch.log"), "x\n").unwrap();
        fs::write(linked_root.join("scratch.log"), "x\n").unwrap();
        reset_scans(&[&main_root, &linked_root]);
        reset_scans(&[&other_root]);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert_eq!(scans(&main_root, &linked_root), (0, 0));
        invalidate_paths([
            main_root.join("scratch.log").as_path(),
            linked_root.join("scratch.log").as_path(),
        ]);
        let rows = listing(&main_root);
        assert!(dirty_main(&rows) && dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1), "both worktrees re-walked");

        // A shared info/exclude edit changes what counts as untracked in every
        // worktree of the repository, and in no other repository.
        reset_scans(&[&main_root, &linked_root]);
        let exclude = main_root.join(".git").join("info").join("exclude");
        fs::write(&exclude, "*.log\n").unwrap();
        invalidate_paths([exclude.as_path()]);
        let rows = listing(&main_root);
        assert!(!dirty_main(&rows) && !dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1), "both worktrees re-walked");

        // Removing the shared exclude makes them dirty again, and an index
        // event under one linked worktree's own git dir afterwards must not
        // drop the other checkout's entry.
        reset_scans(&[&main_root, &linked_root]);
        reset_scans(&[&other_root]);
        fs::remove_file(&exclude).unwrap();
        invalidate_paths([exclude.as_path()]);
        assert!(listing(&main_root).iter().all(|worktree| worktree.dirty));
        reset_scans(&[&main_root, &linked_root]);
        let linked_git_dir = main_root.join(".git").join("worktrees").join("linked");
        invalidate_paths([linked_git_dir.join("index").as_path()]);
        assert!(dirty_main(&listing(&main_root)));
        assert_eq!(scans(&main_root, &linked_root), (0, 1), "only the linked checkout was dropped");

        // The unrelated repository is not touched by any of those events.
        reset_scans(&[&other_root]);
        assert!(!dirty_main(&listing(&other_root)));
        assert_eq!(scans_for(&other_root), 0, "another repository's cache stays warm");
    }

    #[test]
    fn unwatched_worktrees_are_never_cached_until_a_watcher_covers_them() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        reset(&main_root, &linked_root);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        assert_eq!(scans(&main_root, &linked_root), (1, 1));
        // No watcher: every call is a fresh walk, never a stale cached flag.
        reset(&main_root, &linked_root);
        fs::write(linked_root.join("a.txt"), "edited while unwatched\n").unwrap();
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1));

        // Starting coverage asks for a re-verification, then the next call is
        // served from the cache.
        reset(&main_root, &linked_root);
        let coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1), "first listing after coverage re-verifies");
        reset(&main_root, &linked_root);
        assert!(dirty_of(&listing(&main_root), "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 0));
        drop(coverage);

        // Closed again: the flag is not trusted any more, even after the file
        // is restored without any watcher event.
        reset(&main_root, &linked_root);
        fs::write(linked_root.join("a.txt"), "base\n").unwrap();
        assert!(!dirty_of(&listing(&main_root), "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1));
    }

    #[test]
    fn expired_entries_are_reverified_instead_of_trusted() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        let _coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        // An edit no watcher event announced (dropped notification). Within
        // the TTL the cached clean flag is what the cache is allowed to say;
        // once the entry is older than the TTL it must be re-verified.
        fs::write(linked_root.join("a.txt"), "edited silently\n").unwrap();
        reset(&main_root, &linked_root);
        assert!(!dirty_of(&listing(&main_root), "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 0));
        {
            let mut state = state();
            state.entries.get_mut(&linked_root).unwrap().verified_at =
                Instant::now() - TRUST_TTL - Duration::from_secs(1);
        }
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (0, 1), "an expired entry is walked again");
    }

    #[test]
    fn stopping_a_watcher_forgets_entries_so_rewatching_does_not_serve_them() {
        let (_main, _linked_parent, _repo, main_root, linked_root) = repo_with_linked();
        let coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        assert!(listing(&main_root).iter().all(|worktree| !worktree.dirty));
        // Change the file with no event, then close and reopen the workspace.
        fs::write(linked_root.join("a.txt"), "while closed\n").unwrap();
        drop(coverage);
        assert!(!is_covered(&linked_root));
        assert!(state().entries.get(&linked_root).is_none());
        reset(&main_root, &linked_root);
        let coverage = WatchCoverage::new(vec![main_root.clone(), linked_root.clone()]);
        let rows = listing(&main_root);
        assert!(dirty_of(&rows, "linked"));
        assert_eq!(scans(&main_root, &linked_root), (1, 1), "reopened workspace re-verifies");
        drop(coverage);
    }
}
