//! Unit tests for Java navigation: lexing, scanning, every resolution rule,
//! hover, outline and cache invalidation, over small projects written to a
//! temporary directory.

use super::lex::{lex, Tok};
use super::query::{definition_sync, hover_sync, outline_sync};
use super::scan::{parse, DKind, TypeKind};
use std::path::{Path, PathBuf};

struct Ws {
    root: PathBuf,
}

impl Ws {
    fn new(name: &str, files: &[(&str, &str)]) -> Ws {
        let root = std::env::temp_dir().join(format!("lume-java-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (rel, text) in files {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, text).unwrap();
        }
        Ws {
            root: root.canonicalize().unwrap(),
        }
    }
    fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }
    fn text(&self, rel: &str) -> String {
        std::fs::read_to_string(self.path(rel)).unwrap()
    }
    /// UTF-16 offset of name inside the first occurrence of needle.
    fn offset(&self, rel: &str, needle: &str, name: &str) -> u32 {
        let t = self.text(rel);
        let at = t
            .find(needle)
            .unwrap_or_else(|| panic!("{needle:?} not in {rel}"))
            + needle.find(name).unwrap();
        t[..at].encode_utf16().count() as u32
    }
    fn line(&self, rel: &str, needle: &str) -> u32 {
        let t = self.text(rel);
        let at = t
            .find(needle)
            .unwrap_or_else(|| panic!("{needle:?} not in {rel}"));
        t[..at].matches('\n').count() as u32 + 1
    }
    /// (file relative to the root, line) of every location.
    fn def(&self, rel: &str, needle: &str, name: &str) -> Vec<(String, u32)> {
        let off = self.offset(rel, needle, name);
        let d = definition_sync(
            &self.root.to_string_lossy(),
            &self.path(rel).to_string_lossy(),
            Some(self.text(rel)),
            off,
        );
        assert!(!d.approximate);
        d.locations
            .iter()
            .map(|l| {
                let p = Path::new(&l.path);
                (
                    p.strip_prefix(&self.root)
                        .unwrap_or(p)
                        .to_string_lossy()
                        .to_string(),
                    l.line,
                )
            })
            .collect()
    }
    /// The first location is at decl_needle in decl_rel.
    fn expect(&self, rel: &str, needle: &str, name: &str, decl_rel: &str, decl_needle: &str) {
        let got = self.def(rel, needle, name);
        let want = (decl_rel.to_string(), self.line(decl_rel, decl_needle));
        assert_eq!(
            got.first(),
            Some(&want),
            "{name} in {needle:?}: got {got:?}"
        );
    }
    fn none(&self, rel: &str, needle: &str, name: &str) {
        let got = self.def(rel, needle, name);
        assert!(
            got.is_empty(),
            "{name} in {needle:?}: expected nothing, got {got:?}"
        );
    }
}

impl Drop for Ws {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

const SHAPE: &str = r#"package com.acme.model;

/**
 * A drawable {@code Shape}.
 *
 * Second paragraph.
 * @see Circle
 */
public abstract class Shape implements Named {
    protected String name;
    public static final int SIDES = 0;

    public abstract double area();

    public Shape scale(double f) { return this; }
    public Shape scale(double fx, double fy) { return this; }
    public Shape move(int dx) { return this; }
    public Shape move(String where) { return this; }

    public String getName() { return name; }

    public static class Builder {
        public Builder width(int w) { return this; }
        public Shape build() { return null; }
    }
}
"#;

const NAMED: &str = "package com.acme.model;\n\npublic interface Named {\n    String getName();\n    default String label() { return getName(); }\n}\n";

const CIRCLE: &str = r#"package com.acme.model;

public class Circle extends Shape {
    double r;
    public Circle(double r) { this.r = r; }
    public Circle() { this(1); }
    @Override public double area() { return r * r; }
    double diameter() { return super.area() + area(); }
}
"#;

const COLOR: &str = "package com.acme.model;\n\npublic enum Color {\n    RED,\n    GREEN;\n    public Color next() { return GREEN; }\n}\n";
const POINT: &str = "package com.acme.model;\n\npublic record Point(int x, int y) {\n    public double dist() { return x + y; }\n}\n";
const MARKER: &str = "package com.acme.model;\n\npublic @interface Marker {\n    String value() default \"\";\n    int level() default 1;\n}\n";
const MODEL_HELPER: &str =
    "package com.acme.model;\n\npublic class Helper {\n    public int model;\n}\n";
const APP_HELPER: &str = "package com.acme.app;\n\nclass Helper {\n    int app;\n}\n";

const STRINGS: &str = r#"package com.acme.util;

import java.util.List;

public final class Strings {
    public static final String EMPTY = "";
    public static String join(String a, String b) { return a + b; }
    public static <T> T first(List<T> xs) { return xs.get(0); }
    public static <T> Box<T> box(T v) { return new Box<>(v); }
}
"#;

const BOX: &str = "package com.acme.util;\n\npublic class Box<T> {\n    private T value;\n    public Box(T v) { value = v; }\n    public T get() { return value; }\n}\n";

const APP: &str = r#"package com.acme.app;

import com.acme.model.*;
import com.acme.model.Shape.Builder;
import com.acme.util.Box;
import com.acme.util.Strings;
import static com.acme.util.Strings.join;
import static com.acme.util.Strings.*;
import java.util.List;

@Marker(value = "x", level = 2)
public class App {
    private Shape shape;
    private int count;
    static class Inner { int depth; }

    String run(Shape shape, List<Circle> circles) {
        int count = 1;
        Circle c = new Circle(2.0);
        var c2 = new Circle();
        String s = join("a", "b") + EMPTY;
        double a = c.area();
        Shape scaled = shape.scale(2.0).scale(1.0, 2.0).move("up").move(3);
        Box<Circle> box = new Box<>(c);
        double d = box.get().diameter();
        Inner inner = new Inner();
        int depth = inner.depth;
        Color color = Color.RED;
        Point p = new Point(1, 2);
        int px = p.x();
        String label = c.label();
        Builder b = new Shape.Builder().width(3);
        double e = circles.get(0).area();
        circles.forEach(x -> x.diameter());
        switch (color) { case GREEN: break; default: break; }
        for (Circle each : circles) { each.area(); }
        String txt = """
            Circle c = text; c.area()
            """;
        char q = '"';
        // c.area() in a comment
        Strings.first(circles).diameter();
        c2.diameter();
        Helper h = new Helper();
        String str = String.valueOf(1);
        return this.shape.getName() + count + this.count + Shape.SIDES + h.app;
    }

    class Shadow {
        int count;
        int get() { return count; }
    }
}
"#;

const APP2: &str = r#"package com.acme.app;

import com.acme.model.Helper;
import com.acme.model.*;

class App2 {
    static class Color { int own; }
    Color color;
    Helper helper;
    int use() { return color.own + helper.model; }
}
"#;

fn project(name: &str) -> Ws {
    Ws::new(
        name,
        &[
            ("src/main/java/com/acme/model/Shape.java", SHAPE),
            ("src/main/java/com/acme/model/Named.java", NAMED),
            ("src/main/java/com/acme/model/Circle.java", CIRCLE),
            ("src/main/java/com/acme/model/Color.java", COLOR),
            ("src/main/java/com/acme/model/Point.java", POINT),
            ("src/main/java/com/acme/model/Marker.java", MARKER),
            ("src/main/java/com/acme/model/Helper.java", MODEL_HELPER),
            ("src/main/java/com/acme/util/Strings.java", STRINGS),
            ("src/main/java/com/acme/util/Box.java", BOX),
            ("src/main/java/com/acme/app/App.java", APP),
            ("src/main/java/com/acme/app/App2.java", APP2),
            ("src/main/java/com/acme/app/Helper.java", APP_HELPER),
        ],
    )
}

const A: &str = "src/main/java/com/acme/app/App.java";
const M: &str = "src/main/java/com/acme/model/";

fn model(f: &str) -> String {
    format!("{M}{f}")
}

#[test]
fn lexer_keeps_comments_strings_text_blocks_and_chars_apart() {
    let src = "a /* b */ \"c\\\"d\" \"\"\"\n e \"\"\" 'f' '\\'' @Ann x->y Map<List<T>> // g\n h";
    let lx = lex(src);
    let kinds: Vec<(Tok, &str)> = lx
        .tokens
        .iter()
        .map(|t| (t.kind, &src[t.start as usize..t.end as usize]))
        .collect();
    assert_eq!(lx.comments.len(), 2);
    assert!(kinds.contains(&(Tok::Str, "\"c\\\"d\"")));
    assert!(kinds.contains(&(Tok::Str, "\"\"\"\n e \"\"\"")));
    assert!(kinds.contains(&(Tok::Char, "'f'")));
    assert!(kinds.contains(&(Tok::Char, "'\\''")));
    assert!(kinds.contains(&(Tok::Op, "->")));
    // Every '>' closes one generic bracket.
    assert_eq!(kinds.iter().filter(|k| k.1 == ">").count(), 2);
    let idents: Vec<&str> = kinds
        .iter()
        .filter(|k| k.0 == Tok::Ident)
        .map(|k| k.1)
        .collect();
    assert_eq!(idents, ["a", "Ann", "x", "y", "Map", "List", "T", "h"]);
}

#[test]
fn scanner_finds_types_members_params_and_locals() {
    let m = parse(APP.to_string());
    assert_eq!(m.package, "com.acme.app");
    assert_eq!(m.imports.len(), 7);
    assert!(m.imports.iter().any(|i| i.is_static && i.wildcard));
    let names: Vec<(&str, TypeKind)> = m.types.iter().map(|t| (t.name.as_str(), t.kind)).collect();
    assert!(names.contains(&("App", TypeKind::Class)));
    assert!(names.contains(&("Inner", TypeKind::Class)));
    assert!(names.contains(&("Shadow", TypeKind::Class)));
    let decl = |n: &str, k: DKind| m.decls.iter().any(|d| d.name == n && d.kind == k);
    assert!(decl("shape", DKind::Field) && decl("shape", DKind::Param));
    assert!(decl("circles", DKind::Param));
    assert!(decl("run", DKind::Method));
    for local in ["count", "c", "c2", "box", "each", "txt", "q"] {
        assert!(decl(local, DKind::Local), "local {local}");
    }
    assert!(decl("x", DKind::Param), "lambda parameter");
    let c2 = m.decls.iter().find(|d| d.name == "c2").unwrap();
    assert!(c2.is_var);
    let box_ty = m
        .decls
        .iter()
        .find(|d| d.name == "box")
        .unwrap()
        .ty
        .clone()
        .unwrap();
    assert_eq!(box_ty.last(), "Box");
    assert_eq!(box_ty.args[0].last(), "Circle");
    // Nothing inside the text block, char literal or comment is a declaration.
    assert_eq!(m.decls.iter().filter(|d| d.name == "c").count(), 1);

    let s = parse("class G<T extends Comparable<T>> { <U> java.util.List<U>[] all(T[] xs, int... rest) { return null; } enum E { A { void f() {} }, B } record R(int a) {} @interface N { int v(); } G() {} }".into());
    let all = s.decls.iter().find(|d| d.name == "all").unwrap();
    assert_eq!(all.type_params[0].name, "U");
    assert_eq!(all.ty.as_ref().unwrap().dims, 1);
    assert!(all.varargs);
    assert_eq!(all.params.len(), 2);
    assert!(s
        .decls
        .iter()
        .any(|d| d.name == "G" && d.kind == DKind::Ctor));
    assert!(s
        .decls
        .iter()
        .any(|d| d.name == "A" && d.kind == DKind::EnumConst));
    assert!(s
        .decls
        .iter()
        .any(|d| d.name == "a" && d.kind == DKind::RecordComp));
    assert!(s
        .types
        .iter()
        .any(|t| t.name == "N" && t.kind == TypeKind::Annotation));
    assert!(s.types.iter().any(|t| t.kind == TypeKind::Anonymous));
    assert_eq!(
        s.types[0].type_params[0].bound.as_ref().unwrap().last(),
        "Comparable"
    );
}

#[test]
fn scopes_locals_params_and_fields_shadow_in_order() {
    let w = project("scopes");
    // A local shadows the field; this.count is the field.
    w.expect(A, "+ count +", "count", A, "int count = 1;");
    w.expect(A, "this.count", "count", A, "private int count;");
    // A parameter shadows the field; this.shape is the field.
    w.expect(A, "shape.scale(2.0)", "shape", A, "String run(Shape shape");
    w.expect(A, "this.shape.getName", "shape", A, "private Shape shape;");
    // A field of a nested class shadows the outer method's local.
    w.expect(A, "return count; }", "count", A, "        int count;\n");
    w.expect(A, "each.area()", "each", A, "for (Circle each");
    w.expect(A, "x.diameter()", "x", A, "forEach(x ->");
    // Clicking a declaration answers itself.
    w.expect(A, " c = new", "c", A, "Circle c = new");
}

#[test]
fn class_names_resolve_nested_file_import_package_wildcard_then_java_lang() {
    let w = project("classes");
    w.expect(A, "Inner inner", "Inner", A, "static class Inner");
    w.expect(
        A,
        "private Shape shape",
        "Shape",
        &model("Shape.java"),
        "public abstract class Shape",
    );
    w.expect(
        A,
        "Box<Circle> box",
        "Box",
        "src/main/java/com/acme/util/Box.java",
        "public class Box",
    );
    w.expect(
        A,
        "Builder b =",
        "Builder",
        &model("Shape.java"),
        "public static class Builder",
    );
    // Same package wins over an on-demand import.
    w.expect(
        A,
        "Helper h =",
        "Helper",
        "src/main/java/com/acme/app/Helper.java",
        "class Helper",
    );
    w.expect(
        A,
        "h.app",
        "app",
        "src/main/java/com/acme/app/Helper.java",
        "int app;",
    );
    // A nested class wins over an on-demand import; a single-type import
    // wins over the same package.
    let a2 = "src/main/java/com/acme/app/App2.java";
    w.expect(a2, "Color color;", "Color", a2, "static class Color");
    w.expect(a2, "color.own", "own", a2, "int own;");
    w.expect(
        a2,
        "Helper helper;",
        "Helper",
        &model("Helper.java"),
        "public class Helper",
    );
    w.expect(
        a2,
        "helper.model",
        "model",
        &model("Helper.java"),
        "public int model;",
    );
    // java.lang is outside the workspace: nothing (the viewer searches).
    w.none(A, "String s =", "String");
    w.none(A, "String.valueOf", "valueOf");
    // Imports, annotations and annotation elements.
    w.expect(
        A,
        "import com.acme.util.Box;",
        "Box",
        "src/main/java/com/acme/util/Box.java",
        "public class Box",
    );
    w.expect(
        A,
        "@Marker",
        "Marker",
        &model("Marker.java"),
        "public @interface Marker",
    );
    w.expect(
        A,
        "level = 2",
        "level",
        &model("Marker.java"),
        "int level()",
    );
    w.none(A, "package com.acme.app;", "acme");
}

#[test]
fn static_imports_single_then_on_demand() {
    let w = project("statics");
    let s = "src/main/java/com/acme/util/Strings.java";
    w.expect(A, "join(\"a\"", "join", s, "public static String join");
    w.expect(A, "+ EMPTY;", "EMPTY", s, "EMPTY =");
    w.expect(
        A,
        "import static com.acme.util.Strings.join;",
        "join",
        s,
        "public static String join",
    );
}

#[test]
fn members_follow_declared_receiver_types() {
    let w = project("members");
    let circle = model("Circle.java");
    let shape = model("Shape.java");
    w.expect(
        A,
        "c.area()",
        "area",
        &circle,
        "@Override public double area()",
    );
    // var with new X() is inferred.
    w.expect(A, "c2.diameter()", "diameter", &circle, "double diameter()");
    // Chains: a method's return type, generics substituted.
    w.expect(
        A,
        "box.get().diameter()",
        "diameter",
        &circle,
        "double diameter()",
    );
    w.expect(
        A,
        "box.get()",
        "get",
        "src/main/java/com/acme/util/Box.java",
        "public T get()",
    );
    // Inferred method type variable and a JDK List<T>.get.
    w.expect(
        A,
        "Strings.first(circles).diameter()",
        "diameter",
        &circle,
        "double diameter()",
    );
    w.expect(
        A,
        "circles.get(0).area()",
        "area",
        &circle,
        "@Override public double area()",
    );
    w.expect(A, "inner.depth", "depth", A, "int depth;");
    w.expect(A, "Color.RED", "RED", &model("Color.java"), "RED,");
    w.expect(A, "case GREEN", "GREEN", &model("Color.java"), "GREEN;");
    w.expect(A, "p.x()", "x", &model("Point.java"), "int x");
    w.expect(A, "Shape.SIDES", "SIDES", &shape, "SIDES = 0");
    w.expect(
        A,
        "this.shape.getName",
        "getName",
        &shape,
        "public String getName()",
    );
    // Up through extends / implements.
    w.expect(
        A,
        "c.label()",
        "label",
        &model("Named.java"),
        "default String label()",
    );
    w.expect(
        CIRCLE_PATH,
        "super.area()",
        "area",
        &shape,
        "public abstract double area();",
    );
    w.expect(
        CIRCLE_PATH,
        "+ area()",
        "area",
        CIRCLE_PATH,
        "@Override public double area()",
    );
    w.expect(CIRCLE_PATH, "this.r = r", "r", CIRCLE_PATH, "double r;");
    w.expect(
        A,
        "new Shape.Builder().width(3)",
        "width",
        &shape,
        "public Builder width",
    );
    // Strings, text blocks, chars and comments are not code.
    let t = w.def(A, "Circle c = text; c.area()", "area");
    assert!(t.is_empty());
    assert!(w.def(A, "// c.area() in a comment", "area").is_empty());
}

const CIRCLE_PATH: &str = "src/main/java/com/acme/model/Circle.java";

#[test]
fn overloads_by_argument_count_then_types() {
    let w = project("overloads");
    let shape = model("Shape.java");
    w.expect(
        A,
        "scale(2.0)",
        "scale",
        &shape,
        "public Shape scale(double f)",
    );
    w.expect(
        A,
        "scale(1.0, 2.0)",
        "scale",
        &shape,
        "public Shape scale(double fx",
    );
    w.expect(
        A,
        "move(\"up\")",
        "move",
        &shape,
        "public Shape move(String where)",
    );
    w.expect(A, "move(3)", "move", &shape, "public Shape move(int dx)");
    // Constructors by argument count.
    let circle = model("Circle.java");
    w.expect(
        A,
        "new Circle(2.0)",
        "Circle",
        &circle,
        "public Circle(double r)",
    );
    w.expect(A, "new Circle();", "Circle", &circle, "public Circle() {");
    // No constructor declared: the class (implicit default constructor).
    w.expect(A, "new Inner()", "Inner", A, "static class Inner");
    // An ambiguous overload answers every candidate.
    let off = w.offset(A, "move(3)", "move");
    let text = w.text(A).replacen("move(3)", "move(z)", 1);
    let d = definition_sync(
        &w.root.to_string_lossy(),
        &w.path(A).to_string_lossy(),
        Some(text),
        off,
    );
    assert_eq!(d.locations.len(), 2);
}

#[test]
fn hover_shows_signature_and_first_javadoc_paragraph() {
    let w = project("hover");
    let off = w.offset(A, "private Shape shape", "Shape");
    let h = hover_sync(
        &w.root.to_string_lossy(),
        &w.path(A).to_string_lossy(),
        Some(w.text(A)),
        off,
    )
    .unwrap();
    assert_eq!(h.signature, "public abstract class Shape implements Named");
    assert_eq!(h.doc.as_deref(), Some("A drawable Shape."));
    assert_eq!(h.kind, "class");
    let off = w.offset(A, "scale(1.0, 2.0)", "scale");
    let h = hover_sync(
        &w.root.to_string_lossy(),
        &w.path(A).to_string_lossy(),
        Some(w.text(A)),
        off,
    )
    .unwrap();
    assert_eq!(h.signature, "public Shape scale(double fx, double fy)");
    let off = w.offset(A, "+ count +", "count");
    let h = hover_sync(
        &w.root.to_string_lossy(),
        &w.path(A).to_string_lossy(),
        Some(w.text(A)),
        off,
    )
    .unwrap();
    assert_eq!(h.signature, "int count");
    assert_eq!(h.kind, "local");
}

#[test]
fn outline_lists_types_and_members_in_order() {
    let o = outline_sync("Shape.java", SHAPE.to_string());
    let rows: Vec<String> = o
        .iter()
        .map(|s| format!("{}{} {}", "  ".repeat(s.depth as usize), s.kind, s.name))
        .collect();
    assert_eq!(
        rows,
        [
            "class Shape",
            "  field name",
            "  constant SIDES",
            "  method area",
            "  method scale",
            "  method scale",
            "  method move",
            "  method move",
            "  method getName",
            "  class Builder",
            "    method width",
            "    method build",
        ]
    );
    assert_eq!(o[0].line, 9);
}

#[test]
fn edits_on_disk_and_new_files_are_picked_up() {
    let w = project("mtime");
    let circle = model("Circle.java");
    w.expect(
        A,
        "c.area()",
        "area",
        &circle,
        "@Override public double area()",
    );
    // Move area() down two lines: the cached model is stale by mtime / size.
    let moved = CIRCLE.replace(
        "    @Override public double area()",
        "\n\n    @Override public double area()",
    );
    std::fs::write(w.path(&circle), &moved).unwrap();
    w.expect(
        A,
        "c.area()",
        "area",
        &circle,
        "@Override public double area()",
    );
    assert_eq!(w.def(A, "c.area()", "area")[0].1, 9);
    // A new file in a new package is indexed once its directory changed.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let src = "package com.acme.extra;\n\npublic class Extra {}\n";
    std::fs::create_dir_all(w.path("src/main/java/com/acme/extra")).unwrap();
    std::fs::write(w.path("src/main/java/com/acme/extra/Extra.java"), src).unwrap();
    let user = "src/main/java/com/acme/app/User.java";
    std::fs::write(
        w.path(user),
        "package com.acme.app;\n\nimport com.acme.extra.Extra;\n\nclass User { Extra e; }\n",
    )
    .unwrap();
    w.expect(
        user,
        "Extra e;",
        "Extra",
        "src/main/java/com/acme/extra/Extra.java",
        "public class Extra",
    );
    // Unsaved text overlays the file: the new local is found.
    let text = w
        .text(user)
        .replace("Extra e; }", "Extra e; void f() { int k = 1; k++; } }");
    let off = {
        let at = text.find("k++").unwrap();
        text[..at].encode_utf16().count() as u32
    };
    let d = definition_sync(
        &w.root.to_string_lossy(),
        &w.path(user).to_string_lossy(),
        Some(text),
        off,
    );
    assert_eq!(d.locations.first().map(|l| l.line), Some(5));
}

#[test]
fn source_roots_without_maven_layout_use_the_package_declaration() {
    let w = Ws::new(
        "roots",
        &[
            (
                "lib/a/b/Base.java",
                "package a.b;\n\npublic class Base { public void hi() {} }\n",
            ),
            (
                "app/Main.java",
                "import a.b.Base;\n\nclass Main { void m(Base x) { x.hi(); } }\n",
            ),
        ],
    );
    w.expect(
        "app/Main.java",
        "x.hi()",
        "hi",
        "lib/a/b/Base.java",
        "public void hi()",
    );
    w.expect(
        "app/Main.java",
        "import a.b.Base;",
        "Base",
        "lib/a/b/Base.java",
        "public class Base",
    );
}

#[cfg(test)]
mod debug {
    use super::super::query::definition_sync;
    use std::path::Path;

    /// JAVA_SITES="rel/File.java:line:col;..." (paths under tests/java-eval/private).
    #[test]
    #[ignore]
    fn debug_sites() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .canonicalize()
            .unwrap();
        let private = repo.join("tests/java-eval/private");
        let sites = std::env::var("JAVA_SITES").unwrap_or_default();
        for s in sites.split(';').filter(|s| !s.is_empty()) {
            let mut it = s.rsplitn(3, ':');
            let col: usize = it.next().unwrap().parse().unwrap();
            let line: usize = it.next().unwrap().parse().unwrap();
            let rel = it.next().unwrap();
            let file = private.join(rel);
            let text = std::fs::read_to_string(&file).unwrap();
            let l = text.lines().nth(line - 1).unwrap_or("");
            let before: usize = text
                .lines()
                .take(line - 1)
                .map(|x| x.encode_utf16().count() + 1)
                .sum();
            let off = before
                + l.chars()
                    .take(col - 1)
                    .map(|c| c.len_utf16())
                    .sum::<usize>();
            let proj = private.join(Path::new(rel).components().next().unwrap());
            let d = definition_sync(
                &proj.to_string_lossy(),
                &file.to_string_lossy(),
                Some(text.clone()),
                off as u32,
            );
            println!("\n{s}\n  {}", l.trim());
            for loc in &d.locations {
                println!(
                    "  -> {}:{} {}",
                    loc.path.trim_start_matches(&*private.to_string_lossy()),
                    loc.line,
                    loc.signature.clone().unwrap_or_default()
                );
            }
        }
    }
}
