//! Go import path resolution: vendor/modules.txt, go.work, go.mod, GOROOT and
//! GOMODCACHE, plus the cached go env probe.

use super::build::{current_goos_goarch, matches_platform};
use super::syntax::{parse_file_with, ParseOptions};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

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

// ---------------------------------------------------------------------------
// Import resolution
// ---------------------------------------------------------------------------

/// One import resolved with an injectable environment lookup, so tests do
/// not need a real Go installation or a writable GOMODCACHE.
#[cfg(test)]
pub(super) fn resolve_import_with_env(
    workspace_path: &str,
    file_path: &str,
    import_path: &str,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Result<GoImportResolution, String> {
    ResolveContext::new(workspace_path, file_path, go_env).resolve(import_path)
}

/// Module metadata that applies to one source file, loaded once so every
/// import of a file resolves without re-reading go.mod and go.work.
pub(super) struct ResolveContext<'a> {
    /// Canonical workspace root: dependency directories inside it open as
    /// normal workspace files instead of read-only external tabs.
    workspace_root: Option<PathBuf>,
    module_root: Option<PathBuf>,
    go_mod: Option<GoMod>,
    work: Option<GoWork>,
    go_env: &'a dyn Fn(&str) -> Option<PathBuf>,
    /// (go, toolchain) directives of the main module, which picks the one
    /// toolchain of the build: go.work, else the workspace module of the
    /// file, else the workspace root's module (for dependency files).
    main_versions: (Option<String>, Option<String>),
}

impl<'a> ResolveContext<'a> {
    pub(super) fn new(
        workspace_path: &str,
        file_path: &str,
        go_env: &'a dyn Fn(&str) -> Option<PathBuf>,
    ) -> Self {
        // The go.mod nearest the open file wins; only when the file lives
        // outside any module do we fall back to the workspace root (e.g. an
        // untitled file), and then the workspace go.work applies as well.
        let own = nearest_go_mod(file_path);
        let borrowed = own.is_none();
        let (module_root, go_mod) = match own.or_else(|| nearest_go_mod(workspace_path)) {
            Some((root, parsed)) => (Some(root), Some(parsed)),
            None => (None, None),
        };
        let work = nearest_go_work(file_path)
            .or_else(|| borrowed.then(|| nearest_go_work(workspace_path)).flatten());
        let workspace_path = workspace_path.trim();
        let workspace_root = (!workspace_path.is_empty())
            .then(|| dunce::canonicalize(Path::new(workspace_path)).ok())
            .flatten();
        let inside = workspace_root.as_ref().is_some_and(|root| {
            dunce::canonicalize(Path::new(file_path)).is_ok_and(|file| file.starts_with(root))
        });
        let main_versions = match &work {
            Some(work) => (work.go_version.clone(), work.toolchain.clone()),
            None => {
                let main = if inside && !borrowed {
                    go_mod.clone()
                } else {
                    nearest_go_mod(workspace_path).map(|(_, parsed)| parsed)
                };
                main.map(|m| (m.go_version, m.toolchain)).unwrap_or_default()
            }
        };
        Self {
            workspace_root,
            module_root,
            go_mod,
            work,
            go_env,
            main_versions,
        }
    }

    pub(super) fn resolve(&self, import_path: &str) -> Result<GoImportResolution, String> {
        let import_path = import_path.trim();
        if import_path.is_empty() {
            return Err("导入路径不能为空".to_string());
        }
        if !is_valid_import_path(import_path) {
            return Err("导入路径无效".to_string());
        }

        let local_module = self
            .go_mod
            .as_ref()
            .and_then(|parsed| parsed.module.as_deref());
        if let (Some(root), Some(module)) = (self.module_root.as_deref(), local_module) {
            if let Some(suffix) = import_suffix(import_path, module) {
                let dir = package_path(root, suffix);
                return Ok(resolution(
                    import_path,
                    Some(dir),
                    false,
                    Some(module.to_string()),
                ));
            }
        }

        // The standard library is identified by its first path segment (no dot).
        if is_standard_library(import_path) {
            let dir = self.stdlib_root().map(|src| src.join(import_path));
            return Ok(resolution(import_path, dir, true, None));
        }

        // When nothing is on disk the result still names the owning module.
        let mut fallback_module: Option<String> = None;

        // go.work modules replace every other copy of the module.
        let used = self
            .work
            .as_ref()
            .and_then(|work| work.longest_module(import_path));
        if let Some((module, root)) = used {
            let dir = package_path(root, import_suffix(import_path, module).unwrap_or(""));
            if dir.is_dir() {
                let external = self.is_external(&dir);
                return Ok(resolution(
                    import_path,
                    Some(dir),
                    external,
                    Some(module.to_string()),
                ));
            }
            fallback_module = Some(module.to_string());
        }

        if let Some((dir, module)) = self.vendored(import_path) {
            let module = module
                .or_else(|| self.required_module(import_path))
                .or(fallback_module);
            return Ok(resolution(import_path, Some(dir), true, module));
        }

        // The longest matching require directive owns the package; a replace
        // directive can also cover a module that go.mod does not require.
        let requirement = self
            .go_mod
            .as_ref()
            .and_then(|parsed| parsed.longest_requirement(import_path))
            .cloned()
            .or_else(|| {
                self.replaced_module(import_path).map(|module| Requirement {
                    module,
                    version: String::new(),
                })
            });
        if let Some(requirement) = requirement {
            let suffix = import_suffix(import_path, &requirement.module).unwrap_or("");
            if let Some((root, local)) = self.requirement_root(&requirement) {
                let dir = package_path(&root, suffix);
                if dir.is_dir() {
                    let external = !local || self.is_external(&dir);
                    return Ok(resolution(
                        import_path,
                        Some(dir),
                        external,
                        Some(requirement.module),
                    ));
                }
            }
            fallback_module.get_or_insert(requirement.module);
        }

        // No usable require (no go.mod, a dependency's own go.mod whose
        // versions were never downloaded, unrecorded indirect requires): read
        // the newest copy in the module cache rather than nothing.
        let cached = (self.go_env)("GOMODCACHE")
            .and_then(|cache| newest_cached_package(&cache, import_path));
        if let Some((module, dir)) = cached {
            return Ok(resolution(import_path, Some(dir), true, Some(module)));
        }
        Ok(resolution(import_path, None, true, fallback_module))
    }

    /// GOROOT/src for standard library imports. Inside a Go source tree itself
    /// (module std, or module cmd below it) that tree wins, so browsing a
    /// second toolchain, e.g. one in the module cache, stays inside it.
    fn stdlib_root(&self) -> Option<PathBuf> {
        if let (Some(root), Some(parsed)) = (&self.module_root, &self.go_mod) {
            match parsed.module.as_deref() {
                Some("std") => return Some(root.clone()),
                Some("cmd") => {
                    if let Some(src) = root.parent() {
                        if module_path_of(src).as_deref() == Some("std") {
                            return Some(src.to_path_buf());
                        }
                    }
                }
                _ => {}
            }
        }
        self.goroot().map(|root| root.join("src"))
    }

    /// The GOROOT this module builds with: the default one, or a toolchain
    /// from the module cache when go.mod asks for a newer go (see
    /// select_toolchain).
    fn goroot(&self) -> Option<PathBuf> {
        let default = (self.go_env)("GOROOT");
        let (go, toolchain) = &self.main_versions;
        if go.is_none() && toolchain.is_none() {
            return default;
        }
        let modcache = (self.go_env)("GOMODCACHE");
        select_toolchain(go.as_deref(), toolchain.as_deref(), default.clone(), modcache.as_deref())
            .or(default)
    }

    /// Whether a resolved directory lies outside the workspace and therefore
    /// opens as a read-only external tab.
    fn is_external(&self, dir: &Path) -> bool {
        match (&self.workspace_root, dunce::canonicalize(&dir)) {
            (Some(root), Ok(dir)) => !dir.starts_with(root),
            _ => true,
        }
    }

    /// vendor/<import path> when vendor/modules.txt marks a tree as vendored:
    /// the go.work directory (filled by go work vendor) or the main module.
    /// GOROOT/src and GOROOT/src/cmd ship golang.org/x packages this way.
    fn vendored(&self, import_path: &str) -> Option<(PathBuf, Option<String>)> {
        let work_root = self.work.as_ref().map(|work| work.root.as_path());
        for root in work_root.into_iter().chain(self.module_root.as_deref()) {
            let vendor = root.join("vendor");
            let manifest = vendor.join("modules.txt");
            let dir = vendor.join(import_path);
            if manifest.is_file() && dir.is_dir() {
                let module = fs::read_to_string(&manifest)
                    .ok()
                    .and_then(|text| vendored_module(&text, import_path));
                return Some((dir, module));
            }
        }
        None
    }

    fn required_module(&self, import_path: &str) -> Option<String> {
        let requirement = self.go_mod.as_ref()?.longest_requirement(import_path)?;
        Some(requirement.module.clone())
    }

    /// Module path of the longest replace directive (go.work or go.mod) that
    /// covers an import go.mod does not require, e.g. a go.work-only replace.
    fn replaced_module(&self, import_path: &str) -> Option<String> {
        let from_work = self.work.iter().flat_map(|work| work.replaces.iter());
        let from_mod = self.go_mod.iter().flat_map(|parsed| parsed.replaces.iter());
        from_work
            .chain(from_mod)
            .filter(|replacement| import_suffix(import_path, &replacement.old_module).is_some())
            .max_by_key(|replacement| replacement.old_module.len())
            .map(|replacement| replacement.old_module.clone())
    }

    /// Directory of a required module plus whether it is a local filesystem
    /// replacement. go.work replaces win over go.mod ones, as in the go
    /// command, and local paths are relative to the file that declares them.
    fn requirement_root(&self, requirement: &Requirement) -> Option<(PathBuf, bool)> {
        let from_work = self.work.as_ref().and_then(|work| {
            find_replace(&work.replaces, requirement).map(|found| (found, work.root.as_path()))
        });
        let from_mod = || {
            let found = find_replace(&self.go_mod.as_ref()?.replaces, requirement)?;
            Some((found, self.module_root.as_deref()?))
        };
        if let Some((replacement, base)) = from_work.or_else(from_mod) {
            if let Some(local_path) = &replacement.new_path {
                return Some((normalize_lexically(&base.join(local_path)), true));
            }
            if let (Some(new_module), Some(new_version)) =
                (&replacement.new_module, &replacement.new_version)
            {
                let cache = (self.go_env)("GOMODCACHE")?;
                return Some((cache.join(cache_dir_name(new_module, new_version)), false));
            }
        }
        if requirement.version.is_empty() {
            return None;
        }
        let cache = (self.go_env)("GOMODCACHE")?;
        let name = cache_dir_name(&requirement.module, &requirement.version);
        Some((cache.join(name), false))
    }
}

/// Build a resolution, dropping a directory that does not exist and reading
/// the real package clause name of one that does.
fn resolution(
    import_path: &str,
    dir: Option<PathBuf>,
    external: bool,
    module: Option<String>,
) -> GoImportResolution {
    let dir = dir.filter(|dir| dir.is_dir());
    let package_name = dir.as_deref().and_then(read_package_name);
    GoImportResolution {
        dir: dir.as_deref().map(display_path),
        external,
        import_path: import_path.to_string(),
        module,
        package_name,
    }
}

/// Bytes read to find a package clause before reading the whole file; only
/// very long package doc comments exceed this.
const HEADER_PROBE_BYTES: u64 = 64 * 1024;
/// Larger files are not read for their package clause.
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;

/// Package clause name of a directory, from its first non-test file in sorted
/// order that builds for this platform. Excluded files only count when
/// nothing else declares a name: //go:build ignore generators often declare
/// package main. Like the go command, names starting with _ or . are ignored.
pub(super) fn read_package_name(dir: &Path) -> Option<String> {
    let mut files: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().map_or(false, |kind| kind.is_file()))
        .filter_map(|entry| Some((entry.file_name().to_str()?.to_string(), entry.path())))
        .filter(|(name, _)| {
            name.ends_with(".go")
                && !name.ends_with("_test.go")
                && !name.starts_with('_')
                && !name.starts_with('.')
        })
        .collect();
    files.sort();
    let (goos, goarch) = current_goos_goarch();
    let mut excluded = None;
    for (name, path) in files {
        let Some(head) = read_file_head(&path) else {
            continue;
        };
        let Some(package) = head.package_name().map(str::to_string) else {
            continue;
        };
        let constraint = crate::lang::go::types::constraint_of(&head);
        if matches_platform(&name, constraint.as_deref(), &goos, &goarch) {
            return Some(package);
        }
        excluded.get_or_insert(package);
    }
    excluded
}

/// Package clause and imports of a file, reading only its first
/// HEADER_PROBE_BYTES (cut at the last full line) unless the clause lies
/// beyond them.
fn read_file_head(path: &Path) -> Option<super::syntax::File> {
    use std::io::Read;
    let header = |text: &str| {
        let options = ParseOptions { imports_only: true, ..ParseOptions::default() };
        Some(parse_file_with(text, options)).filter(|file| file.package_name().is_some())
    };
    let mut head = Vec::new();
    fs::File::open(path).ok()?.take(HEADER_PROBE_BYTES).read_to_end(&mut head).ok()?;
    if (head.len() as u64) < HEADER_PROBE_BYTES {
        return header(&String::from_utf8_lossy(&head));
    }
    let full_lines = head.iter().rposition(|&byte| byte == b'\n').map_or(0, |i| i + 1);
    if let Some(file) = header(&String::from_utf8_lossy(&head[..full_lines])) {
        return Some(file);
    }
    if fs::metadata(path).ok()?.len() > MAX_SOURCE_BYTES {
        return None;
    }
    header(&fs::read_to_string(path).ok()?)
}

/// Parsed subset of a go.mod (or go.work) file that the resolver needs.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct GoMod {
    module: Option<String>,
    requires: Vec<Requirement>,
    replaces: Vec<Replace>,
    /// go.work use directives, as written.
    uses: Vec<String>,
    /// The go directive ("1.24", "1.24.2").
    go_version: Option<String>,
    /// The toolchain directive ("go1.25.0").
    toolchain: Option<String>,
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
}

/// Version-specific replacements win over module-wide ones; later duplicates
/// win, mirroring how the file is read top to bottom. A requirement without a
/// version (only known from a replace directive) matches every replacement.
fn find_replace<'r>(replaces: &'r [Replace], requirement: &Requirement) -> Option<&'r Replace> {
    replaces
        .iter()
        .filter(|replacement| {
            replacement.old_module == requirement.module
                && replacement.old_version.as_deref().map_or(true, |version| {
                    requirement.version.is_empty() || version == requirement.version
                })
        })
        .max_by_key(|replacement| usize::from(replacement.old_version.is_some()))
}

/// The parts of a go.work file that affect navigation.
#[derive(Debug, Clone, PartialEq, Eq)]
struct GoWork {
    /// Directory holding go.work; use and replace paths are relative to it.
    root: PathBuf,
    /// (module path, module directory) of every use directive with a go.mod.
    modules: Vec<(String, PathBuf)>,
    replaces: Vec<Replace>,
    /// go and toolchain directives of go.work (they pick the toolchain).
    go_version: Option<String>,
    toolchain: Option<String>,
}

impl GoWork {
    /// The used module with the longest path that prefixes the import path.
    fn longest_module(&self, import_path: &str) -> Option<(&str, &Path)> {
        self.modules
            .iter()
            .filter(|(module, _)| import_suffix(import_path, module).is_some())
            .max_by_key(|(module, _)| module.len())
            .map(|(module, dir)| (module.as_str(), dir.as_path()))
    }
}

/// Read the nearest go.work at or above an anchor path.
fn nearest_go_work(anchor: &str) -> Option<GoWork> {
    let anchor = anchor.trim();
    if anchor.is_empty() {
        return None;
    }
    let mut current = start_directory(Path::new(anchor))?;
    loop {
        let candidate = current.join("go.work");
        if candidate.is_file() {
            if let Ok(text) = fs::read_to_string(&candidate) {
                return Some(load_go_work(current, &text));
            }
        }
        current = current.parent()?;
    }
}

fn load_go_work(root: &Path, text: &str) -> GoWork {
    let parsed = parse_go_mod(text);
    let modules = parsed
        .uses
        .iter()
        .filter_map(|used| {
            let dir = normalize_lexically(&root.join(used));
            Some((module_path_of(&dir)?, dir))
        })
        .collect();
    GoWork {
        root: root.to_path_buf(),
        modules,
        replaces: parsed.replaces,
        go_version: parsed.go_version,
        toolchain: parsed.toolchain,
    }
}

/// Module path declared by dir/go.mod.
fn module_path_of(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join("go.mod")).ok()?;
    parse_go_mod(&text).module
}

/// Resolve . and .. components without touching the filesystem, the way Go
/// cleans replace and use paths.
fn normalize_lexically(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized.file_name().is_some() {
                    normalized.pop();
                } else if !normalized.has_root() {
                    normalized.push("..");
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

/// Module that vendor/modules.txt lists as providing a package: the
/// "# module version" header above the package line, else the longest
/// listed module that prefixes the import path.
fn vendored_module(manifest: &str, import_path: &str) -> Option<String> {
    let mut current: Option<&str> = None;
    let mut longest: Option<&str> = None;
    for line in manifest.lines() {
        let line = line.trim();
        if let Some(header) = line.strip_prefix("# ") {
            current = header.split_whitespace().next();
            if let Some(module) = current {
                let covers = import_suffix(import_path, module).is_some();
                if covers && longest.map_or(true, |best| module.len() > best.len()) {
                    longest = Some(module);
                }
            }
        } else if line == import_path {
            if let Some(module) = current {
                return Some(module.to_string());
            }
        }
    }
    longest.map(str::to_string)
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

        if let Some(rest) = directive_rest(line, "go") {
            if parsed.go_version.is_none() && !rest.is_empty() {
                parsed.go_version = Some(rest.to_string());
            }
            continue;
        }

        if let Some(rest) = directive_rest(line, "toolchain") {
            if parsed.toolchain.is_none() && !rest.is_empty() {
                parsed.toolchain = Some(rest.to_string());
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
            continue;
        }

        // go.work only: one directory per directive or per block line.
        if let Some(rest) = directive_rest(line, "use") {
            if rest == "(" {
                for raw_entry in lines.by_ref() {
                    let entry = strip_comment(raw_entry).trim();
                    if entry.is_empty() {
                        continue;
                    }
                    if entry.starts_with(')') {
                        break;
                    }
                    parsed.uses.push(unquote(entry));
                }
            } else if !rest.is_empty() {
                parsed.uses.push(unquote(rest));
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

/// Inverse of escape_go_path, for version directory names read back.
fn unescape_go_path(value: &str) -> String {
    let mut unescaped = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch == '!' {
            if let Some(next) = chars.next() {
                unescaped.push(next.to_ascii_uppercase());
            }
        } else {
            unescaped.push(ch);
        }
    }
    unescaped
}

/// Newest module cache copy that contains a package, trying every module path
/// prefix of the import path, longest first. Returns (module, package dir).
fn newest_cached_package(cache: &Path, import_path: &str) -> Option<(String, PathBuf)> {
    let segments: Vec<&str> = import_path.split('/').collect();
    for end in (1..=segments.len()).rev() {
        let module = segments[..end].join("/");
        let suffix = segments[end..].join("/");
        let escaped = escape_go_path(&module);
        let (parent, leaf) = match escaped.rsplit_once('/') {
            Some((parent, leaf)) => (cache.join(parent), leaf),
            None => (cache.to_path_buf(), escaped.as_str()),
        };
        let Ok(entries) = fs::read_dir(&parent) else {
            continue;
        };
        let prefix = format!("{leaf}@");
        let mut versions: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let version = unescape_go_path(name.strip_prefix(&prefix)?);
                Some((version, entry.path()))
            })
            .collect();
        // Newest first; an older copy still serves a package removed later.
        versions.sort_by(|a, b| compare_module_versions(&b.0, &a.0));
        for (_, root) in versions {
            let dir = package_path(&root, &suffix);
            if dir.is_dir() {
                return Some((module, dir));
            }
        }
    }
    None
}

/// Order module versions the way go get @latest prefers them: every release
/// above every pre-release (pseudo-versions included), then by semantic
/// version precedence. Unparsable versions sort lowest.
fn compare_module_versions(a: &str, b: &str) -> Ordering {
    match (parse_semver(a), parse_semver(b)) {
        (Some(left), Some(right)) => left
            .pre
            .is_empty()
            .cmp(&right.pre.is_empty())
            .then_with(|| compare_semver(&left, &right)),
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => a.cmp(b),
    }
}

/// vMAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]. Build metadata such as
/// +incompatible does not take part in ordering.
struct SemVer<'a> {
    core: [u64; 3],
    pre: Vec<&'a str>,
}

fn parse_semver(version: &str) -> Option<SemVer<'_>> {
    let rest = version.strip_prefix('v')?;
    let rest = rest.split('+').next().unwrap_or(rest);
    let (core, pre) = match rest.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (rest, None),
    };
    let mut numbers = [0u64; 3];
    let mut parts = core.split('.');
    for slot in numbers.iter_mut() {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    if parts.next().is_some() {
        return None;
    }
    let pre = match pre {
        Some("") => return None,
        Some(pre) => pre.split('.').collect(),
        None => Vec::new(),
    };
    Some(SemVer { core: numbers, pre })
}

/// Semantic version precedence: core numbers, then a release above its own
/// pre-releases, then pre-release identifiers left to right (numeric ones
/// numerically and below alphanumeric ones; a shorter list sorts first).
fn compare_semver(a: &SemVer, b: &SemVer) -> Ordering {
    let numeric = |id: &str| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit());
    a.core
        .cmp(&b.core)
        .then_with(|| match (a.pre.is_empty(), b.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (&x, &y) in a.pre.iter().zip(b.pre.iter()) {
                    let ordering = match (numeric(x), numeric(y)) {
                        (true, true) => {
                            let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                            x.len().cmp(&y.len()).then_with(|| x.cmp(y))
                        }
                        (true, false) => Ordering::Less,
                        (false, true) => Ordering::Greater,
                        (false, false) => x.cmp(y),
                    };
                    if ordering != Ordering::Equal {
                        return ordering;
                    }
                }
                a.pre.len().cmp(&b.pre.len())
            }
        })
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

pub(super) fn display_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// go env values for the app, from files only: environment variables, the
/// go env file, install directories and the toolchain module cache
/// (types::file_only_env). No go command is ever run.
pub(super) fn detected_go_env(key: &str) -> Option<PathBuf> {
    static ENV: OnceLock<super::types::GoEnv> = OnceLock::new();
    let env = ENV.get_or_init(|| super::types::file_only_env(super::types::EnvSources::from_process()));
    env(key)
}

/// GOROOT of the build a file belongs to (toolchain selection applied), for
/// callers that need GOROOT itself, e.g. the checker's builtin package.
pub(super) fn selected_goroot(
    workspace_path: &str,
    file_path: &str,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    ResolveContext::new(workspace_path, file_path, go_env).goroot()
}

/// Toolchain selection without the go command, after its GOTOOLCHAIN=auto
/// rule: a module needs max(toolchain directive, go directive). When that
/// is newer than the default GOROOT's VERSION, the matching toolchain
/// module from the cache (golang.org/toolchain@v0.0.1-go<ver>.<os>-<arch>)
/// is used: the exact version, else the newest cached one that is at least
/// the requirement. None keeps the default GOROOT.
fn select_toolchain(
    go_version: Option<&str>,
    toolchain: Option<&str>,
    default: Option<PathBuf>,
    modcache: Option<&Path>,
) -> Option<PathBuf> {
    let required = [toolchain, go_version]
        .into_iter()
        .flatten()
        .map(go_version_numbers)
        .filter(|v| !v.is_empty())
        .max()?;
    if let Some(current) = default.as_deref().and_then(goroot_version) {
        if !version_less(&current, &required) {
            return None;
        }
    }
    let base = modcache?.join("golang.org");
    let (goos, goarch) = current_goos_goarch();
    let suffix = format!(".{goos}-{goarch}");
    let mut best: Option<(Vec<u32>, PathBuf)> = None;
    for entry in fs::read_dir(&base).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(version) = name
            .strip_prefix("toolchain@v0.0.1-")
            .and_then(|rest| rest.strip_suffix(suffix.as_str()))
        else {
            continue;
        };
        let have = go_version_numbers(version);
        let path = entry.path();
        if have.is_empty() || version_less(&have, &required) || !path.join("src/runtime").is_dir() {
            continue;
        }
        if have == required {
            return Some(path);
        }
        if best.as_ref().map_or(true, |(b, _)| version_less(b, &have)) {
            best = Some((have, path));
        }
    }
    best.map(|(_, path)| path)
}

/// Version of a GOROOT from its VERSION file ("go1.23.0" on the first line).
fn goroot_version(root: &Path) -> Option<Vec<u32>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Option<Vec<u32>>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let mut cache = cache.lock().unwrap_or_else(|p| p.into_inner());
    cache
        .entry(root.to_path_buf())
        .or_insert_with(|| {
            let text = fs::read_to_string(root.join("VERSION")).ok()?;
            let version = go_version_numbers(text.lines().next()?);
            (!version.is_empty()).then_some(version)
        })
        .clone()
}

/// [1, 25, 0] from "go1.25.0", "1.25", "go1.25rc1" (pre-release suffixes
/// are dropped).
fn go_version_numbers(text: &str) -> Vec<u32> {
    let text = text.trim().trim_start_matches("go");
    let mut out = Vec::new();
    for part in text.split('.') {
        let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
        let Ok(n) = digits.parse() else { break };
        out.push(n);
        if digits.len() != part.len() {
            break;
        }
    }
    out
}

/// Numeric comparison where missing parts count as 0 ("1.24" == "1.24.0").
fn version_less(a: &[u32], b: &[u32]) -> bool {
    let len = a.len().max(b.len());
    let pad = |v: &[u32], i: usize| v.get(i).copied().unwrap_or(0);
    (0..len).map(|i| (pad(a, i), pad(b, i))).find(|(x, y)| x != y).is_some_and(|(x, y)| x < y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::go::test_support::{env_map, put, resolve_in, temp_dir, text};

    /// A resolved dir as a path, so the comparison ignores separators: on
    /// Windows the folders use `\` and the import path segments `/`.
    fn as_path<S: AsRef<str>>(dir: Option<S>) -> Option<PathBuf> {
        dir.map(|dir| PathBuf::from(dir.as_ref()))
    }

    #[test]
    fn package_name_skips_tests_and_excluded_files() {
        let root = temp_dir("pkgname");
        put(&root, "gen/aaa_gen.go", "//go:build ignore\n\n// Command gen.\npackage main\n");
        put(&root, "gen/a_test.go", "package gen2_test\n");
        put(&root, "gen/_skip.go", "package skipped\n");
        put(&root, "gen/b.go", "\n\n// Package gen2 is generated.\npackage gen2\n\nimport \"fmt\"\n");
        assert_eq!(read_package_name(&root.join("gen")).as_deref(), Some("gen2"));
        // Only excluded files: their name still counts.
        put(&root, "only/x_plan9.go", "package only\n");
        assert_eq!(read_package_name(&root.join("only")).as_deref(), Some("only"));
        // A package doc comment longer than the probe.
        let doc = "// filler line of a very long package comment\n".repeat(2000);
        put(&root, "long/l.go", &format!("{doc}package long\n"));
        assert_eq!(read_package_name(&root.join("long")).as_deref(), Some("long"));
        put(&root, "tests_only/x_test.go", "package x\n");
        assert_eq!(read_package_name(&root.join("tests_only")), None);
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
            as_path(result.dir.as_deref()),
            as_path(Some(root.join("internal/cfg").to_string_lossy().as_ref()))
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
            as_path(result.dir.as_deref()),
            as_path(Some(root.join("src/fmt").to_string_lossy().as_ref()))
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
            as_path(result.dir.as_deref()),
            as_path(Some(
                cache
                    .join("github.com/acme/lib@v1.2.3/pkg")
                    .to_string_lossy()
                    .as_ref()
            ))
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
            as_path(result.dir.as_deref()),
            as_path(Some(root.join("service/local").to_string_lossy().as_ref()))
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
    fn resolves_vendored_package_before_module_cache() {
        let root = temp_dir("vendor");
        put(
            &root,
            "go.mod",
            "module example.com/app\nrequire github.com/acme/lib v1.2.3\n",
        );
        let main = put(&root, "main.go", "package main\n");
        let cache = temp_dir("vendor-cache");
        put(
            &cache,
            "github.com/acme/lib@v1.2.3/pkg/pkg.go",
            "package pkg\n",
        );
        put(
            &root,
            "vendor/github.com/acme/lib/pkg/pkg.go",
            "package pkg\n",
        );
        let env = env_map(&[("GOMODCACHE", cache.clone())]);

        // Without modules.txt the directory is not a vendor tree.
        let cached = resolve_in(&root, &main, "github.com/acme/lib/pkg", &env);
        assert_eq!(
            as_path(cached.dir),
            as_path(Some(text(&cache.join("github.com/acme/lib@v1.2.3/pkg"))))
        );

        put(
            &root,
            "vendor/modules.txt",
            "# github.com/acme/lib v1.2.3\n## explicit; go 1.21\ngithub.com/acme/lib/pkg\n",
        );
        let vendored = resolve_in(&root, &main, "github.com/acme/lib/pkg", &env);
        assert_eq!(
            as_path(vendored.dir),
            as_path(Some(text(&root.join("vendor/github.com/acme/lib/pkg"))))
        );
        assert!(vendored.external);
        assert_eq!(vendored.module.as_deref(), Some("github.com/acme/lib"));
        assert_eq!(vendored.package_name.as_deref(), Some("pkg"));
    }

    #[test]
    fn goroot_tree_uses_its_vendor_dir_and_own_stdlib() {
        let goroot = temp_dir("goroot-tree");
        put(&goroot, "src/go.mod", "module std\n\ngo 1.23\n");
        put(
            &goroot,
            "src/vendor/modules.txt",
            "# golang.org/x/net v0.25.1-0.20240603202750-6249541f2a6c\n## explicit; go 1.18\ngolang.org/x/net/http/httpguts\n",
        );
        put(
            &goroot,
            "src/vendor/golang.org/x/net/http/httpguts/guts.go",
            "package httpguts\n",
        );
        let server = put(&goroot, "src/net/http/server.go", "package http\n");
        put(&goroot, "src/fmt/print.go", "package fmt\n");
        put(&goroot, "src/cmd/go.mod", "module cmd\n");
        let tool = put(&goroot, "src/cmd/go/main.go", "package main\n");
        // The active toolchain is a different one; the browsed tree wins.
        let active = temp_dir("goroot-active");
        put(&active, "src/fmt/print.go", "package fmt\n");
        let env = env_map(&[("GOROOT", active.clone())]);

        let guts = resolve_in(&goroot, &server, "golang.org/x/net/http/httpguts", &env);
        assert_eq!(
            as_path(guts.dir),
            as_path(Some(text(
                &goroot.join("src/vendor/golang.org/x/net/http/httpguts")
            )))
        );
        assert_eq!(guts.module.as_deref(), Some("golang.org/x/net"));
        let fmt = resolve_in(&goroot, &server, "fmt", &env);
        assert_eq!(
            as_path(fmt.dir),
            as_path(Some(text(&goroot.join("src/fmt"))))
        );
        let from_cmd = resolve_in(&goroot, &tool, "fmt", &env);
        assert_eq!(
            as_path(from_cmd.dir),
            as_path(Some(text(&goroot.join("src/fmt"))))
        );
    }

    #[test]
    fn go_work_modules_and_replaces_win_over_module_cache() {
        let ws = temp_dir("gowork");
        put(
            &ws,
            "go.work",
            "go 1.22\n\nuse ./app\nuse (\n\t./lib // shared code\n\t\"./tools\"\n)\n\nreplace github.com/acme/fork => ./forks/fork\n",
        );
        put(
            &ws,
            "app/go.mod",
            "module example.com/app\nrequire (\n\texample.com/lib v1.0.0\n\tgithub.com/acme/fork v1.0.0\n)\n",
        );
        let main = put(&ws, "app/main.go", "package main\n");
        put(&ws, "lib/go.mod", "module example.com/lib\n");
        put(&ws, "lib/util/util.go", "package util\n");
        put(&ws, "tools/go.mod", "module example.com/tools\n");
        put(&ws, "forks/fork/x/x.go", "package x\n");
        let cache = temp_dir("gowork-cache");
        put(
            &cache,
            "example.com/lib@v1.0.0/util/util.go",
            "package util\n",
        );
        put(&cache, "github.com/acme/fork@v1.0.0/x/x.go", "package x\n");
        let env = env_map(&[("GOMODCACHE", cache.clone())]);

        let parsed = parse_go_mod(&fs::read_to_string(ws.join("go.work")).unwrap());
        assert_eq!(parsed.uses, vec!["./app", "./lib", "./tools"]);

        let util = resolve_in(&ws, &main, "example.com/lib/util", &env);
        assert_eq!(
            as_path(util.dir),
            as_path(Some(text(&ws.join("lib/util"))))
        );
        assert_eq!(util.module.as_deref(), Some("example.com/lib"));
        assert!(!util.external);
        // Opened from the app folder alone, ../lib is outside the workspace.
        let outside = resolve_in(&ws.join("app"), &main, "example.com/lib/util", &env);
        assert!(outside.external);

        let fork = resolve_in(&ws, &main, "github.com/acme/fork/x", &env);
        assert_eq!(
            as_path(fork.dir),
            as_path(Some(text(&ws.join("forks/fork/x"))))
        );
        assert!(!fork.external);
    }

    #[test]
    fn falls_back_to_newest_cached_version() {
        let root = temp_dir("newest");
        let main = put(&root, "main.go", "package main\n");
        let cache = temp_dir("newest-cache");
        for version in [
            "v1.2.0",
            "v1.10.0",
            "v1.11.0-rc.1",
            "v0.0.0-20240101000000-abcdef123456",
        ] {
            put(
                &cache,
                &format!("github.com/acme/lib@{version}/pkg/pkg.go"),
                "package pkg\n",
            );
        }
        put(
            &cache,
            "github.com/acme/lib@v1.2.0/old/old.go",
            "package old\n",
        );
        put(
            &cache,
            "github.com/acme/lib/v2@v2.1.0/pkg/pkg.go",
            "package pkg\n",
        );
        put(
            &cache,
            "github.com/!burnt!sushi/toml@v1.3.2/toml.go",
            "package toml\n",
        );
        let env = env_map(&[("GOMODCACHE", cache.clone())]);

        // No go.mod at all: releases beat the newer release candidate.
        let newest = resolve_in(&root, &main, "github.com/acme/lib/pkg", &env);
        assert_eq!(
            as_path(newest.dir),
            as_path(Some(text(&cache.join("github.com/acme/lib@v1.10.0/pkg"))))
        );
        assert_eq!(newest.module.as_deref(), Some("github.com/acme/lib"));
        // A package removed in later versions still resolves.
        let old = resolve_in(&root, &main, "github.com/acme/lib/old", &env);
        assert_eq!(
            as_path(old.dir),
            as_path(Some(text(&cache.join("github.com/acme/lib@v1.2.0/old"))))
        );
        let major = resolve_in(&root, &main, "github.com/acme/lib/v2/pkg", &env);
        assert_eq!(
            as_path(major.dir),
            as_path(Some(text(&cache.join("github.com/acme/lib/v2@v2.1.0/pkg"))))
        );
        assert_eq!(major.module.as_deref(), Some("github.com/acme/lib/v2"));
        let escaped = resolve_in(&root, &main, "github.com/BurntSushi/toml", &env);
        assert_eq!(escaped.package_name.as_deref(), Some("toml"));

        // A required version that was never downloaded falls back as well.
        put(
            &root,
            "go.mod",
            "module example.com/app\nrequire github.com/acme/lib v1.3.0\n",
        );
        let missing = resolve_in(&root, &main, "github.com/acme/lib/pkg", &env);
        assert_eq!(
            as_path(missing.dir),
            as_path(Some(text(&cache.join("github.com/acme/lib@v1.10.0/pkg"))))
        );
        let absent = resolve_in(&root, &main, "github.com/acme/none/pkg", &env);
        assert_eq!(absent.dir, None);
    }

    #[test]
    fn orders_module_versions_like_go() {
        let expected = [
            "junk",
            "v0.0.0-20230101000000-abcdef123456",
            "v1.0.0-alpha",
            "v1.0.0-alpha.1",
            "v1.0.0-alpha.beta",
            "v1.0.0-beta.2",
            "v1.0.0-beta.11",
            "v1.0.0-rc.1",
            "v1.2.4-0.20240101000000-abcdef123456",
            "v1.0.0",
            "v1.2.0",
            "v1.10.0",
            "v2.0.0+incompatible",
        ];
        let mut shuffled = expected.to_vec();
        shuffled.reverse();
        shuffled.swap(0, 5);
        shuffled.sort_by(|a, b| compare_module_versions(a, b));
        assert_eq!(shuffled, expected);
    }
}

#[cfg(test)]
mod toolchain_tests {
    use super::*;
    use crate::lang::go::test_support::{put, temp_dir};

    fn goroot_at(dir: &Path, version: &str) -> PathBuf {
        put(dir, "VERSION", &format!("{version}\ntime 2024\n"));
        put(dir, "src/runtime/runtime.go", "package runtime\n");
        dir.to_path_buf()
    }

    fn toolchain(cache: &Path, version: &str) -> PathBuf {
        let (goos, goarch) = crate::lang::go::build::current_goos_goarch();
        let dir = cache.join(format!("golang.org/toolchain@v0.0.1-{version}.{goos}-{goarch}"));
        goroot_at(&dir, version)
    }

    #[test]
    fn parses_go_and_toolchain_directives() {
        let parsed = parse_go_mod("module m\n\ngo 1.24 // lang\n\ntoolchain go1.25.1\n");
        assert_eq!(parsed.go_version.as_deref(), Some("1.24"));
        assert_eq!(parsed.toolchain.as_deref(), Some("go1.25.1"));
        assert_eq!(go_version_numbers("go1.25rc1"), [1, 25]);
        assert!(version_less(&[1, 23, 0], &[1, 24]) && !version_less(&[1, 24], &[1, 24, 0]));
    }

    #[test]
    fn newer_requirement_picks_a_cached_toolchain() {
        let root = temp_dir("toolchain");
        let default = goroot_at(&root.join("go"), "go1.23.0");
        let cache = root.join("mod");
        let exact = toolchain(&cache, "go1.25.0");
        let newer = toolchain(&cache, "go1.25.3");
        toolchain(&cache, "go1.24.9");
        let pick = |text: &str| {
            let m = parse_go_mod(text);
            select_toolchain(m.go_version.as_deref(), m.toolchain.as_deref(), Some(default.clone()), Some(&cache))
        };
        assert_eq!(pick("module m\ngo 1.24\ntoolchain go1.25.0\n"), Some(exact));
        assert_eq!(pick("module m\ngo 1.25.1\n"), Some(newer));
        assert_eq!(pick("module m\ngo 1.22\n"), None);
        assert_eq!(pick("module m\n"), None);
        assert_eq!(pick("module m\ngo 1.26\n"), None);
    }

    #[test]
    fn stdlib_imports_resolve_in_the_selected_toolchain() {
        let root = temp_dir("toolchain-resolve");
        let default = goroot_at(&root.join("go"), "go1.23.0");
        put(&default, "src/iter/iter.go", "package iter\n");
        let cache = root.join("mod");
        let tc = toolchain(&cache, "go1.25.0");
        put(&tc, "src/iter/iter.go", "package iter\n");
        let ws = root.join("ws");
        put(&ws, "go.mod", "module example.com/ws\n\ngo 1.25.0\n");
        let file = put(&ws, "main.go", "package main\n");
        let old = root.join("old");
        put(&old, "go.mod", "module example.com/old\n\ngo 1.21\n");
        let old_file = put(&old, "main.go", "package main\n");
        let env = |key: &str| match key {
            "GOROOT" => Some(default.clone()),
            "GOMODCACHE" => Some(cache.clone()),
            _ => None,
        };
        let new = resolve_import_with_env(&ws.to_string_lossy(), &file.to_string_lossy(), "iter", &env).unwrap();
        assert_eq!(new.dir.map(PathBuf::from), Some(tc.join("src/iter")));
        let kept = resolve_import_with_env(&old.to_string_lossy(), &old_file.to_string_lossy(), "iter", &env).unwrap();
        assert_eq!(kept.dir.map(PathBuf::from), Some(default.join("src/iter")));
        // A dependency asking for a newer go does not switch the build: the
        // main module (the workspace) picks the toolchain.
        let dep = cache.join("example.com/dep@v1.0.0");
        put(&dep, "go.mod", "module example.com/dep\n\ngo 1.25.0\n");
        let dep_file = put(&dep, "dep.go", "package dep\n");
        let via_dep = resolve_import_with_env(&old.to_string_lossy(), &dep_file.to_string_lossy(), "iter", &env).unwrap();
        assert_eq!(via_dep.dir.map(PathBuf::from), Some(default.join("src/iter")));
    }
}
