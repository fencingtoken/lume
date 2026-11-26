//! Expression typing: identifiers, selectors, calls (with generic
//! inference), indexing, literals, conversions and builtins.

use super::collect::Scopes;
use super::lookup::SelKind;
use super::*;
use crate::lang::go::syntax::{BinaryOp, ExprKind, LitKind, UnaryOp};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Invalid,
    NoValue,
    Value,
    Type,
    Pkg,
    Builtin(Builtin),
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Operand {
    pub mode: Mode,
    pub ty: TypeId,
    pub obj: Option<ObjId>,
}

impl Checker {
    fn op(&self, mode: Mode, ty: TypeId) -> Operand {
        Operand {
            mode,
            ty,
            obj: None,
        }
    }

    pub(crate) fn invalid_op(&self) -> Operand {
        Operand {
            mode: Mode::Invalid,
            ty: self.u.invalid,
            obj: None,
        }
    }

    fn value(&self, ty: TypeId) -> Operand {
        self.op(Mode::Value, ty)
    }

    /// Operand for a resolved object.
    fn obj_operand(&mut self, sc: &Scopes, o: ObjId) -> Operand {
        let kind = self.obj(o).kind;
        let mut op = match kind {
            ObjKind::TypeName => {
                let t = self.obj_type(o);
                self.op(Mode::Type, t)
            }
            ObjKind::PkgName => self.op(Mode::Pkg, self.u.invalid),
            ObjKind::Builtin => {
                let b = self.obj(o).builtin.unwrap_or(Builtin::Panic);
                self.op(Mode::Builtin(b), self.u.invalid)
            }
            ObjKind::Label => self.invalid_op(),
            _ => {
                let t = self.obj_type(o);
                self.value(t)
            }
        };
        if kind == ObjKind::Const
            && self.obj(o).name == "iota"
            && self.obj(o).pkg.is_none()
            && sc.iota.is_none()
        {
            op.ty = self.u.untyped_int;
        }
        op.obj = Some(o);
        op
    }

    /// Type an expression; hint is the expected type (elided composite
    /// literal types, untyped constant context).
    pub(crate) fn expr(&mut self, sc: &mut Scopes, e: ExprId, hint: Option<TypeId>) -> Operand {
        let fid = sc.file;
        let f = self.file(fid);
        if let ExprKind::FuncLit { .. } = f.ast.expr(e).kind {
            if let Some(&t) = self.infos[fid.0 as usize].types.get(&e) {
                return self.value(t);
            }
        }
        let op = self.expr_inner(sc, &f, e, hint);
        if matches!(op.mode, Mode::Value | Mode::Type) {
            self.record_type(fid, e, op.ty);
        }
        op
    }

    fn expr_inner(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        e: ExprId,
        hint: Option<TypeId>,
    ) -> Operand {
        let fid = sc.file;
        match &f.ast.expr(e).kind {
            ExprKind::Bad => self.invalid_op(),
            ExprKind::Ident(id) => {
                if id.name == "_" {
                    return self.invalid_op();
                }
                match self.lookup(sc, &id.name) {
                    Some(o) => {
                        self.record_use(fid, id.span.start, o);
                        self.obj_operand(sc, o)
                    }
                    None => self.invalid_op(),
                }
            }
            ExprKind::BasicLit(l) => {
                let t = match l.kind {
                    LitKind::Int => self.u.untyped_int,
                    LitKind::Float => self.u.untyped_float,
                    LitKind::Imag => self.basic(Basic::UntypedComplex),
                    LitKind::Char => self.u.untyped_rune,
                    LitKind::String => self.u.untyped_string,
                };
                self.value(t)
            }
            ExprKind::CompositeLit { ty, elts, .. } => self.composite(sc, f, e, *ty, elts, hint),
            ExprKind::FuncLit { ty, body } => {
                let sig = self.resolve_sig(sc, ty, Vec::new());
                self.record_type(fid, e, sig);
                self.check_func_lit(sc, ty, body);
                self.value(sig)
            }
            ExprKind::Paren(x) => self.expr(sc, *x, hint),
            ExprKind::Selector { x, sel } => self.selector(sc, f, *x, sel),
            ExprKind::Index { x, indices } => self.index(sc, f, e, *x, indices),
            ExprKind::Slice {
                x, low, high, max, ..
            } => {
                let ox = self.expr(sc, *x, None);
                for i in [low, high, max].into_iter().flatten() {
                    self.expr(sc, *i, Some(self.u.int));
                }
                let core = self.core_type(ox.ty).unwrap_or(self.u.invalid);
                let t = match self.ty(core).clone() {
                    Type::Basic(b) if b.is_string() => self.u.string,
                    Type::Array(_, el) => self.intern(Type::Slice(el)),
                    Type::Pointer(p) => {
                        let pu = self.underlying(p);
                        match self.ty(pu).clone() {
                            Type::Array(_, el) => self.intern(Type::Slice(el)),
                            _ => self.u.invalid,
                        }
                    }
                    Type::Slice(_) => ox.ty,
                    _ => self.u.invalid,
                };
                self.value(t)
            }
            ExprKind::TypeAssert { x, ty } => {
                let ox = self.expr(sc, *x, None);
                match ty {
                    Some(t) => {
                        let t = self.resolve_type(sc, *t);
                        self.value(t)
                    }
                    None => self.value(ox.ty),
                }
            }
            ExprKind::Call {
                fun,
                args,
                ellipsis,
            } => self.call(sc, f, *fun, args, ellipsis.is_some(), hint),
            ExprKind::Star(x) => {
                let ox = self.expr(sc, *x, None);
                match ox.mode {
                    Mode::Type => {
                        let t = self.intern(Type::Pointer(ox.ty));
                        self.op(Mode::Type, t)
                    }
                    _ => {
                        let core = self.core_type(ox.ty).unwrap_or(self.u.invalid);
                        match *self.ty(core) {
                            Type::Pointer(b) => self.value(b),
                            _ => self.invalid_op(),
                        }
                    }
                }
            }
            ExprKind::Unary { op, x } => self.unary(sc, *op, *x, hint),
            ExprKind::Binary { .. } => self.binary(sc, e, hint),
            ExprKind::KeyValue { key, value } => {
                self.expr(sc, *key, None);
                self.expr(sc, *value, None)
            }
            ExprKind::Ellipsis(_)
            | ExprKind::ArrayType { .. }
            | ExprKind::StructType(_)
            | ExprKind::FuncType(_)
            | ExprKind::InterfaceType(_)
            | ExprKind::MapType { .. }
            | ExprKind::ChanType { .. } => {
                let t = self.resolve_type(sc, e);
                self.op(Mode::Type, t)
            }
        }
    }

    fn selector(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        x: ExprId,
        sel: &syntax::Ident,
    ) -> Operand {
        let fid = sc.file;
        if let Some(xid) = f.ast.ident_of(x) {
            if let Some(o) = self.lookup(sc, &xid.name) {
                if self.obj(o).kind == ObjKind::PkgName {
                    self.record_use(fid, xid.span.start, o);
                    let Some(p) = self.import_target(o) else {
                        return self.invalid_op();
                    };
                    let Some(m) = self.pkg_member(p, &sel.name) else {
                        return self.invalid_op();
                    };
                    self.record_use(fid, sel.span.start, m);
                    return self.obj_operand(sc, m);
                }
            }
        }
        let ox = self.expr(sc, x, None);
        match ox.mode {
            Mode::Type => {
                let Some(s) = self.lookup_field_or_method(ox.ty, &sel.name) else {
                    return self.invalid_op();
                };
                self.record_use(fid, sel.span.start, s.obj);
                if s.kind != SelKind::Method {
                    return self.invalid_op();
                }
                // Method expression: the receiver becomes the first parameter.
                let Type::Func(mut sig) = self.ty(s.ty).clone() else {
                    return self.invalid_op();
                };
                sig.params.insert(0, ox.ty);
                sig.pnames.insert(0, String::new());
                let t = self.intern(Type::Func(sig));
                Operand {
                    mode: Mode::Value,
                    ty: t,
                    obj: Some(s.obj),
                }
            }
            Mode::Value => {
                let Some(s) = self.lookup_field_or_method(ox.ty, &sel.name) else {
                    return self.invalid_op();
                };
                self.record_use(fid, sel.span.start, s.obj);
                if s.depth > 0 {
                    self.infos[fid.0 as usize].promoted.insert(sel.span.start);
                }
                if let Some(Type::Named(_, args)) = s.recv.map(|r| self.ty(r).clone()) {
                    if !args.is_empty() {
                        let info = &mut self.infos[fid.0 as usize];
                        info.recv_inst.insert(sel.span.start, args);
                        info.inst.insert(sel.span.start, s.ty);
                    }
                }
                if s.kind == SelKind::Field && self.obj_type(s.obj) != s.ty {
                    self.infos[fid.0 as usize].inst.insert(sel.span.start, s.ty);
                }
                Operand {
                    mode: Mode::Value,
                    ty: s.ty,
                    obj: Some(s.obj),
                }
            }
            _ => self.invalid_op(),
        }
    }

    fn index(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        e: ExprId,
        x: ExprId,
        indices: &[ExprId],
    ) -> Operand {
        let ox = self.expr(sc, x, None);
        match ox.mode {
            Mode::Type => {
                let t = self.resolve_type(sc, e);
                return self.op(Mode::Type, t);
            }
            Mode::Value => {}
            _ => return self.invalid_op(),
        }
        if let Type::Func(sig) = self.ty(ox.ty).clone() {
            if !sig.tparams.is_empty() {
                let targs: Vec<TypeId> =
                    indices.iter().map(|&i| self.resolve_type(sc, i)).collect();
                let m: HashMap<ObjId, TypeId> = sig.tparams.iter().copied().zip(targs).collect();
                let t = self.subst(ox.ty, &m);
                if let Some(pos) = callee_ident(&f.ast, x) {
                    self.infos[sc.file.0 as usize].inst.insert(pos, t);
                }
                return Operand {
                    mode: Mode::Value,
                    ty: t,
                    obj: ox.obj,
                };
            }
        }
        let core = self.core_type(ox.ty).unwrap_or(self.u.invalid);
        let (key_hint, t) = match self.ty(core).clone() {
            Type::Basic(b) if b.is_string() => (Some(self.u.int), self.u.byte),
            Type::Slice(el) | Type::Array(_, el) => (Some(self.u.int), el),
            Type::Pointer(p) => {
                let pu = self.underlying(p);
                match self.ty(pu).clone() {
                    Type::Array(_, el) => (Some(self.u.int), el),
                    _ => (None, self.u.invalid),
                }
            }
            Type::Map(k, v) => (Some(k), v),
            _ => (None, self.u.invalid),
        };
        for &i in indices {
            self.expr(sc, i, key_hint);
        }
        self.value(t)
    }

    fn composite(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        e: ExprId,
        ty: Option<ExprId>,
        elts: &[ExprId],
        hint: Option<TypeId>,
    ) -> Operand {
        let fid = sc.file;
        let (t, lit_t) = match ty {
            Some(te) => {
                let is_auto_len = matches!(&f.ast.expr(te).kind,
                    ExprKind::ArrayType { len: Some(l), .. } if matches!(f.ast.expr(*l).kind, ExprKind::Ellipsis(None)));
                let mut t = self.resolve_type(sc, te);
                if is_auto_len {
                    if let Type::Array(None, el) = *self.ty(t) {
                        t = self.intern(Type::Array(Some(elts.len() as i64), el));
                        self.record_type(fid, te, t);
                    }
                }
                (t, t)
            }
            None => match hint {
                Some(h) => match *self.ty(h) {
                    // &T elided inside []*T{{...}}
                    Type::Pointer(b) => (h, b),
                    _ => (h, h),
                },
                None => (self.u.invalid, self.u.invalid),
            },
        };
        let u = self.core_type(lit_t).unwrap_or(self.u.invalid);
        match self.ty(u).clone() {
            Type::Struct(fields) => {
                for (i, &el) in elts.iter().enumerate() {
                    if let ExprKind::KeyValue { key, value } = f.ast.expr(el).kind {
                        let fh = match f.ast.ident_of(key) {
                            Some(k) => match fields.iter().find(|fd| fd.name == k.name) {
                                Some(fd) => {
                                    self.record_use(fid, k.span.start, fd.obj);
                                    Some(fd.ty)
                                }
                                None => None,
                            },
                            None => None,
                        };
                        self.expr(sc, value, fh);
                    } else {
                        let fh = fields.get(i).map(|fd| fd.ty);
                        self.expr(sc, el, fh);
                    }
                }
            }
            Type::Slice(el) | Type::Array(_, el) => {
                for &x in elts {
                    if let ExprKind::KeyValue { key, value } = f.ast.expr(x).kind {
                        self.expr(sc, key, Some(self.u.int));
                        self.expr(sc, value, Some(el));
                    } else {
                        self.expr(sc, x, Some(el));
                    }
                }
            }
            Type::Map(k, v) => {
                for &x in elts {
                    if let ExprKind::KeyValue { key, value } = f.ast.expr(x).kind {
                        self.expr(sc, key, Some(k));
                        self.expr(sc, value, Some(v));
                    } else {
                        self.expr(sc, x, Some(v));
                    }
                }
            }
            _ => {
                for &x in elts {
                    self.expr(sc, x, None);
                }
            }
        }
        if ty.is_none() && lit_t != t {
            // The elided literal itself has type T; the element is &T.
            self.record_type(fid, e, lit_t);
            return self.value(t);
        }
        self.value(t)
    }

    fn results_operand(&mut self, sig: &Sig) -> Operand {
        match sig.results.len() {
            0 => self.op(Mode::NoValue, self.u.empty_tuple),
            1 => self.value(sig.results[0]),
            _ => {
                let t = self.intern(Type::Tuple(sig.results.clone()));
                self.value(t)
            }
        }
    }

    /// Argument types; a single multi-value call argument is spread.
    fn arg_types(&mut self, sc: &mut Scopes, args: &[ExprId], params: Option<&Sig>) -> Vec<TypeId> {
        let mut out = Vec::new();
        for (i, &a) in args.iter().enumerate() {
            let hint = params.and_then(|s| {
                if s.variadic && !s.params.is_empty() && i >= s.params.len() - 1 {
                    match self.ty(*s.params.last().unwrap()) {
                        Type::Slice(el) => Some(*el),
                        _ => None,
                    }
                } else {
                    s.params.get(i).copied()
                }
            });
            let hint = hint.filter(|h| {
                let tps: HashSet<ObjId> = params
                    .map(|s| s.tparams.iter().copied().collect())
                    .unwrap_or_default();
                !self.mentions(*h, &tps, 0)
            });
            let op = self.expr(sc, a, hint);
            match self.ty(op.ty).clone() {
                Type::Tuple(xs) if args.len() == 1 => out.extend(xs),
                _ => out.push(op.ty),
            }
        }
        out
    }

    fn call(
        &mut self,
        sc: &mut Scopes,
        f: &SourceFile,
        fun: ExprId,
        args: &[ExprId],
        spread: bool,
        hint: Option<TypeId>,
    ) -> Operand {
        let of = self.expr(sc, fun, None);
        match of.mode {
            Mode::Type => {
                for &a in args {
                    self.expr(sc, a, Some(of.ty));
                }
                self.value(of.ty)
            }
            Mode::Builtin(b) => self.builtin_call(sc, b, args, hint),
            Mode::Value => {
                let core = self.core_type(of.ty).unwrap_or(of.ty);
                let Type::Func(sig) = self.ty(core).clone() else {
                    self.arg_types(sc, args, None);
                    return self.invalid_op();
                };
                if sig.tparams.is_empty() {
                    self.arg_types(sc, args, Some(&sig));
                    return self.results_operand(&sig);
                }
                let tys = self.arg_types(sc, args, Some(&sig));
                let tparams = sig.tparams.clone();
                let m = self.infer(&tparams, &sig, &tys, spread, &[]);
                let inst = self.subst(core, &m);
                // Remember the instantiated signature on the callee for hover.
                self.record_type(sc.file, fun, inst);
                if let Some(pos) = callee_ident(&f.ast, fun) {
                    self.infos[sc.file.0 as usize].inst.insert(pos, inst);
                }
                let Type::Func(isig) = self.ty(inst).clone() else {
                    return self.invalid_op();
                };
                self.results_operand(&isig)
            }
            _ => {
                for &a in args {
                    self.expr(sc, a, None);
                }
                self.invalid_op()
            }
        }
    }

    fn builtin_call(
        &mut self,
        sc: &mut Scopes,
        b: Builtin,
        args: &[ExprId],
        hint: Option<TypeId>,
    ) -> Operand {
        let int = self.u.int;
        match b {
            Builtin::Make | Builtin::New => {
                let Some(&first) = args.first() else {
                    return self.invalid_op();
                };
                let t = self.resolve_type(sc, first);
                for &a in &args[1..] {
                    self.expr(sc, a, Some(int));
                }
                if b == Builtin::New {
                    let p = self.intern(Type::Pointer(t));
                    self.value(p)
                } else {
                    self.value(t)
                }
            }
            _ => {
                let mut tys = Vec::new();
                for (i, &a) in args.iter().enumerate() {
                    let h = if b == Builtin::Append && i > 0 {
                        tys.first().and_then(|&s: &TypeId| {
                            match self.core_type(s).map(|c| self.ty(c).clone()) {
                                Some(Type::Slice(el)) => Some(el),
                                _ => None,
                            }
                        })
                    } else {
                        None
                    };
                    let op = self.expr(sc, a, h);
                    tys.push(op.ty);
                }
                match b {
                    Builtin::Len | Builtin::Cap | Builtin::Copy => self.value(int),
                    Builtin::Append => {
                        let t = tys.first().copied().unwrap_or(self.u.invalid);
                        let t = if t == self.u.untyped_nil {
                            hint.unwrap_or(t)
                        } else {
                            t
                        };
                        self.value(t)
                    }
                    Builtin::Min | Builtin::Max => {
                        let typed = tys.iter().copied().find(|&t| !self.is_untyped(t));
                        let t = match typed {
                            Some(t) => t,
                            None => tys
                                .iter()
                                .copied()
                                .max_by_key(|&t| match self.ty(t) {
                                    Type::Basic(b) => b.untyped_rank(),
                                    _ => 0,
                                })
                                .unwrap_or(self.u.invalid),
                        };
                        self.value(t)
                    }
                    Builtin::Complex => {
                        let t = self.basic(Basic::Complex128);
                        self.value(t)
                    }
                    Builtin::Real | Builtin::Imag => {
                        let t = match tys.first().map(|&t| self.ty(t).clone()) {
                            Some(Type::Basic(Basic::Complex64)) => self.basic(Basic::Float32),
                            _ => self.u.float64,
                        };
                        self.value(t)
                    }
                    Builtin::Recover => self.value(self.u.any),
                    _ => self.op(Mode::NoValue, self.u.empty_tuple),
                }
            }
        }
    }

    fn unary(&mut self, sc: &mut Scopes, op: UnaryOp, x: ExprId, hint: Option<TypeId>) -> Operand {
        match op {
            UnaryOp::Addr => {
                let h = hint.and_then(|h| match *self.ty(h) {
                    Type::Pointer(b) => Some(b),
                    _ => None,
                });
                let ox = self.expr(sc, x, h);
                if ox.mode != Mode::Value {
                    return self.invalid_op();
                }
                let t = self.intern(Type::Pointer(ox.ty));
                self.value(t)
            }
            UnaryOp::Recv => {
                let ox = self.expr(sc, x, None);
                let core = self.core_type(ox.ty).unwrap_or(self.u.invalid);
                match *self.ty(core) {
                    Type::Chan(_, el) => self.value(el),
                    _ => self.invalid_op(),
                }
            }
            UnaryOp::Tilde => self.invalid_op(),
            _ => {
                let ox = self.expr(sc, x, hint);
                if ox.mode != Mode::Value {
                    return self.invalid_op();
                }
                self.value(ox.ty)
            }
        }
    }

    fn binary(&mut self, sc: &mut Scopes, e: ExprId, hint: Option<TypeId>) -> Operand {
        use BinaryOp::*;
        // Left-deep chains (a + b + c ...) are walked iteratively.
        let f = self.file(sc.file);
        let mut nodes = vec![e];
        let mut left = e;
        while let ExprKind::Binary { x, .. } = f.ast.expr(left).kind {
            match f.ast.expr(x).kind {
                ExprKind::Binary { .. } if nodes.len() < 100_000 => {
                    nodes.push(x);
                    left = x;
                }
                _ => {
                    left = x;
                    break;
                }
            }
        }
        let mut lt = self.expr(sc, left, hint).ty;
        for &n in nodes.iter().rev() {
            let ExprKind::Binary { op, y, .. } = f.ast.expr(n).kind else {
                continue;
            };
            let yh = if self.is_untyped(lt) { None } else { Some(lt) };
            let rt = self
                .expr(sc, y, if matches!(op, Shl | Shr) { None } else { yh })
                .ty;
            lt = match op {
                Eql | Neq | Lss | Leq | Gtr | Geq => self.u.untyped_bool,
                LAnd | LOr => {
                    if self.is_untyped(lt) {
                        rt
                    } else {
                        lt
                    }
                }
                Shl | Shr => {
                    if self.is_untyped(lt) {
                        hint.filter(|h| !self.is_untyped(*h)).unwrap_or(lt)
                    } else {
                        lt
                    }
                }
                _ => self.mix(lt, rt),
            };
            if n != e {
                self.record_type(sc.file, n, lt);
            }
        }
        self.value(lt)
    }

    /// Result type of an arithmetic operation.
    fn mix(&mut self, a: TypeId, b: TypeId) -> TypeId {
        match (self.ty(a).clone(), self.ty(b).clone()) {
            (Type::Basic(x), Type::Basic(y)) if x.is_untyped() && y.is_untyped() => {
                if y.untyped_rank() > x.untyped_rank() {
                    b
                } else {
                    a
                }
            }
            (Type::Basic(x), _) if x.is_untyped() => b,
            _ => a,
        }
    }

    /// Types of an expression producing n values (tuple calls, comma-ok).
    pub(crate) fn expr_multi(&mut self, sc: &mut Scopes, e: ExprId, n: usize) -> Vec<TypeId> {
        let f = self.file(sc.file);
        let inner = f.ast.unparen(e);
        let op = self.expr(sc, e, None);
        if n == 2 {
            let comma_ok = match &f.ast.expr(inner).kind {
                ExprKind::TypeAssert { ty: Some(_), .. } => true,
                ExprKind::Unary {
                    op: UnaryOp::Recv, ..
                } => true,
                ExprKind::Index { x, .. } => {
                    let xt = self.infos[sc.file.0 as usize]
                        .types
                        .get(x)
                        .copied()
                        .unwrap_or(self.u.invalid);
                    let core = self.core_type(xt).unwrap_or(self.u.invalid);
                    matches!(self.ty(core), Type::Map(..))
                }
                _ => false,
            };
            if comma_ok {
                return vec![op.ty, self.u.bool_];
            }
        }
        match self.ty(op.ty).clone() {
            Type::Tuple(xs) => xs,
            _ => vec![op.ty],
        }
    }

    /// Value of a constant expression (ints, floats, strings, bools).
    pub(crate) fn const_eval(&mut self, sc: &mut Scopes, e: ExprId) -> Option<ConstVal> {
        self.const_eval_depth(sc, e, 0)
    }

    fn const_eval_depth(&mut self, sc: &mut Scopes, e: ExprId, d: u32) -> Option<ConstVal> {
        if d > 64 {
            return None;
        }
        let f = self.file(sc.file);
        match &f.ast.expr(e).kind {
            ExprKind::BasicLit(l) => match l.kind {
                LitKind::Int => parse_int(&l.raw).map(ConstVal::Int),
                LitKind::Float => l
                    .raw
                    .replace('_', "")
                    .parse::<f64>()
                    .ok()
                    .map(ConstVal::Float),
                LitKind::String => syntax::unquote(&l.raw).map(ConstVal::Str),
                LitKind::Char => syntax::unquote(&l.raw)
                    .and_then(|s| s.chars().next())
                    .map(|c| ConstVal::Int(c as i128)),
                LitKind::Imag => None,
            },
            ExprKind::Paren(x) => self.const_eval_depth(sc, *x, d + 1),
            ExprKind::Ident(id) => {
                let o = self.lookup(sc, &id.name)?;
                let ob = self.obj(o).clone();
                if ob.kind != ObjKind::Const {
                    return None;
                }
                if ob.name == "iota" && ob.pkg.is_none() {
                    return sc.iota.map(ConstVal::Int);
                }
                if ob.value.is_none() && ob.pkg.is_some() {
                    self.obj_type(o);
                }
                self.obj(o).value.clone()
            }
            ExprKind::Selector { x, sel } => {
                let m = self.qualified(sc, *x, sel)?;
                if self.obj(m).kind != ObjKind::Const {
                    return None;
                }
                self.obj_type(m);
                self.obj(m).value.clone()
            }
            ExprKind::Call { fun, args, .. } if args.len() == 1 => {
                // Conversions such as Duration(5) keep the value.
                let _ = fun;
                self.const_eval_depth(sc, args[0], d + 1)
            }
            ExprKind::Unary { op, x } => {
                let v = self.const_eval_depth(sc, *x, d + 1)?;
                match (op, v) {
                    (UnaryOp::Neg, ConstVal::Int(i)) => Some(ConstVal::Int(-i)),
                    (UnaryOp::Neg, ConstVal::Float(x)) => Some(ConstVal::Float(-x)),
                    (UnaryOp::Pos, v) => Some(v),
                    (UnaryOp::Xor, ConstVal::Int(i)) => Some(ConstVal::Int(!i)),
                    (UnaryOp::Not, ConstVal::Bool(b)) => Some(ConstVal::Bool(!b)),
                    _ => None,
                }
            }
            ExprKind::Binary { op, x, y, .. } => {
                let a = self.const_eval_depth(sc, *x, d + 1)?;
                let b = self.const_eval_depth(sc, *y, d + 1)?;
                const_binary(*op, a, b)
            }
            _ => None,
        }
    }
}

fn const_binary(op: BinaryOp, a: ConstVal, b: ConstVal) -> Option<ConstVal> {
    use BinaryOp::*;
    use ConstVal::*;
    Some(match (a, b) {
        (Int(x), Int(y)) => match op {
            Add => Int(x.checked_add(y)?),
            Sub => Int(x.checked_sub(y)?),
            Mul => Int(x.checked_mul(y)?),
            Quo => Int(x.checked_div(y)?),
            Rem => Int(x.checked_rem(y)?),
            And => Int(x & y),
            Or => Int(x | y),
            Xor => Int(x ^ y),
            AndNot => Int(x & !y),
            Shl => Int(if y < 120 {
                x.checked_shl(y as u32)?
            } else {
                return None;
            }),
            Shr => Int(if y < 127 { x >> y } else { 0 }),
            Eql => Bool(x == y),
            Neq => Bool(x != y),
            Lss => Bool(x < y),
            Leq => Bool(x <= y),
            Gtr => Bool(x > y),
            Geq => Bool(x >= y),
            _ => return None,
        },
        (Float(x), Int(y)) => return const_binary(op, Float(x), Float(y as f64)),
        (Int(x), Float(y)) => return const_binary(op, Float(x as f64), Float(y)),
        (Float(x), Float(y)) => match op {
            Add => Float(x + y),
            Sub => Float(x - y),
            Mul => Float(x * y),
            Quo => Float(x / y),
            _ => return None,
        },
        (Str(x), Str(y)) => match op {
            Add => Str(x + &y),
            Eql => Bool(x == y),
            Neq => Bool(x != y),
            _ => return None,
        },
        (Bool(x), Bool(y)) => match op {
            LAnd => Bool(x && y),
            LOr => Bool(x || y),
            Eql => Bool(x == y),
            Neq => Bool(x != y),
            _ => return None,
        },
        _ => return None,
    })
}

fn parse_int(raw: &str) -> Option<i128> {
    let s = raw.replace('_', "");
    let (digits, radix) = if let Some(h) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (h.to_string(), 16)
    } else if let Some(b) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        (b.to_string(), 2)
    } else if let Some(o) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
        (o.to_string(), 8)
    } else if s.len() > 1 && s.starts_with('0') {
        (s[1..].to_string(), 8)
    } else {
        (s, 10)
    };
    i128::from_str_radix(&digits, radix).ok()
}

/// Identifier naming a callee: f, pkg.F, x.M, F[T].
pub(crate) fn callee_ident(file: &syntax::File, mut e: ExprId) -> Option<u32> {
    loop {
        match &file.expr(e).kind {
            ExprKind::Ident(id) => return Some(id.span.start),
            ExprKind::Selector { sel, .. } => return Some(sel.span.start),
            ExprKind::Paren(x) => e = *x,
            ExprKind::Index { x, .. } => e = *x,
            _ => return None,
        }
    }
}
