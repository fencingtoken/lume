//! Service, index and position tests. The engine here is a fake keyed by
//! name (every top-level declaration is one object), which is enough to pin
//! scope selection, cancellation, overlays and invalidation; checker-backed
//! fixtures live in tests_checker.

use super::engine::*;
use super::index::WorkspaceIndex;
use super::locate::{byte_offset, utf16_offset, Texts};
use super::state::{Request, XrefState};
use crate::lang::go::syntax::{self, walk, Span};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn temp_dir(label: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lume-go-xref-{label}-{unique}"));
    fs::create_dir_all(&dir).unwrap();
    dunce::canonicalize(&dir).unwrap()
}

pub(super) fn put(root: &Path, rel: &str, text: &str) -> PathBuf {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, text).unwrap();
    path
}

/// Three-package module: b imports a, c imports b (so reaches a), d does
/// not import a but mentions the same names.
fn fixture() -> PathBuf {
    let root = temp_dir("fx");
    put(&root, "go.mod", "module example.com/m\n\ngo 1.22\n");
    put(
        &root,
        "a/a.go",
        "package a\n\nfunc Hello() {}\n\nfunc helper() { Hello() }\n",
    );
    put(
        &root,
        "a/a_test.go",
        "package a\n\nfunc TestX() { Hello(); helper() }\n",
    );
    put(
        &root,
        "b/b.go",
        "package b\n\nimport \"example.com/m/a\"\n\nfunc B() { a.Hello() }\n",
    );
    put(
        &root,
        "c/c.go",
        "package c\n\nimport \"example.com/m/b\"\n\nfunc C() { b.B(); Hello := 1; _ = Hello }\n",
    );
    put(
        &root,
        "d/d.go",
        "package d\n\nfunc Hello() {}\n\nfunc helper() { Hello() }\n",
    );
    put(
        &root,
        "vendor/x/x.go",
        "package x\n\nimport \"example.com/m/a\"\n\nvar _ = a.Hello\n",
    );
    put(&root, "a/testdata/t.go", "package t\n");
    root
}

#[derive(Default)]
pub(super) struct Log(pub Mutex<Vec<String>>);

/// Name-keyed fake: an ident resolves to the first top-level declaration of
/// its name in the workspace (sorted paths), else to nothing.
pub(super) struct FakeEngine {
    names: Vec<String>,
    decls: HashMap<String, (PathBuf, Span)>,
    log: Arc<Log>,
}

impl FakeEngine {
    pub(super) fn new(root: &Path, log: Arc<Log>) -> FakeEngine {
        let mut index = WorkspaceIndex::new(root);
        index.ensure();
        let mut decls = HashMap::new();
        for pkg in index.dirs.values() {
            for file in &pkg.files {
                let text = fs::read_to_string(file).unwrap();
                let parsed = syntax::parse_file(&text);
                for decl in &parsed.decls {
                    if let syntax::Decl::Func(f) = decl {
                        decls
                            .entry(f.name.name.clone())
                            .or_insert((file.clone(), f.name.span));
                    }
                }
            }
        }
        FakeEngine {
            names: Vec::new(),
            decls,
            log,
        }
    }

    fn intern(&mut self, name: &str) -> Obj {
        match self.names.iter().position(|n| n == name) {
            Some(i) => Obj(i as u32),
            None => {
                self.names.push(name.to_string());
                Obj(self.names.len() as u32 - 1)
            }
        }
    }

    fn note(&self, entry: String) {
        self.log.0.lock().unwrap().push(entry);
    }
}

impl FakeEngine {
    fn text(&self, file: &Path) -> String {
        self.overlays()
            .get(file)
            .cloned()
            .unwrap_or_else(|| fs::read_to_string(file).unwrap_or_default())
    }

    fn overlays(&self) -> HashMap<PathBuf, String> {
        OVERLAYS.with(|o| o.borrow().clone())
    }

    fn resolve(&mut self, file: &Path, text: &str, ident: &syntax::Ident) -> Option<Obj> {
        let start = ident.span.start as usize;
        let selected = start > 0 && text.as_bytes()[start - 1] == b'.';
        let (path, offset) = if selected {
            let (path, span) = self.decls.get(&ident.name)?.clone();
            if path.parent() == file.parent() {
                return None;
            }
            (path, span.start)
        } else {
            let needle = format!("func {}(", ident.name);
            let mut files: Vec<PathBuf> = fs::read_dir(file.parent()?)
                .ok()?
                .flatten()
                .map(|e| e.path())
                .collect();
            files.sort();
            files.into_iter().find_map(|p| {
                let t = if p == file {
                    text.to_string()
                } else {
                    fs::read_to_string(&p).ok()?
                };
                Some((p, t.find(&needle)? as u32 + 5))
            })?
        };
        Some(self.intern(&format!("{}:{}:{}", path.display(), offset, ident.name)))
    }
}

thread_local! {
    static OVERLAYS: std::cell::RefCell<HashMap<PathBuf, String>> = Default::default();
}

impl Engine for FakeEngine {
    fn set_overlay(&mut self, path: &Path, text: Option<String>) {
        self.note(format!("overlay {} {}", path.display(), text.is_some()));
        OVERLAYS.with(|o| match text {
            Some(t) => o.borrow_mut().insert(path.to_path_buf(), t),
            None => o.borrow_mut().remove(path),
        });
    }
    fn object_at(&mut self, file: &Path, offset: u32) -> Option<Obj> {
        let text = self.text(file);
        let parsed = syntax::parse_file(&text);
        let ident = walk::ident_at(&parsed, offset)?.clone();
        self.resolve(file, &text, &ident)
    }
    fn definition_at(&mut self, file: &Path, offset: u32) -> Option<Def> {
        let obj = self.object_at(file, offset)?;
        self.info(obj)?.def
    }
    fn hover_at(&mut self, file: &Path, offset: u32) -> Option<HoverInfo> {
        let obj = self.object_at(file, offset)?;
        let name = self.names[obj.0 as usize].rsplit(':').next()?.to_string();
        Some(HoverInfo {
            signature: format!("func {name}()"),
            ..Default::default()
        })
    }
    fn info(&mut self, obj: Obj) -> Option<ObjInfo> {
        let raw = self.names.get(obj.0 as usize)?.clone();
        let mut parts = raw.rsplitn(3, ':');
        let name = parts.next()?.to_string();
        let offset: u32 = parts.next()?.parse().ok()?;
        let path = parts.next()?.to_string();
        let span = Span::new(offset, offset + name.len() as u32);
        Some(ObjInfo {
            key: Some(Key {
                path: path.clone(),
                offset,
                name: name.clone(),
            }),
            exported: name.starts_with(|c: char| c.is_ascii_uppercase()),
            def: Some(Def {
                path,
                span,
                kind: "func",
                name: name.clone(),
                external: false,
            }),
            name,
            kind: "func",
            pkg_path: String::new(),
            recv: None,
            is_interface: false,
            local: false,
            scope: None,
        })
    }
    fn object_by_key(&mut self, _: &Key) -> Option<Obj> {
        None
    }
    fn file_uses(&mut self, file: &Path) -> Vec<(Span, Obj)> {
        self.note(format!("uses {}", file.display()));
        let text = self.text(file);
        let parsed = syntax::parse_file(&text);
        struct All(Vec<syntax::Ident>);
        impl<'f> walk::Visitor<'f> for All {
            fn visit_ident(&mut self, ident: &'f syntax::Ident) {
                self.0.push(ident.clone());
            }
        }
        let mut all = All(Vec::new());
        walk::walk_file(&parsed, &mut all);
        all.0
            .iter()
            .filter_map(|i| Some((i.span, self.resolve(file, &text, i)?)))
            .collect()
    }
    fn package_of(&mut self, _: &Path) -> Option<Pkg> {
        None
    }
    fn package_type_names(&mut self, _: &Path) -> Vec<Obj> {
        Vec::new()
    }
    fn method_set(&mut self, _: Obj, _: bool) -> Vec<Method> {
        Vec::new()
    }
    fn interface_methods(&mut self, _: Obj) -> Vec<Method> {
        Vec::new()
    }
    fn implements(&mut self, _: Obj, _: Obj) -> Implements {
        Implements::No
    }
    fn loaded_packages(&mut self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn invalidate(&mut self, path: &Path) {
        self.note(format!("invalidate {}", path.display()));
    }
    fn clear(&mut self) {
        self.note("clear".into());
    }
}

fn state_for(log: Arc<Log>) -> XrefState {
    XrefState::new(Arc::new(move |root: &Path| {
        Box::new(FakeEngine::new(root, log.clone())) as Box<dyn Engine>
    }))
}

fn request(root: &Path, file: &Path, text: Option<String>, needle: &str, nth: usize) -> Request {
    let source = text
        .clone()
        .unwrap_or_else(|| fs::read_to_string(file).unwrap());
    let byte = source.match_indices(needle).nth(nth).unwrap().0 as u32;
    Request {
        workspace: root.to_string_lossy().into_owned(),
        path: file.to_string_lossy().into_owned(),
        offset: utf16_offset(&source, byte),
        text,
    }
}

/// Forward slashes, so expectations read the same on Windows.
fn rel(root: &Path, path: &str) -> String {
    Path::new(path)
        .strip_prefix(root)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
}

#[test]
fn index_maps_import_paths_and_reaching_importers() {
    let root = fixture();
    let mut index = WorkspaceIndex::new(&root);
    index.ensure();
    let dirs: Vec<String> = index.dirs.values().map(|p| p.import_path.clone()).collect();
    assert_eq!(
        dirs,
        [
            "example.com/m/a",
            "example.com/m/b",
            "example.com/m/c",
            "example.com/m/d"
        ]
    );
    let importers: Vec<PathBuf> = index.importers_of("example.com/m/a");
    assert_eq!(importers, [root.join("b"), root.join("c")]);
    assert!(index.dirs[&root.join("a")].methods.is_empty());
    // A new package appears: the dir is rescanned after a touch.
    let e = put(
        &root,
        "e/e.go",
        "package e\n\nimport _ \"example.com/m/c\"\n",
    );
    index.touch(&e);
    index.touch(&root.join("e"));
    index.ensure();
    assert_eq!(index.importers_of("example.com/m/a").len(), 3);
}

#[test]
fn std_module_paths_are_bare() {
    let root = temp_dir("std");
    put(&root, "go.mod", "module std\n");
    put(
        &root,
        "net/http/h.go",
        "package http\n\ntype I interface{ M() }\ntype S struct{ I }\n",
    );
    let mut index = WorkspaceIndex::new(&root);
    index.ensure();
    let pkg = &index.dirs[&root.join("net/http")];
    assert_eq!(pkg.import_path, "net/http");
    assert!(pkg.methods.contains("M") && pkg.struct_embeds && !pkg.iface_embeds);
}

#[test]
fn utf16_offsets_and_locations_round_trip() {
    let text = "package p // 😀 é\nvar x = \"😀\"; var y int\n";
    let y = text.find('y').unwrap() as u32;
    let u = utf16_offset(text, y);
    assert_eq!(byte_offset(text, u), y);
    assert_eq!(u, y - 2 - 1 - 2); // 😀 is 4 bytes / 2 units twice, é 2 bytes / 1 unit
    let root = temp_dir("loc");
    let path = put(&root, "p.go", text);
    let mut texts = Texts::new(None);
    let loc = texts
        .location(&path, Span::new(y, y + 1), "y", "var", false)
        .unwrap();
    assert_eq!(
        (loc.start.line, loc.start.column, loc.start.column_utf16),
        (1, 17, 18)
    );
    assert_eq!(loc.preview, "var x = \"😀\"; var y int");
    assert_eq!(loc.end.offset_utf16, u + 1);
}

#[test]
fn exported_references_follow_the_import_graph() {
    let root = fixture();
    let state = state_for(Arc::default());
    let a = root.join("a/a.go");
    let refs = super::references_sync(&state, "w", request(&root, &a, None, "Hello", 0)).unwrap();
    let got: Vec<(String, u32, bool)> = refs
        .iter()
        .map(|r| {
            (
                rel(&root, &r.location.path),
                r.location.start.line,
                r.is_definition,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("a/a.go".into(), 2, true),
            ("a/a.go".into(), 4, false),
            ("a/a_test.go".into(), 2, false),
            ("b/b.go".into(), 4, false),
        ]
    );
    // Unexported: only package a (d declares its own helper).
    let refs = super::references_sync(&state, "w", request(&root, &a, None, "helper", 0)).unwrap();
    let files: Vec<String> = refs.iter().map(|r| rel(&root, &r.location.path)).collect();
    assert_eq!(files, ["a/a.go", "a/a_test.go"]);
}

#[test]
fn overlay_text_wins_and_is_dropped_when_another_file_is_queried() {
    let root = fixture();
    let log: Arc<Log> = Arc::default();
    let state = state_for(log.clone());
    let a = root.join("a/a.go");
    let edited = fs::read_to_string(&a).unwrap() + "\nfunc more() { Hello(); Hello() }\n";
    let refs =
        super::references_sync(&state, "w", request(&root, &a, Some(edited), "Hello", 0)).unwrap();
    assert_eq!(
        refs.iter()
            // As paths: a mixes separators on Windows ("…\\a/a.go").
            .filter(|r| Path::new(&r.location.path) == a)
            .count(),
        4
    );
    let b = root.join("b/b.go");
    let defs = super::definition_sync(&state, "w", request(&root, &b, None, "Hello", 0)).unwrap();
    assert_eq!(defs.len(), 1);
    assert_eq!(
        (
            rel(&root, &defs[0].path),
            defs[0].start.line,
            defs[0].kind.as_str()
        ),
        ("a/a.go".into(), 2, "func")
    );
    let entries = log.0.lock().unwrap().clone();
    let overlays: Vec<&String> = entries
        .iter()
        .filter(|e| e.starts_with("overlay"))
        .collect();
    assert_eq!(overlays.len(), 3, "{overlays:?}");
    assert!(overlays[0].ends_with("a.go true"));
    assert!(overlays[1].ends_with("a.go false"));
    assert!(overlays[2].ends_with("b.go false"));
}

#[test]
fn hover_reports_the_identifier_range() {
    let root = fixture();
    let state = state_for(Arc::default());
    let b = root.join("b/b.go");
    let hover = super::hover_sync(&state, "w", request(&root, &b, None, "Hello", 0))
        .unwrap()
        .unwrap();
    assert_eq!(hover.signature, "func Hello()");
    let start = hover.start.unwrap();
    assert_eq!((start.line, start.column), (4, 13));
    assert_eq!(hover.end.unwrap().column, 18);
    assert_eq!(hover.definition.unwrap().name, "Hello");
}

#[test]
fn a_newer_request_makes_the_older_one_stale() {
    let state = state_for(Arc::default());
    let first = state.ticket("main", "definition");
    let other_kind = state.ticket("main", "hover");
    let other_window = state.ticket("second", "definition");
    assert!(!first.stale());
    let second = state.ticket("main", "definition");
    assert!(first.stale() && !second.stale());
    assert!(!other_kind.stale() && !other_window.stale());
    // A stale request answers empty without touching the engine.
    let root = fixture();
    let a = root.join("a/a.go");
    let out = state.run(
        request(&root, &a, None, "Hello", 0),
        &first,
        Vec::new(),
        |q, f, o| q.definition(f, o),
    );
    assert!(out.unwrap().is_empty());
    assert_eq!(state.session_count(), 0);
}

#[test]
fn watcher_batches_invalidate_and_close_drops_the_session() {
    let root = fixture();
    let log: Arc<Log> = Arc::default();
    let state = state_for(log.clone());
    let a = root.join("a/a.go");
    super::definition_sync(&state, "w", request(&root, &a, None, "Hello", 1)).unwrap();
    let workspace = root.to_string_lossy().into_owned();
    state.on_fs_change(&workspace, &["b/b.go".into(), ".git".into()]);
    super::definition_sync(&state, "w", request(&root, &a, None, "Hello", 1)).unwrap();
    let capped: Vec<String> = (0..200).map(|i| format!("f{i}.go")).collect();
    state.on_fs_change(&workspace, &capped);
    super::definition_sync(&state, "w", request(&root, &a, None, "Hello", 1)).unwrap();
    let entries = log.0.lock().unwrap().clone();
    let changes: Vec<&String> = entries
        .iter()
        .filter(|e| !e.starts_with("overlay") && !e.starts_with("uses"))
        .collect();
    assert_eq!(changes.len(), 2, "{changes:?}");
    assert!(changes[0].starts_with("invalidate") && changes[0].ends_with("b.go"));
    assert_eq!(changes[1], "clear");
    assert_eq!(state.session_count(), 1);
    state.close(&workspace);
    assert_eq!(state.session_count(), 0);
}

#[test]
fn bad_requests_are_errors_and_misses_are_empty() {
    let root = fixture();
    let state = state_for(Arc::default());
    let mut req = request(&root, &root.join("a/a.go"), None, "package", 0);
    req.workspace = String::new();
    assert!(super::definition_sync(&state, "w", req).is_err());
    let missing = Request {
        workspace: root.to_string_lossy().into_owned(),
        path: root.join("nope.go").to_string_lossy().into_owned(),
        text: None,
        offset: 0,
    };
    assert!(super::definition_sync(&state, "w", missing).is_err());
    let miss = request(&root, &root.join("c/c.go"), None, "Hello", 0);
    assert!(super::references_sync(&state, "w", miss)
        .unwrap()
        .is_empty());
}

#[test]
fn watcher_event_name_matches_the_watcher() {
    assert_eq!(
        super::FS_CHANGE_EVENT,
        crate::files::watcher::FS_CHANGE_EVENT
    );
}
