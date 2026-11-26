//! Parser unit tests (inline snippets) and the opt-in GOROOT sweep.

use super::walk::{walk_file, Visitor};
use super::*;

/// Identifier spans must slice to their names.
pub(super) fn check_idents(src: &str, file: &File) -> Vec<String> {
    struct V<'s> {
        src: &'s str,
        bad: Vec<String>,
    }
    impl<'f> Visitor<'f> for V<'_> {
        fn visit_ident(&mut self, ident: &'f Ident) {
            if ident.span.text(self.src) != ident.name {
                self.bad.push(format!("{:?} {:?}", ident.name, ident.span));
            }
        }
    }
    let mut v = V {
        src,
        bad: Vec::new(),
    };
    walk_file(file, &mut v);
    for e in &file.exprs {
        if e.span.start > e.span.end || e.span.end > file.len {
            v.bad.push(format!("expr span {:?}", e.span));
        }
        for c in expr_children(e) {
            let cs = file.expr(c).span;
            if cs.start < e.span.start || cs.end > e.span.end {
                v.bad
                    .push(format!("child {:?} outside {:?} {:?}", cs, e.span, e.kind));
            }
        }
    }
    for s in &file.stmts {
        let mut kids: Vec<Span> = Vec::new();
        match &s.kind {
            StmtKind::Labeled { stmt, .. } => kids.push(file.stmt(*stmt).span),
            StmtKind::Block(b) => kids.push(b.span),
            StmtKind::If {
                then, els, cond, ..
            } => {
                kids.push(then.span);
                kids.push(file.expr(*cond).span);
                kids.extend(els.map(|e| file.stmt(e).span));
            }
            StmtKind::For { body, .. } | StmtKind::Range { body, .. } => kids.push(body.span),
            StmtKind::Switch { body, .. }
            | StmtKind::TypeSwitch { body, .. }
            | StmtKind::Select { body, .. } => kids.push(*body),
            StmtKind::Expr(e) => kids.push(file.expr(*e).span),
            _ => {}
        }
        for k in kids {
            if k.start < s.span.start || k.end > s.span.end {
                v.bad
                    .push(format!("stmt child {:?} outside {:?}", k, s.span));
            }
        }
    }
    v.bad
}

fn go_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            go_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "go") {
            out.push(p);
        }
    }
}

/// LUME_GOROOT_SWEEP=/path/to/goroot/src cargo test --release --lib goroot_sweep -- --nocapture
#[test]
fn goroot_sweep() {
    let Ok(root) = std::env::var("LUME_GOROOT_SWEEP") else {
        return;
    };
    let mut files = Vec::new();
    go_files(std::path::Path::new(&root), &mut files);
    files.sort();
    let sources: Vec<(std::path::PathBuf, String)> = files
        .into_iter()
        .filter_map(|p| {
            std::fs::read(&p)
                .ok()
                .map(|b| (p, String::from_utf8_lossy(&b).into_owned()))
        })
        .collect();
    let bytes: usize = sources.iter().map(|(_, s)| s.len()).sum();
    let mut panics = 0;
    let mut with_errors = Vec::new();
    let mut span_bad = 0;
    let t = std::time::Instant::now();
    for (path, src) in &sources {
        match std::panic::catch_unwind(|| parse_file(src)) {
            Ok(file) => {
                if !file.errors.is_empty() {
                    with_errors.push((path.clone(), file.errors[0].clone(), file.errors.len()));
                }
                let bad = check_idents(src, &file);
                if !bad.is_empty() {
                    span_bad += 1;
                    eprintln!("SPAN {} {:?}", path.display(), &bad[..bad.len().min(3)]);
                }
            }
            Err(_) => {
                panics += 1;
                eprintln!("PANIC {}", path.display());
            }
        }
    }
    let total = t.elapsed();
    // mutation pass: every 7th file with a few byte ranges removed (edits
    // in progress) must still parse without panics or broken spans
    let mut mutated = 0;
    let mut seed: u64 = 0x2545f4914f6cdd1d;
    for (path, src) in sources.iter().step_by(7) {
        for _ in 0..4 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            if src.is_empty() {
                break;
            }
            let mut at = (seed % src.len() as u64) as usize;
            while !src.is_char_boundary(at) {
                at -= 1;
            }
            let mut end = (at + 1 + (seed >> 32) as usize % 24).min(src.len());
            while !src.is_char_boundary(end) {
                end -= 1;
            }
            let m = format!("{}{}", &src[..at], &src[end..]);
            match std::panic::catch_unwind(|| parse_file(&m)) {
                Ok(file) => {
                    let bad = check_idents(&m, &file);
                    if !bad.is_empty() {
                        span_bad += 1;
                        eprintln!(
                            "MSPAN {} cut {at}..{end} {:?}",
                            path.display(),
                            &bad[..bad.len().min(2)]
                        );
                    }
                }
                Err(_) => {
                    panics += 1;
                    eprintln!("MPANIC {} cut {at}..{end}", path.display());
                }
            }
            mutated += 1;
        }
    }
    eprintln!("mutated={mutated}");
    // pure parse throughput, second pass
    let t = std::time::Instant::now();
    for (_, src) in &sources {
        std::hint::black_box(parse_file(src));
    }
    let secs = t.elapsed().as_secs_f64();
    let only_testdata = with_errors
        .iter()
        .filter(|(p, ..)| !p.to_string_lossy().contains("testdata"))
        .count();
    for (p, e, n) in &with_errors {
        let line = sources
            .iter()
            .find(|(q, _)| q == p)
            .map(|(_, s)| LineIndex::new(s).line(e.span.start) + 1)
            .unwrap_or(0);
        eprintln!("ERR {}:{} {} (+{})", p.display(), line, e.message, n - 1);
    }
    eprintln!(
        "files={} bytes={} panics={} files_with_errors={} (outside testdata: {}) span_bad={} first_pass={:?} throughput={:.1} MB/s",
        sources.len(),
        bytes,
        panics,
        with_errors.len(),
        only_testdata,
        span_bad,
        total,
        bytes as f64 / 1e6 / secs
    );
    assert_eq!(panics, 0);
    assert_eq!(span_bad, 0);
}

// ---- compact printer used by the assertions ----------------------------

fn ex(f: &File, id: ExprId) -> String {
    let o = |e: Option<ExprId>| e.map_or("_".to_string(), |e| ex(f, e));
    let list = |v: &[ExprId]| v.iter().map(|&e| ex(f, e)).collect::<Vec<_>>().join(" ");
    match &f.expr(id).kind {
        ExprKind::Bad => "BAD".into(),
        ExprKind::Ident(i) => i.name.clone(),
        ExprKind::BasicLit(l) => l.raw.clone(),
        ExprKind::CompositeLit { ty, elts, .. } => {
            format!("(lit {} {})", o(*ty), list(elts)).replace(" )", ")")
        }
        ExprKind::FuncLit { ty, body } => format!("(funclit {} #{})", ft(f, ty), body.stmts.len()),
        ExprKind::Paren(x) => format!("(paren {})", ex(f, *x)),
        ExprKind::Selector { x, sel } => format!("{}.{}", ex(f, *x), sel.name),
        ExprKind::Index { x, indices } => format!("(index {} {})", ex(f, *x), list(indices)),
        ExprKind::Slice {
            x,
            low,
            high,
            max,
            three,
        } => {
            format!(
                "(slice {} {} {}{})",
                ex(f, *x),
                o(*low),
                o(*high),
                if *three {
                    format!(" {}", o(*max))
                } else {
                    String::new()
                }
            )
        }
        ExprKind::TypeAssert { x, ty } => format!(
            "(assert {} {})",
            ex(f, *x),
            ty.map_or("type".into(), |t| ex(f, t))
        ),
        ExprKind::Call {
            fun,
            args,
            ellipsis,
        } => {
            format!(
                "(call {}{}{}{})",
                ex(f, *fun),
                if args.is_empty() { "" } else { " " },
                list(args),
                if ellipsis.is_some() { " ..." } else { "" }
            )
        }
        ExprKind::Star(x) => format!("(* {})", ex(f, *x)),
        ExprKind::Unary { op, x } => format!("({:?} {})", op, ex(f, *x)),
        ExprKind::Binary { op, x, y, .. } => format!("({:?} {} {})", op, ex(f, *x), ex(f, *y)),
        ExprKind::KeyValue { key, value } => format!("(kv {} {})", ex(f, *key), ex(f, *value)),
        ExprKind::Ellipsis(x) => format!("(... {})", o(*x)),
        ExprKind::ArrayType { len, elem } => format!(
            "[{}]{}",
            len.map_or(String::new(), |l| ex(f, l)),
            ex(f, *elem)
        ),
        ExprKind::StructType(fl) => format!("(struct {})", fields(f, fl)),
        ExprKind::FuncType(t) => format!("(func {})", ft(f, t)),
        ExprKind::InterfaceType(fl) => format!("(interface {})", fields(f, fl)),
        ExprKind::MapType { key, value } => format!("(map {} {})", ex(f, *key), ex(f, *value)),
        ExprKind::ChanType { dir, value } => format!(
            "(chan{} {})",
            match dir {
                ChanDir::Both => "",
                ChanDir::Send => "<-",
                ChanDir::Recv => "-recv",
            },
            ex(f, *value)
        ),
    }
}

fn fields(f: &File, fl: &FieldList) -> String {
    fl.list
        .iter()
        .map(|fd| {
            let names: Vec<&str> = fd.names.iter().map(|n| n.name.as_str()).collect();
            let tag = fd
                .tag
                .as_ref()
                .map_or(String::new(), |t| format!(" {}", t.raw));
            if names.is_empty() {
                format!("{}{}", ex(f, fd.ty), tag)
            } else {
                format!("{} {}{}", names.join(","), ex(f, fd.ty), tag)
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn ft(f: &File, t: &FuncType) -> String {
    let tp = t
        .type_params
        .as_ref()
        .map_or(String::new(), |tp| format!("[{}]", fields(f, tp)));
    let res = t
        .results
        .as_ref()
        .map_or(String::new(), |r| format!(" -> {}", fields(f, r)));
    format!("{}({}){}", tp, fields(f, &t.params), res)
}

fn st(f: &File, id: StmtId) -> String {
    let o = |e: Option<StmtId>| e.map_or("_".to_string(), |s| st(f, s));
    let oe = |e: Option<ExprId>| e.map_or("_".to_string(), |e| ex(f, e));
    let list = |v: &[ExprId]| v.iter().map(|&e| ex(f, e)).collect::<Vec<_>>().join(" ");
    let block = |b: &Block| {
        format!(
            "{{{}}}",
            b.stmts
                .iter()
                .map(|&s| st(f, s))
                .collect::<Vec<_>>()
                .join("; ")
        )
    };
    let clauses = |cs: &[CaseClause]| {
        cs.iter()
            .map(|c| {
                let body = c
                    .body
                    .iter()
                    .map(|&s| st(f, s))
                    .collect::<Vec<_>>()
                    .join("; ");
                if c.default {
                    format!("default: {body}")
                } else {
                    format!("case {}: {body}", list(&c.list))
                        .trim_end()
                        .to_string()
                }
            })
            .collect::<Vec<_>>()
            .join(" | ")
    };
    match &f.stmt(id).kind {
        StmtKind::Bad => "BAD".into(),
        StmtKind::Decl(g) => format!("decl {:?} {}", g.kind, g.specs.len()),
        StmtKind::Empty => "empty".into(),
        StmtKind::Labeled { label, stmt } => format!("{}: {}", label.name, st(f, *stmt)),
        StmtKind::Expr(e) => ex(f, *e),
        StmtKind::Send { chan, value } => format!("{} <- {}", ex(f, *chan), ex(f, *value)),
        StmtKind::IncDec { x, inc } => format!("{}{}", ex(f, *x), if *inc { "++" } else { "--" }),
        StmtKind::Assign { lhs, op, rhs, .. } => format!("{} {:?} {}", list(lhs), op, list(rhs)),
        StmtKind::Go(e) => format!("go {}", ex(f, *e)),
        StmtKind::Defer(e) => format!("defer {}", ex(f, *e)),
        StmtKind::Return(v) => format!("return {}", list(v)).trim_end().to_string(),
        StmtKind::Branch { kind, label } => format!(
            "{:?} {}",
            kind,
            label.as_ref().map_or("", |l| l.name.as_str())
        )
        .trim_end()
        .to_string(),
        StmtKind::Block(b) => block(b),
        StmtKind::If {
            init,
            cond,
            then,
            els,
        } => format!(
            "if {} ; {} {} else {}",
            o(*init),
            ex(f, *cond),
            block(then),
            o(*els)
        ),
        StmtKind::Switch {
            init,
            tag,
            clauses: c,
            ..
        } => format!("switch {} ; {} [{}]", o(*init), oe(*tag), clauses(c)),
        StmtKind::TypeSwitch {
            init,
            bind,
            x,
            clauses: c,
            ..
        } => {
            format!(
                "typeswitch {} ; {} := {} [{}]",
                o(*init),
                bind.as_ref().map_or("_", |b| b.name.as_str()),
                ex(f, *x),
                clauses(c)
            )
        }
        StmtKind::Select { clauses, .. } => format!(
            "select [{}]",
            clauses
                .iter()
                .map(|c| format!(
                    "{}: {}",
                    o(c.comm),
                    c.body
                        .iter()
                        .map(|&s| st(f, s))
                        .collect::<Vec<_>>()
                        .join("; ")
                ))
                .collect::<Vec<_>>()
                .join(" | ")
        ),
        StmtKind::For {
            init,
            cond,
            post,
            body,
        } => format!(
            "for {} ; {} ; {} {}",
            o(*init),
            oe(*cond),
            o(*post),
            block(body)
        ),
        StmtKind::Range {
            key,
            value,
            tok,
            x,
            body,
        } => format!(
            "range {} {} {:?} {} {}",
            oe(*key),
            oe(*value),
            tok,
            ex(f, *x),
            block(body)
        ),
    }
}

// ---- helpers -----------------------------------------------------------

fn parse_ok(src: &str) -> File {
    let f = parse_file(src);
    assert!(
        f.errors.is_empty(),
        "unexpected errors {:?} in\n{src}",
        f.errors
    );
    assert!(
        check_idents(src, &f).is_empty(),
        "ident spans {:?}",
        check_idents(src, &f)
    );
    f
}

fn body(code: &str) -> Vec<String> {
    let code: String = code.lines().map(|l| format!("\t{l}\n")).collect();
    let src = format!("package p\nfunc f() {{\n{code}}}\n");
    let f = parse_ok(&src);
    let Decl::Func(fd) = &f.decls[0] else {
        panic!("no func")
    };
    fd.body
        .as_ref()
        .unwrap()
        .stmts
        .iter()
        .map(|&s| st(&f, s))
        .collect()
}

fn expr(code: &str) -> String {
    let src = format!("package p\nvar _ = {code}\n");
    let f = parse_ok(&src);
    let Decl::Gen(g) = &f.decls[0] else { panic!() };
    let Spec::Value(v) = &g.specs[0] else {
        panic!()
    };
    ex(&f, v.values[0])
}

/// name[tparams] (=) type of every type spec.
fn types(src: &str) -> Vec<String> {
    let f = parse_ok(&format!("package p\n{src}\n"));
    let mut out = Vec::new();
    for d in &f.decls {
        if let Decl::Gen(g) = d {
            for s in &g.specs {
                if let Spec::Type(t) = s {
                    let tp = t
                        .type_params
                        .as_ref()
                        .map_or(String::new(), |tp| format!("[{}]", fields(&f, tp)));
                    out.push(format!(
                        "{}{} {}{}",
                        t.name.name,
                        tp,
                        if t.alias { "= " } else { "" },
                        ex(&f, t.ty)
                    ));
                }
            }
        }
    }
    out
}

fn funcs(src: &str) -> Vec<String> {
    let f = parse_ok(&format!("package p\n{src}\n"));
    f.decls
        .iter()
        .filter_map(|d| match d {
            Decl::Func(fd) => Some(format!(
                "{}{} {}",
                fd.recv
                    .as_ref()
                    .map_or(String::new(), |r| format!("({}) ", fields(&f, r))),
                fd.name.name,
                ft(&f, &fd.ty)
            )),
            _ => None,
        })
        .collect()
}

// ---- lexer and positions -----------------------------------------------

#[test]
fn literals_and_semicolons() {
    assert_eq!(
        expr("0x1p-2 + 1_000 + .5 + 1e9i + 0o17 + 0b1"),
        "(Add (Add (Add (Add (Add 0x1p-2 1_000) .5) 1e9i) 0o17) 0b1)"
    );
    assert_eq!(expr(r"'\'' + 'x'"), r"(Add '\'' 'x')");
    let raw = "\x60a\nb\x60";
    let src = format!("package p\nvar s = {raw}\nvar t = 1\n");
    let f = parse_ok(&src);
    assert_eq!(f.decls.len(), 2);
    // semicolon insertion after ) ] } ++ return and literals
    assert_eq!(body("x++\nreturn\n"), vec!["x++", "return"]);
    assert_eq!(
        body("a := []int{1,\n2,\n}\n_ = a[0]\n"),
        vec!["a Define (lit []int 1 2)", "_ Assign (index a 0)"]
    );
}

#[test]
fn unquote_values() {
    assert_eq!(
        unquote("\"a\\tb\\u00e9\\x41\\101\"").as_deref(),
        Some("a\tbéAA")
    );
    assert_eq!(unquote("\x60raw\\n\x60").as_deref(), Some("raw\\n"));
    assert_eq!(unquote("'\\n'").as_deref(), Some("\n"));
    assert_eq!(unquote("\"broken"), None);
}

#[test]
fn line_index_conversions() {
    let src = "ab\n日本語x\n😀y\n";
    let li = LineIndex::new(src);
    let x = src.find('x').unwrap() as u32;
    assert_eq!(li.line_col(src, x), (1, 3));
    assert_eq!(li.line_col_utf16(src, x), (1, 3));
    let y = src.find('y').unwrap() as u32;
    assert_eq!(li.line_col(src, y), (2, 1));
    assert_eq!(li.line_col_utf16(src, y), (2, 2));
    assert_eq!(li.offset(src, 2, 1), y);
    assert_eq!(li.offset_utf16(src, 2, 2), y);
    assert_eq!(
        li.offset_utf16(src, 2, 1),
        y - 4,
        "inside a surrogate pair stays before the char"
    );
    assert_eq!(li.offset(src, 0, 99), 2, "column clamps to line end");
    assert_eq!(li.offset(src, 99, 0), src.len() as u32);
    assert_eq!(li.line(src.len() as u32), 3);
}

// ---- expressions ---------------------------------------------------------

#[test]
fn primary_expressions() {
    assert_eq!(expr("a.b.c(x, y...)"), "(call a.b.c x y ...)");
    assert_eq!(
        expr("m[k][1:2][:3:4]"),
        "(slice (slice (index m k) 1 2) _ 3 4)"
    );
    assert_eq!(expr("x.(T).(*pkg.U)"), "(assert (assert x T) (* pkg.U))");
    assert_eq!(
        expr("<-ch + -x * ^y"),
        "(Add (Recv ch) (Mul (Neg x) (Xor y)))"
    );
    assert_eq!(
        expr("*p.f && !ok || a == b"),
        "(LOr (LAnd (* p.f) (Not ok)) (Eql a b))"
    );
    assert_eq!(expr("a &^ b << 2 | c"), "(Or (Shl (AndNot a b) 2) c)");
    assert_eq!(
        expr("func(a int) bool { return a > 0 }"),
        "(funclit (a int) -> bool #1)"
    );
    assert_eq!(
        expr("(<-chan int)(nil)"),
        "(call (paren (chan-recv int)) nil)"
    );
    assert_eq!(
        expr("make(map[string][]int, n)"),
        "(call make (map string []int) n)"
    );
    assert_eq!(expr("new(struct{ x int })"), "(call new (struct x int))");
}

#[test]
fn composite_literals() {
    assert_eq!(expr("T{1, 2}"), "(lit T 1 2)");
    assert_eq!(
        expr("pkg.T{A: 1, B: {2}}"),
        "(lit pkg.T (kv A 1) (kv B (lit _ 2)))"
    );
    assert_eq!(expr("[...]int{1}"), "(lit [(... _)]int 1)");
    assert_eq!(
        expr("map[K]V{{1}: {2}}"),
        "(lit (map K V) (kv (lit _ 1) (lit _ 2)))"
    );
    assert_eq!(expr("G[int]{x}"), "(lit (index G int) x)");
    assert_eq!(expr("&T{}"), "(Addr (lit T))");
    assert_eq!(expr("[]*T{{}, nil}"), "(lit [](* T) (lit _) nil)");
}

#[test]
fn generic_instantiation_and_index() {
    assert_eq!(expr("F[int](1)"), "(call (index F int) 1)");
    assert_eq!(
        expr("F[int, map[K]V](a)"),
        "(call (index F int (map K V)) a)"
    );
    assert_eq!(expr("pkg.F[[]T, *U]"), "(index pkg.F []T (* U))");
    assert_eq!(expr("a[i] < b[j]"), "(Lss (index a i) (index b j))");
    assert_eq!(expr("f[T]{}"), "(lit (index f T))");
}

// ---- types and declarations ----------------------------------------------

#[test]
fn type_params_versus_array_lengths() {
    assert_eq!(
        types(
            "type V[P *C|D,] int
type W[P (*C),] int"
        ),
        vec!["V[P (Or (* C) D)] int", "W[P (* C)] int"]
    );
    assert_eq!(
        types("type A[P any] struct{ x P }\ntype B [N]int\ntype C[P *T,] int\ntype D [P * T]int\ntype E[P ~int | string] int"),
        vec!["A[P any] (struct x P)", "B [N]int", "C[P (* T)] int", "D [(Mul P T)]int", "E[P (Or (Tilde int) string)] int"]
    );
    assert_eq!(
        types("type F[K comparable, V any] map[K]V\ntype G[P []int] P\ntype H = int\ntype I[P any] = J[P]\ntype K [N+1]int\ntype L []T\ntype M [...]int"),
        vec!["F[K comparable; V any] (map K V)", "G[P []int] P", "H = int", "I[P any] = (index J P)", "K [(Add N 1)]int", "L []T", "M [(... _)]int"]
    );
    assert_eq!(
        types("type N[P *C | D] int\ntype O[P interface{ M() }, Q P] int\ntype R[A, B any] struct{}\ntype S[P (C)] int\ntype U[P []byte | string] int"),
        // like go/parser: without a trailing comma these stay array lengths
        vec!["N [(Or (Mul P C) D)]int", "O[P (interface M (func ())); Q P] int", "R[A,B any] (struct )", "S [(call P C)]int", "U[P (Or []byte string)] int"]
    );
}

#[test]
fn func_signatures_and_param_grouping() {
    assert_eq!(
        funcs("func F[T any, U interface{ ~int }](x T) U\nfunc (m *Map[K, V]) Get(k K) (v V, ok bool) { return }\nfunc (Map[K, V]) Len() int { return 0 }"),
        vec![
            "F [T any; U (interface (Tilde int))](x T) -> U",
            "(m (* (index Map K V))) Get (k K) -> v V; ok bool",
            "((index Map K V)) Len () -> int",
        ]
    );
    assert_eq!(
        funcs("func a(a, b int, c ...string)\nfunc b(int, string) (int, error)\nfunc c(a []int, p pkg.T, x [2]int, f func(int) bool)\nfunc d(T[int], pkg.U[V], ...any)\nfunc e(ch <-chan int, out chan<- []T)"),
        vec![
            "a (a,b int; c (... string))",
            "b (int; string) -> int; error",
            "c (a []int; p pkg.T; x [2]int; f (func (int) -> bool))",
            "d ((index T int); (index pkg.U V); (... any))",
            "e (ch (chan-recv int); out (chan<- []T))",
        ]
    );
}

#[test]
fn struct_and_interface_types() {
    let src = "type S struct {\n\tT\n\t*pkg.U\n\tpkg.G[int]\n\tG2[K, V]\n\ta, b int \x60json:\"a\"\x60\n\tarr [N]T\n\tfn func() error\n}";
    assert_eq!(
        types(src),
        vec!["S (struct T; (* pkg.U); (index pkg.G int); (index G2 K V); a,b int \x60json:\"a\"\x60; arr [N]T; fn (func () -> error))"]
    );
    let src = "type I interface {\n\tio.Reader\n\tM(x int) (string, error)\n\t~int | ~string\n\tcomparable\n\tN()\n}";
    assert_eq!(
        types(src),
        vec!["I (interface io.Reader; M (func (x int) -> string; error); (Or (Tilde int) (Tilde string)); comparable; N (func ()))"]
    );
}

#[test]
fn value_specs_and_iota() {
    let f = parse_ok(
        "package p\nconst (\n\tA = iota\n\tB\n\tC, D = 1, 2\n)\nvar x, y int = 1, 2\nvar z = f()\n",
    );
    let Decl::Gen(g) = &f.decls[0] else { panic!() };
    assert!(g.grouped);
    let iotas: Vec<(String, u32, usize)> = g
        .specs
        .iter()
        .map(|s| match s {
            Spec::Value(v) => (
                v.names
                    .iter()
                    .map(|n| n.name.clone())
                    .collect::<Vec<_>>()
                    .join(","),
                v.iota,
                v.values.len(),
            ),
            _ => panic!(),
        })
        .collect();
    assert_eq!(
        iotas,
        vec![("A".into(), 0, 1), ("B".into(), 1, 0), ("C,D".into(), 2, 2)]
    );
    let Decl::Gen(g) = &f.decls[1] else { panic!() };
    let Spec::Value(v) = &g.specs[0] else {
        panic!()
    };
    assert_eq!(
        (v.names.len(), v.ty.map(|t| ex(&f, t)), v.values.len()),
        (2, Some("int".into()), 2)
    );
}

// ---- statements ----------------------------------------------------------

#[test]
fn control_clause_composite_literal_ambiguity() {
    assert_eq!(body("if x == y {\n}"), vec!["if _ ; (Eql x y) {} else _"]);
    assert_eq!(
        body("if x == (T{}) {\n}"),
        vec!["if _ ; (Eql x (paren (lit T))) {} else _"]
    );
    assert_eq!(
        body("for _, v := range []T{{1}, {2}} {\n}"),
        vec!["range _ v Some(Define) (lit []T (lit _ 1) (lit _ 2)) {}"]
    );
    assert_eq!(
        body("if v, ok := m[k]; ok {\n\treturn\n}"),
        vec!["if v ok Define (index m k) ; ok {return} else _"]
    );
    assert_eq!(
        body("if f := func() T { return T{} }; f() == nil {\n}"),
        vec!["if f Define (funclit () -> T #1) ; (Eql (call f) nil) {} else _"]
    );
    assert_eq!(
        body("switch s := (T{}); s {\n}"),
        vec!["switch s Define (paren (lit T)) ; s []"]
    );
    assert_eq!(
        body("for x := range T {\n}"),
        vec!["range x _ Some(Define) T {}"]
    );
    assert_eq!(
        body("if x := (T{a: 1}); x.a > 0 {\n}"),
        vec!["if x Define (paren (lit T (kv a 1))) ; (Gtr x.a 0) {} else _"]
    );
    assert_eq!(
        body("if ok := f(T{}); ok {\n}"),
        vec!["if ok Define (call f (lit T)) ; ok {} else _"]
    );
}

#[test]
fn for_and_range_forms() {
    assert_eq!(
        body("for {\n}\nfor ok {\n}\nfor i := 0; i < n; i++ {\n}\nfor ;; {\n}\nfor range 10 {\n}\nfor k = range m {\n}"),
        vec![
            "for _ ; _ ; _ {}",
            "for _ ; ok ; _ {}",
            "for i Define 0 ; (Lss i n) ; i++ {}",
            "for _ ; _ ; _ {}",
            "range _ _ None 10 {}",
            "range k _ Some(Assign) m {}",
        ]
    );
}

#[test]
fn switches_and_select() {
    assert_eq!(
        body("switch x := v.(type) {\ncase nil, *T:\n\treturn\ncase []int, map[K]V, func():\ndefault:\n}"),
        vec!["typeswitch _ ; x := v [case nil (* T): return | case []int (map K V) (func ()): | default: ]"]
    );
    assert_eq!(
        body("switch y.(type) {\n}"),
        vec!["typeswitch _ ; _ := y []"]
    );
    assert_eq!(
        body("switch a := f(); {\ncase a > 1:\n\tfallthrough\ncase b:\n}"),
        vec!["switch a Define (call f) ; _ [case (Gtr a 1): Fallthrough | case b:]"]
    );
    assert_eq!(
        body("select {\ncase v, ok := <-ch:\n\t_ = v\ncase out <- 1:\ncase <-done:\ndefault:\n}"),
        vec!["select [v ok Define (Recv ch): _ Assign v | out <- 1:  | (Recv done):  | _: ]"]
    );
}

#[test]
fn simple_statements_and_labels() {
    assert_eq!(
        body("x, y = y, x\nx += 1\ns <- v\ngo f()\ndefer mu.Unlock()\nL:\n\tfor {\n\t\tbreak L\n\t}\ngoto L\nM:\n;\nvar a, b int\ntype T int\nconst c = 1"),
        vec![
            "x y Assign y x",
            "x Op(Add) 1",
            "s <- v",
            "go (call f)",
            "defer (call mu.Unlock)",
            "L: for _ ; _ ; _ {Break L}",
            "Goto L",
            "M: empty",
            "decl Var 1",
            "decl Type 1",
            "decl Const 1",
        ]
    );
    assert_eq!(
        body("{\n\tx := 1\n\t_ = x\n}\nEnd:\n"),
        vec!["{x Define 1; _ Assign x}", "End: empty"]
    );
    let deep = (0..400)
        .map(|i| format!("if x == {i} {{\n}} else "))
        .collect::<String>()
        + "{\n}";
    assert_eq!(
        body(&deep).len(),
        1,
        "long else-if chains parse iteratively"
    );
}

// ---- comments ------------------------------------------------------------

#[test]
fn doc_and_line_comments() {
    let src = "//go:build linux && !cgo\n// +build linux\n\n// Package p does things.\npackage p\n\nimport (\n\t// fmt doc\n\t\"fmt\" // fmt line\n\tm \"math\"\n\t. \"strings\"\n\t_ \"embed\"\n)\n\n// T is a type.\n//\n// More text.\ntype T struct {\n\t// A doc\n\tA int // A line\n\tB int /* B line */\n\t// C doc\n\n\tC int\n}\n\n// F doc\nfunc F() {} // F line\n\nvar x = 1 // x line\n// lead for y\nvar y = 2\n";
    let f = parse_ok(src);
    assert_eq!(f.go_build.as_deref(), Some("linux && !cgo"));
    assert_eq!(f.plus_build, vec!["linux".to_string()]);
    assert_eq!(f.doc_text(f.doc), "Package p does things.\n");
    let imports: Vec<(Option<String>, String, String, String)> = f
        .imports()
        .map(|i| {
            (
                i.name.as_ref().map(|n| n.name.clone()),
                i.path_value(),
                f.doc_text(i.doc),
                f.doc_text(i.comment),
            )
        })
        .collect();
    assert_eq!(
        imports[0],
        (None, "fmt".into(), "fmt doc\n".into(), "fmt line\n".into())
    );
    assert_eq!(imports[1].0.as_deref(), Some("m"));
    assert_eq!(imports[2].0.as_deref(), Some("."));
    assert_eq!(imports[3].0.as_deref(), Some("_"));
    let Decl::Gen(g) = &f.decls[1] else { panic!() };
    assert_eq!(f.doc_text(g.doc), "T is a type.\n\nMore text.\n");
    let Spec::Type(t) = &g.specs[0] else { panic!() };
    assert_eq!(t.doc, g.doc, "ungrouped specs share the declaration doc");
    let ExprKind::StructType(fl) = &f.expr(t.ty).kind else {
        panic!()
    };
    let docs: Vec<(String, String)> = fl
        .list
        .iter()
        .map(|fd| (f.doc_text(fd.doc), f.doc_text(fd.comment)))
        .collect();
    assert_eq!(
        docs,
        vec![
            ("A doc\n".into(), "A line\n".into()),
            (String::new(), " B line\n".into()),
            (String::new(), String::new())
        ]
    );
    let Decl::Func(fd) = &f.decls[2] else {
        panic!()
    };
    assert_eq!(f.doc_text(fd.doc), "F doc\n");
    let Decl::Gen(gx) = &f.decls[3] else { panic!() };
    let Spec::Value(vx) = &gx.specs[0] else {
        panic!()
    };
    assert_eq!(f.doc_text(vx.comment), "x line\n");
    let Decl::Gen(gy) = &f.decls[4] else { panic!() };
    assert_eq!(
        f.doc_text(gy.doc),
        "lead for y\n",
        "a line comment of x is not the doc of y"
    );
}

#[test]
fn comment_text_drops_directives() {
    let f = parse_ok("package p\n\n// Foo runs.\n//go:noinline\n//\n//   indented\nfunc Foo() {}\n\n/*\n Bar block\n*/\nfunc Bar() {}\n");
    let docs: Vec<String> = f
        .decls
        .iter()
        .map(|d| match d {
            Decl::Func(fd) => f.doc_text(fd.doc),
            _ => String::new(),
        })
        .collect();
    assert_eq!(
        docs,
        vec![
            "Foo runs.\n\n  indented\n".to_string(),
            " Bar block\n".to_string()
        ]
    );
}

// ---- options, lookup -----------------------------------------------------

#[test]
fn parse_options() {
    let src = "package p\nimport \"a\"\nimport (\"b\"; c \"c\")\nfunc F() { if { broken\n }\nfunc G() {}\n";
    let f = parse_file_with(
        src,
        ParseOptions {
            imports_only: true,
            ..Default::default()
        },
    );
    assert_eq!(
        f.imports().map(|i| i.path_value()).collect::<Vec<_>>(),
        vec!["a", "b", "c"]
    );
    assert_eq!(f.decls.len(), 2);
    let f = parse_file_with(
        "package p\nfunc F() { x := T{}; { y } }\nfunc G() {}\n",
        ParseOptions {
            skip_bodies: true,
            ..Default::default()
        },
    );
    assert!(f.errors.is_empty() && f.bodies_skipped && f.stmts.is_empty());
    assert_eq!(f.decls.len(), 2);
}

#[test]
fn ident_lookup() {
    let src = "package p\nfunc F(a int) { b := a.c; _ = b }\n";
    let f = parse_ok(src);
    let at = |needle: &str, delta: usize| {
        walk::ident_at(&f, (src.find(needle).unwrap() + delta) as u32).map(|i| i.name.clone())
    };
    assert_eq!(at("a int", 0).as_deref(), Some("a"));
    assert_eq!(
        at("a.c", 1).as_deref(),
        Some("a"),
        "cursor right after a name"
    );
    assert_eq!(at("a.c", 2).as_deref(), Some("c"));
    assert_eq!(at("F(", 0).as_deref(), Some("F"));
    assert_eq!(at("func", 1), None);
}

// ---- error recovery --------------------------------------------------------

fn parse_broken(src: &str) -> File {
    let f = parse_file(src);
    assert!(!f.errors.is_empty(), "expected errors in\n{src}");
    assert!(check_idents(src, &f).is_empty());
    f
}

fn func_names(f: &File) -> Vec<String> {
    f.decls
        .iter()
        .filter_map(|d| match d {
            Decl::Func(fd) => Some(fd.name.name.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn recovers_from_unclosed_bodies() {
    let f = parse_broken("package p\n\nfunc A() {\n\tif x {\n\t\ty()\n\n\nfunc B() int { return 1 }\n\ntype T struct{}\n");
    assert_eq!(func_names(&f), vec!["A", "B"]);
    assert_eq!(f.decls.len(), 3);
    let f = parse_broken("package p\nfunc A() {\n\tfoo(\n}\nfunc B() {}\n");
    assert_eq!(func_names(&f), vec!["A", "B"]);
    let f = parse_broken("package p\nfunc A() {\n\tx := T{\n\t\ta: 1,\n}\nfunc B() {}\n");
    assert_eq!(func_names(&f), vec!["A", "B"]);
    let f = parse_broken("package p\ntype S struct {\n\ta int\nfunc B() {}\n");
    assert_eq!(func_names(&f), vec!["B"]);
}

#[test]
fn recovers_mid_edit_selectors_and_statements() {
    // valid syntax (client.other := 1), like go/parser
    let src = "package p\nfunc A() {\n\tclient.\n\tother := 1\n\t_ = other\n}\n";
    let f = parse_file(src);
    let Decl::Func(fd) = &f.decls[0] else {
        panic!()
    };
    let first = st(&f, fd.body.as_ref().unwrap().stmts[0]);
    assert!(first.starts_with("client.other"), "{first}");
    let src = "package p\nfunc A() {\n\tx := \n\ty := f(1, )\n\tz := a[\n}\nfunc B() {}\n";
    let f = parse_broken(src);
    assert_eq!(func_names(&f), vec!["A", "B"]);
    let src = "package p\nfunc A() {\n\tif x :=  {\n\t}\n\tfor i := range {\n\t}\n\tswitch x.(type {\n\t}\n}\nfunc B() {}\n";
    let f = parse_broken(src);
    assert_eq!(func_names(&f), vec!["A", "B"]);
}

#[test]
fn recovers_at_top_level() {
    let f = parse_broken("x := 1\nfunc A() {}\n");
    assert!(f.name.is_none());
    assert_eq!(func_names(&f), vec!["A"]);
    let f =
        parse_broken("package p\nx := 1\n}\nfunc A() {}\nvar s = \"unterminated\nfunc B() {}\n");
    assert_eq!(func_names(&f), vec!["A", "B"]);
    let f = parse_broken("package p\nimport (\n\t\"fmt\n\t\"os\"\n)\nfunc A() {}\n");
    assert_eq!(func_names(&f), vec!["A"]);
    let f =
        parse_broken("package p\nfunc (r *T) () {}\nfunc [T any] X() {}\nfunc C[T any](x T) {}\n");
    assert!(func_names(&f).contains(&"C".to_string()));
    let f = parse_broken("package p\n/* unterminated comment\nfunc A() {}\n");
    assert!(func_names(&f).is_empty());
}

/// Every prefix of a valid file (an editor buffer being typed) parses
/// without panicking, and identifier spans stay exact.
#[test]
fn every_prefix_parses() {
    let src = "package p\n\nimport \"fmt\"\n\ntype M[K comparable, V any] map[K]V\n\n// Get doc\nfunc (m M[K, V]) Get(k K) (V, bool) {\n\tv, ok := m[k]\n\tswitch x := any(v).(type) {\n\tcase interface{ M() }:\n\t\tx.M()\n\t}\n\tfor i, c := range \"héllo😀\" {\n\t\tfmt.Println(i, c, []int{1}[0], struct{ a int }{1}.a)\n\t}\n\tselect {\n\tcase ch <- 1:\n\tdefault:\n\t}\n\tgo func() { defer recover() }()\nL:\n\treturn v, ok\n}\n";
    parse_ok(src);
    for end in 0..=src.len() {
        if !src.is_char_boundary(end) {
            continue;
        }
        let prefix = &src[..end];
        let f = parse_file(prefix);
        assert!(check_idents(prefix, &f).is_empty(), "prefix {end}");
        // and with the rest of the line removed but later lines kept
        let mut cut = String::from(prefix);
        if let Some(nl) = src[end..].find('\n') {
            cut.push_str(&src[end + nl..]);
        }
        let f = parse_file(&cut);
        assert!(
            check_idents(&cut, &f).is_empty(),
            "cut {end} {:?} {:?}",
            check_idents(&cut, &f),
            &cut[end.saturating_sub(30)..(end + 30).min(cut.len())]
        );
    }
}

/// Pseudo-random token soup must not panic.
#[test]
fn token_soup_never_panics() {
    let atoms = [
        "func",
        "(",
        ")",
        "[",
        "]",
        "{",
        "}",
        "x",
        ".",
        ",",
        ";",
        "\n",
        ":=",
        "=",
        "type",
        "struct",
        "interface",
        "map",
        "chan",
        "<-",
        "*",
        "&",
        "~",
        "|",
        "...",
        "case",
        "default",
        "switch",
        "if",
        "else",
        "for",
        "range",
        "go",
        "\"s",
        "1",
        "'",
        "\x60",
        "/*",
        "//",
        "package",
        "import",
        "var",
        "const",
        "L:",
        "select",
        "return",
        "é",
        "\u{0}",
    ];
    let mut seed: u64 = 0x9e3779b97f4a7c15;
    for _ in 0..3000 {
        let mut src = String::new();
        for _ in 0..40 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            src.push_str(atoms[(seed % atoms.len() as u64) as usize]);
            src.push(' ');
        }
        let f = parse_file(&src);
        assert!(check_idents(&src, &f).is_empty(), "{src:?}");
    }
}

/// Pathological nesting stays within a small thread stack.
#[test]
fn deep_nesting_is_bounded() {
    let handle = std::thread::Builder::new()
        .stack_size(1 << 20)
        .spawn(|| {
            let n = 50_000;
            let inputs = [
                format!("package p\nvar x = {}1{}\n", "(".repeat(n), ")".repeat(n)),
                format!("package p\nvar x {}int\n", "[]".repeat(n)),
                format!("package p\nfunc f() {}{}\n", "{".repeat(n), "}".repeat(n)),
                format!("package p\nvar x = {}\n", "-".repeat(n)),
                format!("package p\nvar x = {}1\n", "func() int { return ".repeat(n)),
                format!("package p\nvar x = T{}{}\n", "{".repeat(n), "}".repeat(n)),
                format!("package p\ntype T [P {}]int\n", "a|".repeat(n)),
            ];
            for src in &inputs {
                let f = parse_file(src);
                assert!(!f.errors.is_empty());
            }
        })
        .unwrap();
    handle.join().expect("no stack overflow");
}

fn expr_children(e: &Expr) -> Vec<ExprId> {
    let mut v = Vec::new();
    match &e.kind {
        ExprKind::CompositeLit { ty, elts, .. } => {
            v.extend(*ty);
            v.extend(elts);
        }
        ExprKind::Paren(x)
        | ExprKind::Star(x)
        | ExprKind::Unary { x, .. }
        | ExprKind::Selector { x, .. } => v.push(*x),
        ExprKind::Index { x, indices } => {
            v.push(*x);
            v.extend(indices);
        }
        ExprKind::Slice {
            x, low, high, max, ..
        } => v.extend([Some(*x), *low, *high, *max].into_iter().flatten()),
        ExprKind::TypeAssert { x, ty } => v.extend([Some(*x), *ty].into_iter().flatten()),
        ExprKind::Call { fun, args, .. } => {
            v.push(*fun);
            v.extend(args);
        }
        ExprKind::Binary { x, y, .. }
        | ExprKind::KeyValue { key: x, value: y }
        | ExprKind::MapType { key: x, value: y } => {
            v.push(*x);
            v.push(*y);
        }
        ExprKind::Ellipsis(x) => v.extend(*x),
        ExprKind::ArrayType { len, elem } => v.extend([*len, Some(*elem)].into_iter().flatten()),
        ExprKind::ChanType { value, .. } => v.push(*value),
        ExprKind::StructType(fl) | ExprKind::InterfaceType(fl) => {
            v.extend(fl.list.iter().map(|f| f.ty))
        }
        _ => {}
    }
    v
}
