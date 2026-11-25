//! Go import resolution and declaration search without an LSP or gopls.
//!
//! The code viewer jumps from an import path, a qualified name such as
//! http.Header or a selector such as client.Do to source on disk. Finding a
//! package only needs the module files around the current file:
//!
//! * the nearest go.mod: the local module, its requirements and its replace
//!   directives (inline and block forms),
//! * the nearest go.work: its used modules and replace directives win over
//!   every other copy of a module,
//! * vendor/modules.txt, which makes vendor/<import path> authoritative (this
//!   is also how GOROOT/src and GOROOT/src/cmd ship golang.org/x packages),
//! * GOROOT for the standard library and GOMODCACHE for downloaded modules,
//!   falling back to the newest cached version when go.mod pins nothing that
//!   is on disk.
//!
//! This is deliberately not a module graph: there is no minimal version
//! selection and no toolchain switching. Declarations come from the std-only
//! scanner in go_decl, which also judges file names and //go:build lines
//! against the current GOOS/GOARCH so matching files rank first. Every
//! filesystem or toolchain miss becomes dir: null or an empty hit list (never
//! a hard IPC error) so the viewer can show its definition-not-found toast.

use crate::go_decl::{self, GoDecl, GoDeclKind, GoFileScan};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

/// The viewer shows at most this many declaration hits for one package.
const MAX_SYMBOL_HITS: usize = 40;
/// Skip implausibly large .go files instead of blocking the IPC call.
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;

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
    /// One-line declaration (the signature), clipped for the definition menu.
    pub preview: String,
    /// func, method, type, var, const, field or interfaceMethod.
    pub kind: String,
    /// Receiver base type of a method; enclosing named type of a field or an
    /// interface method.
    pub owner: Option<String>,
    /// One-line declaration, e.g. "func (c *Client) Do(req *Request) (*Response, error)".
    pub signature: Option<String>,
    /// Declared type text: a var/const/field type, a func's results, or a type
    /// declaration's underlying type ("struct", "int", "= other.T", ...).
    pub type_expr: Option<String>,
    /// Doc comment above the declaration, without comment markers.
    pub doc: Option<String>,
    /// Embedded struct field or embedded interface.
    pub embedded: bool,
    /// False when the file name or its //go:build line excludes the current
    /// GOOS/GOARCH.
    pub platform_match: bool,
    /// Declared in a _test.go file.
    pub test: bool,
}

/// The file that best represents a package directory: where opening an
/// import lands and where hover reads the package doc comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoPackageEntry {
    /// Absolute path of the chosen .go file.
    pub path: String,
    /// 1-based line of the package clause (1 when it cannot be found).
    pub line: u32,
    /// Package clause name, when the file declares one.
    pub package_name: Option<String>,
    /// Package doc comment without comment markers.
    pub doc: Option<String>,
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

/// Find declarations of an exact name in one package directory. Without an
/// owner: top-level funcs, types, vars and consts plus methods (unless
/// include_methods is false). With an owner: only its methods, fields and
/// interface methods, including members promoted through same-package
/// embedded fields; an empty name then lists the owner's embedded fields.
#[tauri::command]
pub async fn go_find_symbols(
    dir: String,
    name: String,
    include_methods: Option<bool>,
    owner: Option<String>,
    include_tests: Option<bool>,
) -> Result<Vec<GoSymbolHit>, String> {
    crate::blocking::run(move || {
        let query = SymbolQuery {
            name: &name,
            include_methods: include_methods.unwrap_or(true),
            owner: owner.as_deref(),
            include_tests: include_tests.unwrap_or(false),
        };
        find_symbols_sync(&dir, &query)
    })
    .await
}

/// Resolve a package qualifier (an import alias or a package clause name) as
/// seen from one Go file on disk, e.g. "http" inside a dependency file. None
/// when no import of that file provides the qualifier.
#[tauri::command]
pub async fn go_resolve_qualifier(
    workspace_path: String,
    file_path: String,
    qualifier: String,
) -> Result<Option<GoImportResolution>, String> {
    crate::blocking::run(move || {
        Ok(resolve_qualifier_with_env(
            &workspace_path,
            &file_path,
            &qualifier,
            &detected_go_env,
        ))
    })
    .await
}

/// Best file to open for a Go package directory; None without Go source.
#[tauri::command]
pub async fn go_package_entry(dir: String) -> Result<Option<GoPackageEntry>, String> {
    crate::blocking::run(move || Ok(package_entry_sync(&dir))).await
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
    ResolveContext::new(workspace_path, file_path, go_env).resolve(import_path)
}

/// Module metadata that applies to one source file. It is loaded once per IPC
/// call, so go_resolve_qualifier can try every import of a file without
/// re-reading go.mod and go.work for each one.
struct ResolveContext<'a> {
    /// Canonical workspace root: dependency directories inside it open as
    /// normal workspace files instead of read-only external tabs.
    workspace_root: Option<PathBuf>,
    module_root: Option<PathBuf>,
    go_mod: Option<GoMod>,
    work: Option<GoWork>,
    go_env: &'a dyn Fn(&str) -> Option<PathBuf>,
}

impl<'a> ResolveContext<'a> {
    fn new(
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
            .then(|| Path::new(workspace_path).canonicalize().ok())
            .flatten();
        Self {
            workspace_root,
            module_root,
            go_mod,
            work,
            go_env,
        }
    }

    fn resolve(&self, import_path: &str) -> Result<GoImportResolution, String> {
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
        (self.go_env)("GOROOT").map(|root| root.join("src"))
    }

    /// Whether a resolved directory lies outside the workspace and therefore
    /// opens as a read-only external tab.
    fn is_external(&self, dir: &Path) -> bool {
        match (&self.workspace_root, dir.canonicalize()) {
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

/// Parsed subset of a go.mod (or go.work) file that the resolver needs.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct GoMod {
    module: Option<String>,
    requires: Vec<Requirement>,
    replaces: Vec<Replace>,
    /// go.work use directives, as written.
    uses: Vec<String>,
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

fn display_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

// ---------------------------------------------------------------------------
// Package headers: package clause, package doc comment and imports
// ---------------------------------------------------------------------------

/// Bytes read to find a package clause before falling back to the whole file;
/// only very long package doc comments exceed this.
const HEADER_PROBE_BYTES: u64 = 64 * 1024;

/// Token of the minimal header lexer. Operators and numbers are not needed:
/// header scans stop at the first token that cannot continue the package
/// clause or an import declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeaderToken<'a> {
    /// A // or /* */ comment including its markers.
    Comment(&'a str),
    Ident(&'a str),
    /// String literal contents without quotes; escapes are kept as written.
    Str(&'a str),
    Punct(char),
}

/// Yields header tokens with their first and last 1-based line.
struct HeaderLexer<'a> {
    text: &'a str,
    pos: usize,
    line: u32,
}

impl<'a> HeaderLexer<'a> {
    fn new(text: &'a str) -> Self {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        Self {
            text,
            pos: 0,
            line: 1,
        }
    }
}

impl<'a> Iterator for HeaderLexer<'a> {
    type Item = (HeaderToken<'a>, u32, u32);

    fn next(&mut self) -> Option<Self::Item> {
        let bytes = self.text.as_bytes();
        while let Some(&byte) = bytes.get(self.pos) {
            match byte {
                b'\n' => self.line += 1,
                b' ' | b'\t' | b'\r' => {}
                _ => break,
            }
            self.pos += 1;
        }
        let start = self.pos;
        let rest = self.text.get(start..)?;
        let first = rest.chars().next()?;
        let line = self.line;
        if rest.starts_with("//") {
            let end = rest
                .find('\n')
                .map_or(self.text.len(), |offset| start + offset);
            self.pos = end;
            return Some((HeaderToken::Comment(&self.text[start..end]), line, line));
        }
        if rest.starts_with("/*") {
            let end = rest[2..]
                .find("*/")
                .map_or(self.text.len(), |offset| start + offset + 4);
            let comment = &self.text[start..end];
            self.line += comment.matches('\n').count() as u32;
            self.pos = end;
            return Some((HeaderToken::Comment(comment), line, self.line));
        }
        if first == '"' || first == '`' {
            // Quotes, backslashes and newlines are ASCII, so byte offsets
            // found here are always char boundaries.
            let quote = first as u8;
            let mut index = start + 1;
            let mut escaped = false;
            while let Some(&byte) = bytes.get(index) {
                if byte == b'\n' {
                    if quote == b'"' {
                        break;
                    }
                    self.line += 1;
                } else if escaped {
                    escaped = false;
                } else if byte == b'\\' && quote == b'"' {
                    escaped = true;
                } else if byte == quote {
                    break;
                }
                index += 1;
            }
            let terminated = bytes.get(index) == Some(&quote);
            self.pos = if terminated { index + 1 } else { index };
            let body = &self.text[start + 1..index];
            return Some((HeaderToken::Str(body), line, self.line));
        }
        if first.is_alphabetic() || first == '_' {
            let len = rest
                .char_indices()
                .find(|(_, ch)| !(ch.is_alphanumeric() || *ch == '_'))
                .map_or(rest.len(), |(offset, _)| offset);
            self.pos = start + len;
            return Some((HeaderToken::Ident(&rest[..len]), line, line));
        }
        self.pos = start + first.len_utf8();
        Some((HeaderToken::Punct(first), line, line))
    }
}

/// Package clause of a Go file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PackageClause {
    name: String,
    /// 1-based line of the package keyword.
    line: u32,
    /// Doc comment directly above the clause, without comment markers.
    doc: Option<String>,
    /// Expression of the first //go:build line above the clause.
    build_constraint: Option<String>,
}

/// Find the package clause and its doc comment: the comment group that ends
/// on the line right above the clause, as go/parser attaches it.
fn scan_package_clause(text: &str) -> Option<PackageClause> {
    let mut lexer = HeaderLexer::new(text);
    let mut group: Vec<&str> = Vec::new();
    let mut group_end = 0;
    let mut build_constraint: Option<String> = None;
    while let Some((token, line, end_line)) = lexer.next() {
        match token {
            HeaderToken::Comment(comment) => {
                // A blank line between comments starts a new group.
                if line > group_end + 1 {
                    group.clear();
                }
                if build_constraint.is_none() {
                    build_constraint = comment
                        .strip_prefix("//go:build")
                        .filter(|rest| rest.starts_with(|ch: char| ch == ' ' || ch == '\t'))
                        .map(|rest| rest.trim().to_string());
                }
                group.push(comment);
                group_end = end_line;
            }
            HeaderToken::Ident("package") => {
                let (HeaderToken::Ident(name), _, _) = lexer.next()? else {
                    return None;
                };
                let doc = (!group.is_empty() && group_end + 1 == line)
                    .then(|| comment_text(&group))
                    .filter(|doc| !doc.is_empty());
                return Some(PackageClause {
                    name: name.to_string(),
                    line,
                    doc,
                    build_constraint,
                });
            }
            _ => return None,
        }
    }
    None
}

/// Comment group text as go/ast CommentGroup.Text renders it: markers and
/// the first space of line comments removed, directives such as //go:build
/// dropped, surrounding blank lines trimmed, inner blank runs collapsed.
fn comment_text(comments: &[&str]) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for comment in comments {
        if let Some(body) = comment.strip_prefix("//") {
            if let Some(text) = body.strip_prefix(' ') {
                lines.push(text);
            } else if !is_directive(body) {
                lines.push(body);
            }
        } else if let Some(body) = comment.strip_prefix("/*") {
            lines.extend(body.strip_suffix("*/").unwrap_or(body).split('\n'));
        }
    }
    let mut kept: Vec<&str> = Vec::new();
    for line in lines {
        let line = line.trim_end();
        if line.is_empty() && kept.last().map_or(true, |last| last.is_empty()) {
            continue;
        }
        kept.push(line);
    }
    while kept.last().map_or(false, |last| last.is_empty()) {
        kept.pop();
    }
    kept.join("\n")
}

/// go/ast's isDirective for a line comment without its //: line, extern and
/// export directives, or a lowercase word, a colon and a lowercase character.
fn is_directive(body: &str) -> bool {
    if ["line ", "extern ", "export "]
        .iter()
        .any(|prefix| body.starts_with(prefix))
    {
        return true;
    }
    let directive_byte = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    match body.find(':') {
        Some(colon) if colon > 0 => {
            body.as_bytes()[..colon]
                .iter()
                .all(|&byte| directive_byte(byte))
                && body
                    .as_bytes()
                    .get(colon + 1)
                    .map_or(false, |&byte| directive_byte(byte))
        }
        _ => false,
    }
}

/// Whether a file builds for the current platform, judged by its name and
/// the //go:build line of its header.
fn clause_matches_platform(
    path: &Path,
    clause: Option<&PackageClause>,
    (goos, goarch): &(String, String),
) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let constraint = clause.and_then(|clause| clause.build_constraint.as_deref());
    go_decl::matches_platform(name, constraint, goos, goarch)
}

/// One import spec of a Go file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ImportSpec {
    /// Explicit package name: an identifier, "_" or ".".
    alias: Option<String>,
    path: String,
}

/// Import specs of the single and grouped import declarations that follow
/// the package clause. Comments are skipped; the scan stops at the first
/// other declaration.
fn parse_imports(text: &str) -> Vec<ImportSpec> {
    let mut tokens = HeaderLexer::new(text)
        .map(|(token, _, _)| token)
        .filter(|token| !matches!(token, HeaderToken::Comment(_)));
    let mut specs = Vec::new();
    if tokens.next() != Some(HeaderToken::Ident("package"))
        || !matches!(tokens.next(), Some(HeaderToken::Ident(_)))
    {
        return specs;
    }
    loop {
        match tokens.next() {
            Some(HeaderToken::Punct(';')) => continue,
            Some(HeaderToken::Ident("import")) => {}
            _ => break,
        }
        match tokens.next() {
            Some(HeaderToken::Punct('(')) => loop {
                match tokens.next() {
                    None | Some(HeaderToken::Punct(')')) => break,
                    Some(HeaderToken::Punct(';')) => {}
                    Some(first) => specs.extend(import_spec(first, &mut tokens)),
                }
            },
            Some(first) => specs.extend(import_spec(first, &mut tokens)),
            None => break,
        }
    }
    specs
}

fn import_spec<'a>(
    first: HeaderToken<'a>,
    tokens: &mut impl Iterator<Item = HeaderToken<'a>>,
) -> Option<ImportSpec> {
    let (alias, path) = match first {
        HeaderToken::Str(path) => (None, path),
        HeaderToken::Ident(name) => match tokens.next()? {
            HeaderToken::Str(path) => (Some(name), path),
            _ => return None,
        },
        HeaderToken::Punct('.') => match tokens.next()? {
            HeaderToken::Str(path) => (Some("."), path),
            _ => return None,
        },
        _ => return None,
    };
    let path = path.trim();
    (!path.is_empty()).then(|| ImportSpec {
        alias: alias.map(str::to_string),
        path: path.to_string(),
    })
}

/// Package name an import path conventionally implies, tried before reading
/// package clauses: the last element without a /vN major version suffix, a
/// gopkg.in style .vN suffix or go-/-go decorations
/// (github.com/redis/go-redis/v9 is package redis).
fn guess_package_name(import_path: &str) -> &str {
    let mut elements = import_path.rsplit('/');
    let mut name = elements.next().unwrap_or(import_path);
    if is_major_version(name) {
        if let Some(previous) = elements.next() {
            name = previous;
        }
    }
    if let Some((base, version)) = name.rsplit_once(".v") {
        if !base.is_empty() && !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()) {
            name = base;
        }
    }
    if let Some(rest) = name.strip_prefix("go-").filter(|rest| !rest.is_empty()) {
        name = rest;
    }
    if let Some(rest) = name.strip_suffix("-go").filter(|rest| !rest.is_empty()) {
        name = rest;
    }
    name
}

/// vN with N >= 2: the last element of a major-version module path.
fn is_major_version(element: &str) -> bool {
    element.strip_prefix('v').map_or(false, |digits| {
        !digits.is_empty()
            && digits.bytes().all(|byte| byte.is_ascii_digit())
            && !digits.starts_with('0')
            && digits != "1"
    })
}

fn is_go_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    chars
        .next()
        .map_or(false, |first| first.is_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_alphanumeric() || ch == '_')
}

/// Body of go_resolve_qualifier with an injectable environment lookup.
fn resolve_qualifier_with_env(
    workspace_path: &str,
    file_path: &str,
    qualifier: &str,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<GoImportResolution> {
    let qualifier = qualifier.trim();
    if !is_go_identifier(qualifier) || qualifier == "_" {
        return None;
    }
    let path = Path::new(file_path.trim());
    if path.extension().and_then(|ext| ext.to_str()) != Some("go") {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    let imports = parse_imports(&text);
    let context = ResolveContext::new(workspace_path, file_path, go_env);

    // An explicit name is authoritative; _ and . imports never provide one.
    if let Some(spec) = imports
        .iter()
        .find(|spec| spec.alias.as_deref() == Some(qualifier))
    {
        return context.resolve(&spec.path).ok();
    }
    // cgo's import "C" has no package directory.
    let (guessed, others): (Vec<&ImportSpec>, Vec<&ImportSpec>) = imports
        .iter()
        .filter(|spec| spec.alias.is_none() && spec.path != "C")
        .partition(|spec| guess_package_name(&spec.path) == qualifier);
    // The cheap guess first; package clauses of the other imports are read
    // only when it fails.
    let mut unverified = None;
    for spec in guessed {
        let Ok(found) = context.resolve(&spec.path) else {
            continue;
        };
        match found.package_name.as_deref() {
            Some(name) if name == qualifier => return Some(found),
            // No source on disk: nothing contradicts the guess.
            None => {
                unverified.get_or_insert(found);
            }
            Some(_) => {}
        }
    }
    for spec in others {
        let Ok(found) = context.resolve(&spec.path) else {
            continue;
        };
        if found.package_name.as_deref() == Some(qualifier) {
            return Some(found);
        }
    }
    unverified
}

/// Regular .go files of a directory in sorted order. Like the go command,
/// names starting with _ or . are ignored.
fn go_files(dir: &Path, include_tests: bool) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .map(|entry| entry.path())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            name.ends_with(".go")
                && !name.starts_with('_')
                && !name.starts_with('.')
                && (include_tests || !name.ends_with("_test.go"))
        })
        .collect();
    files.sort();
    files
}

/// Package clause of a file, reading only its head unless the package doc
/// comment is longer than the probe.
fn read_package_clause(path: &Path) -> Option<PackageClause> {
    use std::io::Read;
    let mut head = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(HEADER_PROBE_BYTES)
        .read_to_end(&mut head)
        .ok()?;
    let complete = (head.len() as u64) < HEADER_PROBE_BYTES;
    let text = String::from_utf8_lossy(&head);
    if let Some(clause) = scan_package_clause(&text) {
        // A clause on the last probed line may have been cut off.
        if complete || (clause.line as usize) < text.lines().count() {
            return Some(clause);
        }
    }
    if complete || fs::metadata(path).ok()?.len() > MAX_SOURCE_BYTES {
        return None;
    }
    scan_package_clause(&fs::read_to_string(path).ok()?)
}

/// Package clause name of a directory, from its first non-test file in sorted
/// order that builds for this platform. Excluded files only count when
/// nothing else declares a name: //go:build ignore generators often declare
/// package main.
fn read_package_name(dir: &Path) -> Option<String> {
    let platform = go_decl::current_goos_goarch();
    let mut excluded = None;
    for file in go_files(dir, false) {
        let Some(clause) = read_package_clause(&file) else {
            continue;
        };
        if clause_matches_platform(&file, Some(&clause), &platform) {
            return Some(clause.name);
        }
        excluded.get_or_insert(clause.name);
    }
    excluded
}

/// Pick the file that represents a package directory: doc.go, else the file
/// carrying the package doc comment, else <package name>.go or
/// <dir name>.go, else the first file. Test files count only when the
/// directory has nothing else.
pub fn package_entry_sync(dir: &str) -> Option<GoPackageEntry> {
    let root = Path::new(dir.trim()).canonicalize().ok()?;
    if !root.is_dir() {
        return None;
    }
    let mut files = go_files(&root, false);
    if files.is_empty() {
        files = go_files(&root, true);
    }
    let entry = |path: &Path, clause: Option<PackageClause>| GoPackageEntry {
        path: display_path(path),
        line: clause.as_ref().map_or(1, |clause| clause.line),
        package_name: clause.as_ref().map(|clause| clause.name.clone()),
        doc: clause.and_then(|clause| clause.doc),
    };
    let named = |path: &Path, wanted: &str| path.file_name().map_or(false, |name| name == wanted);
    if let Some(doc_file) = files.iter().find(|path| named(path, "doc.go")) {
        return Some(entry(doc_file, read_package_clause(doc_file)));
    }
    let platform = go_decl::current_goos_goarch();
    let mut candidates: Vec<(PathBuf, Option<PackageClause>, bool)> = files
        .into_iter()
        .map(|path| {
            let clause = read_package_clause(&path);
            let builds = clause_matches_platform(&path, clause.as_ref(), &platform);
            (path, clause, builds)
        })
        .collect();
    // Files built for this platform first; the stable sort keeps name order.
    candidates.sort_by_key(|(_, _, builds)| !*builds);
    let documented = candidates.iter().position(|(_, clause, builds)| {
        *builds && clause.as_ref().map_or(false, |clause| clause.doc.is_some())
    });
    let package_name = candidates
        .iter()
        .find_map(|(_, clause, _)| clause.as_ref().map(|clause| clause.name.clone()));
    let dir_name = root
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string);
    let conventional = package_name
        .iter()
        .chain(dir_name.iter())
        .find_map(|wanted| {
            let file_name = format!("{wanted}.go");
            candidates
                .iter()
                .position(|(path, _, _)| named(path, &file_name))
        });
    let index = documented.or(conventional).unwrap_or(0);
    let (path, clause, _) = candidates.into_iter().nth(index)?;
    Some(entry(&path, clause))
}

/// Deadline for one go env run; a wedged toolchain is killed.
const GO_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a failed probe (no toolchain) is reused before probing again.
const GO_PROBE_RETRY: Duration = Duration::from_secs(60);

/// go env <key> once per key. A success is kept for the process lifetime; a
/// miss for GO_PROBE_RETRY, so navigation degrades to dir: null without
/// spawning every candidate toolchain on each call.
fn detected_go_env(key: &str) -> Option<PathBuf> {
    static CACHE: OnceLock<GoEnvCache> = OnceLock::new();
    CACHE
        .get_or_init(GoEnvCache::default)
        .get(key, GO_PROBE_RETRY, || probe_go_env(key))
}

/// Probe result of one key and when it was taken.
type GoEnvSlot = Arc<Mutex<Option<(Option<PathBuf>, Instant)>>>;

#[derive(Default)]
struct GoEnvCache {
    slots: Mutex<HashMap<String, GoEnvSlot>>,
}

impl GoEnvCache {
    /// The map lock is only held to find the key's slot; the probe runs under
    /// that slot's lock, so callers of the same key wait for one probe while
    /// other keys proceed.
    fn get(
        &self,
        key: &str,
        retry_after: Duration,
        probe: impl FnOnce() -> Option<PathBuf>,
    ) -> Option<PathBuf> {
        let slot = {
            let mut slots = self
                .slots
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slots.entry(key.to_string()).or_default().clone()
        };
        let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((value, at)) = guard.as_ref() {
            if value.is_some() || at.elapsed() < retry_after {
                return value.clone();
            }
        }
        let value = probe();
        *guard = Some((value.clone(), Instant::now()));
        value
    }
}

/// stdout of `go env <key>`, or None when it fails or exceeds the timeout.
fn run_go_env(go: &Path, key: &str, timeout: Duration) -> Option<String> {
    let mut child = Command::new(go)
        .args(["env", key])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let (sender, receiver) = mpsc::channel();
    if let Some(mut stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stdout.read_to_string(&mut text);
            let _ = sender.send(text);
        });
    }
    let Ok(text) = receiver.recv_timeout(timeout) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    if !child.wait().ok()?.success() {
        return None;
    }
    let value = text.trim().to_string();
    (!value.is_empty()).then_some(value)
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
        if let Some(value) = run_go_env(&go, key, GO_PROBE_TIMEOUT) {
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

/// How many levels of same-package embedded fields member lookups follow.
const PROMOTION_DEPTH: usize = 3;
/// Scan cache bound; the whole cache is dropped when it grows past this.
const MAX_CACHED_SCANS: usize = 4000;

/// Filters of one go_find_symbols call.
#[derive(Debug, Clone, Copy)]
pub struct SymbolQuery<'a> {
    pub name: &'a str,
    /// Without an owner, also report methods named name.
    pub include_methods: bool,
    /// Only members of this type (receiver base type or enclosing type).
    pub owner: Option<&'a str>,
    /// Also scan _test.go files.
    pub include_tests: bool,
}

/// One scanned file of a package directory.
struct PackageFile {
    path: String,
    scan: Arc<GoFileScan>,
    platform_match: bool,
    test: bool,
}

struct CachedScan {
    modified: Option<SystemTime>,
    len: u64,
    scan: Arc<GoFileScan>,
}

/// Hover calls go_find_symbols often and net/http alone has about 80 files,
/// so scans are cached per canonical path and reused while the file's
/// modification time and size are unchanged.
fn scan_cache() -> std::sync::MutexGuard<'static, HashMap<PathBuf, CachedScan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedScan>>> = OnceLock::new();
    CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cached_scan(path: &Path) -> Option<Arc<GoFileScan>> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let modified = metadata.modified().ok();
    if let Some(cached) = scan_cache().get(path) {
        if cached.modified == modified && cached.len == metadata.len() {
            return Some(Arc::clone(&cached.scan));
        }
    }
    // Scan without holding the lock so parallel lookups do not queue up.
    let text = fs::read_to_string(path).ok()?;
    let scan = Arc::new(go_decl::scan_go_source(&text));
    let mut cache = scan_cache();
    if cache.len() >= MAX_CACHED_SCANS {
        cache.clear();
    }
    cache.insert(
        path.to_path_buf(),
        CachedScan {
            modified,
            len: metadata.len(),
            scan: Arc::clone(&scan),
        },
    );
    Some(scan)
}

/// Scans of a package directory's files with their platform and test flags.
fn scan_package(root: &Path, include_tests: bool) -> Vec<PackageFile> {
    let (goos, goarch) = go_decl::current_goos_goarch();
    go_files(root, include_tests)
        .into_iter()
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.to_string();
            let scan = cached_scan(&path)?;
            let constraint = scan.build_constraint.as_deref();
            Some(PackageFile {
                platform_match: go_decl::matches_platform(&name, constraint, &goos, &goarch),
                test: name.ends_with("_test.go"),
                path: display_path(&path),
                scan,
            })
        })
        .collect()
}

/// Synchronous symbol search used by the command and by unit tests.
pub fn find_symbols_sync(dir: &str, query: &SymbolQuery) -> Result<Vec<GoSymbolHit>, String> {
    let name = query.name.trim();
    let owner = query
        .owner
        .map(normalize_owner)
        .filter(|owner| !owner.is_empty());
    if name.is_empty() && owner.is_none() {
        return Err("符号名称不能为空".to_string());
    }
    let root = Path::new(dir.trim())
        .canonicalize()
        .map_err(|_| "目录不存在或不可读".to_string())?;
    if !root.is_dir() {
        return Err("目录不存在或不可读".to_string());
    }
    let files = scan_package(&root, query.include_tests);
    let mut hits = match owner {
        None => collect_hits(&files, 0, |decl| {
            decl.name == name
                && match decl.kind {
                    GoDeclKind::Func | GoDeclKind::Type | GoDeclKind::Var | GoDeclKind::Const => {
                        true
                    }
                    GoDeclKind::Method => query.include_methods,
                    GoDeclKind::Field | GoDeclKind::InterfaceMethod => false,
                }
        }),
        Some(owner) if name.is_empty() => embedded_members(&files, owner),
        Some(owner) => owned_members(&files, owner, name),
    };
    // Files built for this platform first (x_darwin.go before x_linux.go),
    // then non-test files, then source order.
    hits.sort_by(|(depth_a, a), (depth_b, b)| {
        depth_a
            .cmp(depth_b)
            .then_with(|| b.platform_match.cmp(&a.platform_match))
            .then_with(|| a.test.cmp(&b.test))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });
    hits.truncate(MAX_SYMBOL_HITS);
    Ok(hits.into_iter().map(|(_, hit)| hit).collect())
}

/// Bare type name as callers may spell an owner: "*List[T]" and "list.List"
/// both mean List (go_decl owners never contain dots).
fn normalize_owner(owner: &str) -> &str {
    let owner = owner.trim().trim_start_matches('*').trim_start();
    let owner = owner.split('[').next().unwrap_or(owner);
    owner.rsplit('.').next().unwrap_or(owner).trim()
}

/// Hits for every declaration accepted by keep, tagged with a promotion depth.
fn collect_hits(
    files: &[PackageFile],
    depth: usize,
    keep: impl Fn(&GoDecl) -> bool,
) -> Vec<(usize, GoSymbolHit)> {
    let mut hits = Vec::new();
    for file in files {
        for decl in file.scan.decls.iter().filter(|decl| keep(decl)) {
            hits.push((depth, symbol_hit(file, decl)));
        }
    }
    hits
}

/// Members named name of owner, else members promoted through same-package
/// embedded fields, breadth first: the shallowest depth wins, as in Go's
/// selector rules, and promoted hits keep their real owner.
fn owned_members(files: &[PackageFile], owner: &str, name: &str) -> Vec<(usize, GoSymbolHit)> {
    let mut level = vec![owner.to_string()];
    let mut seen: HashSet<String> = level.iter().cloned().collect();
    for depth in 0..=PROMOTION_DEPTH {
        let hits = collect_hits(files, depth, |decl| {
            decl.name == name && is_member(decl) && owned_by(decl, &level)
        });
        if !hits.is_empty() {
            return hits;
        }
        level = embedded_local_types(files, &level, &mut seen);
        if level.is_empty() {
            break;
        }
    }
    Vec::new()
}

/// Embedded fields and interfaces of owner, then of the same-package types it
/// embeds (breadth first, PROMOTION_DEPTH levels), so callers can continue
/// through package-qualified embedded types such as *bufio.Reader themselves.
fn embedded_members(files: &[PackageFile], owner: &str) -> Vec<(usize, GoSymbolHit)> {
    let mut level = vec![owner.to_string()];
    let mut seen: HashSet<String> = level.iter().cloned().collect();
    let mut hits = Vec::new();
    for depth in 1..=PROMOTION_DEPTH {
        hits.extend(collect_hits(files, depth, |decl| {
            decl.embedded && owned_by(decl, &level)
        }));
        level = embedded_local_types(files, &level, &mut seen);
        if level.is_empty() {
            break;
        }
    }
    hits
}

fn is_member(decl: &GoDecl) -> bool {
    matches!(
        decl.kind,
        GoDeclKind::Method | GoDeclKind::Field | GoDeclKind::InterfaceMethod
    )
}

fn owned_by(decl: &GoDecl, owners: &[String]) -> bool {
    decl.owner
        .as_ref()
        .map_or(false, |owner| owners.contains(owner))
}

/// Types declared in this directory that any of owners embeds, minus the
/// ones already visited (embedding cycles are legal for pointer embeds).
fn embedded_local_types(
    files: &[PackageFile],
    owners: &[String],
    seen: &mut HashSet<String>,
) -> Vec<String> {
    let decls = || files.iter().flat_map(|file| file.scan.decls.iter());
    let declared: HashSet<&str> = decls()
        .filter(|decl| decl.kind == GoDeclKind::Type)
        .map(|decl| decl.name.as_str())
        .collect();
    let mut next = Vec::new();
    for decl in decls().filter(|decl| decl.embedded && owned_by(decl, owners)) {
        let Some(type_name) = decl.type_expr.as_deref().and_then(local_embedded_type) else {
            continue;
        };
        if declared.contains(type_name) && seen.insert(type_name.to_string()) {
            next.push(type_name.to_string());
        }
    }
    next
}

/// Type name of a same-package embedded type: "*Base[T]" is Base. A package
/// qualified type ("io.Reader") lives in another directory.
fn local_embedded_type(type_expr: &str) -> Option<&str> {
    let bare = type_expr.trim().trim_start_matches('*').trim_start();
    let bare = bare.split('[').next().unwrap_or(bare).trim_end();
    (!bare.is_empty() && !bare.contains('.')).then_some(bare)
}

fn symbol_hit(file: &PackageFile, decl: &GoDecl) -> GoSymbolHit {
    let kind = decl.kind.as_str();
    let signature = (!decl.signature.is_empty()).then(|| decl.signature.clone());
    // go_decl already clips signatures to one short line.
    let preview = signature
        .clone()
        .unwrap_or_else(|| format!("{kind} {}", decl.name));
    GoSymbolHit {
        path: file.path.clone(),
        line: decl.line,
        column: decl.column,
        preview,
        kind: kind.to_string(),
        owner: decl.owner.clone(),
        signature,
        type_expr: decl.type_expr.clone(),
        doc: decl.doc.clone(),
        embedded: decl.embedded,
        platform_match: file.platform_match,
        test: file.test,
    }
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

    /// Write a file below root, creating parent directories.
    fn put(root: &Path, relative: &str, content: &str) -> PathBuf {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn go_env_probe_reads_stdout_and_kills_a_hung_toolchain() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_dir("probe");
        let script = |name: &str, body: &str| {
            let path = root.join(name);
            fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let working = script("go-ok", r#"echo "/opt/go-$2""#);
        let failing = script("go-fail", "exit 2");
        let empty = script("go-empty", "echo");
        let hung = script("go-hung", "sleep 10");

        let timeout = Duration::from_secs(5);
        assert_eq!(
            run_go_env(&working, "GOROOT", timeout).as_deref(),
            Some("/opt/go-GOROOT")
        );
        assert_eq!(run_go_env(&failing, "GOROOT", timeout), None);
        assert_eq!(run_go_env(&empty, "GOROOT", timeout), None);
        assert_eq!(run_go_env(&root.join("missing"), "GOROOT", timeout), None);
        let started = Instant::now();
        assert_eq!(run_go_env(&hung, "GOROOT", Duration::from_millis(300)), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn go_env_cache_keeps_hits_and_retries_misses_after_the_interval() {
        use std::cell::Cell;

        let cache = GoEnvCache::default();
        let calls = Cell::new(0);
        let miss = || {
            calls.set(calls.get() + 1);
            None
        };
        let long = Duration::from_secs(60);
        assert_eq!(cache.get("GOROOT", long, miss), None);
        assert_eq!(cache.get("GOROOT", long, miss), None);
        assert_eq!(calls.get(), 1, "a recent miss is reused");
        assert_eq!(cache.get("GOROOT", Duration::ZERO, miss), None);
        assert_eq!(calls.get(), 2, "an expired miss probes again");

        let hit = || {
            calls.set(calls.get() + 1);
            Some(PathBuf::from("/opt/go"))
        };
        assert_eq!(cache.get("GOROOT", Duration::ZERO, hit), Some(PathBuf::from("/opt/go")));
        assert_eq!(cache.get("GOROOT", Duration::ZERO, miss), Some(PathBuf::from("/opt/go")));
        assert_eq!(calls.get(), 3, "a hit is never probed again");
        // Keys are independent.
        assert_eq!(cache.get("GOMODCACHE", long, miss), None);
        assert_eq!(calls.get(), 4);
    }

    fn resolve_in(
        workspace: &Path,
        file: &Path,
        import_path: &str,
        env: &dyn Fn(&str) -> Option<PathBuf>,
    ) -> GoImportResolution {
        resolve_import_with_env(
            &workspace.to_string_lossy(),
            &file.to_string_lossy(),
            import_path,
            env,
        )
        .unwrap()
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    fn find(dir: &Path, name: &str, owner: Option<&str>, include_tests: bool) -> Vec<GoSymbolHit> {
        let query = SymbolQuery {
            name,
            include_methods: true,
            owner,
            include_tests,
        };
        find_symbols_sync(&text(dir), &query).unwrap()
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
        let hits = find(&root, "Load", None, false);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, "func");
        assert!(!hits[0].test);
        let methods = find(&root, "Reload", None, false);
        assert_eq!(methods[0].kind, "method");
        assert_eq!(methods[0].owner.as_deref(), Some("Config"));
        let query = SymbolQuery {
            name: "Reload",
            include_methods: false,
            owner: None,
            include_tests: false,
        };
        let no_methods = find_symbols_sync(&text(&root), &query).unwrap();
        assert!(no_methods.is_empty());
        let with_tests = find(&root, "Load", None, true);
        assert_eq!(with_tests.len(), 2);
        assert!(with_tests[1].test);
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
            cached.dir,
            Some(text(&cache.join("github.com/acme/lib@v1.2.3/pkg")))
        );

        put(
            &root,
            "vendor/modules.txt",
            "# github.com/acme/lib v1.2.3\n## explicit; go 1.21\ngithub.com/acme/lib/pkg\n",
        );
        let vendored = resolve_in(&root, &main, "github.com/acme/lib/pkg", &env);
        assert_eq!(
            vendored.dir,
            Some(text(&root.join("vendor/github.com/acme/lib/pkg")))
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
            guts.dir,
            Some(text(
                &goroot.join("src/vendor/golang.org/x/net/http/httpguts")
            ))
        );
        assert_eq!(guts.module.as_deref(), Some("golang.org/x/net"));
        let fmt = resolve_in(&goroot, &server, "fmt", &env);
        assert_eq!(fmt.dir, Some(text(&goroot.join("src/fmt"))));
        let from_cmd = resolve_in(&goroot, &tool, "fmt", &env);
        assert_eq!(from_cmd.dir, Some(text(&goroot.join("src/fmt"))));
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
        assert_eq!(util.dir, Some(text(&ws.join("lib/util"))));
        assert_eq!(util.module.as_deref(), Some("example.com/lib"));
        assert!(!util.external);
        // Opened from the app folder alone, ../lib is outside the workspace.
        let outside = resolve_in(&ws.join("app"), &main, "example.com/lib/util", &env);
        assert!(outside.external);

        let fork = resolve_in(&ws, &main, "github.com/acme/fork/x", &env);
        assert_eq!(fork.dir, Some(text(&ws.join("forks/fork/x"))));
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
            newest.dir,
            Some(text(&cache.join("github.com/acme/lib@v1.10.0/pkg")))
        );
        assert_eq!(newest.module.as_deref(), Some("github.com/acme/lib"));
        // A package removed in later versions still resolves.
        let old = resolve_in(&root, &main, "github.com/acme/lib/old", &env);
        assert_eq!(
            old.dir,
            Some(text(&cache.join("github.com/acme/lib@v1.2.0/old")))
        );
        let major = resolve_in(&root, &main, "github.com/acme/lib/v2/pkg", &env);
        assert_eq!(
            major.dir,
            Some(text(&cache.join("github.com/acme/lib/v2@v2.1.0/pkg")))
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
            missing.dir,
            Some(text(&cache.join("github.com/acme/lib@v1.10.0/pkg")))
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

    #[test]
    fn guesses_package_names_from_import_paths() {
        for (path, name) in [
            ("fmt", "fmt"),
            ("net/http", "http"),
            ("github.com/redis/go-redis/v9", "redis"),
            ("gopkg.in/yaml.v3", "yaml"),
            ("github.com/mattn/go-sqlite3", "sqlite3"),
            ("github.com/opentracing/opentracing-go", "opentracing"),
            ("example.com/v1", "v1"),
            ("example.com/lib/v2", "lib"),
        ] {
            assert_eq!(guess_package_name(path), name, "{path}");
        }
    }

    #[test]
    fn parses_single_grouped_and_aliased_imports() {
        let source = "// Package main.\npackage main // import \"example.com/x\"\n\nimport \"fmt\" // trailing\nimport (\n\tnethttp \"net/http\"\n\t_ \"embed\"\n\t. \"strings\"\n\t/* block */ \"github.com/redis/go-redis/v9\"\n\t`gopkg.in/yaml.v3`\n)\nimport (\"a\"; b \"c\")\n\nimport \"C\"\n\nfunc main() {}\nimport \"late\"\n";
        let specs: Vec<(Option<String>, String)> = parse_imports(source)
            .into_iter()
            .map(|spec| (spec.alias, spec.path))
            .collect();
        let owned = |alias: Option<&str>, path: &str| (alias.map(str::to_string), path.to_string());
        assert_eq!(
            specs,
            vec![
                owned(None, "fmt"),
                owned(Some("nethttp"), "net/http"),
                owned(Some("_"), "embed"),
                owned(Some("."), "strings"),
                owned(None, "github.com/redis/go-redis/v9"),
                owned(None, "gopkg.in/yaml.v3"),
                owned(None, "a"),
                owned(Some("b"), "c"),
                owned(None, "C"),
            ]
        );
    }

    #[test]
    fn resolves_qualifiers_through_file_imports() {
        let root = temp_dir("qualifier");
        put(
            &root,
            "go.mod",
            "module example.com/app\nrequire (\n\tgithub.com/redis/go-redis/v9 v9.0.0\n\tgopkg.in/yaml.v3 v3.0.1\n)\n",
        );
        let cache = temp_dir("qualifier-cache");
        put(
            &cache,
            "github.com/redis/go-redis/v9@v9.0.0/redis.go",
            "package redis\n",
        );
        put(&cache, "gopkg.in/yaml.v3@v3.0.1/yaml.go", "package yaml\n");
        put(
            &root,
            "weird/w.go",
            "// Package odd is not named after its directory.\npackage odd\n",
        );
        let goroot = temp_dir("qualifier-goroot");
        put(&goroot, "src/net/http/h.go", "package http\n");
        put(&goroot, "src/fmt/f.go", "package fmt\n");
        put(&goroot, "src/strings/s.go", "package strings\n");
        let main = put(
            &root,
            "main.go",
            "package main\n\nimport \"fmt\"\nimport (\n\tnethttp \"net/http\"\n\t. \"strings\"\n\t\"github.com/redis/go-redis/v9\"\n\t\"gopkg.in/yaml.v3\"\n\t\"example.com/app/weird\"\n\t\"github.com/acme/gone\"\n)\n",
        );
        let env = env_map(&[("GOMODCACHE", cache.clone()), ("GOROOT", goroot.clone())]);
        let lookup = |qualifier: &str| {
            resolve_qualifier_with_env(&text(&root), &text(&main), qualifier, &env)
                .and_then(|found| found.dir)
        };
        assert_eq!(lookup("nethttp"), Some(text(&goroot.join("src/net/http"))));
        assert_eq!(lookup("http"), None);
        assert_eq!(lookup("strings"), None);
        assert_eq!(lookup("fmt"), Some(text(&goroot.join("src/fmt"))));
        assert_eq!(
            lookup("redis"),
            Some(text(&cache.join("github.com/redis/go-redis/v9@v9.0.0")))
        );
        assert_eq!(
            lookup("yaml"),
            Some(text(&cache.join("gopkg.in/yaml.v3@v3.0.1")))
        );
        assert_eq!(lookup("odd"), Some(text(&root.join("weird"))));
        assert_eq!(lookup("C"), None);
        assert_eq!(lookup(""), None);
        // An import whose source is missing is still the best guess.
        let gone = resolve_qualifier_with_env(&text(&root), &text(&main), "gone", &env).unwrap();
        assert_eq!(gone.import_path, "github.com/acme/gone");
        assert_eq!(gone.dir, None);
    }

    #[test]
    fn scans_package_clause_and_doc_comment() {
        let clause = scan_package_clause(
            "// Copyright 2024 The Authors.\n\n//go:build linux\n\n// Package x does things.\n//\n//\n// Second paragraph.\n//go:generate stringer\npackage x\n",
        )
        .unwrap();
        assert_eq!(clause.name, "x");
        assert_eq!(clause.line, 10);
        assert_eq!(
            clause.doc.as_deref(),
            Some("Package x does things.\n\nSecond paragraph.")
        );
        assert_eq!(clause.build_constraint.as_deref(), Some("linux"));
        let block = scan_package_clause("/*\nPackage y is\n  indented.\n*/\npackage y\n").unwrap();
        assert_eq!(block.doc.as_deref(), Some("Package y is\n  indented."));
        assert_eq!(block.line, 5);
        let detached = scan_package_clause("// Not a doc.\n\npackage z\n").unwrap();
        assert_eq!(detached.doc, None);
        let generator = scan_package_clause("//go:build ignore\n\npackage main\n").unwrap();
        assert_eq!(generator.build_constraint.as_deref(), Some("ignore"));
        assert_eq!(
            scan_package_clause("/* package fake */\nfunc x() {}\n"),
            None
        );
    }

    #[test]
    fn picks_package_entry_files() {
        let root = temp_dir("entry");
        let entry_of = |relative: &str| package_entry_sync(&text(&root.join(relative)));
        let canonical = |relative: &str| text(&root.join(relative).canonicalize().unwrap());

        put(&root, "documented/a.go", "package foo\n");
        put(
            &root,
            "documented/doc.go",
            "// Copyright\n\n// Package foo does X.\npackage foo\n",
        );
        let doc = entry_of("documented").unwrap();
        assert_eq!(doc.path, canonical("documented/doc.go"));
        assert_eq!(doc.line, 4);
        assert_eq!(doc.package_name.as_deref(), Some("foo"));
        assert_eq!(doc.doc.as_deref(), Some("Package foo does X."));

        put(&root, "comment/a.go", "// Copyright\n\npackage bar\n");
        put(
            &root,
            "comment/b.go",
            "// Package bar is documented here.\npackage bar\n",
        );
        let comment = entry_of("comment").unwrap();
        assert_eq!(comment.path, canonical("comment/b.go"));
        assert_eq!(
            comment.doc.as_deref(),
            Some("Package bar is documented here.")
        );

        put(&root, "qux/a.go", "package baz\n");
        put(&root, "qux/baz.go", "package baz\n");
        assert_eq!(entry_of("qux").unwrap().path, canonical("qux/baz.go"));
        put(&root, "zed/a.go", "package other\n");
        put(&root, "zed/zed.go", "package other\n");
        assert_eq!(entry_of("zed").unwrap().path, canonical("zed/zed.go"));

        put(
            &root,
            "gen/aaa_gen.go",
            "//go:build ignore\n\n// Command gen.\npackage main\n",
        );
        put(&root, "gen/b.go", "\n\npackage gen2\n");
        put(
            &root,
            "gen/b_test.go",
            "// Package gen2 tests.\npackage gen2\n",
        );
        let generated = entry_of("gen").unwrap();
        assert_eq!(generated.path, canonical("gen/b.go"));
        assert_eq!(generated.line, 3);
        assert_eq!(generated.doc, None);
        assert_eq!(
            read_package_name(&root.join("gen")).as_deref(),
            Some("gen2")
        );

        put(&root, "tests_only/x_test.go", "package x\n");
        assert_eq!(
            entry_of("tests_only").unwrap().path,
            canonical("tests_only/x_test.go")
        );
        fs::create_dir_all(root.join("empty")).unwrap();
        assert_eq!(entry_of("empty"), None);
        assert_eq!(entry_of("missing"), None);
    }

    #[test]
    fn finds_grouped_declarations() {
        let root = temp_dir("grouped");
        put(
            &root,
            "status.go",
            "package p\n\nconst (\n\tA = iota\n\t// StatusOK is RFC 9110, 15.3.1.\n\tStatusOK = 200\n)\n\nvar (\n\tx, Y int\n)\n\ntype (\n\tT1 struct{}\n)\n",
        );
        let status = find(&root, "StatusOK", None, false);
        assert_eq!(status.len(), 1);
        assert_eq!(status[0].kind, "const");
        assert_eq!((status[0].line, status[0].column), (6, 2));
        assert_eq!(
            status[0].doc.as_deref(),
            Some("StatusOK is RFC 9110, 15.3.1.")
        );
        assert_eq!(status[0].preview, status[0].signature.clone().unwrap());
        assert_eq!(find(&root, "Y", None, false)[0].kind, "var");
        assert_eq!(find(&root, "T1", None, false)[0].kind, "type");
    }

    #[test]
    fn finds_fields_of_a_one_field_per_line_struct() {
        let root = temp_dir("redis");
        put(
            &root,
            "cfg.go",
            "package cfg\n\ntype RedisConfig struct {\n\tSentinel     bool\n\tSentinelPass string // comment\n\tPass         string\n}\n",
        );
        let hits = find(&root, "SentinelPass", Some("RedisConfig"), false);
        assert_eq!(hits.len(), 1, "{hits:?}");
        let hit = &hits[0];
        assert_eq!(hit.kind, "field");
        assert_eq!((hit.line, hit.column), (5, 2));
        assert_eq!(hit.type_expr.as_deref(), Some("string"));
        assert_eq!(hit.doc.as_deref(), Some("comment"));
        assert_eq!(hit.owner.as_deref(), Some("RedisConfig"));
        assert!(hit.path.ends_with("/cfg.go"));
        assert_eq!(find(&root, "Pass", Some("RedisConfig"), false)[0].line, 6);
    }

    #[test]
    fn filters_members_by_owner() {
        let root = temp_dir("owner");
        put(
            &root,
            "client.go",
            "package p\n\ntype Client struct {\n\tTimeout int\n}\n\nfunc (c *Client) Do(req string) (string, error) { return req, nil }\n\nfunc Do() {}\n\ntype Other struct{ Timeout int }\n\ntype Doer interface {\n\tDo() error\n}\n",
        );
        let method = find(&root, "Do", Some("Client"), false);
        assert_eq!(method.len(), 1);
        assert_eq!(method[0].kind, "method");
        assert_eq!(method[0].owner.as_deref(), Some("Client"));
        assert_eq!(find(&root, "Do", Some("*Client"), false).len(), 1);
        let interface = find(&root, "Do", Some("Doer"), false);
        assert_eq!(interface[0].kind, "interfaceMethod");
        let field = find(&root, "Timeout", Some("Client"), false);
        assert_eq!(field.len(), 1);
        assert_eq!(field[0].kind, "field");
        assert_eq!(field[0].line, 4);
        // Without an owner: the func and the method, never fields or interface methods.
        let kinds: Vec<String> = find(&root, "Do", None, false)
            .into_iter()
            .map(|hit| hit.kind)
            .collect();
        assert_eq!(kinds, vec!["method", "func"]);
        assert!(find(&root, "Timeout", None, false).is_empty());
    }

    #[test]
    fn promotes_members_through_same_package_embedded_fields() {
        let root = temp_dir("promotion");
        put(
            &root,
            "conn.go",
            "package p\n\nimport \"bufio\"\n\ntype base struct{ ID int }\n\nfunc (b *base) Close() error { return nil }\n\ntype mid struct{ *base }\n\ntype Conn struct {\n\tmid\n\t*bufio.Reader\n}\n\ntype A struct{ *B }\ntype B struct{ *A }\n",
        );
        let close = find(&root, "Close", Some("Conn"), false);
        assert_eq!(close.len(), 1);
        assert_eq!(close[0].owner.as_deref(), Some("base"));
        assert_eq!(
            find(&root, "ID", Some("Conn"), false)[0].owner.as_deref(),
            Some("base")
        );
        // Members of package-qualified embedded types are the caller's job.
        assert!(find(&root, "Read", Some("Conn"), false).is_empty());
        assert!(find(&root, "Missing", Some("A"), false).is_empty());
        let embedded: Vec<(Option<String>, Option<String>)> = find(&root, "", Some("Conn"), false)
            .into_iter()
            .map(|hit| (hit.owner, hit.type_expr))
            .collect();
        let pair =
            |owner: &str, type_expr: &str| (Some(owner.to_string()), Some(type_expr.to_string()));
        assert_eq!(
            embedded,
            vec![
                pair("Conn", "mid"),
                pair("Conn", "*bufio.Reader"),
                pair("mid", "*base")
            ]
        );
    }

    #[test]
    fn ranks_files_built_for_this_platform_first() {
        let root = temp_dir("platform");
        let (goos, _) = go_decl::current_goos_goarch();
        let other = if goos == "linux" { "windows" } else { "linux" };
        // Name order alone would put the foreign file first.
        put(
            &root,
            &format!("a_{other}.go"),
            "package p\n\nfunc Open() {}\n",
        );
        put(
            &root,
            &format!("z_{goos}.go"),
            "package p\n\nfunc Open() {}\n",
        );
        put(
            &root,
            "gen.go",
            "//go:build ignore\n\npackage main\n\nfunc Open() {}\n",
        );
        let hits = find(&root, "Open", None, false);
        assert_eq!(hits.len(), 3);
        assert!(
            hits[0].path.ends_with(&format!("z_{goos}.go")),
            "{}",
            hits[0].path
        );
        assert!(hits[0].platform_match);
        assert!(!hits[1].platform_match && !hits[2].platform_match);
        assert_eq!(read_package_name(&root).as_deref(), Some("p"));
    }

    #[test]
    fn rescans_files_that_changed() {
        let root = temp_dir("rescan");
        put(&root, "a.go", "package p\n\nfunc Old() {}\n");
        assert_eq!(find(&root, "Old", None, false).len(), 1);
        put(
            &root,
            "a.go",
            "package p\n\n// New replaced Old.\nfunc New() {}\n",
        );
        assert!(find(&root, "Old", None, false).is_empty());
        assert_eq!(find(&root, "New", None, false)[0].line, 4);
    }

    /// Sanity check against a real toolchain, reading GOROOT from the env:
    /// GOROOT=$(go env GOROOT) cargo test --lib real_goroot -- --ignored
    #[test]
    #[ignore]
    fn real_goroot_navigation() {
        let goroot = PathBuf::from(std::env::var("GOROOT").expect("GOROOT must be set"));
        let src = goroot.join("src");
        let http = src.join("net/http");
        let server = http.join("server.go");
        let env = env_map(&[("GOROOT", goroot.clone())]);

        let guts = resolve_in(&src, &server, "golang.org/x/net/http/httpguts", &env);
        assert_eq!(
            guts.dir,
            Some(text(&src.join("vendor/golang.org/x/net/http/httpguts")))
        );
        assert_eq!(guts.package_name.as_deref(), Some("httpguts"));
        assert_eq!(guts.module.as_deref(), Some("golang.org/x/net"));
        let qualified = resolve_qualifier_with_env(&text(&src), &text(&server), "httpguts", &env);
        assert_eq!(qualified.and_then(|found| found.dir), guts.dir);
        let url = resolve_qualifier_with_env(&text(&src), &text(&server), "url", &env).unwrap();
        assert_eq!(url.import_path, "net/url");

        // GOROOT/src/cmd is its own module with its own vendor tree.
        let modload = src.join("cmd/go/internal/modload/load.go");
        let module = resolve_in(&src, &modload, "golang.org/x/mod/module", &env);
        assert_eq!(
            module.dir,
            Some(text(&src.join("cmd/vendor/golang.org/x/mod/module")))
        );
        let base = resolve_in(&src, &modload, "cmd/go/internal/base", &env);
        assert!(!base.external);
        assert_eq!(base.package_name.as_deref(), Some("base"));
        let godebug = resolve_in(&src, &modload, "internal/godebug", &env);
        assert_eq!(godebug.dir, Some(text(&src.join("internal/godebug"))));

        let status = find(&http, "StatusOK", None, false);
        assert_eq!(status.len(), 1, "{status:?}");
        assert_eq!(status[0].kind, "const");
        assert!(status[0].path.ends_with("/net/http/status.go"));
        let started = std::time::Instant::now();
        let call = find(&http, "Do", Some("Client"), false);
        assert_eq!(call.len(), 1, "{call:?}");
        assert_eq!(call[0].kind, "method");
        assert!(call[0].path.ends_with("/net/http/client.go"));
        let timeout = find(&http, "Timeout", Some("Client"), false);
        assert_eq!(timeout.len(), 1, "{timeout:?}");
        assert_eq!(timeout[0].kind, "field");
        assert_eq!(timeout[0].type_expr.as_deref(), Some("time.Duration"));
        // Both owner queries after StatusOK reuse the cached scans.
        assert!(started.elapsed() < std::time::Duration::from_millis(200));

        let entry = package_entry_sync(&text(&http)).unwrap();
        assert!(entry.path.ends_with("/net/http/doc.go"), "{}", entry.path);
        assert_eq!(entry.package_name.as_deref(), Some("http"));
        assert!(entry.doc.unwrap().starts_with("Package http provides"));
    }
}
