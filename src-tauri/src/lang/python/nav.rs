//! Lightweight Python import resolution and declaration search.
//!
//! Declarations come from decl's scanner. Lookups follow what a reader
//! follows by hand: package re-exports (from .sub import X, star imports
//! limited by __all__, X = sub.X) and class bases, each up to
//! FOLLOW_DEPTH steps. Nothing is indexed ahead of time; scans are cached
//! per file while its modification time and size are unchanged.

use super::decl::{self, PyDecl, PyDeclKind, PyFileScan, PyImport};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

/// Larger sources are skipped by the declaration search.
const MAX_SOURCE_BYTES: u64 = 4 * 1024 * 1024;
/// An interpreter that has not printed its sys.path by then counts as unusable.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// Virtualenv folders at the workspace root whose site-packages are searched.
const VENV_DIRS: [&str; 3] = [".venv", "venv", "env"];

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PyImportResolution {
    pub path: Option<String>,
    pub dir: Option<String>,
    pub external: bool,
    pub module: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PySymbolHit {
    pub name: String,
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub preview: String,
    /// function | class | method | variable | attribute | property
    pub kind: String,
    pub owner: Option<String>,
    pub signature: Option<String>,
    pub type_expr: Option<String>,
    pub doc: Option<String>,
    pub decorators: Vec<String>,
    pub bases: Vec<String>,
    pub type_params: Vec<String>,
    pub init_expr: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PyNameResolution {
    pub module: Option<PyImportResolution>,
    pub symbols: Vec<PySymbolHit>,
}

/// Result cap of one lookup.
const MAX_HITS: usize = 40;
/// Re-export hops and inheritance levels followed per lookup.
const FOLLOW_DEPTH: u32 = 3;
/// Scan cache bound; the whole cache is dropped when it grows past this.
const MAX_CACHED_SCANS: usize = 2000;

/// Dotted names from the renderer must be plain identifiers: an empty segment
/// (".etc", "a..b") would turn into an absolute or wrong path once joined onto
/// a search root.
fn valid_module(module: &str) -> bool {
    module.is_empty()
        || module.split('.').all(|segment| {
            !segment.is_empty()
                && segment
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        })
}

/// Python's own order inside one search root: a regular package (a folder
/// with __init__.py) wins over a module file of the same name.
fn resolve_from_base(base: &Path, module: &str) -> Option<PathBuf> {
    if module.is_empty() {
        return package_init(base).is_some().then(|| base.to_path_buf());
    }
    let package: PathBuf = base.join(module.split('.').collect::<PathBuf>());
    if package_init(&package).is_some() {
        return Some(package);
    }
    let file = package.with_extension("py");
    if file.is_file() {
        return Some(file);
    }
    // A stub-only module (compiled extensions, typed packages) still names
    // the definition the reader jumped to.
    let stub = package.with_extension("pyi");
    stub.is_file().then_some(stub)
}

fn resolution(resolved: &Path, external: bool, module: &str) -> PyImportResolution {
    let text = || Some(resolved.to_string_lossy().into_owned());
    // A package whose only entry point is __init__.pyi reports that file as
    // path (for display) while dir stays the lookup root.
    let stub_init = package_init(resolved)
        .filter(|init| init.extension().is_some_and(|e| e == "pyi"))
        .map(|init| init.to_string_lossy().into_owned());
    PyImportResolution {
        path: if resolved.is_file() {
            text()
        } else {
            stub_init
        },
        dir: if resolved.is_dir() { text() } else { None },
        external,
        module: module.to_string(),
    }
}

fn package_roots(file_path: &Path, workspace: &Path) -> Vec<PathBuf> {
    let mut roots = vec![workspace.to_path_buf()];
    let mut current = file_path.parent();
    while let Some(dir) = current {
        if dir.starts_with(workspace) && !roots.iter().any(|root| root == dir) {
            roots.push(dir.to_path_buf());
        }
        if dir == workspace || !dir.starts_with(workspace) {
            break;
        }
        current = dir.parent();
    }
    roots
}

/// site-packages of virtualenvs at the workspace root, found by listing
/// folders. Nothing inside the workspace is ever executed: a checked-out
/// repository can ship a crafted .venv/bin/python.
fn venv_site_packages(workspace: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for name in VENV_DIRS {
        let venv = workspace.join(name);
        if !venv.join("pyvenv.cfg").is_file() {
            continue;
        }
        let windows = venv.join("Lib").join("site-packages");
        if windows.is_dir() {
            found.push(windows);
            continue;
        }
        let Ok(entries) = fs::read_dir(venv.join("lib")) else {
            continue;
        };
        let mut versions: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("python"))
            .map(|entry| entry.path().join("site-packages"))
            .filter(|path| path.is_dir())
            .collect();
        versions.sort();
        found.extend(versions);
    }
    found
}

/// sys.path of the first usable interpreter. Each interpreter is asked once
/// per run; a failed probe is remembered so it is not retried on every jump.
fn python_sys_path() -> Vec<PathBuf> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Option<Vec<PathBuf>>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut probed = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for python in python_candidates(std::env::var_os("PATH").as_deref()) {
        let paths = probed
            .entry(python)
            .or_insert_with_key(|python| probe_sys_path(python, PROBE_TIMEOUT));
        if let Some(paths) = paths {
            return paths.clone();
        }
    }
    Vec::new()
}

/// Interpreters to ask, best first: PATH entries (absolute folders only), then
/// the usual install locations, because an app opened from Finder only gets
/// launchd's minimal PATH. macOS's /usr/bin/python3 is skipped: without the
/// developer tools it is a stub that opens an install dialog, so the tools'
/// own python3 is tried directly instead.
fn python_candidates(path_var: Option<&OsStr>) -> Vec<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["python3.exe", "python.exe"]
    } else {
        &["python3", "python"]
    };
    let dirs: Vec<PathBuf> = path_var
        .map(|value| {
            std::env::split_paths(value)
                .filter(|dir| dir.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    let mut candidates: Vec<PathBuf> = names
        .iter()
        .flat_map(|name| dirs.iter().map(move |dir| dir.join(name)))
        .collect();
    if cfg!(target_os = "macos") {
        candidates.retain(|candidate| candidate != Path::new("/usr/bin/python3"));
        candidates.extend(
            [
                "/opt/homebrew/bin/python3",
                "/usr/local/bin/python3",
                "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
                "/Library/Developer/CommandLineTools/usr/bin/python3",
                "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
            ]
            .map(PathBuf::from),
        );
    }
    let mut seen = HashSet::new();
    candidates.retain(|candidate| candidate.is_file() && seen.insert(candidate.clone()));
    candidates
}

/// Runs one interpreter with a deadline. It starts in "/" because python -c
/// puts the working directory on sys.path.
fn probe_sys_path(python: &Path, timeout: Duration) -> Option<Vec<PathBuf>> {
    let script = "import sys, json; print(json.dumps([p for p in sys.path if p]))";
    let mut child = Command::new(python)
        .args(["-c", script])
        .current_dir("/")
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
    let entries: Vec<String> = serde_json::from_str(text.trim()).ok()?;
    Some(entries.into_iter().map(PathBuf::from).collect())
}

pub(super) fn resolve_py_import_sync(
    workspace_path: &str,
    file_path: &str,
    module: &str,
    level: u32,
) -> Result<PyImportResolution, String> {
    let workspace = PathBuf::from(workspace_path);
    let file = PathBuf::from(file_path);
    if !valid_module(module) {
        return Err("导入路径无效".into());
    }
    if level > 0 {
        let mut base = file.parent().ok_or("无法定位当前文件目录")?.to_path_buf();
        for _ in 1..level {
            base = base.parent().ok_or("相对导入超出目录范围")?.to_path_buf();
        }
        return Ok(match resolve_from_base(&base, module) {
            Some(resolved) => resolution(&resolved, false, module),
            None => PyImportResolution {
                path: None,
                dir: None,
                external: false,
                module: module.to_string(),
            },
        });
    }
    for root in package_roots(&file, &workspace) {
        if let Some(resolved) = resolve_from_base(&root, module) {
            return Ok(resolution(&resolved, false, module));
        }
    }
    // The project's own virtualenv first, then the interpreter's stdlib and
    // site-packages; the interpreter is only asked when the venv has no match.
    for root in venv_site_packages(&workspace) {
        if let Some(resolved) = resolve_from_base(&root, module) {
            return Ok(resolution(&resolved, true, module));
        }
    }
    for root in python_sys_path() {
        if let Some(resolved) = resolve_from_base(&root, module) {
            return Ok(resolution(&resolved, true, module));
        }
    }
    Ok(PyImportResolution {
        path: None,
        dir: None,
        external: true,
        module: module.to_string(),
    })
}

/// Top-level declarations named name in the module at path (a .py file or a
/// package folder, whose __init__.py comes first), following re-exports to
/// the real definition. With an owner: members of that class, following its
/// bases nearest first.
pub(super) fn find_py_symbols_sync(
    path: &str,
    name: &str,
    owner: Option<&str>,
) -> Result<Vec<PySymbolHit>, String> {
    let root = PathBuf::from(path);
    if !root.exists() {
        return Err("Python 模块不存在".into());
    }
    // An empty name would match every declaration of the module.
    let owner = owner.map(str::trim).filter(|owner| !owner.is_empty());
    if name.trim().is_empty() {
        return Ok(Vec::new());
    }
    let module_file = if root.is_file() {
        // Python modules only: this is not a grep over arbitrary files.
        if !is_python_source(&root) {
            return Ok(Vec::new());
        }
        Some(root.clone())
    } else {
        package_init(&root)
    };
    let mut resolver = Resolver::new(None);
    let wanted = owner.unwrap_or(name);
    let mut found = module_file
        .map(|file| resolver.top_level(&file, wanted, 0))
        .unwrap_or_default();
    if found.is_empty() && root.is_dir() {
        // Namespace packages and plain folders: the other modules' own
        // top-level declarations, as before re-exports were followed.
        for file in sibling_modules(&root) {
            if let Some(scan) = cached_scan(&file) {
                found.extend(
                    scan.decls
                        .iter()
                        .filter(|decl| decl.owner.is_none() && decl.name == wanted)
                        .map(|decl| (file.clone(), decl.clone())),
                );
            }
            if found.len() >= MAX_HITS {
                break;
            }
        }
    }
    if owner.is_some() {
        let classes: Vec<(PathBuf, PyDecl)> = found
            .into_iter()
            .filter(|(_, decl)| decl.kind == PyDeclKind::Class)
            .collect();
        found = Vec::new();
        for (file, class) in classes {
            found.extend(resolver.members(&file, &class, name, 0));
        }
    }
    Ok(to_hits(found))
}

fn sibling_modules(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    is_python_source(path)
                        && !matches!(
                            path.file_name().and_then(|n| n.to_str()),
                            Some("__init__.py" | "__init__.pyi")
                        )
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// Hits in lookup order, without duplicates, capped at MAX_HITS.
fn to_hits(found: Vec<(PathBuf, PyDecl)>) -> Vec<PySymbolHit> {
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    for (path, decl) in found {
        if !seen.insert((path.clone(), decl.line, decl.column)) {
            continue;
        }
        hits.push(PySymbolHit {
            name: decl.name.clone(),
            path: path.to_string_lossy().into_owned(),
            line: decl.line,
            column: decl.column,
            preview: decl.preview,
            kind: decl.kind.as_str().to_string(),
            owner: decl.owner,
            signature: (!decl.signature.is_empty()).then_some(decl.signature),
            type_expr: decl.type_expr,
            doc: decl.doc,
            decorators: decl.decorators,
            bases: decl.bases,
            type_params: decl.type_params,
            init_expr: decl.init_expr,
        });
        if hits.len() >= MAX_HITS {
            break;
        }
    }
    hits
}

/// One lookup: follows imports with an optional workspace for absolute
/// module resolution and remembers visited (file, name) pairs so import
/// cycles end early.
struct Resolver {
    workspace: Option<PathBuf>,
    visited: HashSet<(PathBuf, String)>,
}

impl Resolver {
    fn new(workspace: Option<PathBuf>) -> Self {
        Resolver {
            workspace,
            visited: HashSet::new(),
        }
    }

    /// Folder or .py file of a module imported from from_file. Absolute
    /// imports try the folder above from_file's outermost package first (an
    /// installed package importing itself), then the workspace roots, its
    /// virtualenv and the interpreter's sys.path.
    fn resolve_module(&self, from_file: &Path, module: &str, level: u32) -> Option<PathBuf> {
        if !valid_module(module) {
            return None;
        }
        if level > 0 {
            let mut base = from_file.parent()?.to_path_buf();
            for _ in 1..level {
                base = base.parent()?.to_path_buf();
            }
            return resolve_from_base(&base, module);
        }
        if module.is_empty() {
            return None;
        }
        let mut roots = Vec::new();
        let mut dir = from_file.parent();
        while let Some(current) = dir.filter(|current| is_package_dir(current)) {
            dir = current.parent();
        }
        roots.extend(dir.map(Path::to_path_buf));
        roots.extend(from_file.parent().map(Path::to_path_buf));
        if let Some(workspace) = &self.workspace {
            roots.extend(package_roots(from_file, workspace));
            roots.extend(venv_site_packages(workspace));
        }
        let found = roots
            .iter()
            .find_map(|root| resolve_from_base(root, module));
        // The interpreter is only asked when nothing nearer matches.
        found.or_else(|| {
            python_sys_path()
                .iter()
                .find_map(|root| resolve_from_base(root, module))
        })
    }

    /// Top-level declarations named name in one module file. An alias
    /// (X = sub.X) is replaced by the definition it names; when the module
    /// only has variables (or nothing) named name, its imports are followed:
    /// from .sub import X [as name], and star imports whose __all__ (or
    /// public names) include it.
    fn top_level(&mut self, file: &Path, name: &str, depth: u32) -> Vec<(PathBuf, PyDecl)> {
        // The visited set is a recursion stack: a lookup that already
        // finished may be needed again, e.g. when both sides of a diamond
        // resolve the same base class.
        let key = (file.to_path_buf(), name.to_string());
        if !self.visited.insert(key.clone()) {
            return Vec::new();
        }
        let found = self.top_level_inner(file, name, depth);
        self.visited.remove(&key);
        found
    }

    fn top_level_inner(&mut self, file: &Path, name: &str, depth: u32) -> Vec<(PathBuf, PyDecl)> {
        let Some(scan) = cached_scan(file) else {
            return Vec::new();
        };
        let mut found = Vec::new();
        for decl in scan
            .decls
            .iter()
            .filter(|decl| decl.owner.is_none() && decl.name == name)
        {
            if let (PyDeclKind::Variable, Some(target), true) =
                (decl.kind, decl.value_ref.as_deref(), depth < FOLLOW_DEPTH)
            {
                let followed = self.dotted_target(file, &scan, target, depth + 1);
                if !followed.is_empty() {
                    found.extend(followed);
                    continue;
                }
            }
            found.push((file.to_path_buf(), decl.clone()));
        }
        let only_variables = found
            .iter()
            .all(|(_, decl)| decl.kind == PyDeclKind::Variable);
        if !only_variables || depth >= FOLLOW_DEPTH {
            return found;
        }
        for import in &scan.imports {
            let followed = match import {
                PyImport::From {
                    module,
                    level,
                    name: original,
                    ..
                } if import.bound_name() == Some(name) => self
                    .resolve_module(file, module, *level)
                    .and_then(|target| module_source(&target))
                    .map(|target| self.top_level(&target, original, depth + 1))
                    .unwrap_or_default(),
                PyImport::Star { module, level, .. } => {
                    let Some(target) = self
                        .resolve_module(file, module, *level)
                        .and_then(|target| module_source(&target))
                    else {
                        continue;
                    };
                    let exported = match cached_scan(&target).and_then(|scan| scan.all.clone()) {
                        Some(all) => all.iter().any(|item| item == name),
                        None => !name.starts_with('_'),
                    };
                    if !exported {
                        continue;
                    }
                    self.top_level(&target, name, depth + 1)
                }
                _ => continue,
            };
            if !followed.is_empty() {
                // The imported definition is what the name usually means;
                // same-module variables (try/except fallbacks) come after.
                let mut followed = followed;
                followed.extend(found);
                return followed;
            }
        }
        found
    }

    /// Declarations a dotted reference names inside file: X (same module or
    /// imported), mod.X or pkg.sub.X through an imported module.
    fn dotted_target(
        &mut self,
        file: &Path,
        scan: &PyFileScan,
        target: &str,
        depth: u32,
    ) -> Vec<(PathBuf, PyDecl)> {
        let segments: Vec<&str> = target.split('.').collect();
        if segments.len() == 1 {
            // A single name is resolved in this module first: same-file
            // classes, aliases and `from .x import Base` re-exports all go
            // through top_level, which follows imports and value aliases.
            return self.top_level(file, target, depth);
        }
        let [first, middle @ .., last] = segments.as_slice() else {
            return self.top_level(file, target, depth);
        };
        let Some((module, level)) = module_binding(scan, first) else {
            return Vec::new();
        };
        let mut full = module;
        for segment in middle {
            if !full.is_empty() {
                full.push('.');
            }
            full.push_str(segment);
        }
        match self
            .resolve_module(file, &full, level)
            .and_then(|resolved| module_source(&resolved))
        {
            Some(source) => self.top_level(&source, last, depth),
            None => Vec::new(),
        }
    }

    /// Members named name of class (declared in file), following the C3
    /// linearization of its bases so diamond hierarchies pick the same
    /// override Python does. The nearest class that has the member wins.
    fn members(
        &mut self,
        file: &Path,
        class: &PyDecl,
        name: &str,
        depth: u32,
    ) -> Vec<(PathBuf, PyDecl)> {
        let key = format!("\u{0}{}.{}:{}", class.name, name, class.line);
        if !self.visited.insert((file.to_path_buf(), key)) {
            return Vec::new();
        }
        for (class_file, class) in self.linearize(file, class, depth) {
            let Some(scan) = cached_scan(&class_file) else {
                continue;
            };
            let own: Vec<(PathBuf, PyDecl)> = scan
                .decls
                .iter()
                .filter(|decl| {
                    decl.owner.as_deref() == Some(class.name.as_str()) && decl.name == name
                })
                .map(|decl| (class_file.clone(), decl.clone()))
                .collect();
            if !own.is_empty() {
                return own;
            }
        }
        Vec::new()
    }

    /// C3 linearization of a class and its resolvable bases. Inconsistent or
    /// cyclic hierarchies fall back to the remaining bases in source order.
    fn linearize(&mut self, file: &Path, class: &PyDecl, depth: u32) -> Vec<(PathBuf, PyDecl)> {
        let mut out = vec![(file.to_path_buf(), class.clone())];
        if depth >= FOLLOW_DEPTH {
            return out;
        }
        let Some(scan) = cached_scan(file) else {
            return out;
        };
        let mut bases: Vec<(PathBuf, PyDecl)> = Vec::new();
        for raw in &class.bases {
            // Generic[T] and Base[int] name the class before the subscript.
            let base = raw.split('[').next().unwrap_or(raw).trim();
            if base.is_empty() || !valid_module(base) {
                continue;
            }
            let classes = self.dotted_target(file, &scan, base, 0);
            let Some((base_file, base_class)) = classes
                .into_iter()
                .find(|(_, decl)| decl.kind == PyDeclKind::Class)
            else {
                continue;
            };
            if decl_key(&base_file, &base_class) == decl_key(file, class) {
                continue;
            }
            bases.push((base_file, base_class));
        }
        if bases.is_empty() {
            return out;
        }
        let mut seqs: Vec<VecDeque<(PathBuf, PyDecl)>> = Vec::new();
        for (base_file, base_class) in &bases {
            seqs.push(self.linearize(base_file, base_class, depth + 1).into());
        }
        seqs.push(bases.iter().cloned().collect());
        while seqs.iter().any(|seq| !seq.is_empty()) {
            let mut picked = None;
            for (index, seq) in seqs.iter().enumerate() {
                let Some(head) = seq.front() else { continue };
                let key = decl_key(&head.0, &head.1);
                let in_tail = seqs.iter().enumerate().any(|(other_index, other)| {
                    other_index != index
                        && other
                            .iter()
                            .skip(1)
                            .any(|(path, decl)| decl_key(path, decl) == key)
                });
                if !in_tail {
                    picked = Some(index);
                    break;
                }
            }
            match picked {
                Some(index) => {
                    if let Some(item) = seqs[index].pop_front() {
                        out.push(item);
                    }
                }
                None => {
                    for seq in seqs.iter_mut() {
                        while let Some(item) = seq.pop_front() {
                            out.push(item);
                        }
                    }
                    break;
                }
            }
        }
        let mut seen = HashSet::new();
        out.retain(|(path, decl)| seen.insert(decl_key(path, decl)));
        out
    }
}

fn decl_key(file: &Path, decl: &PyDecl) -> (PathBuf, u32, String) {
    (file.to_path_buf(), decl.line, decl.name.clone())
}

/// The module a name is bound to by an import of scan, as (dotted module,
/// relative level): import a.b binds a, import a.b as c binds c to a.b,
/// from pkg import sub binds sub to pkg.sub (when sub is a module).
fn module_binding(scan: &PyFileScan, name: &str) -> Option<(String, u32)> {
    scan.imports.iter().rev().find_map(|import| {
        if import.bound_name() != Some(name) {
            return None;
        }
        match import {
            PyImport::Module { module, alias, .. } => Some(match alias {
                Some(_) => (module.clone(), 0),
                None => (name.to_string(), 0),
            }),
            PyImport::From {
                module,
                level,
                name: original,
                ..
            } => Some((
                if module.is_empty() {
                    original.clone()
                } else {
                    format!("{module}.{original}")
                },
                *level,
            )),
            PyImport::Star { .. } => None,
        }
    })
}

/// Source file of a resolved module: the .py file, or a package's
/// __init__.py / __init__.pyi.
fn module_source(resolved: &Path) -> Option<PathBuf> {
    if resolved.is_file() {
        return Some(resolved.to_path_buf());
    }
    package_init(resolved)
}

struct CachedScan {
    modified: Option<SystemTime>,
    len: u64,
    scan: Arc<PyFileScan>,
}

/// Hover and jumps ask for the same modules repeatedly, so scans are cached
/// per path and reused while the file's modification time and size are
/// unchanged.
fn cached_scan(path: &Path) -> Option<Arc<PyFileScan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedScan>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !is_python_source(path) {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let modified = metadata.modified().ok();
    let lock = || {
        cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    if let Some(cached) = lock().get(path) {
        if cached.modified == modified && cached.len == metadata.len() {
            return Some(Arc::clone(&cached.scan));
        }
    }
    // Scan without holding the lock so parallel lookups do not queue up.
    let scan = Arc::new(decl::scan_py_source(&read_source(path)?));
    let mut cache = lock();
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

/// What a top-level name means inside file_path as saved on disk: its own
/// definition, the module an import binds it to, or the definition an
/// imported name comes from. Unknown names resolve to nothing.
pub(super) fn resolve_py_name_sync(workspace_path: &str, file_path: &str, name: &str) -> PyNameResolution {
    let mut result = PyNameResolution {
        module: None,
        symbols: Vec::new(),
    };
    let file = PathBuf::from(file_path);
    let identifier = !name.is_empty() && !name.contains('.') && valid_module(name);
    let Some(scan) = identifier.then(|| cached_scan(&file)).flatten() else {
        return result;
    };
    let mut resolver = Resolver::new(Some(PathBuf::from(workspace_path)));
    // A def or class in the file is what the reader sees; a variable may be
    // the fallback of try: import x / except: x = None, so the import wins.
    let defined = scan
        .decls
        .iter()
        .any(|decl| decl.owner.is_none() && decl.name == name && decl.kind != PyDeclKind::Variable);
    let import = scan
        .imports
        .iter()
        .rev()
        .find(|import| import.bound_name() == Some(name));
    match import {
        Some(PyImport::Module { module, alias, .. }) if !defined => {
            let module = if alias.is_some() {
                module.as_str()
            } else {
                name
            };
            result.module = resolve_py_import_sync(workspace_path, file_path, module, 0).ok();
        }
        Some(PyImport::From {
            module,
            level,
            name: original,
            ..
        }) if !defined => {
            // Python looks for the attribute in the package first and only
            // then for a submodule of that name.
            let source = resolver
                .resolve_module(&file, module, *level)
                .and_then(|resolved| module_source(&resolved));
            if let Some(source) = source {
                result.symbols = to_hits(resolver.top_level(&source, original, 1));
            }
            if result.symbols.is_empty() {
                let full = if module.is_empty() {
                    original.clone()
                } else {
                    format!("{module}.{original}")
                };
                result.module = resolve_py_import_sync(workspace_path, file_path, &full, *level)
                    .ok()
                    .filter(|module| module.path.is_some() || module.dir.is_some());
            }
        }
        _ => result.symbols = to_hits(resolver.top_level(&file, name, 0)),
    }
    result
}

fn is_python_source(path: &Path) -> bool {
    matches!(path.extension().and_then(|ext| ext.to_str()), Some("py" | "pyi"))
}

/// A package's __init__ file: source first, then a stub when the package is
/// shipped as interfaces only.
fn package_init(dir: &Path) -> Option<PathBuf> {
    let source = dir.join("__init__.py");
    if source.is_file() {
        return Some(source);
    }
    let stub = dir.join("__init__.pyi");
    stub.is_file().then_some(stub)
}

fn is_package_dir(dir: &Path) -> bool {
    package_init(dir).is_some()
}

/// Sources in a legacy encoding are decoded lossily so their (ASCII)
/// declarations are still found; oversized files are skipped.
fn read_source(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    Some(
        String::from_utf8(bytes)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lume-py-nav-{label}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_relative_module_file() {
        let root = temp_dir("relative");
        fs::create_dir_all(root.join("pkg")).unwrap();
        fs::write(root.join("pkg/__init__.py"), "").unwrap();
        fs::write(root.join("pkg/mod.py"), "def helper():\n    pass\n").unwrap();
        fs::write(root.join("pkg/main.py"), "from .mod import helper\n").unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("pkg/main.py").to_string_lossy(),
            "mod",
            1,
        )
        .unwrap();
        assert!(!result.external);
        assert_eq!(
            result.path.as_deref().map(Path::new),
            Some(root.join("pkg/mod.py").as_path())
        );
    }

    #[test]
    fn resolves_absolute_package_dir() {
        let root = temp_dir("absolute");
        fs::create_dir_all(root.join("app/models")).unwrap();
        fs::write(root.join("app/__init__.py"), "").unwrap();
        fs::write(
            root.join("app/models/__init__.py"),
            "class User:\n    pass\n",
        )
        .unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("app/main.py").to_string_lossy(),
            "app.models",
            0,
        )
        .unwrap();
        assert_eq!(
            result.dir.as_deref().map(Path::new),
            Some(root.join("app/models").as_path())
        );
    }

    #[test]
    fn finds_python_symbols() {
        let root = temp_dir("symbols");
        let file = root.join("mod.py");
        fs::write(&file, "def helper():\n    pass\nclass Thing:\n    pass\n").unwrap();
        let hits = find_py_symbols_sync(&file.to_string_lossy(), "helper", None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, "function");
        let classes = find_py_symbols_sync(&file.to_string_lossy(), "Thing", None).unwrap();
        assert_eq!(classes[0].kind, "class");
    }

    #[test]
    fn rejects_module_names_with_empty_segments() {
        let root = temp_dir("segments");
        let file = root.join("main.py").to_string_lossy().into_owned();
        let workspace = root.to_string_lossy().into_owned();
        // ".etc" used to become the absolute path /etc once joined onto a root.
        for module in [".etc", "a..b", "pkg."] {
            assert!(resolve_py_import_sync(&workspace, &file, module, 0).is_err());
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prefers_a_package_over_a_module_with_the_same_name() {
        let root = temp_dir("precedence");
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app/__init__.py"), "def run():\n    pass\n").unwrap();
        fs::write(root.join("app.py"), "def run():\n    pass\n").unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("main.py").to_string_lossy(),
            "app",
            0,
        )
        .unwrap();
        assert_eq!(result.path, None);
        assert_eq!(
            result.dir.as_deref().map(Path::new),
            Some(root.join("app").as_path())
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_third_party_imports_from_a_workspace_virtualenv() {
        let root = temp_dir("venv");
        let site = root.join(".venv/lib/python3.12/site-packages");
        fs::create_dir_all(site.join("requests")).unwrap();
        fs::write(root.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        fs::write(site.join("requests/__init__.py"), "def get():\n    pass\n").unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("main.py").to_string_lossy(),
            "requests",
            0,
        )
        .unwrap();
        assert!(result.external);
        assert_eq!(
            result.dir.as_deref().map(Path::new),
            Some(site.join("requests").as_path())
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_and_finds_python_stub_modules() {
        let root = temp_dir("stubs");
        fs::create_dir_all(root.join("pkg")).unwrap();
        fs::write(
            root.join("pkg/__init__.pyi"),
            "class StubThing:\n    pass\n",
        )
        .unwrap();
        fs::write(
            root.join("pkg/stub_only.pyi"),
            "def stub_fn(value: int) -> str: ...\n",
        )
        .unwrap();
        fs::write(root.join("pkg/helper.py"), "def helper():\n    pass\n").unwrap();
        fs::write(root.join("pkg/helper.pyi"), "def helper() -> None: ...\n").unwrap();
        fs::write(root.join("main.py"), "import pkg.stub_only\n").unwrap();
        let workspace = root.to_string_lossy().into_owned();
        let main = root.join("main.py").to_string_lossy().into_owned();

        let stub = resolve_py_import_sync(&workspace, &main, "pkg.stub_only", 0).unwrap();
        assert_eq!(
            stub.path.as_deref().map(Path::new),
            Some(root.join("pkg/stub_only.pyi").as_path())
        );
        // A source file still wins over a sibling stub for navigation.
        let helper = resolve_py_import_sync(&workspace, &main, "pkg.helper", 0).unwrap();
        assert_eq!(
            helper.path.as_deref().map(Path::new),
            Some(root.join("pkg/helper.py").as_path())
        );
        // A package shipped only as __init__.pyi resolves as a package and
        // reports its stub entry file for display.
        let package = resolve_py_import_sync(&workspace, &main, "pkg", 0).unwrap();
        assert_eq!(
            package.dir.as_deref().map(Path::new),
            Some(root.join("pkg").as_path())
        );
        assert_eq!(
            package.path.as_deref().map(Path::new),
            Some(root.join("pkg/__init__.pyi").as_path())
        );
        let thing =
            find_py_symbols_sync(&root.join("pkg").to_string_lossy(), "StubThing", None)
                .unwrap();
        assert_eq!(thing.len(), 1);
        assert_eq!(thing[0].kind, "class");
        assert!(thing[0].path.ends_with("__init__.pyi"));
        let fn_hits = find_py_symbols_sync(
            &root.join("pkg/stub_only.pyi").to_string_lossy(),
            "stub_fn",
            None,
        )
        .unwrap();
        assert_eq!(fn_hits.len(), 1);
        assert!(fn_hits[0].signature.as_deref().is_some_and(|s| s.contains("stub_fn")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn interpreter_candidates_are_absolute_and_skip_the_macos_stub() {
        let root = temp_dir("candidates");
        let python = root.join(if cfg!(windows) { "python3.exe" } else { "python3" });
        fs::write(&python, "").unwrap();
        let path_var = std::env::join_paths([
            PathBuf::from("relative-bin"),
            root.clone(),
            PathBuf::from("/usr/bin"),
        ])
        .unwrap();
        let candidates = python_candidates(Some(&path_var));
        assert_eq!(candidates.first(), Some(&python));
        assert!(candidates.iter().all(|candidate| candidate.is_absolute()));
        if cfg!(target_os = "macos") {
            assert!(!candidates.contains(&PathBuf::from("/usr/bin/python3")));
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn probe_reads_sys_path_and_gives_up_on_a_hung_interpreter() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Instant;

        let root = temp_dir("probe");
        let script = |name: &str, body: &str| {
            let path = root.join(name);
            fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let working = script("python-ok", r#"echo '["/opt/site", "/opt/lib"]'"#);
        let failing = script("python-fail", "exit 3");
        let hung = script("python-hung", "sleep 10");

        assert_eq!(
            probe_sys_path(&working, Duration::from_secs(5)),
            Some(vec![PathBuf::from("/opt/site"), PathBuf::from("/opt/lib")])
        );
        assert_eq!(probe_sys_path(&failing, Duration::from_secs(5)), None);
        let started = Instant::now();
        assert_eq!(probe_sys_path(&hung, Duration::from_millis(300)), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn symbol_search_ignores_empty_names_and_non_python_files() {
        let root = temp_dir("guards");
        let module = root.join("mod.py");
        fs::write(&module, "def helper():\n    pass\nclass Thing:\n    pass\n").unwrap();
        let notes = root.join("notes.txt");
        fs::write(&notes, "def helper():\n").unwrap();
        assert!(find_py_symbols_sync(&module.to_string_lossy(), "", None)
            .unwrap()
            .is_empty());
        assert!(
            find_py_symbols_sync(&notes.to_string_lossy(), "helper", None)
                .unwrap()
                .is_empty()
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_symbols_in_sources_with_a_legacy_encoding() {
        let root = temp_dir("latin1");
        let file = root.join("legacy.py");
        fs::write(
            &file,
            b"# -*- coding: latin-1 -*-\n# caf\xe9\ndef helper():\n    pass\n",
        )
        .unwrap();
        let hits = find_py_symbols_sync(&file.to_string_lossy(), "helper", None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].line, hits[0].column), (3, 5));
        let _ = fs::remove_dir_all(&root);
    }

    fn write_tree(root: &Path, files: &[(&str, &str)]) {
        for (path, text) in files {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    fn sample_package(label: &str) -> PathBuf {
        let root = temp_dir(label);
        write_tree(
            &root,
            &[
                (
                    "pkg/__init__.py",
                    "from .models import User as Account\nfrom .util import *\nfrom . import sub\nHelper = sub.Helper\n__all__ = ['Account', 'public']\n",
                ),
                ("pkg/util.py", "__all__ = ['public']\ndef public():\n    pass\ndef _private():\n    pass\n"),
                ("pkg/sub.py", "class Helper:\n    \"\"\"Helps.\"\"\"\n"),
                (
                    "pkg/base.py",
                    "class Base:\n    retries: int = 3\n    def save(self, force: bool = False) -> bool:\n        \"\"\"Persist it.\"\"\"\n",
                ),
                ("pkg/mixins.py", "class Mixin:\n    def mix(self):\n        pass\n"),
                (
                    "pkg/models.py",
                    "from dataclasses import dataclass\nfrom .base import Base\nimport pkg.mixins as mx\n\n@dataclass\nclass User(Base, mx.Mixin):\n    id: int\n    def __init__(self, client: Client):\n        self.client = client\n    @property\n    def label(self) -> str:\n        return ''\n    def save(self):\n        pass\n",
                ),
                (
                    "main.py",
                    "import pkg\nimport pkg.models as m\nfrom pkg import sub, Account\nfrom pkg.models import User\ntry:\n    import json\nexcept ImportError:\n    json = None\ndef local():\n    pass\n",
                ),
            ],
        );
        root
    }

    fn one(hits: &[PySymbolHit]) -> &PySymbolHit {
        assert_eq!(
            hits.len(),
            1,
            "{:?}",
            hits.iter()
                .map(|hit| (&hit.path, hit.line))
                .collect::<Vec<_>>()
        );
        &hits[0]
    }

    #[test]
    fn py_find_symbols_follows_package_reexports() {
        let root = sample_package("reexports");
        let pkg = root.join("pkg").to_string_lossy().into_owned();
        let account = find_py_symbols_sync(&pkg, "Account", None).unwrap();
        let account = one(&account);
        assert!(account.path.ends_with("models.py"));
        assert_eq!((account.kind.as_str(), account.line), ("class", 6));
        assert_eq!(account.decorators, ["dataclass"]);
        assert_eq!(account.bases, ["Base", "mx.Mixin"]);
        assert!(one(&find_py_symbols_sync(&pkg, "public", None).unwrap())
            .path
            .ends_with("util.py"));
        let helper = find_py_symbols_sync(&pkg, "Helper", None).unwrap();
        assert_eq!(one(&helper).doc.as_deref(), Some("Helps."));
        // Methods are members, not top-level names.
        let init = root.join("pkg/models.py").to_string_lossy().into_owned();
        assert!(find_py_symbols_sync(&init, "save", None)
            .unwrap()
            .is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn py_find_symbols_with_owner_follows_bases_across_modules() {
        let root = sample_package("members");
        let models = root.join("pkg/models.py").to_string_lossy().into_owned();
        let pkg = root.join("pkg").to_string_lossy().into_owned();
        let member = |path: &str, owner: &str, name: &str| {
            find_py_symbols_sync(path, name, Some(owner)).unwrap()
        };
        // The override in User wins over Base.save.
        assert!(one(&member(&models, "User", "save"))
            .path
            .ends_with("models.py"));
        let retries = member(&models, "User", "retries");
        let retries = one(&retries);
        assert!(retries.path.ends_with("base.py"));
        assert_eq!(
            (retries.kind.as_str(), retries.type_expr.as_deref()),
            ("attribute", Some("int"))
        );
        assert_eq!(retries.owner.as_deref(), Some("Base"));
        assert!(one(&member(&models, "User", "mix"))
            .path
            .ends_with("mixins.py"));
        let client = member(&pkg, "Account", "client");
        assert_eq!(one(&client).type_expr.as_deref(), Some("Client"));
        let label = member(&models, "User", "label");
        assert_eq!(one(&label).kind, "property");
        let id = member(&models, "User", "id");
        assert_eq!(one(&id).signature.as_deref(), Some("id: int"));
        assert!(member(&models, "User", "missing").is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn py_find_symbols_uses_c3_mro_across_modules() {
        let root = temp_dir("c3");
        write_tree(
            &root,
            &[
                ("pkg/__init__.py", ""),
                (
                    "pkg/root.py",
                    "class Root:\n    def shared(self):\n        pass\n    def root_only(self):\n        pass\n",
                ),
                (
                    "pkg/left.py",
                    "from .root import Root\nclass Left(Root):\n    def left_only(self):\n        pass\n",
                ),
                (
                    "pkg/right.py",
                    "from .root import Root\nclass Right(Root):\n    def shared(self):\n        pass\n",
                ),
                (
                    "pkg/diamond.py",
                    "from .left import Left\nfrom .right import Right\nclass Diamond(Left, Right):\n    pass\n",
                ),
            ],
        );
        let diamond = root.join("pkg/diamond.py").to_string_lossy().into_owned();
        let member = |name: &str| find_py_symbols_sync(&diamond, name, Some("Diamond")).unwrap();
        // C3 order is Diamond, Left, Right, Root: Right overrides Root.shared.
        let shared = member("shared");
        let shared = one(&shared);
        assert!(Path::new(&shared.path).ends_with("pkg/right.py"));
        assert_eq!((shared.owner.as_deref(), shared.line), (Some("Right"), 3));
        let root_only = member("root_only");
        let root_only = one(&root_only);
        assert!(Path::new(&root_only.path).ends_with("pkg/root.py"));
        assert_eq!((root_only.owner.as_deref(), root_only.line), (Some("Root"), 4));
        let left_only = member("left_only");
        assert!(Path::new(&one(&left_only).path).ends_with("pkg/left.py"));
        assert!(member("missing").is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn py_resolve_name_reports_modules_and_definitions() {
        let root = sample_package("names");
        let workspace = root.to_string_lossy().into_owned();
        let main = root.join("main.py").to_string_lossy().into_owned();
        let resolve = |name: &str| resolve_py_name_sync(&workspace, &main, name);
        let pkg = resolve("pkg");
        assert_eq!(
            pkg.module.as_ref().and_then(|m| m.dir.clone()),
            Some(root.join("pkg").to_string_lossy().into_owned())
        );
        assert!(pkg.symbols.is_empty());
        let alias = resolve("m");
        assert!(alias
            .module
            .and_then(|m| m.path)
            .unwrap()
            .ends_with("models.py"));
        let sub = resolve("sub");
        assert!(sub.module.and_then(|m| m.path).unwrap().ends_with("sub.py"));
        assert!(sub.symbols.is_empty());
        let account = resolve("Account");
        assert!(account.module.is_none());
        assert!(one(&account.symbols).path.ends_with("models.py"));
        assert_eq!(one(&resolve("User").symbols).line, 6);
        assert_eq!(one(&resolve("local").symbols).kind, "function");
        assert!(resolve("json").symbols.is_empty());
        let missing = resolve("missing");
        assert!(missing.module.is_none() && missing.symbols.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn py_scan_cache_notices_edits() {
        let root = temp_dir("cache");
        let file = root.join("mod.py");
        fs::write(&file, "def old():\n    pass\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        assert_eq!(find_py_symbols_sync(&path, "old", None).unwrap().len(), 1);
        fs::write(&file, "def renamed():\n    pass\n").unwrap();
        assert!(find_py_symbols_sync(&path, "old", None).unwrap().is_empty());
        assert_eq!(
            find_py_symbols_sync(&path, "renamed", None).unwrap().len(),
            1
        );
        let _ = fs::remove_dir_all(&root);
    }

    /// Sanity run over the real interpreter's standard library: every
    /// module scans without panicking, and well-known names resolve.
    #[test]
    fn py_stdlib_sanity() {
        use std::time::Instant;
        let Some(stdlib) = python_sys_path().into_iter().find(|dir| {
            dir.join("json/__init__.py").is_file() && dir.join("dataclasses.py").is_file()
        }) else {
            eprintln!("py_stdlib_sanity: no interpreter found, skipped");
            return;
        };
        let started = Instant::now();
        let (mut files, mut decls, mut bytes) = (0, 0, 0);
        let mut pending = vec![(stdlib.clone(), 0)];
        while let Some((dir, depth)) = pending.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.filter_map(Result::ok) {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if path.is_dir() && depth < 2 && name != "site-packages" && !name.starts_with('.') {
                    pending.push((path, depth + 1));
                } else if is_python_source(&path) {
                    if let Some(text) = read_source(&path) {
                        bytes += text.len();
                        decls += decl::scan_py_source(&text).decls.len();
                        files += 1;
                    }
                }
            }
        }
        eprintln!(
            "py_stdlib_sanity: {files} files, {} KB, {decls} declarations in {:?} ({})",
            bytes / 1024,
            started.elapsed(),
            stdlib.display()
        );
        assert!(files > 100);
        let path = |relative: &str| stdlib.join(relative).to_string_lossy().into_owned();
        let decode_error = find_py_symbols_sync(&path("json"), "JSONDecodeError", None).unwrap();
        assert!(
            decode_error[0].path.ends_with("decoder.py"),
            "{}",
            decode_error[0].path
        );
        assert_eq!(decode_error[0].kind, "class");
        let request =
            find_py_symbols_sync(&path("http/client.py"), "request", Some("HTTPConnection"))
                .unwrap();
        assert_eq!(request[0].kind, "method");
        assert!(request[0]
            .signature
            .as_deref()
            .unwrap()
            .starts_with("def request(self, method, url"));
        let dataclass = find_py_symbols_sync(&path("dataclasses.py"), "dataclass", None).unwrap();
        assert_eq!(dataclass[0].kind, "function");
        assert!(dataclass[0].doc.is_some());
        let ordered = find_py_symbols_sync(&path("collections"), "OrderedDict", None).unwrap();
        assert!(ordered.iter().any(|hit| hit.kind == "class"));
        // HTTPSConnection inherits request from HTTPConnection.
        let inherited =
            find_py_symbols_sync(&path("http/client.py"), "request", Some("HTTPSConnection"))
                .unwrap();
        assert_eq!(inherited[0].owner.as_deref(), Some("HTTPConnection"));
    }
}
