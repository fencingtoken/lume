//! Inline Go snippets: scopes, selectors, element types, packages.

use super::*;
use std::fs;

pub(super) struct Ws {
    pub root: PathBuf,
    pub c: Checker,
}

pub(super) fn ws(files: &[(&str, &str)]) -> Ws {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let root = crate::lang::go::test_support::temp_dir(&format!("types{n}"));
    let root = dunce::canonicalize(&root).unwrap();
    let mut has_mod = false;
    for (p, src) in files {
        has_mod |= *p == "go.mod";
        crate::lang::go::test_support::put(&root, p, src);
    }
    if !has_mod {
        fs::write(root.join("go.mod"), "module example.com/m\n\ngo 1.22\n").unwrap();
    }
    let env: GoEnv = Arc::new(|_k: &str| None);
    let mut c = Checker::new(&root.to_string_lossy(), env);
    c.set_platform("linux", "amd64");
    Ws { root, c }
}

/// Offset of the | marker inside pattern, located in src.
pub(super) fn at(src: &str, pat: &str) -> u32 {
    let bar = pat.find('|').expect("marker");
    let needle = pat.replace('|', "");
    let i = src
        .find(&needle)
        .unwrap_or_else(|| panic!("pattern {needle:?} not found"));
    (i + bar) as u32
}

impl Ws {
    pub fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }
    pub fn src(&self, rel: &str) -> String {
        fs::read_to_string(self.path(rel)).unwrap()
    }
    /// Definition of the identifier at pat in file: "file:token@line".
    pub fn def(&mut self, file: &str, pat: &str) -> String {
        let src = self.src(file);
        let off = at(&src, pat);
        match self.c.definition_at(&self.path(file), off) {
            Some(d) => {
                let p = PathBuf::from(&d.path);
                // Forward slashes, so expectations read the same on Windows.
                let rel = p
                    .strip_prefix(&self.root)
                    .map(|r| r.to_string_lossy().to_string())
                    .unwrap_or(d.path.clone())
                    .replace('\\', "/");
                let text = fs::read_to_string(&p).unwrap();
                let line = text[..d.span.start as usize].matches('\n').count() + 1;
                format!(
                    "{rel}:{}@{line}",
                    &text[d.span.start as usize..d.span.end as usize]
                )
            }
            None => "none".to_string(),
        }
    }
    pub fn hover(&mut self, file: &str, pat: &str) -> String {
        let src = self.src(file);
        let off = at(&src, pat);
        self.c
            .hover_at(&self.path(file), off)
            .map(|h| h.signature)
            .unwrap_or_else(|| "none".into())
    }
    pub fn type_at(&mut self, file: &str, pat: &str) -> String {
        let src = self.src(file);
        let off = at(&src, pat);
        self.c
            .hover_at(&self.path(file), off)
            .map(|h| h.type_string)
            .unwrap_or_else(|| "none".into())
    }
}

const BASIC: &str = r#"package p

import "strings"

type Point struct {
	X, Y int
}

func (p *Point) Move(dx int) *Point {
	p.X += dx
	return p
}

func (p Point) Len() int { return p.X }

func use() {
	pt := &Point{X: 1}
	pt.Move(1).Move(2).Len()
	s := strings.ToUpper("a")
	_ = s
	var m map[string][]*Point
	for k, v := range m {
		_ = k
		_ = v[0].Y
	}
	ch := make(chan Point)
	q := <-ch
	_ = q.X
}
"#;

#[test]
fn smoke_basic_definitions() {
    let mut w = ws(&[("p/a.go", BASIC)]);
    assert_eq!(w.def("p/a.go", "pt.|Move(1)"), "p/a.go:Move@9");
    assert_eq!(w.def("p/a.go", "Move(2).|Len()"), "p/a.go:Len@14");
    assert_eq!(w.def("p/a.go", "|pt.Move(1)"), "p/a.go:pt@17");
    assert_eq!(w.def("p/a.go", "v[0].|Y"), "p/a.go:Y@6");
    assert_eq!(w.def("p/a.go", "_ = |k"), "p/a.go:k@22");
    assert_eq!(w.def("p/a.go", "q.|X"), "p/a.go:X@6");
    assert_eq!(w.def("p/a.go", "&|Point{X: 1}"), "p/a.go:Point@5");
    assert_eq!(w.def("p/a.go", "&Point{|X: 1}"), "p/a.go:X@6");
    assert_eq!(w.def("p/a.go", "p.|X += dx"), "p/a.go:X@6");
    assert_eq!(w.def("p/a.go", "s := |strings"), "p/a.go:\"strings\"@3");
    assert_eq!(w.type_at("p/a.go", "|q := <-ch"), "Point");
    assert_eq!(
        w.hover("p/a.go", "pt.|Move(1)"),
        "func (p *Point) Move(dx int) *Point"
    );
}

const EMBED: &str = r#"package p

type Base struct{ ID int }

func (b *Base) Save() error { return nil }
func (b Base) Name() string { return "" }

type Mid struct {
	*Base
	Tag string
}

type Top struct {
	Mid
	Extra int
}

type A struct{ X int }
type B struct{ X int }
type Both struct {
	A
	B
}

func f(t Top, both Both) {
	t.Save()
	_ = t.ID
	_ = t.Mid.Base.Name()
	_ = both.X
	_ = both.A.X
	g := t.Name
	_ = g
	h := (*Base).Save
	_ = h
}
"#;

#[test]
fn embedding_promotion_depth_and_ambiguity() {
    let mut w = ws(&[("p/a.go", EMBED)]);
    assert_eq!(w.def("p/a.go", "t.|Save()"), "p/a.go:Save@5");
    assert_eq!(w.def("p/a.go", "t.|ID"), "p/a.go:ID@3");
    assert_eq!(w.def("p/a.go", "t.Mid.|Base.Name()"), "p/a.go:Base@9");
    assert_eq!(w.def("p/a.go", "Base.|Name()"), "p/a.go:Name@6");
    // Ambiguous at the same depth: no definition, like go/types.
    assert_eq!(w.def("p/a.go", "both.|X"), "none");
    assert_eq!(w.def("p/a.go", "both.A.|X"), "p/a.go:X@18");
    assert_eq!(w.def("p/a.go", "g := t.|Name"), "p/a.go:Name@6");
    assert_eq!(w.type_at("p/a.go", "|g := t.Name"), "func() string");
    assert_eq!(w.def("p/a.go", "(*Base).|Save"), "p/a.go:Save@5");
    assert_eq!(w.type_at("p/a.go", "|h := (*Base)"), "func(*Base) error");
    // Embedded field name: the type it names.
    assert_eq!(w.def("p/a.go", "\t*|Base\n"), "p/a.go:Base@3");
}

#[test]
fn method_sets_and_implements() {
    let src = r#"package p

type Saver interface{ Save() error }
type Namer interface{ Name() string }
type SaveNamer interface {
	Saver
	Namer
}
"#;
    let mut w = ws(&[("p/a.go", EMBED), ("p/i.go", src)]);
    let a = w.path("p/a.go");
    let s = w.src("p/a.go");
    let top = w.c.object_at(&a, at(&s, "type |Top")).unwrap();
    let base = w.c.object_at(&a, at(&s, "type |Base")).unwrap();
    let i = w.path("p/i.go");
    let si = w.src("p/i.go");
    let saver = w.c.object_at(&i, at(&si, "type |Saver")).unwrap();
    let namer = w.c.object_at(&i, at(&si, "type |Namer")).unwrap();
    let sn = w.c.object_at(&i, at(&si, "type |SaveNamer")).unwrap();
    // Top embeds Mid which embeds *Base: Save is promoted to the value set.
    assert_eq!(w.c.implements(top, saver), Implements::Value);
    assert_eq!(w.c.implements(base, saver), Implements::Pointer);
    assert_eq!(w.c.implements(base, namer), Implements::Value);
    assert_eq!(w.c.implements(base, sn), Implements::Pointer);
    assert_eq!(w.c.implements(sn, saver), Implements::Value);
    assert_eq!(w.c.implements(saver, sn), Implements::No);
    let names: Vec<String> =
        w.c.interface_methods(sn)
            .into_iter()
            .map(|m| m.name)
            .collect();
    assert_eq!(names, ["Name", "Save"]);
    let ms: Vec<(String, bool)> =
        w.c.method_set(base, false)
            .into_iter()
            .map(|m| (m.name, m.needs_pointer))
            .collect();
    assert_eq!(
        ms,
        [("Name".to_string(), false), ("Save".to_string(), true)]
    );
    let info = w.c.object(saver);
    assert!(info.is_interface && info.exported && !info.local);
}

const ELEMS: &str = r#"package p

type T struct{ V int }

type Grid [][]T
type ByName map[string]*T

func (t *T) Get() int { return t.V }

func elems(g Grid, m ByName, ch <-chan []T, arr *[3]T, s string, fs []func() *T) {
	_ = g[0][1].V
	_ = m["a"].Get()
	for _, row := range g {
		for i := range row {
			_ = row[i].V
		}
	}
	for x := range ch {
		_ = x[0].V
	}
	_ = arr[2].V
	for _, e := range arr {
		_ = e.V
	}
	b := s[0]
	_ = b
	for i, r := range s {
		_, _ = i, r
	}
	_ = fs[0]().V
	v, ok := m["k"]
	_, _ = v.V, ok
	sub := g[1:]
	_ = sub
	for n := range 10 {
		_ = n
	}
}
"#;

#[test]
fn element_types_of_containers() {
    let mut w = ws(&[("p/a.go", ELEMS)]);
    assert_eq!(w.def("p/a.go", "g[0][1].|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "m[\"a\"].|Get()"), "p/a.go:Get@8");
    assert_eq!(w.def("p/a.go", "row[i].|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "x[0].|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "arr[2].|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "e.|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "fs[0]().|V"), "p/a.go:V@3");
    assert_eq!(w.def("p/a.go", "v.|V, ok"), "p/a.go:V@3");
    assert_eq!(w.type_at("p/a.go", "|b := s[0]"), "byte");
    assert_eq!(w.type_at("p/a.go", "for i, |r := range s"), "rune");
    assert_eq!(w.type_at("p/a.go", "v, |ok := m"), "bool");
    assert_eq!(w.type_at("p/a.go", "|sub := g[1:]"), "Grid");
    assert_eq!(w.type_at("p/a.go", "for |n := range 10"), "int");
    assert_eq!(w.type_at("p/a.go", "for _, |row := range g"), "[]T");
}

const SWITCH: &str = r#"package p

import "fmt"

type Shape interface{ Area() float64 }
type Sq struct{ S float64 }

func (s Sq) Area() float64 { return s.S }

func sw(x any, sh Shape) {
	switch v := x.(type) {
	case Sq:
		_ = v.S
	case fmt.Stringer:
		_ = v.String()
	case int, string:
		_ = v
	case nil:
		_ = v
	}
	if sq, ok := sh.(Sq); ok {
		_ = sq.S
	}
	sh.Area()
	f := func(a int) int { return a + 1 }
	_ = f(1)
	type local struct{ L int }
	var l local
	_ = l.L
	const k = 1 << 3
	_ = k
outer:
	for {
		break outer
	}
	go func() { _ = x }()
}
"#;

#[test]
fn type_switch_closures_locals_labels() {
    let fmt_src = "package fmt\n\ntype Stringer interface {\n\tString() string\n}\n";
    let mut w = ws(&[("p/a.go", SWITCH), ("goroot/src/fmt/print.go", fmt_src)]);
    let goroot = w.root.join("goroot");
    w.c = Checker::new(
        &w.root.to_string_lossy(),
        Arc::new(move |k: &str| (k == "GOROOT").then(|| goroot.clone())),
    );
    assert_eq!(w.def("p/a.go", "v.|S"), "p/a.go:S@6");
    assert_eq!(w.def("p/a.go", "|v.S"), "p/a.go:v@11");
    assert_eq!(w.type_at("p/a.go", "|v.S"), "Sq");
    assert_eq!(
        w.def("p/a.go", "v.|String()"),
        "goroot/src/fmt/print.go:String@4"
    );
    assert_eq!(w.type_at("p/a.go", "_ = |v\n\tcase nil"), "any");
    assert_eq!(w.def("p/a.go", "sq.|S"), "p/a.go:S@6");
    assert_eq!(w.def("p/a.go", "sh.|Area()"), "p/a.go:Area@5");
    assert_eq!(
        w.hover("p/a.go", "sh.|Area()"),
        "func (Shape) Area() float64"
    );
    assert_eq!(w.def("p/a.go", "return |a + 1"), "p/a.go:a@25");
    assert_eq!(w.def("p/a.go", "_ = |f(1)"), "p/a.go:f@25");
    assert_eq!(w.def("p/a.go", "l.|L"), "p/a.go:L@27");
    assert_eq!(w.hover("p/a.go", "_ = |k"), "const k untyped int = 8");
    assert_eq!(w.def("p/a.go", "break |outer"), "p/a.go:outer@32");
    assert_eq!(w.def("p/a.go", "_ = |x }()"), "p/a.go:x@10");
    assert_eq!(w.def("p/a.go", "case |fmt.Stringer"), "p/a.go:\"fmt\"@3");
    assert_eq!(w.hover("p/a.go", "case |fmt.Stringer"), "package fmt");
}

const LITS: &str = r#"package p

type Inner struct{ N int }
type Outer struct {
	In   Inner
	Ptrs []*Inner
	ByK  map[string]Inner
	Fn   func(int) Inner
}

var table = []Outer{
	{In: Inner{N: 1}, Ptrs: []*Inner{{N: 2}}},
	{ByK: map[string]Inner{"a": {N: 3}}},
}

var arr = [...]Inner{{N: 4}, {N: 5}}

func lits(o Outer) {
	_ = o.Fn(1).N
	_ = table[0].In.N
	_ = len(arr)
}
"#;

#[test]
fn composite_literals_and_func_fields() {
    let mut w = ws(&[("p/a.go", LITS)]);
    assert_eq!(w.def("p/a.go", "{|In: Inner"), "p/a.go:In@5");
    assert_eq!(w.def("p/a.go", "Inner{|N: 1}"), "p/a.go:N@3");
    assert_eq!(w.def("p/a.go", "{{|N: 2}}"), "p/a.go:N@3");
    assert_eq!(w.def("p/a.go", "\"a\": {|N: 3}"), "p/a.go:N@3");
    assert_eq!(w.def("p/a.go", "{{|N: 4}"), "p/a.go:N@3");
    assert_eq!(w.def("p/a.go", "{|ByK:"), "p/a.go:ByK@7");
    assert_eq!(w.def("p/a.go", "o.Fn(1).|N"), "p/a.go:N@3");
    assert_eq!(w.def("p/a.go", "table[0].In.|N"), "p/a.go:N@3");
    assert_eq!(w.type_at("p/a.go", "var |arr"), "[2]Inner");
    assert_eq!(w.hover("p/a.go", "o.|Fn(1)"), "field Fn func(int) Inner");
}

#[test]
fn packages_imports_tests_and_constraints() {
    let lib = "package lib\n\n// Thing does things.\ntype Thing struct{ N int }\n\nfunc Make() *Thing { return nil }\n";
    let linux = "//go:build linux\n\npackage lib\n\nfunc Plat() int { return 1 }\n";
    let darwin = "//go:build darwin\n\npackage lib\n\nfunc Plat() string { return \"\" }\n";
    let old = "// +build ignore\n\npackage lib\n\nfunc Make() int { return 0 }\n";
    let export_test = "package lib\n\nvar Internal = 1\n";
    let xtest = "package lib_test\n\nimport (\n\t\"example.com/m/lib\"\n\t. \"example.com/m/dot\"\n)\n\nvar _ = lib.Internal + Dotted\nvar t = lib.Make()\n";
    let main = "package main\n\nimport (\n\tl \"example.com/m/lib\"\n\t_ \"example.com/m/dot\"\n)\n\nfunc main() {\n\tx := l.Make()\n\t_ = x.N\n\t_ = l.Plat()\n}\n";
    let dot = "package dot\n\nconst Dotted = 2\n";
    let mut w = ws(&[
        ("lib/lib.go", lib),
        ("lib/plat_linux.go", linux),
        ("lib/plat_darwin.go", darwin),
        ("lib/old.go", old),
        ("lib/export_test.go", export_test),
        ("lib/lib_x_test.go", xtest),
        ("dot/dot.go", dot),
        ("cmd/main.go", main),
    ]);
    assert_eq!(w.def("cmd/main.go", "l.|Make()"), "lib/lib.go:Make@6");
    assert_eq!(w.def("cmd/main.go", "x.|N"), "lib/lib.go:N@4");
    assert_eq!(w.def("cmd/main.go", "|l.Make()"), "cmd/main.go:l@4");
    assert_eq!(w.hover("cmd/main.go", "|l.Make()"), "package l");
    // linux/amd64 build: plat_linux.go wins, old.go (+build ignore) is out.
    assert_eq!(
        w.def("cmd/main.go", "l.|Plat()"),
        "lib/plat_linux.go:Plat@5"
    );
    assert_eq!(
        w.def("lib/lib_x_test.go", "lib.|Internal"),
        "lib/export_test.go:Internal@3"
    );
    assert_eq!(
        w.def("lib/lib_x_test.go", "+ |Dotted"),
        "dot/dot.go:Dotted@3"
    );
    assert_eq!(w.type_at("lib/lib_x_test.go", "var |t ="), "*lib.Thing");
    // A file excluded by its constraints still resolves against its package.
    assert_eq!(
        w.def("lib/plat_darwin.go", "func |Plat"),
        "lib/plat_darwin.go:Plat@5"
    );
    let h =
        w.c.hover_at(&w.path("cmd/main.go"), at(main, "x := l.|Make"))
            .unwrap();
    assert_eq!(h.signature, "func Make() *lib.Thing");
    let info = w.c.package_of(&w.path("cmd/main.go")).unwrap();
    assert_eq!(info.import_path, "example.com/m/cmd");
    assert_eq!(info.imports, ["example.com/m/dot", "example.com/m/lib"]);
    let t =
        w.c.object_at(&w.path("lib/lib.go"), at(lib, "type |Thing"))
            .unwrap();
    assert_eq!(
        w.c.hover_at(&w.path("lib/lib.go"), at(lib, "type |Thing"))
            .unwrap()
            .doc,
        "Thing does things.\n"
    );
    let key = w.c.object_key(t);
    w.c.invalidate(&w.path("lib/lib.go"));
    let again = w.c.object_by_key(&key).unwrap();
    assert_eq!(w.c.object_key(again), key);
}

#[test]
fn overlays_invalidation_and_file_uses() {
    let a = "package p\n\ntype S struct{ F int }\n\nfunc f() {\n\ts := S{F: 1}\n\t_ = s.F\n}\n";
    let mut w = ws(&[("p/a.go", a)]);
    let path = w.path("p/a.go");
    let f_decl = w.c.object_at(&path, at(a, "{ |F int")).unwrap();
    let uses: Vec<_> =
        w.c.file_uses(&path)
            .into_iter()
            .filter(|(_, o)| *o == f_decl)
            .collect();
    assert_eq!(uses.len(), 3, "decl, composite key, selector");
    let local = w.c.object_at(&path, at(a, "|s := S")).unwrap();
    let info = w.c.object(local);
    assert!(info.local && info.kind == "var" && info.scope_span.is_some());
    // An unsaved buffer that renames the field.
    let edited = a
        .replace("F int", "G int")
        .replace("s.F", "s.G")
        .replace("{F: 1}", "{G: 1}");
    w.c.set_overlay(&path, Some(edited.clone()));
    let off = at(&edited, "s.|G");
    let d = w.c.definition_at(&path, off).unwrap();
    assert_eq!(&edited[d.span.start as usize..d.span.end as usize], "G");
    w.c.set_overlay(&path, None);
    assert_eq!(w.def("p/a.go", "s.|F"), "p/a.go:F@3");
}

#[test]
fn excluded_file_does_not_replace_its_directory_package() {
    let lib = "package lib\n\ntype T struct{ N int }\n";
    let triv = "//go:build ignore\n\npackage main\n\nfunc main() {}\n";
    let user = "package u\n\nimport \"example.com/m/lib\"\n\nfunc f(t lib.T) int { return t.N }\n";
    let mut w = ws(&[("lib/lib.go", lib), ("lib/triv.go", triv), ("u/u.go", user)]);
    let before = w.c.file_uses(&w.path("u/u.go")).len();
    assert_eq!(w.def("u/u.go", "t.|N"), "lib/lib.go:N@3");
    assert_eq!(w.def("lib/triv.go", "func |main"), "lib/triv.go:main@5");
    assert_eq!(w.c.file_uses(&w.path("u/u.go")).len(), before);
    assert_eq!(w.def("u/u.go", "t.|N"), "lib/lib.go:N@3");
    assert_eq!(w.def("lib/lib.go", "type |T"), "lib/lib.go:T@3");
}

#[test]
fn literal_interface_owners() {
    let src = "package p\n\ntype F struct{}\n\nfunc (F) IsBoolFlag() bool { return true }\nfunc (*F) Set(string) error { return nil }\n\nfunc g(v any) {\n\tif b, ok := v.(interface {\n\t\tIsBoolFlag() bool\n\t\tSet(string) error\n\t}); ok {\n\t\t_ = b.IsBoolFlag()\n\t}\n}\n";
    let mut w = ws(&[("p/a.go", src)]);
    let p = w.path("p/a.go");
    let m = w.c.object_at(&p, at(src, "b.|IsBoolFlag()")).unwrap();
    let names: Vec<String> =
        w.c.owner_interface_methods(m)
            .into_iter()
            .map(|x| x.0)
            .collect();
    assert_eq!(names, ["IsBoolFlag", "Set"]);
    let f = w.c.object_at(&p, at(src, "type |F")).unwrap();
    assert_eq!(w.c.implements_owner(f, m), Implements::Pointer);
    let concrete = w.c.object_at(&p, at(src, "func (F) |IsBoolFlag")).unwrap();
    assert!(w.c.owner_interface_methods(concrete).is_empty());
    assert_eq!(
        w.hover("p/a.go", "b.|IsBoolFlag()"),
        "func (interface) IsBoolFlag() bool"
    );
}

#[test]
fn builtins_follow_the_selected_toolchain() {
    let (goos, goarch) = crate::lang::go::build::current_goos_goarch();
    let builtin = "package builtin\n\ntype int int\n\nfunc len(v Type) int\n\ntype Type int\n";
    let tc = format!("cache/golang.org/toolchain@v0.0.1-go1.25.0.{goos}-{goarch}");
    let user = "package p\n\nfunc f(s []int) int { return len(s) }\n";
    let mut w = ws(&[
        ("go.mod", "module example.com/m\n\ngo 1.25.0\n"),
        ("p/a.go", user),
        ("goroot/VERSION", "go1.23.0\n"),
        ("goroot/src/runtime/r.go", "package runtime\n"),
        ("goroot/src/builtin/builtin.go", builtin),
        (&format!("{tc}/VERSION"), "go1.25.0\n"),
        (&format!("{tc}/src/runtime/r.go"), "package runtime\n"),
        (&format!("{tc}/src/builtin/builtin.go"), builtin),
    ]);
    let (goroot, cache) = (w.root.join("goroot"), w.root.join("cache"));
    w.c = Checker::new(
        &w.root.to_string_lossy(),
        Arc::new(move |k: &str| match k {
            "GOROOT" => Some(goroot.clone()),
            "GOMODCACHE" => Some(cache.clone()),
            _ => None,
        }),
    );
    assert_eq!(
        w.def("p/a.go", "return |len(s)"),
        format!("{tc}/src/builtin/builtin.go:len@5")
    );
    assert_eq!(w.hover("p/a.go", "return |len(s)"), "func len(v Type) int");
}
