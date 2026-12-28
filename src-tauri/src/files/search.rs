use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::{DirEntry, WalkState};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::{BinaryHeap, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

/// Files larger than this are ignored by content search.
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// Number of leading bytes probed for a NUL byte when classifying binaries.
const BINARY_PROBE: usize = 8 * 1024;
const DEFAULT_MAX_RESULTS: usize = 200;
const HARD_MAX_RESULTS: usize = 500;
/// Preview lines are clipped around the match to roughly this many characters.
const PREVIEW_MAX_CHARS: usize = 200;
/// How many characters of context to keep before the match in a clipped preview.
const PREVIEW_LEAD_CHARS: usize = 48;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    pub workspace_path: String,
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub include: Option<String>,
    #[serde(default)]
    pub exclude: Option<String>,
    #[serde(default)]
    pub ignore: Vec<String>,
    #[serde(default)]
    pub max_results: Option<usize>,
    /// Cancellation channel of the calling search surface (one per mounted
    /// panel, see the renderer's searchChannel). A search stops every running
    /// search on its channel with a smaller search_id. Searches without both
    /// fields (go-to-definition fallbacks, older callers) are never cancelled.
    #[serde(default)]
    pub search_channel: Option<String>,
    #[serde(default)]
    pub search_id: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub rel_path: String,
    pub line: u32,
    pub column: u32,
    pub preview: String,
    pub match_start: u32,
    pub match_end: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub truncated: bool,
    pub files_scanned: u32,
    /// A newer search on the same channel stopped this one; hits are empty.
    pub cancelled: bool,
}

#[tauri::command]
pub async fn search_text(opts: SearchOptions) -> Result<SearchResult, String> {
    crate::blocking::run(move || run_search(opts)).await
}

/// The newest search id of a cancellation channel and how many searches on
/// it are still running, so an idle channel is forgotten.
struct Channel {
    latest: Arc<AtomicU64>,
    running: usize,
}

fn channels() -> MutexGuard<'static, HashMap<String, Channel>> {
    static CHANNELS: OnceLock<Mutex<HashMap<String, Channel>>> = OnceLock::new();
    CHANNELS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One search's view of its channel. The id comparison (instead of "the last
/// registered search wins") keeps a request that reaches the blocking pool
/// late from cancelling the newer one that overtook it.
struct CancelToken {
    slot: Option<(String, u64, Arc<AtomicU64>)>,
}

impl CancelToken {
    fn register(channel: Option<&str>, id: Option<u64>) -> Self {
        let (Some(channel), Some(id)) = (channel, id) else {
            return Self { slot: None };
        };
        let mut map = channels();
        let entry = map.entry(channel.to_string()).or_insert_with(|| Channel {
            latest: Arc::new(AtomicU64::new(0)),
            running: 0,
        });
        entry.running += 1;
        entry.latest.fetch_max(id, AtomicOrdering::SeqCst);
        let latest = Arc::clone(&entry.latest);
        Self {
            slot: Some((channel.to_string(), id, latest)),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.slot
            .as_ref()
            .is_some_and(|(_, id, latest)| latest.load(AtomicOrdering::Relaxed) > *id)
    }
}

impl Drop for CancelToken {
    fn drop(&mut self) {
        let Some((channel, _, _)) = &self.slot else {
            return;
        };
        let mut map = channels();
        if let Some(entry) = map.get_mut(channel) {
            entry.running = entry.running.saturating_sub(1);
            if entry.running == 0 {
                map.remove(channel);
            }
        }
    }
}

/// Orders hits the way results are listed: by path, then line and column.
struct Ranked(SearchHit);

impl Ranked {
    fn key(&self) -> (&str, u32, u32) {
        (self.0.rel_path.as_str(), self.0.line, self.0.column)
    }
}

impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.key() == other.key()
    }
}

impl Eq for Ranked {}

impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> CmpOrdering {
        self.key().cmp(&other.key())
    }
}

/// The first max_results hits in listing order, shared by the walker threads.
/// Threads finish files in no fixed order, so stopping at the first
/// max_results hits found would return a different set on every run; keeping
/// the smallest ones instead makes a truncated result the same as a full
/// scan's first page. Once more hits than fit have been seen, files and
/// folders sorting after the last kept hit cannot contribute and are skipped.
struct TopHits {
    limit: usize,
    heap: Mutex<BinaryHeap<Ranked>>,
    overflow: AtomicBool,
}

impl TopHits {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            heap: Mutex::new(BinaryHeap::with_capacity(limit + 1)),
            overflow: AtomicBool::new(false),
        }
    }

    fn lock(&self) -> MutexGuard<'_, BinaryHeap<Ranked>> {
        self.heap
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// True when nothing at or below rel can be kept any more: every path
    /// below a folder starts with the folder's path and so sorts after it.
    /// Only after an overflow, so that truncated still means "more hits
    /// exist" exactly as when every file is read.
    fn beyond(&self, rel: &str) -> bool {
        if !self.overflow.load(AtomicOrdering::Relaxed) {
            return false;
        }
        let heap = self.lock();
        heap.len() >= self.limit
            && heap
                .peek()
                .is_some_and(|worst| rel > worst.0.rel_path.as_str())
    }

    /// Merges one file's hits (in line order). more_in_file: the file had
    /// matches past the ones collected.
    fn merge(&self, hits: Vec<SearchHit>, more_in_file: bool) {
        if hits.is_empty() && !more_in_file {
            return;
        }
        let mut heap = self.lock();
        let mut overflow = more_in_file;
        for hit in hits {
            let hit = Ranked(hit);
            if heap.len() < self.limit {
                heap.push(hit);
                continue;
            }
            overflow = true;
            match heap.peek() {
                Some(worst) if hit < *worst => {
                    heap.pop();
                    heap.push(hit);
                }
                // This file's later lines sort after this one too.
                _ => break,
            }
        }
        if overflow {
            self.overflow.store(true, AtomicOrdering::Relaxed);
        }
    }

    fn into_sorted(self) -> (Vec<SearchHit>, bool) {
        let truncated = self.overflow.load(AtomicOrdering::Relaxed);
        let heap = self
            .heap
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let hits = heap
            .into_sorted_vec()
            .into_iter()
            .map(|ranked| ranked.0)
            .collect();
        (hits, truncated)
    }
}

fn run_search(opts: SearchOptions) -> Result<SearchResult, String> {
    // Registered before any early return: an empty query still supersedes
    // the scans of the keystrokes before it.
    let cancel = CancelToken::register(opts.search_channel.as_deref(), opts.search_id);
    let root = crate::workspace::canonical_dir(&opts.workspace_path)?;
    crate::files::scope::require(&root)?;
    let query = opts.query.as_str();
    if query.trim().is_empty() {
        return Ok(SearchResult {
            hits: Vec::new(),
            truncated: false,
            files_scanned: 0,
            cancelled: false,
        });
    }

    let matcher = build_matcher(query, &opts)?;
    let ignore_globs = build_ignore_set(&opts.ignore);
    let include_globs = build_include_set(opts.include.as_deref())?;
    let exclude_globs = build_include_set(opts.exclude.as_deref())?;
    let prune_globs = build_prune_set(&opts.ignore, opts.exclude.as_deref());
    let prune_root = root.clone();
    let max_results = opts
        .max_results
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, HARD_MAX_RESULTS);

    // Same git rules as the tree (see files::ignore_rules).
    let outer = crate::files::ignore_rules::OuterFilter::new(&root);
    let walker = crate::files::ignore_rules::git_walk(&root)
        .follow_links(false)
        .max_depth(Some(64))
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir());
            if outer.hides(entry.path(), is_dir) {
                return false;
            }
            // Folders only; files keep the per-file checks below. Pruning means
            // a .git folder or an ignored node_modules is never walked at all.
            if !is_dir {
                return true;
            }
            if entry.file_name() == ".git" {
                return false;
            }
            match entry.path().strip_prefix(&prune_root) {
                Ok(relative) => !prune_globs.is_match(relative),
                Err(_) => true,
            }
        })
        .build_parallel();

    let scan = Scan {
        root,
        literal: !opts.regex,
        matcher,
        ignore_globs,
        include_globs,
        exclude_globs,
        cancel,
        cancelled: AtomicBool::new(false),
        files_scanned: AtomicU32::new(0),
        hits: TopHits::new(max_results),
    };
    // Reading and matching files dominates a search, so the walk runs on
    // every core; the walker threads end before run returns.
    walker.run(|| {
        let scan = &scan;
        Box::new(move |entry| match entry {
            Ok(entry) => scan.visit(&entry),
            Err(_) => WalkState::Continue,
        })
    });

    let files_scanned = scan.files_scanned.load(AtomicOrdering::Relaxed);
    if scan.cancelled.load(AtomicOrdering::Relaxed) {
        return Ok(SearchResult {
            hits: Vec::new(),
            truncated: false,
            files_scanned,
            cancelled: true,
        });
    }
    let (hits, truncated) = scan.hits.into_sorted();
    Ok(SearchResult {
        hits,
        truncated,
        files_scanned,
        cancelled: false,
    })
}

/// Python declaration-search fallback used by native go-to-definition: same
/// walker and filters as search_text, restricted to Python sources and one
/// workspace root.
pub(crate) fn search_python_fallback(workspace_path: &str, pattern: &str) -> Vec<SearchHit> {
    let options = SearchOptions {
        workspace_path: workspace_path.to_string(),
        query: pattern.to_string(),
        regex: true,
        case_sensitive: true,
        whole_word: false,
        include: Some("*.py,*.pyi".to_string()),
        exclude: None,
        ignore: Vec::new(),
        max_results: Some(20),
        search_channel: None,
        search_id: None,
    };
    run_search(options)
        .map(|result| result.hits)
        .unwrap_or_default()
}

/// The per-search state the walker threads share.
struct Scan {
    root: PathBuf,
    literal: bool,
    matcher: regex::Regex,
    ignore_globs: GlobSet,
    include_globs: Option<GlobSet>,
    exclude_globs: Option<GlobSet>,
    cancel: CancelToken,
    cancelled: AtomicBool,
    files_scanned: AtomicU32,
    hits: TopHits,
}

impl Scan {
    fn visit(&self, entry: &DirEntry) -> WalkState {
        // Checked once per entry: a superseded search stops after the file in
        // hand instead of walking the rest of the workspace.
        if self.cancel.is_cancelled() {
            self.cancelled.store(true, AtomicOrdering::Relaxed);
            return WalkState::Quit;
        }
        if entry.depth() == 0 {
            return WalkState::Continue;
        }
        let Some(file_type) = entry.file_type() else {
            return WalkState::Continue;
        };
        let path = entry.path();
        let rel = match path.strip_prefix(&self.root) {
            Ok(relative) => relative.to_string_lossy().replace('\\', "/"),
            Err(_) => return WalkState::Continue,
        };
        if file_type.is_dir() {
            return if self.hits.beyond(&rel) {
                WalkState::Skip
            } else {
                WalkState::Continue
            };
        }
        if !file_type.is_file() {
            return WalkState::Continue;
        }
        if rel.is_empty() || rel.split('/').any(|segment| segment == ".git") {
            return WalkState::Continue;
        }
        if is_ignored(&self.ignore_globs, &rel) {
            return WalkState::Continue;
        }
        if let Some(include) = &self.include_globs {
            if !include.is_match(&rel) {
                return WalkState::Continue;
            }
        }
        if let Some(exclude) = &self.exclude_globs {
            if exclude.is_match(&rel) {
                return WalkState::Continue;
            }
        }
        if self.hits.beyond(&rel) {
            return WalkState::Continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => return WalkState::Continue,
        };
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
            return WalkState::Continue;
        }
        if metadata.len() == 0 {
            self.files_scanned.fetch_add(1, AtomicOrdering::Relaxed);
            return WalkState::Continue;
        }
        let bytes = match read_text_file(path) {
            Some(bytes) => bytes,
            None => return WalkState::Continue,
        };
        self.files_scanned.fetch_add(1, AtomicOrdering::Relaxed);
        let text = String::from_utf8_lossy(&bytes);
        // Every per-line match of a literal is also a match in the whole text,
        // so one scan settles the common no-match file without a regex call per
        // line. Regex queries keep strict per-line semantics (anchors, \s).
        if self.literal && !self.matcher.is_match(&text) {
            return WalkState::Continue;
        }

        let mut file_hits: Vec<SearchHit> = Vec::new();
        let mut more_in_file = false;
        for (index, raw_line) in text.split('\n').enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let found = match self.matcher.find(line) {
                Some(found) => found,
                None => continue,
            };
            // Lines come in order, so the first limit hits are the only ones
            // of this file that can be kept.
            if file_hits.len() >= self.hits.limit {
                more_in_file = true;
                break;
            }
            let (preview, match_start, match_end) = build_preview(line, found.start(), found.end());
            let column = line[..found.start().min(line.len())].chars().count() + 1;
            file_hits.push(SearchHit {
                path: path.to_string_lossy().to_string(),
                rel_path: rel.clone(),
                line: (index + 1).min(u32::MAX as usize) as u32,
                column: column.min(u32::MAX as usize) as u32,
                preview,
                match_start,
                match_end,
            });
        }
        self.hits.merge(file_hits, more_in_file);
        WalkState::Continue
    }
}

fn build_matcher(query: &str, opts: &SearchOptions) -> Result<regex::Regex, String> {
    let body = if opts.regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let body = if opts.whole_word {
        format!(r"\b(?:{body})\b")
    } else {
        body
    };
    let pattern = if opts.case_sensitive {
        body
    } else {
        format!("(?i){body}")
    };
    regex::Regex::new(&pattern).map_err(|error| friendly_regex_error(&error))
}

fn friendly_regex_error(error: &regex::Error) -> String {
    let raw = error.to_string();
    let detail = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.eq_ignore_ascii_case("regex parse error:"))
        .unwrap_or("invalid pattern");
    format!("Invalid regular expression: {detail}")
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_PROBE).any(|byte| *byte == 0)
}

/// Reads a file that passed the size check, probing the leading window for a
/// NUL byte before reading the rest: images, archives and Office documents
/// (common in document folders) then cost one small read instead of a full one.
/// None for binaries, read errors and files that grew past MAX_FILE_BYTES.
fn read_text_file(path: &Path) -> Option<Vec<u8>> {
    let mut file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.by_ref()
        .take(BINARY_PROBE as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if looks_binary(&bytes) {
        return None;
    }
    let rest = MAX_FILE_BYTES + 1 - bytes.len() as u64;
    file.take(rest).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return None;
    }
    Some(bytes)
}

/// rel is workspace-relative on purpose: matched against the absolute path, the
/// **/build/** glob of a "build" pattern also matches an ancestor folder, so a
/// workspace that lives in ~/build/app would find nothing.
fn is_ignored(globs: &GlobSet, rel: &str) -> bool {
    globs.is_match(rel)
}

fn has_glob_syntax(pattern: &str) -> bool {
    pattern.contains(['*', '?', '[', '{'])
}

/// Folders the walker can skip as a whole: a bare name in the ignore list or in
/// "files to exclude" matches a folder through **/name and everything below it
/// through **/name/**, so pruning such a folder drops exactly the files the
/// per-file checks would drop. Wildcard patterns only ever match files.
fn build_prune_set(ignore: &[String], exclude: Option<&str>) -> GlobSet {
    let excluded = exclude.unwrap_or("").split([',', ';', '\n']);
    let mut builder = GlobSetBuilder::new();
    for pattern in ignore.iter().map(String::as_str).chain(excluded) {
        let pattern = pattern.trim();
        if pattern.is_empty() || has_glob_syntax(pattern) {
            continue;
        }
        if let Ok(glob) = Glob::new(&format!("**/{pattern}")) {
            builder.add(glob);
        }
    }
    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().expect("empty glob set"))
}

/// Mirrors the explorer's ignore semantics: bare names match any path segment,
/// patterns with wildcards are treated as globs.
fn build_ignore_set(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let pattern = raw.trim();
        if pattern.is_empty() {
            continue;
        }
        let wildcard = has_glob_syntax(pattern);
        let candidates: Vec<String> = if wildcard {
            if pattern.contains('/') {
                vec![pattern.to_string(), format!("**/{pattern}")]
            } else {
                vec![format!("**/{pattern}")]
            }
        } else {
            vec![format!("**/{pattern}"), format!("**/{pattern}/**")]
        };
        for candidate in candidates {
            if let Ok(glob) = Glob::new(&candidate) {
                builder.add(glob);
            }
        }
    }
    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().expect("empty glob set"))
}

/// Parses the "files to include" field. Accepts a comma/whitespace separated
/// list; bare names match any depth, wildcards are matched as globs.
fn build_include_set(include: Option<&str>) -> Result<Option<GlobSet>, String> {
    let raw = match include {
        Some(raw) if !raw.trim().is_empty() => raw,
        _ => return Ok(None),
    };
    let mut builder = GlobSetBuilder::new();
    let mut added = false;
    for part in raw.split([',', ';', '\n']) {
        let pattern = part.trim();
        if pattern.is_empty() {
            continue;
        }
        let wildcard = has_glob_syntax(pattern);
        let candidates: Vec<String> = if wildcard {
            if pattern.contains('/') {
                vec![pattern.to_string(), format!("**/{pattern}")]
            } else {
                vec![format!("**/{pattern}")]
            }
        } else {
            vec![format!("**/{pattern}"), format!("**/{pattern}/**")]
        };
        for candidate in candidates {
            let glob =
                Glob::new(&candidate).map_err(|_| format!("Invalid include pattern: {pattern}"))?;
            builder.add(glob);
            added = true;
        }
    }
    if !added {
        return Ok(None);
    }
    builder
        .build()
        .map(Some)
        .map_err(|_| "Invalid include pattern".to_string())
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Builds a single-line preview clipped around the match and returns UTF-16
/// offsets (the unit JavaScript String#slice uses) relative to the preview.
fn build_preview(line: &str, match_start: usize, match_end: usize) -> (String, u32, u32) {
    let trimmed = line.trim();
    let lead = line.len().saturating_sub(line.trim_start().len());
    let start = match_start.saturating_sub(lead).min(trimmed.len());
    let end = match_end.saturating_sub(lead).min(trimmed.len()).max(start);
    let start = floor_char_boundary(trimmed, start);
    let end = floor_char_boundary(trimmed, end).max(start);
    let total_chars = trimmed.chars().count();

    if total_chars <= PREVIEW_MAX_CHARS {
        let match_start_units = utf16_len(&trimmed[..start]);
        let match_end_units = match_start_units + utf16_len(&trimmed[start..end]);
        return (
            trimmed.to_string(),
            match_start_units as u32,
            match_end_units as u32,
        );
    }

    let match_char_index = trimmed[..start].chars().count();
    let match_char_len = trimmed[start..end].chars().count();
    let mut window_start = match_char_index.saturating_sub(PREVIEW_LEAD_CHARS);
    if window_start + PREVIEW_MAX_CHARS < match_char_index + match_char_len {
        window_start = (match_char_index + match_char_len).saturating_sub(PREVIEW_MAX_CHARS);
    }
    // A match longer than the window (a regex such as .+ on minified code)
    // keeps its start visible and its highlight is clipped at the window end;
    // shifting the window past the match start used to panic below.
    let window_start = window_start.min(match_char_index);
    let window_end = (window_start + PREVIEW_MAX_CHARS).min(total_chars);

    // Byte offsets of the window, found without collecting the whole line
    // (up to MAX_FILE_BYTES on one minified line) into a Vec<char>.
    let byte_at = |char_index: usize| {
        trimmed
            .char_indices()
            .nth(char_index)
            .map_or(trimmed.len(), |(byte, _)| byte)
    };
    let window_start_byte = byte_at(window_start);
    let window_end_byte = byte_at(window_end);

    let has_lead = window_start > 0;
    let has_tail = window_end < total_chars;
    let mut preview = String::with_capacity(window_end_byte - window_start_byte + 6);
    if has_lead {
        preview.push('…');
    }
    preview.push_str(&trimmed[window_start_byte..window_end_byte]);
    if has_tail {
        preview.push('…');
    }

    let prefix_units = usize::from(has_lead);
    let before = &trimmed[window_start_byte..start];
    let matched = &trimmed[start..end.min(window_end_byte)];
    let preview_units = utf16_len(&preview);
    let match_start_units = (prefix_units + utf16_len(before)).min(preview_units);
    let match_end_units = (match_start_units + utf16_len(matched)).min(preview_units);
    (preview, match_start_units as u32, match_end_units as u32)
}

fn floor_char_boundary(text: &str, index: usize) -> usize {
    if index >= text.len() {
        return text.len();
    }
    let mut index = index;
    while !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new() -> Self {
            let id = COUNTER.fetch_add(1, Ordering::SeqCst);
            let root =
                std::env::temp_dir().join(format!("lume-search-{}-{}", std::process::id(), id));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).expect("create temp tree");
            crate::files::scope::register(&root);
            Self { root }
        }

        fn write(&self, relative: &str, content: &str) {
            self.write_bytes(relative, content.as_bytes());
        }

        fn write_bytes(&self, relative: &str, content: &[u8]) {
            let target = self.root.join(relative);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(target, content).expect("write fixture");
        }

        fn options(&self, query: &str) -> SearchOptions {
            SearchOptions {
                workspace_path: self.root.to_string_lossy().to_string(),
                query: query.to_string(),
                regex: false,
                case_sensitive: false,
                whole_word: false,
                include: None,
                exclude: None,
                ignore: Vec::new(),
                max_results: None,
                search_channel: None,
                search_id: None,
            }
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn finds_hits_with_line_column_and_offsets() {
        let tree = TempTree::new();
        tree.write("docs/notes.md", "first line\n  Lume reads well.\nlast\n");
        tree.write("src/main.rs", "fn main() {}\nlet lume = 1;\n");

        let result = run_search(tree.options("Lume")).expect("search");
        assert_eq!(result.hits.len(), 2);
        assert!(!result.truncated);
        assert_eq!(result.files_scanned, 2);

        let first = &result.hits[0];
        assert_eq!(first.rel_path, "docs/notes.md");
        assert_eq!(first.line, 2);
        assert_eq!(first.column, 3);
        assert_eq!(first.preview, "Lume reads well.");
        assert_eq!((first.match_start, first.match_end), (0, 4));
        assert!(Path::new(&first.path).ends_with("docs/notes.md"));

        let second = &result.hits[1];
        assert_eq!(second.rel_path, "src/main.rs");
        assert_eq!(second.line, 2);
        assert_eq!(second.column, 5);
        assert_eq!(second.preview, "let lume = 1;");
        assert_eq!((second.match_start, second.match_end), (4, 8));
    }

    #[test]
    fn respects_case_sensitivity() {
        let tree = TempTree::new();
        tree.write("a.txt", "Lume\nlume\nLUME\n");

        let mut options = tree.options("lume");
        options.case_sensitive = true;
        let sensitive = run_search(options).expect("search");
        assert_eq!(sensitive.hits.len(), 1);
        assert_eq!(sensitive.hits[0].preview, "lume");

        let insensitive = run_search(tree.options("lume")).expect("search");
        assert_eq!(insensitive.hits.len(), 3);
    }

    #[test]
    fn supports_regex_and_whole_word() {
        let tree = TempTree::new();
        tree.write("a.txt", "hello\nhallo\nconcatenate cat\ncat\n");

        let mut options = tree.options("h.llo");
        options.regex = true;
        let regex_hits = run_search(options).expect("search");
        assert_eq!(regex_hits.hits.len(), 2);

        let mut options = tree.options("cat");
        options.whole_word = true;
        let word_hits = run_search(options).expect("search");
        assert_eq!(word_hits.hits.len(), 2);
        assert_eq!(word_hits.hits[0].preview, "concatenate cat");
        assert_eq!(
            (word_hits.hits[0].match_start, word_hits.hits[0].match_end),
            (12, 15)
        );
    }

    #[test]
    fn refuses_invalid_regex_without_panicking() {
        let tree = TempTree::new();
        tree.write("a.txt", "anything\n");
        let mut options = tree.options("(unclosed");
        options.regex = true;
        let error = match run_search(options) {
            Ok(_) => panic!("invalid regex must fail"),
            Err(error) => error,
        };
        assert!(
            error.starts_with("Invalid regular expression:"),
            "unexpected: {error}"
        );
    }

    #[test]
    fn applies_include_glob() {
        let tree = TempTree::new();
        tree.write("a.ts", "needle\n");
        tree.write("b.rs", "needle\n");
        tree.write("src/nested/c.ts", "needle\n");
        tree.write("src/nested/d.md", "needle\n");

        let mut options = tree.options("needle");
        options.include = Some("*.ts".to_string());
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 2);
        assert!(result.hits.iter().all(|hit| hit.rel_path.ends_with(".ts")));

        let mut options = tree.options("needle");
        options.include = Some("src/**".to_string());
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 2);
        assert!(result
            .hits
            .iter()
            .all(|hit| hit.rel_path.starts_with("src/")));
    }

    #[test]
    fn applies_ignore_patterns() {
        let tree = TempTree::new();
        tree.write("keep.md", "needle\n");
        tree.write("vendor/secret.md", "needle\n");
        tree.write("build/output.md", "needle\n");

        let mut options = tree.options("needle");
        options.ignore = vec!["vendor".to_string(), "build".to_string()];
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].rel_path, "keep.md");
    }

    #[test]
    fn skips_binary_and_oversized_files() {
        let tree = TempTree::new();
        tree.write("readme.md", "needle\n");
        tree.write_bytes("blob.bin", &[0, 1, 2, b'n', b'e', b'e', b'd', b'l', b'e']);
        let mut large = String::with_capacity(MAX_FILE_BYTES as usize + 64);
        large.push_str("needle ");
        while large.len() as u64 <= MAX_FILE_BYTES {
            large.push_str("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
        }
        tree.write("huge.md", &large);

        let result = run_search(tree.options("needle")).expect("search");
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].rel_path, "readme.md");
        assert_eq!(result.files_scanned, 1);
    }

    #[test]
    fn caps_results_and_reports_truncation() {
        let tree = TempTree::new();
        tree.write("a.txt", "hit\nhit\nhit\nhit\n");

        let mut options = tree.options("hit");
        options.max_results = Some(2);
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 2);
        assert!(result.truncated);
    }

    #[test]
    fn clips_long_previews_around_the_match() {
        let tree = TempTree::new();
        let line = "a".repeat(300) + " needle " + &"b".repeat(300);
        tree.write("long.txt", &(line + "\n"));

        let result = run_search(tree.options("needle")).expect("search");
        assert_eq!(result.hits.len(), 1);
        let hit = &result.hits[0];
        assert!(hit.preview.chars().count() <= PREVIEW_MAX_CHARS + 2);
        let start = hit.match_start as usize;
        let end = hit.match_end as usize;
        let preview_chars: Vec<char> = hit.preview.chars().collect();
        let highlighted: String = preview_chars[start..end].iter().collect();
        assert_eq!(highlighted, "needle");
        assert!(hit.preview.starts_with('…'));
        assert!(hit.preview.ends_with('…'));
    }

    fn hit_paths(options: SearchOptions) -> Vec<String> {
        let result = run_search(options).expect("search");
        result.hits.into_iter().map(|hit| hit.rel_path).collect()
    }

    #[test]
    fn a_workspace_inside_a_repository_follows_the_rules_from_its_top() {
        let tree = TempTree::new();
        git2::Repository::init(&tree.root).expect("init");
        tree.write(".gitignore", "app/secret.txt\n*.log\n");
        tree.write(".git/info/exclude", "scratch.md\n");
        for file in [
            "app/secret.txt",
            "app/a.log",
            "app/scratch.md",
            "app/main.go",
            "app/src/x.go",
        ] {
            tree.write(file, "needle\n");
        }
        let root = tree.root.join("app");
        crate::files::scope::register(&root);
        let mut options = tree.options("needle");
        options.workspace_path = root.to_string_lossy().to_string();
        let mut paths = hit_paths(options);
        paths.sort();
        assert_eq!(paths, vec!["main.go".to_string(), "src/x.go".to_string()]);
    }

    #[test]
    fn a_folder_outside_any_repository_applies_its_gitignore_files() {
        let tree = TempTree::new();
        tree.write(".gitignore", "out.txt\n");
        tree.write("sub/.gitignore", "gen/\n");
        for file in ["out.txt", "keep.txt", "sub/a.go", "sub/gen/b.go"] {
            tree.write(file, "needle\n");
        }
        let mut paths = hit_paths(tree.options("needle"));
        paths.sort();
        assert_eq!(paths, vec!["keep.txt".to_string(), "sub/a.go".to_string()]);
    }

    #[test]
    fn searches_hidden_files_but_not_git_internals() {
        let tree = TempTree::new();
        tree.write(".hidden.md", "needle\n");
        tree.write(".git/config", "needle\n");

        let result = run_search(tree.options("needle")).expect("search");
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].rel_path, ".hidden.md");
    }

    #[test]
    fn ignore_patterns_match_workspace_relative_paths_only() {
        // The workspace itself lives below a folder named like an ignore
        // pattern (~/build/app); only paths inside the workspace count.
        let tree = TempTree::new();
        tree.write("build/app/src/notes.md", "needle\n");
        tree.write("build/app/build/out.md", "needle\n");

        let mut options = tree.options("needle");
        options.workspace_path = tree.root.join("build/app").to_string_lossy().to_string();
        options.ignore = vec!["build".to_string()];
        let result = run_search(options).expect("search");
        let paths: Vec<&str> = result
            .hits
            .iter()
            .map(|hit| hit.rel_path.as_str())
            .collect();
        assert_eq!(paths, vec!["src/notes.md"]);
    }

    #[test]
    fn pruned_folders_drop_the_same_files_as_per_file_checks() {
        let tree = TempTree::new();
        tree.write("keep.md", "needle\n");
        tree.write("node_modules/pkg/index.md", "needle\n");
        tree.write("deep/node_modules/x.md", "needle\n");
        tree.write("docs/gen/a.md", "needle\n");
        tree.write("trace.log", "needle\n");
        // A folder named like a wildcard pattern is still walked: *.log only
        // ever matched files, never the files inside such a folder.
        tree.write("archive.log/inside.md", "needle\n");

        let mut options = tree.options("needle");
        options.ignore = vec!["node_modules".to_string(), "*.log".to_string()];
        options.exclude = Some("gen".to_string());
        let result = run_search(options).expect("search");
        let paths: Vec<&str> = result
            .hits
            .iter()
            .map(|hit| hit.rel_path.as_str())
            .collect();
        assert_eq!(paths, vec!["archive.log/inside.md", "keep.md"]);
    }

    #[test]
    fn classifies_binaries_by_the_leading_probe_window() {
        let tree = TempTree::new();
        // A NUL after the probe window keeps a file textual, and the part read
        // after the probe is searched too.
        let mut late = b"needle\n".to_vec();
        late.extend(std::iter::repeat(b'x').take(BINARY_PROBE + 16));
        late.extend_from_slice(b"\0\nneedle again\n");
        tree.write_bytes("late-nul.txt", &late);
        // A NUL inside the window marks the file binary however late the match.
        let mut early = vec![0u8; 4];
        early.extend(std::iter::repeat(b'y').take(BINARY_PROBE * 2));
        early.extend_from_slice(b"\nneedle\n");
        tree.write_bytes("early-nul.bin", &early);

        let result = run_search(tree.options("needle")).expect("search");
        let lines: Vec<(&str, u32)> = result
            .hits
            .iter()
            .map(|hit| (hit.rel_path.as_str(), hit.line))
            .collect();
        assert_eq!(lines, vec![("late-nul.txt", 1), ("late-nul.txt", 3)]);
        assert_eq!(result.files_scanned, 1);
    }

    #[test]
    fn previews_a_match_longer_than_the_preview_window() {
        let tree = TempTree::new();
        tree.write("minified.js", &format!("{}\n", "a".repeat(300)));

        let mut options = tree.options(".+");
        options.regex = true;
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 1);
        let hit = &result.hits[0];
        // The match start stays visible; the highlight is clipped at the window.
        assert_eq!(hit.preview, format!("{}…", "a".repeat(PREVIEW_MAX_CHARS)));
        assert_eq!(
            (hit.match_start, hit.match_end),
            (0, PREVIEW_MAX_CHARS as u32)
        );
    }

    #[test]
    fn clipped_previews_report_utf16_offsets() {
        let tree = TempTree::new();
        let line = "😀".repeat(100) + "中文needle" + &"é".repeat(150);
        tree.write("wide.txt", &(line + "\n"));

        let result = run_search(tree.options("needle")).expect("search");
        assert_eq!(result.hits.len(), 1);
        let hit = &result.hits[0];
        assert!(hit.preview.starts_with('…') && hit.preview.ends_with('…'));
        let units: Vec<u16> = hit.preview.encode_utf16().collect();
        let highlighted =
            String::from_utf16(&units[hit.match_start as usize..hit.match_end as usize]).unwrap();
        assert_eq!(highlighted, "needle");
        assert_eq!(hit.column, 103);
    }

    #[test]
    fn literal_and_anchored_searches_keep_per_line_semantics() {
        let tree = TempTree::new();
        tree.write("crlf.txt", "alpha\r\nneedle\r\nneedles\r\n");
        tree.write("anchored.txt", "first\n  cat\ncat\n");

        let mut options = tree.options("needle");
        options.whole_word = true;
        let words = run_search(options).expect("search");
        assert_eq!(words.hits.len(), 1);
        assert_eq!(
            (words.hits[0].line, words.hits[0].preview.as_str()),
            (2, "needle")
        );

        let mut options = tree.options("^cat$");
        options.regex = true;
        let anchored = run_search(options).expect("search");
        assert_eq!(anchored.hits.len(), 1);
        assert_eq!(anchored.hits[0].rel_path, "anchored.txt");
        assert_eq!(anchored.hits[0].line, 3);
    }

    /// Reference answer: every line match of every file, read sequentially
    /// and sorted, with no walker, threads or pruning involved.
    fn brute_force(root: &Path, pattern: &str) -> Vec<(String, u32)> {
        let matcher = regex::Regex::new(pattern).expect("pattern");
        let mut found = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(&dir).expect("read dir").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                // rel_path uses forward slashes on every platform.
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                let text = fs::read_to_string(&path).expect("read");
                for (index, line) in text.split('\n').enumerate() {
                    if matcher.is_match(line) {
                        found.push((rel.clone(), index as u32 + 1));
                    }
                }
            }
        }
        found.sort();
        found
    }

    fn wide_tree() -> TempTree {
        let tree = TempTree::new();
        for dir in 0..12 {
            for file in 0..25 {
                let mut body = String::new();
                for line in 0..12 {
                    if (dir * 7 + file * 3 + line) % 5 == 0 {
                        body.push_str(&format!("let needle_{dir}_{file} = {line};\n"));
                    } else {
                        body.push_str("filler text without the word\n");
                    }
                }
                tree.write(&format!("d{dir:02}/sub{}/f{file:02}.txt", file % 3), &body);
            }
        }
        tree
    }

    fn hit_lines(result: &SearchResult) -> Vec<(String, u32)> {
        result
            .hits
            .iter()
            .map(|hit| (hit.rel_path.clone(), hit.line))
            .collect()
    }

    #[test]
    fn parallel_results_match_a_sequential_scan_and_are_stable() {
        let tree = wide_tree();
        let expected = brute_force(&tree.root, "(?i)needle");
        assert!(
            expected.len() > 400,
            "fixture too small: {}",
            expected.len()
        );

        let mut options = tree.options("needle");
        options.max_results = Some(HARD_MAX_RESULTS);
        let full = run_search(options).expect("search");
        // More hits than the hard cap: the kept page is the sorted prefix.
        assert!(full.truncated);
        assert_eq!(hit_lines(&full), expected[..HARD_MAX_RESULTS].to_vec());

        for limit in [1, 7, 60, 200] {
            let first = {
                let mut options = tree.options("needle");
                options.max_results = Some(limit);
                run_search(options).expect("search")
            };
            assert!(first.truncated);
            assert_eq!(
                hit_lines(&first),
                expected[..limit].to_vec(),
                "limit {limit}"
            );
            for _ in 0..4 {
                let mut options = tree.options("needle");
                options.max_results = Some(limit);
                let again = run_search(options).expect("search");
                assert_eq!(hit_lines(&again), hit_lines(&first), "limit {limit}");
                assert!(again.truncated);
            }
        }

        // A query whose hits all fit reads every file and is not truncated.
        let mut options = tree.options("needle_3_");
        options.max_results = Some(HARD_MAX_RESULTS);
        let narrow = run_search(options).expect("search");
        assert!(!narrow.truncated);
        assert_eq!(narrow.files_scanned, 300);
        assert_eq!(hit_lines(&narrow), brute_force(&tree.root, "(?i)needle_3_"));
    }

    #[test]
    fn exactly_max_results_hits_are_not_truncated() {
        let tree = TempTree::new();
        tree.write("a.txt", "hit\nhit\n");
        tree.write("b/c.txt", "hit\n");
        let mut options = tree.options("hit");
        options.max_results = Some(3);
        let result = run_search(options).expect("search");
        assert_eq!(result.hits.len(), 3);
        assert!(!result.truncated);
    }

    fn on_channel(mut options: SearchOptions, channel: &str, id: u64) -> SearchOptions {
        options.search_channel = Some(channel.to_string());
        options.search_id = Some(id);
        options
    }

    #[test]
    fn a_newer_search_on_the_channel_cancels_an_older_one() {
        let tree = wide_tree();
        let channel = format!("test-cancel-{}", COUNTER.fetch_add(1, Ordering::SeqCst));
        // A newer search (id 2) is running on the channel.
        let newer = CancelToken::register(Some(&channel), Some(2));

        let stale = run_search(on_channel(tree.options("needle"), &channel, 1)).expect("search");
        assert!(stale.cancelled);
        assert!(stale.hits.is_empty() && !stale.truncated);
        assert_eq!(stale.files_scanned, 0);

        // The newest id, another channel and channel-less searches run on.
        let current = run_search(on_channel(tree.options("needle"), &channel, 3)).expect("search");
        assert!(!current.cancelled && !current.hits.is_empty());
        let other =
            run_search(on_channel(tree.options("needle"), "test-other", 1)).expect("search");
        assert!(!other.cancelled && !other.hits.is_empty());
        let plain = run_search(tree.options("needle")).expect("search");
        assert!(!plain.cancelled && !plain.hits.is_empty());

        // id 3 superseded the held token too.
        assert!(newer.is_cancelled());
        drop(newer);
        // An idle channel is forgotten, so a reloaded page starting at id 1
        // is not cancelled by the ids of the page before it.
        assert!(!channels().contains_key(&channel));
        let fresh = run_search(on_channel(tree.options("needle"), &channel, 1)).expect("search");
        assert!(!fresh.cancelled);
    }

    /// Manual timing run over a real folder (not part of the suite):
    /// LUME_SEARCH_BENCH_DIR=<dir> [LUME_SEARCH_BENCH_OUT=<file.json>]
    /// cargo test --release bench_search_dir -- --ignored --nocapture
    #[test]
    #[ignore]
    fn bench_search_dir() {
        let Ok(dir) = std::env::var("LUME_SEARCH_BENCH_DIR") else {
            return;
        };
        crate::files::scope::register(Path::new(&dir));
        let symbol = r"(?:^\s*(?:pub(?:\([^)]*\))?\s+|export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|final\s+|abstract\s+|async\s+)*(?:fn|function|func(?:\s*\([^)]*\))?|class|interface|struct|enum|trait|type|record|def|const|let)\s+([\w$]*?run[\w$]*)\b)|(?:^(#{1,6})\s+(.*run.*)$)";
        let cases: Vec<(&str, &str, bool, Option<usize>)> = vec![
            ("rare literal", "zq_lume_absent_needle", false, Some(500)),
            ("common literal", "the", false, Some(500)),
            ("medium literal", "async", false, Some(500)),
            ("symbol regex", symbol, true, Some(160)),
        ];
        let extra = std::env::var("LUME_SEARCH_BENCH_QUERY").unwrap_or_default();
        let mut cases = cases;
        if !extra.is_empty() {
            cases = vec![("extra literal", extra.as_str(), false, Some(500))];
        }
        let mut dump = Vec::new();
        for (label, query, regex, max) in cases {
            let make = || SearchOptions {
                workspace_path: dir.clone(),
                query: query.to_string(),
                regex,
                case_sensitive: false,
                whole_word: false,
                include: None,
                exclude: None,
                ignore: vec!["node_modules".to_string(), "target".to_string()],
                max_results: max,
                search_channel: None,
                search_id: None,
            };
            let _ = run_search(make()).expect("warm-up");
            let mut times = Vec::new();
            let mut last = None;
            for _ in 0..5 {
                let started = std::time::Instant::now();
                let result = run_search(make()).expect("search");
                times.push(started.elapsed().as_secs_f64() * 1000.0);
                last = Some(result);
            }
            times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let result = last.unwrap();
            println!(
                "{label:>15}: median {:.1} ms (min {:.1}, max {:.1}) hits {} truncated {} files {}",
                times[2],
                times[0],
                times[4],
                result.hits.len(),
                result.truncated,
                result.files_scanned
            );
            dump.push(serde_json::json!({ "label": label, "result": result }));
        }
        // Cancellation latency: a full scan superseded 30 ms in.
        let make = |id| SearchOptions {
            workspace_path: dir.clone(),
            query: "zq_lume_absent_needle".to_string(),
            regex: false,
            case_sensitive: false,
            whole_word: false,
            include: None,
            exclude: None,
            ignore: vec!["node_modules".to_string(), "target".to_string()],
            max_results: None,
            search_channel: Some("bench".to_string()),
            search_id: Some(id),
        };
        let options = make(1);
        let worker = std::thread::spawn(move || run_search(options).expect("search"));
        std::thread::sleep(std::time::Duration::from_millis(30));
        let superseded = std::time::Instant::now();
        let newer = CancelToken::register(Some("bench"), Some(2));
        let stale = worker.join().expect("join");
        println!(
            "{:>15}: returned {:.1} ms after the newer id, cancelled {} files {}",
            "cancel",
            superseded.elapsed().as_secs_f64() * 1000.0,
            stale.cancelled,
            stale.files_scanned
        );
        drop(newer);
        if let Ok(out) = std::env::var("LUME_SEARCH_BENCH_OUT") {
            fs::write(out, serde_json::to_string_pretty(&dump).unwrap()).unwrap();
        }
    }
}
