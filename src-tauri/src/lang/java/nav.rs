//! Name resolution over scanned Java files: scopes, type names (nested,
//! same file, single-type import, same package, on-demand import,
//! java.lang), static imports, receiver types of member accesses and
//! overloads. Anything that needs the JDK (java.lang.String, collections)
//! resolves to nothing, and the viewer falls back to its generic search.

use super::index::Caches;
use super::lex::Tok;
use super::scan::{DKind, FileModel, TypeKind, TypeSyn, NONE};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Clone)]
pub struct FRef {
    pub path: Arc<PathBuf>,
    pub m: Arc<FileModel>,
}

#[derive(Clone)]
pub struct TRef {
    pub f: FRef,
    pub t: u32,
}

impl TRef {
    pub fn decl(&self) -> &super::scan::TypeDecl {
        &self.f.m.types[self.t as usize]
    }
    fn key(&self) -> (PathBuf, u32) {
        ((*self.f.path).clone(), self.t)
    }
}

/// A resolved type: a workspace class with type arguments and array
/// dimensions, a type variable (with its bound), or unknown (primitive,
/// JDK or unresolved).
#[derive(Clone)]
pub enum Ty {
    Class(TRef, Vec<Ty>, u32),
    Var(String, Option<Box<Ty>>, u32),
    /// Not in the workspace (JDK, library, primitive): simple name,
    /// arguments and dimensions, enough for overloads and a few JDK
    /// container methods.
    Ext(String, Vec<Ty>, u32),
    Unknown,
}

pub type Env = Vec<(String, Ty)>;

#[derive(Clone)]
pub enum Target {
    Decl(FRef, u32),
    Type(FRef, u32),
}

/// One member found through a receiver type.
#[derive(Clone)]
pub struct Cand {
    pub f: FRef,
    pub d: u32,
    pub env: Env,
    /// Hierarchy level (0: the receiver type itself).
    pub level: u32,
}

enum Q {
    Val(Ty),
    Type(TRef),
    Pkg(String),
    Unknown,
}

enum Named {
    Type(TRef),
    Param(FRef, u32, Option<TypeSyn>),
}

pub struct Session<'a> {
    pub c: &'a mut Caches,
    pub root: PathBuf,
    overlay: Option<FRef>,
    files: HashMap<PathBuf, FRef>,
    supers: HashMap<(PathBuf, u32), Vec<Ty>>,
    depth: u32,
}

fn subst(ty: &Ty, env: &Env) -> Ty {
    match ty {
        Ty::Var(n, b, d) => match env.iter().find(|(k, _)| k == n) {
            Some((_, v)) => add_dims(v.clone(), *d),
            None => Ty::Var(n.clone(), b.clone(), *d),
        },
        Ty::Class(t, a, d) => Ty::Class(t.clone(), a.iter().map(|x| subst(x, env)).collect(), *d),
        Ty::Ext(n, a, d) => Ty::Ext(n.clone(), a.iter().map(|x| subst(x, env)).collect(), *d),
        Ty::Unknown => Ty::Unknown,
    }
}

fn add_dims(ty: Ty, k: u32) -> Ty {
    if k == 0 {
        return ty;
    }
    match ty {
        Ty::Class(t, a, d) => Ty::Class(t, a, d + k),
        Ty::Var(n, b, d) => Ty::Var(n, b, d + k),
        Ty::Ext(n, a, d) => Ty::Ext(n, a, d + k),
        Ty::Unknown => Ty::Unknown,
    }
}

fn env_of(ty: &Ty) -> Env {
    match ty {
        Ty::Class(t, a, _) => t
            .decl()
            .type_params
            .iter()
            .zip(a.iter())
            .map(|(p, x)| (p.name.clone(), x.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

impl<'a> Session<'a> {
    pub fn new(c: &'a mut Caches, root: PathBuf, overlay: Option<FRef>) -> Self {
        c.ensure_ws(&root);
        Session {
            c,
            root,
            overlay,
            files: HashMap::new(),
            supers: HashMap::new(),
            depth: 0,
        }
    }

    pub fn file(&mut self, path: &Path) -> Option<FRef> {
        if let Some(o) = &self.overlay {
            if o.path.as_path() == path {
                return Some(o.clone());
            }
        }
        if let Some(f) = self.files.get(path) {
            return Some(f.clone());
        }
        let m = self.c.model(path)?;
        let f = FRef {
            path: Arc::new(path.to_path_buf()),
            m,
        };
        self.files.insert(path.to_path_buf(), f.clone());
        Some(f)
    }

    fn has_package(&self, p: &str) -> bool {
        self.c
            .ws(&self.root)
            .is_some_and(|w| w.packages.contains(p))
    }

    /// A top-level type of a package; the current file's unsaved text
    /// counts, and among duplicates the file closest to from wins.
    fn top_type(&mut self, pkg: &str, name: &str, from: &FRef) -> Option<TRef> {
        if from.m.package == pkg {
            if let Some(&t) = from
                .m
                .top
                .iter()
                .find(|&&t| from.m.types[t as usize].name == name)
            {
                return Some(TRef { f: from.clone(), t });
            }
        }
        let mut files = self.c.types_named(&self.root, pkg, name);
        if files.is_empty() {
            return None;
        }
        let common = |p: &Path| {
            p.components()
                .zip(from.path.components())
                .take_while(|(a, b)| a == b)
                .count()
        };
        files.sort_by_key(|p| std::cmp::Reverse(common(p)));
        for p in files {
            if p.as_path() == from.path.as_path() {
                continue;
            }
            let Some(f) = self.file(&p) else { continue };
            if let Some(&t) =
                f.m.top
                    .iter()
                    .find(|&&t| f.m.types[t as usize].name == name)
            {
                return Some(TRef { f, t });
            }
        }
        None
    }

    /// a.b.C.D: the longest package prefix that has the type, then nested types.
    fn resolve_fqn(&mut self, segs: &[&str], from: &FRef) -> Option<TRef> {
        for p in (0..segs.len()).rev() {
            let pkg = segs[..p].join(".");
            if p > 0 && !self.has_package(&pkg) {
                continue;
            }
            let Some(mut cur) = self.top_type(&pkg, segs[p], from) else {
                continue;
            };
            let mut ok = true;
            for s in &segs[p + 1..] {
                match self.member_type(&cur, s) {
                    Some(n) => cur = n,
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                return Some(cur);
            }
        }
        None
    }

    pub fn self_ty(&mut self, f: &FRef, t: u32) -> Ty {
        let tr = TRef { f: f.clone(), t };
        let tps = tr.decl().type_params.clone();
        let args = tps
            .iter()
            .map(|p| {
                let b = p
                    .bound
                    .as_ref()
                    .map(|b| Box::new(self.resolve_syn(f, b, p.name_tok, false)));
                Ty::Var(p.name.clone(), b, 0)
            })
            .collect();
        Ty::Class(tr, args, 0)
    }

    /// A simple type name visible at token at.
    fn type_name(&mut self, f: &FRef, at: u32, name: &str) -> Option<Named> {
        if self.depth > 24 {
            return None;
        }
        self.depth += 1;
        let r = self.type_name_inner(f, at, name);
        self.depth -= 1;
        r
    }

    fn type_name_inner(&mut self, f: &FRef, at: u32, name: &str) -> Option<Named> {
        let m = f.m.clone();
        let md = m.enclosing_method(at);
        if md != NONE {
            if let Some(tp) = m.decls[md as usize]
                .type_params
                .iter()
                .find(|p| p.name == name)
            {
                return Some(Named::Param(f.clone(), tp.name_tok, tp.bound.clone()));
            }
        }
        // Local classes declared earlier in an enclosing block.
        let local = m
            .types
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.local
                    && t.kind != TypeKind::Anonymous
                    && t.name == name
                    && t.start_tok < at
                    && at < t.scope_end
            })
            .max_by_key(|(_, t)| t.start_tok)
            .map(|(k, _)| k as u32);
        if let Some(t) = local {
            return Some(Named::Type(TRef { f: f.clone(), t }));
        }
        let mut t = m.enclosing_type(at);
        // A name in a type's own header (extends Foo<T>) sees its type params.
        if let Some(h) = m
            .types
            .iter()
            .position(|ty| ty.start_tok <= at && at < ty.open && ty.kind != TypeKind::Anonymous)
        {
            if let Some(tp) = m.types[h].type_params.iter().find(|p| p.name == name) {
                return Some(Named::Param(f.clone(), tp.name_tok, tp.bound.clone()));
            }
        }
        while t != NONE {
            let td = &m.types[t as usize];
            if let Some(tp) = td.type_params.iter().find(|p| p.name == name) {
                return Some(Named::Param(f.clone(), tp.name_tok, tp.bound.clone()));
            }
            let tr = TRef { f: f.clone(), t };
            if let Some(n) = self.member_type(&tr, name) {
                return Some(Named::Type(n));
            }
            if td.name == name && td.kind != TypeKind::Anonymous {
                return Some(Named::Type(tr));
            }
            t = td.outer;
        }
        if let Some(&t) = m.top.iter().find(|&&t| m.types[t as usize].name == name) {
            return Some(Named::Type(TRef { f: f.clone(), t }));
        }
        for imp in m
            .imports
            .iter()
            .filter(|i| !i.wildcard && i.path.last().is_some_and(|s| s.0 == name))
        {
            let segs: Vec<&str> = imp.path.iter().map(|s| s.0.as_str()).collect();
            if let Some(tr) = self.resolve_fqn(&segs, f) {
                return Some(Named::Type(tr));
            }
        }
        if let Some(tr) = self.top_type(&m.package, name, f) {
            return Some(Named::Type(tr));
        }
        for imp in m.imports.iter().filter(|i| i.wildcard) {
            let segs: Vec<&str> = imp.path.iter().map(|s| s.0.as_str()).collect();
            let pkg = segs.join(".");
            if !imp.is_static && self.has_package(&pkg) {
                if let Some(tr) = self.top_type(&pkg, name, f) {
                    return Some(Named::Type(tr));
                }
            }
            if let Some(owner) = self.resolve_fqn(&segs, f) {
                if let Some(n) = self.member_type(&owner, name) {
                    return Some(Named::Type(n));
                }
            }
        }
        None
    }

    /// A member type of t or of its supertypes.
    fn member_type(&mut self, t: &TRef, name: &str) -> Option<TRef> {
        if let Some(&n) = t
            .decl()
            .nested
            .iter()
            .find(|&&n| t.f.m.types[n as usize].name == name)
        {
            return Some(TRef {
                f: t.f.clone(),
                t: n,
            });
        }
        let start = Ty::Class(t.clone(), Vec::new(), 0);
        for (tr, _, _) in self.hierarchy(&start).into_iter().skip(1) {
            if let Some(&n) = tr
                .decl()
                .nested
                .iter()
                .find(|&&n| tr.f.m.types[n as usize].name == name)
            {
                return Some(TRef {
                    f: tr.f.clone(),
                    t: n,
                });
            }
        }
        None
    }

    /// Direct supertypes as written (type variables of t unsubstituted).
    fn supers(&mut self, t: &TRef) -> Vec<Ty> {
        let key = t.key();
        if let Some(v) = self.supers.get(&key) {
            return v.clone();
        }
        // Cycle guard while resolving.
        self.supers.insert(key.clone(), Vec::new());
        let d = t.decl();
        let syns: Vec<TypeSyn> = d
            .extends
            .iter()
            .chain(d.implements.iter())
            .cloned()
            .collect();
        let mut out = Vec::new();
        for s in syns {
            let at = s.segs.first().map(|x| x.1).unwrap_or(d.start_tok);
            let ty = self.resolve_syn(&t.f, &s, at, true);
            if matches!(ty, Ty::Class(..) | Ty::Ext(..)) {
                out.push(ty);
            }
        }
        self.supers.insert(key, out.clone());
        out
    }

    /// The receiver type and its supertypes, breadth first, with each
    /// type's substitution and depth.
    fn hierarchy(&mut self, ty: &Ty) -> Vec<(TRef, Env, u32)> {
        let mut ty = ty.clone();
        for _ in 0..8 {
            match ty {
                Ty::Var(_, Some(b), 0) => ty = *b,
                _ => break,
            }
        }
        let Ty::Class(t, _, 0) = &ty else {
            return Vec::new();
        };
        let mut out = vec![(t.clone(), env_of(&ty), 0u32)];
        let mut seen: HashSet<(PathBuf, u32)> = HashSet::new();
        seen.insert(t.key());
        let mut k = 0;
        while k < out.len() && out.len() < 64 {
            let (cur, env, lvl) = out[k].clone();
            for s in self.supers(&cur) {
                let s = subst(&s, &env);
                if let Ty::Class(st, _, _) = &s {
                    if seen.insert(st.key()) {
                        out.push((st.clone(), env_of(&s), lvl + 1));
                    }
                }
            }
            k += 1;
        }
        out
    }

    /// Supertypes outside the workspace (ArrayList<Element> of a class
    /// extending it), substituted; the type itself when it is one.
    fn ext_supers(&mut self, ty: &Ty) -> Vec<Ty> {
        if let Ty::Ext(..) = ty {
            return vec![ty.clone()];
        }
        let mut out = Vec::new();
        for (tr, env, _) in self.hierarchy(ty) {
            for s in self.supers(&tr) {
                if let Ty::Ext(..) = s {
                    out.push(subst(&s, &env));
                }
            }
        }
        out
    }

    /// A written type in f at token at. with_args: resolve type arguments
    /// (off for bounds, which may mention the variable itself).
    fn resolve_syn(&mut self, f: &FRef, syn: &TypeSyn, at: u32, with_args: bool) -> Ty {
        if syn.segs.is_empty() || self.depth > 24 {
            return Ty::Unknown;
        }
        if syn.is_primitive() {
            return Ty::Ext(syn.last().to_string(), Vec::new(), syn.dims);
        }
        self.depth += 1;
        let r = self.resolve_syn_inner(f, syn, at, with_args);
        self.depth -= 1;
        r
    }

    fn resolve_syn_inner(&mut self, f: &FRef, syn: &TypeSyn, at: u32, with_args: bool) -> Ty {
        let first = syn.segs[0].0.as_str();
        let base = match self.type_name(f, at, first) {
            Some(Named::Param(pf, tok, bound)) if syn.segs.len() == 1 => {
                let b = bound.map(|b| Box::new(self.resolve_syn(&pf, &b, tok, false)));
                return Ty::Var(first.to_string(), b, syn.dims);
            }
            Some(Named::Type(tr)) => {
                let mut cur = Some(tr);
                for s in &syn.segs[1..] {
                    cur = match cur {
                        Some(c) => self.member_type(&c, &s.0),
                        None => None,
                    };
                }
                cur
            }
            _ => None,
        };
        let base = base.or_else(|| {
            let segs: Vec<&str> = syn.segs.iter().map(|s| s.0.as_str()).collect();
            if segs.len() > 1 {
                self.resolve_fqn(&segs, f)
            } else {
                None
            }
        });
        let args = if with_args {
            syn.args
                .iter()
                .map(|a| self.resolve_syn(f, a, at, true))
                .collect()
        } else {
            Vec::new()
        };
        match base {
            Some(tr) => Ty::Class(tr, args, syn.dims),
            None => Ty::Ext(syn.last().to_string(), args, syn.dims),
        }
    }

    /// A field, enum constant or record component named name.
    fn field(&mut self, ty: &Ty, name: &str) -> Option<Cand> {
        for (tr, env, level) in self.hierarchy(ty) {
            for &d in &tr.decl().members {
                let x = &tr.f.m.decls[d as usize];
                if x.name == name
                    && matches!(x.kind, DKind::Field | DKind::EnumConst | DKind::RecordComp)
                {
                    return Some(Cand {
                        f: tr.f.clone(),
                        d,
                        env,
                        level,
                    });
                }
            }
        }
        None
    }

    fn sig_key(&self, f: &FRef, d: u32) -> String {
        let x = &f.m.decls[d as usize];
        let mut k = x.params.len().to_string();
        for &p in &x.params {
            k.push(',');
            if let Some(t) = &f.m.decls[p as usize].ty {
                k.push_str(t.last());
                k.push_str(&"[]".repeat(t.dims as usize));
            }
        }
        k
    }

    /// Methods named name in the hierarchy; an override hides what it
    /// overrides. A record component stands for its implicit accessor.
    fn methods(&mut self, ty: &Ty, name: &str) -> Vec<Cand> {
        let mut out: Vec<Cand> = Vec::new();
        let mut keys: HashSet<String> = HashSet::new();
        for (tr, env, level) in self.hierarchy(ty) {
            let td = tr.decl();
            let mut has_accessor = false;
            for &d in &td.members {
                let x = &tr.f.m.decls[d as usize];
                if x.name == name && x.kind == DKind::Method {
                    has_accessor |= x.params.is_empty();
                    if keys.insert(self.sig_key(&tr.f, d)) {
                        out.push(Cand {
                            f: tr.f.clone(),
                            d,
                            env: env.clone(),
                            level,
                        });
                    }
                }
            }
            if td.kind == TypeKind::Record && !has_accessor {
                for &d in &td.members {
                    let x = &tr.f.m.decls[d as usize];
                    if x.name == name && x.kind == DKind::RecordComp && keys.insert("0".into()) {
                        out.push(Cand {
                            f: tr.f.clone(),
                            d,
                            env: env.clone(),
                            level,
                        });
                    }
                }
            }
        }
        out
    }

    fn param_count(&self, c: &Cand) -> (usize, bool) {
        let x = &c.f.m.decls[c.d as usize];
        (x.params.len(), x.varargs)
    }

    /// Candidates that accept the call's arguments, best first: by
    /// argument count, then by how well the argument types match.
    fn choose(&mut self, f: &FRef, cands: Vec<Cand>, args: Option<&[(u32, u32)]>) -> Vec<Cand> {
        let Some(args) = args else { return cands };
        if cands.len() <= 1 {
            return cands;
        }
        let n = args.len();
        let fit: Vec<Cand> = cands
            .iter()
            .filter(|c| {
                let (p, va) = self.param_count(c);
                p == n || va && n + 1 >= p
            })
            .cloned()
            .collect();
        let mut fit = if fit.is_empty() { cands } else { fit };
        if fit.len() <= 1 {
            return fit;
        }
        let kinds: Vec<Arg> = args.iter().map(|&(a, b)| self.arg_type(f, a, b)).collect();
        let mut scored: Vec<(i32, usize, Cand)> = Vec::new();
        for (k, c) in fit.drain(..).enumerate() {
            let x = c.f.m.decls[c.d as usize].clone();
            let mut s = 0;
            for (i, arg) in kinds.iter().enumerate() {
                let Some(&p) = x.params.get(i.min(x.params.len().saturating_sub(1))) else {
                    break;
                };
                let Some(pt) = c.f.m.decls[p as usize].ty.clone() else {
                    continue;
                };
                let exact_dims = if x.varargs
                    && i + 1 >= x.params.len()
                    && !(n == x.params.len() && arg_dims(arg) == pt.dims)
                {
                    pt.dims.saturating_sub(1)
                } else {
                    pt.dims
                };
                s += self.score(arg, &pt, exact_dims, &x.type_params);
            }
            if x.varargs {
                s -= 1;
            }
            scored.push((s, k, c));
        }
        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(a.2.level.cmp(&b.2.level))
                .then(a.1.cmp(&b.1))
        });
        scored.into_iter().map(|(_, _, c)| c).collect()
    }

    fn score(&mut self, arg: &Arg, pt: &TypeSyn, dims: u32, tps: &[super::scan::TypeParam]) -> i32 {
        let p = pt.last();
        let generic = tps.iter().any(|t| t.name == p);
        let prim_p = pt.is_primitive() && dims == 0;
        match arg {
            Arg::Prim(a, d) => {
                if *d != dims {
                    return if *d > 0 && dims == 0 && (p == "Object" || generic) {
                        5
                    } else {
                        -20
                    };
                }
                if *d > 0 {
                    return if p == *a { 30 } else { -20 };
                }
                if p == *a {
                    30
                } else if let Some(dist) = widening(a, p) {
                    25 - dist
                } else if boxed(a) == p {
                    15
                } else if !prim_p
                    && (matches!(p, "Object" | "Comparable" | "Serializable")
                        || p == "Number" && *a != "boolean" && *a != "char")
                {
                    10
                } else if generic {
                    5
                } else {
                    -20
                }
            }
            Arg::Str => {
                if dims > 0 {
                    -20
                } else if p == "String" {
                    30
                } else if matches!(p, "CharSequence" | "Object" | "Comparable" | "Serializable") {
                    10
                } else if generic {
                    5
                } else {
                    -20
                }
            }
            Arg::Null => {
                if prim_p {
                    -20
                } else {
                    0
                }
            }
            Arg::Named(n, d) => {
                if *d != dims {
                    return if p == "Object" && dims == 0 || generic {
                        5
                    } else {
                        -20
                    };
                }
                if p == n {
                    30
                } else if unboxed(n) == p && dims == 0 {
                    20
                } else if prim_p {
                    -20
                } else if jdk_supers(n).contains(&p) {
                    15
                } else if p == "Object" || generic {
                    5
                } else {
                    0
                }
            }
            Arg::Ty(t, d) => {
                if prim_p {
                    return -20;
                }
                if *d != dims {
                    return if p == "Object" && dims == 0 || generic {
                        5
                    } else {
                        -20
                    };
                }
                let start = Ty::Class(t.clone(), Vec::new(), 0);
                let h: Vec<(String, u32)> = self
                    .hierarchy(&start)
                    .iter()
                    .map(|(x, _, l)| (x.decl().name.clone(), *l))
                    .collect();
                if let Some((_, l)) = h.iter().find(|(nm, _)| nm == p) {
                    return 30 - 2 * (*l as i32).min(10);
                }
                let ext: Vec<String> = self
                    .ext_supers(&start)
                    .iter()
                    .filter_map(|e| {
                        if let Ty::Ext(n, _, _) = e {
                            Some(n.clone())
                        } else {
                            None
                        }
                    })
                    .collect();
                if ext.iter().any(|e| e == p || jdk_supers(e).contains(&p)) {
                    return 12;
                }
                if p == "Object" || generic {
                    5
                } else {
                    -5
                }
            }
            Arg::Unknown => 0,
        }
    }

    /// The type of an argument expression, as far as cheaply known.
    fn arg_type(&mut self, f: &FRef, a: u32, b: u32) -> Arg {
        let m = f.m.clone();
        if b <= a {
            return Arg::Unknown;
        }
        if b == a + 1 {
            let tk = m.tokens[a as usize];
            let s = m.tu(a);
            match tk.kind {
                Tok::Str => return Arg::Str,
                Tok::Char => return Arg::Prim("char", 0),
                Tok::Num => {
                    let l = s.to_ascii_lowercase();
                    let hex = l.starts_with("0x");
                    let p = if l.ends_with('l') {
                        "long"
                    } else if !hex && l.ends_with('f') {
                        "float"
                    } else if !hex && (l.ends_with('d') || l.contains('.') || l.contains('e')) {
                        "double"
                    } else {
                        "int"
                    };
                    return Arg::Prim(p, 0);
                }
                _ => {}
            }
            match s {
                "true" | "false" => return Arg::Prim("boolean", 0),
                "null" => return Arg::Null,
                _ => {}
            }
        }
        if b == a + 1 && m.is_ident(a as usize) {
            if let Some(syn) = self.var_syn(f, a) {
                if syn.is_primitive() {
                    let p = PRIMS
                        .iter()
                        .find(|p| **p == syn.last())
                        .copied()
                        .unwrap_or("int");
                    return Arg::Prim(p, syn.dims);
                }
                if syn.last() == "String" && syn.dims == 0 {
                    return Arg::Str;
                }
            }
        }
        // Binary operators at depth 0: only string concatenation is typed.
        let mut j = a as usize;
        let mut has_str = false;
        let mut op = false;
        while j < b as usize {
            let s = m.t(j);
            match s {
                "(" | "[" | "{" => {
                    j = m.mt(j) + 1;
                    continue;
                }
                "+" | "-" | "*" | "/" | "%" | "<" | ">" | "==" | "!=" | "&&" | "||" | "?" | "!"
                | "&" | "|" | "^" | "->" | "::" | "=" => op = true,
                _ => {}
            }
            has_str |= m.tokens[j].kind == Tok::Str;
            if s == "new" {
                if let Some((_, k)) = m.parse_type(j + 1) {
                    j = k;
                    continue;
                }
            }
            j += 1;
        }
        if op {
            return if has_str { Arg::Str } else { Arg::Unknown };
        }
        if m.t(a as usize) == "(" {
            let ce = m.mt(a as usize);
            if let Some((syn, e)) = m.parse_type(a as usize + 1) {
                if e == ce && (ce as u32) + 1 < b {
                    return arg_of_ty(self.resolve_syn(f, &syn, a, true));
                }
            }
        }
        // X.class
        if b >= a + 3 && m.tu(b - 1) == "class" && m.tu(b - 2) == "." {
            return Arg::Named("Class".into(), 0);
        }
        match self.qual(f, b - 1) {
            Q::Val(t) => arg_of_ty(t),
            _ => Arg::Unknown,
        }
    }

    /// Declared type of the variable an identifier names.
    fn var_syn(&mut self, f: &FRef, at: u32) -> Option<TypeSyn> {
        let name = f.m.tu(at).to_string();
        if let Some(d) = self.local(f, at, &name) {
            return f.m.decls[d as usize].ty.clone();
        }
        let c = self.unqualified_field(f, at, &name)?;
        c.f.m.decls[c.d as usize].ty.clone()
    }

    /// The type of a declaration (a method's return type), substituted.
    fn decl_type(&mut self, f: &FRef, d: u32, env: &Env) -> Ty {
        let x = f.m.decls[d as usize].clone();
        if x.kind == DKind::Ctor {
            return self.self_ty(f, x.owner);
        }
        if x.is_var {
            return match x.init {
                Some((a, b)) => self.infer_var(f, a, b),
                None => Ty::Unknown,
            };
        }
        match &x.ty {
            Some(syn) => {
                let t = self.resolve_syn(f, syn, x.name_tok, true);
                subst(&t, env)
            }
            None if x.kind == DKind::Param => self.lambda_param_type(f, d),
            None => Ty::Unknown,
        }
    }

    /// An untyped lambda parameter: the matching parameter of the
    /// functional interface the lambda is passed or assigned to.
    fn lambda_param_type(&mut self, f: &FRef, d: u32) -> Ty {
        let m = f.m.clone();
        let n = m.decls[d as usize].name_tok as usize;
        let (lam, idx) = if m.t(n + 1) == "->" {
            (n, 0)
        } else {
            let p = m.parent[n];
            if p == NONE || m.t(p as usize) != "(" {
                return Ty::Unknown;
            }
            let mut idx = 0;
            let mut j = p as usize + 1;
            while j < n {
                match m.t(j) {
                    "(" | "[" | "{" => j = m.mt(j),
                    "," => idx += 1,
                    _ => {}
                }
                j += 1;
            }
            (p as usize, idx)
        };
        // Assigned: Consumer<Tag> c = tag -> ...
        if lam >= 1 && m.t(lam - 1) == "=" {
            if let Some(v) = m
                .decls
                .iter()
                .position(|x| x.init.is_some_and(|(a, _)| a as usize == lam))
            {
                let t = self.decl_type(f, v as u32, &Vec::new());
                return self.fn_param(&t, idx);
            }
            return Ty::Unknown;
        }
        let call = m.parent[lam];
        if call == NONE || m.t(call as usize) != "(" || call == 0 {
            return Ty::Unknown;
        }
        let call = call as usize;
        let args = self.args_of(&m, call);
        let Some(arg) = args
            .iter()
            .position(|&(a, b)| a as usize <= lam && lam < b as usize)
        else {
            return Ty::Unknown;
        };
        let k = call - 1;
        if !m.is_ident(k) {
            return Ty::Unknown;
        }
        let cands = match self.new_chain_start(&m, k) {
            Some(st) => {
                let Some((syn, _)) = m.parse_type(st) else {
                    return Ty::Unknown;
                };
                let Ty::Class(tr, _, _) = self.resolve_syn(f, &syn, k as u32, false) else {
                    return Ty::Unknown;
                };
                let ctors: Vec<Cand> = tr
                    .decl()
                    .members
                    .iter()
                    .filter(|&&d| tr.f.m.decls[d as usize].kind == DKind::Ctor)
                    .map(|&d| Cand {
                        f: tr.f.clone(),
                        d,
                        env: Vec::new(),
                        level: 0,
                    })
                    .collect();
                self.choose(f, ctors, Some(&args))
            }
            None => {
                let (recv, cands) = self.call_info(f, k);
                if cands.is_empty() {
                    // A JDK method: forEach / removeIf / stream ops.
                    if let Some(r) = recv {
                        let name = m.t(k).to_string();
                        for e in self.ext_supers(&r) {
                            if let Some(t) = jdk_lambda_param(&e, &name, idx) {
                                return t;
                            }
                        }
                    }
                }
                cands
            }
        };
        for c in cands {
            let x = c.f.m.decls[c.d as usize].clone();
            let Some(&pd) = x.params.get(arg.min(x.params.len().saturating_sub(1))) else {
                continue;
            };
            let Some(ps) = c.f.m.decls[pd as usize].ty.clone() else {
                continue;
            };
            let pt = self.resolve_syn(&c.f, &ps, x.name_tok, true);
            let pt = subst(&pt, &c.env);
            let r = self.fn_param(&pt, idx);
            if !matches!(r, Ty::Unknown) {
                return r;
            }
        }
        Ty::Unknown
    }

    /// Parameter k of a functional interface type.
    fn fn_param(&mut self, t: &Ty, k: usize) -> Ty {
        let a = |args: &Vec<Ty>, i: usize| args.get(i).cloned().unwrap_or(Ty::Unknown);
        match t {
            Ty::Ext(n, args, 0) => match n.as_str() {
                "Consumer" | "Predicate" | "Function" | "UnaryOperator" | "ToIntFunction"
                | "ToLongFunction" | "ToDoubleFunction"
                    if k == 0 =>
                {
                    a(args, 0)
                }
                "BiConsumer" | "BiFunction" | "BiPredicate" | "ToIntBiFunction"
                | "ToLongBiFunction" | "ToDoubleBiFunction"
                    if k < 2 =>
                {
                    a(args, k)
                }
                "BinaryOperator" | "Comparator" if k < 2 => a(args, 0),
                "ObjIntConsumer" | "ObjLongConsumer" | "ObjDoubleConsumer" if k == 0 => a(args, 0),
                _ => Ty::Unknown,
            },
            Ty::Class(..) => {
                for (tr, env, _) in self.hierarchy(t) {
                    if tr.decl().kind != TypeKind::Interface {
                        continue;
                    }
                    let found = tr.decl().members.iter().copied().find(|&md| {
                        let x = &tr.f.m.decls[md as usize];
                        x.kind == DKind::Method && x.body.0 == NONE && !x.is_static
                    });
                    if let Some(md) = found {
                        let x = tr.f.m.decls[md as usize].clone();
                        let Some(&pd) = x.params.get(k) else {
                            return Ty::Unknown;
                        };
                        return self.decl_type(&tr.f, pd, &env);
                    }
                }
                Ty::Unknown
            }
            _ => Ty::Unknown,
        }
    }

    /// var x = new X<>(...), a cast, or a literal (unknown: JDK types).
    fn infer_var(&mut self, f: &FRef, a: u32, b: u32) -> Ty {
        let m = f.m.clone();
        let a = a as usize;
        if m.t(a) == "new" {
            let k = m.skip_type_annotations(a + 1);
            if let Some((syn, e)) = m.parse_type(k) {
                if m.t(e) == "(" && m.mt(e) + 1 == b as usize {
                    return self.resolve_syn(f, &syn, a as u32, true);
                }
            }
        }
        if m.t(a) == "(" {
            let ce = m.mt(a);
            if let Some((syn, e)) = m.parse_type(a + 1) {
                if e == ce && ce + 1 < b as usize {
                    return self.resolve_syn(f, &syn, a as u32, true);
                }
            }
        }
        Ty::Unknown
    }

    /// The innermost param / local named name visible at token at.
    fn local(&self, f: &FRef, at: u32, name: &str) -> Option<u32> {
        let v = f.m.locals.get(name)?;
        v.iter()
            .copied()
            .filter(|&d| {
                let x = &f.m.decls[d as usize];
                x.scope.0 <= at && at < x.scope.1 && x.name_tok <= at
            })
            .max_by_key(|&d| f.m.decls[d as usize].name_tok)
    }

    fn static_owners(&mut self, f: &FRef, name: &str) -> Vec<TRef> {
        let m = f.m.clone();
        let mut out = Vec::new();
        for single in [true, false] {
            for imp in m
                .imports
                .iter()
                .filter(|i| i.is_static && i.wildcard != single)
            {
                let segs: Vec<&str> = imp.path.iter().map(|s| s.0.as_str()).collect();
                let owner = if single {
                    if segs.last() != Some(&name) {
                        continue;
                    }
                    self.resolve_fqn(&segs[..segs.len() - 1], f)
                } else {
                    self.resolve_fqn(&segs, f)
                };
                if let Some(o) = owner {
                    out.push(o);
                }
            }
        }
        out
    }

    /// An unqualified field: enclosing classes inside out, then static imports.
    fn unqualified_field(&mut self, f: &FRef, at: u32, name: &str) -> Option<Cand> {
        self.unqualified_field_until(f, at, name, NONE)
    }

    fn unqualified_field_until(
        &mut self,
        f: &FRef,
        at: u32,
        name: &str,
        stop: u32,
    ) -> Option<Cand> {
        let mut t = f.m.enclosing_type(at);
        while t != NONE && t != stop {
            let st = self.self_ty(f, t);
            if let Some(c) = self.field(&st, name) {
                return Some(c);
            }
            t = f.m.types[t as usize].outer;
        }
        if stop != NONE {
            return None;
        }
        for o in self.static_owners(f, name) {
            if let Some(c) = self.field(&Ty::Class(o, Vec::new(), 0), name) {
                return Some(c);
            }
        }
        None
    }

    fn unqualified_methods(&mut self, f: &FRef, at: u32, name: &str) -> Vec<Cand> {
        let mut t = f.m.enclosing_type(at);
        while t != NONE {
            let st = self.self_ty(f, t);
            let ms = self.methods(&st, name);
            if !ms.is_empty() {
                return ms;
            }
            t = f.m.types[t as usize].outer;
        }
        for o in self.static_owners(f, name) {
            let ms = self.methods(&Ty::Class(o, Vec::new(), 0), name);
            if !ms.is_empty() {
                return ms;
            }
        }
        Vec::new()
    }

    /// A variable named at token at: a local (unless a field of a class
    /// declared inside the local's scope shadows it), else a field.
    fn variable(&mut self, f: &FRef, at: u32, name: &str) -> Option<Target> {
        if let Some(d) = self.local(f, at, name) {
            let lt = f.m.enclosing_type(f.m.decls[d as usize].name_tok);
            if let Some(c) = self.unqualified_field_until(f, at, name, lt) {
                return Some(Target::Decl(c.f, c.d));
            }
            return Some(Target::Decl(f.clone(), d));
        }
        self.unqualified_field(f, at, name)
            .map(|c| Target::Decl(c.f, c.d))
    }

    fn variable_type(&mut self, f: &FRef, at: u32, name: &str) -> Option<Ty> {
        if let Some(d) = self.local(f, at, name) {
            let lt = f.m.enclosing_type(f.m.decls[d as usize].name_tok);
            if let Some(c) = self.unqualified_field_until(f, at, name, lt) {
                return Some(self.decl_type(&c.f, c.d, &c.env));
            }
            return Some(self.decl_type(f, d, &Vec::new()));
        }
        let c = self.unqualified_field(f, at, name)?;
        Some(self.decl_type(&c.f, c.d, &c.env))
    }

    /// Argument ranges of the call whose "(" is at open.
    fn args_of(&self, m: &FileModel, open: usize) -> Vec<(u32, u32)> {
        let close = m.mt(open);
        let mut out = Vec::new();
        let mut a = open + 1;
        let mut j = a;
        if close <= a {
            return out;
        }
        while j < close {
            match m.t(j) {
                "(" | "[" | "{" => j = m.mt(j) + 1,
                "," => {
                    out.push((a as u32, j as u32));
                    j += 1;
                    a = j;
                }
                "new" => match m.parse_type(j + 1) {
                    Some((_, k)) => j = k.max(j + 1),
                    None => j += 1,
                },
                _ => j += 1,
            }
        }
        out.push((a as u32, close as u32));
        out
    }

    /// k..=i is a.b.C right after "new": the token after "new".
    fn new_chain_start(&self, m: &FileModel, i: usize) -> Option<usize> {
        let mut k = i;
        while k >= 2 && m.t(k - 1) == "." && m.is_ident(k - 2) {
            k -= 2;
        }
        let mut s = k;
        // new @Ann Foo(): skip back over simple type annotations.
        while s >= 2 && m.is_ident(s - 1) && m.t(s - 2) == "@" {
            s -= 2;
        }
        (s >= 1 && m.t(s - 1) == "new").then_some(k)
    }

    /// Methods a call whose name is at k can mean, best first.
    fn call_targets(&mut self, f: &FRef, k: usize) -> Vec<Cand> {
        self.call_info(f, k).1
    }

    /// The receiver type (None when unknown) and the candidates of a call.
    fn call_info(&mut self, f: &FRef, k: usize) -> (Option<Ty>, Vec<Cand>) {
        let m = f.m.clone();
        let name = m.t(k).to_string();
        let open = k + 1;
        let args = (m.t(open) == "(").then(|| self.args_of(&m, open));
        // recv.<T>name(...)
        let mut p = k;
        if p >= 1 && m.t(p - 1) == ">" {
            let mut depth = 0i32;
            let mut j = p - 1;
            loop {
                match m.t(j) {
                    ">" => depth += 1,
                    "<" => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                }
                if j == 0 {
                    break;
                }
                j -= 1;
            }
            p = j;
        }
        let (recv, cands) = if p >= 2 && matches!(m.t(p - 1), "." | "::") {
            let recv = match self.qual(f, p as u32 - 2) {
                Q::Val(ty) => Some(ty),
                Q::Type(tr) => Some(Ty::Class(tr, Vec::new(), 0)),
                _ => None,
            };
            let c = match &recv {
                Some(ty) => self.methods(ty, &name),
                None => Vec::new(),
            };
            (recv, c)
        } else {
            let t = m.enclosing_type(k as u32);
            let recv = (t != NONE).then(|| self.self_ty(f, t));
            (recv, self.unqualified_methods(f, k as u32, &name))
        };
        (recv, self.choose(f, cands, args.as_deref()))
    }

    /// The type a call at k returns: the chosen method's declared type with
    /// method type variables inferred from the arguments, or a known JDK
    /// container method (List.get, Map.get, Optional.get, ...).
    fn call_return(&mut self, f: &FRef, k: usize) -> Ty {
        let m = f.m.clone();
        let (recv, cands) = self.call_info(f, k);
        let args = if m.t(k + 1) == "(" {
            self.args_of(&m, k + 1)
        } else {
            Vec::new()
        };
        if let Some(c) = cands.first() {
            let ty = self.decl_type(&c.f, c.d, &c.env);
            let x = c.f.m.decls[c.d as usize].clone();
            if x.type_params.is_empty() {
                return ty;
            }
            let mut env: Env = Vec::new();
            for tp in &x.type_params {
                for (i, &pd) in x.params.iter().enumerate() {
                    let Some(&(a, b)) = args.get(i) else { break };
                    let Some(ps) = c.f.m.decls[pd as usize].ty.clone() else {
                        continue;
                    };
                    if let Some(v) = self.infer_from_arg(f, &ps, &tp.name, a, b) {
                        env.push((tp.name.clone(), v));
                        break;
                    }
                }
            }
            return subst(&ty, &env);
        }
        let name = m.t(k);
        let Some(r) = recv else { return Ty::Unknown };
        for e in self.ext_supers(&r) {
            if let Some(t) = jdk_return(&e, name, args.len()) {
                return t;
            }
        }
        Ty::Unknown
    }

    /// T from an argument for a parameter written T, Class<T>, TypeToken<T> ...
    fn infer_from_arg(&mut self, f: &FRef, ps: &TypeSyn, tv: &str, a: u32, b: u32) -> Option<Ty> {
        let m = f.m.clone();
        if ps.segs.len() == 1 && ps.last() == tv && ps.args.is_empty() {
            let t = self.expr_type(f, a, b);
            return (!matches!(t, Ty::Unknown)).then(|| add_dims(t, 0));
        }
        let j = ps
            .args
            .iter()
            .position(|x| x.segs.len() == 1 && x.last() == tv && x.args.is_empty())?;
        // X.class for Class<T>
        if ps.last() == "Class" && b >= a + 3 && m.tu(b - 1) == "class" && m.tu(b - 2) == "." {
            if let Some((syn, e)) = m.parse_type(a as usize) {
                if e as u32 == b - 2 {
                    let t = self.resolve_syn(f, &syn, a, true);
                    return (!matches!(t, Ty::Unknown)).then_some(t);
                }
            }
            return None;
        }
        match self.expr_type(f, a, b) {
            Ty::Class(_, args, _) | Ty::Ext(_, args, _) => {
                args.get(j).cloned().filter(|t| !matches!(t, Ty::Unknown))
            }
            _ => None,
        }
    }

    /// The type of a simple expression (a chain, a call, new, a literal).
    fn expr_type(&mut self, f: &FRef, a: u32, b: u32) -> Ty {
        match self.arg_type(f, a, b) {
            Arg::Ty(t, d) => {
                // Keep the type arguments: re-resolve through qual.
                match self.qual(f, b - 1) {
                    Q::Val(ty @ Ty::Class(..)) => ty,
                    _ => Ty::Class(t, Vec::new(), d),
                }
            }
            Arg::Str => Ty::Ext("String".into(), Vec::new(), 0),
            Arg::Prim(p, d) => Ty::Ext(boxed(p).to_string(), Vec::new(), d),
            Arg::Named(n, d) => match self.qual(f, b - 1) {
                Q::Val(ty @ Ty::Ext(..)) => ty,
                _ => Ty::Ext(n, Vec::new(), d),
            },
            _ => Ty::Unknown,
        }
    }

    /// What the expression ending at token j is: a value of a type, a type
    /// name (static access), a package prefix, or unknown.
    fn qual(&mut self, f: &FRef, j: u32) -> Q {
        if self.depth > 40 {
            return Q::Unknown;
        }
        self.depth += 1;
        let r = self.qual_inner(f, j as usize);
        self.depth -= 1;
        r
    }

    fn qual_inner(&mut self, f: &FRef, j: usize) -> Q {
        let m = f.m.clone();
        let s = m.t(j);
        match s {
            ")" => {
                let o = m.m(j);
                if o >= j || o == 0 {
                    return Q::Unknown;
                }
                let k = o - 1;
                if m.is_ident(k) {
                    if let Some(st) = self.new_chain_start(&m, k) {
                        if let Some((syn, _)) = m.parse_type(st) {
                            return Q::Val(self.resolve_syn(f, &syn, k as u32, true));
                        }
                    }
                    return match self.call_return(f, k) {
                        Ty::Unknown => Q::Unknown,
                        t => Q::Val(t),
                    };
                }
                if m.t(k) == ">" {
                    // new Foo<Bar>(...)
                    let mut depth = 0i32;
                    let mut x = k;
                    while x > 0 {
                        match m.t(x) {
                            ">" => depth += 1,
                            "<" => {
                                depth -= 1;
                                if depth == 0 {
                                    break;
                                }
                            }
                            _ => {}
                        }
                        x -= 1;
                    }
                    if x > 0 && m.is_ident(x - 1) {
                        if let Some(st) = self.new_chain_start(&m, x - 1) {
                            if let Some((syn, _)) = m.parse_type(st) {
                                return Q::Val(self.resolve_syn(f, &syn, k as u32, true));
                            }
                        }
                    }
                    return Q::Unknown;
                }
                if matches!(m.t(k), "this" | "super") {
                    return Q::Unknown;
                }
                // ((Foo) x) or (expr)
                if m.t(o + 1) == "(" {
                    let ce = m.mt(o + 1);
                    if let Some((syn, e)) = m.parse_type(o + 2) {
                        if e == ce && ce + 1 < j {
                            return Q::Val(self.resolve_syn(f, &syn, o as u32, true));
                        }
                    }
                }
                if j > o + 1 {
                    return self.qual(f, j as u32 - 1);
                }
                Q::Unknown
            }
            "}" => {
                // new Foo<T>() { ... }.m(): the anonymous class.
                let o = m.m(j) as u32;
                match m
                    .types
                    .iter()
                    .position(|t| t.kind == TypeKind::Anonymous && t.open == o)
                {
                    Some(t) => Q::Val(self.self_ty(f, t as u32)),
                    None => Q::Unknown,
                }
            }
            "]" => {
                let o = m.m(j);
                if o >= j || o == 0 {
                    return Q::Unknown;
                }
                match self.qual(f, o as u32 - 1) {
                    Q::Val(Ty::Class(t, a, d)) if d > 0 => Q::Val(Ty::Class(t, a, d - 1)),
                    Q::Val(Ty::Var(n, b, d)) if d > 0 => Q::Val(Ty::Var(n, b, d - 1)),
                    Q::Val(Ty::Ext(n, a, d)) if d > 0 => Q::Val(Ty::Ext(n, a, d - 1)),
                    _ => Q::Unknown,
                }
            }
            "this" => {
                if j >= 2 && m.t(j - 1) == "." {
                    if let Q::Type(tr) = self.qual(f, j as u32 - 2) {
                        let (pf, t) = (tr.f.clone(), tr.t);
                        return Q::Val(self.self_ty(&pf, t));
                    }
                    return Q::Unknown;
                }
                let t = m.enclosing_type(j as u32);
                if t == NONE {
                    return Q::Unknown;
                }
                Q::Val(self.self_ty(f, t))
            }
            "super" => {
                let base = if j >= 2 && m.t(j - 1) == "." {
                    match self.qual(f, j as u32 - 2) {
                        // Iface.super.m(): the interface itself.
                        Q::Type(tr) if tr.decl().kind == TypeKind::Interface => {
                            return Q::Val(Ty::Class(tr, Vec::new(), 0));
                        }
                        Q::Type(tr) => Some(tr),
                        _ => None,
                    }
                } else {
                    let t = m.enclosing_type(j as u32);
                    (t != NONE).then(|| TRef { f: f.clone(), t })
                };
                let Some(tr) = base else { return Q::Unknown };
                if tr.decl().kind == TypeKind::Interface {
                    return Q::Unknown;
                }
                let (pf, t) = (tr.f.clone(), tr.t);
                let own = self.self_ty(&pf, t);
                let env = env_of(&own);
                let has_extends =
                    !tr.decl().extends.is_empty() || tr.decl().kind == TypeKind::Anonymous;
                match self.supers(&tr).into_iter().next() {
                    Some(s) if has_extends => Q::Val(subst(&s, &env)),
                    _ => Q::Unknown,
                }
            }
            _ if m.tokens.get(j).is_some_and(|t| t.kind == Tok::Str) => {
                Q::Val(Ty::Ext("String".into(), Vec::new(), 0))
            }
            _ if m.is_ident(j) => {
                let name = s.to_string();
                if j >= 2 && m.t(j - 1) == "." {
                    return match self.qual(f, j as u32 - 2) {
                        Q::Val(ty) => self.member_q(&ty, &name),
                        Q::Type(tr) => self.member_q(&Ty::Class(tr, Vec::new(), 0), &name),
                        Q::Pkg(p) => {
                            if let Some(tr) = self.top_type(&p, &name, f) {
                                return Q::Type(tr);
                            }
                            let fq = format!("{p}.{name}");
                            if self.has_package(&fq) {
                                Q::Pkg(fq)
                            } else {
                                Q::Unknown
                            }
                        }
                        Q::Unknown => Q::Unknown,
                    };
                }
                if let Some(t) = self.variable_type(f, j as u32, &name) {
                    return Q::Val(t);
                }
                match self.type_name(f, j as u32, &name) {
                    Some(Named::Type(tr)) => return Q::Type(tr),
                    Some(Named::Param(..)) => return Q::Unknown,
                    None => {}
                }
                if self.has_package(&name) {
                    return Q::Pkg(name);
                }
                Q::Unknown
            }
            _ => Q::Unknown,
        }
    }

    fn member_q(&mut self, ty: &Ty, name: &str) -> Q {
        if let Some(c) = self.field(ty, name) {
            return Q::Val(self.decl_type(&c.f, c.d, &c.env));
        }
        if let Some(Ty::Class(t, _, 0)) = Some(ty.clone()) {
            if let Some(n) = self.member_type(&t, name) {
                return Q::Type(n);
            }
        }
        Q::Unknown
    }

    /// Inside <...> of a type, after extends / implements / throws, a
    /// declaration's type, a cast or Foo.class: a type, not a variable.
    fn type_position(&self, m: &FileModel, i: usize) -> bool {
        let next = m.t(i + 1);
        if m.is_ident(i + 1) || next == "..." || next == "[" && m.t(i + 2) == "]" {
            return true;
        }
        if next == "." && matches!(m.t(i + 2), "class" | "this") {
            return true;
        }
        if next == "<" {
            if let Some((_, e)) = m.parse_type(i) {
                if m.is_ident(e)
                    || matches!(m.t(e), ">" | "," | "..." | "::" | ")" | "(" | "{" | ".")
                {
                    return true;
                }
            }
        }
        // Walk back over type-ish tokens.
        let mut k = i;
        let mut depth = 0i32;
        while k > 0 {
            k -= 1;
            match m.t(k) {
                "<" => {
                    if depth == 0 {
                        return k > 0
                            && (m.is_ident(k - 1) || m.t(k - 1) == "." || m.t(k - 1) == ",");
                    }
                    depth -= 1;
                }
                ">" => depth += 1,
                "extends" | "implements" | "throws" | "permits" | "instanceof" | "new" | "@" => {
                    return true
                }
                "," | "." | "?" | "&" | "super" | "[" | "]" => {}
                _ if m.is_ident(k) => {}
                "(" if depth == 0 => {
                    // (Foo) x: a cast.
                    let ce = m.mt(k);
                    if let Some((_, e)) = m.parse_type(k + 1) {
                        if e == ce {
                            let after = m.tokens.get(ce + 1);
                            return after.is_some_and(|t| {
                                matches!(t.kind, Tok::Ident | Tok::Num | Tok::Str | Tok::Char)
                                    || matches!(m.t(ce + 1), "(" | "!" | "~")
                            }) && !matches!(m.t(ce + 1), "instanceof");
                        }
                    }
                    return false;
                }
                _ => return false,
            }
        }
        false
    }

    /// case CONST inside switch (expr): the selector's enum constant.
    fn case_constant(&mut self, f: &FRef, i: usize, name: &str) -> Option<Cand> {
        let m = f.m.clone();
        let mut p = m.parent[i];
        while p != NONE {
            let pu = p as usize;
            if m.t(pu) == "{" && pu >= 1 && m.t(pu - 1) == ")" {
                let o = m.m(pu - 1);
                if o > 0 && o < pu && m.t(o - 1) == "switch" {
                    return match self.qual(f, pu as u32 - 2) {
                        Q::Val(ty) => self.field(&ty, name),
                        _ => None,
                    };
                }
            }
            p = m.parent[pu];
        }
        None
    }

    fn cands(v: Vec<Cand>) -> Vec<Target> {
        v.into_iter().map(|c| Target::Decl(c.f, c.d)).collect()
    }

    fn type_targets(&mut self, f: &FRef, i: usize) -> Vec<Target> {
        let name = f.m.t(i).to_string();
        match self.type_name(f, i as u32, &name) {
            Some(Named::Type(tr)) => vec![Target::Type(tr.f, tr.t)],
            _ => Vec::new(),
        }
    }

    /// Declarations the identifier at token i refers to, best first.
    pub fn definition(&mut self, f: &FRef, i: usize) -> Vec<Target> {
        let m = f.m.clone();
        if !m.is_ident(i) {
            return Vec::new();
        }
        if let Some(&d) = m.decl_at.get(&(i as u32)) {
            return vec![Target::Decl(f.clone(), d)];
        }
        if let Some(&t) = m.type_at.get(&(i as u32)) {
            return vec![Target::Type(f.clone(), t)];
        }
        if m.package_toks.contains(&(i as u32)) {
            return Vec::new();
        }
        for imp in &m.imports {
            let Some(pos) = imp.path.iter().position(|s| s.1 == i as u32) else {
                continue;
            };
            let segs: Vec<&str> = imp.path.iter().map(|s| s.0.as_str()).collect();
            if imp.is_static && !imp.wildcard && pos == segs.len() - 1 {
                let Some(owner) = self.resolve_fqn(&segs[..pos], f) else {
                    return Vec::new();
                };
                let ty = Ty::Class(owner.clone(), Vec::new(), 0);
                let mut out = Self::cands(self.methods(&ty, segs[pos]));
                if let Some(c) = self.field(&ty, segs[pos]) {
                    out.insert(0, Target::Decl(c.f, c.d));
                }
                if let Some(n) = self.member_type(&owner, segs[pos]) {
                    out.push(Target::Type(n.f, n.t));
                }
                return out;
            }
            return match self.resolve_fqn(&segs[..=pos], f) {
                Some(tr) => vec![Target::Type(tr.f, tr.t)],
                None => Vec::new(),
            };
        }
        let name = m.t(i).to_string();
        let prev = if i > 0 { m.t(i - 1) } else { "" };
        // @Ann(element = ...)
        if m.t(i + 1) == "=" {
            let p = m.parent[i];
            if p != NONE && m.t(p as usize) == "(" && p >= 2 && m.is_ident(p as usize - 1) {
                let mut k = p as usize - 1;
                while k >= 2 && m.t(k - 1) == "." && m.is_ident(k - 2) {
                    k -= 2;
                }
                if k >= 1 && m.t(k - 1) == "@" {
                    let mut out = Vec::new();
                    if let Some(Target::Type(af, at)) =
                        self.definition(f, p as usize - 1).into_iter().next()
                    {
                        let ty = Ty::Class(TRef { f: af, t: at }, Vec::new(), 0);
                        out = Self::cands(self.methods(&ty, &name));
                    }
                    return out;
                }
            }
        }
        if prev == "@" {
            return self.type_targets(f, i);
        }
        // new a.b.Foo<...>(...): the constructor.
        if matches!(m.t(i + 1), "(" | "<") {
            if let Some(st) = self.new_chain_start(&m, i) {
                if let Some((syn, e)) = m.parse_type(st) {
                    if m.t(e) == "(" {
                        let Ty::Class(tr, _, _) = self.resolve_syn(f, &syn, i as u32, false) else {
                            return Vec::new();
                        };
                        // new Foo() { ... }: an anonymous subclass names the type.
                        if m.t(m.mt(e) + 1) == "{" {
                            return vec![Target::Type(tr.f, tr.t)];
                        }
                        let ctors: Vec<Cand> = tr
                            .decl()
                            .members
                            .iter()
                            .filter(|&&d| tr.f.m.decls[d as usize].kind == DKind::Ctor)
                            .map(|&d| Cand {
                                f: tr.f.clone(),
                                d,
                                env: Vec::new(),
                                level: 0,
                            })
                            .collect();
                        if ctors.is_empty() {
                            return vec![Target::Type(tr.f, tr.t)];
                        }
                        let args = self.args_of(&m, e);
                        let n = args.len();
                        let fits = ctors.iter().any(|c| {
                            let (p, va) = self.param_count(c);
                            p == n || va && n + 1 >= p
                        });
                        if !fits && tr.decl().kind == TypeKind::Record {
                            return vec![Target::Type(tr.f, tr.t)];
                        }
                        return Self::cands(self.choose(f, ctors, Some(&args)));
                    }
                }
            }
        }
        if prev == "." || prev == "::" || prev == ">" && m.t(i + 1) == "(" {
            let is_call = m.t(i + 1) == "(" || prev == "::";
            if is_call {
                return Self::cands(self.call_targets(f, i));
            }
            let q = self.qual(f, i as u32 - 2);
            let ty = match q {
                Q::Val(ty) => ty,
                Q::Type(tr) => Ty::Class(tr, Vec::new(), 0),
                Q::Pkg(p) => {
                    return match self.top_type(&p, &name, f) {
                        Some(tr) => vec![Target::Type(tr.f, tr.t)],
                        None => Vec::new(),
                    };
                }
                Q::Unknown => return Vec::new(),
            };
            let type_first = self.type_position(&m, i);
            let nested = match &ty {
                Ty::Class(t, _, 0) => self.member_type(t, &name),
                _ => None,
            };
            if type_first {
                if let Some(n) = nested {
                    return vec![Target::Type(n.f, n.t)];
                }
            }
            if let Some(c) = self.field(&ty, &name) {
                return vec![Target::Decl(c.f, c.d)];
            }
            if let Some(n) = nested {
                return vec![Target::Type(n.f, n.t)];
            }
            return Vec::new();
        }
        if m.t(i + 1) == "(" {
            return Self::cands(self.call_targets(f, i));
        }
        if prev == "@" || self.type_position(&m, i) {
            let t = self.type_targets(f, i);
            if !t.is_empty() {
                return t;
            }
        }
        if let Some(t) = self.variable(f, i as u32, &name) {
            return vec![t];
        }
        let t = self.type_targets(f, i);
        if !t.is_empty() {
            return t;
        }
        if let Some(c) = self.case_constant(f, i, &name) {
            return vec![Target::Decl(c.f, c.d)];
        }
        Vec::new()
    }
}

const PRIMS: &[&str] = &[
    "boolean", "byte", "char", "short", "int", "long", "float", "double",
];

pub enum Arg {
    Prim(&'static str, u32),
    Str,
    Null,
    /// A type outside the workspace, by simple name.
    Named(String, u32),
    Ty(TRef, u32),
    Unknown,
}

fn arg_dims(a: &Arg) -> u32 {
    match a {
        Arg::Prim(_, d) | Arg::Ty(_, d) | Arg::Named(_, d) => *d,
        _ => 0,
    }
}

fn arg_of_ty(t: Ty) -> Arg {
    match t {
        Ty::Class(tr, _, d) => Arg::Ty(tr, d),
        Ty::Ext(n, _, d) => {
            if let Some(p) = PRIMS.iter().find(|p| **p == n) {
                Arg::Prim(p, d)
            } else if n == "String" && d == 0 {
                Arg::Str
            } else {
                Arg::Named(n, d)
            }
        }
        _ => Arg::Unknown,
    }
}

fn unboxed(n: &str) -> &'static str {
    PRIMS.iter().find(|p| boxed(p) == n).copied().unwrap_or("")
}

/// Supertypes of common JDK types, for overload scoring.
fn jdk_supers(n: &str) -> &'static [&'static str] {
    match n {
        "Integer" | "Long" | "Double" | "Float" | "Short" | "Byte" | "BigDecimal"
        | "BigInteger" | "AtomicInteger" | "AtomicLong" | "LazilyParsedNumber" => {
            &["Number", "Comparable", "Serializable", "Object"]
        }
        "Boolean" | "Character" => &["Comparable", "Serializable", "Object"],
        "String" => &["CharSequence", "Comparable", "Serializable", "Object"],
        "StringBuilder" | "StringBuffer" => &["CharSequence", "Appendable", "Object"],
        "ArrayList" | "LinkedList" | "Vector" | "Stack" | "CopyOnWriteArrayList" => {
            &["List", "Collection", "Iterable", "Object"]
        }
        "List" | "Set" | "Queue" | "Deque" => &["Collection", "Iterable", "Object"],
        "HashSet" | "LinkedHashSet" | "TreeSet" | "SortedSet" => {
            &["Set", "Collection", "Iterable", "Object"]
        }
        "ArrayDeque" => &["Deque", "Queue", "Collection", "Iterable", "Object"],
        "Collection" => &["Iterable", "Object"],
        "HashMap" | "LinkedHashMap" | "TreeMap" | "ConcurrentHashMap" | "SortedMap"
        | "IdentityHashMap" | "WeakHashMap" | "EnumMap" => &["Map", "Object"],
        "Class" | "ParameterizedType" | "GenericArrayType" | "WildcardType" | "TypeVariable" => {
            &["Type", "Object"]
        }
        "StringReader" | "BufferedReader" | "InputStreamReader" | "FileReader"
        | "CharArrayReader" => &["Reader", "Readable", "Closeable", "Object"],
        "StringWriter" | "BufferedWriter" | "OutputStreamWriter" | "FileWriter" | "PrintWriter"
        | "CharArrayWriter" => &["Writer", "Appendable", "Closeable", "Object"],
        "ByteArrayInputStream" | "FileInputStream" | "BufferedInputStream" => {
            &["InputStream", "Closeable", "Object"]
        }
        "ByteArrayOutputStream" | "FileOutputStream" | "BufferedOutputStream" | "PrintStream" => {
            &["OutputStream", "Closeable", "Object"]
        }
        "File" => &["Comparable", "Serializable", "Object"],
        "Path" => &["Comparable", "Iterable", "Object"],
        "URL" | "URI" => &["Serializable", "Object"],
        "Date" | "Timestamp" | "Time" => &["Date", "Comparable", "Serializable", "Object"],
        "IOException"
        | "RuntimeException"
        | "IllegalArgumentException"
        | "IllegalStateException"
        | "Exception"
        | "Error" => &["Throwable", "Exception", "Serializable", "Object"],
        _ => &["Object"],
    }
}

fn widening(a: &str, p: &str) -> Option<i32> {
    let order = ["byte", "short", "int", "long", "float", "double"];
    let ia = if a == "char" {
        Some(1)
    } else {
        order.iter().position(|x| *x == a)
    }?;
    let ip = order.iter().position(|x| *x == p)?;
    (ip > ia).then(|| (ip - ia) as i32)
}

fn boxed(p: &str) -> &'static str {
    match p {
        "boolean" => "Boolean",
        "byte" => "Byte",
        "char" => "Character",
        "short" => "Short",
        "int" => "Integer",
        "long" => "Long",
        "float" => "Float",
        "double" => "Double",
        _ => "",
    }
}

const LISTS: &[&str] = &[
    "List",
    "ArrayList",
    "LinkedList",
    "Vector",
    "Stack",
    "AbstractList",
    "CopyOnWriteArrayList",
    "SequencedCollection",
];
const QUEUES: &[&str] = &[
    "Deque",
    "ArrayDeque",
    "Queue",
    "LinkedList",
    "PriorityQueue",
    "Stack",
    "BlockingQueue",
    "LinkedBlockingQueue",
    "ArrayBlockingQueue",
    "Vector",
];
const COLLECTIONS: &[&str] = &[
    "List",
    "ArrayList",
    "LinkedList",
    "Vector",
    "Stack",
    "Collection",
    "Set",
    "HashSet",
    "LinkedHashSet",
    "TreeSet",
    "SortedSet",
    "NavigableSet",
    "Iterable",
    "Queue",
    "Deque",
    "ArrayDeque",
    "PriorityQueue",
    "CopyOnWriteArrayList",
    "AbstractList",
];
const MAPS: &[&str] = &[
    "Map",
    "HashMap",
    "LinkedHashMap",
    "TreeMap",
    "ConcurrentHashMap",
    "ConcurrentMap",
    "SortedMap",
    "NavigableMap",
    "IdentityHashMap",
    "WeakHashMap",
    "EnumMap",
    "AbstractMap",
];

/// Return types of the JDK container methods that carry a type argument
/// (List.get, Map.get, Iterator.next, Optional.get, ...).
fn jdk_return(e: &Ty, method: &str, argc: usize) -> Option<Ty> {
    let Ty::Ext(name, args, 0) = e else {
        return None;
    };
    let a = |i: usize| args.get(i).cloned().filter(|t| !matches!(t, Ty::Unknown));
    let n = name.as_str();
    let ext = |s: &str, v: Vec<Ty>| Some(Ty::Ext(s.to_string(), v, 0));
    if LISTS.contains(&n)
        && (matches!(
            method,
            "get" | "getFirst" | "getLast" | "removeFirst" | "removeLast"
        ) || method == "set" && argc == 2)
    {
        return a(0);
    }
    if QUEUES.contains(&n)
        && (matches!(
            method,
            "peek"
                | "poll"
                | "pop"
                | "element"
                | "peekFirst"
                | "peekLast"
                | "pollFirst"
                | "pollLast"
                | "getFirst"
                | "getLast"
                | "removeFirst"
                | "removeLast"
                | "firstElement"
                | "lastElement"
                | "take"
        ) || method == "remove" && argc == 0)
    {
        return a(0);
    }
    if matches!(n, "TreeSet" | "SortedSet" | "NavigableSet")
        && matches!(
            method,
            "first" | "last" | "floor" | "ceiling" | "higher" | "lower" | "pollFirst" | "pollLast"
        )
    {
        return a(0);
    }
    if matches!(n, "Iterator" | "ListIterator" | "Enumeration")
        && matches!(method, "next" | "previous" | "nextElement")
    {
        return a(0);
    }
    if COLLECTIONS.contains(&n) && matches!(method, "iterator" | "listIterator") {
        return ext("Iterator", vec![a(0)?]);
    }
    if COLLECTIONS.contains(&n) && method == "stream" {
        return ext("Stream", vec![a(0)?]);
    }
    if LISTS.contains(&n) && matches!(method, "subList" | "reversed") {
        return ext(n, vec![a(0)?]);
    }
    if MAPS.contains(&n) {
        return match method {
            "get" | "getOrDefault" | "remove" | "put" | "putIfAbsent" | "computeIfAbsent"
            | "computeIfPresent" | "compute" | "merge" | "replace" => a(1),
            "keySet" | "navigableKeySet" => ext("Set", vec![a(0)?]),
            "values" => ext("Collection", vec![a(1)?]),
            "entrySet" => ext("Set", vec![Ty::Ext("Entry".into(), vec![a(0)?, a(1)?], 0)]),
            "firstKey" | "lastKey" | "floorKey" | "ceilingKey" | "higherKey" | "lowerKey" => a(0),
            "firstEntry" | "lastEntry" | "floorEntry" | "ceilingEntry" => {
                ext("Entry", vec![a(0)?, a(1)?])
            }
            _ => None,
        };
    }
    match (n, method) {
        ("Entry", "getKey") => a(0),
        ("Entry", "getValue" | "setValue") => a(1),
        ("Optional", "get" | "orElse" | "orElseThrow" | "orElseGet") => a(0),
        (
            "ThreadLocal" | "AtomicReference" | "Supplier" | "WeakReference" | "SoftReference"
            | "Reference" | "Future" | "CompletableFuture" | "Provider",
            "get" | "join" | "getNow" | "getAndSet",
        ) => a(0),
        ("Class", "cast") => a(0),
        ("Callable", "call") => a(0),
        ("Function", "apply") => a(1),
        ("BiFunction", "apply") => a(2),
        ("UnaryOperator" | "BinaryOperator", "apply") => a(0),
        ("Stream", "filter" | "sorted" | "distinct" | "limit" | "skip" | "peek") => {
            ext("Stream", vec![a(0)?])
        }
        ("Stream", "findFirst" | "findAny" | "max" | "min") => ext("Optional", vec![a(0)?]),
        (
            "String",
            "trim" | "strip" | "toLowerCase" | "toUpperCase" | "substring" | "replace"
            | "replaceAll" | "intern" | "concat" | "repeat" | "formatted" | "stripLeading"
            | "stripTrailing",
        ) => ext("String", vec![]),
        (
            "StringBuilder" | "StringBuffer",
            "append" | "insert" | "reverse" | "delete" | "deleteCharAt" | "replace",
        ) => ext(n, vec![]),
        (_, "toString") => ext("String", vec![]),
        _ => None,
    }
}

/// Parameter idx of a lambda passed to a JDK container method.
fn jdk_lambda_param(e: &Ty, method: &str, idx: usize) -> Option<Ty> {
    let Ty::Ext(name, args, 0) = e else {
        return None;
    };
    let a = |i: usize| args.get(i).cloned().filter(|t| !matches!(t, Ty::Unknown));
    let n = name.as_str();
    if COLLECTIONS.contains(&n)
        && matches!(method, "forEach" | "removeIf" | "replaceAll" | "sort")
        && idx < 2
    {
        return a(0);
    }
    if MAPS.contains(&n)
        && matches!(
            method,
            "forEach" | "replaceAll" | "computeIfPresent" | "compute"
        )
    {
        return a(idx);
    }
    if MAPS.contains(&n) && method == "computeIfAbsent" && idx == 0 {
        return a(0);
    }
    if matches!(n, "Stream" | "Optional" | "Iterator")
        && matches!(
            method,
            "filter"
                | "map"
                | "forEach"
                | "forEachOrdered"
                | "anyMatch"
                | "allMatch"
                | "noneMatch"
                | "peek"
                | "flatMap"
                | "ifPresent"
                | "mapToInt"
                | "mapToLong"
                | "mapToDouble"
                | "forEachRemaining"
                | "takeWhile"
                | "dropWhile"
                | "sorted"
                | "max"
                | "min"
        )
        && idx < 2
    {
        return a(0);
    }
    None
}
