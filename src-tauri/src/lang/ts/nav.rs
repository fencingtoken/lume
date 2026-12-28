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
                None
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
            Kind::Function | Kind::Method | Kind::Constructor | Kind::TypeParam => None,
            _ => {
                if let Some((a, b)) = d.ty {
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

    /// The type a type expression [a, b) names (first non-nullish member of
    /// a union; utility wrappers such as Readonly<T> are looked through).
    pub fn resolve_type(
        &mut self,
        m: &Arc<FileModel>,
        path: &Arc<PathBuf>,
        a: usize,
        b: usize,
    ) -> Option<Ty> {
        let mut i = a;
        while i < b && matches!(tok_text(m, i), "|" | "&" | "readonly" | "(") {
            i += 1;
        }
        if i >= b || !self.enter() {
            return None;
        }
        let out = self.resolve_type_inner(m, path, i, b);
        self.depth -= 1;
        out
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
        if m.tokens[i].kind != Tok::Ident {
            return None;
        }
        let e = dotted_end(m, i, b);
        let mut after = e;
        if is_tok(m, e, "<") {
            let close = angle_close(m, e, b);
            if e == i + 1
                && matches!(
                    w,
                    "Readonly" | "Partial" | "Required" | "NonNullable" | "NoInfer" | "Awaited"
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
            after = close + 1;
        }
        if is_tok(m, after, "[") {
            return if is_tok(m, after + 1, "]") {
                self.global_type("Array")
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
        let nullish = matches!(w, "null" | "undefined" | "void" | "never");
        if nullish {
            return if is_tok(m, after, "|") {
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
            if is_tok(m, c, ">") {
                c = angle_open_back(m, c, lo).checked_sub(1)?;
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
                    Some(Ty::Decl(cls, _)) => Some(Ty::Decl(cls, true)),
                    _ => None,
                };
            }
            for callee in self.decls_at_end(m, path, c, lo) {
                let Some(cd) = callee.decl() else { continue };
                if matches!(cd.kind, Kind::Function | Kind::Method) {
                    if let Some((a, b)) = cd.ty {
                        let (cm, cp) = (callee.m.clone(), callee.path.clone());
                        return self.resolve_type(&cm, &cp, a as usize, b as usize);
                    }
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
                    None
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
        let decls = self.decls_at_end(m, path, j, lo);
        for d in decls {
            if let Some(ty) = self.type_of_value(&d) {
                return Some(ty);
            }
        }
        None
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

/// Exclusive end of a dotted name A.B.C starting at i.
pub fn dotted_end(m: &FileModel, i: usize, b: usize) -> usize {
    let mut e = i + 1;
    while e + 1 < b.max(e + 2)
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
