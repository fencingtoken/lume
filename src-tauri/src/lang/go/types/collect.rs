//! Package-level objects, file scopes, name lookup and lazy object types.

use super::*;
use crate::lang::go::syntax::{Decl, ExprKind, FieldList, GenKind, Spec};

/// Lexical environment for resolving names: a file plus block scopes.
#[derive(Clone)]
pub(crate) struct Scopes {
    pub file: FileId,
    pub stack: Vec<HashMap<String, ObjId>>,
    /// Value of iota inside a const spec.
    pub iota: Option<i128>,
    /// Enclosing top-level declaration span (for local objects).
    pub decl_span: (u32, u32),
    /// Labels of the enclosing function bodies (innermost last).
    pub labels: Vec<HashMap<String, ObjId>>,
}

impl Scopes {
    pub fn new(file: FileId) -> Scopes {
        Scopes {
            file,
            stack: Vec::new(),
            iota: None,
            decl_span: (0, 0),
            labels: Vec::new(),
        }
    }
    pub fn push(&mut self) {
        self.stack.push(HashMap::new());
    }
    pub fn pop(&mut self) {
        self.stack.pop();
    }
    pub fn declare(&mut self, name: &str, obj: ObjId) {
        if name == "_" || name.is_empty() {
            return;
        }
        if self.stack.is_empty() {
            self.push();
        }
        self.stack.last_mut().unwrap().insert(name.to_string(), obj);
    }
}

pub(crate) fn is_exported(name: &str) -> bool {
    name.chars().next().is_some_and(char::is_uppercase)
}

/// Last import path element that is not a major version suffix.
pub(crate) fn guess_package_name(path: &str) -> String {
    let mut parts: Vec<&str> = path.split('/').collect();
    if parts.len() > 1 {
        let last = parts[parts.len() - 1];
        if last.len() > 1 && last.starts_with('v') && last[1..].bytes().all(|b| b.is_ascii_digit())
        {
            parts.pop();
        }
    }
    let last = parts.last().copied().unwrap_or("");
    let last = last.strip_prefix("go-").unwrap_or(last);
    let last = last
        .strip_suffix("-go")
        .or_else(|| last.strip_suffix(".go"))
        .unwrap_or(last);
    last.replace(['-', '.'], "_")
}

/// Base type name of a receiver type expression: T, *T, T[P], (*T).
pub(crate) fn recv_base(
    file: &syntax::File,
    mut e: ExprId,
) -> Option<(&syntax::Ident, bool, Vec<ExprId>)> {
    let mut pointer = false;
    loop {
        match &file.expr(e).kind {
            ExprKind::Paren(x) => e = *x,
            ExprKind::Star(x) => {
                pointer = true;
                e = *x;
            }
            ExprKind::Index { x, indices } => {
                let id = file.ident_of(*x)?;
                return Some((id, pointer, indices.clone()));
            }
            ExprKind::Ident(id) => return Some((id, pointer, Vec::new())),
            _ => return None,
        }
    }
}

impl Checker {
    pub(crate) fn collect_package(&mut self, pid: PkgId) {
        let files = self.pkg(pid).files.clone();
        let mut pending_methods: Vec<(ObjId, String)> = Vec::new();
        for fid in files {
            let f = self.file(fid);
            let mut imports = Vec::new();
            let mut dots = Vec::new();
            for (di, decl) in f.ast.decls.iter().enumerate() {
                match decl {
                    Decl::Gen(g) => {
                        for (si, spec) in g.specs.iter().enumerate() {
                            let span = if g.grouped { spec.span() } else { g.span };
                            match spec {
                                Spec::Import(s) => {
                                    let path = s.path_value();
                                    let (name, pos, explicit) = match &s.name {
                                        Some(n) => (n.name.clone(), n.span.start, true),
                                        None => {
                                            (guess_package_name(&path), s.path.span.start, false)
                                        }
                                    };
                                    let mut o =
                                        object(ObjKind::PkgName, &name, Some(pid), Some(fid), pos);
                                    o.origin = Origin::Import {
                                        decl: di as u32,
                                        spec: si as u32,
                                    };
                                    o.alias = explicit;
                                    o.decl_span = (s.span.start, s.span.end);
                                    let id = self.new_obj(o);
                                    if explicit {
                                        self.record_def(fid, pos, id);
                                    }
                                    if name == "." {
                                        dots.push(id);
                                    }
                                    imports.push(id);
                                }
                                Spec::Value(vs) => {
                                    let kind = if g.kind == GenKind::Const {
                                        ObjKind::Const
                                    } else {
                                        ObjKind::Var
                                    };
                                    for (ni, n) in vs.names.iter().enumerate() {
                                        let mut o = object(
                                            kind,
                                            &n.name,
                                            Some(pid),
                                            Some(fid),
                                            n.span.start,
                                        );
                                        o.origin = Origin::Spec {
                                            decl: di as u32,
                                            spec: si as u32,
                                            name: ni as u32,
                                        };
                                        o.decl_span = (span.start, span.end);
                                        o.doc = vs.doc.or(g.doc).or(vs.comment);
                                        let id = self.new_obj(o);
                                        self.record_def(fid, n.span.start, id);
                                        self.declare_pkg(pid, &n.name, id);
                                    }
                                }
                                Spec::Type(ts) => {
                                    let n = &ts.name;
                                    let mut o = object(
                                        ObjKind::TypeName,
                                        &n.name,
                                        Some(pid),
                                        Some(fid),
                                        n.span.start,
                                    );
                                    o.origin = Origin::Spec {
                                        decl: di as u32,
                                        spec: si as u32,
                                        name: 0,
                                    };
                                    o.alias = ts.alias;
                                    o.decl_span = (span.start, span.end);
                                    o.doc = ts.doc.or(g.doc).or(ts.comment);
                                    let id = self.new_obj(o);
                                    if !ts.alias {
                                        let t = self.intern(Type::Named(id, Vec::new()));
                                        self.obj_mut(id).ty = Some(t);
                                    }
                                    self.record_def(fid, n.span.start, id);
                                    self.declare_pkg(pid, &n.name, id);
                                }
                            }
                        }
                    }
                    Decl::Func(fd) => {
                        let n = &fd.name;
                        let mut o =
                            object(ObjKind::Func, &n.name, Some(pid), Some(fid), n.span.start);
                        o.origin = Origin::Func { decl: di as u32 };
                        o.decl_span = (fd.span.start, fd.span.end);
                        o.doc = fd.doc;
                        let base = fd
                            .recv
                            .as_ref()
                            .and_then(|r| r.list.first())
                            .and_then(|r| recv_base(&f.ast, r.ty));
                        let is_method = fd.recv.is_some();
                        if let Some((b, pointer, _)) = &base {
                            o.recv = Some(Recv {
                                base: None,
                                pointer: *pointer,
                            });
                            pending_methods.push((ObjId(self.objs.len() as u32), b.name.clone()));
                        } else if is_method {
                            o.recv = Some(Recv {
                                base: None,
                                pointer: false,
                            });
                        }
                        let id = self.new_obj(o);
                        self.record_def(fid, n.span.start, id);
                        if !is_method && n.name != "init" {
                            self.declare_pkg(pid, &n.name, id);
                        }
                    }
                    Decl::Bad(_) => {}
                }
            }
            drop(f);
            if let Some(f) = Arc::get_mut(&mut self.files[fid.0 as usize]) {
                f.imports = imports;
                f.dot_imports = dots;
            }
        }
        for (m, base) in pending_methods {
            let Some(&tn) = self.pkg(pid).scope.get(&base) else {
                continue;
            };
            let tn = self.alias_base(tn);
            if let Some(r) = self.obj_mut(m).recv.as_mut() {
                r.base = Some(tn);
            }
            self.pkgs[pid.0 as usize]
                .methods
                .entry(tn)
                .or_default()
                .push(m);
        }
    }

    fn declare_pkg(&mut self, pid: PkgId, name: &str, id: ObjId) {
        if name == "_" || name.is_empty() {
            return;
        }
        // First declaration wins (the target file is collected first).
        self.pkgs[pid.0 as usize]
            .scope
            .entry(name.to_string())
            .or_insert(id);
    }

    /// Methods may be declared on an alias of a local defined type.
    fn alias_base(&mut self, tn: ObjId) -> ObjId {
        if !self.obj(tn).alias {
            return tn;
        }
        let t = self.obj_type(tn);
        match self.ty(t) {
            Type::Named(o, _) => *o,
            Type::Pointer(p) => match self.ty(*p) {
                Type::Named(o, _) => *o,
                _ => tn,
            },
            _ => tn,
        }
    }

    /// Import names of a file, with real package names for unaliased imports.
    pub(crate) fn file_scope(&mut self, fid: FileId) -> HashMap<String, ObjId> {
        if let Some(s) = self.file_scopes.get(&fid) {
            return s.clone();
        }
        let f = self.file(fid);
        let mut scope = HashMap::new();
        for &imp in &f.imports {
            let o = self.obj(imp).clone();
            let Origin::Import { decl, spec } = o.origin else {
                continue;
            };
            let Some(Spec::Import(s)) = (match &f.ast.decls[decl as usize] {
                Decl::Gen(g) => g.specs.get(spec as usize),
                _ => None,
            }) else {
                continue;
            };
            let mut name = o.name.clone();
            if !o.alias {
                let path = s.path_value();
                if let Some((_, _, Some(real))) = self.resolve_import_dir(fid, &path) {
                    name = real;
                    self.obj_mut(imp).name = name.clone();
                }
            }
            if name != "_" && name != "." {
                scope.entry(name).or_insert(imp);
            }
        }
        self.file_scopes.insert(fid, scope.clone());
        scope
    }

    /// Target package of an import name object.
    pub(crate) fn import_target(&mut self, imp: ObjId) -> Option<PkgId> {
        if let Some(t) = self.import_targets.get(&imp) {
            if t.is_none_or(|p| !self.pkg(p).dead) {
                return *t;
            }
        }
        let o = self.obj(imp).clone();
        let fid = o.file?;
        let f = self.file(fid);
        let Origin::Import { decl, spec } = o.origin else {
            return None;
        };
        let path = match &f.ast.decls[decl as usize] {
            Decl::Gen(g) => match g.specs.get(spec as usize) {
                Some(Spec::Import(s)) => s.path_value(),
                _ => return None,
            },
            _ => return None,
        };
        let t = self.import_package(fid, &path);
        self.import_targets.insert(imp, t);
        if let Some(p) = t {
            if !o.alias {
                let name = self.pkg(p).name.clone();
                self.obj_mut(imp).name = name;
            }
        }
        t
    }

    /// Resolve a name: block scopes, package, imports, dot imports, universe.
    pub(crate) fn lookup(&mut self, sc: &Scopes, name: &str) -> Option<ObjId> {
        for s in sc.stack.iter().rev() {
            if let Some(&o) = s.get(name) {
                return Some(o);
            }
        }
        let pid = self.file(sc.file).pkg;
        if self.pkg(pid).path == "builtin" {
            // builtin.go redeclares the predeclared names for documentation.
            if let Some(&o) = self.universe.get(name) {
                return Some(o);
            }
        }
        if let Some(&o) = self.pkg(pid).scope.get(name) {
            return Some(o);
        }
        let fs = self.file_scope(sc.file);
        if let Some(&o) = fs.get(name) {
            return Some(o);
        }
        if is_exported(name) {
            let dots = self.file(sc.file).dot_imports.clone();
            for d in dots {
                if let Some(p) = self.import_target(d) {
                    if let Some(&o) = self.pkg(p).scope.get(name) {
                        return Some(o);
                    }
                }
            }
        }
        self.universe.get(name).copied()
    }

    /// Exported (or same-package) member of an imported package.
    pub(crate) fn pkg_member(&mut self, pid: PkgId, name: &str) -> Option<ObjId> {
        self.pkg(pid).scope.get(name).copied()
    }

    /// Spec of a package-level object.
    pub(crate) fn spec_of<'f>(&self, f: &'f SourceFile, decl: u32) -> Option<&'f syntax::GenDecl> {
        match f.ast.decls.get(decl as usize)? {
            Decl::Gen(g) => Some(g),
            _ => None,
        }
    }

    /// Type of an object, computed on first use.
    pub(crate) fn obj_type(&mut self, id: ObjId) -> TypeId {
        let o = &self.objs[id.0 as usize];
        if let Some(t) = o.ty {
            if o.state == 2 || o.kind == ObjKind::TypeName || o.origin == Origin::Fixed {
                return t;
            }
        }
        if o.origin == Origin::Fixed {
            return o.ty.unwrap_or(self.u.invalid);
        }
        if o.state == 1 {
            return self.u.invalid;
        }
        if self.type_depth > 150 {
            // Long initializer chains (var a = b; var b = c; ...): stay off the stack limit.
            return self.u.invalid;
        }
        self.obj_mut(id).state = 1;
        self.type_depth += 1;
        let t = self.compute_obj_type(id);
        self.type_depth -= 1;
        let o = self.obj_mut(id);
        o.ty = Some(t);
        o.state = 2;
        t
    }

    fn compute_obj_type(&mut self, id: ObjId) -> TypeId {
        let o = self.obj(id).clone();
        let Some(fid) = o.file else {
            return self.u.invalid;
        };
        let f = self.file(fid);
        let sc = Scopes::new(fid);
        match o.origin {
            Origin::Func { decl } => {
                let Some(Decl::Func(fd)) = f.ast.decls.get(decl as usize) else {
                    return self.u.invalid;
                };
                self.func_decl_sig(id, &f, fd)
            }
            Origin::Spec { decl, spec, name } => {
                let Some(g) = self.spec_of(&f, decl) else {
                    return self.u.invalid;
                };
                match g.specs.get(spec as usize) {
                    Some(Spec::Type(ts)) => {
                        if ts.alias {
                            self.resolve_type(&sc, ts.ty)
                        } else {
                            self.intern(Type::Named(id, Vec::new()))
                        }
                    }
                    Some(Spec::Value(_)) => {
                        self.value_spec_type(id, &f, g, spec as usize, name as usize)
                    }
                    _ => self.u.invalid,
                }
            }
            _ => self.u.invalid,
        }
    }

    fn value_spec_type(
        &mut self,
        id: ObjId,
        f: &SourceFile,
        g: &syntax::GenDecl,
        si: usize,
        ni: usize,
    ) -> TypeId {
        let is_const = g.kind == GenKind::Const;
        let Some(Spec::Value(own)) = g.specs.get(si) else {
            return self.u.invalid;
        };
        let mut src = si;
        if is_const {
            while src > 0 {
                match &g.specs[src] {
                    Spec::Value(v) if v.values.is_empty() && v.ty.is_none() => src -= 1,
                    _ => break,
                }
            }
        }
        let Some(Spec::Value(vs)) = g.specs.get(src) else {
            return self.u.invalid;
        };
        let fid = self.obj(id).file.unwrap();
        let mut sc = Scopes::new(fid);
        sc.decl_span = (g.span.start, g.span.end);
        if is_const {
            sc.iota = Some(own.iota as i128);
        }
        let declared = vs.ty.map(|t| self.resolve_type(&sc, t));
        let _ = f;
        let value = if vs.values.len() == 1 && vs.names.len() > 1 {
            let tys = self.expr_multi(&mut sc, vs.values[0], vs.names.len());
            tys.get(ni).copied()
        } else {
            vs.values.get(ni).map(|&v| {
                let op = self.expr(&mut sc, v, declared);
                if is_const {
                    if let Some(val) = self.const_eval(&mut sc, v) {
                        self.obj_mut(id).value = Some(val);
                    }
                }
                op.ty
            })
        };
        match (declared, value) {
            (Some(t), _) => t,
            (None, Some(t)) if is_const => t,
            (None, Some(t)) => self.default_type(t),
            _ => self.u.invalid,
        }
    }

    /// Resolve a type expression (recording uses of the names in it).
    pub(crate) fn resolve_type(&mut self, sc: &Scopes, e: ExprId) -> TypeId {
        let fid = sc.file;
        if let Some(&t) = self.infos[fid.0 as usize].types.get(&e) {
            return t;
        }
        let f = self.file(fid);
        let inv = self.u.invalid;
        let t = match &f.ast.expr(e).kind {
            ExprKind::Ident(id) => match self.lookup(sc, &id.name) {
                Some(o) => {
                    self.record_use(fid, id.span.start, o);
                    if self.obj(o).kind == ObjKind::TypeName {
                        self.type_of_type_name(o)
                    } else {
                        inv
                    }
                }
                None => inv,
            },
            ExprKind::Selector { x, sel } => match self.qualified(sc, *x, sel) {
                Some(m) if self.obj(m).kind == ObjKind::TypeName => self.type_of_type_name(m),
                _ => inv,
            },
            ExprKind::Paren(x) => self.resolve_type(sc, *x),
            ExprKind::Star(x) => {
                let b = self.resolve_type(sc, *x);
                self.intern(Type::Pointer(b))
            }
            ExprKind::Ellipsis(Some(x)) => {
                let b = self.resolve_type(sc, *x);
                self.intern(Type::Slice(b))
            }
            ExprKind::ArrayType { len, elem } => {
                let el = self.resolve_type(sc, *elem);
                match len {
                    None => self.intern(Type::Slice(el)),
                    Some(l) => {
                        let n = match &f.ast.expr(*l).kind {
                            ExprKind::Ellipsis(None) => None,
                            _ => {
                                let mut s2 = sc.clone();
                                match self.const_eval(&mut s2, *l) {
                                    Some(ConstVal::Int(n)) => Some(n as i64),
                                    _ => None,
                                }
                            }
                        };
                        self.intern(Type::Array(n, el))
                    }
                }
            }
            ExprKind::MapType { key, value } => {
                let k = self.resolve_type(sc, *key);
                let v = self.resolve_type(sc, *value);
                self.intern(Type::Map(k, v))
            }
            ExprKind::ChanType { dir, value } => {
                let v = self.resolve_type(sc, *value);
                self.intern(Type::Chan((*dir).into(), v))
            }
            ExprKind::FuncType(ft) => self.resolve_sig(sc, ft, Vec::new()),
            ExprKind::StructType(fl) => self.resolve_struct(sc, fl),
            ExprKind::InterfaceType(fl) => self.resolve_iface(sc, fl),
            ExprKind::Index { x, indices } => {
                let base = self.resolve_type(sc, *x);
                match self.ty(base).clone() {
                    Type::Named(o, args) if args.is_empty() => {
                        let args: Vec<TypeId> =
                            indices.iter().map(|&i| self.resolve_type(sc, i)).collect();
                        self.intern(Type::Named(o, args))
                    }
                    _ => base,
                }
            }
            ExprKind::Binary {
                op: syntax::BinaryOp::Or,
                ..
            }
            | ExprKind::Unary {
                op: syntax::UnaryOp::Tilde,
                ..
            } => self.resolve_constraint(sc, e),
            _ => inv,
        };
        self.record_type(fid, e, t);
        t
    }

    /// Type named by a type name; declared aliases keep their name for display.
    pub(crate) fn type_of_type_name(&mut self, o: ObjId) -> TypeId {
        let t = self.obj_type(o);
        let ob = self.obj(o);
        if ob.alias && ob.pkg.is_some() && t != self.u.invalid {
            return self.intern(Type::Alias(o, t));
        }
        t
    }

    /// pkg.Name where pkg is an import: records both uses.
    pub(crate) fn qualified(
        &mut self,
        sc: &Scopes,
        x: ExprId,
        sel: &syntax::Ident,
    ) -> Option<ObjId> {
        let f = self.file(sc.file);
        let xid = f.ast.ident_of(x)?;
        let o = self.lookup(sc, &xid.name)?;
        if self.obj(o).kind != ObjKind::PkgName {
            return None;
        }
        self.record_use(sc.file, xid.span.start, o);
        let p = self.import_target(o)?;
        let m = self.pkg_member(p, &sel.name)?;
        self.record_use(sc.file, sel.span.start, m);
        Some(m)
    }

    fn resolve_struct(&mut self, sc: &Scopes, fl: &FieldList) -> TypeId {
        let fid = sc.file;
        let f = self.file(fid);
        let pid = f.pkg;
        let mut fields = Vec::new();
        for field in &fl.list {
            let t = self.resolve_type(sc, field.ty);
            if field.names.is_empty() {
                let Some(id) = embedded_ident(&f.ast, field.ty) else {
                    continue;
                };
                let mut o = object(
                    ObjKind::Field,
                    &id.name,
                    Some(pid),
                    Some(fid),
                    id.span.start,
                );
                o.ty = Some(t);
                o.state = 2;
                o.embedded = true;
                o.tag = field.tag.as_ref().map(|t| t.raw.clone());
                o.decl_span = (field.span.start, field.span.end);
                o.doc = field.doc.or(field.comment);
                let obj = self.new_obj(o);
                self.record_def(fid, id.span.start, obj);
                fields.push(Field {
                    name: id.name.clone(),
                    obj,
                    ty: t,
                    embedded: true,
                });
            }
            for n in &field.names {
                let mut o = object(ObjKind::Field, &n.name, Some(pid), Some(fid), n.span.start);
                o.ty = Some(t);
                o.state = 2;
                o.tag = field.tag.as_ref().map(|t| t.raw.clone());
                o.decl_span = (field.span.start, field.span.end);
                o.doc = field.doc.or(field.comment);
                let obj = self.new_obj(o);
                self.record_def(fid, n.span.start, obj);
                fields.push(Field {
                    name: n.name.clone(),
                    obj,
                    ty: t,
                    embedded: false,
                });
            }
        }
        self.intern(Type::Struct(fields))
    }

    fn resolve_iface(&mut self, sc: &Scopes, fl: &FieldList) -> TypeId {
        let fid = sc.file;
        let f = self.file(fid);
        let pid = f.pkg;
        let mut it = Iface::default();
        for field in &fl.list {
            if let (Some(n), ExprKind::FuncType(ft)) =
                (field.names.first(), &f.ast.expr(field.ty).kind)
            {
                let sig = self.resolve_sig(sc, ft, Vec::new());
                let mut o = object(ObjKind::Func, &n.name, Some(pid), Some(fid), n.span.start);
                o.ty = Some(sig);
                o.state = 2;
                o.decl_span = (field.span.start, field.span.end);
                o.doc = field.doc.or(field.comment);
                let obj = self.new_obj(o);
                self.record_def(fid, n.span.start, obj);
                self.iface_methods.insert(obj);
                it.methods.push(IMethod {
                    name: n.name.clone(),
                    obj,
                    ty: sig,
                });
                continue;
            }
            match &f.ast.expr(field.ty).kind {
                ExprKind::Binary {
                    op: syntax::BinaryOp::Or,
                    ..
                }
                | ExprKind::Unary {
                    op: syntax::UnaryOp::Tilde,
                    ..
                } => {
                    let terms = self.union_terms(sc, field.ty);
                    it.unions.push(terms);
                }
                _ => {
                    let t = self.resolve_type(sc, field.ty);
                    let u = self.underlying(t);
                    if matches!(self.ty(u), Type::Interface(_)) {
                        it.embeds.push(t);
                    } else {
                        it.unions.push(vec![Term {
                            tilde: false,
                            ty: t,
                        }]);
                    }
                }
            }
        }
        let objs: Vec<ObjId> = it.methods.iter().map(|m| m.obj).collect();
        let t = self.intern(Type::Interface(it));
        for o in objs {
            self.iface_of_method.entry(o).or_insert(t);
        }
        t
    }

    fn union_terms(&mut self, sc: &Scopes, e: ExprId) -> Vec<Term> {
        let f = self.file(sc.file);
        match &f.ast.expr(e).kind {
            ExprKind::Binary {
                op: syntax::BinaryOp::Or,
                x,
                y,
                ..
            } => {
                let mut v = self.union_terms(sc, *x);
                v.extend(self.union_terms(sc, *y));
                v
            }
            ExprKind::Unary {
                op: syntax::UnaryOp::Tilde,
                x,
            } => {
                vec![Term {
                    tilde: true,
                    ty: self.resolve_type(sc, *x),
                }]
            }
            ExprKind::Paren(x) => self.union_terms(sc, *x),
            _ => vec![Term {
                tilde: false,
                ty: self.resolve_type(sc, e),
            }],
        }
    }

    /// Constraint position: an interface, or an implicit interface{ terms }.
    pub(crate) fn resolve_constraint(&mut self, sc: &Scopes, e: ExprId) -> TypeId {
        let f = self.file(sc.file);
        match &f.ast.expr(e).kind {
            ExprKind::Binary {
                op: syntax::BinaryOp::Or,
                ..
            }
            | ExprKind::Unary {
                op: syntax::UnaryOp::Tilde,
                ..
            } => {
                let terms = self.union_terms(sc, e);
                self.intern(Type::Interface(Iface {
                    unions: vec![terms],
                    ..Iface::default()
                }))
            }
            _ => {
                let t = self.resolve_type(sc, e);
                let u = self.underlying(t);
                if matches!(self.ty(u), Type::Interface(_)) || u == self.u.invalid {
                    t
                } else {
                    self.intern(Type::Interface(Iface {
                        unions: vec![vec![Term {
                            tilde: false,
                            ty: t,
                        }]],
                        ..Iface::default()
                    }))
                }
            }
        }
    }

    pub(crate) fn resolve_sig(
        &mut self,
        sc: &Scopes,
        ft: &syntax::FuncType,
        tparams: Vec<ObjId>,
    ) -> TypeId {
        let f = self.file(sc.file);
        let mut sig = Sig {
            params: vec![],
            pnames: vec![],
            results: vec![],
            rnames: vec![],
            variadic: false,
            tparams,
        };
        for field in &ft.params.list {
            let t = match &f.ast.expr(field.ty).kind {
                ExprKind::Ellipsis(Some(x)) => {
                    sig.variadic = true;
                    let el = self.resolve_type(sc, *x);
                    self.intern(Type::Slice(el))
                }
                _ => self.resolve_type(sc, field.ty),
            };
            if field.names.is_empty() {
                sig.params.push(t);
                sig.pnames.push(String::new());
            }
            for n in &field.names {
                sig.params.push(t);
                sig.pnames.push(n.name.clone());
            }
        }
        if let Some(res) = &ft.results {
            for field in &res.list {
                let t = self.resolve_type(sc, field.ty);
                if field.names.is_empty() {
                    sig.results.push(t);
                    sig.rnames.push(String::new());
                }
                for n in &field.names {
                    sig.results.push(t);
                    sig.rnames.push(n.name.clone());
                }
            }
        }
        self.intern(Type::Func(sig))
    }

    /// Declare type parameters in the innermost scope; constraints follow.
    pub(crate) fn declare_tparams(&mut self, sc: &mut Scopes, fl: &FieldList) -> Vec<ObjId> {
        let fid = sc.file;
        let pid = self.file(fid).pkg;
        let mut out = Vec::new();
        let mut groups = Vec::new();
        for field in &fl.list {
            let mut objs = Vec::new();
            for n in &field.names {
                let mut o = object(
                    ObjKind::TypeName,
                    &n.name,
                    Some(pid),
                    Some(fid),
                    n.span.start,
                );
                o.state = 2;
                o.decl_span = (field.span.start, field.span.end);
                let id = self.new_obj(o);
                let t = self.intern(Type::TypeParam(id));
                self.obj_mut(id).ty = Some(t);
                self.record_def(fid, n.span.start, id);
                sc.declare(&n.name, id);
                objs.push(id);
                out.push(id);
            }
            groups.push((objs, field.ty));
        }
        for (objs, cexpr) in groups {
            let c = self.resolve_constraint(sc, cexpr);
            for o in objs {
                self.constraints.insert(o, c);
            }
        }
        out
    }

    /// Signature of a top-level func or method, declaring its type params.
    fn func_decl_sig(&mut self, id: ObjId, f: &SourceFile, fd: &syntax::FuncDecl) -> TypeId {
        let fid = self.obj(id).file.unwrap();
        let mut sc = Scopes::new(fid);
        sc.push();
        let mut tps = Vec::new();
        if let Some(r) = fd.recv.as_ref().and_then(|r| r.list.first()) {
            if let Some((_, _, idx)) = recv_base(&f.ast, r.ty) {
                let base = self.obj(id).recv.and_then(|r| r.base);
                let base_tps = base.map(|b| self.named_tparams(b)).unwrap_or_default();
                let pid = f.pkg;
                for (i, &ix) in idx.iter().enumerate() {
                    let Some(n) = f.ast.ident_of(ix) else {
                        continue;
                    };
                    let mut o = object(
                        ObjKind::TypeName,
                        &n.name,
                        Some(pid),
                        Some(fid),
                        n.span.start,
                    );
                    o.state = 2;
                    o.decl_span = (n.span.start, n.span.end);
                    let tp = self.new_obj(o);
                    let t = self.intern(Type::TypeParam(tp));
                    self.obj_mut(tp).ty = Some(t);
                    self.record_def(fid, n.span.start, tp);
                    sc.declare(&n.name, tp);
                    tps.push((tp, base_tps.get(i).copied()));
                }
                let map: HashMap<ObjId, TypeId> = tps
                    .iter()
                    .filter_map(|(tp, b)| b.map(|b| (b, self.obj(*tp).ty.unwrap())))
                    .collect();
                for (tp, b) in &tps {
                    if let Some(c) = b.and_then(|b| self.constraints.get(&b).copied()) {
                        let c = self.subst(c, &map);
                        self.constraints.insert(*tp, c);
                    }
                }
            }
        }
        let mut all: Vec<ObjId> = tps.iter().map(|t| t.0).collect();
        let own = match &fd.ty.type_params {
            Some(fl) => self.declare_tparams(&mut sc, fl),
            None => Vec::new(),
        };
        all.extend(own.iter().copied());
        self.func_tparams.insert(id, all);
        self.resolve_sig(&sc, &fd.ty, own)
    }

    /// Type parameters of a generic named type (declared on first use).
    pub(crate) fn named_tparams(&mut self, obj: ObjId) -> Vec<ObjId> {
        self.ensure_named(obj);
        self.named
            .get(&obj)
            .map(|n| n.tparams.clone())
            .unwrap_or_default()
    }

    fn ensure_named(&mut self, obj: ObjId) {
        if self.named.get(&obj).is_some_and(|n| n.header_done) {
            return;
        }
        self.named.entry(obj).or_default().header_done = true;
        let o = self.obj(obj).clone();
        let (Some(fid), Origin::Spec { decl, spec, .. }) = (o.file, o.origin) else {
            return;
        };
        let f = self.file(fid);
        let Some(g) = self.spec_of(&f, decl) else {
            return;
        };
        let Some(Spec::Type(ts)) = g.specs.get(spec as usize) else {
            return;
        };
        if let Some(fl) = &ts.type_params {
            let mut sc = Scopes::new(fid);
            sc.push();
            let tps = self.declare_tparams(&mut sc, fl);
            self.named.entry(obj).or_default().tparams = tps;
        }
    }

    /// Underlying type of a declared named type (generic form).
    pub(crate) fn named_underlying(&mut self, obj: ObjId) -> TypeId {
        self.ensure_named(obj);
        let info = self.named.get(&obj).unwrap();
        if let Some(u) = info.underlying {
            return u;
        }
        if info.resolving {
            return self.u.invalid;
        }
        let tps = info.tparams.clone();
        self.named.get_mut(&obj).unwrap().resolving = true;
        let o = self.obj(obj).clone();
        let mut u = self.u.invalid;
        if let (Some(fid), Origin::Spec { decl, spec, .. }) = (o.file, o.origin) {
            let f = self.file(fid);
            if let Some(Spec::Type(ts)) = self
                .spec_of(&f, decl)
                .and_then(|g| g.specs.get(spec as usize))
            {
                let mut sc = Scopes::new(fid);
                sc.push();
                for tp in &tps {
                    let name = self.obj(*tp).name.clone();
                    sc.declare(&name, *tp);
                }
                let t = self.resolve_type(&sc, ts.ty);
                u = self.underlying(t);
            }
        }
        if let Type::Interface(it) = self.ty(u).clone() {
            for m in it.methods {
                self.iface_owner.entry(m.obj).or_insert(obj);
            }
        }
        let info = self.named.get_mut(&obj).unwrap();
        info.underlying = Some(u);
        info.resolving = false;
        u
    }

    /// Underlying type: instances substitute their type arguments.
    pub(crate) fn underlying(&mut self, t: TypeId) -> TypeId {
        let Type::Named(o, args) = self.ty(t).clone() else {
            return t;
        };
        let base = self.named_underlying(o);
        if args.is_empty() {
            return base;
        }
        if let Some(&u) = self.inst_under.get(&t) {
            return u;
        }
        let tps = self.named_tparams(o);
        let map: HashMap<ObjId, TypeId> = tps.iter().copied().zip(args.iter().copied()).collect();
        let u = self.subst(base, &map);
        self.inst_under.insert(t, u);
        u
    }
}

/// Name of an embedded field: T, *T, pkg.T, T[A].
pub(crate) fn embedded_ident(file: &syntax::File, mut e: ExprId) -> Option<&syntax::Ident> {
    loop {
        match &file.expr(e).kind {
            ExprKind::Ident(id) => return Some(id),
            ExprKind::Star(x) | ExprKind::Paren(x) => e = *x,
            ExprKind::Selector { sel, .. } => return Some(sel),
            ExprKind::Index { x, .. } => e = *x,
            _ => return None,
        }
    }
}
