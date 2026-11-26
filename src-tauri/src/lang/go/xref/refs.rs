//! Semantic references: every identifier the checker resolves to the same
//! object key. Scope follows Go visibility:
//! * locals, params and labels: the enclosing function only,
//! * import names: the importing file,
//! * unexported names: the declaring package (all its files, tests too),
//! * exported names: the declaring package plus the workspace packages
//!   whose imports reach it.
//! Methods also match the methods they implement or that implement them
//! (one level, as gopls does), so a call through an interface counts.
//! A whole-word text check skips files that cannot mention the name before
//! any type checking happens.

use super::engine::{Key, ObjInfo};
use super::queries::{key_of, mentions, sort_dedupe, span_in, GoReference, Keys, Query};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

impl Query<'_> {
    pub fn references(&mut self, file: &Path, offset: u32) -> Vec<GoReference> {
        let Some(obj) = self.engine.object_at(file, offset) else {
            return Vec::new();
        };
        let Some(info) = self.engine.info(obj) else {
            return Vec::new();
        };
        let Some(key) = key_of(&info) else {
            return Vec::new();
        };
        let mut targets: Vec<(Key, ObjInfo)> = vec![(key.clone(), info.clone())];
        // Partner methods and how they relate to the queried one.
        let mut via: HashMap<Key, (&'static str, String)> = HashMap::new();
        if info.kind == "method" || (info.kind == "func" && info.recv.is_none()) {
            for (other, is_interface) in self.related(obj) {
                if let Some(oi) = self.engine.info(other) {
                    if let Some(k) = key_of(&oi) {
                        if k != key {
                            let relation = if is_interface {
                                "interface"
                            } else {
                                "implementation"
                            };
                            via.insert(k.clone(), (relation, self.receiver_name(&oi)));
                            targets.push((k, oi));
                        }
                    }
                }
            }
        }
        let keys: HashSet<Key> = targets.iter().map(|(k, _)| k.clone()).collect();
        let defs: HashSet<(String, u32)> =
            keys.iter().map(|k| (k.path.clone(), k.offset)).collect();

        let mut files: Vec<PathBuf> = Vec::new();
        let mut limit = None;
        for (key, info) in &targets {
            if info.local || info.kind == "label" {
                let (path, span) = info
                    .scope
                    .clone()
                    .unwrap_or_else(|| (PathBuf::from(&key.path), Default::default()));
                if span != Default::default() {
                    limit = Some((path.clone(), span));
                }
                files.push(path);
            } else if info.kind == "pkgname" {
                files.push(PathBuf::from(&key.path));
            } else {
                files.extend(self.scope_files(key, info.exported));
            }
        }
        let mut seen = HashSet::new();
        files.retain(|f| seen.insert(f.clone()));

        let name = info.name.clone();
        let mut memo = Keys::new();
        let mut out = Vec::new();
        for path in files {
            if self.ticket.stale() {
                return Vec::new();
            }
            match self.texts.get(&path) {
                Some((text, _)) if mentions(text, &name) => {}
                _ => continue,
            }
            for (span, used) in self.engine.file_uses(&path) {
                if let Some((lp, ls)) = &limit {
                    if lp == &path && !span_in(*ls, span) {
                        continue;
                    }
                }
                let Some(k) = memo.get(self.engine, used) else {
                    continue;
                };
                if !keys.contains(&k) {
                    continue;
                }
                let text_path = path.to_string_lossy().into_owned();
                let is_definition = defs.contains(&(text_path, span.start));
                let external = !path.starts_with(self.index.root());
                if let Some(location) = self.texts.location(&path, span, &name, info.kind, external)
                {
                    let (via, via_name) = match via.get(&k) {
                        Some((relation, name)) => (Some(*relation), Some(name.clone())),
                        None => (None, None),
                    };
                    out.push(GoReference {
                        location,
                        is_definition,
                        via,
                        via_name,
                    });
                }
            }
        }
        sort_dedupe(&mut out, |r| &r.location);
        out
    }

    /// "pkg.Type" of a method's receiver, e.g. "io.Reader".
    fn receiver_name(&mut self, method: &ObjInfo) -> String {
        let Some(recv) = method.recv.and_then(|r| self.engine.info(r)) else {
            return method.name.clone();
        };
        let pkg = recv
            .def
            .as_ref()
            .and_then(|d| self.engine.package_of(Path::new(&d.path)))
            .map(|p| p.name)
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| recv.pkg_path.rsplit('/').next().unwrap_or("").to_string());
        if pkg.is_empty() {
            recv.name
        } else {
            format!("{pkg}.{}", recv.name)
        }
    }

    /// Files that may refer to a package-level object.
    fn scope_files(&mut self, key: &Key, exported: bool) -> Vec<PathBuf> {
        let decl_file = PathBuf::from(&key.path);
        let mut files = Vec::new();
        let pkg = self.engine.package_of(&decl_file);
        let decl_dir = decl_file
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        self.index.ensure();
        if let Some(entry) = self.index.dirs.get(&decl_dir) {
            files.extend(entry.files.iter().cloned());
        }
        let import_path = match &pkg {
            Some(p) => {
                files.extend(p.files.iter().cloned());
                p.import_path.clone()
            }
            None => self.index.import_path_of(&decl_dir),
        };
        if files.is_empty() {
            files.push(decl_file);
        }
        self.touched.push(decl_dir);
        if exported && !import_path.is_empty() {
            for dir in self.index.importers_of(&import_path) {
                if let Some(entry) = self.index.dirs.get(&dir) {
                    files.extend(entry.files.iter().cloned());
                }
                self.touched.push(dir);
            }
        }
        files
    }
}
