use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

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
}

#[tauri::command]
pub async fn search_text(opts: SearchOptions) -> Result<SearchResult, String> {
    crate::blocking::run(move || run_search(opts)).await
}

fn run_search(opts: SearchOptions) -> Result<SearchResult, String> {
    let root = super::workspace::canonical_dir(&opts.workspace_path)?;
    crate::scope::require(&root)?;
    let query = opts.query.as_str();
    if query.trim().is_empty() {
        return Ok(SearchResult {
            hits: Vec::new(),
            truncated: false,
            files_scanned: 0,
        });
    }

    let matcher = build_matcher(query, &opts)?;
    let ignore_globs = build_ignore_set(&opts.ignore);
    let include_globs = build_include_set(opts.include.as_deref())?;
    let exclude_globs = build_include_set(opts.exclude.as_deref())?;
    let max_results = opts
        .max_results
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, HARD_MAX_RESULTS);

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut files_scanned: u32 = 0;
    let mut truncated = false;

    let walker = ignore::WalkBuilder::new(&root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .follow_links(false)
        .max_depth(Some(64))
        .build();

    'walk: for entry in walker.flatten() {
        let path = entry.path();
        if path == root {
            continue;
        }
        let file_type = match entry.file_type() {
            Some(kind) => kind,
            None => continue,
        };
        if !file_type.is_file() {
            continue;
        }
        let rel = match path.strip_prefix(&root) {
            Ok(relative) => relative.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if rel.is_empty() || rel.split('/').any(|segment| segment == ".git") {
            continue;
        }
        if is_ignored(&ignore_globs, path, &rel) {
            continue;
        }
        if let Some(include) = &include_globs {
            if !include.is_match(&rel) {
                continue;
            }
        }
        if let Some(exclude) = &exclude_globs {
            if exclude.is_match(&rel) {
                continue;
            }
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
            continue;
        }
        if metadata.len() == 0 {
            files_scanned = files_scanned.saturating_add(1);
            continue;
        }
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };
        if looks_binary(&bytes) {
            continue;
        }
        files_scanned = files_scanned.saturating_add(1);
        let text = String::from_utf8_lossy(&bytes);

        for (index, raw_line) in text.split('\n').enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let found = match matcher.find(line) {
                Some(found) => found,
                None => continue,
            };
            if hits.len() >= max_results {
                truncated = true;
                break 'walk;
            }
            let (preview, match_start, match_end) = build_preview(line, found.start(), found.end());
            let column = line[..found.start().min(line.len())].chars().count() + 1;
            hits.push(SearchHit {
                path: path.to_string_lossy().to_string(),
                rel_path: rel.clone(),
                line: (index + 1).min(u32::MAX as usize) as u32,
                column: column.min(u32::MAX as usize) as u32,
                preview,
                match_start,
                match_end,
            });
        }
    }

    hits.sort_by(|a, b| {
        a.rel_path
            .cmp(&b.rel_path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });

    Ok(SearchResult {
        hits,
        truncated,
        files_scanned,
    })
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

fn is_ignored(globs: &GlobSet, path: &Path, rel: &str) -> bool {
    globs.is_match(path) || globs.is_match(rel)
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
        let wildcard = pattern.contains(['*', '?', '[', '{']);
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
        let wildcard = pattern.contains(['*', '?', '[', '{']);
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

    let chars: Vec<char> = trimmed.chars().collect();
    let match_char_index = trimmed[..start].chars().count();
    let match_char_len = trimmed[start..end].chars().count();
    let mut window_start = match_char_index.saturating_sub(PREVIEW_LEAD_CHARS);
    if window_start + PREVIEW_MAX_CHARS < match_char_index + match_char_len {
        window_start = (match_char_index + match_char_len).saturating_sub(PREVIEW_MAX_CHARS);
    }
    let window_end = (window_start + PREVIEW_MAX_CHARS).min(total_chars);

    let has_lead = window_start > 0;
    let has_tail = window_end < total_chars;
    let mut preview = String::new();
    if has_lead {
        preview.push('…');
    }
    for ch in &chars[window_start..window_end] {
        preview.push(*ch);
    }
    if has_tail {
        preview.push('…');
    }

    let prefix_units = usize::from(has_lead);
    let before: String = chars[window_start..match_char_index].iter().collect();
    let matched_len = match_char_len.min(window_end.saturating_sub(match_char_index));
    let matched: String = chars[match_char_index..match_char_index + matched_len]
        .iter()
        .collect();
    let match_start_units = (prefix_units + utf16_len(&before)).min(utf16_len(&preview));
    let match_end_units = (match_start_units + utf16_len(&matched)).min(utf16_len(&preview));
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
            crate::scope::register(&root);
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
        assert!(first.path.ends_with("docs/notes.md"));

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

    #[test]
    fn searches_hidden_files_but_not_git_internals() {
        let tree = TempTree::new();
        tree.write(".hidden.md", "needle\n");
        tree.write(".git/config", "needle\n");

        let result = run_search(tree.options("needle")).expect("search");
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].rel_path, ".hidden.md");
    }
}
