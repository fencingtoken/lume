//! Line blame for the open file tabs (Annotate with Git Blame).
//!
//! `git_blame` attributes every line of a file to the commit that last
//! changed it, either for the working-tree file (HEAD blame plus an overlay
//! that marks unsaved-to-git lines as uncommitted) or for the file at a given
//! commit. `git_file_at` and `git_line_before` support walking a line back
//! through history.
//!
//! The expensive part, the blame of one blob at one commit, is our own history
//! walk (`walk`). libgit2's blame runs a full tree diff with rename detection
//! for every commit that touched the file and rescans every blame entry per
//! diff hunk (3-5 s on an 11k-line Go file with ~380 changes); the walk gives
//! the same lines in a fraction of that. It runs on the
//! blocking pool, checks a per-file cancellation token once per commit, is
//! shared by concurrent identical requests, and is cached in memory and on disk
//! (`store`), because it never changes. Working-tree results are keyed by the
//! HEAD oid and the file content oid, live in memory only and are evicted by
//! the file watcher (see `invalidate_paths`).

#[path = "blame_store.rs"]
mod store;
#[path = "blame_walk.rs"]
mod walk;

use git2::{DiffFindOptions, DiffOptions, ObjectType, Oid, Patch, Repository, Tree};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use super::repo::{
    abs_path, canonical_workdir, clean_relative_path, is_binary_bytes, lossy, open_repo,
    path_string, repo_path, resolve_commit, short_oid, workspace_prefix, workspace_rel,
};

/// Files above this size are not blamed (and are cut when shown at a commit).
pub(super) const MAX_BLAME_BYTES: usize = 8 * 1024 * 1024;
/// Commit message lines carried in the commit table.
const MAX_MESSAGE_LINES: usize = 20;
/// Cached blame results (history blames and working-tree overlays).
const CACHE_CAPACITY: usize = 64;
/// The error open_repo reports outside a repository (see repo.rs).
const NOT_A_REPO_ERROR: &str = "This folder is not inside a git repository";

// ---------------------------------------------------------------------------
// IPC payloads
// ---------------------------------------------------------------------------

#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameRange {
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameHunk {
    pub start_line: usize,
    /// Inclusive.
    pub end_line: usize,
    /// Full commit id, or None for lines that are not committed yet.
    pub commit: Option<String>,
    /// Path of these lines in `commit` (workspace relative when possible).
    pub orig_path: String,
    pub orig_start_line: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameCommit {
    pub oid: String,
    pub short_oid: String,
    pub author: String,
    pub author_email: String,
    /// Author time in unix seconds.
    pub time: i64,
    pub summary: String,
    /// First lines of the commit message.
    pub message: String,
    pub parents: Vec<String>,
    pub is_boundary: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitBlame {
    /// "ok", "not-repo", "untracked", "binary", "submodule", "missing",
    /// "too-large" or "cancelled". Anything but "ok" has no hunks.
    pub state: String,
    pub rel_path: String,
    /// Resolved full commit id when a revision was asked for.
    pub rev: Option<String>,
    pub line_count: usize,
    /// True when only the requested range was computed.
    pub partial: bool,
    pub hunks: Vec<GitBlameHunk>,
    pub commits: HashMap<String, GitBlameCommit>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitFileAt {
    /// "ok", "not-repo", "missing", "binary", "submodule" or "too-large".
    pub state: String,
    pub rel_path: String,
    pub rev: String,
    pub short_rev: String,
    pub text: String,
    pub truncated: bool,
    pub parent_id: Option<String>,
    /// Path of the file in the first parent (rename aware), when it exists there.
    pub parent_path: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitLineBefore {
    /// "ok", "root-commit" or "not-in-parent".
    pub state: String,
    pub parent_id: Option<String>,
    pub parent_short_id: Option<String>,
    pub rel_path: Option<String>,
    pub line: Option<usize>,
    /// False when the line was added or changed by the commit; `line` is then
    /// the nearest line of the parent version.
    pub exact: bool,
}

impl GitBlame {
    fn state(state: &str, rel_path: &str, rev: Option<String>) -> GitBlame {
        GitBlame {
            state: state.to_string(),
            rel_path: rel_path.to_string(),
            rev,
            line_count: 0,
            partial: false,
            hunks: Vec::new(),
            commits: HashMap::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Blame of one blob at one commit
// ---------------------------------------------------------------------------

/// One attributed run of lines. `orig_path` is repository relative.
#[derive(Clone, Debug, PartialEq)]
struct RawHunk {
    start: usize,
    end: usize,
    commit: Option<Oid>,
    orig_path: String,
    orig_start: usize,
    boundary: bool,
}

impl RawHunk {
    /// Same commit, same original path and original lines continue: one run.
    fn continues(&self, next: &RawHunk) -> bool {
        self.end + 1 == next.start
            && self.commit == next.commit
            && self.orig_path == next.orig_path
            && (self.commit.is_none()
                || self.orig_start + (self.end - self.start) + 1 == next.orig_start)
    }
}

fn push_merged(hunks: &mut Vec<RawHunk>, hunk: RawHunk) {
    if let Some(last) = hunks.last_mut() {
        if last.continues(&hunk) {
            last.end = hunk.end;
            last.boundary |= hunk.boundary;
            return;
        }
    }
    hunks.push(hunk);
}

/// A finished blame: line count, ordered hunks and the commit table.
#[derive(Debug)]
struct Computed {
    line_count: usize,
    hunks: Vec<RawHunk>,
    commits: HashMap<Oid, GitBlameCommit>,
}

/// Number of lines as git counts them: a missing final newline still ends a line.
fn count_lines(bytes: &[u8]) -> usize {
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count();
    if bytes.last().is_some_and(|byte| *byte != b'\n') {
        newlines + 1
    } else {
        newlines
    }
}

/// libgit2's blame of `repo_relative` as of `commit` over `lines`, used by
/// the tests to check the own walk line by line.
#[cfg(test)]
fn libgit2_lines(
    repo: &Repository,
    repo_relative: &str,
    commit: Oid,
    lines: (usize, usize),
    first_parent: bool,
) -> Result<Vec<RawHunk>, String> {
    let mut hunks: Vec<RawHunk> = Vec::new();
    {
        let (start, end) = lines;
        let mut options = git2::BlameOptions::new();
        options
            .newest_commit(commit)
            .min_line(start)
            .max_line(end)
            .first_parent(first_parent);
        let blame = repo
            .blame_file(Path::new(repo_relative), Some(&mut options))
            .map_err(|e| format!("Cannot compute the blame ({})", e.message()))?;
        for hunk in blame.iter() {
            let count = hunk.lines_in_hunk();
            if count == 0 {
                continue;
            }
            let id = hunk.final_commit_id();
            let hunk_start = hunk.final_start_line();
            push_merged(
                &mut hunks,
                RawHunk {
                    start: hunk_start,
                    end: hunk_start + count - 1,
                    commit: (!id.is_zero()).then_some(id),
                    orig_path: hunk
                        .path()
                        .map(path_string)
                        .unwrap_or_else(|| repo_relative.to_string()),
                    orig_start: hunk.orig_start_line(),
                    boundary: hunk.is_boundary(),
                },
            );
        }
    }
    Ok(hunks)
}

fn commit_info(repo: &Repository, oid: Oid, boundary: bool) -> Option<GitBlameCommit> {
    let commit = repo.find_commit(oid).ok()?;
    let author = commit.author();
    let message_bytes = commit.message_bytes();
    let message = lossy(message_bytes)
        .lines()
        .take(MAX_MESSAGE_LINES)
        .collect::<Vec<_>>()
        .join("\n")
        .trim_end()
        .to_string();
    Some(GitBlameCommit {
        oid: oid.to_string(),
        short_oid: short_oid(oid),
        author: lossy(author.name_bytes()),
        author_email: lossy(author.email_bytes()),
        time: author.when().seconds(),
        summary: commit.summary_bytes().map(lossy).unwrap_or_default(),
        message,
        parents: commit.parent_ids().map(|id| id.to_string()).collect(),
        is_boundary: boundary,
    })
}

fn commit_table(repo: &Repository, hunks: &[RawHunk]) -> HashMap<Oid, GitBlameCommit> {
    let mut boundary: HashMap<Oid, bool> = HashMap::new();
    for hunk in hunks {
        if let Some(oid) = hunk.commit {
            *boundary.entry(oid).or_insert(false) |= hunk.boundary;
        }
    }
    boundary
        .into_iter()
        .filter_map(|(oid, is_boundary)| commit_info(repo, oid, is_boundary).map(|c| (oid, c)))
        .collect()
}

// ---------------------------------------------------------------------------
// Cache, cancellation and request sharing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CacheKey {
    /// Canonical git directory of the repository.
    git_dir: PathBuf,
    /// Repository-relative path.
    path: String,
    /// Commit the blame starts from (HEAD for working-tree results).
    commit: Oid,
    /// Blob blamed at `commit`, or the working-tree content oid.
    blob: Oid,
    /// True for a working-tree overlay result.
    worktree: bool,
}

struct CacheEntry {
    key: CacheKey,
    /// Canonical working-tree file of a working-tree result.
    file: Option<PathBuf>,
    value: Arc<Computed>,
    used: u64,
}

#[derive(Default)]
struct Cache {
    entries: Vec<CacheEntry>,
    tick: u64,
}

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Cache::default()))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

thread_local! {
    /// Whether the last git_blame on this thread was answered from the cache.
    static LAST_FROM_CACHE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Whether that answer came from the disk cache.
    static LAST_FROM_DISK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A finished history blame from memory, or from disk (then kept in memory).
fn cached(key: &CacheKey) -> Option<Arc<Computed>> {
    if let Some(hit) = cache_get(key) {
        return Some(hit);
    }
    let stored = Arc::new(store::load(key)?);
    LAST_FROM_CACHE.with(|cell| cell.set(true));
    LAST_FROM_DISK.with(|cell| cell.set(true));
    cache_put(key.clone(), None, stored.clone());
    Some(stored)
}

/// Point the disk cache at the app cache directory (first command call).
fn init_store(app: &tauri::AppHandle) {
    use tauri::Manager;
    static DONE: std::sync::Once = std::sync::Once::new();
    DONE.call_once(|| {
        if let Ok(dir) = app.path().app_cache_dir() {
            store::init(dir.join("blame-cache"));
        }
    });
}

fn cache_get(key: &CacheKey) -> Option<Arc<Computed>> {
    let mut cache = lock(cache());
    cache.tick += 1;
    let tick = cache.tick;
    let entry = cache.entries.iter_mut().find(|entry| entry.key == *key)?;
    entry.used = tick;
    LAST_FROM_CACHE.with(|cell| cell.set(true));
    Some(entry.value.clone())
}

fn cache_put(key: CacheKey, file: Option<PathBuf>, value: Arc<Computed>) {
    let mut cache = lock(cache());
    cache.tick += 1;
    let used = cache.tick;
    cache.entries.retain(|entry| entry.key != key);
    if cache.entries.len() >= CACHE_CAPACITY {
        if let Some(oldest) = cache
            .entries
            .iter()
            .enumerate()
            .min_by_key(|(_, entry)| entry.used)
            .map(|(index, _)| index)
        {
            cache.entries.swap_remove(oldest);
        }
    }
    cache.entries.push(CacheEntry {
        key,
        file,
        value,
        used,
    });
}

/// Drop cached working-tree results that a file-system change may affect: the
/// changed file itself, or every result of a repository whose git directory
/// changed (HEAD, refs or the index). History blames never go stale.
pub(crate) fn invalidate_paths<'a>(paths: impl IntoIterator<Item = &'a Path>) {
    let paths: Vec<&Path> = paths.into_iter().collect();
    if paths.is_empty() {
        return;
    }
    let mut cache = lock(cache());
    cache.entries.retain(|entry| {
        if !entry.key.worktree {
            return true;
        }
        !paths.iter().any(|path| {
            entry.file.as_deref() == Some(*path) || path.starts_with(&entry.key.git_dir)
        })
    });
}

/// Per-file request generation. A request whose blame target (commit, blob)
/// differs from the in-flight one bumps the generation, which cancels the older
/// request at its next segment boundary.
struct Slot {
    target: Mutex<(Oid, Oid)>,
    generation: AtomicU64,
}

struct Ticket {
    slot: Arc<Slot>,
    generation: u64,
}

impl Ticket {
    fn cancelled(&self) -> bool {
        self.slot.generation.load(Ordering::SeqCst) != self.generation
    }
}

fn claim(git_dir: &Path, path: &str, target: (Oid, Oid)) -> Ticket {
    type Slots = HashMap<(PathBuf, String), Arc<Slot>>;
    static SLOTS: OnceLock<Mutex<Slots>> = OnceLock::new();
    let mut slots = lock(SLOTS.get_or_init(|| Mutex::new(HashMap::new())));
    if slots.len() > 1024 {
        // Only idle slots can go; an in-flight request keeps its own Arc.
        slots.retain(|_, slot| Arc::strong_count(slot) > 1);
    }
    let slot = slots
        .entry((git_dir.to_path_buf(), path.to_string()))
        .or_insert_with(|| {
            Arc::new(Slot {
                target: Mutex::new(target),
                generation: AtomicU64::new(0),
            })
        })
        .clone();
    drop(slots);
    let mut current = lock(&slot.target);
    if *current != target {
        *current = target;
        slot.generation.fetch_add(1, Ordering::SeqCst);
    }
    let generation = slot.generation.load(Ordering::SeqCst);
    drop(current);
    Ticket { slot, generation }
}

type Shared = Result<Option<Arc<Computed>>, String>;

#[derive(Default)]
struct Pending {
    result: Mutex<Option<Shared>>,
    ready: Condvar,
}

fn inflight() -> &'static Mutex<HashMap<CacheKey, Arc<Pending>>> {
    static INFLIGHT: OnceLock<Mutex<HashMap<CacheKey, Arc<Pending>>>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Publishes the result (or an interruption) and leaves the in-flight map,
/// even when the computation panics.
struct PendingGuard {
    key: CacheKey,
    pending: Arc<Pending>,
    result: Option<Shared>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        lock(inflight()).remove(&self.key);
        let result = self
            .result
            .take()
            .unwrap_or_else(|| Err("The blame was interrupted".to_string()));
        *lock(&self.pending.result) = Some(result);
        self.pending.ready.notify_all();
    }
}

/// Full blame of one blob at one commit: cached, shared by identical
/// concurrent requests and cancellable once per commit of the walk.
fn full_blame(repo: &Repository, key: &CacheKey, line_count: usize, ticket: &Ticket) -> Shared {
    if let Some(hit) = cached(key) {
        return Ok(Some(hit));
    }
    let (pending, owner) = {
        let mut map = lock(inflight());
        match map.get(key) {
            Some(pending) => (pending.clone(), false),
            None => {
                let pending = Arc::new(Pending::default());
                map.insert(key.clone(), pending.clone());
                (pending, true)
            }
        }
    };
    if !owner {
        let mut result = lock(&pending.result);
        while result.is_none() {
            result = pending
                .ready
                .wait(result)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        return result.clone().unwrap_or(Ok(None));
    }
    let mut guard = PendingGuard {
        key: key.clone(),
        pending,
        result: None,
    };
    let computed = compute(repo, key, (1, line_count), line_count, &|| {
        ticket.cancelled()
    });
    let shared: Shared = computed.map(|done| {
        done.map(|done| {
            store::save(key, &done);
            let done = Arc::new(done);
            cache_put(key.clone(), None, done.clone());
            done
        })
    });
    guard.result = Some(shared.clone());
    shared
}

fn compute(
    repo: &Repository,
    key: &CacheKey,
    lines: (usize, usize),
    line_count: usize,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<Computed>, String> {
    let hunks = if line_count == 0 || lines.0 > lines.1 {
        Vec::new()
    } else {
        match walk::walk(repo, &key.path, key.commit, key.blob, lines, cancelled)? {
            Some(hunks) => hunks,
            None => return Ok(None),
        }
    };
    let commits = commit_table(repo, &hunks);
    Ok(Some(Computed {
        line_count,
        hunks,
        commits,
    }))
}

// ---------------------------------------------------------------------------
// Line mapping between two versions of a file
// ---------------------------------------------------------------------------

/// One changed region of a zero-context line diff, as libgit2 reports it. A
/// side with no lines names the line before the change.
#[derive(Clone, Copy, Debug)]
struct Region {
    old_start: usize,
    old_lines: usize,
    new_start: usize,
    new_lines: usize,
}

impl Region {
    fn first_new(&self) -> usize {
        if self.new_lines > 0 {
            self.new_start
        } else {
            self.new_start + 1
        }
    }

    fn old_after(&self) -> usize {
        if self.old_lines > 0 {
            self.old_start + self.old_lines
        } else {
            self.old_start + 1
        }
    }
}

fn line_regions(old: &[u8], new: &[u8]) -> Result<Vec<Region>, String> {
    let mut options = DiffOptions::new();
    options.context_lines(0).force_text(true);
    let patch = Patch::from_buffers(old, None, new, None, Some(&mut options))
        .map_err(|e| format!("Cannot compare the file versions ({})", e.message()))?;
    let mut regions = Vec::with_capacity(patch.num_hunks());
    for index in 0..patch.num_hunks() {
        let (hunk, _) = patch
            .hunk(index)
            .map_err(|e| format!("Cannot compare the file versions ({})", e.message()))?;
        regions.push(Region {
            old_start: hunk.old_start() as usize,
            old_lines: hunk.old_lines() as usize,
            new_start: hunk.new_start() as usize,
            new_lines: hunk.new_lines() as usize,
        });
    }
    Ok(regions)
}

/// Old line of every new line (index = new line - 1); None for changed lines.
fn new_to_old(regions: &[Region], new_count: usize) -> Vec<Option<usize>> {
    let mut map = Vec::with_capacity(new_count);
    let (mut old, mut new) = (1usize, 1usize);
    for region in regions {
        while new < region.first_new() && new <= new_count {
            map.push(Some(old));
            old += 1;
            new += 1;
        }
        for _ in 0..region.new_lines {
            if new <= new_count {
                map.push(None);
            }
            new += 1;
        }
        old = region.old_after();
    }
    while new <= new_count {
        map.push(Some(old));
        old += 1;
        new += 1;
    }
    map
}

/// Old line for one new line: `(line, exact)`. A changed or added line maps
/// to the nearest old line of its region.
fn map_line(regions: &[Region], line: usize) -> (usize, bool) {
    let mut shift: i64 = 0;
    for region in regions {
        if line < region.first_new() {
            break;
        }
        if region.new_lines > 0 && line < region.new_start + region.new_lines {
            let old = if region.old_lines > 0 {
                region.old_start + (line - region.new_start).min(region.old_lines - 1)
            } else {
                region.old_start.max(1)
            };
            return (old, false);
        }
        let new_after = region.new_start + region.new_lines.max(1);
        shift = region.old_after() as i64 - new_after as i64;
    }
    ((line as i64 + shift).max(1) as usize, true)
}

/// `bytes` with CRLF line ends turned into LF, for comparing a CRLF checkout
/// (core.autocrlf) with its LF blob.
fn strip_cr(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\r' && bytes.get(index + 1) == Some(&b'\n') {
            continue;
        }
        out.push(*byte);
    }
    out
}

/// Attribute working-tree lines `lines` through `map` to the HEAD blame.
fn overlay(
    base: &[RawHunk],
    map: &[Option<usize>],
    lines: (usize, usize),
    repo_relative: &str,
) -> Vec<RawHunk> {
    let mut hunks: Vec<RawHunk> = Vec::new();
    for line in lines.0..=lines.1 {
        let attributed = map.get(line - 1).copied().flatten().and_then(|old| {
            let index = base.partition_point(|hunk| hunk.end < old);
            base.get(index)
                .filter(|hunk| hunk.start <= old)
                .map(|hunk| RawHunk {
                    start: line,
                    end: line,
                    commit: hunk.commit,
                    orig_path: hunk.orig_path.clone(),
                    orig_start: hunk.orig_start + (old - hunk.start),
                    boundary: hunk.boundary,
                })
        });
        push_merged(
            &mut hunks,
            attributed.unwrap_or_else(|| RawHunk {
                start: line,
                end: line,
                commit: None,
                orig_path: repo_relative.to_string(),
                orig_start: line,
                boundary: false,
            }),
        );
    }
    hunks
}

// ---------------------------------------------------------------------------
// Working-tree and tree reads
// ---------------------------------------------------------------------------

enum Disk {
    File(Vec<u8>),
    Folder,
    Missing,
    TooLarge,
}

/// The working-tree file as git sees it: a symlink is its target path, and
/// anything but a regular file has no content (a FIFO would block).
fn read_disk(workspace: &Path, absolute: &Path) -> Disk {
    let inside = absolute
        .parent()
        .and_then(|parent| dunce::canonicalize(parent).ok())
        .map(|parent| parent.starts_with(workspace))
        .unwrap_or(false);
    if !inside {
        return Disk::Missing;
    }
    let Ok(meta) = fs::symlink_metadata(absolute) else {
        return Disk::Missing;
    };
    let file_type = meta.file_type();
    if file_type.is_symlink() {
        return match fs::read_link(absolute) {
            Ok(target) => Disk::File(path_string(&target).into_bytes()),
            Err(_) => Disk::Missing,
        };
    }
    if file_type.is_dir() {
        return Disk::Folder;
    }
    if !file_type.is_file() {
        return Disk::Missing;
    }
    if meta.len() > MAX_BLAME_BYTES as u64 {
        return Disk::TooLarge;
    }
    let Ok(file) = fs::File::open(absolute) else {
        return Disk::Missing;
    };
    let mut buffer = Vec::with_capacity(meta.len() as usize);
    match file
        .take(MAX_BLAME_BYTES as u64 + 1)
        .read_to_end(&mut buffer)
    {
        Ok(_) if buffer.len() > MAX_BLAME_BYTES => Disk::TooLarge,
        Ok(_) => Disk::File(buffer),
        Err(_) => Disk::Missing,
    }
}

/// What a tree holds at a path.
enum TreeFile {
    Blob(Oid),
    Submodule,
    Absent,
}

fn tree_file(tree: &Tree<'_>, repo_relative: &str) -> TreeFile {
    match tree.get_path(Path::new(repo_relative)) {
        Ok(entry) => match entry.kind() {
            Some(ObjectType::Blob) => TreeFile::Blob(entry.id()),
            Some(ObjectType::Commit) => TreeFile::Submodule,
            _ => TreeFile::Absent,
        },
        Err(_) => TreeFile::Absent,
    }
}

fn blob_size(repo: &Repository, oid: Oid) -> usize {
    repo.odb()
        .and_then(|odb| odb.read_header(oid))
        .map(|(size, _)| size)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// git_blame
// ---------------------------------------------------------------------------

struct Context {
    repo: Repository,
    workspace: PathBuf,
    prefix: String,
    git_dir: PathBuf,
}

enum Opened {
    Repo(Context),
    NotRepo,
}

fn open(workspace_path: &str) -> Result<Opened, String> {
    let (repo, workspace) = match open_repo(workspace_path) {
        Ok(found) => found,
        Err(error) if error == NOT_A_REPO_ERROR => return Ok(Opened::NotRepo),
        Err(error) => return Err(error),
    };
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let git_dir = dunce::canonicalize(repo.path()).unwrap_or_else(|_| repo.path().to_path_buf());
    Ok(Opened::Repo(Context {
        repo,
        workspace,
        prefix,
        git_dir,
    }))
}

impl Context {
    /// Repository paths to try for a renderer path: workspace relative first,
    /// then repository relative (paths from a commit of a nested workspace).
    fn candidates(&self, rel_path: &str) -> Vec<String> {
        let mut candidates = vec![repo_path(&self.prefix, rel_path)];
        if !self.prefix.is_empty() {
            candidates.push(repo_path("", rel_path));
        }
        candidates
    }

    /// Renderer path for a repository path: workspace relative when inside it.
    fn renderer_path(&self, repo_relative: &str) -> String {
        workspace_rel(&self.prefix, repo_relative).unwrap_or_else(|| repo_relative.to_string())
    }

    fn finish(
        &self,
        rel_path: &str,
        rev: Option<String>,
        computed: &Computed,
        hunks: &[RawHunk],
        partial: bool,
    ) -> GitBlame {
        let mut commits: HashMap<String, GitBlameCommit> = HashMap::new();
        let hunks = hunks
            .iter()
            .map(|hunk| {
                if let Some(oid) = hunk.commit {
                    if let Some(info) = computed.commits.get(&oid) {
                        commits
                            .entry(info.oid.clone())
                            .or_insert_with(|| info.clone());
                    }
                }
                GitBlameHunk {
                    start_line: hunk.start,
                    end_line: hunk.end,
                    commit: hunk.commit.map(|oid| oid.to_string()),
                    orig_path: self.renderer_path(&hunk.orig_path),
                    orig_start_line: hunk.orig_start,
                }
            })
            .collect();
        GitBlame {
            state: "ok".into(),
            rel_path: rel_path.to_string(),
            rev,
            line_count: computed.line_count,
            partial,
            hunks,
            commits,
        }
    }
}

/// Requested lines clamped to the file, or None for the whole file.
fn clamp_range(range: Option<GitBlameRange>, line_count: usize) -> Option<(usize, usize)> {
    let range = range?;
    let start = range.start_line.max(1);
    let end = range.end_line.min(line_count);
    Some((start, end))
}

#[tauri::command]
pub async fn git_blame(
    app: tauri::AppHandle,
    workspace_path: String,
    rel_path: String,
    rev: Option<String>,
    range: Option<GitBlameRange>,
) -> Result<GitBlame, String> {
    init_store(&app);
    crate::blocking::run(move || git_blame_sync(workspace_path, rel_path, rev, range)).await
}

pub(crate) fn git_blame_sync(
    workspace_path: String,
    rel_path: String,
    rev: Option<String>,
    range: Option<GitBlameRange>,
) -> Result<GitBlame, String> {
    LAST_FROM_CACHE.with(|cell| cell.set(false));
    LAST_FROM_DISK.with(|cell| cell.set(false));
    let rel_path = clean_relative_path(&rel_path)?;
    let rev = rev
        .map(|rev| rev.trim().to_string())
        .filter(|rev| !rev.is_empty());
    let ctx = match open(&workspace_path)? {
        Opened::Repo(ctx) => ctx,
        Opened::NotRepo => return Ok(GitBlame::state("not-repo", &rel_path, rev)),
    };
    match rev {
        Some(rev) => blame_at_commit(&ctx, &rel_path, &rev, range),
        None => blame_worktree(&ctx, &rel_path, range),
    }
}

fn blame_at_commit(
    ctx: &Context,
    rel_path: &str,
    rev: &str,
    range: Option<GitBlameRange>,
) -> Result<GitBlame, String> {
    let repo = &ctx.repo;
    let commit = resolve_commit(repo, rev)?;
    let rev = Some(commit.id().to_string());
    let tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let mut found = None;
    for candidate in ctx.candidates(rel_path) {
        match tree_file(&tree, &candidate) {
            TreeFile::Blob(oid) => {
                found = Some((candidate, oid));
                break;
            }
            TreeFile::Submodule => return Ok(GitBlame::state("submodule", rel_path, rev)),
            TreeFile::Absent => {}
        }
    }
    let Some((repo_relative, blob_id)) = found else {
        return Ok(GitBlame::state("missing", rel_path, rev));
    };
    if blob_size(repo, blob_id) > MAX_BLAME_BYTES {
        return Ok(GitBlame::state("too-large", rel_path, rev));
    }
    let blob = repo
        .find_blob(blob_id)
        .map_err(|_| "Cannot read the file at this commit".to_string())?;
    if is_binary_bytes(blob.content()) {
        return Ok(GitBlame::state("binary", rel_path, rev));
    }
    let line_count = count_lines(blob.content());
    drop(blob);

    let ticket = claim(&ctx.git_dir, &repo_relative, (commit.id(), blob_id));
    let key = CacheKey {
        git_dir: ctx.git_dir.clone(),
        path: repo_relative,
        commit: commit.id(),
        blob: blob_id,
        worktree: false,
    };
    let lines = match clamp_range(range, line_count) {
        Some(lines) if cached(&key).is_none() => Some(lines),
        _ => None,
    };
    let (computed, partial) = match lines {
        Some(lines) => (
            compute(repo, &key, lines, line_count, &|| ticket.cancelled())?.map(Arc::new),
            true,
        ),
        None => (full_blame(repo, &key, line_count, &ticket)?, false),
    };
    let Some(computed) = computed else {
        return Ok(GitBlame::state("cancelled", rel_path, rev));
    };
    Ok(ctx.finish(rel_path, rev, &computed, &computed.hunks, partial))
}

fn blame_worktree(
    ctx: &Context,
    rel_path: &str,
    range: Option<GitBlameRange>,
) -> Result<GitBlame, String> {
    let repo = &ctx.repo;
    let repo_relative = repo_path(&ctx.prefix, rel_path);
    let absolute = abs_path(&ctx.workspace, rel_path);
    let head = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
    let head_file = match head.as_ref().and_then(|commit| commit.tree().ok()) {
        Some(tree) => tree_file(&tree, &repo_relative),
        None => TreeFile::Absent,
    };
    let bytes = match read_disk(&ctx.workspace, &absolute) {
        _ if matches!(head_file, TreeFile::Submodule) => {
            return Ok(GitBlame::state("submodule", rel_path, None))
        }
        Disk::Folder if absolute.join(".git").exists() => {
            return Ok(GitBlame::state("submodule", rel_path, None))
        }
        Disk::Folder | Disk::Missing => return Ok(GitBlame::state("missing", rel_path, None)),
        Disk::TooLarge => return Ok(GitBlame::state("too-large", rel_path, None)),
        Disk::File(bytes) => bytes,
    };
    if is_binary_bytes(&bytes) {
        return Ok(GitBlame::state("binary", rel_path, None));
    }
    let line_count = count_lines(&bytes);

    let (head, blob_id) = match (head, head_file) {
        (Some(head), TreeFile::Blob(oid)) => (head, oid),
        _ => {
            // Not in HEAD: a staged new file is all uncommitted, anything else
            // is untracked.
            let staged = repo
                .index()
                .ok()
                .and_then(|index| index.get_path(Path::new(&repo_relative), 0))
                .is_some();
            if !staged {
                return Ok(GitBlame::state("untracked", rel_path, None));
            }
            let lines = clamp_range(range, line_count).unwrap_or((1, line_count));
            let computed = Computed {
                line_count,
                hunks: Vec::new(),
                commits: HashMap::new(),
            };
            let hunks = if lines.0 > lines.1 {
                Vec::new()
            } else {
                overlay(&[], &[], lines, &repo_relative)
            };
            return Ok(ctx.finish(rel_path, None, &computed, &hunks, range.is_some()));
        }
    };

    let ticket = claim(&ctx.git_dir, &repo_relative, (head.id(), blob_id));
    let content_id = Oid::hash_object(ObjectType::Blob, &bytes)
        .map_err(|e| format!("Cannot hash the file ({})", e.message()))?;
    let overlay_key = CacheKey {
        git_dir: ctx.git_dir.clone(),
        path: repo_relative.clone(),
        commit: head.id(),
        blob: content_id,
        worktree: true,
    };
    if let Some(hit) = cache_get(&overlay_key) {
        return Ok(ctx.finish(rel_path, None, &hit, &hit.hunks, false));
    }

    if blob_size(repo, blob_id) > MAX_BLAME_BYTES {
        return Ok(GitBlame::state("too-large", rel_path, None));
    }
    let head_blob = repo
        .find_blob(blob_id)
        .map_err(|_| "Cannot read the file in HEAD".to_string())?;
    let head_bytes = head_blob.content();
    if is_binary_bytes(head_bytes) {
        return Ok(GitBlame::state("binary", rel_path, None));
    }
    let head_lines = count_lines(head_bytes);
    let map: Vec<Option<usize>> = if content_id == blob_id {
        (1..=line_count).map(Some).collect()
    } else {
        let normalized;
        let new_side: &[u8] = if !head_bytes.contains(&b'\r') && bytes.contains(&b'\r') {
            normalized = strip_cr(&bytes);
            &normalized
        } else {
            &bytes
        };
        new_to_old(&line_regions(head_bytes, new_side)?, line_count)
    };
    drop(head_blob);

    let base_key = CacheKey {
        git_dir: ctx.git_dir.clone(),
        path: repo_relative.clone(),
        commit: head.id(),
        blob: blob_id,
        worktree: false,
    };
    let lines = match clamp_range(range, line_count) {
        Some(lines) if cached(&base_key).is_none() => Some(lines),
        _ => None,
    };
    let (base, wanted) = match lines {
        Some(lines) => {
            let window = if lines.0 <= lines.1 {
                &map[lines.0 - 1..lines.1]
            } else {
                &[]
            };
            let mapped = || window.iter().flatten();
            let head_range = match (mapped().min(), mapped().max()) {
                (Some(first), Some(last)) => (*first, (*last).min(head_lines)),
                _ => (1, 0),
            };
            let computed = compute(repo, &base_key, head_range, head_lines, &|| {
                ticket.cancelled()
            })?;
            (computed.map(Arc::new), lines)
        }
        None => (
            full_blame(repo, &base_key, head_lines, &ticket)?,
            (1, line_count),
        ),
    };
    let Some(base) = base else {
        return Ok(GitBlame::state("cancelled", rel_path, None));
    };
    let hunks = if wanted.0 > wanted.1 {
        Vec::new()
    } else {
        overlay(&base.hunks, &map, wanted, &repo_relative)
    };
    let computed = Computed {
        line_count,
        hunks,
        commits: base.commits.clone(),
    };
    let partial = lines.is_some();
    let result = ctx.finish(rel_path, None, &computed, &computed.hunks, partial);
    if !partial {
        let file = dunce::canonicalize(&absolute).ok();
        let used: std::collections::HashSet<Oid> = computed
            .hunks
            .iter()
            .filter_map(|hunk| hunk.commit)
            .collect();
        let mut commits = computed.commits;
        commits.retain(|oid, _| used.contains(oid));
        let stored = Computed {
            line_count,
            hunks: computed.hunks,
            commits,
        };
        cache_put(overlay_key, file, Arc::new(stored));
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// git_file_at and git_line_before
// ---------------------------------------------------------------------------

/// The file a path of `tree` came from in `parent_tree`: the same path when it
/// exists there, otherwise the source of a rename or copy found by the diff's
/// similarity detection. None when the commit added the file.
fn parent_file(
    repo: &Repository,
    parent_tree: &Tree<'_>,
    tree: &Tree<'_>,
    repo_relative: &str,
) -> Result<Option<(String, Oid)>, String> {
    if let TreeFile::Blob(oid) = tree_file(parent_tree, repo_relative) {
        return Ok(Some((repo_relative.to_string(), oid)));
    }
    let mut options = DiffOptions::new();
    options.include_typechange(true).ignore_submodules(true);
    let mut diff = repo
        .diff_tree_to_tree(Some(parent_tree), Some(tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute the commit diff ({})", e.message()))?;
    let mut find = DiffFindOptions::new();
    find.renames(true).copies(true).rename_limit(1000);
    diff.find_similar(Some(&mut find))
        .map_err(|e| format!("Cannot detect renames ({})", e.message()))?;
    for delta in diff.deltas() {
        if !matches!(delta.status(), git2::Delta::Renamed | git2::Delta::Copied) {
            continue;
        }
        if delta.new_file().path().map(path_string).as_deref() != Some(repo_relative) {
            continue;
        }
        if let Some(old) = delta.old_file().path() {
            return Ok(Some((path_string(old), delta.old_file().id())));
        }
    }
    Ok(None)
}

/// The blob of a renderer path in `tree`, trying each candidate path.
fn find_blob_path(
    ctx: &Context,
    tree: &Tree<'_>,
    rel_path: &str,
) -> Result<Option<(String, Oid)>, TreeFile> {
    for candidate in ctx.candidates(rel_path) {
        match tree_file(tree, &candidate) {
            TreeFile::Blob(oid) => return Ok(Some((candidate, oid))),
            TreeFile::Submodule => return Err(TreeFile::Submodule),
            TreeFile::Absent => {}
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn git_file_at(
    workspace_path: String,
    rel_path: String,
    rev: String,
) -> Result<GitFileAt, String> {
    crate::blocking::run(move || git_file_at_sync(workspace_path, rel_path, rev)).await
}

pub(crate) fn git_file_at_sync(
    workspace_path: String,
    rel_path: String,
    rev: String,
) -> Result<GitFileAt, String> {
    let rel_path = clean_relative_path(&rel_path)?;
    let mut result = GitFileAt {
        state: "not-repo".into(),
        rel_path: rel_path.clone(),
        rev: String::new(),
        short_rev: String::new(),
        text: String::new(),
        truncated: false,
        parent_id: None,
        parent_path: None,
    };
    let ctx = match open(&workspace_path)? {
        Opened::Repo(ctx) => ctx,
        Opened::NotRepo => return Ok(result),
    };
    let repo = &ctx.repo;
    let commit = resolve_commit(repo, &rev)?;
    result.rev = commit.id().to_string();
    result.short_rev = short_oid(commit.id());
    let tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let (repo_relative, blob_id) = match find_blob_path(&ctx, &tree, &rel_path) {
        Ok(Some(found)) => found,
        Ok(None) => {
            return Ok(GitFileAt {
                state: "missing".into(),
                ..result
            })
        }
        Err(_) => {
            return Ok(GitFileAt {
                state: "submodule".into(),
                ..result
            })
        }
    };
    if let Ok(parent) = commit.parent(0) {
        result.parent_id = Some(parent.id().to_string());
        if let Ok(parent_tree) = parent.tree() {
            result.parent_path = parent_file(repo, &parent_tree, &tree, &repo_relative)?
                .map(|(path, _)| ctx.renderer_path(&path));
        }
    }
    // Same 512 MiB limit as git's core.bigFileThreshold: never inflate it.
    if blob_size(repo, blob_id) > 512 * 1024 * 1024 {
        return Ok(GitFileAt {
            state: "too-large".into(),
            ..result
        });
    }
    let blob = repo
        .find_blob(blob_id)
        .map_err(|_| "Cannot read the file at this commit".to_string())?;
    let content = blob.content();
    if is_binary_bytes(content) {
        return Ok(GitFileAt {
            state: "binary".into(),
            ..result
        });
    }
    let mut shown = content;
    if shown.len() > MAX_BLAME_BYTES {
        shown = &shown[..MAX_BLAME_BYTES];
        if let Some(last) = shown.iter().rposition(|byte| *byte == b'\n') {
            shown = &shown[..=last];
        }
        result.truncated = true;
    }
    result.text = lossy(shown);
    result.state = "ok".into();
    Ok(result)
}

#[tauri::command]
pub async fn git_line_before(
    workspace_path: String,
    commit: String,
    rel_path: String,
    line: usize,
) -> Result<GitLineBefore, String> {
    crate::blocking::run(move || git_line_before_sync(workspace_path, commit, rel_path, line)).await
}

pub(crate) fn git_line_before_sync(
    workspace_path: String,
    commit: String,
    rel_path: String,
    line: usize,
) -> Result<GitLineBefore, String> {
    let rel_path = clean_relative_path(&rel_path)?;
    let ctx = match open(&workspace_path)? {
        Opened::Repo(ctx) => ctx,
        Opened::NotRepo => return Err(NOT_A_REPO_ERROR.to_string()),
    };
    let repo = &ctx.repo;
    let commit = resolve_commit(repo, &commit)?;
    let tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let not_part = || "This file is not part of the commit".to_string();
    let (repo_relative, blob_id) = find_blob_path(&ctx, &tree, &rel_path)
        .map_err(|_| not_part())?
        .ok_or_else(not_part)?;
    let mut result = GitLineBefore {
        state: "root-commit".into(),
        parent_id: None,
        parent_short_id: None,
        rel_path: None,
        line: None,
        exact: false,
    };
    let Ok(parent) = commit.parent(0) else {
        return Ok(result);
    };
    result.parent_id = Some(parent.id().to_string());
    result.parent_short_id = Some(short_oid(parent.id()));
    let parent_tree = parent
        .tree()
        .map_err(|_| "Cannot read the parent commit tree".to_string())?;
    let Some((old_path, old_id)) = parent_file(repo, &parent_tree, &tree, &repo_relative)? else {
        result.state = "not-in-parent".into();
        return Ok(result);
    };
    result.state = "ok".into();
    result.rel_path = Some(ctx.renderer_path(&old_path));
    let line = line.max(1);
    let read = |oid: Oid| -> Result<Vec<u8>, String> {
        if blob_size(repo, oid) > MAX_BLAME_BYTES {
            return Ok(Vec::new());
        }
        repo.find_blob(oid)
            .map(|blob| blob.content().to_vec())
            .map_err(|_| "Cannot read the file version".to_string())
    };
    let old = read(old_id)?;
    let old_count = count_lines(&old);
    let (mapped, exact) = if old_id == blob_id {
        (line, true)
    } else {
        let new = read(blob_id)?;
        if is_binary_bytes(&old) || is_binary_bytes(&new) || old.is_empty() || new.is_empty() {
            (line, false)
        } else {
            map_line(&line_regions(&old, &new)?, line)
        }
    };
    result.exact = exact && mapped <= old_count;
    result.line = (old_count > 0).then(|| mapped.min(old_count));
    Ok(result)
}

#[cfg(test)]
#[path = "blame_tests.rs"]
mod tests;
