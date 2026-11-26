//! Workspace index: every .java file under the workspace with its package
//! (read from the package declaration; a file without one is in the default
//! package), parsed models cached by path and revalidated by modification
//! time and size, and per-package top-level type names. Directory
//! modification times are rechecked at most once a second, so added,
//! removed and renamed files are picked up without a watcher.

use super::scan::{self, FileModel};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

/// Directories that never hold sources a reader navigates to.
const SKIP_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "build",
    "out",
    ".gradle",
    ".idea",
    ".mvn",
    ".settings",
    "bin",
    ".vscode",
];
const MAX_FILES: usize = 40_000;
const RECHECK: Duration = Duration::from_millis(1000);

pub struct Entry {
    pub mtime: Option<SystemTime>,
    pub size: u64,
    pub model: Arc<FileModel>,
}

#[derive(Default)]
pub struct Workspace {
    pub files: Vec<PathBuf>,
    pub pkg_files: HashMap<String, Vec<PathBuf>>,
    pub file_pkg: HashMap<PathBuf, String>,
    /// Every package and each of its prefixes (a.b.c gives a, a.b, a.b.c).
    pub packages: HashSet<String>,
    dirs: Vec<(PathBuf, Option<SystemTime>)>,
    checked: Option<Instant>,
    /// package -> top-level type name -> files declaring it.
    pkg_types: HashMap<String, Arc<HashMap<String, Vec<PathBuf>>>>,
}

#[derive(Default)]
pub struct Caches {
    pub models: HashMap<PathBuf, Entry>,
    pub workspaces: HashMap<PathBuf, Workspace>,
}

fn mtime(meta: &std::fs::Metadata) -> Option<SystemTime> {
    meta.modified().ok()
}

/// The package declared at the top of a Java source, "" for none.
pub fn header_package(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    let mut i = 0;
    let skip_ws = |mut i: usize| -> usize {
        loop {
            while i < n && (b[i] as char).is_ascii_whitespace() {
                i += 1;
            }
            if i + 1 < n && b[i] == b'/' && b[i + 1] == b'/' {
                while i < n && b[i] != b'\n' {
                    i += 1;
                }
            } else if i + 1 < n && b[i] == b'/' && b[i + 1] == b'*' {
                i += 2;
                while i + 1 < n && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(n);
            } else {
                return i;
            }
        }
    };
    if text.starts_with('\u{feff}') {
        i = 3;
    }
    loop {
        i = skip_ws(i);
        if i < n && b[i] == b'@' {
            // A package annotation: @Name or @Name(...).
            i += 1;
            while i < n
                && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'.' || b[i] == b'$')
            {
                i += 1;
            }
            i = skip_ws(i);
            if i < n && b[i] == b'(' {
                let mut depth = 0;
                while i < n {
                    match b[i] {
                        b'(' => depth += 1,
                        b')' => {
                            depth -= 1;
                            if depth == 0 {
                                i += 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    if !text[i.min(n)..].starts_with("package") {
        return String::new();
    }
    i += 7;
    if i < n && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        return String::new();
    }
    let mut out = String::new();
    while i < n && b[i] != b';' {
        i = skip_ws(i);
        if i < n && b[i] != b';' {
            if b[i].is_ascii_alphanumeric()
                || b[i] == b'_'
                || b[i] == b'.'
                || b[i] == b'$'
                || b[i] >= 0x80
            {
                out.push(b[i] as char);
            }
            i += 1;
        }
    }
    if out.is_ascii() {
        out
    } else {
        // Rebuild from chars for non-ASCII package names.
        let s = &text[..i.min(n)];
        let p = s.rfind("package").map(|k| &s[k + 7..]).unwrap_or("");
        p.chars().filter(|c| !c.is_whitespace()).collect()
    }
}

fn walk(root: &Path, ws: &mut Workspace) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let meta = std::fs::metadata(&dir).ok();
        ws.dirs.push((dir.clone(), meta.as_ref().and_then(mtime)));
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name();
            let name = name.to_string_lossy();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_ref()) {
                    stack.push(e.path());
                }
            } else if ft.is_file() && name.ends_with(".java") && ws.files.len() < MAX_FILES {
                ws.files.push(e.path());
            }
        }
    }
}

fn build(root: &Path, cached: &HashMap<PathBuf, Entry>) -> Workspace {
    let mut ws = Workspace::default();
    walk(root, &mut ws);
    for f in ws.files.clone() {
        let pkg = match cached.get(&f) {
            Some(e) => e.model.package.clone(),
            None => std::fs::read_to_string(&f)
                .map(|t| header_package(&t))
                .unwrap_or_default(),
        };
        ws.add_file(f, pkg);
    }
    ws.checked = Some(Instant::now());
    ws
}

impl Workspace {
    fn add_file(&mut self, f: PathBuf, pkg: String) {
        let mut p = pkg.as_str();
        loop {
            self.packages.insert(p.to_string());
            match p.rfind('.') {
                Some(k) => p = &p[..k],
                None => break,
            }
        }
        self.pkg_files
            .entry(pkg.clone())
            .or_default()
            .push(f.clone());
        self.file_pkg.insert(f, pkg);
    }

    fn stale(&self) -> bool {
        self.dirs
            .iter()
            .any(|(d, t)| std::fs::metadata(d).ok().as_ref().and_then(mtime) != *t)
    }

    /// A file whose package declaration changed moves to its new package.
    fn repackage(&mut self, f: &Path, pkg: &str) {
        let Some(old) = self.file_pkg.get(f).cloned() else {
            return;
        };
        if old == pkg {
            return;
        }
        if let Some(v) = self.pkg_files.get_mut(&old) {
            v.retain(|x| x != f);
        }
        self.pkg_types.remove(&old);
        self.pkg_types.remove(pkg);
        self.file_pkg.remove(f);
        self.add_file(f.to_path_buf(), pkg.to_string());
    }
}

impl Caches {
    /// Build the workspace index, or recheck it (at most once a second).
    pub fn ensure_ws(&mut self, root: &Path) {
        if let Some(w) = self.workspaces.get_mut(root) {
            if w.checked.is_some_and(|c| c.elapsed() < RECHECK) {
                return;
            }
            if !w.stale() {
                w.checked = Some(Instant::now());
                return;
            }
        }
        let ws = build(root, &self.models);
        self.workspaces.insert(root.to_path_buf(), ws);
    }

    pub fn has_ws(&self, root: &Path) -> bool {
        self.workspaces.contains_key(root)
    }

    pub fn ws(&self, root: &Path) -> Option<&Workspace> {
        self.workspaces.get(root)
    }

    /// The parsed file, reparsed when its modification time or size changed.
    pub fn model(&mut self, path: &Path) -> Option<Arc<FileModel>> {
        let meta = std::fs::metadata(path).ok()?;
        let (mt, size) = (mtime(&meta), meta.len());
        if let Some(e) = self.models.get(path) {
            if e.mtime == mt && e.size == size {
                return Some(e.model.clone());
            }
        }
        let bytes = std::fs::read(path).ok()?;
        let text = String::from_utf8(bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        let model = Arc::new(scan::parse(text));
        for ws in self.workspaces.values_mut() {
            if let Some(old) = ws.file_pkg.get(path).cloned() {
                ws.pkg_types.remove(&old);
                ws.repackage(path, &model.package);
            }
        }
        self.models.insert(
            path.to_path_buf(),
            Entry {
                mtime: mt,
                size,
                model: model.clone(),
            },
        );
        Some(model)
    }

    /// Files of a package that declare a top-level type with this name.
    pub fn types_named(&mut self, root: &Path, pkg: &str, name: &str) -> Vec<PathBuf> {
        let Some(ws) = self.workspaces.get(root) else {
            return Vec::new();
        };
        if let Some(map) = ws.pkg_types.get(pkg) {
            return map.get(name).cloned().unwrap_or_default();
        }
        let files = ws.pkg_files.get(pkg).cloned().unwrap_or_default();
        let mut map: HashMap<String, Vec<PathBuf>> = HashMap::new();
        for f in files {
            if let Some(m) = self.model(&f) {
                for &t in &m.top {
                    map.entry(m.types[t as usize].name.clone())
                        .or_default()
                        .push(f.clone());
                }
            }
        }
        let out = map.get(name).cloned().unwrap_or_default();
        if let Some(ws) = self.workspaces.get_mut(root) {
            ws.pkg_types.insert(pkg.to_string(), Arc::new(map));
        }
        out
    }

    /// Parse every file of a workspace (java_prime warms the first jump).
    pub fn parse_all(&mut self, root: &Path) -> usize {
        let files = self
            .workspaces
            .get(root)
            .map(|w| w.files.clone())
            .unwrap_or_default();
        let n = files.len();
        for f in files {
            self.model(&f);
        }
        n
    }

    pub fn release(&mut self, root: &Path) {
        self.workspaces.remove(root);
        let still: Vec<PathBuf> = self.workspaces.keys().cloned().collect();
        self.models
            .retain(|p, _| !p.starts_with(root) || still.iter().any(|w| p.starts_with(w)));
    }
}
