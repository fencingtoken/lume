//! Workspace package index: which directories hold Go packages, their
//! import paths, what they import, and a few declaration facts used to
//! narrow cross-package scans (method names, embedding).
//!
//! Built lazily from a declarations-only parse of every workspace .go file,
//! then kept current per directory from file watcher events. Skips what the
//! go command skips: vendor, testdata and dirs starting with "." or "_".

use crate::lang::go::build::{current_goos_goarch, matches_platform};
use crate::lang::go::modules::ResolveContext;
use crate::lang::go::syntax::{self, Decl, ExprKind, ParseOptions, Spec};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

fn platform() -> (&'static str, &'static str) {
    static PLATFORM: OnceLock<(String, String)> = OnceLock::new();
    let (os, arch) = PLATFORM.get_or_init(current_goos_goarch);
    (os.as_str(), arch.as_str())
}

/// Directory walk bound; huge monorepos are indexed up to here.
const MAX_DIRS: usize = 50_000;

#[derive(Clone, Debug, Default)]
pub struct PkgEntry {
    pub dir: PathBuf,
    pub import_path: String,
    pub files: Vec<PathBuf>,
    /// Imports of every file, _test files included.
    pub imports: HashSet<String>,
    /// Names of declared methods and interface methods.
    pub methods: HashSet<String>,
    /// Some interface type embeds another type.
    pub iface_embeds: bool,
    /// Some struct type has an embedded field.
    pub struct_embeds: bool,
}

impl PkgEntry {
    /// Could declare a type with every one of these methods (subtype).
    pub fn may_have_all(&self, names: &[String]) -> bool {
        names.iter().all(|n| self.methods.contains(n))
            || ((self.struct_embeds || self.iface_embeds)
                && names.iter().any(|n| self.methods.contains(n)))
    }
    /// Could declare an interface made of some of these methods (supertype).
    pub fn may_have_some(&self, names: &[String]) -> bool {
        self.iface_embeds || names.iter().any(|n| self.methods.contains(n))
    }
}

#[derive(Default)]
pub struct WorkspaceIndex {
    root: PathBuf,
    built: bool,
    pub dirs: BTreeMap<PathBuf, PkgEntry>,
    dirty: HashSet<PathBuf>,
    modules: HashMap<PathBuf, Option<(PathBuf, String)>>,
    /// Packages outside the workspace in the forward import closure of the
    /// workspace packages (built on demand, test files excluded).
    pub deps: BTreeMap<PathBuf, PkgEntry>,
    deps_built: bool,
}

impl WorkspaceIndex {
    pub fn new(root: &Path) -> WorkspaceIndex {
        WorkspaceIndex {
            root: root.to_path_buf(),
            ..Default::default()
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// A changed path: its directory is rescanned on next use; go.mod or a
    /// directory-level change drops everything.
    pub fn touch(&mut self, path: &Path) {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name == "go.mod" || name == "go.work" {
            self.built = false;
            self.deps_built = false;
            self.modules.clear();
        } else if name.ends_with(".go") {
            if let Some(dir) = path.parent() {
                self.dirty.insert(dir.to_path_buf());
            }
        } else if path.is_dir() || !path.exists() {
            // A folder appeared, moved or vanished.
            self.built = false;
            self.deps_built = false;
        }
    }

    pub fn ensure(&mut self) {
        if !self.built {
            self.rebuild();
            return;
        }
        for dir in std::mem::take(&mut self.dirty) {
            match self.scan_dir(&dir, true) {
                Some(entry) => {
                    self.dirs.insert(dir, entry);
                }
                None => {
                    self.dirs.remove(&dir);
                }
            }
        }
    }

    fn rebuild(&mut self) {
        self.dirs.clear();
        self.dirty.clear();
        let root_is_module =
            self.root.join("go.mod").is_file() && !self.root.join("go.work").is_file();
        let mut queue = VecDeque::from([self.root.clone()]);
        let mut seen = 0usize;
        while let Some(dir) = queue.pop_front() {
            seen += 1;
            if seen > MAX_DIRS {
                break;
            }
            let Ok(read) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in read.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if !kind.is_dir() {
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if skip_dir(&name) {
                    continue;
                }
                let path = entry.path();
                // A module root workspace is one module (as gopls sees it):
                // nested modules such as GOROOT/src/cmd stay out unless a
                // go.work at the root lists workspace modules.
                if root_is_module && path.join("go.mod").is_file() {
                    continue;
                }
                queue.push_back(path);
            }
            if let Some(pkg) = self.scan_dir(&dir, true) {
                self.dirs.insert(dir, pkg);
            }
        }
        self.built = true;
    }

    fn scan_dir(&mut self, dir: &Path, tests: bool) -> Option<PkgEntry> {
        let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "go") && p.is_file())
            .filter(|p| tests || !p.to_string_lossy().ends_with("_test.go"))
            .collect();
        if files.is_empty() {
            return None;
        }
        files.sort();
        let mut entry = PkgEntry {
            dir: dir.to_path_buf(),
            import_path: self.import_path_of(dir),
            ..Default::default()
        };
        let options = ParseOptions {
            skip_bodies: true,
            imports_only: false,
        };
        let (goos, goarch) = platform();
        let mut included = Vec::with_capacity(files.len());
        for file in &files {
            let Ok(bytes) = std::fs::read(file) else {
                continue;
            };
            let text = String::from_utf8_lossy(&bytes);
            let parsed = syntax::parse_file_with(&text, options);
            // Files the build excludes (//go:build ignore, other GOOS) are not
            // part of the package, as for gopls.
            let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !matches_platform(name, parsed.go_build.as_deref(), goos, goarch) {
                continue;
            }
            included.push(file.clone());
            for spec in parsed.imports() {
                entry.imports.insert(spec.path_value());
            }
            collect_decl_facts(&parsed, &mut entry);
        }
        if included.is_empty() {
            return None;
        }
        entry.files = included;
        Some(entry)
    }

    /// Import path from the nearest go.mod (GOROOT's "std"/"cmd" modules
    /// map to bare paths), or the workspace-relative path without one.
    pub fn import_path_of(&mut self, dir: &Path) -> String {
        match self.module_of(dir) {
            Some((mod_dir, module)) => {
                let rel = dir
                    .strip_prefix(&mod_dir)
                    .map(rel_slash)
                    .unwrap_or_default();
                join_import(&module, &rel)
            }
            None => dir
                .strip_prefix(&self.root)
                .map(rel_slash)
                .unwrap_or_default(),
        }
    }

    fn module_of(&mut self, dir: &Path) -> Option<(PathBuf, String)> {
        if let Some(hit) = self.modules.get(dir) {
            return hit.clone();
        }
        let found = match std::fs::read_to_string(dir.join("go.mod")) {
            Ok(text) => module_line(&text).map(|m| (dir.to_path_buf(), m)),
            Err(_) => dir.parent().and_then(|p| self.module_of(p)),
        };
        self.modules.insert(dir.to_path_buf(), found.clone());
        found
    }

    /// Workspace package dirs that import target directly or through other
    /// workspace packages, nearest first.
    pub fn importers_of(&self, target: &str) -> Vec<PathBuf> {
        let mut by_path: HashMap<&str, Vec<&PkgEntry>> = HashMap::new();
        for pkg in self.dirs.values() {
            for import in &pkg.imports {
                by_path.entry(import.as_str()).or_default().push(pkg);
            }
        }
        let mut out = Vec::new();
        let mut seen: HashSet<&str> = HashSet::from([target]);
        let mut queue = VecDeque::from([target]);
        while let Some(path) = queue.pop_front() {
            for pkg in by_path.get(path).into_iter().flatten() {
                if seen.insert(pkg.import_path.as_str()) {
                    out.push(pkg.dir.clone());
                    queue.push_back(pkg.import_path.as_str());
                }
            }
        }
        out
    }
}

/// go env lookup used to resolve dependency imports.
pub type EnvFn = dyn Fn(&str) -> Option<PathBuf> + Send + Sync;

/// Bound of the dependency closure.
const MAX_DEPS: usize = 6_000;

impl WorkspaceIndex {
    /// Build the dependency closure once: every import of a workspace
    /// package (tests included, as gopls loads test variants), then the
    /// non-test imports of each dependency, resolved like go_resolve_import.
    pub fn ensure_deps(&mut self, env: &EnvFn) {
        self.ensure();
        if self.deps_built {
            return;
        }
        self.deps.clear();
        let root = self.root.to_string_lossy().into_owned();
        let mut queue: VecDeque<(PathBuf, Vec<String>)> = self
            .dirs
            .values()
            .filter_map(|p| {
                Some((
                    p.files.first()?.clone(),
                    p.imports.iter().cloned().collect(),
                ))
            })
            .collect();
        let mut seen: HashSet<PathBuf> = self.dirs.keys().cloned().collect();
        let mut by_path: HashMap<(PathBuf, String), Option<PathBuf>> = HashMap::new();
        while let Some((anchor, imports)) = queue.pop_front() {
            if self.deps.len() >= MAX_DEPS {
                break;
            }
            let module = anchor
                .parent()
                .and_then(|d| self.module_of(d))
                .map(|m| m.0)
                .unwrap_or_default();
            let anchor_text = anchor.to_string_lossy().into_owned();
            let ctx = ResolveContext::new(&root, &anchor_text, env);
            for import in imports {
                if import == "C" || import == "unsafe" {
                    continue;
                }
                let dir = by_path
                    .entry((module.clone(), import.clone()))
                    .or_insert_with(|| {
                        ctx.resolve(&import)
                            .ok()
                            .and_then(|r| r.dir)
                            .map(PathBuf::from)
                    })
                    .clone();
                let Some(dir) = dir else { continue };
                if !seen.insert(dir.clone()) {
                    continue;
                }
                if let Some(entry) = self.scan_dir(&dir, false) {
                    let next = entry.imports.iter().cloned().collect();
                    if let Some(first) = entry.files.first() {
                        queue.push_back((first.clone(), next));
                    }
                    self.deps.insert(dir, entry);
                }
            }
        }
        self.deps_built = true;
    }
}

fn collect_decl_facts(file: &syntax::File, entry: &mut PkgEntry) {
    for decl in &file.decls {
        match decl {
            Decl::Func(f) if f.recv.is_some() => {
                entry.methods.insert(f.name.name.clone());
            }
            Decl::Gen(g) => {
                for spec in &g.specs {
                    let Spec::Type(t) = spec else { continue };
                    match &file.expr(t.ty).kind {
                        ExprKind::InterfaceType(list) => {
                            for field in &list.list {
                                if field.names.is_empty() {
                                    entry.iface_embeds = true;
                                }
                                for name in &field.names {
                                    entry.methods.insert(name.name.clone());
                                }
                            }
                        }
                        ExprKind::StructType(list) => {
                            if list.list.iter().any(|f| f.names.is_empty()) {
                                entry.struct_embeds = true;
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

pub fn skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || name.starts_with('_')
        || matches!(name, "vendor" | "testdata" | "node_modules")
}

fn rel_slash(rel: &Path) -> String {
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn join_import(module: &str, rel: &str) -> String {
    match (module, rel) {
        ("std", r) => r.to_string(),
        (m, "") => m.to_string(),
        (m, r) => format!("{m}/{r}"),
    }
}

fn module_line(go_mod: &str) -> Option<String> {
    for line in go_mod.lines() {
        let line = line.split("//").next().unwrap_or("").trim();
        if let Some(rest) = line.strip_prefix("module") {
            let name = rest.trim().trim_matches('"');
            if !name.is_empty() && rest.starts_with([' ', '\t', '"']) {
                return Some(name.to_string());
            }
        }
    }
    None
}
