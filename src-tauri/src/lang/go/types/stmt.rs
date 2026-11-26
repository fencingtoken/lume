//! Function bodies: block scopes, declarations, assignments, range and
//! type switch bindings, labels and closures.

use super::collect::Scopes;
use super::*;
use crate::lang::go::syntax::{
    AssignOp, Block, Decl, FuncType, GenDecl, GenKind, Spec, StmtId, StmtKind,
};

impl Checker {
    /// Type every declaration and body of a file (once).
    pub(crate) fn check_file(&mut self, fid: FileId) {
        if self.infos[fid.0 as usize].checked {
            return;
        }
        self.infos[fid.0 as usize].checked = true;
        let f = self.file(fid);
        for decl in &f.ast.decls {
            match decl {
                Decl::Gen(g) => {
                    for spec in &g.specs {
                        match spec {
                            Spec::Import(s) => {
                                if s.name.is_none() {
                                    let pos = s.path.span.start;
                                    if let Some(&imp) =
                                        f.imports.iter().find(|&&i| self.obj(i).pos == pos)
                                    {
                                        self.record_use(fid, pos, imp);
                                    }
                                }
                            }
                            Spec::Value(vs) => {
                                for n in &vs.names {
                                    if let Some(&o) =
                                        self.infos[fid.0 as usize].defs.get(&n.span.start)
                                    {
                                        self.obj_type(o);
                                    }
                                }
                            }
                            Spec::Type(ts) => {
                                if let Some(&o) =
                                    self.infos[fid.0 as usize].defs.get(&ts.name.span.start)
                                {
                                    self.obj_type(o);
                                    if !ts.alias {
                                        self.named_underlying(o);
                                    }
                                }
                            }
                        }
                    }
                }
                Decl::Func(fd) => {
                    let Some(&o) = self.infos[fid.0 as usize].defs.get(&fd.name.span.start) else {
                        continue;
                    };
                    self.obj_type(o);
                    self.check_func_decl(fid, o, fd);
                }
                Decl::Bad(_) => {}
            }
        }
    }

    fn local(
        &mut self,
        sc: &Scopes,
        kind: ObjKind,
        id: &syntax::Ident,
        ty: TypeId,
        span: (u32, u32),
    ) -> ObjId {
        let pid = self.file(sc.file).pkg;
        let mut o = object(kind, &id.name, Some(pid), Some(sc.file), id.span.start);
        o.ty = Some(ty);
        o.state = 2;
        o.decl_span = span;
        let obj = self.new_obj(o);
        self.record_def(sc.file, id.span.start, obj);
        self.local_scope.insert(obj, sc.decl_span);
        obj
    }

    fn check_func_decl(&mut self, fid: FileId, obj: ObjId, fd: &syntax::FuncDecl) {
        let mut sc = Scopes::new(fid);
        sc.decl_span = (fd.span.start, fd.span.end);
        sc.push();
        for tp in self.func_tparams.get(&obj).cloned().unwrap_or_default() {
            let name = self.obj(tp).name.clone();
            sc.declare(&name, tp);
        }
        if let Some(r) = fd.recv.as_ref().and_then(|r| r.list.first()) {
            let rt = self.resolve_type(&sc, r.ty);
            for n in &r.names {
                let p = self.local(&sc, ObjKind::Param, n, rt, (r.span.start, r.span.end));
                sc.declare(&n.name, p);
            }
        }
        let sig = self.obj_type(obj);
        self.declare_params(&mut sc, &fd.ty, sig);
        if let Some(body) = &fd.body {
            self.func_body(&mut sc, body);
        }
    }

    pub(crate) fn check_func_lit(&mut self, sc: &mut Scopes, ft: &FuncType, body: &Block) {
        let sig = self.resolve_sig(sc, ft, Vec::new());
        sc.push();
        self.declare_params(sc, ft, sig);
        self.func_body(sc, body);
        sc.pop();
    }

    fn declare_params(&mut self, sc: &mut Scopes, ft: &FuncType, sig: TypeId) {
        let Type::Func(s) = self.ty(sig).clone() else {
            return;
        };
        let mut i = 0;
        for field in &ft.params.list {
            for n in &field.names {
                let t = s.params.get(i).copied().unwrap_or(self.u.invalid);
                let p = self.local(sc, ObjKind::Param, n, t, (field.span.start, field.span.end));
                sc.declare(&n.name, p);
                i += 1;
            }
            if field.names.is_empty() {
                i += 1;
            }
        }
        let mut i = 0;
        for field in ft.results.iter().flat_map(|r| r.list.iter()) {
            for n in &field.names {
                let t = s.results.get(i).copied().unwrap_or(self.u.invalid);
                let p = self.local(sc, ObjKind::Param, n, t, (field.span.start, field.span.end));
                sc.declare(&n.name, p);
                i += 1;
            }
            if field.names.is_empty() {
                i += 1;
            }
        }
    }

    fn func_body(&mut self, sc: &mut Scopes, body: &Block) {
        let f = self.file(sc.file);
        let mut labels = HashMap::new();
        self.collect_labels(sc, &f, &body.stmts, &mut labels);
        sc.labels.push(labels);
        // Parameters, results and the body's top level share one scope.
        for &s in &body.stmts {
            self.stmt(sc, &f, s);
        }
        sc.labels.pop();
    }

    fn collect_labels(
        &mut self,
        sc: &Scopes,
        f: &SourceFile,
        stmts: &[StmtId],
        out: &mut HashMap<String, ObjId>,
    ) {
        for &s in stmts {
            self.collect_labels_in(sc, f, s, out, 0);
        }
    }

    fn collect_labels_in(
        &mut self,
        sc: &Scopes,
        f: &SourceFile,
        s: StmtId,
        out: &mut HashMap<String, ObjId>,
        d: u32,
    ) {
        if d > 200 {
            return;
        }
        let d = d + 1;
        match &f.ast.stmt(s).kind {
            StmtKind::Labeled { label, stmt } => {
                let t = self.u.invalid;
                let st = f.ast.stmt(s).span;
                let o = self.local(sc, ObjKind::Label, label, t, (st.start, st.end));
                out.insert(label.name.clone(), o);
                self.collect_labels_in(sc, f, *stmt, out, d);
            }
            StmtKind::Block(b) => self.collect_labels(sc, f, &b.stmts, out),
            StmtKind::If { then, els, .. } => {
                self.collect_labels(sc, f, &then.stmts, out);
                if let Some(e) = els {
                    self.collect_labels_in(sc, f, *e, out, d);
                }
            }
            StmtKind::For { body, .. } | StmtKind::Range { body, .. } => {
                self.collect_labels(sc, f, &body.stmts, out)
            }
            StmtKind::Switch { clauses, .. } | StmtKind::TypeSwitch { clauses, .. } => {
                for c in clauses {
                    self.collect_labels(sc, f, &c.body, out);
                }
            }
            StmtKind::Select { clauses, .. } => {
                for c in clauses {
                    self.collect_labels(sc, f, &c.body, out);
                }
            }
            _ => {}
        }
    }

    fn block(&mut self, sc: &mut Scopes, f: &SourceFile, stmts: &[StmtId]) {
        sc.push();
        for &s in stmts {
            self.stmt(sc, f, s);
        }
        sc.pop();
    }

    fn stmt(&mut self, sc: &mut Scopes, f: &SourceFile, s: StmtId) {
        let fid = sc.file;
        match &f.ast.stmt(s).kind {
            StmtKind::Bad | StmtKind::Empty => {}
            StmtKind::Decl(g) => self.local_decl(sc, f, g),
            StmtKind::Labeled { stmt, .. } => self.stmt(sc, f, *stmt),
            StmtKind::Expr(e) | StmtKind::Go(e) | StmtKind::Defer(e) => {
                self.expr(sc, *e, None);
            }
            StmtKind::Send { chan, value } => {
                let c = self.expr(sc, *chan, None);
                let core = self.core_type(c.ty).unwrap_or(self.u.invalid);
                let h = match *self.ty(core) {
                    Type::Chan(_, el) => Some(el),
                    _ => None,
                };
                self.expr(sc, *value, h);
            }
            StmtKind::IncDec { x, .. } => {
                self.expr(sc, *x, None);
            }
            StmtKind::Assign { lhs, op, rhs, .. } => self.assign(sc, f, s, lhs, *op, rhs),
            StmtKind::Return(xs) => {
                for &x in xs {
                    self.expr(sc, x, None);
                }
            }
            StmtKind::Branch { label: Some(l), .. } => {
                let found = sc.labels.last().and_then(|m| m.get(&l.name)).copied();
                if let Some(o) = found {
                    self.record_use(fid, l.span.start, o);
                }
            }
            StmtKind::Branch { .. } => {}
            StmtKind::Block(b) => self.block(sc, f, &b.stmts),
            StmtKind::If {
                init,
                cond,
                then,
                els,
            } => {
                sc.push();
                if let Some(i) = init {
                    self.stmt(sc, f, *i);
                }
                self.expr(sc, *cond, None);
                self.block(sc, f, &then.stmts);
                if let Some(e) = els {
                    self.stmt(sc, f, *e);
                }
                sc.pop();
            }
            StmtKind::Switch {
                init, tag, clauses, ..
            } => {
                sc.push();
                if let Some(i) = init {
                    self.stmt(sc, f, *i);
                }
                let tt = tag.map(|t| self.expr(sc, t, None).ty);
                for c in clauses {
                    for &x in &c.list {
                        self.expr(sc, x, tt);
                    }
                    self.block(sc, f, &c.body);
                }
                sc.pop();
            }
            StmtKind::TypeSwitch {
                init,
                bind,
                x,
                clauses,
                ..
            } => {
                sc.push();
                if let Some(i) = init {
                    self.stmt(sc, f, *i);
                }
                let xt = self.expr(sc, *x, None).ty;
                let st = f.ast.stmt(s).span;
                if let Some(b) = bind {
                    self.local(sc, ObjKind::Var, b, xt, (st.start, st.end));
                }
                for c in clauses {
                    let mut single = None;
                    for &t in &c.list {
                        let is_nil = f.ast.ident_of(t).is_some_and(|i| i.name == "nil");
                        let ty = if is_nil {
                            let o = self.lookup(sc, "nil");
                            if let (Some(o), Some(id)) = (o, f.ast.ident_of(t)) {
                                self.record_use(fid, id.span.start, o);
                            }
                            None
                        } else {
                            Some(self.resolve_type(sc, t))
                        };
                        single = if c.list.len() == 1 { ty } else { None };
                    }
                    sc.push();
                    if let Some(b) = bind {
                        // Each clause has its own implicit object at the bind position.
                        let pid = f.pkg;
                        let mut o =
                            object(ObjKind::Var, &b.name, Some(pid), Some(fid), b.span.start);
                        o.ty = Some(single.unwrap_or(xt));
                        o.state = 2;
                        o.decl_span = (st.start, st.end);
                        let obj = self.new_obj(o);
                        self.local_scope.insert(obj, sc.decl_span);
                        sc.declare(&b.name, obj);
                    }
                    for &b2 in &c.body {
                        self.stmt(sc, f, b2);
                    }
                    sc.pop();
                }
                sc.pop();
            }
            StmtKind::Select { clauses, .. } => {
                for c in clauses {
                    sc.push();
                    if let Some(comm) = c.comm {
                        self.stmt(sc, f, comm);
                    }
                    for &b in &c.body {
                        self.stmt(sc, f, b);
                    }
                    sc.pop();
                }
            }
            StmtKind::For {
                init,
                cond,
                post,
                body,
            } => {
                sc.push();
                if let Some(i) = init {
                    self.stmt(sc, f, *i);
                }
                if let Some(c) = cond {
                    self.expr(sc, *c, None);
                }
                if let Some(p) = post {
                    self.stmt(sc, f, *p);
                }
                self.block(sc, f, &body.stmts);
                sc.pop();
            }
            StmtKind::Range {
                key,
                value,
                tok,
                x,
                body,
            } => {
                sc.push();
                let xt = self.expr(sc, *x, None).ty;
                let (kt, vt) = self.range_types(xt);
                let st = f.ast.stmt(s).span;
                for (e, t) in [(key, kt), (value, vt)] {
                    let Some(e) = e else { continue };
                    if *tok == Some(AssignOp::Define) {
                        if let Some(id) = f.ast.ident_of(*e) {
                            if id.name != "_" {
                                let o = self.local(
                                    sc,
                                    ObjKind::Var,
                                    id,
                                    t,
                                    (st.start, body.span.start),
                                );
                                sc.declare(&id.name, o);
                            }
                        }
                    } else {
                        self.expr(sc, *e, None);
                    }
                }
                self.block(sc, f, &body.stmts);
                sc.pop();
            }
        }
    }

    fn assign(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        s: StmtId,
        lhs: &[ExprId],
        op: AssignOp,
        rhs: &[ExprId],
    ) {
        let fid = sc.file;
        if op != AssignOp::Define {
            let lts: Vec<TypeId> = lhs.iter().map(|&l| self.expr(sc, l, None).ty).collect();
            if rhs.len() == 1 && lhs.len() > 1 {
                self.expr_multi(sc, rhs[0], lhs.len());
            } else {
                for (i, &r) in rhs.iter().enumerate() {
                    let h = lts.get(i).copied().filter(|&t| t != self.u.invalid);
                    self.expr(sc, r, h);
                }
            }
            return;
        }
        let tys: Vec<TypeId> = if rhs.len() == 1 && lhs.len() > 1 {
            self.expr_multi(sc, rhs[0], lhs.len())
        } else {
            rhs.iter().map(|&r| self.expr(sc, r, None).ty).collect()
        };
        let st = f.ast.stmt(s).span;
        let mut new = Vec::new();
        for (i, &l) in lhs.iter().enumerate() {
            let Some(id) = f.ast.ident_of(l) else {
                self.expr(sc, l, None);
                continue;
            };
            if id.name == "_" {
                continue;
            }
            let existing = sc.stack.last().and_then(|m| m.get(&id.name)).copied();
            if let Some(o) = existing {
                self.record_use(fid, id.span.start, o);
                continue;
            }
            let t = tys.get(i).copied().unwrap_or(self.u.invalid);
            let t = if t == self.u.untyped_nil {
                self.u.invalid
            } else {
                self.default_type(t)
            };
            let o = self.local(sc, ObjKind::Var, id, t, (st.start, st.end));
            new.push((id.name.clone(), o));
        }
        for (n, o) in new {
            sc.declare(&n, o);
        }
    }

    fn local_decl(&mut self, sc: &mut Scopes, f: &SourceFile, g: &GenDecl) {
        let mut prev: Option<(Option<ExprId>, Vec<ExprId>)> = None;
        for spec in &g.specs {
            let span = if g.grouped { spec.span() } else { g.span };
            match spec {
                Spec::Value(vs) => {
                    let is_const = g.kind == GenKind::Const;
                    let (ty, values) = if is_const && vs.values.is_empty() && vs.ty.is_none() {
                        prev.clone().unwrap_or((None, Vec::new()))
                    } else {
                        (vs.ty, vs.values.clone())
                    };
                    if is_const {
                        prev = Some((ty, values.clone()));
                        sc.iota = Some(vs.iota as i128);
                    }
                    let declared = ty.map(|t| self.resolve_type(sc, t));
                    let tys: Vec<TypeId> = if values.len() == 1 && vs.names.len() > 1 {
                        self.expr_multi(sc, values[0], vs.names.len())
                    } else {
                        values
                            .iter()
                            .map(|&v| self.expr(sc, v, declared).ty)
                            .collect()
                    };
                    let mut new = Vec::new();
                    for (i, n) in vs.names.iter().enumerate() {
                        let t = match declared {
                            Some(t) => t,
                            None => {
                                let t = tys.get(i).copied().unwrap_or(self.u.invalid);
                                if is_const {
                                    t
                                } else {
                                    self.default_type(t)
                                }
                            }
                        };
                        let kind = if is_const {
                            ObjKind::Const
                        } else {
                            ObjKind::Var
                        };
                        let o = self.local(sc, kind, n, t, (span.start, span.end));
                        if is_const {
                            if let Some(&v) = values.get(i) {
                                let val = self.const_eval(sc, v);
                                self.obj_mut(o).value = val;
                            }
                        }
                        new.push((n.name.clone(), o));
                    }
                    sc.iota = None;
                    for (n, o) in new {
                        sc.declare(&n, o);
                    }
                }
                Spec::Type(ts) => {
                    let t = self.u.invalid;
                    let o = self.local(sc, ObjKind::TypeName, &ts.name, t, (span.start, span.end));
                    sc.declare(&ts.name.name, o);
                    if ts.alias {
                        self.obj_mut(o).alias = true;
                        let at = self.resolve_type(sc, ts.ty);
                        self.obj_mut(o).ty = Some(at);
                    } else {
                        let nt = self.intern(Type::Named(o, Vec::new()));
                        self.obj_mut(o).ty = Some(nt);
                        self.named.insert(
                            o,
                            NamedInfo {
                                header_done: true,
                                resolving: true,
                                ..NamedInfo::default()
                            },
                        );
                        let rt = self.resolve_type(sc, ts.ty);
                        let u = match self.ty(rt) {
                            Type::Named(..) => self.underlying(rt),
                            _ => rt,
                        };
                        let info = self.named.get_mut(&o).unwrap();
                        info.underlying = Some(u);
                        info.resolving = false;
                    }
                }
                Spec::Import(_) => {}
            }
        }
        let _ = f;
    }

    /// Key and value types of a range clause.
    fn range_types(&mut self, t: TypeId) -> (TypeId, TypeId) {
        let inv = self.u.invalid;
        let int = self.u.int;
        let Some(core) = self.core_type(t) else {
            return (inv, inv);
        };
        match self.ty(core).clone() {
            Type::Basic(b) if b.is_string() => (int, self.u.rune),
            Type::Basic(b) if b.is_integer() => (self.default_type(t), inv),
            Type::Slice(el) | Type::Array(_, el) => (int, el),
            Type::Pointer(p) => {
                let pu = self.underlying(p);
                match self.ty(pu).clone() {
                    Type::Array(_, el) => (int, el),
                    _ => (inv, inv),
                }
            }
            Type::Map(k, v) => (k, v),
            Type::Chan(_, el) => (el, inv),
            Type::Func(sig) => {
                // range over func(yield func(K, V) bool)
                let Some(&y) = sig.params.first() else {
                    return (inv, inv);
                };
                let yu = self.underlying(y);
                match self.ty(yu).clone() {
                    Type::Func(ys) => (
                        ys.params.first().copied().unwrap_or(inv),
                        ys.params.get(1).copied().unwrap_or(inv),
                    ),
                    _ => (inv, inv),
                }
            }
            _ => (inv, inv),
        }
    }
}
