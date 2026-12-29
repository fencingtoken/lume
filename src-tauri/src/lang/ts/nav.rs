//! Definition, hover and outline over the scanner's file models.
//!
//! Names resolve through lexical scopes, then through imports and export
//! chains (export *, export { a as b } from, export =, CommonJS). Member
//! access (a.b) is followed only when the receiver's type is explicit: a
//! type annotation, new C(), an imported class or namespace, an object
//! literal const, a declared return type, this inside a class, or super.
//! Everything else is a miss (or a same-file name match flagged
//! approximate) rather than a guess.

use super::lex::Tok;
use super::resolve::{stamp, JsonCache, Resolver, Stamp, Target};
use super::scan::{
    self, Decl, ExportWhat, FileModel, Imported, Kind, Role, ScopeKind, NAMESPACE, NONE, TYPE,
    VALUE,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Sources larger than this are not scanned.
const MAX_SOURCE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_DEPTH: u32 = 24;
/// Return statements inspected when inferring a function's return type.
const MAX_RETURNS: usize = 12;

/// File models cached by realpath, validated by modification time and size.
#[derive(Default)]
pub struct Caches {
    pub json: JsonCache,
    pub models: HashMap<PathBuf, (Stamp, Arc<FileModel>)>,
    pub overlay: Option<(PathBuf, u64, Arc<FileModel>)>,
    /// Global declarations per workspace, kept until one of their inputs
    /// changes; at most MAX_PROJECTS, least recently used evicted first.
    pub globals: HashMap<PathBuf, GlobalsEntry>,
}

pub struct GlobalsEntry {
    pub g: Arc<Globals>,
    /// Last time the inputs were stat-checked.
    pub validated: Instant,
    pub used: Instant,
}

/// Global names: TypeScript's lib files, @types packages, non-module .d.ts
/// files of the workspace and their declare global blocks; plus ambient
/// modules (declare module "x") by name.
#[derive(Default)]
pub struct Globals {
    pub names: HashMap<String, Vec<(Arc<PathBuf>, u32)>>,
    pub ambient: HashMap<String, Vec<(Arc<PathBuf>, u32)>>,
    /// UMD global names declared with `export as namespace X`.
    pub umd: HashMap<String, Vec<Arc<PathBuf>>>,
    /// Every indexed file (and the workspace configs) with its stamp.
    pub files: Vec<(PathBuf, Option<Stamp>)>,
    /// Walked directories with their mtime: entries added or removed.
    pub dirs: Vec<(PathBuf, Option<std::time::SystemTime>)>,
}

impl Globals {
    /// No input changed since the index was built.
    pub fn fresh(&self) -> bool {
        self.files.iter().all(|(p, s)| stamp(p) == *s)
            && self.dirs.iter().all(|(d, t)| dir_mtime(d) == *t)
    }
}

fn dir_mtime(d: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(d).and_then(|m| m.modified()).ok()
}

/// Inputs are re-checked at most this often (a stat per input file).
const GLOBALS_RECHECK: Duration = Duration::from_secs(2);
/// Workspaces whose global index stays in memory.
pub const MAX_PROJECTS: usize = 4;
const MAX_GLOBAL_FILES: usize = 1500;

/// One resolved declaration (d), a token without a declaration such as a
/// type-literal key (d NONE, tok set) or a whole module (both NONE).
#[derive(Clone)]
pub struct DRef {
    pub m: Arc<FileModel>,
    pub path: Arc<PathBuf>,
    pub d: u32,
    pub tok: u32,
}

impl DRef {
    pub fn decl(&self) -> Option<&Decl> {
        self.m.decls.get(self.d as usize)
    }
}

/// The type a value or type expression denotes, as far as navigation needs.
#[derive(Clone)]
pub enum Ty {
    /// A declaration; instance false for a class used as a value (statics).
    Decl(DRef, bool),
    /// A module or ambient module (namespace import).
    Module(DRef),
    /// An object type literal: the token index of its {.
    Literal(Arc<FileModel>, Arc<PathBuf>, u32),
    /// `Pick<T, K>` / `Omit<T, K>`: T filtered to the named keys.
    Mapped {
        base: Box<Ty>,
        keys: Vec<String>,
        omit: bool,
    },
    /// `Record<K, V>`: arbitrary property names whose values have type V.
    Index(Box<Ty>),
    /// An array `T[]` / `Array<T>` with its element type.
    Array(Box<Ty>),
    /// An object literal value expression: token index of its `{`.
    Object(Arc<FileModel>, Arc<PathBuf>, u32),
    /// A generic type application `Box<T>` / `RefObject<T>`.
    Applied(DRef, bool, Vec<Ty>),
    /// A tuple type `[A, B]` (also used for array destructuring).
    Tuple(Vec<Ty>),
    /// A union `A | B`: member lookups try each branch in order.
    Union(Vec<Ty>),
}

fn ty_same(a: &Ty, b: &Ty) -> bool {
    match (a, b) {
        (Ty::Decl(x, xi), Ty::Decl(y, yi)) => {
            xi == yi && x.d == y.d && x.tok == y.tok && Arc::ptr_eq(&x.m, &y.m)
        }
        (Ty::Module(x), Ty::Module(y)) => {
            x.d == y.d && x.tok == y.tok && Arc::ptr_eq(&x.m, &y.m)
        }
        (Ty::Literal(am, _, ao), Ty::Literal(bm, _, bo)) => {
            ao == bo && Arc::ptr_eq(am, bm)
        }
        (
            Ty::Mapped {
                base: ab,
                keys: ak,
                omit: ao,
            },
            Ty::Mapped {
                base: bb,
                keys: bk,
                omit: bo,
            },
        ) => ao == bo && ak == bk && ty_same(ab, bb),
        (Ty::Index(x), Ty::Index(y)) => ty_same(x, y),
        (Ty::Array(x), Ty::Array(y)) => ty_same(x, y),
        (Ty::Object(am, _, ao), Ty::Object(bm, _, bo)) => ao == bo && Arc::ptr_eq(am, bm),
        (Ty::Applied(x, xi, xa), Ty::Applied(y, yi, ya)) => {
            xi == yi
                && xa.len() == ya.len()
                && xa.iter().zip(ya.iter()).all(|(a, b)| ty_same(a, b))
                && x.d == y.d
                && Arc::ptr_eq(&x.m, &y.m)
        }
        (Ty::Tuple(x), Ty::Tuple(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| ty_same(a, b))
        }
        (Ty::Union(x), Ty::Union(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(a, b)| ty_same(a, b))
        }
        _ => false,
    }
}

pub fn file_flags(path: &Path) -> (bool, bool, bool) {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let ext = name.rsplit('.').next().unwrap_or("");
    let dts = name.ends_with(".d.ts") || name.ends_with(".d.mts") || name.ends_with(".d.cts");
    let js = matches!(ext, "js" | "jsx" | "mjs" | "cjs");
    let jsx = matches!(ext, "tsx" | "jsx" | "js");
    (jsx, dts, js)
}

pub fn parse(path: &Path, text: String) -> FileModel {
    let (jsx, dts, js) = file_flags(path);
    scan::scan(text, jsx, dts, js)
}

pub fn text_hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

pub struct Session<'c> {
    pub res: Resolver<'c>,
    globals_cache: &'c mut HashMap<PathBuf, GlobalsEntry>,
    globals: Option<Arc<Globals>>,
    models: &'c mut HashMap<PathBuf, (Stamp, Arc<FileModel>)>,
    overlay: Option<(PathBuf, Arc<FileModel>)>,
    depth: u32,
    /// Type parameter bindings currently in scope (`T` -> concrete type).
    subst: Vec<(String, Ty)>,
}

impl<'c> Session<'c> {
    pub fn new(
        caches: &'c mut Caches,
        workspace: PathBuf,
        overlay: Option<(PathBuf, Arc<FileModel>)>,
    ) -> Self {
        let Caches {
            json,
            models,
            globals,
            ..
        } = caches;
        if models.len() > 3000 {
            models.clear();
        }
        Session {
            res: Resolver::new(json, workspace),
            globals_cache: globals,
            globals: None,
            models,
            overlay,
            depth: 0,
            subst: Vec::new(),
        }
    }

    pub fn model(&mut self, path: &Path) -> Option<Arc<FileModel>> {
        if let Some((p, m)) = &self.overlay {
            if p == path {
                return Some(m.clone());
            }
        }
        let st = stamp(path)?;
        if st.1 > MAX_SOURCE_BYTES {
            return None;
        }
        if let Some((s, m)) = self.models.get(path) {
            if *s == st {
                return Some(m.clone());
            }
        }
        let bytes = std::fs::read(path).ok()?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let m = Arc::new(parse(path, text));
        self.models.insert(path.to_path_buf(), (st, m.clone()));
        Some(m)
    }

    /// The module an import specifier names, as a module DRef (d is the
    /// ambient module declaration, or NONE for the file).
    pub fn module(&mut self, from: &Path, spec: &str) -> Option<DRef> {
        let Some(Target { path, ambient }) = self.res.resolve(from, spec) else {
            let g = self.globals();
            let (p, d) = g.ambient.get(spec)?.first()?.clone();
            let m = self.model(&p)?;
            return Some(DRef {
                m,
                path: p,
                d,
                tok: NONE,
            });
        };
        let m = self.model(&path)?;
        let mut d = NONE;
        if let Some(name) = ambient {
            let alt = name
                .strip_prefix("node:")
                .map(String::from)
                .unwrap_or_else(|| format!("node:{name}"));
            d = m
                .decls
                .iter()
                .position(|x| x.kind == Kind::AmbientModule && (x.name == name || x.name == alt))
                .map(|i| i as u32)
                .unwrap_or(NONE);
        }
        if d == NONE {
            let bare = spec.strip_prefix("node:").unwrap_or(spec);
            let alt = format!("node:{bare}");
            d = m
                .decls
                .iter()
                .position(|x| {
                    x.kind == Kind::AmbientModule
                        && (x.name == spec || x.name == bare || x.name == alt)
                })
                .map(|i| i as u32)
                .unwrap_or(NONE);
        }
        Some(DRef {
            m,
            path: Arc::new(path),
            d,
            tok: NONE,
        })
    }
}

pub fn tok_text<'a>(m: &'a FileModel, i: usize) -> &'a str {
    match m.tokens.get(i) {
        Some(t) => &m.text[t.start as usize..t.end as usize],
        None => "",
    }
}

fn is_tok(m: &FileModel, i: usize, s: &str) -> bool {
    m.tokens
        .get(i)
        .is_some_and(|t| matches!(t.kind, Tok::Ident | Tok::Punct))
        && tok_text(m, i) == s
}

/// Innermost scope containing a byte offset.
pub fn scope_at(m: &FileModel, pos: u32) -> u32 {
    let mut best = 0u32;
    let mut best_len = u32::MAX;
    for (i, s) in m.scopes.iter().enumerate() {
        if s.start <= pos && pos < s.end.max(s.start + 1) && s.end - s.start <= best_len {
            best = i as u32;
            best_len = s.end - s.start;
        }
    }
    best
}

/// Bindings named name visible at pos with one of the wanted spaces; the
/// innermost scope that binds the name wins (all its merged declarations).
pub fn lookup(m: &FileModel, pos: u32, name: &str, want: u8) -> Vec<u32> {
    let mut s = scope_at(m, pos);
    loop {
        let scope = &m.scopes[s as usize];
        let hits: Vec<u32> = scope
            .bindings
            .iter()
            .copied()
            .filter(|&b| {
                let d = &m.decls[b as usize];
                d.name == name && d.ns & want != 0
            })
            .collect();
        if !hits.is_empty() {
            return hits;
        }
        if scope.parent == NONE {
            return Vec::new();
        }
        s = scope.parent;
    }
}

impl<'c> Session<'c> {
    fn enter(&mut self) -> bool {
        if self.depth >= MAX_DEPTH {
            return false;
        }
        self.depth += 1;
        true
    }

    /// Follow an import binding to what it names; other declarations stay.
    pub fn follow(&mut self, r: DRef) -> Vec<DRef> {
        let Some(d) = r.decl() else { return vec![r] };
        let Some(info) = d.import.clone() else {
            return vec![r];
        };
        if !self.enter() {
            return Vec::new();
        }
        let out = self.follow_import(&r, &info);
        self.depth -= 1;
        out
    }

    fn follow_import(&mut self, r: &DRef, info: &scan::ImportInfo) -> Vec<DRef> {
        if let Imported::Entity(a, b) = info.what {
            return self.qualified(
                &r.m,
                &r.path,
                a as usize,
                b as usize,
                VALUE | NAMESPACE | TYPE,
            );
        }
        let Some(module) = self.module(&r.path, &info.spec) else {
            return Vec::new();
        };
        match &info.what {
            Imported::Namespace => vec![module],
            Imported::Require => {
                let eq = self.export_lookup(&module, "=");
                if eq.is_empty() {
                    vec![module]
                } else {
                    eq
                }
            }
            Imported::Default => {
                let hits = self.export_lookup(&module, "default");
                if !hits.is_empty() {
                    return hits;
                }
                self.export_lookup(&module, "=")
            }
            Imported::Named(name) => {
                let hits = self.export_lookup(&module, name);
                if !hits.is_empty() {
                    return hits;
                }
                let eq = self.export_lookup(&module, "=");
                let mut out = Vec::new();
                for e in eq {
                    out.extend(self.static_member(&e, name));
                }
                out
            }
            Imported::Entity(..) => Vec::new(),
        }
    }

    /// Scope that holds a module's (or namespace's) own declarations.
    fn container_scope(module: &DRef) -> u32 {
        match module.decl() {
            Some(d) if d.body_scope != NONE => d.body_scope,
            _ => 0,
        }
    }

    /// Declarations a module exports under name, following re-exports.
    pub fn export_lookup(&mut self, module: &DRef, name: &str) -> Vec<DRef> {
        if !self.enter() {
            return Vec::new();
        }
        let out = self.export_lookup_inner(module, name);
        self.depth -= 1;
        out
    }

    fn export_lookup_inner(&mut self, module: &DRef, name: &str) -> Vec<DRef> {
        let m = module.m.clone();
        let container = if module.d == NONE { NONE } else { module.d };
        let cscope = Self::container_scope(module);
        let mk = |d: u32| DRef {
            m: m.clone(),
            path: module.path.clone(),
            d,
            tok: NONE,
        };
        let mut out = Vec::new();
        for e in m
            .exports
            .iter()
            .filter(|e| e.container == container && e.name == name)
        {
            match &e.what {
                ExportWhat::Local(local, tok) => {
                    let pos = m
                        .tokens
                        .get(*tok as usize)
                        .map(|t| t.start)
                        .unwrap_or(m.scopes[cscope as usize].start);
                    let mut hits = lookup(&m, pos, local, VALUE | TYPE | NAMESPACE);
                    if hits.is_empty() {
                        hits = m.scopes[cscope as usize]
                            .bindings
                            .iter()
                            .copied()
                            .filter(|&b| m.decls[b as usize].name == *local)
                            .collect();
                    }
                    for h in hits {
                        out.extend(self.follow(mk(h)));
                    }
                }
                ExportWhat::Decl(d) => out.push(mk(*d)),
                ExportWhat::ReExport { spec, name: n, .. } => {
                    if let Some(target) = self.module(&module.path, spec) {
                        if n == "*" {
                            out.push(target);
                        } else {
                            out.extend(self.export_lookup(&target, n));
                        }
                    }
                }
                ExportWhat::Star { .. } => {}
            }
        }
        if !out.is_empty() {
            return out;
        }
        let direct: Vec<u32> = m.scopes[cscope as usize]
            .bindings
            .iter()
            .copied()
            .filter(|&b| {
                let d = &m.decls[b as usize];
                d.exported && !d.default && d.name == name
            })
            .collect();
        for d in direct {
            out.extend(self.follow(mk(d)));
        }
        if container != NONE {
            if let Some(cd) = m.decls.get(container as usize) {
                for &mem in &cd.members {
                    let d = &m.decls[mem as usize];
                    if d.name == name && !out.iter().any(|o| o.d == mem) {
                        out.push(mk(mem));
                    }
                }
            }
        }
        if !out.is_empty() || name == "default" {
            return out;
        }
        let stars: Vec<String> = m
            .exports
            .iter()
            .filter(|e| e.container == container)
            .filter_map(|e| match &e.what {
                ExportWhat::Star { spec, .. } => Some(spec.clone()),
                _ => None,
            })
            .collect();
        for spec in stars {
            if let Some(target) = self.module(&module.path, &spec) {
                out.extend(self.export_lookup(&target, name));
                if !out.is_empty() {
                    break;
                }
            }
        }
        out
    }

    /// Resolve a dotted name in tokens [a, b) of m (A.B.C) in the wanted spaces.
    pub fn qualified(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
        want: u8,
    ) -> Vec<DRef> {
        if a >= b || a >= m.tokens.len() {
            return Vec::new();
        }
        let first = tok_text(m, a);
        let pos = m.tokens[a].start;
        let multi = b > a + 1;
        let mut cur: Vec<DRef> = self.lookup_g(
            m,
            path,
            pos,
            first,
            if multi {
                NAMESPACE | VALUE | TYPE
            } else {
                want
            },
        );
        cur = cur.into_iter().flat_map(|r| self.follow(r)).collect();
        let mut k = a + 1;
        while k + 1 < b && is_tok(m, k, ".") {
            let name = tok_text(m, k + 1).to_string();
            let mut next = Vec::new();
            for r in &cur {
                next.extend(self.static_member(r, &name));
            }
            cur = next.into_iter().flat_map(|r| self.follow(r)).collect();
            k += 2;
        }
        cur
    }

    fn mk(m: &Arc<FileModel>, path: &Arc<PathBuf>, d: u32) -> DRef {
        DRef {
            m: m.clone(),
            path: path.clone(),
            d,
            tok: NONE,
        }
    }

    /// Member of something used as a namespace (A.B in a qualified name).
    pub fn static_member(&mut self, r: &DRef, name: &str) -> Vec<DRef> {
        let Some(d) = r.decl() else {
            return if r.tok == NONE {
                self.module_member(r, name)
            } else {
                Vec::new()
            };
        };
        match d.kind {
            Kind::AmbientModule | Kind::Namespace => {
                let mut out = self.export_lookup(r, name);
                // Merged namespace declarations with the same name.
                if out.is_empty() && d.scope != NONE {
                    let others: Vec<u32> = r.m.scopes[d.scope as usize]
                        .bindings
                        .iter()
                        .copied()
                        .filter(|&b| b != r.d && r.m.decls[b as usize].name == d.name)
                        .collect();
                    for o in others {
                        let or = Self::mk(&r.m, &r.path, o);
                        out.extend(self.members(&Ty::Decl(or, false), name));
                    }
                }
                out
            }
            Kind::Interface | Kind::TypeAlias => self.members(&Ty::Decl(r.clone(), true), name),
            _ => {
                let mut out = Vec::new();
                for part in self.merged(r) {
                    if part.decl().is_some_and(|x| x.kind == Kind::Namespace) {
                        out.extend(self.export_lookup(&part, name));
                    }
                }
                if out.is_empty() {
                    out = self.member_of_value(r, name);
                }
                out
            }
        }
    }

    pub fn member_of_value(&mut self, r: &DRef, name: &str) -> Vec<DRef> {
        match self.type_of_value(r) {
            Some(ty) => self.members(&ty, name),
            None => Vec::new(),
        }
    }

    /// A member of a module namespace. `export = React` / `export default`
    /// namespaces carry the members, as in @types/react and its UMD global.
    fn module_member(&mut self, module: &DRef, name: &str) -> Vec<DRef> {
        let mut out = self.export_lookup(module, name);
        if out.is_empty() {
            let mut aliases = self.export_lookup(module, "=");
            if aliases.is_empty() {
                aliases = self.export_lookup(module, "default");
            }
            for alias in aliases {
                out.extend(self.static_member(&alias, name));
            }
        }
        out
    }

    /// Declarations with the same name merged into one symbol (interface
    /// merging, class + interface, namespace + function).
    fn merged(&mut self, r: &DRef) -> Vec<DRef> {
        let Some(d) = r.decl() else {
            return vec![r.clone()];
        };
        if Self::is_global(r) {
            let name = d.name.clone();
            let mut out = vec![r.clone()];
            for g in self.global(&name, VALUE | TYPE | NAMESPACE) {
                let gk = g.decl().map(|x| x.kind);
                if !(Arc::ptr_eq(&g.m, &r.m) && g.d == r.d)
                    && matches!(
                        gk,
                        Some(Kind::Interface | Kind::Class | Kind::Namespace | Kind::Enum)
                    )
                {
                    out.push(g);
                }
            }
            return out;
        }
        if d.scope == NONE {
            return vec![r.clone()];
        }
        let mut out = vec![r.clone()];
        for &b in &r.m.scopes[d.scope as usize].bindings {
            let o = &r.m.decls[b as usize];
            if b != r.d
                && o.name == d.name
                && matches!(
                    o.kind,
                    Kind::Interface | Kind::Class | Kind::Namespace | Kind::Enum
                )
            {
                out.push(Self::mk(&r.m, &r.path, b));
            }
        }
        out
    }

    pub fn members(&mut self, ty: &Ty, name: &str) -> Vec<DRef> {
        if !self.enter() {
            return Vec::new();
        }
        let out = self.members_inner(ty, name);
        self.depth -= 1;
        out
    }

    fn members_inner(&mut self, ty: &Ty, name: &str) -> Vec<DRef> {
        let (r, instance) = match ty {
            Ty::Module(r) => return self.module_member(r, name),
            Ty::Literal(m, path, open) => return literal_member(m, path, *open as usize, name),
            Ty::Mapped { base, keys, omit } => {
                if keys.iter().any(|key| key == name) == *omit {
                    return Vec::new();
                }
                return self.members(base, name);
            }
            Ty::Index(_) => return Vec::new(),
            Ty::Array(_) => {
                return match self.global_type("Array") {
                    Some(base) => self.members(&base, name),
                    None => Vec::new(),
                };
            }
            Ty::Object(m, path, open) => {
                return object_member(m, path, *open as usize, name);
            }
            Ty::Applied(r, instance, args) => {
                if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) {
                    let args = args.clone();
                    return match self.applied_alias_type(r, &args) {
                        Some(t) => self.members(&t, name),
                        None => Vec::new(),
                    };
                }
                (r.clone(), *instance)
            }
            Ty::Tuple(_) => return Vec::new(),
            Ty::Union(parts) => {
                for p in parts {
                    let hits = self.members(p, name);
                    if !hits.is_empty() {
                        return hits;
                    }
                }
                return Vec::new();
            }
            Ty::Decl(r, instance) => (r.clone(), *instance),
        };
        let Some(d) = r.decl() else { return Vec::new() };
        let mut out = Vec::new();
        match d.kind {
            Kind::Class | Kind::Interface => {
                for part in self.merged(&r) {
                    let pd = part.decl().unwrap();
                    let is_class = pd.kind == Kind::Class;
                    for &mem in &pd.members {
                        let md = &part.m.decls[mem as usize];
                        if md.name == name
                            && md.kind != Kind::Constructor
                            && (!is_class || md.is_static != instance)
                        {
                            out.push(Self::mk(&part.m, &part.path, mem));
                        }
                    }
                    if pd.kind == Kind::Namespace && !instance {
                        out.extend(self.export_lookup(&part, name));
                    }
                }
                if !out.is_empty() {
                    return out;
                }
                for part in self.merged(&r) {
                    let pd = part.decl().unwrap().clone();
                    for &(implements, a, b) in &pd.heritage {
                        if implements {
                            continue;
                        }
                        for (pa, pb) in split_commas(&part.m, a as usize, b as usize) {
                            let base = if pd.kind == Kind::Class {
                                self.eval_range(&part.m, &part.path, pa, pb)
                                    .map(|t| match t {
                                        Ty::Decl(b, false) => Ty::Decl(b, instance),
                                        other => other,
                                    })
                            } else {
                                self.resolve_type(&part.m, &part.path, pa, pb)
                            };
                            if let Some(base) = base {
                                out.extend(self.members(&base, name));
                            }
                        }
                    }
                    if !out.is_empty() {
                        break;
                    }
                }
                out
            }
            Kind::TypeAlias => {
                for &mem in &d.members {
                    if r.m.decls[mem as usize].name == name {
                        out.push(Self::mk(&r.m, &r.path, mem));
                    }
                }
                if out.is_empty() {
                    if let Some((a, b)) = d.init {
                        for (pa, pb) in split_top(&r.m, a as usize, b as usize, &["&", "|"]) {
                            if let Some(t) = self.resolve_type(&r.m, &r.path, pa, pb) {
                                out.extend(self.members(&t, name));
                                if !out.is_empty() {
                                    break;
                                }
                            }
                        }
                    }
                }
                out
            }
            Kind::Enum | Kind::Namespace | Kind::AmbientModule => {
                for part in self.merged(&r) {
                    let pd = part.decl().unwrap();
                    for &mem in &pd.members {
                        if part.m.decls[mem as usize].name == name {
                            out.push(Self::mk(&part.m, &part.path, mem));
                        }
                    }
                    if out.is_empty() && matches!(pd.kind, Kind::Namespace | Kind::AmbientModule) {
                        out.extend(self.export_lookup(&part, name));
                    }
                    if out.is_empty() && pd.kind == Kind::Class {
                        out.extend(self.members(&Ty::Decl(part.clone(), false), name));
                    }
                }
                out
            }
            _ => {
                for &mem in &d.members {
                    if r.m.decls[mem as usize].name == name {
                        out.push(Self::mk(&r.m, &r.path, mem));
                    }
                }
                if out.is_empty() && d.members.is_empty() {
                    out = self.member_of_value(&r, name);
                }
                out
            }
        }
    }

    /// The type of a declaration used as a value.
    pub fn type_of_value(&mut self, r: &DRef) -> Option<Ty> {
        let Some(d) = r.decl() else {
            return if r.tok == NONE {
                Some(Ty::Module(r.clone()))
            } else {
                self.member_value_type(r)
            };
        };
        if !self.enter() {
            return None;
        }
        let d = d.clone();
        let out = match d.kind {
            Kind::AmbientModule => Some(Ty::Module(r.clone())),
            Kind::Class | Kind::Enum | Kind::Namespace => Some(Ty::Decl(r.clone(), false)),
            Kind::Interface | Kind::TypeAlias => Some(Ty::Decl(r.clone(), true)),
            Kind::Import => {
                let targets = self.follow(r.clone());
                targets.first().and_then(|t| {
                    if t.d == r.d && Arc::ptr_eq(&t.m, &r.m) {
                        None
                    } else {
                        self.type_of_value(t)
                    }
                })
            }
            Kind::Param => self.param_value_type(r),
            Kind::Getter => self.getter_type(r),
            Kind::Function | Kind::Method | Kind::Constructor | Kind::TypeParam => None,
            _ => {
                let mut result = None;
                if matches!(d.kind, Kind::Const | Kind::Let | Kind::Var | Kind::CatchVar) {
                    if let Some(keys) = destructured_keys(&r.m, d.name_tok as usize) {
                        if let Some(t) = self.pattern_decl_type(&r.m, &r.path, &d) {
                            result = if keys.is_empty() {
                                Some(t)
                            } else {
                                self.member_path_type(&t, &keys)
                            };
                        }
                    }
                    if result.is_none() {
                        if let Some(idx) = array_destructure_index(&r.m, d.name_tok as usize) {
                            if let Some(t) = self.pattern_decl_type(&r.m, &r.path, &d) {
                                result = self.tuple_element_type(&t, idx);
                            }
                        }
                    }
                }
                if result.is_none() {
                    if let Some((a, b)) = d.for_of {
                        let et = self.eval_range(&r.m, &r.path, a as usize, b as usize);
                        if let Some(t) = et {
                            result = self.iter_element_type(&t);
                        }
                    }
                }
                if result.is_some() {
                    result
                } else if let Some((a, b)) = d.ty {
                    self.resolve_type(&r.m, &r.path, a as usize, b as usize)
                } else if !d.members.is_empty() {
                    Some(Ty::Decl(r.clone(), true))
                } else if let Some((a, b)) = d.init {
                    if b == a + 1
                        && d.kind == Kind::Property
                        && d.init == Some((d.name_tok, d.name_tok + 1))
                    {
                        // Shorthand property: the variable it copies.
                        let hits = lookup(&r.m, r.m.tokens[a as usize].start, &d.name, VALUE);
                        hits.into_iter().find(|&h| h != r.d).and_then(|h| {
                            let hr = Self::mk(&r.m, &r.path, h);
                            let f = self.follow(hr);
                            f.first().and_then(|x| self.type_of_value(x))
                        })
                    } else if direct_fn_scope(&r.m, a as usize, b as usize).is_some() {
                        // A function value: call results are inferred at the
                        // call site, but the value itself is not its result.
                        None
                    } else {
                        self.eval_range(&r.m, &r.path, a as usize, b as usize)
                    }
                } else {
                    None
                }
            }
        };
        self.depth -= 1;
        out
    }

    /// The type a type expression [a, b) names. Nullish members of a union
    /// are dropped (as before, `T | null` is T); a union of several non-null
    /// types becomes Ty::Union. Utility wrappers such as Readonly<T> are
    /// looked through.
    pub fn resolve_type(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        let (mut a, b) = strip_outer_parens(m, a, b);
        while a < b && matches!(tok_text(m, a), "|" | "&" | "readonly") {
            a += 1;
        }
        if a >= b || !self.enter() {
            return None;
        }
        let mut out: Vec<Ty> = Vec::new();
        for (pa, pb) in split_top(m, a, b, &["|"]) {
            let (mut pa, pb) = strip_outer_parens(m, pa, pb);
            while pa < pb && matches!(tok_text(m, pa), "|" | "&" | "readonly") {
                pa += 1;
            }
            if pa >= pb {
                continue;
            }
            if let Some(t) = self.resolve_type_inner(m, path, pa, pb) {
                let add = |t: Ty, out: &mut Vec<Ty>| {
                    if let Ty::Union(inner) = t {
                        for x in inner {
                            if !out.iter().any(|y| ty_same(y, &x)) {
                                out.push(x);
                            }
                        }
                    } else if !out.iter().any(|y| ty_same(y, &t)) {
                        out.push(t);
                    }
                };
                add(t, &mut out);
            }
        }
        self.depth -= 1;
        match out.len() {
            0 => None,
            1 => out.pop(),
            _ => Some(Ty::Union(out)),
        }
    }

    fn resolve_type_inner(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        i: usize,
        b: usize,
    ) -> Option<Ty> {
        let w = tok_text(m, i);
        if w == "{" {
            return Some(Ty::Literal(m.clone(), path.clone(), i as u32));
        }
        if w == "typeof" {
            let e = dotted_end(m, i + 1, b);
            let hits = self.qualified(m, path, i + 1, e, VALUE | NAMESPACE);
            return hits.first().and_then(|h| self.type_of_value(h));
        }
        if w == "[" {
            let close = m.brackets.get(i).copied()?;
            if close == NONE || close as usize >= b {
                return None;
            }
            let close = close as usize;
            let mut elems = Vec::new();
            for (a, c) in split_commas(m, i + 1, close) {
                match self.resolve_type(m, path, a, c) {
                    Some(t) => elems.push(t),
                    None => return None,
                }
            }
            return Some(Ty::Tuple(elems));
        }
        if w == "(" {
            let close = m.brackets.get(i).copied()? as usize;
            if close == NONE as usize || close >= b {
                return None;
            }
            if close + 2 < b && is_tok(m, close + 1, "[") && is_tok(m, close + 2, "]") {
                let elem = self.resolve_type(m, path, i + 1, close)?;
                return Some(Ty::Array(Box::new(elem)));
            }
            return self.resolve_type(m, path, i + 1, close);
        }
        if m.tokens[i].kind != Tok::Ident {
            return None;
        }
        let e = dotted_end(m, i, b).min(b);
        let mut after = e;
        let mut type_args: Option<Vec<Ty>> = None;
        if e < b && is_tok(m, e, "<") {
            let close = angle_close(m, e, b);
            if e == i + 1
                && matches!(
                    w,
                    "Readonly"
                        | "Partial"
                        | "Required"
                        | "NonNullable"
                        | "NoInfer"
                        | "Awaited"
                        | "PropsWithChildren"
                        | "PropsWithoutRef"
                )
            {
                return self.resolve_type(m, path, e + 1, close);
            }
            if e == i + 1 && matches!(w, "Pick" | "Omit") {
                let args = split_commas(m, e + 1, close);
                if args.len() < 2 {
                    return None;
                }
                let base = self.resolve_type(m, path, args[0].0, args[0].1)?;
                let keys = literal_keys(m, args[1].0, args[1].1)?;
                return Some(Ty::Mapped {
                    base: Box::new(base),
                    keys,
                    omit: w == "Omit",
                });
            }
            if e == i + 1 && w == "Record" {
                let args = split_commas(m, e + 1, close);
                if args.len() < 2 {
                    return None;
                }
                let value = self.resolve_type(m, path, args[1].0, args[1].1)?;
                return Some(Ty::Index(Box::new(value)));
            }
            if e == i + 1 && w == "ReturnType" {
                let args = split_commas(m, e + 1, close);
                if args.len() != 1 {
                    return None;
                }
                let (aa, ab) = args[0];
                if is_tok(m, aa, "typeof") {
                    let te = dotted_end(m, aa + 1, ab);
                    for h in self.qualified(m, path, aa + 1, te, VALUE | NAMESPACE) {
                        if let Some(t) = self.call_return_type(&h) {
                            return Some(t);
                        }
                    }
                    return None;
                }
                let mut k = aa;
                let mut depth = 0i32;
                while k < ab {
                    match tok_text(m, k) {
                        "(" | "[" | "{"
                            if m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE =>
                        {
                            k = m.brackets[k] as usize;
                        }
                        "<" => depth += 1,
                        ">" => depth -= 1,
                        "=>" if depth <= 0 => return self.resolve_type(m, path, k + 1, ab),
                        _ => {}
                    }
                    k += 1;
                }
                return None;
            }
            if e == i + 1 && matches!(w, "Array" | "ReadonlyArray") {
                let args = split_commas(m, e + 1, close);
                if args.len() != 1 {
                    return None;
                }
                let elem = self.resolve_type(m, path, args[0].0, args[0].1)?;
                return Some(Ty::Array(Box::new(elem)));
            }
            if e == i + 1
                && matches!(
                    w,
                    "ComponentProps" | "ComponentPropsWithRef" | "ComponentPropsWithoutRef"
                )
            {
                let args = split_commas(m, e + 1, close);
                if args.len() == 1 {
                    let (aa, ab) = args[0];
                    if is_tok(m, aa, "typeof") {
                        let te = dotted_end(m, aa + 1, ab).min(ab);
                        for h in self.qualified(m, path, aa + 1, te, VALUE | NAMESPACE) {
                            for target in self.follow(h) {
                                if let Some(t) = self.component_props_type(&target) {
                                    return Some(t);
                                }
                            }
                        }
                    }
                }
                return None;
            }
            let args = split_commas(m, e + 1, close);
            let mut resolved = Vec::new();
            let mut all = !args.is_empty();
            for (aa, ab) in args {
                match self.resolve_type(m, path, aa, ab) {
                    Some(t) => resolved.push(t),
                    None => {
                        all = false;
                        break;
                    }
                }
            }
            if all {
                type_args = Some(resolved);
            }
            after = close + 1;
        }
        if after < b && is_tok(m, after, "[") {
            return if is_tok(m, after + 1, "]") {
                let elem_end = if after > e { after } else { e };
                match self.resolve_type(m, path, i, elem_end) {
                    Some(elem) => Some(Ty::Array(Box::new(elem))),
                    None => self.global_type("Array"),
                }
            } else {
                None
            };
        }
        if e == i + 1 {
            let boxed = match w {
                "string" => Some("String"),
                "number" => Some("Number"),
                "boolean" => Some("Boolean"),
                "bigint" => Some("BigInt"),
                "symbol" => Some("Symbol"),
                "object" => Some("Object"),
                _ => None,
            };
            if let Some(b) = boxed {
                return self.global_type(b);
            }
        }
        if e == i + 1 && type_args.is_none() {
            if let Some(t) = self.subst_lookup(w) {
                return Some(t);
            }
        }
        let nullish = matches!(w, "null" | "undefined" | "void" | "never");
        if nullish {
            return if after < b && is_tok(m, after, "|") {
                self.resolve_type(m, path, after + 1, b)
            } else {
                None
            };
        }
        let hits = self.qualified(m, path, i, e, TYPE | NAMESPACE);
        for h in &hits {
            if let Some(d) = h.decl() {
                if d.kind == Kind::TypeParam {
                    continue;
                }
                if d.kind == Kind::Import
                    || d.ns & TYPE == 0 && !matches!(d.kind, Kind::Namespace | Kind::AmbientModule)
                {
                    continue;
                }
                if let Some(args) = type_args.take() {
                    return Some(Ty::Applied(h.clone(), true, args));
                }
                return Some(Ty::Decl(h.clone(), true));
            } else if h.tok == NONE {
                return Some(Ty::Module(h.clone()));
            }
        }
        None
    }

    /// The type of the value expression in [a, b).
    pub fn eval_range(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        if a >= b || b > m.tokens.len() || !self.enter() {
            return None;
        }
        let out = self.eval_range_inner(m, path, a, b);
        self.depth -= 1;
        out
    }

    fn eval_range_inner(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        let mut k = a;
        let mut cast = None;
        while k < b {
            let w = tok_text(m, k);
            if matches!(w, "(" | "[" | "{") && m.tokens[k].kind == Tok::Punct {
                k = (m.brackets[k] as usize).min(b);
            } else if w == "<" && k > a && m.tokens[k - 1].kind == Tok::Ident {
                k = angle_close(m, k, b);
            } else if (w == "as" || w == "satisfies")
                && k > a
                && m.tokens[k].kind == Tok::Ident
                && !is_tok(m, k + 1, "const")
            {
                cast = Some(k);
            } else if matches!(w, "?" | "||" | "??" | "&&" | "," | "=")
                && m.tokens[k].kind == Tok::Punct
            {
                // Conditional or logical expressions: only the cast is trusted.
                if cast.is_none() {
                    return None;
                }
            }
            k += 1;
        }
        if let Some(c) = cast {
            return self.resolve_type(m, path, c + 1, b);
        }
        let (pa, pb) = strip_outer_parens(m, a, b);
        if pa < pb && is_tok(m, pa, "{") && m.brackets.get(pa).copied() == Some((pb - 1) as u32) {
            return Some(Ty::Object(m.clone(), path.clone(), pa as u32));
        }
        let mut a = a;
        while is_tok(m, a, "await") && a + 1 < b {
            a += 1;
        }
        if is_tok(m, a, "new") {
            let e = dotted_end(m, a + 1, b);
            let hits = self.qualified(m, path, a + 1, e, VALUE | NAMESPACE);
            for h in hits {
                if h.decl()
                    .is_some_and(|d| matches!(d.kind, Kind::Var | Kind::Const | Kind::Let))
                {
                    // declare var Map: MapConstructor -> interface Map.
                    let name = h.decl().unwrap().name.clone();
                    if let Some(i) = self
                        .global(&name, TYPE)
                        .into_iter()
                        .find(|g| g.decl().is_some_and(|d| d.kind == Kind::Interface))
                    {
                        return Some(Ty::Decl(i, true));
                    }
                }
                if let Some(Ty::Decl(c, _)) = self.type_of_value(&h) {
                    return Some(Ty::Decl(c, true));
                }
            }
            return None;
        }
        let mut end = b - 1;
        if is_tok(m, end, ">") {
            let lt = angle_open_back(m, end, a);
            if lt > a {
                end = lt - 1;
            }
        }
        self.eval_end(m, path, end, a)
    }

    /// Type of the expression whose last token is j (not reaching before lo).
    pub fn eval_end(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        j: usize,
        lo: usize,
    ) -> Option<Ty> {
        if j >= m.tokens.len() || j < lo || !self.enter() {
            return None;
        }
        let out = self.eval_end_inner(m, path, j, lo);
        self.depth -= 1;
        out
    }

    fn eval_end_inner(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        j: usize,
        lo: usize,
    ) -> Option<Ty> {
        let w = tok_text(m, j);
        let t = m.tokens[j];
        if w == "!" && t.kind == Tok::Punct {
            return self.eval_end(m, path, j.checked_sub(1)?, lo);
        }
        if w == ")" && t.kind == Tok::Punct {
            let open = m.brackets[j];
            if open == NONE || (open as usize) < lo {
                return None;
            }
            let open = open as usize;
            let mut c = open.checked_sub(1)?;
            let mut explicit: Option<(usize, usize)> = None;
            if is_tok(m, c, ">") {
                let lt = angle_open_back(m, c, lo);
                if lt >= lo && lt < c {
                    explicit = Some((lt + 1, c));
                }
                c = lt.checked_sub(1)?;
            }
            let mut type_args = Vec::new();
            if let Some((ta, tb)) = explicit {
                let mut ok = true;
                for (aa, ab) in split_commas(m, ta, tb) {
                    match self.resolve_type(m, path, aa, ab) {
                        Some(t) => type_args.push(t),
                        None => {
                            ok = false;
                            break;
                        }
                    }
                }
                if !ok {
                    type_args.clear();
                }
            }
            let callee_ok = c >= lo
                && open > lo
                && (m.tokens[c].kind == Tok::Ident && !scan::is_reserved(tok_text(m, c))
                    || is_tok(m, c, ")")
                    || is_tok(m, c, "!"));
            if !callee_ok {
                return self.eval_range(m, path, open + 1, j);
            }
            let start = chain_start(m, c, lo);
            if start > lo && is_tok(m, start - 1, "new") {
                return match self.eval_end(m, path, c, start) {
                    Some(Ty::Decl(cls, _)) => {
                        if !type_args.is_empty()
                            && cls.decl().is_some_and(|d| d.kind == Kind::Class)
                        {
                            Some(Ty::Applied(cls, true, type_args))
                        } else {
                            Some(Ty::Decl(cls, true))
                        }
                    }
                    _ => None,
                };
            }
            let mut callees = Vec::new();
            let mut recv_ty = None;
            if m.tokens.get(c).is_some_and(|t| t.kind == Tok::Ident)
                && c >= 2
                && (is_tok(m, c - 1, ".") || is_tok(m, c - 1, "?."))
            {
                if let Some(recv) = self.eval_end(m, path, c - 2, lo) {
                    let name = tok_text(m, c).to_string();
                    callees = self
                        .members(&recv, &name)
                        .into_iter()
                        .flat_map(|h| self.follow(h))
                        .collect();
                    recv_ty = Some(recv);
                }
            }
            if callees.is_empty() {
                callees = self.decls_at_end(m, path, c, lo);
            }
            for callee in callees {
                if let Some(ty) = self.call_return_type_with(&callee, recv_ty.as_ref(), &type_args)
                {
                    return Some(ty);
                }
            }
            return None;
        }
        match t.kind {
            Tok::Str | Tok::Template => return self.global_type("String"),
            Tok::Num => return self.global_type("Number"),
            Tok::Regex => return self.global_type("RegExp"),
            Tok::Punct if w == "]" && m.brackets[j] != NONE => {
                let open = m.brackets[j] as usize;
                let operand_before = open > 0
                    && (m.tokens[open - 1].kind == Tok::Ident
                        && !scan::is_reserved(tok_text(m, open - 1))
                        || matches!(tok_text(m, open - 1), ")" | "]"));
                return if open <= lo || !operand_before {
                    self.global_type("Array")
                } else {
                    self.eval_end(m, path, open - 1, lo)
                        .and_then(|recv| self.index_value(&recv))
                };
            }
            Tok::Ident => {}
            _ => return None,
        }
        match w {
            "true" | "false" => return self.global_type("Boolean"),
            "this" => return self.this_type(m, path, t.start),
            "super" => {
                let Some(Ty::Decl(cls, instance)) = self.this_type(m, path, t.start) else {
                    return None;
                };
                let cd = cls.decl()?.clone();
                let &(_, a, b) = cd.heritage.iter().find(|h| !h.0)?;
                return match self.eval_range(&cls.m, &cls.path, a as usize, b as usize) {
                    Some(Ty::Decl(base, _)) => Some(Ty::Decl(base, instance)),
                    other => other,
                };
            }
            _ => {}
        }
        let is_member =
            j >= lo + 2 && j >= 2 && (is_tok(m, j - 1, ".") || is_tok(m, j - 1, "?."));
        let mut base = None;
        if is_member {
            let name = tok_text(m, j).to_string();
            if let Some(recv) = self.eval_end(m, path, j - 2, lo) {
                let hits = self.members(&recv, &name);
                let hits: Vec<DRef> = hits.into_iter().flat_map(|h| self.follow(h)).collect();
                for d in &hits {
                    if let Some(ty) = self.member_value_type_of(d, &recv) {
                        base = Some(ty);
                        break;
                    }
                }
                if base.is_none() {
                    if let Some(ty) = self.index_value(&recv) {
                        return Some(ty);
                    }
                }
            }
        } else {
            let decls = self.decls_at_end(m, path, j, lo);
            for d in &decls {
                let ty = self.type_of_value(d);
                if let Some(ty) = ty {
                    base = Some(ty);
                    break;
                }
            }
            let name = tok_text(m, j);
            if let Some(nt) = self.narrow_type(m, path, j, name, base.as_ref()) {
                return Some(nt);
            }
        }
        base
    }

    /// Declarations an identifier at j refers to as a value (after a dot:
    /// members of the receiver's type).
    pub fn decls_at_end(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        j: usize,
        lo: usize,
    ) -> Vec<DRef> {
        if m.tokens.get(j).map(|t| t.kind) != Some(Tok::Ident) {
            return Vec::new();
        }
        let name = tok_text(m, j).to_string();
        if j >= lo + 2 && j >= 2 && (is_tok(m, j - 1, ".") || is_tok(m, j - 1, "?.")) {
            let Some(recv) = self.eval_end(m, path, j - 2, lo) else {
                return Vec::new();
            };
            let hits = self.members(&recv, &name);
            return hits.into_iter().flat_map(|h| self.follow(h)).collect();
        }
        let hits = self.lookup_g(m, path, m.tokens[j].start, &name, VALUE | NAMESPACE);
        hits.into_iter().flat_map(|h| self.follow(h)).collect()
    }

    /// The type of this at pos: the enclosing class (instance, or statics in
    /// a static member) or the object literal of a method.
    pub fn this_type(&mut self, m: &Arc<FileModel>, path: &Arc<PathBuf>, pos: u32) -> Option<Ty> {
        let mut s = scope_at(m, pos);
        let mut is_static = false;
        loop {
            let scope = &m.scopes[s as usize];
            match scope.kind {
                ScopeKind::Class => {
                    let owner = scope.owner;
                    if owner == NONE {
                        return None;
                    }
                    return Some(Ty::Decl(Self::mk(m, path, owner), !is_static));
                }
                ScopeKind::Function => {
                    if scope.owner == NONE {
                        is_static = true;
                    } else {
                        let od = &m.decls[scope.owner as usize];
                        if od.container == NONE || !od.kind.is_member() && od.kind != Kind::Method {
                            return None;
                        }
                        let cont = &m.decls[od.container as usize];
                        if !matches!(cont.kind, Kind::Class | Kind::Interface) {
                            return Some(Ty::Decl(Self::mk(m, path, od.container), true));
                        }
                        is_static = od.is_static;
                    }
                }
                ScopeKind::Module | ScopeKind::Namespace => return None,
                _ => {}
            }
            if scope.parent == NONE {
                return None;
            }
            s = scope.parent;
        }
    }
}

impl<'c> Session<'c> {
    fn subst_lookup(&self, name: &str) -> Option<Ty> {
        self.subst
            .iter()
            .rev()
            .find(|(n, _)| n == name)
            .map(|(_, t)| t.clone())
    }

    fn decl_type_param_names(&self, r: &DRef) -> Vec<String> {
        let Some(d) = r.decl() else {
            return Vec::new();
        };
        if d.body_scope == NONE {
            return Vec::new();
        }
        scope_type_param_names(&r.m, d.body_scope)
    }

    fn callable_type_params(&mut self, r: &DRef, d: &Decl) -> Vec<String> {
        if d.body_scope != NONE {
            return scope_type_param_names(&r.m, d.body_scope);
        }
        if let Some((a, b)) = d.init {
            let (a, b) = (a as usize, b as usize);
            let mut k = a;
            if is_tok(&r.m, k, "async") {
                k += 1;
            }
            if is_tok(&r.m, k, "<") {
                let names = type_param_names_from_tokens(&r.m, k, b);
                if !names.is_empty() {
                    return names;
                }
            }
            if let Some(fs) = direct_fn_scope(&r.m, a, b) {
                let names = scope_type_param_names(&r.m, fs);
                if !names.is_empty() {
                    return names;
                }
            }
        }
        Vec::new()
    }

    fn subst_from_receiver(&self, recv: &Ty) -> Vec<(String, Ty)> {
        match recv {
            Ty::Applied(r, _, args) => self
                .decl_type_param_names(r)
                .into_iter()
                .zip(args.iter().cloned())
                .collect(),
            Ty::Mapped { base, .. } => self.subst_from_receiver(base),
            Ty::Union(parts) => {
                for p in parts {
                    let s = self.subst_from_receiver(p);
                    if !s.is_empty() {
                        return s;
                    }
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn resolve_type_subst(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
        subst: &[(String, Ty)],
    ) -> Option<Ty> {
        if subst.is_empty() {
            return self.resolve_type(m, path, a, b);
        }
        let base = self.subst.len();
        self.subst.extend(subst.iter().cloned());
        let out = self.resolve_type(m, path, a, b);
        self.subst.truncate(base);
        out
    }

    fn type_of_value_with_subst(&mut self, r: &DRef, subst: &[(String, Ty)]) -> Option<Ty> {
        if subst.is_empty() {
            return self.type_of_value(r);
        }
        let base = self.subst.len();
        self.subst.extend(subst.iter().cloned());
        let out = self.type_of_value(r);
        self.subst.truncate(base);
        out
    }

    fn member_value_type_of(&mut self, hit: &DRef, recv: &Ty) -> Option<Ty> {
        let subst = self
            .subst_find(recv, hit, 0)
            .unwrap_or_else(|| self.subst_from_receiver(recv));
        self.type_of_value_with_subst(hit, &subst)
    }

    fn owns_hit(&self, r: &DRef, hit: &DRef) -> bool {
        if !Arc::ptr_eq(&r.m, &hit.m) {
            return false;
        }
        if r.d == hit.d {
            return true;
        }
        hit.decl().is_some_and(|d| d.container == r.d)
    }

    fn subst_find(&mut self, recv: &Ty, hit: &DRef, depth: u32) -> Option<Vec<(String, Ty)>> {
        if depth > 8 {
            return None;
        }
        match recv {
            Ty::Applied(r, _, args) => {
                let subst: Vec<(String, Ty)> = self
                    .decl_type_param_names(r)
                    .into_iter()
                    .zip(args.iter().cloned())
                    .collect();
                if self.owns_hit(r, hit)
                    || (r.decl().is_some_and(|d| d.kind == Kind::TypeAlias)
                        && Arc::ptr_eq(&r.m, &hit.m))
                {
                    return Some(subst);
                }
                self.heritage_find(r, &subst, hit, depth)
            }
            Ty::Decl(r, _) => {
                let subst = Vec::new();
                if self.owns_hit(r, hit) {
                    return Some(subst);
                }
                self.heritage_find(r, &subst, hit, depth)
            }
            Ty::Union(parts) => {
                for p in parts {
                    if let Some(s) = self.subst_find(p, hit, depth + 1) {
                        return Some(s);
                    }
                }
                None
            }
            Ty::Mapped { base, .. } => self.subst_find(base, hit, depth + 1),
            _ => None,
        }
    }

    fn heritage_find(
        &mut self,
        r: &DRef,
        subst: &[(String, Ty)],
        hit: &DRef,
        depth: u32,
    ) -> Option<Vec<(String, Ty)>> {
        let d = r.decl()?.clone();
        if !matches!(d.kind, Kind::Class | Kind::Interface) {
            return None;
        }
        for part in self.merged(r) {
            let pd = part.decl()?.clone();
            for &(_implements, a, b) in &pd.heritage {
                for (pa, pb) in split_commas(&part.m, a as usize, b as usize) {
                    if let Some(base) =
                        self.resolve_type_subst(&part.m, &part.path, pa, pb, subst)
                    {
                        if let Some(found) = self.subst_find(&base, hit, depth + 1) {
                            return Some(found);
                        }
                    }
                }
            }
        }
        None
    }

    fn applied_alias_type(&mut self, r: &DRef, args: &[Ty]) -> Option<Ty> {
        let d = r.decl()?.clone();
        let (a, b) = d.init?;
        let names = self.decl_type_param_names(r);
        let subst: Vec<(String, Ty)> = names.into_iter().zip(args.iter().cloned()).collect();
        self.resolve_type_subst(&r.m, &r.path, a as usize, b as usize, &subst)
    }

    fn function_type_return(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        let mut k = a;
        let mut depth = 0i32;
        while k < b.min(m.tokens.len()) {
            match tok_text(m, k) {
                "(" | "[" | "{" if m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE => {
                    k = m.brackets[k] as usize;
                }
                "<" if m.tokens[k].kind == Tok::Punct => depth += 1,
                ">" if m.tokens[k].kind == Tok::Punct => depth -= 1,
                "=>" if depth <= 0 && m.tokens[k].kind == Tok::Punct => {
                    return self.resolve_type(m, path, k + 1, b);
                }
                ";" | "=" if depth <= 0 => return None,
                _ => {}
            }
            k += 1;
        }
        None
    }

    /// Return type of a call: the annotation, or for an unannotated function
    /// the union of types of its explicit return expressions.
    fn call_return_type(&mut self, r: &DRef) -> Option<Ty> {
        self.call_return_type_with(r, None, &[])
    }

    fn call_return_type_with(
        &mut self,
        r: &DRef,
        recv: Option<&Ty>,
        type_args: &[Ty],
    ) -> Option<Ty> {
        let d = r.decl()?.clone();
        let mut subst = recv
            .map(|x| {
                self.subst_find(x, r, 0)
                    .unwrap_or_else(|| self.subst_from_receiver(x))
            })
            .unwrap_or_default();
        if !type_args.is_empty() {
            for (name, t) in self
                .callable_type_params(r, &d)
                .into_iter()
                .zip(type_args.iter().cloned())
            {
                subst.retain(|(n, _)| n != &name);
                subst.push((name, t));
            }
        }
        let base = self.subst.len();
        self.subst.extend(subst);
        let out = self.call_return_type_inner(r, &d);
        self.subst.truncate(base);
        out
    }

    fn call_return_type_inner(&mut self, r: &DRef, d: &Decl) -> Option<Ty> {
        if let Some((a, b)) = d.ty {
            let is_fn = is_tok(&r.m, a as usize, "(") || is_tok(&r.m, a as usize, "<");
            if matches!(d.kind, Kind::Const | Kind::Let | Kind::Var | Kind::Property) && is_fn {
                if let Some(t) = self.function_type_return(&r.m, &r.path, a as usize, b as usize) {
                    return Some(t);
                }
            }
            return self.resolve_type(&r.m, &r.path, a as usize, b as usize);
        }
        let fs = match d.kind {
            Kind::Function | Kind::Method | Kind::Getter => {
                (d.body_scope != NONE).then_some(d.body_scope)
            }
            Kind::Const | Kind::Let | Kind::Var | Kind::Property | Kind::ExportDefault => d
                .init
                .and_then(|(a, b)| direct_fn_scope(&r.m, a as usize, b as usize)),
            _ => None,
        }?;
        self.scope_return_type(&r.m, &r.path, fs)
    }

    fn scope_return_type(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        fs: u32,
    ) -> Option<Ty> {
        let sc = m.scopes.get(fs as usize)?;
        if sc.owner != NONE {
            let od = m.decls.get(sc.owner as usize)?;
            if let Some((a, b)) = od.ty {
                return self.resolve_type(m, path, a as usize, b as usize);
            }
            if is_async_decl(m, od) || is_generator_decl(m, od) {
                return None;
            }
        } else if sc.kind == ScopeKind::Arrow {
            if is_async_scope(m, fs) {
                return None;
            }
            if let Some((a, b)) = arrow_return_annotation(m, fs) {
                return self.resolve_type(m, path, a as usize, b as usize);
            }
        } else {
            return None;
        }
        let rets = m.scopes.get(fs as usize)?.returns.clone();
        let mut types: Vec<Ty> = Vec::new();
        for (a, b) in rets.into_iter().take(MAX_RETURNS) {
            let (a, b) = (a as usize, b as usize);
            if a >= b || b > m.tokens.len() || is_fn_expr_range(m, a, b) {
                continue;
            }
            if let Some(t) = self.eval_range(m, path, a, b) {
                if !types.iter().any(|x| ty_same(x, &t)) {
                    types.push(t);
                }
            }
        }
        match types.len() {
            0 => None,
            1 => types.pop(),
            _ => Some(Ty::Union(types)),
        }
    }

    fn getter_type(&mut self, r: &DRef) -> Option<Ty> {
        let d = r.decl()?.clone();
        if let Some((a, b)) = d.ty {
            return self.resolve_type(&r.m, &r.path, a as usize, b as usize);
        }
        if d.body_scope != NONE {
            return self.scope_return_type(&r.m, &r.path, d.body_scope);
        }
        None
    }

    fn param_value_type(&mut self, r: &DRef) -> Option<Ty> {
        let d = r.decl()?.clone();
        if let Some((a, b)) = d.ty {
            return self.resolve_type(&r.m, &r.path, a as usize, b as usize);
        }
        let tok = d.name_tok as usize;
        match destructured_keys(&r.m, tok) {
            Some(keys) => {
                let props = self.pattern_decl_type(&r.m, &r.path, &d)?;
                if keys.is_empty() {
                    return Some(props);
                }
                self.member_path_type(&props, &keys)
            }
            None => self.component_props_for_param(&r.m, &r.path, tok),
        }
    }

    /// Type of the binding pattern a declaration belongs to: annotation,
    /// component props context, `for-of` element type or destructuring
    /// initializer.
    fn pattern_decl_type(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        d: &Decl,
    ) -> Option<Ty> {
        if let Some((a, b)) = d.pattern_ty {
            return self.resolve_type(m, path, a as usize, b as usize);
        }
        if d.kind == Kind::Param {
            return self.component_props_for_param(m, path, d.name_tok as usize);
        }
        if let Some((a, b)) = d.for_of {
            let iter = self.eval_range(m, path, a as usize, b as usize)?;
            return self.iter_element_type(&iter);
        }
        if let Some((a, b)) = d.destructure_init {
            return self.eval_range(m, path, a as usize, b as usize);
        }
        None
    }

    fn member_path_type(&mut self, ty: &Ty, keys: &[String]) -> Option<Ty> {
        let mut cur = ty.clone();
        for (i, key) in keys.iter().enumerate() {
            let hits = self.members(&cur, key);
            let hit = hits.first()?.clone();
            if i + 1 == keys.len() {
                return self.member_value_type_of(&hit, &cur);
            }
            cur = self.member_value_type_of(&hit, &cur)?;
        }
        None
    }

    fn member_path_hits(&mut self, ty: &Ty, keys: &[String]) -> Option<Vec<DRef>> {
        let mut cur = ty.clone();
        let last = keys.len().saturating_sub(1);
        for (i, key) in keys.iter().enumerate() {
            let hits = self.members(&cur, key);
            if i == last {
                return (!hits.is_empty()).then_some(hits);
            }
            let hit = hits.first()?.clone();
            cur = self.member_value_type_of(&hit, &cur)?;
        }
        None
    }

    /// The property declaration of a destructured binding (parameter or
    /// variable) when its pattern type is known.
    pub fn destructured_member(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        tok: usize,
        d: &Decl,
    ) -> Option<Vec<DRef>> {
        let keys = destructured_keys(m, tok)?;
        if keys.is_empty() {
            return None;
        }
        let props = self.pattern_decl_type(m, path, d)?;
        self.member_path_hits(&props, &keys)
    }

    /// Type of a member that has no declaration of its own: an inline type
    /// literal member (`{ side: T }`) or an object literal property.
    fn member_value_type(&mut self, r: &DRef) -> Option<Ty> {
        let m = &r.m;
        let path = &r.path;
        let tok = r.tok as usize;
        if m.type_pos.get(tok).copied().unwrap_or(false) {
            let mut k = tok + 1;
            if is_tok(m, k, "?") {
                k += 1;
            }
            if !is_tok(m, k, ":") {
                return None;
            }
            let a = k + 1;
            let b = type_member_end(m, a);
            if a >= b {
                return None;
            }
            return self.resolve_type(m, path, a, b);
        }
        let k = tok + 1;
        if is_tok(m, k, ":") {
            let a = k + 1;
            let b = object_value_end(m, a);
            if a >= b {
                return None;
            }
            return self.eval_range(m, path, a, b);
        }
        if is_tok(m, k, "(") || is_tok(m, k, "<") {
            return None;
        }
        // Shorthand property: the type of the variable it copies.
        let name = tok_text(m, tok).to_string();
        let hits = lookup(m, m.tokens[tok].start, &name, VALUE | NAMESPACE);
        for h in hits {
            let hr = Self::mk(m, path, h);
            let followed = self.follow(hr);
            if let Some(x) = followed.first() {
                if let Some(t) = self.type_of_value(x) {
                    return Some(t);
                }
            }
        }
        None
    }

    fn iter_element_type(&mut self, ty: &Ty) -> Option<Ty> {
        if !self.enter() {
            return None;
        }
        let out = self.iter_element_type_inner(ty);
        self.depth -= 1;
        out
    }

    fn iter_element_type_inner(&mut self, ty: &Ty) -> Option<Ty> {
        match ty {
            Ty::Array(e) => Some((**e).clone()),
            Ty::Tuple(items) => items.first().cloned(),
            Ty::Union(parts) => {
                let mut out = Vec::new();
                for p in parts {
                    if let Some(t) = self.iter_element_type(p) {
                        if !out.iter().any(|x| ty_same(x, &t)) {
                            out.push(t);
                        }
                    }
                }
                match out.len() {
                    0 => None,
                    1 => out.pop(),
                    _ => Some(Ty::Union(out)),
                }
            }
            Ty::Decl(r, true) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let d = r.decl()?.clone();
                let (a, b) = d.init?;
                let t = self.resolve_type(&r.m, &r.path, a as usize, b as usize)?;
                self.iter_element_type(&t)
            }
            Ty::Applied(r, true, args) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let args = args.clone();
                let t = self.applied_alias_type(r, &args)?;
                self.iter_element_type(&t)
            }
            _ => None,
        }
    }

    fn tuple_element_type(&mut self, ty: &Ty, idx: usize) -> Option<Ty> {
        if !self.enter() {
            return None;
        }
        let out = self.tuple_element_type_inner(ty, idx);
        self.depth -= 1;
        out
    }

    fn tuple_element_type_inner(&mut self, ty: &Ty, idx: usize) -> Option<Ty> {
        match ty {
            Ty::Tuple(items) => items.get(idx).cloned(),
            Ty::Array(e) => Some((**e).clone()),
            Ty::Union(parts) => {
                let mut out = Vec::new();
                for p in parts {
                    if let Some(t) = self.tuple_element_type(p, idx) {
                        if !out.iter().any(|x| ty_same(x, &t)) {
                            out.push(t);
                        }
                    }
                }
                match out.len() {
                    0 => None,
                    1 => out.pop(),
                    _ => Some(Ty::Union(out)),
                }
            }
            Ty::Decl(r, true) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let d = r.decl()?.clone();
                let (a, b) = d.init?;
                let t = self.resolve_type(&r.m, &r.path, a as usize, b as usize)?;
                self.tuple_element_type(&t, idx)
            }
            Ty::Applied(r, true, args) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let args = args.clone();
                let t = self.applied_alias_type(r, &args)?;
                self.tuple_element_type(&t, idx)
            }
            _ => None,
        }
    }

    /// The props type of a component declaration: an FC/FunctionComponent/
    /// ComponentType annotation, forwardRef's second type argument, a class
    /// component's Component<Props> heritage, or the first parameter type.
    pub fn component_props_type(&mut self, r: &DRef) -> Option<Ty> {
        let d = r.decl()?.clone();
        let (m, path) = (r.m.clone(), r.path.clone());
        if let Some((a, b)) = d.ty {
            if let Some((pa, pb)) = wrapper_props_range(&m, a as usize, b as usize) {
                if let Some(t) = self.resolve_type(&m, &path, pa, pb) {
                    return Some(t);
                }
            }
        }
        if d.kind == Kind::Class {
            for &(implements, a, b) in &d.heritage {
                if implements {
                    continue;
                }
                if let Some((pa, pb)) = wrapper_props_range(&m, a as usize, b as usize) {
                    if let Some(t) = self.resolve_type(&m, &path, pa, pb) {
                        return Some(t);
                    }
                }
            }
        }
        if let Some((a, b)) = d.init {
            let (a, b) = (a as usize, b as usize);
            if direct_fn_scope(&m, a, b).is_none() {
                if let Some((pa, pb)) = forward_ref_props_range(&m, a, b) {
                    if let Some(t) = self.resolve_type(&m, &path, pa, pb) {
                        return Some(t);
                    }
                }
            }
            if let Some(fs) = first_fn_scope_in_init(&m, a, b) {
                if let Some((pa, pb)) = first_param_type_range(&m, fs) {
                    if let Some(t) = self.resolve_type(&m, &path, pa as usize, pb as usize) {
                        return Some(t);
                    }
                }
            }
            if let Some(t) = self.memo_props(&m, &path, a, b) {
                return Some(t);
            }
        }
        if d.body_scope != NONE {
            if let Some((pa, pb)) = first_param_type_range(&m, d.body_scope) {
                if let Some(t) = self.resolve_type(&m, &path, pa as usize, pb as usize) {
                    return Some(t);
                }
            }
        }
        None
    }

    fn memo_props(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        if !self.enter() {
            return None;
        }
        let out = self.memo_props_inner(m, path, a, b);
        self.depth -= 1;
        out
    }

    fn memo_props_inner(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        let mut k = a;
        if is_tok(m, k, "React") && is_tok(m, k + 1, ".") {
            k += 2;
        }
        if !is_tok(m, k, "memo") || !is_tok(m, k + 1, "(") {
            return None;
        }
        let close = m.brackets.get(k + 1).copied()? as usize;
        if close == NONE as usize || close <= k + 1 || close >= b {
            return None;
        }
        let mut e = k + 2;
        while e < close {
            if matches!(tok_text(m, e), "(" | "[" | "{")
                && m.tokens[e].kind == Tok::Punct
                && m.brackets[e] != NONE
            {
                e = m.brackets[e] as usize;
            } else if is_tok(m, e, ",") {
                break;
            }
            e += 1;
        }
        if e <= k + 2 || m.tokens.get(k + 2).map(|t| t.kind) != Some(Tok::Ident) {
            return None;
        }
        let de = dotted_end(m, k + 2, e).min(e);
        if de != e {
            return None;
        }
        for h in self.qualified(m, path, k + 2, de, VALUE | NAMESPACE) {
            for target in self.follow(h) {
                if let Some(t) = self.component_props_type(&target) {
                    return Some(t);
                }
            }
        }
        None
    }

    fn component_props_for_param(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        tok: usize,
    ) -> Option<Ty> {
        let pos = m.tokens.get(tok)?.start;
        let mut s = scope_at(m, pos);
        let mut guard = 0;
        while !matches!(
            m.scopes.get(s as usize).map(|x| x.kind),
            Some(ScopeKind::Function | ScopeKind::Arrow)
        ) {
            let p = m.scopes.get(s as usize)?.parent;
            if p == NONE || p == s {
                return None;
            }
            s = p;
            guard += 1;
            if guard > 16 {
                return None;
            }
        }
        if !first_param_contains(m, s, tok) {
            return None;
        }
        let sc = m.scopes.get(s as usize)?.clone();
        let start_tok = token_starting_at(m, sc.start)?;
        let enc = if sc.owner != NONE {
            let od = m.decls.get(sc.owner as usize)?;
            enclosing_init_decl(m, od.start_tok as usize)
                .or_else(|| enclosing_init_decl(m, start_tok))
        } else {
            enclosing_init_decl(m, start_tok)
        }?;
        let enc_decl = m.decls.get(enc)?;
        let (a, b) = enc_decl.init?;
        let comp_fs = direct_fn_scope(m, a as usize, b as usize)
            .or_else(|| first_fn_scope_in_init(m, a as usize, b as usize));
        if comp_fs != Some(s) {
            return None;
        }
        let er = Self::mk(m, path, enc as u32);
        self.component_props_type(&er)
    }

    fn index_value(&mut self, ty: &Ty) -> Option<Ty> {
        if !self.enter() {
            return None;
        }
        let out = self.index_value_inner(ty);
        self.depth -= 1;
        out
    }

    fn index_value_inner(&mut self, ty: &Ty) -> Option<Ty> {
        match ty {
            Ty::Index(v) => Some((**v).clone()),
            Ty::Array(e) => Some((**e).clone()),
            Ty::Mapped { base, .. } => self.index_value(base),
            Ty::Union(parts) => {
                let mut out = Vec::new();
                for p in parts {
                    if let Some(t) = self.index_value(p) {
                        if !out.iter().any(|x| ty_same(x, &t)) {
                            out.push(t);
                        }
                    }
                }
                match out.len() {
                    0 => None,
                    1 => out.pop(),
                    _ => Some(Ty::Union(out)),
                }
            }
            Ty::Decl(r, true) => {
                let d = r.decl()?.clone();
                if d.kind == Kind::TypeAlias {
                    if let Some((a, b)) = d.init {
                        let t = self.resolve_type(&r.m, &r.path, a as usize, b as usize)?;
                        return self.index_value(&t);
                    }
                }
                None
            }
            Ty::Applied(r, true, args) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let args = args.clone();
                let t = self.applied_alias_type(r, &args)?;
                self.index_value(&t)
            }
            _ => None,
        }
    }

    /// Narrow a local binding at tok using enclosing &&, if/while and ternary
    /// conditions (instanceof, typeof equality, null checks, truthiness).
    fn narrow_type(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        tok: usize,
        name: &str,
        base: Option<&Ty>,
    ) -> Option<Ty> {
        let here = lookup(m, m.tokens.get(tok)?.start, name, VALUE | NAMESPACE);
        if here.is_empty() {
            return None;
        }
        let mut atoms: Vec<(usize, Narrow)> = switch_discriminants(m, tok)
            .into_iter()
            .map(|(v, prop, lit)| (v, Narrow::Discriminant { prop, lit }))
            .collect();
        let mut conds = Vec::new();
        conds.extend(and_conditions(m, tok));
        conds.extend(if_conditions(m, tok));
        conds.extend(ternary_conditions(m, tok));
        if conds.is_empty() && atoms.is_empty() {
            return None;
        }
        conds.sort_unstable();
        conds.dedup();
        let mut cur: Option<Ty> = base.cloned();
        let mut changed = false;
        for (a, b) in conds {
            atoms.extend(self.parse_cond_range(m, path, a, b));
        }
        for (vtok, op) in atoms {
                if m.tokens.get(vtok).is_none() || tok_text(m, vtok) != name {
                    continue;
                }
                let there = lookup(m, m.tokens[vtok].start, name, VALUE | NAMESPACE);
                if there != here {
                    continue;
                }
                match op {
                    Narrow::Replace(t) => {
                        cur = Some(t);
                        changed = true;
                    }
                    Narrow::NonNullish => {
                        if let Some(t) = cur.as_ref() {
                            let nt = non_nullish(t);
                            if !ty_same(t, &nt) {
                                cur = Some(nt);
                            }
                            changed = true;
                        }
                    }
                    Narrow::Discriminant { prop, lit } => {
                        if let Some(t) = cur.as_ref() {
                            if let Some(nt) = self.filter_discriminant(t, &prop, &lit) {
                                if !ty_same(t, &nt) {
                                    cur = Some(nt);
                                    changed = true;
                                }
                            }
                        }
                    }
                }
        }
        if changed {
            cur
        } else {
            None
        }
    }

    fn parse_cond_range(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Vec<(usize, Narrow)> {
        let mut out = Vec::new();
        let (a, b) = strip_outer_parens(m, a, b);
        if a >= b || b > m.tokens.len() {
            return out;
        }
        if has_top_level_op(m, a, b, &["||", "??"]) {
            return out;
        }
        let parts = split_cond(m, a, b, &["&&"]);
        if parts.len() > 1 {
            for (pa, pb) in parts {
                out.extend(self.parse_cond_range(m, path, pa, pb));
            }
            return out;
        }
        self.parse_cond_atom(m, path, a, b, &mut out);
        out
    }

    fn parse_cond_atom(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
        out: &mut Vec<(usize, Narrow)>,
    ) {
        let (a, b) = strip_outer_parens(m, a, b);
        if a >= b || b > m.tokens.len() {
            return;
        }
        if is_tok(m, a, "!") {
            return;
        }
        if let Some(k) = find_top_level_tok(m, a, b, "instanceof") {
            if k > a && k + 1 < b {
                if let Some(v) = simple_ident(m, a, k) {
                    if let Some(ty) = self.resolve_type(m, path, k + 1, b) {
                        let inst = match ty {
                            Ty::Decl(r, _) => Ty::Decl(r, true),
                            other => other,
                        };
                        out.push((v, Narrow::Replace(inst)));
                    }
                }
            }
            return;
        }
        if let Some((vtok, s)) = typeof_pattern(m, a, b) {
            if let Some(t) = self.typeof_type(&s) {
                out.push((vtok, Narrow::Replace(t)));
            }
            return;
        }
        if let Some((vtok, non_null)) = null_check(m, a, b) {
            if non_null {
                out.push((vtok, Narrow::NonNullish));
            }
            return;
        }
        if let Some((vtok, prop, lit)) = discriminant_eq(m, a, b) {
            out.push((vtok, Narrow::Discriminant { prop, lit }));
            return;
        }
        let end = if b > a + 1 && is_tok(m, b - 1, "!") {
            b - 1
        } else {
            b
        };
        if let Some(v) = simple_ident(m, a, end) {
            out.push((v, Narrow::NonNullish));
        }
    }

    fn typeof_type(&mut self, s: &str) -> Option<Ty> {
        let name = match s {
            "string" => "String",
            "number" => "Number",
            "boolean" => "Boolean",
            "bigint" => "BigInt",
            "symbol" => "Symbol",
            "function" => "Function",
            _ => return None,
        };
        self.global_type(name)
    }

    fn expand_branches(&mut self, ty: &Ty, out: &mut Vec<Ty>, depth: u32) {
        if depth > 8 {
            out.push(ty.clone());
            return;
        }
        match ty {
            Ty::Union(parts) => {
                for p in parts {
                    self.expand_branches(p, out, depth + 1);
                }
            }
            Ty::Decl(r, true) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let d = match r.decl() {
                    Some(d) => d.clone(),
                    None => {
                        out.push(ty.clone());
                        return;
                    }
                };
                if let Some((a, b)) = d.init {
                    if let Some(t) = self.resolve_type(&r.m, &r.path, a as usize, b as usize) {
                        if !ty_same(&t, ty) {
                            self.expand_branches(&t, out, depth + 1);
                            return;
                        }
                    }
                }
                out.push(ty.clone());
            }
            Ty::Applied(r, true, args) if r.decl().is_some_and(|d| d.kind == Kind::TypeAlias) => {
                let args = args.clone();
                if let Some(t) = self.applied_alias_type(r, &args) {
                    if !ty_same(&t, ty) {
                        self.expand_branches(&t, out, depth + 1);
                        return;
                    }
                }
                out.push(ty.clone());
            }
            _ => out.push(ty.clone()),
        }
    }

    fn branch_discriminant(&mut self, branch: &Ty, prop: &str) -> Option<String> {
        let r = match branch {
            Ty::Literal(m, path, open) => {
                let hit = literal_member(m, path, *open as usize, prop)
                    .into_iter()
                    .next()?;
                let tok = hit.tok as usize;
                let mut k = tok + 1;
                if is_tok(m, k, "?") {
                    k += 1;
                }
                if !is_tok(m, k, ":") {
                    return None;
                }
                let vtok = k + 1;
                return (m.tokens.get(vtok).map(|t| t.kind) == Some(Tok::Str))
                    .then(|| tok_text(m, vtok).trim_matches(['"', '\'']).to_string());
            }
            Ty::Decl(r, true) => r,
            Ty::Applied(r, true, _) => r,
            _ => return None,
        };
        let d = r.decl()?.clone();
        if !matches!(d.kind, Kind::Interface | Kind::Class) {
            return None;
        }
        for &mem in &d.members {
            let md = r.m.decls.get(mem as usize)?;
            if md.name == prop {
                if let Some((a, b)) = md.ty {
                    if b == a + 1
                        && r.m.tokens.get(a as usize).map(|t| t.kind) == Some(Tok::Str)
                    {
                        return Some(
                            tok_text(&r.m, a as usize)
                                .trim_matches(['"', '\''])
                                .to_string(),
                        );
                    }
                }
            }
        }
        None
    }

    fn filter_discriminant(&mut self, ty: &Ty, prop: &str, lit: &str) -> Option<Ty> {
        let mut branches = Vec::new();
        self.expand_branches(ty, &mut branches, 0);
        if branches.len() < 2 {
            return None;
        }
        let mut kept = Vec::new();
        for b in &branches {
            match self.branch_discriminant(b, prop) {
                Some(v) => {
                    if v == lit {
                        kept.push(b.clone());
                    }
                }
                None => kept.push(b.clone()),
            }
        }
        if kept.is_empty() || kept.len() == branches.len() {
            return None;
        }
        if kept.len() == 1 {
            kept.pop()
        } else {
            Some(Ty::Union(kept))
        }
    }
}

/// Exclusive end of a dotted name A.B.C starting at i.
pub fn dotted_end(m: &FileModel, i: usize, b: usize) -> usize {
    let mut e = i + 1;
    while e + 1 < b
        && is_tok(m, e, ".")
        && m.tokens.get(e + 1).is_some_and(|t| t.kind == Tok::Ident)
    {
        e += 2;
    }
    e.min(m.tokens.len())
}

fn angle_close(m: &FileModel, i: usize, b: usize) -> usize {
    let mut depth = 0;
    let mut k = i;
    while k < b.min(m.tokens.len()) {
        match tok_text(m, k) {
            "<" => depth += 1,
            ">" => {
                depth -= 1;
                if depth == 0 {
                    return k;
                }
            }
            "(" | "[" | "{" if m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE => {
                k = m.brackets[k] as usize
            }
            _ => {}
        }
        k += 1;
    }
    b
}

fn angle_open_back(m: &FileModel, j: usize, lo: usize) -> usize {
    let mut depth = 0;
    let mut k = j;
    loop {
        match tok_text(m, k) {
            ">" => depth += 1,
            "<" => {
                depth -= 1;
                if depth == 0 {
                    return k;
                }
            }
            ")" | "]" | "}" if m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE => {
                k = m.brackets[k] as usize
            }
            _ => {}
        }
        if k <= lo {
            return lo;
        }
        k -= 1;
    }
}

/// First token of a member chain a.b().c ending at c.
fn chain_start(m: &FileModel, c: usize, lo: usize) -> usize {
    let mut k = c;
    loop {
        if is_tok(m, k, ")") || is_tok(m, k, "]") {
            let open = m.brackets[k];
            if open == NONE || (open as usize) <= lo {
                return k;
            }
            k = open as usize - 1;
            continue;
        }
        if is_tok(m, k, "!") && k > lo {
            k -= 1;
            continue;
        }
        if k >= lo + 2 && (is_tok(m, k - 1, ".") || is_tok(m, k - 1, "?.")) {
            k -= 2;
            continue;
        }
        return k;
    }
}

/// [a, b) split at top-level commas.
fn split_commas(m: &FileModel, a: usize, b: usize) -> Vec<(usize, usize)> {
    split_top(m, a, b, &[","])
}

/// The string-literal keys of a union such as "id" | "name". Anything
/// else (`keyof T`, a generic parameter) is not a literal key list.
fn literal_keys(m: &FileModel, a: usize, b: usize) -> Option<Vec<String>> {
    let mut keys = Vec::new();
    let mut i = a;
    while i < b.min(m.tokens.len()) {
        if is_tok(m, i, "|") {
            i += 1;
            continue;
        }
        if m.tokens[i].kind != Tok::Str {
            return None;
        }
        keys.push(tok_text(m, i).trim_matches(['"', '\'']).to_string());
        i += 1;
    }
    (!keys.is_empty()).then_some(keys)
}

fn split_top(m: &FileModel, a: usize, b: usize, seps: &[&str]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = a;
    let mut depth = 0i32;
    let mut k = a;
    while k < b.min(m.tokens.len()) {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{") && m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE {
            k = m.brackets[k] as usize;
        } else if w == "<" {
            depth += 1;
        } else if w == ">" {
            depth -= 1;
        } else if depth == 0 && seps.contains(&w) {
            if k > start {
                out.push((start, k));
            }
            start = k + 1;
        }
        k += 1;
    }
    if b > start {
        out.push((start, b));
    }
    out
}

fn strip_outer_parens(m: &FileModel, mut a: usize, mut b: usize) -> (usize, usize) {
    while a < b && is_tok(m, a, "(") && m.brackets.get(a).copied() == Some((b - 1) as u32) {
        a += 1;
        b -= 1;
    }
    (a, b)
}

fn token_starting_at(m: &FileModel, byte: u32) -> Option<usize> {
    let i = m.tokens.partition_point(|t| t.start < byte);
    m.tokens.get(i).filter(|t| t.start == byte).map(|_| i)
}

fn scope_at_token_start(m: &FileModel, k: usize) -> Option<u32> {
    let t = m.tokens.get(k)?;
    m.scope_at_start.get(&t.start).copied()
}

fn function_scope_at(m: &FileModel, fn_tok: usize) -> Option<u32> {
    let mut j = fn_tok + 1;
    if is_tok(m, j, "*") {
        j += 1;
    }
    if m.tokens.get(j).map(|t| t.kind) == Some(Tok::Ident)
        && !is_tok(m, j, "(")
        && !is_tok(m, j, "<")
    {
        j += 1;
    }
    let fs = scope_at_token_start(m, j)?;
    (m.scopes.get(fs as usize)?.kind == ScopeKind::Function).then_some(fs)
}

/// Scope of a function/arrow expression that is the whole initializer.
fn direct_fn_scope(m: &FileModel, a: usize, b: usize) -> Option<u32> {
    if a >= b || a >= m.tokens.len() {
        return None;
    }
    let mut k = a;
    if is_tok(m, k, "async") && k + 1 < b {
        k += 1;
    }
    if is_tok(m, k, "function") {
        return function_scope_at(m, k);
    }
    if is_tok(m, k, "<") {
        let c = angle_close(m, k, b);
        if c >= b || c + 1 >= b {
            return None;
        }
        k = c + 1;
    }
    if is_tok(m, k, "(") {
        let fs = scope_at_token_start(m, k)?;
        return (m.scopes.get(fs as usize)?.kind == ScopeKind::Arrow).then_some(fs);
    }
    if m.tokens.get(k).map(|t| t.kind) == Some(Tok::Ident) && is_tok(m, k + 1, "=>") {
        let fs = scope_at_token_start(m, k)?;
        return (m.scopes.get(fs as usize)?.kind == ScopeKind::Arrow).then_some(fs);
    }
    None
}

/// Earliest function or arrow scope inside an initializer that has parameters.
fn first_fn_scope_in_init(m: &FileModel, a: usize, b: usize) -> Option<u32> {
    if a >= b || a >= m.tokens.len() || b > m.tokens.len() {
        return None;
    }
    let start = m.tokens[a].start;
    let end = m.tokens[b - 1].end;
    let mut best: Option<u32> = None;
    for (i, sc) in m.scopes.iter().enumerate() {
        if i == 0 || !matches!(sc.kind, ScopeKind::Function | ScopeKind::Arrow) {
            continue;
        }
        if sc.start < start || sc.end > end {
            continue;
        }
        let has_param = sc
            .bindings
            .iter()
            .any(|&d| m.decls.get(d as usize).is_some_and(|x| x.kind == Kind::Param));
        if !has_param {
            continue;
        }
        if best.map_or(true, |b| sc.start < m.scopes[b as usize].start) {
            best = Some(i as u32);
        }
    }
    best
}

fn first_param_type_range(m: &FileModel, fs: u32) -> Option<(u32, u32)> {
    let sc = m.scopes.get(fs as usize)?;
    for &d in &sc.bindings {
        let x = m.decls.get(d as usize)?;
        if x.kind == Kind::Param {
            return x.ty.or(x.pattern_ty);
        }
    }
    None
}

fn scope_type_param_names(m: &Arc<FileModel>, fs: u32) -> Vec<String> {
    let Some(sc) = m.scopes.get(fs as usize) else {
        return Vec::new();
    };
    sc.bindings
        .iter()
        .filter_map(|&b| {
            let x = m.decls.get(b as usize)?;
            (x.kind == Kind::TypeParam).then(|| x.name.clone())
        })
        .collect()
}

fn type_param_names_from_tokens(m: &FileModel, lt: usize, b: usize) -> Vec<String> {
    let close = angle_close(m, lt, b);
    if close >= b {
        return Vec::new();
    }
    let mut names = Vec::new();
    for (a, c) in split_top(m, lt + 1, close, &[","]) {
        let mut k = a;
        while k < c && matches!(tok_text(m, k), "const" | "in" | "out") {
            k += 1;
        }
        if m.tokens.get(k).map(|t| t.kind) == Some(Tok::Ident) {
            names.push(tok_text(m, k).to_string());
        }
    }
    names
}

/// Whether tok lies inside the first parameter of the function scope fs.
fn first_param_contains(m: &FileModel, fs: u32, tok: usize) -> bool {
    let Some(sc) = m.scopes.get(fs as usize) else {
        return false;
    };
    let Some(mut k) = token_starting_at(m, sc.start) else {
        return false;
    };
    if is_tok(m, k, "<") {
        let c = angle_close(m, k, m.tokens.len());
        if c >= m.tokens.len() {
            return false;
        }
        k = c + 1;
    }
    if !is_tok(m, k, "(") {
        return tok == k;
    }
    let close = match m.brackets.get(k).copied() {
        Some(c) if c != NONE => c as usize,
        _ => return false,
    };
    let mut j = k + 1;
    while j < close {
        if is_tok(m, j, ",") {
            break;
        }
        if matches!(tok_text(m, j), "(" | "[" | "{")
            && m.tokens[j].kind == Tok::Punct
            && m.brackets[j] != NONE
        {
            j = m.brackets[j] as usize;
        }
        j += 1;
    }
    tok > k && tok < j.min(close + 1)
}

/// An initializer that is itself a function or arrow expression.
fn is_fn_expr_range(m: &FileModel, mut a: usize, mut b: usize) -> bool {
    loop {
        let (na, nb) = strip_outer_parens(m, a, b);
        if na == a && nb == b {
            break;
        }
        a = na;
        b = nb;
    }
    if a >= b {
        return false;
    }
    if is_tok(m, a, "function") || is_tok(m, a, "async") && is_tok(m, a + 1, "function") {
        return true;
    }
    let mut k = a;
    while k < b.min(m.tokens.len()) {
        if matches!(tok_text(m, k), "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if is_tok(m, k, "=>") {
            return true;
        }
        k += 1;
    }
    false
}

/// Explicit return type annotation of an arrow: `(x): R => ...`.
fn arrow_return_annotation(m: &FileModel, fs: u32) -> Option<(u32, u32)> {
    let sc = m.scopes.get(fs as usize)?;
    let start = token_starting_at(m, sc.start)?;
    if !is_tok(m, start, "(") {
        return None;
    }
    let close = m.brackets.get(start).copied()?;
    if close == NONE || !is_tok(m, close as usize + 1, ":") {
        return None;
    }
    let begin = close as usize + 2;
    let mut k = begin;
    let mut depth = 0i32;
    while k < m.tokens.len() {
        match tok_text(m, k) {
            "(" | "[" | "{" if m.tokens[k].kind == Tok::Punct && m.brackets[k] != NONE => {
                k = m.brackets[k] as usize;
            }
            "<" => depth += 1,
            ">" => depth -= 1,
            "=>" if depth <= 0 => return (begin < k).then_some((begin as u32, k as u32)),
            ";" | ")" | "]" | "}" | "," | "=" if depth <= 0 => return None,
            _ => {}
        }
        k += 1;
    }
    None
}

fn is_async_decl(m: &FileModel, d: &Decl) -> bool {
    match d.kind {
        Kind::Function => {
            let st = d.start_tok as usize;
            st > 0 && is_tok(m, st - 1, "async") && !m.tokens.get(st).is_some_and(|t| t.nl_before)
        }
        Kind::Method | Kind::Getter | Kind::Setter => {
            let st = d.start_tok as usize;
            st > 0 && is_tok(m, st - 1, "async")
        }
        _ => false,
    }
}

fn is_generator_decl(m: &FileModel, d: &Decl) -> bool {
    match d.kind {
        Kind::Function => is_tok(m, d.start_tok as usize + 1, "*"),
        Kind::Method | Kind::Getter | Kind::Setter => {
            (d.stmt_tok..=d.start_tok).any(|k| is_tok(m, k as usize, "*"))
        }
        _ => false,
    }
}

fn is_async_scope(m: &FileModel, fs: u32) -> bool {
    let Some(sc) = m.scopes.get(fs as usize) else {
        return false;
    };
    if sc.kind == ScopeKind::Arrow {
        let Some(start) = token_starting_at(m, sc.start) else {
            return false;
        };
        if start > 0 && is_tok(m, start - 1, "async") {
            return true;
        }
        if start > 0 && is_tok(m, start - 1, ">") {
            let lt = angle_open_back(m, start - 1, 0);
            if lt > 0 && is_tok(m, lt - 1, "async") {
                return true;
            }
        }
        false
    } else if sc.owner != NONE {
        m.decls
            .get(sc.owner as usize)
            .is_some_and(|d| is_async_decl(m, d))
    } else {
        false
    }
}

fn imported_original(m: &FileModel, name: &str) -> Option<String> {
    for d in &m.decls {
        if d.kind == Kind::Import && d.name == name {
            if let Some(info) = &d.import {
                if let Imported::Named(orig) = &info.what {
                    return Some(orig.clone());
                }
            }
        }
    }
    None
}

fn wrapper_name(m: &FileModel, name: &str) -> String {
    imported_original(m, name).unwrap_or_else(|| name.to_string())
}

fn is_forward_ref_name(m: &FileModel, name: &str) -> bool {
    name == "forwardRef" || imported_original(m, name).as_deref() == Some("forwardRef")
}

fn forward_props_arg(m: &FileModel, a: usize, b: usize) -> Option<(usize, usize)> {
    for (pa, pb) in split_top(m, a, b, &["&"]) {
        let (pa, pb) = strip_outer_parens(m, pa, pb);
        if pa >= pb || m.tokens[pa].kind != Tok::Ident {
            continue;
        }
        let e = dotted_end(m, pa, pb);
        if e <= pa {
            continue;
        }
        let name = wrapper_name(m, tok_text(m, e - 1));
        if matches!(name.as_str(), "RefAttributes" | "Ref" | "LegacyRef") {
            continue;
        }
        if matches!(name.as_str(), "PropsWithoutRef" | "PropsWithChildren") && is_tok(m, e, "<") {
            let close = angle_close(m, e, pb);
            let args = split_commas(m, e + 1, close);
            if let Some(f) = args.first() {
                return Some(*f);
            }
        }
        return Some((pa, pb));
    }
    None
}

fn wrapper_props_range(m: &FileModel, a: usize, b: usize) -> Option<(usize, usize)> {
    let (a, b) = strip_outer_parens(m, a, b);
    if a >= b || m.tokens[a].kind != Tok::Ident {
        return None;
    }
    let e = dotted_end(m, a, b);
    if e <= a {
        return None;
    }
    let name = wrapper_name(m, tok_text(m, e - 1));
    let wrappers = [
        "FC",
        "FunctionComponent",
        "VFC",
        "ComponentType",
        "ComponentClass",
        "NamedExoticComponent",
        "ForwardRefExoticComponent",
        "MemoExoticComponent",
        "LazyExoticComponent",
        "Component",
        "PureComponent",
    ];
    if !wrappers.contains(&name.as_str()) || !is_tok(m, e, "<") {
        return None;
    }
    let close = angle_close(m, e, b);
    if close >= b {
        return None;
    }
    let args = split_commas(m, e + 1, close);
    let first = *args.first()?;
    match name.as_str() {
        "ForwardRefExoticComponent" => forward_props_arg(m, first.0, first.1),
        "MemoExoticComponent" | "LazyExoticComponent" => wrapper_props_range(m, first.0, first.1),
        _ => Some(first),
    }
}

fn forward_ref_props_range(m: &FileModel, a: usize, b: usize) -> Option<(usize, usize)> {
    let mut k = a;
    let end = b.min(m.tokens.len());
    while k < end {
        if m.tokens[k].kind == Tok::Punct
            && matches!(tok_text(m, k), "{" | "[")
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize + 1;
            continue;
        }
        if m.tokens[k].kind == Tok::Ident && is_forward_ref_name(m, tok_text(m, k)) {
            if is_tok(m, k + 1, "<") {
                let close = angle_close(m, k + 1, end);
                if close < end && is_tok(m, close + 1, "(") {
                    let args = split_commas(m, k + 2, close);
                    if args.len() >= 2 {
                        return Some(args[1]);
                    }
                }
            }
        }
        k += 1;
    }
    None
}

fn enclosing_init_decl(m: &FileModel, tok: usize) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for (i, d) in m.decls.iter().enumerate() {
        if let Some((a, b)) = d.init {
            let (a, b) = (a as usize, b as usize);
            if a <= tok && tok < b {
                let span = b - a;
                if best.map_or(true, |(_, s)| span < s) {
                    best = Some((i, span));
                }
            }
        }
    }
    best.map(|(i, _)| i)
}

fn enclosing_opener(m: &FileModel, tok: usize) -> Option<usize> {
    let mut k = tok;
    loop {
        if k == 0 {
            return None;
        }
        k -= 1;
        let w = tok_text(m, k);
        if matches!(w, ")" | "]" | "}")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
            && (m.brackets[k] as usize) < k
        {
            k = m.brackets[k] as usize;
            continue;
        }
        if matches!(w, "(" | "[" | "{") && m.tokens[k].kind == Tok::Punct {
            return Some(k);
        }
    }
}

/// Keys from outer to inner for a name inside an object destructuring
/// pattern; None when the name is a plain parameter. A rest binding yields
/// the keys of its enclosing levels (empty at the top level).
fn destructured_keys(m: &FileModel, tok: usize) -> Option<Vec<String>> {
    let mut keys_rev: Vec<String> = Vec::new();
    let mut cur = tok;
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 16 {
            return None;
        }
        let open = enclosing_opener(m, cur)?;
        if !is_tok(m, open, "{") {
            return None;
        }
        let prev = cur.checked_sub(1)?;
        if !matches!(tok_text(m, prev), "{" | "," | "..." | ":") {
            return None;
        }
        if !is_tok(m, prev, "...") {
            let key_tok = if is_tok(m, prev, ":") {
                prev.checked_sub(1)?
            } else {
                cur
            };
            let key = match m.tokens.get(key_tok).map(|t| t.kind) {
                Some(Tok::Ident | Tok::Str | Tok::Num) => tok_text(m, key_tok)
                    .trim_matches(['"', '\''])
                    .to_string(),
                _ => return None,
            };
            keys_rev.push(key);
        }
        if open == 0 {
            break;
        }
        let before_open = open - 1;
        if is_tok(m, before_open, ":") {
            cur = before_open.checked_sub(1)?;
            continue;
        }
        break;
    }
    keys_rev.reverse();
    Some(keys_rev)
}

/// Index of a binding name inside an array destructuring pattern
/// (`const [a, b] = expr`). None for names outside array binding patterns.
fn array_destructure_index(m: &FileModel, tok: usize) -> Option<usize> {
    let open = enclosing_opener(m, tok)?;
    if !is_tok(m, open, "[") {
        return None;
    }
    let prev = tok.checked_sub(1)?;
    if !matches!(tok_text(m, prev), "[" | "," | "...") {
        return None;
    }
    let mut idx = 0usize;
    let mut k = open + 1;
    while k < tok {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if w == "," && m.tokens[k].kind == Tok::Punct {
            idx += 1;
        }
        k += 1;
    }
    Some(idx)
}

#[derive(Clone)]
enum Narrow {
    Replace(Ty),
    NonNullish,
    Discriminant { prop: String, lit: String },
}

/// `obj.prop === "lit"` (or the reversed comparison).
fn discriminant_eq(m: &FileModel, a: usize, b: usize) -> Option<(usize, String, String)> {
    let (a, b) = strip_outer_parens(m, a, b);
    let parse_chain = |start: usize| -> Option<(usize, usize, String)> {
        if m.tokens.get(start).map(|t| t.kind) != Some(Tok::Ident) {
            return None;
        }
        let mut e = start + 1;
        let mut segs = vec![start];
        while is_tok(m, e, ".") && m.tokens.get(e + 1).map(|t| t.kind) == Some(Tok::Ident) {
            segs.push(e + 1);
            e += 2;
        }
        if segs.len() != 2 {
            return None;
        }
        Some((segs[0], e, tok_text(m, segs[1]).to_string()))
    };
    if let Some((obj, e, prop)) = parse_chain(a) {
        if e + 2 == b
            && (is_tok(m, e, "===") || is_tok(m, e, "=="))
            && m.tokens.get(e + 1).map(|t| t.kind) == Some(Tok::Str)
        {
            return Some((
                obj,
                prop,
                tok_text(m, e + 1).trim_matches(['"', '\'']).to_string(),
            ));
        }
    }
    if m.tokens.get(a).map(|t| t.kind) == Some(Tok::Str)
        && (is_tok(m, a + 1, "===") || is_tok(m, a + 1, "=="))
    {
        if let Some((obj, e, prop)) = parse_chain(a + 2) {
            if e == b {
                return Some((
                    obj,
                    prop,
                    tok_text(m, a).trim_matches(['"', '\'']).to_string(),
                ));
            }
        }
    }
    None
}

/// Discriminant equality established by the enclosing `switch (obj.prop)`
/// case label containing tok: (object token, property name, case literal).
fn switch_discriminants(m: &FileModel, tok: usize) -> Vec<(usize, String, String)> {
    let mut out = Vec::new();
    let pos = m.tokens.get(tok).map(|t| t.start).unwrap_or(0);
    for (si, sc) in m.scopes.iter().enumerate() {
        if si == 0 || sc.kind != ScopeKind::Block {
            continue;
        }
        if !(sc.start <= pos && pos < sc.end) {
            continue;
        }
        let Some(open_tok) = token_starting_at(m, sc.start) else {
            continue;
        };
        if !is_tok(m, open_tok, "{") || open_tok < 2 || !is_tok(m, open_tok - 1, ")") {
            continue;
        }
        let close_paren = open_tok - 1;
        let Some(open_paren) = m.brackets.get(close_paren).copied() else {
            continue;
        };
        if open_paren == NONE || open_paren == 0 {
            continue;
        }
        let open_paren = open_paren as usize;
        if m.tokens.get(open_paren - 1).map(|t| t.kind) != Some(Tok::Ident)
            || !is_tok(m, open_paren - 1, "switch")
        {
            continue;
        }
        let mut k = open_paren + 1;
        let mut segs = Vec::new();
        if m.tokens.get(k).map(|t| t.kind) != Some(Tok::Ident) {
            continue;
        }
        segs.push(k);
        k += 1;
        while is_tok(m, k, ".") && m.tokens.get(k + 1).map(|t| t.kind) == Some(Tok::Ident) {
            segs.push(k + 1);
            k += 2;
        }
        if k != close_paren || segs.len() != 2 {
            continue;
        }
        let prop = tok_text(m, segs[1]).to_string();
        let mut j = open_tok + 1;
        let mut last: Option<String> = None;
        let limit = tok.min(m.tokens.len());
        while j < limit {
            let w = tok_text(m, j);
            if matches!(w, "(" | "[" | "{")
                && m.tokens[j].kind == Tok::Punct
                && m.brackets[j] != NONE
            {
                j = m.brackets[j] as usize + 1;
                continue;
            }
            if is_tok(m, j, "case") {
                let mut e = j + 1;
                while e < limit && !is_tok(m, e, ":") {
                    if matches!(tok_text(m, e), "(" | "[" | "{")
                        && m.tokens[e].kind == Tok::Punct
                        && m.brackets[e] != NONE
                    {
                        e = m.brackets[e] as usize;
                    }
                    e += 1;
                }
                if e < limit {
                    if e == j + 2 && m.tokens.get(j + 1).map(|t| t.kind) == Some(Tok::Str) {
                        last = Some(
                            tok_text(m, j + 1).trim_matches(['"', '\'']).to_string(),
                        );
                    } else {
                        last = None;
                    }
                    j = e + 1;
                    continue;
                }
            }
            if is_tok(m, j, "default") && is_tok(m, j + 1, ":") {
                last = None;
                j += 2;
                continue;
            }
            j += 1;
        }
        if let Some(lit) = last {
            out.push((segs[0], prop, lit));
        }
    }
    out
}

fn is_cond_boundary(m: &FileModel, k: usize) -> bool {
    let Some(t) = m.tokens.get(k) else {
        return true;
    };
    let w = tok_text(m, k);
    match t.kind {
        Tok::Punct => matches!(
            w,
            ";" | "," | "?" | ":" | "=" | "=>" | "||" | "??" | "&&" | "{" | "}"
        ),
        Tok::Ident => matches!(
            w,
            "return"
                | "throw"
                | "if"
                | "while"
                | "for"
                | "switch"
                | "case"
                | "else"
                | "do"
                | "const"
                | "let"
                | "var"
                | "function"
                | "class"
                | "yield"
        ),
        _ => false,
    }
}

fn is_ternary_scan_boundary(m: &FileModel, k: usize) -> bool {
    let Some(t) = m.tokens.get(k) else {
        return true;
    };
    let w = tok_text(m, k);
    match t.kind {
        Tok::Punct => matches!(w, ";" | "," | "=" | "=>" | "{" | "}"),
        Tok::Ident => matches!(
            w,
            "return" | "throw" | "if" | "while" | "else" | "case" | "const" | "let" | "var"
                | "do" | "yield"
        ),
        _ => false,
    }
}

fn find_and_left(m: &FileModel, pos: usize) -> Option<usize> {
    let mut k = pos.checked_sub(1)?;
    loop {
        let w = tok_text(m, k);
        if m.tokens[k].kind == Tok::Punct
            && matches!(w, ")" | "]" | "}")
            && m.brackets[k] != NONE
            && (m.brackets[k] as usize) < k
        {
            k = m.brackets[k] as usize;
            if k == 0 {
                return None;
            }
            k -= 1;
            continue;
        }
        if w == "&&" && m.tokens[k].kind == Tok::Punct {
            return Some(k);
        }
        if m.tokens[k].kind == Tok::Punct && matches!(w, "(" | "[") {
            if k == 0 {
                return None;
            }
            k -= 1;
            continue;
        }
        if is_cond_boundary(m, k) {
            return None;
        }
        if k == 0 {
            return None;
        }
        k -= 1;
    }
}

fn operand_start_left(m: &FileModel, and: usize) -> usize {
    let mut k = match and.checked_sub(1) {
        Some(k) => k,
        None => return 0,
    };
    loop {
        let w = tok_text(m, k);
        if m.tokens[k].kind == Tok::Punct
            && matches!(w, ")" | "]" | "}")
            && m.brackets[k] != NONE
            && (m.brackets[k] as usize) < k
        {
            k = m.brackets[k] as usize;
            if k == 0 {
                return 0;
            }
            k -= 1;
            continue;
        }
        if m.tokens[k].kind == Tok::Punct && matches!(w, "(" | "[" | "{") {
            return k + 1;
        }
        if m.tokens[k].kind == Tok::Punct && matches!(w, "&&" | "||" | "??") {
            return k + 1;
        }
        if is_cond_boundary(m, k) {
            return k + 1;
        }
        if k == 0 {
            return 0;
        }
        k -= 1;
    }
}

fn and_conditions(m: &FileModel, tok: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut pos = tok;
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 64 {
            break;
        }
        let Some(and) = find_and_left(m, pos) else {
            break;
        };
        let s = operand_start_left(m, and);
        if s < and {
            out.push((s, and));
        }
        pos = and;
    }
    out
}

fn control_cond_before(m: &FileModel, close_paren: usize) -> Option<(usize, usize, usize)> {
    if !is_tok(m, close_paren, ")") {
        return None;
    }
    let open = m.brackets.get(close_paren).copied()?;
    if open == NONE || open as usize >= close_paren || open == 0 {
        return None;
    }
    let open = open as usize;
    let kw = open - 1;
    if m.tokens.get(kw).map(|t| t.kind) == Some(Tok::Ident)
        && matches!(tok_text(m, kw), "if" | "while")
    {
        return Some((open + 1, close_paren, kw));
    }
    None
}

fn if_conditions(m: &FileModel, tok: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut starts = vec![tok];
    let pos = m.tokens.get(tok).map(|t| t.start).unwrap_or(0);
    for (si, sc) in m.scopes.iter().enumerate() {
        if si == 0 || sc.kind != ScopeKind::Block {
            continue;
        }
        if !(sc.start <= pos && pos < sc.end) {
            continue;
        }
        let Some(open_tok) = token_starting_at(m, sc.start) else {
            continue;
        };
        if is_tok(m, open_tok, "{") && open_tok > 0 && is_tok(m, open_tok - 1, ")") {
            if let Some((a, b, kw)) = control_cond_before(m, open_tok - 1) {
                out.push((a, b));
                starts.push(kw);
            }
        }
    }
    for mut s in starts {
        let mut guard = 0;
        loop {
            guard += 1;
            if guard > 32 || s == 0 {
                break;
            }
            let mut k = s;
            let mut start = 0usize;
            let mut found = false;
            while k > 0 {
                k -= 1;
                let w = tok_text(m, k);
                if m.tokens[k].kind == Tok::Punct
                    && matches!(w, ")" | "]" | "}")
                    && m.brackets[k] != NONE
                    && (m.brackets[k] as usize) < k
                {
                    if w == ")" && control_cond_before(m, k).is_some() {
                        start = k + 1;
                        found = true;
                        break;
                    }
                    k = m.brackets[k] as usize;
                    continue;
                }
                if m.tokens[k].kind == Tok::Punct && matches!(w, ";" | "{" | "}" | "=>") {
                    start = k + 1;
                    found = true;
                    break;
                }
                if m.tokens[k].kind == Tok::Ident
                    && matches!(w, "else" | "do" | "try" | "finally")
                {
                    start = k + 1;
                    found = true;
                    break;
                }
                if k == 0 {
                    start = 0;
                    found = true;
                    break;
                }
            }
            if !found || start == 0 {
                break;
            }
            if is_tok(m, start - 1, ")") {
                if let Some((a, b, kw)) = control_cond_before(m, start - 1) {
                    out.push((a, b));
                    s = kw;
                    continue;
                }
            }
            break;
        }
    }
    out
}

fn expr_start_left(m: &FileModel, end: usize) -> usize {
    let mut k = end;
    while k > 0 {
        k -= 1;
        let w = tok_text(m, k);
        if m.tokens[k].kind == Tok::Punct
            && matches!(w, ")" | "]" | "}")
            && m.brackets[k] != NONE
            && (m.brackets[k] as usize) < k
        {
            k = m.brackets[k] as usize;
            if k == 0 {
                return 0;
            }
            continue;
        }
        if m.tokens[k].kind == Tok::Punct
            && matches!(w, ";" | "," | "=" | "=>" | "?" | ":" | "{" | "}" | "(" | "[")
        {
            return k + 1;
        }
        if m.tokens[k].kind == Tok::Ident
            && matches!(
                w,
                "return"
                    | "throw"
                    | "if"
                    | "while"
                    | "else"
                    | "case"
                    | "const"
                    | "let"
                    | "var"
                    | "do"
                    | "yield"
            )
        {
            return k + 1;
        }
    }
    0
}

fn ternary_conditions(m: &FileModel, tok: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut k = tok;
    let mut pending_colon = 0i32;
    let mut guard = 0;
    while k > 0 {
        guard += 1;
        if guard > 256 {
            break;
        }
        k -= 1;
        let w = tok_text(m, k);
        if m.tokens[k].kind == Tok::Punct
            && matches!(w, ")" | "]" | "}")
            && m.brackets[k] != NONE
            && (m.brackets[k] as usize) < k
        {
            k = m.brackets[k] as usize;
            continue;
        }
        if m.tokens[k].kind == Tok::Punct && matches!(w, "(" | "[") {
            continue;
        }
        if m.tokens[k].kind == Tok::Punct && w == ":" {
            pending_colon += 1;
            continue;
        }
        if m.tokens[k].kind == Tok::Punct && w == "?" {
            if pending_colon > 0 {
                pending_colon -= 1;
                continue;
            }
            let start = expr_start_left(m, k);
            if start < k {
                out.push((start, k));
            }
            break;
        }
        if is_ternary_scan_boundary(m, k) {
            break;
        }
    }
    out
}

fn simple_ident(m: &FileModel, a: usize, b: usize) -> Option<usize> {
    if b == a + 1
        && m.tokens.get(a).map(|t| t.kind) == Some(Tok::Ident)
        && !scan::is_reserved(tok_text(m, a))
    {
        Some(a)
    } else {
        None
    }
}

fn find_top_level_tok(m: &FileModel, a: usize, b: usize, s: &str) -> Option<usize> {
    let mut k = a;
    while k < b.min(m.tokens.len()) {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if m.tokens[k].kind == Tok::Ident && w == s {
            return Some(k);
        }
        k += 1;
    }
    None
}

fn typeof_pattern(m: &FileModel, a: usize, b: usize) -> Option<(usize, String)> {
    if b != a + 4 {
        return None;
    }
    let str_at = |k: usize| {
        m.tokens
            .get(k)
            .filter(|t| t.kind == Tok::Str)
            .map(|_| tok_text(m, k).trim_matches(['"', '\'']).to_string())
    };
    if is_tok(m, a, "typeof")
        && m.tokens.get(a + 1).map(|t| t.kind) == Some(Tok::Ident)
        && (is_tok(m, a + 2, "===") || is_tok(m, a + 2, "=="))
    {
        if let Some(s) = str_at(a + 3) {
            return Some((a + 1, s));
        }
    }
    if m.tokens.get(a).map(|t| t.kind) == Some(Tok::Str)
        && (is_tok(m, a + 1, "===") || is_tok(m, a + 1, "=="))
        && is_tok(m, a + 2, "typeof")
        && m.tokens.get(a + 3).map(|t| t.kind) == Some(Tok::Ident)
    {
        if let Some(s) = str_at(a) {
            return Some((a + 3, s));
        }
    }
    None
}

fn null_check(m: &FileModel, a: usize, b: usize) -> Option<(usize, bool)> {
    if b != a + 3 || m.tokens[a + 1].kind != Tok::Punct {
        return None;
    }
    let op = tok_text(m, a + 1);
    let non_null = matches!(op, "!=" | "!==");
    if !(non_null || matches!(op, "==" | "===")) {
        return None;
    }
    if let Some(v) = simple_ident(m, a, a + 1) {
        if matches!(tok_text(m, a + 2), "null" | "undefined") {
            return Some((v, non_null));
        }
    }
    if matches!(tok_text(m, a), "null" | "undefined") {
        if let Some(v) = simple_ident(m, a + 2, b) {
            return Some((v, non_null));
        }
    }
    None
}

fn non_nullish(ty: &Ty) -> Ty {
    match ty {
        Ty::Union(parts) => {
            let kept: Vec<Ty> = parts.iter().map(non_nullish).collect();
            if kept.len() == 1 {
                kept.into_iter().next().unwrap()
            } else {
                Ty::Union(kept)
            }
        }
        _ => ty.clone(),
    }
}

fn has_top_level_op(m: &FileModel, a: usize, b: usize, ops: &[&str]) -> bool {
    let mut k = a;
    while k < b.min(m.tokens.len()) {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if ops.contains(&w) {
            return true;
        }
        k += 1;
    }
    false
}

fn split_cond(m: &FileModel, a: usize, b: usize, seps: &[&str]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = a;
    let mut k = a;
    while k < b.min(m.tokens.len()) {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if seps.contains(&w) {
            if k > start {
                out.push((start, k));
            }
            start = k + 1;
        }
        k += 1;
    }
    if b > start {
        out.push((start, b));
    }
    out
}

/// A member of an object literal value expression at open.
fn object_member(m: &Arc<FileModel>, path: &Arc<PathBuf>, open: usize, name: &str) -> Vec<DRef> {
    let close = match m.brackets.get(open).copied() {
        Some(c) if c != NONE && c as usize > open => c as usize,
        _ => return Vec::new(),
    };
    let mut k = open + 1;
    while k < close {
        if is_tok(m, k, "...") {
            k = object_value_end(m, k + 1);
        } else {
            let mut j = k;
            while matches!(tok_text(m, j), "async" | "get" | "set" | "*")
                && m.tokens
                    .get(j + 1)
                    .is_some_and(|_| !matches!(tok_text(m, j + 1), ":" | "," | "}" | "(" | "="))
            {
                j += 1;
            }
            if is_tok(m, j, "[") {
                k = object_value_end(m, j);
            } else if matches!(
                m.tokens.get(j).map(|t| t.kind),
                Some(Tok::Ident | Tok::Str | Tok::Num)
            ) {
                let key = tok_text(m, j).trim_matches(['"', '\'']);
                if key == name {
                    return vec![DRef {
                        m: m.clone(),
                        path: path.clone(),
                        d: NONE,
                        tok: j as u32,
                    }];
                }
                k = object_value_end(m, j + 1);
            } else {
                k = j + 1;
            }
        }
        if k < close && is_tok(m, k, ",") {
            k += 1;
        }
    }
    Vec::new()
}

/// End of an object literal property value starting at k: a top-level comma
/// or the closing brace.
fn object_value_end(m: &FileModel, mut k: usize) -> usize {
    while k < m.tokens.len() {
        let w = tok_text(m, k);
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if matches!(w, "," | "}") {
            break;
        }
        k += 1;
    }
    k
}

fn type_tok_ended(m: &FileModel, k: usize) -> bool {
    match m.tokens.get(k).map(|t| t.kind) {
        Some(Tok::Ident) => !matches!(
            tok_text(m, k),
            "keyof" | "typeof" | "extends" | "is" | "infer" | "readonly" | "unique" | "new" | "asserts"
        ),
        Some(Tok::Punct) => matches!(tok_text(m, k), ")" | "]" | "}" | ">"),
        _ => true,
    }
}

/// End of a member's type annotation inside an inline type literal.
fn type_member_end(m: &FileModel, k: usize) -> usize {
    let start = k;
    let mut k = k;
    let mut depth = 0i32;
    while k < m.tokens.len() {
        let w = tok_text(m, k);
        if k > start && depth == 0 && m.tokens[k].nl_before && type_tok_ended(m, k - 1) {
            break;
        }
        if matches!(w, "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize;
        } else if w == "<" && m.tokens[k].kind == Tok::Punct {
            depth += 1;
        } else if w == ">" && m.tokens[k].kind == Tok::Punct {
            if depth > 0 {
                depth -= 1;
            }
        } else if depth == 0 && matches!(w, "," | ";" | "}" | ")" | "]") {
            break;
        }
        k += 1;
    }
    k
}

/// A key of an object type literal at open.
fn literal_member(m: &Arc<FileModel>, path: &Arc<PathBuf>, open: usize, name: &str) -> Vec<DRef> {
    let close = m.brackets.get(open).copied().unwrap_or(NONE);
    if close == NONE {
        return Vec::new();
    }
    let mut k = open + 1;
    while k < close as usize {
        if matches!(tok_text(m, k), "(" | "[" | "{")
            && m.tokens[k].kind == Tok::Punct
            && m.brackets[k] != NONE
        {
            k = m.brackets[k] as usize + 1;
            continue;
        }
        let t = tok_text(m, k);
        let key = t.trim_matches(['"', '\'']);
        if key == name && matches!(m.roles[k], Role::Key | Role::Decl(_)) {
            let d = match m.roles[k] {
                Role::Decl(d) => d,
                _ => NONE,
            };
            return vec![DRef {
                m: m.clone(),
                path: path.clone(),
                d,
                tok: k as u32,
            }];
        }
        k += 1;
    }
    Vec::new()
}

fn index_file(g: &mut Globals, path: &Arc<PathBuf>, m: &FileModel) {
    for name in &m.umd_namespaces {
        g.umd.entry(name.clone()).or_default().push(path.clone());
    }
    for (i, d) in m.decls.iter().enumerate() {
        if d.kind == Kind::AmbientModule {
            g.ambient
                .entry(d.name.clone())
                .or_default()
                .push((path.clone(), i as u32));
        }
    }
    for (si, s) in m.scopes.iter().enumerate() {
        let global = si == 0 && !m.is_module || s.kind == ScopeKind::Namespace && s.owner == NONE;
        if !global {
            continue;
        }
        for &b in &s.bindings {
            g.names
                .entry(m.decls[b as usize].name.clone())
                .or_default()
                .push((path.clone(), b));
        }
    }
}

/// Store a workspace's index, evicting the least recently used beyond MAX_PROJECTS.
pub fn insert_globals(cache: &mut HashMap<PathBuf, GlobalsEntry>, ws: PathBuf, g: Arc<Globals>) {
    let now = Instant::now();
    cache.insert(
        ws,
        GlobalsEntry {
            g,
            validated: now,
            used: now,
        },
    );
    while cache.len() > MAX_PROJECTS {
        let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, e)| e.used)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        cache.remove(&oldest);
    }
}

fn skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "dist" | "target" | "build" | "out" | "release" | "coverage"
        )
}

impl<'c> Session<'c> {
    /// The global index for the workspace (built lazily, cached briefly).
    /// Whether the workspace's global index is cached and unchanged.
    pub fn has_fresh_globals(&mut self) -> bool {
        let ws = self.res.workspace.clone();
        self.globals_cache.get(&ws).is_some_and(|e| e.g.fresh())
    }

    pub fn globals(&mut self) -> Arc<Globals> {
        if let Some(g) = &self.globals {
            return g.clone();
        }
        let ws = self.res.workspace.clone();
        if let Some(e) = self.globals_cache.get_mut(&ws) {
            let now = Instant::now();
            if now.duration_since(e.validated) < GLOBALS_RECHECK || e.g.fresh() {
                e.validated = now;
                e.used = now;
                let g = e.g.clone();
                self.globals = Some(g.clone());
                return g;
            }
        }
        let g = Arc::new(self.build_globals(&ws));
        insert_globals(self.globals_cache, ws, g.clone());
        self.globals = Some(g.clone());
        g
    }

    fn build_globals(&mut self, ws: &Path) -> Globals {
        let config = self.res.config_for(&ws.join("index.ts"));
        let mut queue: Vec<PathBuf> = Vec::new();
        if let Some(lib) = super::resolve::ts_lib_dir(ws) {
            let mut libs: Vec<String> = config.lib.clone();
            if libs.is_empty() {
                libs.push(match &config.target {
                    Some(t) if t != "es3" && t != "es5" && t != "esnext" => format!("{t}.full"),
                    _ => "d".to_string(),
                });
            }
            for l in libs {
                let name = if l == "d" {
                    "lib.d.ts".to_string()
                } else {
                    format!("lib.{l}.d.ts")
                };
                queue.push(lib.join(name));
            }
            queue.push(lib.join("lib.decorators.d.ts"));
        }
        let types_dir = ws.join("node_modules/@types");
        let wanted = config.types.clone();
        if let Ok(rd) = std::fs::read_dir(&types_dir) {
            let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            dirs.sort();
            for d in dirs {
                let name = d
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                if wanted
                    .as_ref()
                    .is_some_and(|w| !w.iter().any(|x| *x == name))
                {
                    continue;
                }
                if let Some(t) = self
                    .res
                    .resolve(
                        &ws.join("index.ts"),
                        &name.replacen("__", "/", 1).to_string(),
                    )
                    .filter(|t| t.ambient.is_none())
                {
                    queue.push(t.path);
                } else if super::resolve::is_file(&d.join("index.d.ts")) {
                    queue.push(d.join("index.d.ts"));
                }
            }
        }
        let mut dirs = vec![(types_dir.clone(), dir_mtime(&types_dir))];
        let mut stack = vec![ws.to_path_buf()];
        let mut found = 0;
        while let Some(dir) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            dirs.push((dir.clone(), dir_mtime(&dir)));
            for e in rd.flatten() {
                let p = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if p.is_dir() {
                    if !skip_dir(&name) {
                        stack.push(p);
                    }
                } else if name.ends_with(".d.ts") && found < MAX_GLOBAL_FILES {
                    found += 1;
                    queue.push(p);
                }
            }
        }
        let mut g = Globals {
            dirs,
            ..Globals::default()
        };
        for c in ["tsconfig.json", "jsconfig.json", "package.json"] {
            let p = ws.join(c);
            g.files.push((p.clone(), stamp(&p)));
        }
        let mut seen = std::collections::HashSet::new();
        let lib_dir = super::resolve::ts_lib_dir(ws);
        while let Some(p) = queue.pop() {
            let p = dunce::canonicalize(&p).unwrap_or(p);
            if seen.len() > MAX_GLOBAL_FILES || !seen.insert(p.clone()) {
                continue;
            }
            g.files.push((p.clone(), stamp(&p)));
            let Some(m) = self.model(&p) else { continue };
            let arc = Arc::new(p.clone());
            index_file(&mut g, &arc, &m);
            for (kind, target) in &m.references {
                match kind.as_str() {
                    "path" => queue.push(p.parent().unwrap_or(Path::new("/")).join(target)),
                    "lib" => {
                        if let Some(l) = &lib_dir {
                            queue.push(l.join(format!("lib.{}.d.ts", target.to_lowercase())));
                        }
                    }
                    _ => {
                        if let Some(t) = self.res.resolve(&p, target) {
                            queue.push(t.path);
                        }
                    }
                }
            }
        }
        g
    }

    /// Global declarations named name in the wanted spaces.
    pub fn global(&mut self, name: &str, want: u8) -> Vec<DRef> {
        let g = self.globals();
        let list = g.names.get(name).cloned().unwrap_or_default();
        let mut out = Vec::new();
        for (p, d) in list {
            if let Some(m) = self.model(&p) {
                if m.decls.get(d as usize).is_some_and(|x| x.ns & want != 0) {
                    out.push(DRef {
                        m,
                        path: p,
                        d,
                        tok: NONE,
                    });
                }
            }
        }
        if want & (VALUE | TYPE | NAMESPACE) != 0 {
            let umd = g.umd.get(name).cloned().unwrap_or_default();
            for p in umd {
                if let Some(m) = self.model(&p) {
                    out.push(DRef {
                        m,
                        path: p,
                        d: NONE,
                        tok: NONE,
                    });
                }
            }
        }
        // lib.*.d.ts comes before @types and project declarations, like tsc's
        // program order. When two declarations merge (e.g. a DOM interface
        // also present in @types/react/global.d.ts), jumping lands on the
        // declaration that carries the real members.
        if out.len() > 1 {
            out.sort_by_key(|r| {
                !r.path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("lib.") && n.ends_with(".d.ts"))
            });
        }
        out
    }

    /// Scoped lookup with the global fallback.
    pub fn lookup_g(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        pos: u32,
        name: &str,
        want: u8,
    ) -> Vec<DRef> {
        let local = lookup(m, pos, name, want);
        if !local.is_empty() {
            return local
                .into_iter()
                .map(|d| DRef {
                    m: m.clone(),
                    path: path.clone(),
                    d,
                    tok: NONE,
                })
                .collect();
        }
        self.global(name, want)
    }

    /// A global interface (String, Array, ...) as an instance type.
    pub fn global_type(&mut self, name: &str) -> Option<Ty> {
        let hits = self.global(name, TYPE);
        let i = hits
            .into_iter()
            .find(|g| g.decl().is_some_and(|d| d.kind == Kind::Interface))?;
        Some(Ty::Decl(i, true))
    }

    /// Whether a declaration lives in a global scope.
    pub fn is_global(r: &DRef) -> bool {
        r.decl().is_some_and(|d| {
            d.scope != NONE && {
                let s = &r.m.scopes[d.scope as usize];
                d.scope == 0 && !r.m.is_module || s.kind == ScopeKind::Namespace && s.owner == NONE
            }
        })
    }
}
