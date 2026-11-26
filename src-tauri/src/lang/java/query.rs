//! Synchronous bodies of the java_* commands: definition, hover, outline,
//! prime and release.

use super::index::Caches;
use super::nav::{FRef, Session, Target};
use super::scan::{self, DKind, FileModel, TypeKind};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JavaLocation {
    /// Absolute, canonical.
    pub path: String,
    /// 1-based.
    pub line: u32,
    /// 1-based, in code points.
    pub column: u32,
    /// 1-based, in UTF-16 code units.
    pub column_utf16: u32,
    pub external: bool,
    pub kind: String,
    pub name: String,
    pub signature: Option<String>,
    pub doc: Option<String>,
    pub detail: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct JavaDefinition {
    pub locations: Vec<JavaLocation>,
    /// Always false today: unresolved names answer nothing and the viewer
    /// runs its generic declaration search instead of a guess.
    pub approximate: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JavaHover {
    pub name: String,
    pub kind: String,
    pub signature: String,
    pub doc: Option<String>,
    pub location: Option<JavaLocation>,
    pub approximate: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JavaOutlineSymbol {
    pub name: String,
    /// A CodeSymbolKind: class, interface, enum, method, field or constant.
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub column_utf16: u32,
    pub depth: u32,
    pub detail: Option<String>,
}

struct State {
    caches: Caches,
    /// The open document's unsaved text: (path, text hash, model).
    overlay: Option<(PathBuf, u64, Arc<FileModel>)>,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(State {
            caches: Caches::default(),
            overlay: None,
        })
    })
}

fn canon(p: &str) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p))
}

fn text_hash(t: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    t.hash(&mut h);
    h.finish()
}

/// Forget every cached model and index (benchmarks measure cold starts).
#[cfg(test)]
pub fn reset_caches() {
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    g.caches = Caches::default();
    g.overlay = None;
}

/// Run f over the current document; unsaved text overlays the file.
fn with_session<R>(
    workspace: &str,
    path: &str,
    text: Option<String>,
    f: impl FnOnce(&mut Session, FRef) -> R,
) -> Option<R> {
    let real = canon(path);
    let ws = canon(workspace);
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    let st = &mut *guard;
    let model = match text {
        Some(t) => {
            let h = text_hash(&t);
            match &st.overlay {
                Some((p, hh, m)) if *p == real && *hh == h => m.clone(),
                _ => {
                    let m = Arc::new(scan::parse(t));
                    st.overlay = Some((real.clone(), h, m.clone()));
                    m
                }
            }
        }
        None => st.caches.model(&real)?,
    };
    let cur = FRef {
        path: Arc::new(real),
        m: model,
    };
    let mut s = Session::new(&mut st.caches, ws, Some(cur.clone()));
    Some(f(&mut s, cur))
}

/// (line, column in code points, column in UTF-16), all 1-based.
pub fn position(m: &FileModel, byte: u32) -> (u32, u32, u32) {
    let line = m.line_starts.partition_point(|&s| s <= byte).max(1);
    let start = m.line_starts[line - 1] as usize;
    let end = (byte as usize).min(m.text.len());
    let slice = m.text.get(start..end).unwrap_or("");
    let cp = slice.chars().count() as u32;
    let u16 = slice.chars().map(|c| c.len_utf16() as u32).sum::<u32>();
    (line as u32, cp + 1, u16 + 1)
}

pub fn utf16_to_byte(text: &str, offset: u32) -> u32 {
    let mut units = 0u32;
    for (i, c) in text.char_indices() {
        if units >= offset {
            return i as u32;
        }
        units += c.len_utf16() as u32;
    }
    text.len() as u32
}

/// The identifier token at a byte offset (one touching the caret wins).
pub fn token_at(m: &FileModel, byte: u32) -> Option<usize> {
    let idx = m.tokens.partition_point(|t| t.end < byte);
    let mut best = None;
    for i in idx.saturating_sub(1)..(idx + 2).min(m.tokens.len()) {
        let t = m.tokens[i];
        if t.start <= byte && byte <= t.end && m.is_ident(i) && (best.is_none() || byte < t.end) {
            best = Some(i);
        }
    }
    best
}

fn collapse(s: &str, max: usize) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let joined = joined
        .replace("( ", "(")
        .replace(" )", ")")
        .replace(" ,", ",");
    if joined.chars().count() > max {
        let cut: String = joined.chars().take(max).collect();
        format!("{cut}…")
    } else {
        joined
    }
}

fn span(m: &FileModel, a: u32, b: u32) -> String {
    if a >= b || a as usize >= m.tokens.len() {
        return String::new();
    }
    let s = m.tokens[a as usize].start as usize;
    let e = m.tokens[(b as usize - 1).min(m.tokens.len() - 1)].end as usize;
    m.text.get(s..e).unwrap_or("").to_string()
}

/// First token after leading annotations.
fn after_annotations(m: &FileModel, mut i: u32) -> u32 {
    while m.tu(i) == "@" && m.tu(i + 1) != "interface" {
        i = m.skip_annotation(i as usize) as u32;
    }
    i
}

fn type_kind(k: TypeKind) -> (&'static str, &'static str) {
    // (CodeSymbolKind, Java keyword)
    match k {
        TypeKind::Class | TypeKind::Anonymous => ("class", "class"),
        TypeKind::Interface => ("interface", "interface"),
        TypeKind::Enum => ("enum", "enum"),
        TypeKind::Record => ("class", "record"),
        TypeKind::Annotation => ("interface", "@interface"),
    }
}

fn decl_kind(k: DKind) -> &'static str {
    match k {
        DKind::Field => "field",
        DKind::Method | DKind::Ctor => "method",
        DKind::EnumConst => "constant",
        DKind::RecordComp => "field",
        DKind::Param => "parameter",
        DKind::Local => "local",
    }
}

/// The declared signature, as written (annotations dropped).
pub fn signature(t: &Target) -> String {
    match t {
        Target::Type(f, ti) => {
            let m = &f.m;
            let td = &m.types[*ti as usize];
            if td.kind == TypeKind::Anonymous {
                return format!("new {}() {{…}}", m.tu(td.name_tok));
            }
            let a = after_annotations(m, td.start_tok);
            collapse(&span(m, a, td.open), 300)
        }
        Target::Decl(f, d) => {
            let m = &f.m;
            let x = &m.decls[*d as usize];
            let owner = m
                .types
                .get(x.owner as usize)
                .map(|o| o.name.as_str())
                .unwrap_or("");
            let a = after_annotations(m, x.start_tok);
            let typed = |prefix_end: Option<u32>| -> String {
                match (&x.ty, prefix_end) {
                    (Some(ty), _) if !x.is_var => {
                        let mods = span(m, a, ty.start.max(a));
                        let mut s = collapse(&format!("{mods} {}", span(m, ty.start, ty.end)), 200);
                        s.push(' ');
                        s.push_str(&x.name);
                        s.trim().to_string()
                    }
                    _ => format!("var {}", x.name),
                }
            };
            match x.kind {
                DKind::Method | DKind::Ctor => collapse(&span(m, a, x.head_end), 400),
                DKind::Field => {
                    let mut s = typed(None);
                    let is_final = span(m, a, x.name_tok)
                        .split_whitespace()
                        .any(|w| w == "final");
                    if let (true, Some((ia, ib))) = (is_final, x.init) {
                        let init = collapse(&span(m, ia, ib), 200);
                        if init.chars().count() <= 80 {
                            s.push_str(" = ");
                            s.push_str(&init);
                        }
                    }
                    s
                }
                DKind::EnumConst => format!("{owner}.{}", x.name),
                DKind::RecordComp => format!("{} (component of record {owner})", typed(None)),
                DKind::Param | DKind::Local => typed(None),
            }
        }
    }
}

/// First paragraph of the /** ... */ block right before token stmt.
pub fn javadoc(m: &FileModel, stmt: u32) -> Option<String> {
    let start = m.tokens.get(stmt as usize)?.start as usize;
    let idx = m.comments.partition_point(|c| (c.1 as usize) <= start);
    let &(a, b) = m.comments.get(idx.checked_sub(1)?)?;
    let between = m.text.get(b as usize..start)?;
    if !between.trim().is_empty() || !m.text[a as usize..].starts_with("/**") {
        return None;
    }
    let body = m
        .text
        .get(a as usize + 3..(b as usize).saturating_sub(2).max(a as usize + 3))?;
    let mut para: Vec<String> = Vec::new();
    for l in body.lines() {
        let t = l.trim_start();
        let t = t.strip_prefix('*').unwrap_or(t).trim();
        if t.starts_with('@') {
            break;
        }
        if t.is_empty() || t.starts_with("<p>") || t.starts_with("<p ") {
            if !para.is_empty() {
                break;
            }
            let rest = t.trim_start_matches("<p>").trim();
            if !rest.is_empty() {
                para.push(rest.to_string());
            }
            continue;
        }
        para.push(t.to_string());
    }
    let text = clean_doc(&para.join(" "));
    (!text.is_empty()).then_some(text)
}

/// {@code x} -> x, {@link Foo#bar label} -> label, HTML tags dropped.
fn clean_doc(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(k) = rest.find("{@") {
        out.push_str(&rest[..k]);
        let tail = &rest[k + 2..];
        let Some(end) = tail.find('}') else {
            rest = tail;
            break;
        };
        let inner = &tail[..end];
        let mut parts = inner.splitn(2, char::is_whitespace);
        let tag = parts.next().unwrap_or("");
        let arg = parts.next().unwrap_or("").trim();
        if matches!(tag, "link" | "linkplain") {
            let mut ps = arg.splitn(2, char::is_whitespace);
            let target = ps.next().unwrap_or("");
            match ps.next() {
                Some(label) => out.push_str(label.trim()),
                None => out.push_str(target.trim_start_matches('#').replace('#', ".").as_str()),
            }
        } else {
            out.push_str(arg);
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    let mut clean = String::new();
    let mut in_tag = false;
    for c in out.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => clean.push(c),
            _ => {}
        }
    }
    let clean = clean
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
        .replace("&nbsp;", " ");
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn name_tok(t: &Target) -> (FRef, u32) {
    match t {
        Target::Type(f, ti) => (f.clone(), f.m.types[*ti as usize].name_tok),
        Target::Decl(f, d) => (f.clone(), f.m.decls[*d as usize].name_tok),
    }
}

fn stmt_tok(t: &Target) -> u32 {
    match t {
        Target::Type(f, ti) => f.m.types[*ti as usize].start_tok,
        Target::Decl(f, d) => f.m.decls[*d as usize].start_tok,
    }
}

fn detail(path: &Path, workspace: &Path, line: u32) -> String {
    let file = path
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_default();
    let dir = path
        .parent()
        .and_then(|p| p.strip_prefix(workspace).ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    if dir.is_empty() {
        format!("{file}:{line}")
    } else {
        format!("{dir} · {file}:{line}")
    }
}

pub fn location(t: &Target, workspace: &Path) -> JavaLocation {
    let (f, tok) = name_tok(t);
    let byte = f.m.tokens.get(tok as usize).map(|x| x.start).unwrap_or(0);
    let (line, column, column_utf16) = position(&f.m, byte);
    let (kind, name) = match t {
        Target::Type(_, ti) => {
            let td = &f.m.types[*ti as usize];
            (type_kind(td.kind).0, td.name.clone())
        }
        Target::Decl(_, d) => {
            let x = &f.m.decls[*d as usize];
            (decl_kind(x.kind), x.name.clone())
        }
    };
    JavaLocation {
        path: f.path.to_string_lossy().to_string(),
        line,
        column,
        column_utf16,
        external: !f.path.starts_with(workspace),
        kind: kind.to_string(),
        name,
        signature: Some(signature(t)),
        doc: javadoc(&f.m, stmt_tok(t)),
        detail: detail(&f.path, workspace, line),
    }
}

fn dedupe(v: Vec<Target>) -> Vec<Target> {
    let mut seen = std::collections::HashSet::new();
    v.into_iter()
        .filter(|t| {
            let (f, tok) = name_tok(t);
            seen.insert(((*f.path).clone(), tok))
        })
        .collect()
}

pub fn definition_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset_utf16: u32,
) -> JavaDefinition {
    let ws = canon(workspace);
    with_session(workspace, path, text, |s, f| {
        let byte = utf16_to_byte(&f.m.text, offset_utf16);
        let Some(i) = token_at(&f.m, byte) else {
            return JavaDefinition::default();
        };
        let hits = dedupe(s.definition(&f, i));
        JavaDefinition {
            locations: hits.iter().take(20).map(|t| location(t, &ws)).collect(),
            approximate: false,
        }
    })
    .unwrap_or_default()
}

pub fn hover_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset_utf16: u32,
) -> Option<JavaHover> {
    let ws = canon(workspace);
    with_session(workspace, path, text, |s, f| {
        let byte = utf16_to_byte(&f.m.text, offset_utf16);
        let i = token_at(&f.m, byte)?;
        let hits = dedupe(s.definition(&f, i));
        let first = hits.first()?;
        let loc = location(first, &ws);
        Some(JavaHover {
            name: loc.name.clone(),
            kind: loc.kind.clone(),
            signature: loc.signature.clone().unwrap_or_default(),
            doc: loc.doc.clone(),
            location: Some(loc),
            approximate: false,
        })
    })
    .flatten()
}

fn outline_push(m: &FileModel, t: u32, depth: u32, out: &mut Vec<(u32, JavaOutlineSymbol)>) {
    let td = &m.types[t as usize];
    if td.kind == TypeKind::Anonymous || depth > 8 {
        return;
    }
    let mut push = |tok: u32, name: &str, kind: &str, depth: u32, detail: Option<String>| {
        let Some(tk) = m.tokens.get(tok as usize) else {
            return;
        };
        let (line, column, column_utf16) = position(m, tk.start);
        out.push((
            tk.start,
            JavaOutlineSymbol {
                name: name.to_string(),
                kind: kind.to_string(),
                line,
                column,
                column_utf16,
                depth,
                detail,
            },
        ));
    };
    let ext = td
        .extends
        .first()
        .map(|e| format!("extends {}", collapse(&span(m, e.start, e.end), 48)));
    push(td.name_tok, &td.name, type_kind(td.kind).0, depth, ext);
    for &d in &td.members {
        let x = &m.decls[d as usize];
        let detail = match x.kind {
            DKind::Method | DKind::Ctor => {
                let p = x.name_tok + 1;
                let pe = m.m(p as usize) as u32;
                let mut s = collapse(&span(m, p, pe + 1), 60);
                if let Some(t) = &x.ty {
                    s = format!("{s}: {}", collapse(&span(m, t.start, t.end), 40));
                }
                Some(s)
            }
            _ => {
                x.ty.as_ref()
                    .map(|t| collapse(&span(m, t.start, t.end), 48))
            }
        };
        let kind = match x.kind {
            DKind::Field
                if x.is_static
                    && span(m, x.start_tok, x.name_tok)
                        .split_whitespace()
                        .any(|w| w == "final") =>
            {
                "constant"
            }
            k => decl_kind(k),
        };
        push(x.name_tok, &x.name, kind, depth + 1, detail);
    }
    for &n in &td.nested {
        outline_push(m, n, depth + 1, out);
    }
}

/// Outline symbols for one document, in source order.
pub fn outline_model(m: &FileModel) -> Vec<JavaOutlineSymbol> {
    let mut out = Vec::new();
    for &t in &m.top {
        outline_push(m, t, 0, &mut out);
    }
    out.sort_by_key(|(start, s)| (*start, s.depth));
    out.into_iter().map(|(_, s)| s).collect()
}

pub fn outline_sync(_path: &str, text: String) -> Vec<JavaOutlineSymbol> {
    outline_model(&scan::parse(text))
}

/// Index the workspace and parse its files ahead of the first jump.
/// False when it was already indexed.
pub fn prime_sync(workspace: &str) -> bool {
    let ws = canon(workspace);
    {
        let g = state().lock().unwrap_or_else(|e| e.into_inner());
        if g.caches.has_ws(&ws) {
            return false;
        }
    }
    // Parse on a private cache so jumps are not blocked meanwhile.
    let mut private = Caches::default();
    private.ensure_ws(&ws);
    private.parse_all(&ws);
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    let shared = &mut g.caches;
    for (p, e) in private.models.drain() {
        shared.models.entry(p).or_insert(e);
    }
    if !shared.has_ws(&ws) {
        if let Some(w) = private.workspaces.remove(&ws) {
            shared.workspaces.insert(ws, w);
        }
    }
    true
}

pub fn release_sync(workspace: &str) {
    let ws = canon(workspace);
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    g.caches.release(&ws);
    if g.overlay.as_ref().is_some_and(|o| o.0.starts_with(&ws)) {
        g.overlay = None;
    }
}
