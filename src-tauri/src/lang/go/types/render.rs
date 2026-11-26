//! Type strings and gopls-style hover signatures.

use super::*;

impl Checker {
    /// Type string with package qualifiers for packages other than cur.
    pub(crate) fn type_string(&self, t: TypeId, cur: Option<PkgId>) -> String {
        let mut s = String::new();
        self.write_type(&mut s, t, cur, 0);
        s
    }

    fn qualifier(&self, o: ObjId, cur: Option<PkgId>) -> String {
        match self.obj(o).pkg {
            Some(p) if Some(p) != cur && self.local_scope.get(&o).is_none() => {
                let pk = self.pkg(p);
                let same_dir = cur.is_some_and(|c| {
                    self.pkg(c).dir == pk.dir && self.pkg(c).variant != Variant::XTest
                });
                if same_dir {
                    String::new()
                } else {
                    format!("{}.", pk.name)
                }
            }
            _ => String::new(),
        }
    }

    fn write_list(&self, s: &mut String, ts: &[TypeId], cur: Option<PkgId>, d: u32) {
        for (i, t) in ts.iter().enumerate() {
            if i > 0 {
                s.push_str(", ");
            }
            self.write_type(s, *t, cur, d);
        }
    }

    fn write_type(&self, s: &mut String, t: TypeId, cur: Option<PkgId>, d: u32) {
        if d > 12 {
            s.push_str("...");
            return;
        }
        let d = d + 1;
        if let Type::Alias(o, _) = self.raw_ty(t) {
            s.push_str(&self.qualifier(*o, cur));
            s.push_str(&self.obj(*o).name);
            return;
        }
        match self.ty(t) {
            Type::Alias(..) => s.push_str("?"),
            Type::Basic(b) => s.push_str(b.name()),
            Type::Named(o, args) => {
                s.push_str(&self.qualifier(*o, cur));
                s.push_str(&self.obj(*o).name);
                if !args.is_empty() {
                    s.push('[');
                    self.write_list(s, args, cur, d);
                    s.push(']');
                }
            }
            Type::TypeParam(o) => s.push_str(&self.obj(*o).name),
            Type::Pointer(x) => {
                s.push('*');
                self.write_type(s, *x, cur, d);
            }
            Type::Slice(x) => {
                s.push_str("[]");
                self.write_type(s, *x, cur, d);
            }
            Type::Array(n, x) => {
                match n {
                    Some(n) => s.push_str(&format!("[{n}]")),
                    None => s.push_str("[...]"),
                }
                self.write_type(s, *x, cur, d);
            }
            Type::Map(k, v) => {
                s.push_str("map[");
                self.write_type(s, *k, cur, d);
                s.push(']');
                self.write_type(s, *v, cur, d);
            }
            Type::Chan(dir, x) => {
                s.push_str(match dir {
                    ChanDirT::Both => "chan ",
                    ChanDirT::Send => "chan<- ",
                    ChanDirT::Recv => "<-chan ",
                });
                let paren =
                    *dir == ChanDirT::Both && matches!(self.ty(*x), Type::Chan(ChanDirT::Recv, _));
                if paren {
                    s.push('(');
                }
                self.write_type(s, *x, cur, d);
                if paren {
                    s.push(')');
                }
            }
            Type::Tuple(xs) => {
                s.push('(');
                self.write_list(s, xs, cur, d);
                s.push(')');
            }
            Type::Func(sig) => {
                s.push_str("func");
                self.write_sig(s, sig, cur, d);
            }
            Type::Struct(fs) => {
                s.push_str("struct{");
                for (i, f) in fs.iter().enumerate() {
                    if i > 0 {
                        s.push_str("; ");
                    }
                    if !f.embedded {
                        s.push_str(&f.name);
                        s.push(' ');
                    }
                    self.write_type(s, f.ty, cur, d);
                }
                s.push('}');
            }
            Type::Interface(it) => {
                if it.methods.is_empty() && it.embeds.is_empty() && it.unions.is_empty() {
                    s.push_str(if it.comparable {
                        "comparable"
                    } else if it.any {
                        "any"
                    } else {
                        "interface{}"
                    });
                    return;
                }
                s.push_str("interface{");
                let mut first = true;
                let mut sep = |s: &mut String| {
                    if !first {
                        s.push_str("; ");
                    }
                    first = false;
                };
                for e in &it.embeds {
                    sep(s);
                    self.write_type(s, *e, cur, d);
                }
                for u in &it.unions {
                    sep(s);
                    self.write_terms(s, u, cur, d);
                }
                for m in &it.methods {
                    sep(s);
                    s.push_str(&m.name);
                    if let Type::Func(sig) = self.ty(m.ty) {
                        self.write_sig(s, sig, cur, d);
                    }
                }
                s.push('}');
            }
        }
    }

    pub(crate) fn write_terms(&self, s: &mut String, terms: &[Term], cur: Option<PkgId>, d: u32) {
        for (i, t) in terms.iter().enumerate() {
            if i > 0 {
                s.push_str(" | ");
            }
            if t.tilde {
                s.push('~');
            }
            self.write_type(s, t.ty, cur, d);
        }
    }

    /// (params) results, with parameter names when the signature has them.
    pub(crate) fn write_sig(&self, s: &mut String, sig: &Sig, cur: Option<PkgId>, d: u32) {
        s.push('(');
        let n = sig.params.len();
        for (i, &p) in sig.params.iter().enumerate() {
            if i > 0 {
                s.push_str(", ");
            }
            let name = sig.pnames.get(i).map(String::as_str).unwrap_or("");
            if !name.is_empty() {
                s.push_str(name);
                s.push(' ');
            }
            if sig.variadic && i == n - 1 {
                s.push_str("...");
                match self.ty(p) {
                    Type::Slice(el) => self.write_type(s, *el, cur, d),
                    _ => self.write_type(s, p, cur, d),
                }
            } else {
                self.write_type(s, p, cur, d);
            }
        }
        s.push(')');
        let named = sig.rnames.iter().any(|n| !n.is_empty());
        match sig.results.len() {
            0 => {}
            1 if !named => {
                s.push(' ');
                self.write_type(s, sig.results[0], cur, d);
            }
            _ => {
                s.push_str(" (");
                for (i, &r) in sig.results.iter().enumerate() {
                    if i > 0 {
                        s.push_str(", ");
                    }
                    let name = sig.rnames.get(i).map(String::as_str).unwrap_or("");
                    if !name.is_empty() {
                        s.push_str(name);
                        s.push(' ');
                    }
                    self.write_type(s, r, cur, d);
                }
                s.push(')');
            }
        }
    }

    fn const_text(v: &ConstVal) -> String {
        match v {
            ConstVal::Int(i) => i.to_string(),
            ConstVal::Float(f) => {
                let s = format!("{f}");
                s
            }
            ConstVal::Str(s) => format!("{s:?}"),
            ConstVal::Bool(b) => b.to_string(),
        }
    }

    pub(crate) fn tparams_string(&self, tps: &[ObjId], cur: Option<PkgId>) -> String {
        if tps.is_empty() {
            return String::new();
        }
        // Consecutive parameters with the same constraint share it: [K, V any].
        let mut parts: Vec<String> = Vec::new();
        let cs: Vec<String> = tps
            .iter()
            .map(|tp| self.constraint_string(*tp, cur))
            .collect();
        for (i, tp) in tps.iter().enumerate() {
            let name = self.obj(*tp).name.clone();
            if cs.get(i + 1) == Some(&cs[i]) {
                parts.push(name);
            } else {
                parts.push(format!("{name} {}", cs[i]));
            }
        }
        format!("[{}]", parts.join(", "))
    }

    pub(crate) fn constraint_string(&self, tp: ObjId, cur: Option<PkgId>) -> String {
        let Some(&c) = self.constraints.get(&tp) else {
            return "any".into();
        };
        if let Type::Interface(it) = self.ty(c) {
            if it.methods.is_empty() && it.embeds.is_empty() && it.unions.len() == 1 {
                let mut s = String::new();
                self.write_terms(&mut s, &it.unions[0], cur, 0);
                return s;
            }
        }
        self.type_string(c, cur)
    }

    /// Source text of a declaration from its name to the end of its spec.
    fn decl_source(&self, o: ObjId) -> Option<String> {
        let ob = self.obj(o);
        let f = self.files.get(ob.file?.0 as usize)?;
        let (start, end) = (ob.pos as usize, ob.decl_span.1 as usize);
        f.src.get(start..end).map(|s| s.to_string())
    }

    /// gopls-like first line of a hover (plus struct bodies for types).
    pub(crate) fn object_signature(
        &mut self,
        o: ObjId,
        cur: Option<PkgId>,
        inst: Option<TypeId>,
        recv_args: Option<&[TypeId]>,
    ) -> String {
        let ob = self.obj(o).clone();
        let ty = if ob.kind == ObjKind::PkgName {
            self.u.invalid
        } else {
            self.obj_type(o)
        };
        let ty = match (ob.kind, inst) {
            (ObjKind::Var | ObjKind::Param | ObjKind::Field, Some(t)) => t,
            _ => ty,
        };
        let ts = |c: &Checker, t: TypeId| c.type_string(t, cur);
        match ob.kind {
            ObjKind::Var | ObjKind::Param | ObjKind::Nil => {
                format!("var {} {}", ob.name, ts(self, ty))
            }
            ObjKind::Field => match ob.tag.as_ref().filter(|_| !self.hover_promoted) {
                Some(tag) => format!("field {} {} {}", ob.name, ts(self, ty), tag),
                None => format!("field {} {}", ob.name, ts(self, ty)),
            },
            ObjKind::Const => {
                let mut s = format!("const {} {}", ob.name, ts(self, ty));
                if let Some(v) = &ob.value {
                    s.push_str(" = ");
                    s.push_str(&Self::const_text(v));
                }
                s
            }
            ObjKind::Label => format!("label {}", ob.name),
            ObjKind::PkgName => {
                let real = self.import_target(o).map(|p| self.pkg(p).name.clone());
                let name = if ob.alias {
                    ob.name.clone()
                } else {
                    real.unwrap_or(ob.name.clone())
                };
                format!("package {name}")
            }
            ObjKind::TypeName => {
                if let Type::TypeParam(_) = self.ty(ty) {
                    return format!(
                        "type parameter {} {}",
                        ob.name,
                        self.constraint_string(o, cur)
                    );
                }
                if ob.file.is_some() {
                    if let Some(src) = self.decl_source(o) {
                        return format!("type {}", src.trim_end());
                    }
                }
                if ob.alias {
                    return format!("type {} = {}", ob.name, ts(self, ty));
                }
                let u = self.underlying(ty);
                format!("type {} {}", ob.name, ts(self, u))
            }
            ObjKind::Builtin => format!("func {}", ob.name),
            ObjKind::Func => {
                let sig_t = inst.unwrap_or(ty);
                let Type::Func(sig) = self.ty(sig_t).clone() else {
                    return format!("func {}", ob.name);
                };
                let mut s = String::from("func ");
                if let Some(r) = ob.recv {
                    s.push('(');
                    let rname = self.recv_name(o);
                    if let Some(n) = rname.filter(|n| !n.is_empty() && n != "_") {
                        s.push_str(&n);
                        s.push(' ');
                    }
                    if r.pointer {
                        s.push('*');
                    }
                    if let Some(b) = r.base {
                        let args: Vec<TypeId> = match recv_args {
                            Some(a) => a.to_vec(),
                            None => self
                                .func_tparams
                                .get(&o)
                                .map(|tps| {
                                    tps.iter()
                                        .map(|tp| self.obj(*tp).ty.unwrap_or(self.u.invalid))
                                        .collect()
                                })
                                .unwrap_or_default(),
                        };
                        let rt = self.intern(Type::Named(b, args));
                        s.push_str(&ts(self, rt));
                    }
                    s.push_str(") ");
                } else if let Some(&owner) = self.iface_owner.get(&o) {
                    let ot = self.obj(owner).ty.unwrap_or(self.u.invalid);
                    s.push_str(&format!("({}) ", ts(self, ot)));
                } else if self.iface_methods.contains(&o) {
                    s.push_str("(interface) ");
                }
                s.push_str(&ob.name);
                if inst.is_none() {
                    s.push_str(&self.tparams_string(&sig.tparams, cur));
                }
                let mut rest = String::new();
                self.write_sig(&mut rest, &sig, cur, 0);
                s.push_str(&rest);
                s
            }
        }
    }

    /// Receiver parameter name of a method declaration.
    fn recv_name(&self, m: ObjId) -> Option<String> {
        let ob = self.obj(m);
        let Origin::Func { decl } = ob.origin else {
            return None;
        };
        let f = self.files.get(ob.file?.0 as usize)?;
        match f.ast.decls.get(decl as usize)? {
            syntax::Decl::Func(fd) => fd
                .recv
                .as_ref()?
                .list
                .first()?
                .names
                .first()
                .map(|n| n.name.clone()),
            _ => None,
        }
    }
}
