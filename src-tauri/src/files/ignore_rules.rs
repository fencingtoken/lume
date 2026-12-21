//! Git ignore rules as the explorer and the file watcher apply them.
//!
//! The tree, the watcher, search and quick open read the same sources, as Git
//! does: every `.gitignore` from the repository top down to a folder (patterns
//! relative to their own folder) and the repository's `.git/info/exclude`.
//! Nothing above the repository top is read, nor the global excludes file.
//! Outside any repository the `.gitignore` files inside the workspace still
//! apply (the tree always did), and nothing above the workspace root.
//!
//! Rules inside the workspace form a [`Chain`]; rules between the repository
//! top and the workspace root ([`Outer`]) only exist when the workspace is a
//! folder inside a repository. Outer rules never hide the workspace itself:
//! they are matched against paths below it, like Git matching `sub/x`.
//!
//! Paths are workspace-relative with forward slashes. A matcher is asked about
//! the path relative to its own folder, a sub-slice of the workspace-relative
//! path, so matching allocates nothing.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use ignore::gitignore::{Gitignore, GitignoreBuilder};

/// File name of a per-folder rule file.
pub(crate) const RULE_FILE: &str = ".gitignore";

/// Workspace-relative path of the root repository's exclude file, as the
/// watcher reports it (nested repositories report `<folder>/.git/info/exclude`).
pub(crate) const EXCLUDE_PATH: &str = ".git/info/exclude";

/// The rule files of one folder. Both are `None` for a folder without rules,
/// which is the common case and costs nothing when matching.
#[derive(Clone, Default)]
pub(crate) struct FolderRules {
    gitignore: Option<Arc<Gitignore>>,
    exclude: Option<Arc<Gitignore>>,
}

impl FolderRules {
    pub(crate) fn is_empty(&self) -> bool {
        self.gitignore.is_none() && self.exclude.is_none()
    }
}

/// Rules of the folders from the repository top down to the workspace root's
/// parent, and the repository's exclude file, when the workspace root is a
/// folder inside a repository. Matched with absolute paths: each matcher strips
/// its own folder.
#[derive(Clone, Default)]
pub(crate) struct Outer {
    root: PathBuf,
    gitignores: Vec<Arc<Gitignore>>,
    exclude: Option<Arc<Gitignore>>,
}

impl Outer {
    pub(crate) fn is_empty(&self) -> bool {
        self.gitignores.is_empty() && self.exclude.is_none()
    }

    /// True when both hold the same parsed files (a cheap change check).
    pub(crate) fn same(&self, other: &Outer) -> bool {
        let same_file = |a: &Arc<Gitignore>, b: &Arc<Gitignore>| Arc::ptr_eq(a, b);
        self.gitignores.len() == other.gitignores.len()
            && self
                .gitignores
                .iter()
                .zip(&other.gitignores)
                .all(|(a, b)| same_file(a, b))
            && match (&self.exclude, &other.exclude) {
                (Some(a), Some(b)) => same_file(a, b),
                (None, None) => true,
                _ => false,
            }
    }

    /// The deciding outer match for `rel` (workspace-relative), if any.
    fn decide(&self, rel: &str, is_dir: bool, exclude: bool) -> Option<bool> {
        let matchers: &[Arc<Gitignore>] = if exclude {
            self.exclude.as_slice()
        } else {
            &self.gitignores
        };
        if matchers.is_empty() {
            return None;
        }
        let absolute = self.root.join(rel);
        for matcher in matchers.iter().rev() {
            let found = matcher.matched(&absolute, is_dir);
            if !found.is_none() {
                return Some(found.is_ignore());
            }
        }
        None
    }
}

/// Outer rules for a workspace root (canonical). A root that is itself a
/// repository top, or that lies in no repository, has none.
pub(crate) fn outer_rules(root: &Path) -> Outer {
    let mut outer = Outer {
        root: root.to_path_buf(),
        ..Outer::default()
    };
    if root.join(".git").exists() {
        return outer;
    }
    let Some(top) = root
        .ancestors()
        .skip(1)
        .find(|folder| folder.join(".git").exists())
    else {
        return outer;
    };
    let mut folders: Vec<&Path> = root
        .ancestors()
        .skip(1)
        .take_while(|folder| *folder != top)
        .collect();
    folders.push(top);
    for folder in folders.into_iter().rev() {
        if let Some(matcher) = load(&folder.join(RULE_FILE), folder) {
            outer.gitignores.push(matcher);
        }
    }
    outer.exclude = exclude_file(top).and_then(|file| load(&file, top));
    outer
}

/// The shared `info/exclude` file of the repository whose worktree top is
/// `folder`. `folder/.git` is a directory for an ordinary checkout and a
/// `gitdir:` file for a linked worktree (or a submodule). In the latter case
/// the exclude file lives in the common git dir named by the per-worktree
/// git dir's `commondir` file, not in a (non-existent) `.git/info` below the
/// worktree. `None` when `folder` is not a repository top.
pub(crate) fn exclude_file(folder: &Path) -> Option<PathBuf> {
    let marker = folder.join(".git");
    // Follow a symlinked .git like git does (metadata, not symlink_metadata).
    let metadata = std::fs::metadata(&marker).ok()?;
    if metadata.is_dir() {
        return Some(marker.join("info").join("exclude"));
    }
    if !metadata.is_file() {
        return None;
    }
    // A gitfile: `gitdir: <path>`, relative to this folder unless absolute.
    let text = std::fs::read_to_string(&marker).ok()?;
    let target = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    if target.is_empty() {
        return None;
    }
    let git_dir = resolve_path(folder, Path::new(target));
    // A linked worktree's git dir names the shared common dir in `commondir`.
    // A submodule git dir has no commondir file: the git dir is the common dir.
    let common = std::fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .and_then(|text| text.lines().next().map(str::trim).map(str::to_string))
        .filter(|line| !line.is_empty())
        .map(|line| resolve_path(&git_dir, Path::new(&line)))
        .unwrap_or(git_dir);
    Some(common.join("info").join("exclude"))
}

/// Resolve a git path relative to `base`; canonical when it exists, so a
/// symlinked root and its real path name the same rule file (and share one
/// parse-cache entry).
fn resolve_path(base: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    dunce::canonicalize(&joined).unwrap_or(joined)
}

/// The exclude file that governs a workspace root: the root's own repository
/// when it is a repository top, otherwise the enclosing repository's (outer
/// rules). None outside any repository. Used by the watcher to invalidate the
/// parsed file a gitdir/commondir chain actually points at.
pub(crate) fn exclude_path(root: &Path) -> Option<PathBuf> {
    if root.join(".git").exists() {
        return exclude_file(root);
    }
    let top = root
        .ancestors()
        .skip(1)
        .find(|folder| folder.join(".git").exists())?;
    exclude_file(top)
}

/// Rule folders from the root down: the byte length of each folder's
/// workspace-relative path (0 for the root) and its rules.
pub(crate) type Chain = Vec<(usize, FolderRules)>;

/// A parsed rule file and the stamp it was parsed from.
struct Cached {
    stamp: (Option<SystemTime>, u64),
    matcher: Option<Arc<Gitignore>>,
}

/// Process-wide parse cache keyed by rule-file path. A listing stats each rule
/// file of its folder chain and re-parses only when size or mtime moved; the
/// watcher also drops entries explicitly when it sees a rule file change, for
/// file systems whose mtime is too coarse to notice a quick second edit.
fn cache() -> &'static Mutex<HashMap<PathBuf, Cached>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Bound for the parse cache; reaching it starts over instead of tracking age.
const CACHE_LIMIT: usize = 4096;

/// Parse `file` with patterns relative to `base`, through the cache. A
/// missing or empty rule file yields `None`.
fn load(file: &Path, base: &Path) -> Option<Arc<Gitignore>> {
    let Ok(metadata) = std::fs::metadata(file) else {
        cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(file);
        return None;
    };
    if !metadata.is_file() {
        return None;
    }
    let stamp = (metadata.modified().ok(), metadata.len());
    let mut cache = cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = cache.get(file) {
        if cached.stamp == stamp {
            return cached.matcher.clone();
        }
    }
    let mut builder = GitignoreBuilder::new(base);
    // A malformed line is skipped by the builder; the other lines still apply.
    let _ = builder.add(file);
    let matcher = builder
        .build()
        .ok()
        .filter(|matcher| !matcher.is_empty())
        .map(Arc::new);
    if cache.len() >= CACHE_LIMIT {
        cache.clear();
    }
    cache.insert(
        file.to_path_buf(),
        Cached {
            stamp,
            matcher: matcher.clone(),
        },
    );
    matcher
}

/// The rules of one folder (absolute path).
pub(crate) fn folder_rules(folder: &Path) -> FolderRules {
    FolderRules {
        gitignore: load(&folder.join(RULE_FILE), folder),
        exclude: exclude_file(folder).and_then(|file| load(&file, folder)),
    }
}

/// Forget a parsed rule file so the next read parses it again.
pub(crate) fn invalidate(file: &Path) {
    cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(file);
}

/// Rule chain for the entries of `folder_rel` (workspace-relative, "" for
/// the root): the root and every folder down to `folder_rel` itself.
pub(crate) fn chain_for(root: &Path, folder_rel: &str) -> Chain {
    let mut chain = Chain::new();
    let rules = folder_rules(root);
    if !rules.is_empty() {
        chain.push((0, rules));
    }
    let mut end = 0usize;
    for name in folder_rel.split('/').filter(|name| !name.is_empty()) {
        end = if end == 0 {
            name.len()
        } else {
            end + 1 + name.len()
        };
        let rules = folder_rules(&root.join(&folder_rel[..end]));
        if !rules.is_empty() {
            chain.push((end, rules));
        }
    }
    chain
}

/// True when the rules ignore `rel` (workspace-relative, below every folder
/// of the chain). Git's precedence: the deepest `.gitignore` with a match
/// decides (inner ones before outer ones), and exclude files rank below all
/// of them.
pub(crate) fn hidden(
    outer: &Outer,
    chain: &[(usize, FolderRules)],
    rel: &str,
    is_dir: bool,
) -> bool {
    let relative = |level: usize| if level == 0 { rel } else { &rel[level + 1..] };
    for (level, rules) in chain.iter().rev() {
        if let Some(matcher) = &rules.gitignore {
            let found = matcher.matched(relative(*level), is_dir);
            if !found.is_none() {
                return found.is_ignore();
            }
        }
    }
    if let Some(decided) = outer.decide(rel, is_dir, false) {
        return decided;
    }
    for (level, rules) in chain.iter().rev() {
        if let Some(matcher) = &rules.exclude {
            let found = matcher.matched(relative(*level), is_dir);
            if !found.is_none() {
                return found.is_ignore();
            }
        }
    }
    outer.decide(rel, is_dir, true).unwrap_or(false)
}

/// A walker over `root` that applies the git rules the way the tree does:
/// `.gitignore` files inside the workspace whether or not it is a repository,
/// exclude files of repositories found inside it, and no parent folders (the
/// outer rules come from [`OuterFilter`]). Callers add their own filters.
pub(crate) fn git_walk(root: &Path) -> ignore::WalkBuilder {
    let mut builder = ignore::WalkBuilder::new(root);
    builder
        .hidden(false)
        .parents(false)
        .require_git(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true);
    builder
}

/// The outer rules for a walk started by [`git_walk`]: the walker cannot
/// read them without also reading every folder above the repository top.
pub(crate) struct OuterFilter {
    root: PathBuf,
    outer: Outer,
}

impl OuterFilter {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            outer: outer_rules(root),
        }
    }

    /// True when the outer rules hide `path` (absolute, below the root). An
    /// outer match is confirmed against the inner chain, so a nested
    /// `!pattern` re-includes the path as in the tree. Pruned folders keep
    /// the walk from testing anything below them.
    pub(crate) fn hides(&self, path: &Path, is_dir: bool) -> bool {
        if self.outer.is_empty() {
            return false;
        }
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return false;
        };
        let rel = relative.to_string_lossy().replace('\\', "/");
        let outer_hit = self.outer.decide(&rel, is_dir, false).unwrap_or(false)
            || self.outer.decide(&rel, is_dir, true).unwrap_or(false);
        if !outer_hit {
            return false;
        }
        let folder = rel.rsplit_once('/').map(|(folder, _)| folder).unwrap_or("");
        hidden(&self.outer, &chain_for(&self.root, folder), &rel, is_dir)
    }
}

/// For a rule file (workspace-relative), the folder whose listings it governs:
/// `Some("")` for the root `.gitignore` or `.git/info/exclude`.
pub(crate) fn rule_folder(rel: &str) -> Option<&str> {
    if let Some(folder) = rel.strip_suffix(EXCLUDE_PATH) {
        if folder.is_empty() {
            return Some("");
        }
        return folder.strip_suffix('/');
    }
    let (folder, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    // A .gitignore inside .git is not a rule file.
    (name == RULE_FILE && !folder.split('/').any(|part| part == ".git")).then_some(folder)
}
