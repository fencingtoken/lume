//! Go import resolution and declaration search without an LSP or gopls.
//!
//! The read-only code viewer needs to jump from an import path (or a qualified
//! symbol such as server.Listen) to source on disk. That only requires three
//! pieces of information:
//!
//! * the go.mod above the current file, which defines the local module and its
//!   required external modules,
//! * GOROOT for the standard library,
//! * GOMODCACHE for downloaded modules.
//!
//! These helpers intentionally do not implement a complete Go module graph:
//! build tags, workspaces (go.work), toolchain switches and vendor directories
//! are out of scope. replace directives are honoured because they are cheap to
//! parse and common in local development, in both inline and block forms.
//! Every filesystem or toolchain miss becomes dir: null (never a hard IPC error)
//! so the viewer can show its normal definition-not-found toast.

use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

/// The viewer shows at most this many declaration hits for one package.
const MAX_SYMBOL_HITS: usize = 40;
/// Skip implausibly large .go files instead of blocking the IPC call.
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;
/// Declaration previews are single lines clipped to roughly this many chars.
const PREVIEW_MAX_CHARS: usize = 200;

/// Where an import path points on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoImportResolution {
    /// Package directory; None when the import is not available on disk.
    pub dir: Option<String>,
    /// True for the standard library and downloaded modules.
    pub external: bool,
    /// The import path exactly as requested.
    pub import_path: String,
    /// Local go.mod module for local packages, the matched required module for
    /// external packages, and None for the standard library.
    pub module: Option<String>,
    /// Actual package clause name (not necessarily the import path basename).
    pub package_name: Option<String>,
}

/// One declaration line found inside a Go package directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoSymbolHit {
    /// Absolute path of the .go file that declares the symbol.
    pub path: String,
    /// 1-based line number.
    pub line: u32,
    /// 1-based character column of the declared name.
    pub column: u32,
    /// Trimmed declaration line, clipped for the definition menu.
    pub preview: String,
    /// One of func, type, var or const.
    pub kind: String,
}

/// Resolve a Go import path for a file inside a workspace.
#[tauri::command]
pub async fn go_resolve_import(
    workspace_path: String,
    file_path: String,
    import_path: String,
) -> Result<GoImportResolution, String> {
    crate::blocking::run(move || resolve_import_sync(&workspace_path, &file_path, &import_path))
        .await
}

/// Find declaration hits for an exact symbol name in one package directory.
#[tauri::command]
pub async fn go_find_symbols(
    dir: String,
    name: String,
    include_methods: Option<bool>,
) -> Result<Vec<GoSymbolHit>, String> {
    let include_methods = include_methods.unwrap_or(true);
    crate::blocking::run(move || find_symbols_sync_opts(&dir, &name, include_methods)).await
}

fn read_package_name(dir: &Path) -> Option<String> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("go"))
        .filter(|path| !path.to_string_lossy().ends_with("_test.go"))
        .collect();
    files.sort();
    for file in files {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        for line in text.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("package ") {
                let name = rest.split_whitespace().next().unwrap_or("");
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Import resolution
// ---------------------------------------------------------------------------

/// Synchronous entry point used by the command and by integration tests. The
/// Go toolchain is consulted lazily, and each go env key is cached.
pub fn resolve_import_sync(
    workspace_path: &str,
    file_path: &str,
    import_path: &str,
) -> Result<GoImportResolution, String> {
    resolve_import_with_env(workspace_path, file_path, import_path, &detected_go_env)
}

/// Resolution body with an injectable environment lookup so tests do not need
/// a real Go installation or a writable GOMODCACHE.
fn resolve_import_with_env(
    workspace_path: &str,
    file_path: &str,
    import_path: &str,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<GoImportResolution, String> {
    let import_path = import_path.trim();
    if import_path.is_empty() {
        return Err("导入路径不能为空".to_string());
    }
    if !is_valid_import_path(import_path) {
        return Err("导入路径无效".to_string());
    }

    // The go.mod nearest the open file wins; only when the file lives outside
    // any module do we fall back to the workspace root (e.g. an untitled file).
    let located = nearest_go_mod(file_path).or_else(|| nearest_go_mod(workspace_path));
    let (module_root, go_mod) = match located {
        Some((root, parsed)) => (Some(root), Some(parsed)),
        None => (None, None),
    };
    let local_module = go_mod.as_ref().and_then(|parsed| parsed.module.clone());

    if let (Some(root), Some(module)) = (module_root.as_ref(), local_module.as_ref()) {
        if let Some(suffix) = import_suffix(import_path, module) {
            let dir = package_path(root, suffix);
            let package_name = dir.is_dir().then(|| read_package_name(&dir)).flatten();
            return Ok(GoImportResolution {
                dir: dir.is_dir().then(|| display_path(&dir)),
                external: false,
                import_path: import_path.to_string(),
                module: Some(module.clone()),
                package_name,
            });
        }
    }

    // The standard library is identified by its first path segment (no dot).
    if is_standard_library(import_path) {
        let dir = go_env("GOROOT").and_then(|root| {
            let candidate = root.join("src").join(import_path);
            candidate.is_dir().then(|| display_path(&candidate))
        });
        let package_name = dir
            .as_deref()
            .and_then(|path| read_package_name(Path::new(path)));
        return Ok(GoImportResolution {
            dir,
            external: true,
            import_path: import_path.to_string(),
            module: None,
            package_name,
        });
    }

    // External modules: the longest matching require directive owns the package.
    let matched = go_mod
        .as_ref()
        .and_then(|parsed| parsed.longest_requirement(import_path));
    let dir = matched.and_then(|requirement| {
        let suffix = import_suffix(import_path, &requirement.module).unwrap_or("");
        let root = external_package_root(
            go_mod.as_ref().expect("module matched a requirement"),
            requirement,
            module_root.as_deref(),
            go_env,
        )?;
        let candidate = package_path(&root, suffix);
        candidate.is_dir().then(|| display_path(&candidate))
    });
    let package_name = dir
        .as_deref()
        .and_then(|path| read_package_name(Path::new(path)));
    Ok(GoImportResolution {
        dir,
        external: true,
        import_path: import_path.to_string(),
        module: matched.map(|requirement| requirement.module.clone()),
        package_name,
    })
}

/// Parsed subset of a go.mod file that the resolver needs.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct GoMod {
    module: Option<String>,
    requires: Vec<Requirement>,
    replaces: Vec<Replace>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Requirement {
    module: String,
    version: String,
}

/// A replace directive. Local path replacements have new_path; module
/// replacements have new_module plus new_version.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Replace {
    old_module: String,
    old_version: Option<String>,
    new_module: Option<String>,
    new_version: Option<String>,
    new_path: Option<String>,
}

impl GoMod {
    /// The longest require module path that prefixes the import path.
    fn longest_requirement(&self, import_path: &str) -> Option<&Requirement> {
        self.requires
            .iter()
            .filter(|requirement| import_suffix(import_path, &requirement.module).is_some())
            .max_by_key(|requirement| requirement.module.len())
    }

    /// Version-specific replacements win over module-wide ones; later duplicates
    /// win, mirroring how the file is read top to bottom.
    fn find_replace(&self, requirement: &Requirement) -> Option<&Replace> {
        self.replaces
            .iter()
            .filter(|replacement| {
                replacement.old_module == requirement.module
                    && replacement
                        .old_version
                        .as_deref()
                        .map_or(true, |version| version == requirement.version)
            })
            .max_by_key(|replacement| usize::from(replacement.old_version.is_some()))
    }
}

/// Read the nearest go.mod at or above an anchor path.
fn nearest_go_mod(anchor: &str) -> Option<(PathBuf, GoMod)> {
    let anchor = anchor.trim();
    if anchor.is_empty() {
        return None;
    }
    let path = Path::new(anchor);
    let mut current = start_directory(path)?;
    loop {
        let candidate = current.join("go.mod");
        if candidate.is_file() {
            if let Ok(text) = fs::read_to_string(&candidate) {
                return Some((current.to_path_buf(), parse_go_mod(&text)));
            }
        }
        current = current.parent()?;
    }
}

/// A file path starts the search in its parent directory, a directory starts at
/// itself. Nonexistent paths (unsaved files) are treated as files.
fn start_directory(path: &Path) -> Option<&Path> {
    // Existing directories start at themselves; files (including unsaved
    // nonexistent paths) start at their parent.
    if path.is_dir() {
        Some(path)
    } else {
        path.parent()
    }
}

/// Parse the parts of the Go module file that affect navigation.
fn parse_go_mod(text: &str) -> GoMod {
    let mut parsed = GoMod::default();
    let mut lines = text.lines();

    while let Some(raw) = lines.next() {
        let line = strip_comment(raw).trim();
        if line.is_empty() {
            continue;
        }

        if let Some(rest) = directive_rest(line, "module") {
            if parsed.module.is_none() {
                let candidate = unquote(rest);
                if !candidate.is_empty() {
                    parsed.module = Some(candidate);
                }
            }
            continue;
        }

        if let Some(rest) = directive_rest(line, "require") {
            if rest == "(" {
                for raw_entry in lines.by_ref() {
                    let entry = strip_comment(raw_entry).trim();
                    if entry.is_empty() {
                        continue;
                    }
                    if entry.starts_with(')') {
                        break;
                    }
                    if let Some(requirement) = parse_require(entry) {
                        parsed.requires.push(requirement);
                    }
                }
            } else if let Some(requirement) = parse_require(rest) {
                parsed.requires.push(requirement);
            }
            continue;
        }

        if let Some(rest) = directive_rest(line, "replace") {
            if rest == "(" {
                for raw_entry in lines.by_ref() {
                    let entry = strip_comment(raw_entry).trim();
                    if entry.is_empty() {
                        continue;
                    }
                    if entry.starts_with(')') {
                        break;
                    }
                    parse_replace(entry, &mut parsed);
                }
            } else {
                parse_replace(rest, &mut parsed);
            }
        }
    }
    parsed
}

/// Match a go.mod keyword only when followed by whitespace or end of line, so
/// modulefoo is not mistaken for a directive.
fn directive_rest<'a>(line: &'a str, keyword: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(keyword)?;
    if rest.is_empty() {
        return Some("");
    }
    if rest.starts_with(|ch: char| ch.is_whitespace()) {
        Some(rest.trim())
    } else {
        None
    }
}

fn strip_comment(line: &str) -> &str {
    match line.find("//") {
        Some(index) => &line[..index],
        None => line,
    }
}

fn unquote(token: &str) -> String {
    let token = token.trim();
    if token.len() >= 2 && token.starts_with('"') && token.ends_with('"') {
        token[1..token.len() - 1].to_string()
    } else {
        token.to_string()
    }
}

fn parse_require(entry: &str) -> Option<Requirement> {
    let mut fields = entry.split_whitespace();
    let module = unquote(fields.next()?);
    let version = unquote(fields.next()?);
    if module.is_empty() || version.is_empty() {
        return None;
    }
    Some(Requirement { module, version })
}

fn parse_replace(entry: &str, parsed: &mut GoMod) {
    let Some((left, right)) = entry.split_once("=>") else {
        return;
    };
    let left: Vec<&str> = left.split_whitespace().collect();
    let right: Vec<&str> = right.split_whitespace().collect();
    let (Some(old_module), Some(new_first)) = (left.first(), right.first()) else {
        return;
    };
    let old_version = left.get(1).map(|version| unquote(version));
    let new_first = unquote(new_first);
    let local_path = new_first.starts_with("./")
        || new_first.starts_with("../")
        || Path::new(&new_first).is_absolute();
    if local_path {
        // A filesystem replacement must not carry a version.
        if right.len() > 1 {
            return;
        }
        parsed.replaces.push(Replace {
            old_module: unquote(old_module),
            old_version,
            new_module: None,
            new_version: None,
            new_path: Some(new_first),
        });
    } else {
        parsed.replaces.push(Replace {
            old_module: unquote(old_module),
            old_version,
            new_module: Some(new_first),
            new_version: right.get(1).map(|version| unquote(version)),
            new_path: None,
        });
    }
}

/// Root directory for an external requirement, honouring replace directives.
fn external_package_root(
    go_mod: &GoMod,
    requirement: &Requirement,
    module_root: Option<&Path>,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(replacement) = go_mod.find_replace(requirement) {
        if let Some(local_path) = &replacement.new_path {
            let base = Path::new(local_path);
            return Some(if base.is_absolute() {
                base.to_path_buf()
            } else {
                module_root?.join(base)
            });
        }
        if let (Some(new_module), Some(new_version)) =
            (&replacement.new_module, &replacement.new_version)
        {
            return go_env("GOMODCACHE")
                .map(|cache| cache.join(cache_dir_name(new_module, new_version)));
        }
    }
    go_env("GOMODCACHE")
        .map(|cache| cache.join(cache_dir_name(&requirement.module, &requirement.version)))
}

/// Go module cache escaping: every ASCII uppercase letter becomes ! plus its
/// lowercase form, for module paths and versions alike.
fn cache_dir_name(module: &str, version: &str) -> String {
    format!("{}@{}", escape_go_path(module), escape_go_path(version))
}

fn escape_go_path(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch.is_ascii_uppercase() {
            escaped.push('!');
            escaped.push(ch.to_ascii_lowercase());
        } else {
            escaped.push(ch);
        }
    }
    escaped
}

/// The suffix after a module/import prefix, or None when there is no component
/// boundary (so example.com/apple does not match module example.com/app).
fn import_suffix<'a>(import_path: &'a str, prefix: &str) -> Option<&'a str> {
    if import_path == prefix {
        return Some("");
    }
    import_path
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('/'))
}

fn package_path(base: &Path, suffix: &str) -> PathBuf {
    if suffix.is_empty() {
        base.to_path_buf()
    } else {
        base.join(suffix)
    }
}

/// Reject escapes and malformed paths sourced from file contents.
fn is_valid_import_path(import_path: &str) -> bool {
    if import_path.starts_with('/') || import_path.contains('\\') || import_path.contains('\0') {
        return false;
    }
    import_path
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn is_standard_library(import_path: &str) -> bool {
    let first = import_path.split('/').next().unwrap_or(import_path);
    !first.is_empty() && !first.contains('.')
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// go env <key> once per key. A missing toolchain or failed probe is cached as
/// None so navigation degrades to dir: null without retrying.
fn detected_go_env(key: &str) -> Option<PathBuf> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<PathBuf>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(Some(cached)) = guard.get(key) {
        return Some(cached.clone());
    }
    let value = probe_go_env(key);
    if value.is_some() {
        guard.insert(key.to_string(), value.clone());
    }
    value
}

fn probe_go_env(key: &str) -> Option<PathBuf> {
    if let Ok(value) = std::env::var(key) {
        if !value.trim().is_empty() {
            return Some(PathBuf::from(value.trim()));
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    let candidates = [
        PathBuf::from("go"),
        PathBuf::from("/opt/homebrew/bin/go"),
        PathBuf::from("/usr/local/go/bin/go"),
        home.join(".goenv/shims/go"),
        home.join("go/bin/go"),
    ];
    for go in candidates {
        let Ok(output) = Command::new(&go).args(["env", key]).output() else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !value.is_empty() {
            return Some(PathBuf::from(value));
        }
    }
    if key == "GOMODCACHE" {
        let gopath = std::env::var_os("GOPATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("go"));
        let path = gopath.join("pkg/mod");
        return path.is_dir().then_some(path);
    }
    if key == "GOROOT" {
        let path = PathBuf::from("/usr/local/go");
        return path.is_dir().then_some(path);
    }
    None
}

// ---------------------------------------------------------------------------
// Declaration search
// ---------------------------------------------------------------------------

/// Synchronous symbol search used by the command and by unit tests.
pub fn find_symbols_sync(dir: &str, name: &str) -> Result<Vec<GoSymbolHit>, String> {
    find_symbols_sync_opts(dir, name, true)
}

pub fn find_symbols_sync_opts(
    dir: &str,
    name: &str,
    include_methods: bool,
) -> Result<Vec<GoSymbolHit>, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("符号名称不能为空".to_string());
    }
    let root = Path::new(dir.trim())
        .canonicalize()
        .map_err(|_| "目录不存在或不可读".to_string())?;
    if !root.is_dir() {
        return Err("目录不存在或不可读".to_string());
    }
    let patterns = DeclarationPatterns::new(name)?;

    let mut files: Vec<PathBuf> = Vec::new();
    let entries = fs::read_dir(&root).map_err(|_| "目录不存在或不可读".to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !file_name.ends_with(".go") || file_name.ends_with("_test.go") {
            continue;
        }
        if entry
            .file_type()
            .map(|file_type| file_type.is_file())
            .unwrap_or(false)
        {
            files.push(path);
        }
    }
    files.sort();

    let mut hits: Vec<GoSymbolHit> = Vec::new();
    'files: for path in files {
        if hits.len() >= MAX_SYMBOL_HITS {
            break;
        }
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if metadata.len() > MAX_SOURCE_BYTES {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let path_text = display_path(&path);
        for (index, line) in text.lines().enumerate() {
            if hits.len() >= MAX_SYMBOL_HITS {
                break 'files;
            }
            let Some((kind, name_start)) = patterns.find(line, include_methods) else {
                continue;
            };
            hits.push(GoSymbolHit {
                path: path_text.clone(),
                line: (index + 1).min(u32::MAX as usize) as u32,
                column: (line[..name_start].chars().count() + 1).min(u32::MAX as usize) as u32,
                preview: clip_preview(line.trim()),
                kind: kind.to_string(),
            });
        }
    }

    hits.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });
    Ok(hits)
}

/// Compiled per-call declaration matchers. Declarations inside grouped type/var/const
/// blocks are deliberately not expanded: a type-checker-free scan cannot reliably
/// tell block items from struct fields, and top-level keyword-led declarations cover
/// navigation.
struct DeclarationPatterns {
    funcs: Regex,
    funcs_no_methods: Regex,
    types: Regex,
    vars: Regex,
    consts: Regex,
}

impl DeclarationPatterns {
    fn new(name: &str) -> Result<Self, String> {
        let escaped = regex::escape(name);
        let build =
            |pattern: String| Regex::new(&pattern).map_err(|_| "无法构建符号匹配规则".to_string());
        Ok(Self {
            funcs: build(format!(r"^func\s+(?:\([^)]*\)\s+)?({escaped})\b"))?,
            funcs_no_methods: build(format!(r"^func\s+({escaped})\b"))?,
            types: build(format!(r"^type\s+({escaped})\b"))?,
            vars: build(format!(r"^var\s+({escaped})\b"))?,
            consts: build(format!(r"^const\s+({escaped})\b"))?,
        })
    }

    /// Return the declaration kind and the byte offset of the declared name.
    fn find(&self, line: &str, include_methods: bool) -> Option<(&'static str, usize)> {
        let funcs = if include_methods {
            &self.funcs
        } else {
            &self.funcs_no_methods
        };
        for (kind, pattern) in [
            ("func", funcs),
            ("type", &self.types),
            ("var", &self.vars),
            ("const", &self.consts),
        ] {
            if let Some(captures) = pattern.captures(line) {
                if let Some(name_match) = captures.get(1) {
                    return Some((kind, name_match.start()));
                }
            }
        }
        None
    }
}

fn clip_preview(line: &str) -> String {
    if line.chars().count() <= PREVIEW_MAX_CHARS {
        return line.to_string();
    }
    let mut preview: String = line.chars().take(PREVIEW_MAX_CHARS).collect();
    preview.push('…');
    preview
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lume-go-nav-{label}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn env_map(entries: &[(&str, PathBuf)]) -> impl Fn(&str) -> Option<PathBuf> {
        let map: HashMap<String, PathBuf> = entries
            .iter()
            .map(|(key, value)| (key.to_string(), value.clone()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn parses_module_require_and_replace() {
        let parsed = parse_go_mod(
            "module example.com/app\n\ngo 1.22\n\nrequire (\n  github.com/acme/lib v1.2.3\n  golang.org/x/sync v0.7.0 // indirect\n)\n\nreplace github.com/acme/lib => ../lib\n",
        );
        assert_eq!(parsed.module.as_deref(), Some("example.com/app"));
        assert_eq!(parsed.requires.len(), 2);
        assert_eq!(parsed.requires[0].module, "github.com/acme/lib");
        assert_eq!(parsed.replaces.len(), 1);
    }

    #[test]
    fn resolves_local_module_package() {
        let root = temp_dir("local");
        fs::write(root.join("go.mod"), "module example.com/app\n").unwrap();
        fs::create_dir_all(root.join("internal/cfg")).unwrap();
        fs::write(
            root.join("internal/cfg/cfg.go"),
            "package cfg\nfunc Load() {}\n",
        )
        .unwrap();
        fs::write(root.join("main.go"), "package main\n").unwrap();
        let result = resolve_import_with_env(
            &root.to_string_lossy(),
            &root.join("main.go").to_string_lossy(),
            "example.com/app/internal/cfg",
            &env_map(&[]),
        )
        .unwrap();
        assert!(!result.external);
        assert_eq!(
            result.dir.as_deref(),
            Some(root.join("internal/cfg").to_string_lossy().as_ref())
        );
        assert_eq!(result.package_name.as_deref(), Some("cfg"));
    }

    #[test]
    fn resolves_stdlib_from_fake_goroot() {
        let root = temp_dir("goroot");
        fs::create_dir_all(root.join("src/fmt")).unwrap();
        let result = resolve_import_with_env(
            &root.to_string_lossy(),
            &root.join("main.go").to_string_lossy(),
            "fmt",
            &env_map(&[("GOROOT", root.clone())]),
        )
        .unwrap();
        assert!(result.external);
        assert_eq!(
            result.dir.as_deref(),
            Some(root.join("src/fmt").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn resolves_external_module_from_fake_cache() {
        let root = temp_dir("external");
        fs::write(
            root.join("go.mod"),
            "module example.com/app\nrequire github.com/acme/lib v1.2.3\n",
        )
        .unwrap();
        let cache = temp_dir("gomodcache");
        fs::create_dir_all(cache.join("github.com/acme/lib@v1.2.3/pkg")).unwrap();
        let result = resolve_import_with_env(
            &root.to_string_lossy(),
            &root.join("main.go").to_string_lossy(),
            "github.com/acme/lib/pkg",
            &env_map(&[("GOMODCACHE", cache.clone())]),
        )
        .unwrap();
        assert!(result.external);
        assert_eq!(
            result.dir.as_deref(),
            Some(
                cache
                    .join("github.com/acme/lib@v1.2.3/pkg")
                    .to_string_lossy()
                    .as_ref()
            )
        );
    }

    #[test]
    fn nonexistent_nested_file_uses_nearest_go_mod() {
        let root = temp_dir("nested");
        fs::create_dir_all(root.join("service")).unwrap();
        fs::write(root.join("go.mod"), "module example.com/root\n").unwrap();
        fs::write(root.join("service/go.mod"), "module example.com/service\n").unwrap();
        fs::create_dir_all(root.join("service/local")).unwrap();
        let missing = root.join("service/unsaved.go");
        let result = resolve_import_with_env(
            &root.to_string_lossy(),
            &missing.to_string_lossy(),
            "example.com/service/local",
            &env_map(&[]),
        )
        .unwrap();
        assert_eq!(
            result.dir.as_deref(),
            Some(root.join("service/local").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn rejects_import_path_traversal() {
        let root = temp_dir("traversal");
        let error = resolve_import_with_env(
            &root.to_string_lossy(),
            &root.join("main.go").to_string_lossy(),
            "net/../../etc",
            &env_map(&[]),
        )
        .unwrap_err();
        assert!(!error.is_empty());
    }

    #[test]
    fn finds_declarations_and_skips_tests() {
        let root = temp_dir("symbols");
        fs::write(
            root.join("cfg.go"),
            "package cfg\n\ntype Config struct {}\nfunc Load() {}\nfunc (c *Config) Reload() {}\n",
        )
        .unwrap();
        fs::write(root.join("cfg_test.go"), "package cfg\nfunc Load() {}\n").unwrap();
        let hits = find_symbols_sync(&root.to_string_lossy(), "Load").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, "func");
        let methods = find_symbols_sync(&root.to_string_lossy(), "Reload").unwrap();
        assert_eq!(methods[0].kind, "func");
        let no_methods = find_symbols_sync_opts(&root.to_string_lossy(), "Reload", false).unwrap();
        assert!(no_methods.is_empty());
    }
}
