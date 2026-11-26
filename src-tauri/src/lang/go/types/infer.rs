//! Generics: substitution, identity, core types and type argument
//! inference by unification (plus constraint core types).

use super::*;

impl Checker {
    pub(crate) fn subst(&mut self, t: TypeId, map: &HashMap<ObjId, TypeId>) -> TypeId {
        if map.is_empty() {
            return t;
        }
        self.subst_depth(t, map, 0)
    }

    fn subst_depth(&mut self, t: TypeId, map: &HashMap<ObjId, TypeId>, d: u32) -> TypeId {
        if d > 40 {
            return t;
        }
        let d = d + 1;
        let s = |c: &mut Checker, x: TypeId| c.subst_depth(x, map, d);
        let nt = match self.ty(t).clone() {
            Type::TypeParam(o) => return map.get(&o).copied().unwrap_or(t),
            Type::Basic(_) | Type::Alias(..) => return t,
            Type::Named(o, args) => {
                if args.is_empty() {
                    return t;
                }
                Type::Named(o, args.into_iter().map(|a| s(self, a)).collect())
            }
            Type::Pointer(x) => Type::Pointer(s(self, x)),
            Type::Slice(x) => Type::Slice(s(self, x)),
            Type::Array(n, x) => Type::Array(n, s(self, x)),
            Type::Map(k, v) => Type::Map(s(self, k), s(self, v)),
            Type::Chan(dir, x) => Type::Chan(dir, s(self, x)),
            Type::Tuple(xs) => Type::Tuple(xs.into_iter().map(|x| s(self, x)).collect()),
            Type::Func(mut sig) => {
                sig.params = sig.params.into_iter().map(|x| s(self, x)).collect();
                sig.results = sig.results.into_iter().map(|x| s(self, x)).collect();
                sig.tparams.retain(|p| !map.contains_key(p));
                Type::Func(sig)
            }
            Type::Struct(fields) => Type::Struct(
                fields
                    .into_iter()
                    .map(|mut f| {
                        f.ty = s(self, f.ty);
                        f
                    })
                    .collect(),
            ),
            Type::Interface(mut it) => {
                for m in &mut it.methods {
                    m.ty = s(self, m.ty);
                }
                it.embeds = it.embeds.into_iter().map(|x| s(self, x)).collect();
                for u in &mut it.unions {
                    for term in u.iter_mut() {
                        term.ty = s(self, term.ty);
                    }
                }
                Type::Interface(it)
            }
        };
        self.intern(nt)
    }

    pub(crate) fn default_type(&mut self, t: TypeId) -> TypeId {
        match self.ty(t) {
            Type::Basic(b) if b.is_untyped() && *b != Basic::UntypedNil => {
                let d = b.default_type();
                self.basic(d)
            }
            _ => t,
        }
    }

    pub(crate) fn is_untyped(&self, t: TypeId) -> bool {
        matches!(self.ty(t), Type::Basic(b) if b.is_untyped())
    }

    /// Type identity (byte == uint8, parameter names ignored).
    pub(crate) fn identical(&mut self, a: TypeId, b: TypeId) -> bool {
        self.identical_depth(a, b, 0)
    }

    fn identical_depth(&mut self, a: TypeId, b: TypeId, d: u32) -> bool {
        if a == b {
            return true;
        }
        if d > 40 {
            return false;
        }
        let d = d + 1;
        match (self.ty(a).clone(), self.ty(b).clone()) {
            (Type::Basic(x), Type::Basic(y)) => x.canonical() == y.canonical(),
            (Type::Named(o1, a1), Type::Named(o2, a2)) => {
                o1 == o2
                    && a1.len() == a2.len()
                    && a1
                        .iter()
                        .zip(&a2)
                        .all(|(x, y)| self.identical_depth(*x, *y, d))
            }
            (Type::Pointer(x), Type::Pointer(y)) | (Type::Slice(x), Type::Slice(y)) => {
                self.identical_depth(x, y, d)
            }
            (Type::Array(n1, x), Type::Array(n2, y)) => {
                (n1 == n2 || n1.is_none() || n2.is_none()) && self.identical_depth(x, y, d)
            }
            (Type::Map(k1, v1), Type::Map(k2, v2)) => {
                self.identical_depth(k1, k2, d) && self.identical_depth(v1, v2, d)
            }
            (Type::Chan(d1, x), Type::Chan(d2, y)) => d1 == d2 && self.identical_depth(x, y, d),
            (Type::Tuple(xs), Type::Tuple(ys)) => self.all_identical(&xs, &ys, d),
            (Type::Func(s1), Type::Func(s2)) => {
                s1.variadic == s2.variadic
                    && self.all_identical(&s1.params, &s2.params, d)
                    && self.all_identical(&s1.results, &s2.results, d)
            }
            (Type::Struct(f1), Type::Struct(f2)) => {
                f1.len() == f2.len()
                    && f1
                        .iter()
                        .zip(&f2)
                        .all(|(x, y)| x.name == y.name && x.embedded == y.embedded)
                    && f1
                        .iter()
                        .zip(&f2)
                        .all(|(x, y)| self.identical_depth(x.ty, y.ty, d))
            }
            (Type::Interface(_), Type::Interface(_)) => {
                let m1 = self.iface_method_list(a);
                let m2 = self.iface_method_list(b);
                m1.len() == m2.len()
                    && m1.iter().zip(&m2).all(|(x, y)| x.name == y.name)
                    && m1
                        .iter()
                        .zip(&m2)
                        .all(|(x, y)| self.identical_depth(x.ty, y.ty, d))
            }
            _ => false,
        }
    }

    fn all_identical(&mut self, xs: &[TypeId], ys: &[TypeId], d: u32) -> bool {
        xs.len() == ys.len()
            && xs
                .iter()
                .zip(ys)
                .all(|(x, y)| self.identical_depth(*x, *y, d))
    }

    /// Terms of a constraint's type set (flattened through embeds); None
    /// when the set is not restricted by terms.
    pub(crate) fn type_terms(&mut self, c: TypeId) -> Option<Vec<Term>> {
        self.type_terms_depth(c, 0)
    }

    fn type_terms_depth(&mut self, c: TypeId, d: u32) -> Option<Vec<Term>> {
        if d > 10 {
            return None;
        }
        let u = self.underlying(c);
        let Type::Interface(it) = self.ty(u).clone() else {
            return Some(vec![Term {
                tilde: false,
                ty: c,
            }]);
        };
        let mut result: Option<Vec<Term>> = None;
        for un in it.unions {
            // A term that is itself an interface contributes its own terms.
            let mut flat = Vec::new();
            for t in un {
                let tu = self.underlying(t.ty);
                if matches!(self.ty(tu), Type::Interface(_)) {
                    match self.type_terms_depth(t.ty, d + 1) {
                        Some(ts) => flat.extend(ts),
                        None => return result,
                    }
                } else {
                    flat.push(t);
                }
            }
            result = Some(match result {
                None => flat,
                Some(prev) => prev
                    .into_iter()
                    .filter(|p| flat.iter().any(|f| f.ty == p.ty))
                    .collect(),
            });
        }
        for e in it.embeds {
            if let Some(ts) = self.type_terms_depth(e, d + 1) {
                result = Some(match result {
                    None => ts,
                    Some(prev) => prev
                        .into_iter()
                        .filter(|p| ts.iter().any(|f| f.ty == p.ty))
                        .collect(),
                });
            }
        }
        result
    }

    /// Core type: the underlying type, or for a type parameter the single
    /// underlying type shared by all terms of its constraint.
    pub(crate) fn core_type(&mut self, t: TypeId) -> Option<TypeId> {
        let Type::TypeParam(p) = *self.ty(t) else {
            return Some(self.underlying(t));
        };
        let c = self.constraints.get(&p).copied()?;
        let terms = self.type_terms(c)?;
        let mut core: Option<TypeId> = None;
        for term in terms {
            let u = self.underlying(term.ty);
            match core {
                None => core = Some(u),
                Some(prev) if self.identical(prev, u) => {}
                Some(_) => return None,
            }
        }
        core
    }

    pub(crate) fn mentions(&self, t: TypeId, tps: &HashSet<ObjId>, d: u32) -> bool {
        if d > 30 {
            return false;
        }
        let m = |x: &TypeId| self.mentions(*x, tps, d + 1);
        match self.ty(t) {
            Type::TypeParam(o) => tps.contains(o),
            Type::Basic(_) | Type::Alias(..) => false,
            Type::Named(_, args) => args.iter().any(m),
            Type::Pointer(x) | Type::Slice(x) | Type::Array(_, x) | Type::Chan(_, x) => m(x),
            Type::Map(k, v) => m(k) || m(v),
            Type::Tuple(xs) => xs.iter().any(m),
            Type::Func(s) => s.params.iter().any(m) || s.results.iter().any(m),
            Type::Struct(fs) => fs.iter().any(|f| m(&f.ty)),
            Type::Interface(it) => it.methods.iter().any(|x| m(&x.ty)),
        }
    }

    fn unify(
        &mut self,
        p: TypeId,
        a: TypeId,
        m: &mut HashMap<ObjId, TypeId>,
        tps: &HashSet<ObjId>,
        d: u32,
    ) {
        if d > 20 || a == self.u.invalid {
            return;
        }
        let d = d + 1;
        if let Type::TypeParam(o) = *self.ty(p) {
            if tps.contains(&o) {
                if !m.contains_key(&o) && !self.is_untyped(a) {
                    m.insert(o, a);
                }
                return;
            }
        }
        if !self.mentions(p, tps, 0) {
            return;
        }
        let pt = self.ty(p).clone();
        let mut at = self.ty(a).clone();
        if !matches!(pt, Type::Named(..)) {
            if let Type::Named(..) = at {
                let u = self.underlying(a);
                at = self.ty(u).clone();
            }
        }
        match (pt, at) {
            (Type::Pointer(x), Type::Pointer(y))
            | (Type::Slice(x), Type::Slice(y))
            | (Type::Array(_, x), Type::Array(_, y))
            | (Type::Chan(_, x), Type::Chan(_, y)) => self.unify(x, y, m, tps, d),
            (Type::Map(k1, v1), Type::Map(k2, v2)) => {
                self.unify(k1, k2, m, tps, d);
                self.unify(v1, v2, m, tps, d);
            }
            (Type::Func(s1), Type::Func(s2)) => {
                for (x, y) in s1.params.iter().zip(&s2.params) {
                    self.unify(*x, *y, m, tps, d);
                }
                for (x, y) in s1.results.iter().zip(&s2.results) {
                    self.unify(*x, *y, m, tps, d);
                }
            }
            (Type::Named(o1, a1), Type::Named(o2, a2)) if o1 == o2 => {
                for (x, y) in a1.iter().zip(&a2) {
                    self.unify(*x, *y, m, tps, d);
                }
            }
            (Type::Tuple(xs), Type::Tuple(ys)) => {
                for (x, y) in xs.iter().zip(&ys) {
                    self.unify(*x, *y, m, tps, d);
                }
            }
            (Type::Named(..), _) => {
                let pu = self.underlying(p);
                if pu != p {
                    let au = self.underlying(a);
                    self.unify(pu, au, m, tps, d);
                }
            }
            _ => {}
        }
    }

    /// Infer type arguments from argument types (explicit ones prefilled).
    pub(crate) fn infer(
        &mut self,
        tparams: &[ObjId],
        sig: &Sig,
        args: &[TypeId],
        spread: bool,
        explicit: &[TypeId],
    ) -> HashMap<ObjId, TypeId> {
        let tps: HashSet<ObjId> = tparams.iter().copied().collect();
        let mut m: HashMap<ObjId, TypeId> = HashMap::new();
        for (tp, t) in tparams.iter().zip(explicit) {
            m.insert(*tp, *t);
        }
        let n = sig.params.len();
        let param_for = |i: usize, c: &Checker| -> Option<TypeId> {
            if sig.variadic && n > 0 && i >= n - 1 {
                let last = sig.params[n - 1];
                if spread {
                    return Some(last);
                }
                return match c.ty(last) {
                    Type::Slice(e) => Some(*e),
                    _ => Some(last),
                };
            }
            sig.params.get(i).copied()
        };
        for (i, &a) in args.iter().enumerate() {
            if let Some(p) = param_for(i, self) {
                self.unify(p, a, &mut m, &tps, 0);
            }
        }
        for _ in 0..3 {
            let mut changed = false;
            for &tp in tparams {
                let Some(c) = self.constraints.get(&tp).copied() else {
                    continue;
                };
                let Some(terms) = self.type_terms(c) else {
                    continue;
                };
                if terms.len() != 1 {
                    continue;
                }
                let term = terms[0];
                if let Some(&bound) = m.get(&tp) {
                    let b = if term.tilde {
                        self.underlying(bound)
                    } else {
                        bound
                    };
                    let before = m.len();
                    self.unify(term.ty, b, &mut m, &tps, 0);
                    changed |= m.len() != before;
                } else {
                    let s = self.subst(term.ty, &m);
                    if !self.mentions(s, &tps, 0) {
                        m.insert(tp, s);
                        changed = true;
                    }
                }
            }
            if !changed {
                break;
            }
        }
        // Untyped constants bind remaining bare type parameters.
        for (i, &a) in args.iter().enumerate() {
            if let Some(p) = param_for(i, self) {
                if let Type::TypeParam(o) = *self.ty(p) {
                    if tps.contains(&o)
                        && !m.contains_key(&o)
                        && self.is_untyped(a)
                        && a != self.u.untyped_nil
                    {
                        let dt = self.default_type(a);
                        m.insert(o, dt);
                    }
                }
            }
        }
        m
    }
}
