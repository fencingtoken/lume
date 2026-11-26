//! On-disk cache of finished blames.
//!
//! A blame of one blob at one commit never changes, so it is kept across
//! restarts under the app cache directory: `blame-cache/v1/<git dir hash>/
//! <key hash>.json`. The total is capped; the least recently used files (by
//! modification time, refreshed on every hit) go first. Working-tree overlays
//! are never stored. Every failure here only means a cache miss.

use git2::{ObjectType, Oid};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use super::{CacheKey, Computed, GitBlameCommit, RawHunk};

/// Total size cap of the cache folder.
const MAX_TOTAL_BYTES: u64 = 50 * 1024 * 1024;
const VERSION: &str = "v1";

static DIR: OnceLock<PathBuf> = OnceLock::new();
/// Known total of the folder; u64::MAX until the first write scans it.
static TOTAL: AtomicU64 = AtomicU64::new(u64::MAX);
static WRITE: Mutex<()> = Mutex::new(());

/// Set the cache folder once (the app cache directory + "blame-cache").
pub(super) fn init(dir: PathBuf) {
    let _ = DIR.set(dir);
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredHunk {
    start: usize,
    end: usize,
    commit: Option<String>,
    orig_path: String,
    orig_start: usize,
    boundary: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    git_dir: String,
    path: String,
    commit: String,
    blob: String,
    line_count: usize,
    hunks: Vec<StoredHunk>,
    commits: Vec<GitBlameCommit>,
}

fn hash(text: &str) -> String {
    Oid::hash_object(ObjectType::Blob, text.as_bytes())
        .map(|oid| oid.to_string())
        .unwrap_or_default()
}

fn file_for(dir: &Path, key: &CacheKey) -> PathBuf {
    let repo = hash(&key.git_dir.to_string_lossy());
    let name = hash(&format!("{}\n{}\n{}", key.path, key.commit, key.blob));
    dir.join(VERSION)
        .join(&repo[..16])
        .join(format!("{name}.json"))
}

pub(super) fn load(key: &CacheKey) -> Option<Computed> {
    load_from(DIR.get()?, key)
}

pub(super) fn save(key: &CacheKey, computed: &Computed) {
    if let Some(dir) = DIR.get() {
        save_to(dir, key, computed, MAX_TOTAL_BYTES);
    }
}

pub(super) fn load_from(dir: &Path, key: &CacheKey) -> Option<Computed> {
    if key.worktree {
        return None;
    }
    let file = file_for(dir, key);
    let bytes = fs::read(&file).ok()?;
    let stored: Stored = serde_json::from_slice(&bytes).ok()?;
    if stored.git_dir != key.git_dir.to_string_lossy()
        || stored.path != key.path
        || stored.commit != key.commit.to_string()
        || stored.blob != key.blob.to_string()
    {
        return None;
    }
    let mut hunks = Vec::with_capacity(stored.hunks.len());
    for hunk in stored.hunks {
        let commit = match hunk.commit {
            Some(id) => Some(Oid::from_str(&id).ok()?),
            None => None,
        };
        hunks.push(RawHunk {
            start: hunk.start,
            end: hunk.end,
            commit,
            orig_path: hunk.orig_path,
            orig_start: hunk.orig_start,
            boundary: hunk.boundary,
        });
    }
    let mut commits = std::collections::HashMap::new();
    for commit in stored.commits {
        commits.insert(Oid::from_str(&commit.oid).ok()?, commit);
    }
    // Refresh the LRU clock.
    if let Ok(handle) = fs::File::options().append(true).open(&file) {
        let _ = handle.set_modified(SystemTime::now());
    }
    Some(Computed {
        line_count: stored.line_count,
        hunks,
        commits,
    })
}

pub(super) fn save_to(dir: &Path, key: &CacheKey, computed: &Computed, cap: u64) {
    if key.worktree {
        return;
    }
    let stored = Stored {
        git_dir: key.git_dir.to_string_lossy().to_string(),
        path: key.path.clone(),
        commit: key.commit.to_string(),
        blob: key.blob.to_string(),
        line_count: computed.line_count,
        hunks: computed
            .hunks
            .iter()
            .map(|hunk| StoredHunk {
                start: hunk.start,
                end: hunk.end,
                commit: hunk.commit.map(|oid| oid.to_string()),
                orig_path: hunk.orig_path.clone(),
                orig_start: hunk.orig_start,
                boundary: hunk.boundary,
            })
            .collect(),
        commits: computed.commits.values().cloned().collect(),
    };
    let Ok(bytes) = serde_json::to_vec(&stored) else {
        return;
    };
    let file = file_for(dir, key);
    let Some(folder) = file.parent() else {
        return;
    };
    let _guard = WRITE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if fs::create_dir_all(folder).is_err() {
        return;
    }
    let temp = file.with_extension(format!("tmp{}", std::process::id()));
    if fs::write(&temp, &bytes).is_err() || fs::rename(&temp, &file).is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    let mut total = TOTAL.load(Ordering::SeqCst);
    if total == u64::MAX {
        total = scan(dir).iter().map(|(_, size, _)| size).sum();
    } else {
        total += bytes.len() as u64;
    }
    if total > cap {
        // Trim to 80% so eviction does not run on every following write.
        total = evict(dir, cap / 10 * 8);
    }
    TOTAL.store(total, Ordering::SeqCst);
}

/// Every cache file with its size and modification time.
fn scan(dir: &Path) -> Vec<(SystemTime, u64, PathBuf)> {
    let mut files = Vec::new();
    let Ok(repos) = fs::read_dir(dir.join(VERSION)) else {
        return files;
    };
    for repo in repos.flatten() {
        let Ok(entries) = fs::read_dir(repo.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                files.push((modified, meta.len(), entry.path()));
            }
        }
    }
    files
}

/// Delete the least recently used files until the total is at most `target`.
/// Returns the remaining total.
pub(super) fn evict(dir: &Path, target: u64) -> u64 {
    let mut files = scan(dir);
    files.sort_by_key(|(modified, _, _)| *modified);
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total <= target {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
    total
}
