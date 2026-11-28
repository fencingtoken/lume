//! xref over the real checker on inline multi-package fixtures. The go env
//! lookup is a fake that knows no GOROOT, so nothing outside the fixture is
//! read and no go command can run.

use super::checker::CheckerEngine;
use super::engine::Engine;
use super::locate::utf16_offset;
use super::state::{Request, XrefState};
use super::tests::{put, temp_dir};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn state() -> XrefState {
    XrefState::new(Arc::new(|root: &Path| {
        Box::new(CheckerEngine::new(root, Arc::new(|_: &str| None))) as Box<dyn Engine>
    }))
}

fn fixture() -> PathBuf {
    let root = temp_dir("chk");
    put(&root, "go.mod", "module example.com/m\n\ngo 1.22\n");
    put(&root, "a/a.go", "package a\n\n// Shape has an area.\ntype Shape interface {\n\tArea() float64\n}\n\ntype Sq struct{}\n\nfunc (Sq) Area() float64 { return 1 }\n\n// Use measures s.\nfunc Use(s Shape) float64 { return s.Area() }\n\nfunc G() { x := 1; _ = x }\n\nfunc H() { x := 2; _ = x }\n");
    put(&root, "b/b.go", "package b\n\nimport \"example.com/m/a\"\n\ntype Circle struct{}\n\nfunc (*Circle) Area() float64 { return 2 }\n\nfunc F() {\n\tvar s a.Shape = &Circle{}\n\t_ = s.Area()\n\t_ = a.Use(a.Sq{})\n}\n");
    put(&root, "c/c.go", "package c\n\ntype Other struct{}\n\nfunc (Other) Area() float64 { return 0 }\n\ntype None struct{}\n\nfunc L(v any) { _, _ = v.(interface{ Area() float64 }) }\n");
    root
}

fn at(root: &Path, file: &str, text: Option<String>, needle: &str, nth: usize) -> Request {
    let path = root.join(file);
    let source = text
        .clone()
        .unwrap_or_else(|| fs::read_to_string(&path).unwrap());
    let byte = source
        .match_indices(needle)
        .nth(nth)
        .unwrap_or_else(|| panic!("{needle}"))
        .0 as u32;
    Request {
        workspace: root.to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        offset: utf16_offset(&source, byte),
        text,
    }
}

fn short(root: &Path, path: &str, line: u32) -> String {
    // Forward slashes, so expectations read the same on Windows.
    let rel = Path::new(path)
        .strip_prefix(root)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    format!("{rel}:{}", line + 1)
}

#[test]
fn definition_and_hover_cross_packages() {
    let root = fixture();
    let s = state();
    let defs = super::definition_sync(&s, "w", at(&root, "b/b.go", None, "Use", 0)).unwrap();
    let got: Vec<String> = defs
        .iter()
        .map(|d| short(&root, &d.path, d.start.line))
        .collect();
    assert_eq!(got, ["a/a.go:13"]);
    let hover = super::hover_sync(&s, "w", at(&root, "b/b.go", None, "Use", 0))
        .unwrap()
        .unwrap();
    assert!(
        hover.signature.contains("func Use(s a.Shape) float64"),
        "{}",
        hover.signature
    );
    assert!(hover.doc.contains("Use measures s."), "{}", hover.doc);
    // Unsaved buffer: a new call only the editor knows about resolves.
    let edited =
        fs::read_to_string(root.join("b/b.go")).unwrap() + "\nfunc New() { _ = a.Use(nil) }\n";
    let defs =
        super::definition_sync(&s, "w", at(&root, "b/b.go", Some(edited), "Use", 1)).unwrap();
    assert_eq!(defs.len(), 1);
    assert_eq!(short(&root, &defs[0].path, defs[0].start.line), "a/a.go:13");
}

#[test]
fn implementations_both_directions() {
    let root = fixture();
    let s = state();
    let names = |list: Vec<super::GoImplementation>| -> Vec<String> {
        list.iter()
            .map(|i| {
                format!(
                    "{}:{}",
                    short(&root, &i.location.path, i.location.start.line),
                    i.location.name
                )
            })
            .collect()
    };
    let subs =
        super::implementations_sync(&s, "w", at(&root, "a/a.go", None, "Shape interface", 0))
            .unwrap();
    assert_eq!(
        names(subs),
        ["a/a.go:8:Sq", "b/b.go:5:Circle", "c/c.go:3:Other"]
    );
    let sup = super::implementations_sync(&s, "w", at(&root, "b/b.go", None, "Circle", 0)).unwrap();
    assert_eq!(names(sup.clone()), ["a/a.go:4:Shape"]);
    assert!(sup[0].is_interface);
    let methods =
        super::implementations_sync(&s, "w", at(&root, "a/a.go", None, "Area", 0)).unwrap();
    assert_eq!(
        names(methods),
        ["a/a.go:10:Area", "b/b.go:7:Area", "c/c.go:5:Area"]
    );
    let up = super::implementations_sync(&s, "w", at(&root, "c/c.go", None, "Area", 0)).unwrap();
    assert_eq!(names(up), ["a/a.go:5:Area"]);
    let none = super::implementations_sync(&s, "w", at(&root, "c/c.go", None, "None", 0)).unwrap();
    assert!(none.is_empty());
    // A method of an interface literal finds the concrete methods.
    let lit =
        super::implementations_sync(&s, "w", at(&root, "c/c.go", None, "Area() float64 }", 0))
            .unwrap();
    // a.Shape is a subtype of the literal too (gopls includes interfaces).
    assert_eq!(
        names(lit),
        [
            "a/a.go:5:Area",
            "a/a.go:10:Area",
            "b/b.go:7:Area",
            "c/c.go:5:Area"
        ]
    );
}

#[test]
fn references_scope_and_partner_methods() {
    let root = fixture();
    let s = state();
    let refs = super::references_sync(&s, "w", at(&root, "a/a.go", None, "Area", 0)).unwrap();
    let got: Vec<String> = refs
        .iter()
        .map(|r| {
            format!(
                "{} {} {}",
                short(&root, &r.location.path, r.location.start.line),
                r.is_definition,
                r.via.unwrap_or("-")
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            "a/a.go:5 true -",
            "a/a.go:10 true implementation",
            "a/a.go:13 false -",
            "b/b.go:7 true implementation",
            "b/b.go:11 false -",
            "c/c.go:5 true implementation",
        ]
    );
    assert_eq!(refs[1].via_name.as_deref(), Some("a.Sq"));
    // A local only within its function.
    let refs = super::references_sync(&s, "w", at(&root, "a/a.go", None, "x", 0)).unwrap();
    let lines: Vec<String> = refs
        .iter()
        .map(|r| short(&root, &r.location.path, r.location.start.line))
        .collect();
    assert_eq!(lines, ["a/a.go:15", "a/a.go:15"]);
    // Exported type: used across the import graph.
    let refs = super::references_sync(&s, "w", at(&root, "a/a.go", None, "Sq", 0)).unwrap();
    let lines: Vec<String> = refs
        .iter()
        .map(|r| short(&root, &r.location.path, r.location.start.line))
        .collect();
    assert_eq!(lines, ["a/a.go:8", "a/a.go:10", "b/b.go:12"]);
}
