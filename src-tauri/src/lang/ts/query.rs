//! Synchronous bodies of the ts_* commands: definition, hover and outline.

use super::lex::{Jsx, Tok};
use super::nav::{self, tok_text, Caches, DRef, Session};
use super::scan::{ExportWhat, FileModel, Kind, Role, NAMESPACE, NONE, TYPE, VALUE};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TsLocation {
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
pub struct TsDefinition {
    pub locations: Vec<TsLocation>,
    /// A same-file name match; the receiver type was unknown.
    pub approximate: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TsHover {
    pub name: String,
    pub kind: String,
    pub signature: String,
    pub doc: Option<String>,
    pub location: Option<TsLocation>,
    pub approximate: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TsOutlineSymbol {
    pub name: String,
    /// A CodeSymbolKind: function, method, class, interface, type, enum,
    /// variable, constant, field or module.
    pub kind: String,
    pub line: u32,
    pub column: u32,
    pub column_utf16: u32,
    pub depth: u32,
    pub detail: Option<String>,
}

fn caches() -> &'static Mutex<Caches> {
    static CACHES: OnceLock<Mutex<Caches>> = OnceLock::new();
    CACHES.get_or_init(|| Mutex::new(Caches::default()))
}

/// Workspaces whose global index is being built by ts_prime.
fn priming() -> &'static (Mutex<HashSet<PathBuf>>, Condvar) {
    static PRIMING: OnceLock<(Mutex<HashSet<PathBuf>>, Condvar)> = OnceLock::new();
    PRIMING.get_or_init(|| (Mutex::new(HashSet::new()), Condvar::new()))
}

/// Requests wait for a running prime of their workspace instead of
/// building the same index twice (bounded, then they build it themselves).
fn wait_for_prime(ws: &Path) {
    let (set, cv) = priming();
    let mut guard = set.lock().unwrap_or_else(|e| e.into_inner());
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while guard.contains(ws) {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            break;
        }
        guard = cv
            .wait_timeout(guard, left)
            .unwrap_or_else(|e| e.into_inner())
            .0;
    }
}

/// Build a workspace's global index (TS lib files, @types, workspace .d.ts)
/// ahead of the first jump. The build runs on a private cache, so other
/// requests are not blocked behind the shared lock; the result and its
/// parsed files are merged afterwards. False when it was already fresh or
/// another prime is running.
pub fn prime_sync(workspace: &str) -> bool {
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| PathBuf::from(workspace));
    {
        let mut guard = caches().lock().unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(&mut guard, ws.clone(), None);
        if s.has_fresh_globals() {
            return false;
        }
    }
    {
        let mut set = priming().0.lock().unwrap_or_else(|e| e.into_inner());
        if !set.insert(ws.clone()) {
            return false;
        }
    }
    let mut private = Caches::default();
    let g = Session::new(&mut private, ws.clone(), None).globals();
    {
        let mut guard = caches().lock().unwrap_or_else(|e| e.into_inner());
        let shared = &mut *guard;
        for (path, entry) in private.models {
            shared.models.entry(path).or_insert(entry);
        }
        nav::insert_globals(&mut shared.globals, ws.clone(), g);
    }
    let (set, cv) = priming();
    set.lock().unwrap_or_else(|e| e.into_inner()).remove(&ws);
    cv.notify_all();
    true
}

/// Drop a closed workspace's global index.
pub fn release_sync(workspace: &str) {
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| PathBuf::from(workspace));
    caches()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .globals
        .remove(&ws);
}

/// Forget every cached model and index (benchmarks measure cold starts).
#[cfg(test)]
pub fn reset_caches() {
    *caches().lock().unwrap_or_else(|e| e.into_inner()) = Caches::default();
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

/// Run f with a session over the current document (unsaved text overlays
/// the file on disk).
pub fn with_session<R>(
    workspace: &str,
    path: &str,
    text: Option<String>,
    f: impl FnOnce(&mut Session, Arc<FileModel>, Arc<PathBuf>) -> R,
) -> Option<R> {
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| PathBuf::from(workspace));
    wait_for_prime(&ws);
    let mut guard = caches().lock().unwrap_or_else(|e| e.into_inner());
    let caches = &mut *guard;
    let model = match text {
        Some(t) => {
            let h = nav::text_hash(&t);
            match &caches.overlay {
                Some((p, hh, m)) if *p == real && *hh == h => m.clone(),
                _ => {
                    let m = Arc::new(nav::parse(&real, t));
                    caches.overlay = Some((real.clone(), h, m.clone()));
                    m
                }
            }
        }
        None => {
            let mut s = Session::new(caches, ws.clone(), None);
            s.model(&real)?
        }
    };
    let mut session = Session::new(caches, ws, Some((real.clone(), model.clone())));
    Some(f(&mut session, model, Arc::new(real)))
}

/// The token at a byte offset (an identifier touching the caret wins).
pub fn token_at(m: &FileModel, byte: u32) -> Option<usize> {
    let idx = m.tokens.partition_point(|t| t.end < byte);
    let mut best = None;
    for i in idx.saturating_sub(1)..(idx + 2).min(m.tokens.len()) {
        let t = m.tokens[i];
        if t.start <= byte && byte <= t.end {
            let good = matches!(t.kind, Tok::Ident | Tok::PrivateName | Tok::Str);
            if good && (best.is_none() || byte < t.end) {
                best = Some(i);
            }
        }
    }
    best
}

fn mk(m: &Arc<FileModel>, path: &Arc<PathBuf>, d: u32) -> DRef {
    DRef {
        m: m.clone(),
        path: path.clone(),
        d,
        tok: NONE,
    }
}

/// Declarations the token at byte refers to, and whether the answer is a
/// name-only guess.
pub fn targets(
    s: &mut Session,
    m: &Arc<FileModel>,
    path: &Arc<PathBuf>,
    byte: u32,
) -> (Vec<DRef>, bool) {
    let Some(i) = token_at(m, byte) else {
        return (Vec::new(), false);
    };
    if let Some(&d) = m.tok_decl.get(&(i as u32)) {
        return (s.follow(mk(m, path, d)), false);
    }
    let follow_all = |s: &mut Session, v: Vec<u32>| -> Vec<DRef> {
        v.into_iter()
            .flat_map(|d| s.follow(mk(m, path, d)))
            .collect()
    };
    match m.roles[i] {
        Role::Spec => {
            let spec = tok_text(m, i).trim_matches(['"', '\'']).to_string();
            (s.module(path, &spec).into_iter().collect(), false)
        }
        Role::Decl(d) => {
            let r = mk(m, path, d);
            if m.decls[d as usize].kind == Kind::Import {
                let f = s.follow(r.clone());
                return (if f.is_empty() { vec![r] } else { f }, false);
            }
            let d = &m.decls[d as usize];
            // A shorthand name in a typed destructuring parameter
            // ({ a }: Props) goes to the property, like tsc.
            if d.kind == Kind::Param
                && d.ty.is_none()
                && i > 0
                && matches!(tok_text(m, i - 1), "{" | ",")
                && matches!(tok_text(m, i + 1), "," | "}" | "=")
            {
                if let Some((a, b)) = pattern_type(m, i) {
                    if let Some(t) = s.resolve_type(m, path, a as usize, b as usize) {
                        let hits = s.members(&t, &d.name);
                        if !hits.is_empty() {
                            return (hits, false);
                        }
                    }
                }
            }
            (vec![r], false)
        }
        Role::ExportName(e) => {
            let ex = m.exports[e as usize].clone();
            let out = match &ex.what {
                ExportWhat::Local(name, _) => {
                    let scope = if ex.container == NONE {
                        0
                    } else {
                        m.decls[ex.container as usize].body_scope
                    };
                    let hits: Vec<u32> = m.scopes[scope as usize]
                        .bindings
                        .iter()
                        .copied()
                        .filter(|&b| m.decls[b as usize].name == *name)
                        .collect();
                    follow_all(s, hits)
                }
                ExportWhat::ReExport { spec, name, .. } => match s.module(path, spec) {
                    Some(target) if name == "*" => vec![target],
                    Some(target) => s.export_lookup(&target, name),
                    None => Vec::new(),
                },
                ExportWhat::Decl(d) => vec![mk(m, path, *d)],
                ExportWhat::Star { .. } => Vec::new(),
            };
            (out, false)
        }
        Role::Member => {
            let out = if m.type_pos[i] {
                let mut k = i;
                while k >= 2 && tok_text(m, k - 1) == "." && m.tokens[k - 2].kind == Tok::Ident {
                    k -= 2;
                }
                s.qualified(m, path, k, i + 1, TYPE | NAMESPACE | VALUE)
            } else {
                s.decls_at_end(m, path, i, 0)
            };
            if !out.is_empty() {
                return (out, false);
            }
            let name = tok_text(m, i);
            let guess: Vec<DRef> = (0..m.decls.len() as u32)
                .filter(|&d| {
                    let x = &m.decls[d as usize];
                    x.name == name && x.kind.is_member()
                })
                .map(|d| mk(m, path, d))
                .collect();
            let approx = !guess.is_empty();
            (guess, approx)
        }
        Role::Ref => {
            let name = tok_text(m, i);
            let pos = m.tokens[i].start;
            let after_typeof = i > 0 && tok_text(m, i - 1) == "typeof";
            let want = if m.type_pos[i] && !after_typeof {
                TYPE | NAMESPACE
            } else {
                VALUE | NAMESPACE
            };
            let mut hits = s.lookup_g(m, path, pos, name, want);
            if hits.is_empty() {
                hits = s.lookup_g(m, path, pos, name, VALUE | TYPE | NAMESPACE);
            }
            (hits.into_iter().flat_map(|h| s.follow(h)).collect(), false)
        }
        Role::Key => {
            if m.tokens[i].jsx == Jsx::Attr {
                return (jsx_attribute(s, m, path, i), false);
            }
            (
                vec![DRef {
                    m: m.clone(),
                    path: path.clone(),
                    d: NONE,
                    tok: i as u32,
                }],
                false,
            )
        }
        Role::None => (Vec::new(), false),
    }
}

/// <Comp attr=...>: the attr member of the component's props type.
fn jsx_attribute(s: &mut Session, m: &Arc<FileModel>, path: &Arc<PathBuf>, i: usize) -> Vec<DRef> {
    let mut k = i;
    while k > 0
        && !(m.tokens[k].jsx == Jsx::Tag
            && m.tokens[k].kind == Tok::Ident
            && !(k + 1 < m.tokens.len() && tok_text(m, k + 1) == "."))
    {
        k -= 1;
    }
    if m.tokens[k].kind != Tok::Ident || m.tokens[k].jsx != Jsx::Tag {
        return Vec::new();
    }
    let comps = s.decls_at_end(m, path, k, 0);
    let name = tok_text(m, i).to_string();
    for c in comps {
        let Some(cd) = c.decl() else { continue };
        let fscope = if cd.body_scope != NONE {
            cd.body_scope
        } else if let Some((a, _)) = cd.init {
            // const C = (props: P) => ...: the arrow scope opened at the initializer.
            let start = c.m.tokens.get(a as usize).map(|t| t.start).unwrap_or(0);
            match c.m.scopes.iter().position(|sc| {
                sc.start == start
                    || sc.start == c.m.tokens.get(a as usize + 1).map(|t| t.start).unwrap_or(0)
            }) {
                Some(p) => p as u32,
                None => continue,
            }
        } else {
            continue;
        };
        let first_param = c.m.scopes[fscope as usize]
            .bindings
            .iter()
            .copied()
            .find(|&b| c.m.decls[b as usize].kind == Kind::Param);
        let Some(p) = first_param else { continue };
        let pd = &c.m.decls[p as usize];
        // Destructured props: the type annotation follows the pattern.
        let ty = pd.ty.or_else(|| pattern_type(&c.m, pd.name_tok as usize));
        if let Some((a, b)) = ty {
            let (cm, cp) = (c.m.clone(), c.path.clone());
            if let Some(t) = s.resolve_type(&cm, &cp, a as usize, b as usize) {
                let hits = s.members(&t, &name);
                if !hits.is_empty() {
                    return hits;
                }
            }
        }
    }
    Vec::new()
}

/// For a name inside a destructuring parameter ({ a, b }: Props) the
/// annotation after the pattern.
fn pattern_type(m: &FileModel, tok: usize) -> Option<(u32, u32)> {
    let mut k = tok;
    while k > 0 && tok_text(m, k) != "{" {
        k -= 1;
    }
    let close = m.brackets.get(k).copied().filter(|&c| c != NONE)? as usize;
    if tok_text(m, close + 1) != ":" {
        return None;
    }
    let mut e = close + 2;
    let mut depth = 0i32;
    while e < m.tokens.len() {
        match tok_text(m, e) {
            "(" | "[" | "{" if m.brackets[e] != NONE => e = m.brackets[e] as usize,
            "<" => depth += 1,
            ">" => depth -= 1,
            "," | ")" | "=" if depth <= 0 => break,
            _ => {}
        }
        e += 1;
    }
    Some((close as u32 + 2, e as u32))
}

fn collapse(s: &str, max: usize) -> String {
    let joined = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() > max {
        let cut: String = joined.chars().take(max).collect();
        format!("{cut}…")
    } else {
        joined
    }
}

fn span_text(m: &FileModel, a: u32, b: u32) -> String {
    if a >= b || a as usize >= m.tokens.len() {
        return String::new();
    }
    let s = m.tokens[a as usize].start as usize;
    let e = m.tokens[(b as usize - 1).min(m.tokens.len() - 1)].end as usize;
    m.text.get(s..e).unwrap_or("").to_string()
}

/// The declared signature, in the style of TypeScript's quick info.
pub fn signature(r: &DRef) -> String {
    let m = &r.m;
    let Some(d) = r.decl() else {
        if r.tok != NONE {
            return format!("(property) {}", tok_text(m, r.tok as usize));
        }
        return format!("module \"{}\"", r.path.display());
    };
    let owner = m
        .decls
        .get(d.container as usize)
        .map(|c| format!("{}.", c.name))
        .unwrap_or_default();
    let head = |from: u32| collapse(&span_text(m, from, d.head_end), 400);
    let ty = || {
        d.ty.map(|(a, b)| format!(": {}", collapse(&span_text(m, a, b), 300)))
            .unwrap_or_default()
    };
    match d.kind {
        Kind::Function => format!("function {}{}", d.name, head(d.name_tok + 1)),
        Kind::Method | Kind::Getter | Kind::Setter => {
            let label = if d.kind == Kind::Method {
                "method"
            } else {
                "property"
            };
            if d.kind == Kind::Method {
                format!("({label}) {owner}{}{}", d.name, head(d.name_tok + 1))
            } else {
                format!("({label}) {owner}{}{}", d.name, ty())
            }
        }
        Kind::Constructor => format!(
            "constructor {}{}",
            m.decls
                .get(d.container as usize)
                .map(|c| c.name.as_str())
                .unwrap_or(""),
            head(d.name_tok + 1)
        ),
        Kind::Class | Kind::Interface | Kind::Enum | Kind::Namespace => head(d.start_tok),
        Kind::AmbientModule => format!("module \"{}\"", d.name),
        Kind::TypeAlias => {
            let mut s = head(d.start_tok);
            if let Some((a, b)) = d.init {
                s.push_str(" = ");
                s.push_str(&collapse(&span_text(m, a, b), 300));
            }
            s
        }
        Kind::EnumMember => {
            let init = d
                .init
                .map(|(a, b)| format!(" = {}", collapse(&span_text(m, a, b), 80)))
                .unwrap_or_default();
            format!("(enum member) {owner}{}{init}", d.name)
        }
        Kind::Property => format!("(property) {owner}{}{}", d.name, ty()),
        Kind::Param => format!("(parameter) {}{}", d.name, ty()),
        Kind::TypeParam => format!("(type parameter) {}", d.name),
        Kind::CatchVar => format!("(local var) {}{}", d.name, ty()),
        Kind::Var | Kind::Let | Kind::Const => {
            let kw = d.kind.label();
            if d.ty.is_some() {
                format!("{kw} {}{}", d.name, ty())
            } else if let Some((a, b)) = d.init {
                format!("{kw} {} = {}", d.name, collapse(&span_text(m, a, b), 120))
            } else {
                format!("{kw} {}", d.name)
            }
        }
        Kind::Import => format!("import {}", d.name),
        Kind::ExportDefault => {
            let init = d
                .init
                .map(|(a, b)| collapse(&span_text(m, a, b), 120))
                .unwrap_or_default();
            format!("export default {init}")
        }
    }
}

/// The /** ... */ block right before a declaration statement.
pub fn jsdoc(m: &FileModel, stmt_tok: u32) -> Option<String> {
    let start = m.tokens.get(stmt_tok as usize)?.start as usize;
    let idx = m.comments.partition_point(|c| (c.1 as usize) <= start);
    let &(a, b) = m.comments.get(idx.checked_sub(1)?)?;
    let between = m.text.get(b as usize..start)?;
    if !between.trim().is_empty() || !m.text[a as usize..].starts_with("/**") {
        return None;
    }
    let body = m.text.get(a as usize + 3..(b as usize).saturating_sub(2))?;
    let lines: Vec<String> = body
        .lines()
        .map(|l| {
            let t = l.trim_start();
            let t = t.strip_prefix('*').unwrap_or(t);
            t.strip_prefix(' ').unwrap_or(t).trim_end().to_string()
        })
        .collect();
    let text = lines.join("\n").trim().to_string();
    (!text.is_empty()).then_some(text)
}

pub fn name_byte(r: &DRef) -> u32 {
    let tok = match r.decl() {
        Some(d) => d.name_tok,
        None => r.tok,
    };
    r.m.tokens.get(tok as usize).map(|t| t.start).unwrap_or(0)
}

fn detail(path: &Path, workspace: &Path, line: u32) -> String {
    let file = path
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_default();
    let s = path.to_string_lossy();
    if let Some(idx) = s.rfind("/node_modules/") {
        let rest = &s[idx + 14..];
        let (pkg, _) = super::resolve::split_package(rest);
        return format!("{pkg} · {file}:{line}");
    }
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

pub fn location(r: &DRef, workspace: &Path) -> TsLocation {
    let (line, column, column_utf16) = if r.d == NONE && r.tok == NONE {
        (1, 1, 1)
    } else {
        position(&r.m, name_byte(r))
    };
    let (kind, name) = match r.decl() {
        Some(d) => (d.kind.label().to_string(), d.name.clone()),
        None if r.tok != NONE => (
            "property".to_string(),
            tok_text(&r.m, r.tok as usize)
                .trim_matches(['"', '\''])
                .to_string(),
        ),
        None => (
            "module".to_string(),
            r.path
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_default(),
        ),
    };
    TsLocation {
        path: r.path.to_string_lossy().to_string(),
        line,
        column,
        column_utf16,
        external: !r.path.starts_with(workspace)
            || r.path.components().any(|c| c.as_os_str() == "node_modules"),
        kind,
        name,
        signature: Some(signature(r)),
        doc: r.decl().and_then(|d| jsdoc(&r.m, d.stmt_tok)),
        detail: detail(&r.path, workspace, line),
    }
}

fn dedupe(v: Vec<DRef>) -> Vec<DRef> {
    let mut seen = std::collections::HashSet::new();
    v.into_iter()
        .filter(|r| {
            seen.insert((
                (*r.path).clone(),
                name_byte(r),
                r.d == NONE && r.tok == NONE,
            ))
        })
        .collect()
}

pub fn definition_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset_utf16: u32,
) -> TsDefinition {
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| PathBuf::from(workspace));
    with_session(workspace, path, text, |s, m, p| {
        let byte = utf16_to_byte(&m.text, offset_utf16);
        let (hits, approximate) = targets(s, &m, &p, byte);
        let locations = dedupe(hits)
            .iter()
            .take(20)
            .map(|r| location(r, &ws))
            .collect();
        TsDefinition {
            locations,
            approximate,
        }
    })
    .unwrap_or_default()
}

pub fn hover_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset_utf16: u32,
) -> Option<TsHover> {
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| PathBuf::from(workspace));
    with_session(workspace, path, text, |s, m, p| {
        let byte = utf16_to_byte(&m.text, offset_utf16);
        let (hits, approximate) = targets(s, &m, &p, byte);
        let hits = dedupe(hits);
        // Prefer the declaration that carries documentation (an overload
        // set documents its first signature, merged symbols any of them).
        let first = hits
            .iter()
            .find(|r| r.decl().is_some_and(|d| jsdoc(&r.m, d.stmt_tok).is_some()))
            .or(hits.first())?;
        let loc = location(first, &ws);
        Some(TsHover {
            name: loc.name.clone(),
            kind: loc.kind.clone(),
            signature: loc.signature.clone().unwrap_or_default(),
            doc: loc.doc.clone(),
            location: Some(loc),
            approximate,
        })
    })
    .flatten()
}

fn outline_kind(m: &FileModel, d: &super::scan::Decl) -> &'static str {
    let arrow_init = d.init.is_some_and(|(a, b)| {
        let toks: Vec<&str> = (a..b.min(a + 64))
            .map(|k| tok_text(m, k as usize))
            .collect();
        toks.first() == Some(&"function")
            || toks.contains(&"=>")
                && (toks.first() == Some(&"(")
                    || toks.get(1) == Some(&"=>")
                    || toks.first() == Some(&"async"))
    });
    match d.kind {
        Kind::Function => "function",
        Kind::Class => "class",
        Kind::Interface => "interface",
        Kind::TypeAlias => "type",
        Kind::Enum => "enum",
        Kind::Namespace | Kind::AmbientModule => "module",
        Kind::Method | Kind::Constructor | Kind::Getter | Kind::Setter => "method",
        Kind::Property if arrow_init => "method",
        Kind::Property | Kind::EnumMember => "field",
        Kind::Const if arrow_init => "function",
        Kind::Const => "constant",
        _ => "variable",
    }
}

fn outline_detail(m: &FileModel, d: &super::scan::Decl) -> Option<String> {
    let text = match d.kind {
        Kind::TypeAlias => d.init.map(|(a, b)| format!("= {}", span_text(m, a, b))),
        Kind::Class => d
            .heritage
            .iter()
            .find(|h| !h.0)
            .map(|&(_, a, b)| format!("extends {}", span_text(m, a, b))),
        Kind::Function | Kind::Method => d.ty.map(|(a, b)| span_text(m, a, b)),
        _ => d.ty.map(|(a, b)| span_text(m, a, b)),
    }?;
    let s = collapse(&text, 48);
    (!s.is_empty()).then_some(s)
}

fn outline_push(
    m: &FileModel,
    d: u32,
    depth: u32,
    out: &mut Vec<(u32, TsOutlineSymbol)>,
    seen: &mut std::collections::HashSet<u32>,
) {
    if !seen.insert(d) || depth > 6 {
        return;
    }
    let decl = &m.decls[d as usize];
    let Some(tok) = m.tokens.get(decl.name_tok as usize) else {
        return;
    };
    let (line, column, column_utf16) = position(m, tok.start);
    out.push((
        tok.start,
        TsOutlineSymbol {
            name: decl.name.clone(),
            kind: outline_kind(m, decl).to_string(),
            line,
            column,
            column_utf16,
            depth,
            detail: outline_detail(m, decl),
        },
    ));
    let mut children: Vec<u32> = decl.members.clone();
    if matches!(decl.kind, Kind::Namespace | Kind::AmbientModule) && decl.body_scope != NONE {
        children.extend(
            m.scopes[decl.body_scope as usize]
                .bindings
                .iter()
                .copied()
                .filter(|&b| m.decls[b as usize].kind != Kind::Import),
        );
    }
    let expand = matches!(
        decl.kind,
        Kind::Class
            | Kind::Interface
            | Kind::Enum
            | Kind::Namespace
            | Kind::AmbientModule
            | Kind::TypeAlias
    ) || matches!(
        decl.kind,
        Kind::Const | Kind::Let | Kind::Var | Kind::ExportDefault | Kind::Property
    ) && depth < 2;
    if expand {
        for c in children {
            outline_push(m, c, depth + 1, out, seen);
        }
    }
}

/// Outline symbols for one document, in source order.
pub fn outline_model(m: &FileModel) -> Vec<TsOutlineSymbol> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut top: Vec<u32> = m.scopes[0]
        .bindings
        .iter()
        .copied()
        .filter(|&b| !matches!(m.decls[b as usize].kind, Kind::Import))
        .collect();
    for (i, d) in m.decls.iter().enumerate() {
        let module_level = d.container == NONE
            && d.scope == NONE
            && (d.kind == Kind::ExportDefault && d.members.len() > 0
                || d.kind == Kind::Property && d.exported
                || d.kind == Kind::AmbientModule
                || d.default && matches!(d.kind, Kind::Function | Kind::Class));
        if module_level {
            top.push(i as u32);
        }
    }
    for d in top {
        outline_push(m, d, 0, &mut out, &mut seen);
    }
    out.sort_by_key(|(start, s)| (*start, s.depth));
    out.into_iter().map(|(_, s)| s).collect()
}

pub fn outline_sync(path: &str, text: String) -> Vec<TsOutlineSymbol> {
    let m = nav::parse(Path::new(path), text);
    outline_model(&m)
}
