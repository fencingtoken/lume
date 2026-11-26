//! Field and method lookup through embedding, method sets, interface
//! method lists and the implements relation.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelKind {
    Field,
    Method,
}

#[derive(Clone, Copy, Debug)]
pub struct Selection {
    pub obj: ObjId,
    pub kind: SelKind,
    /// Field type, or method signature with receiver type arguments applied.
    pub ty: TypeId,
    /// Reached through a pointer (auto-deref) somewhere on the path.
    pub indirect: bool,
    pub depth: u32,
    /// Method with a pointer receiver.
    pub ptr_recv: bool,
    /// Named type declaring the method (instance args included).
    pub recv: Option<TypeId>,
}

#[derive(Clone, Debug)]
pub struct MSetEntry {
    pub name: String,
    pub obj: ObjId,
    pub ty: TypeId,
    /// Only in the method set of *T (pointer receiver, no pointer on path).
    pub needs_ptr: bool,
    pub depth: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Implements {
    No,
    /// T itself implements the interface.
    Value,
    /// Only *T does.
    Pointer,
}

impl Checker {
    /// Declared methods of a named type.
    pub(crate) fn methods_of(&self, named: ObjId) -> Vec<ObjId> {
        let Some(pid) = self.obj(named).pkg else {
            return Vec::new();
        };
        self.pkg(pid)
            .methods
            .get(&named)
            .cloned()
            .unwrap_or_default()
    }

    /// Signature of a method with receiver type parameters bound to args.
    pub(crate) fn method_sig_for(&mut self, m: ObjId, args: &[TypeId]) -> TypeId {
        let sig = self.obj_type(m);
        if args.is_empty() {
            return sig;
        }
        let tps = self.func_tparams.get(&m).cloned().unwrap_or_default();
        let map: HashMap<ObjId, TypeId> = tps.into_iter().zip(args.iter().copied()).collect();
        self.subst(sig, &map)
    }

    fn deref(&self, t: TypeId) -> (TypeId, bool) {
        match self.ty(t) {
            Type::Pointer(b) => (*b, true),
            _ => (t, false),
        }
    }

    /// Methods of an interface type including embedded ones, sorted by name.
    pub(crate) fn iface_method_list(&mut self, t: TypeId) -> Vec<IMethod> {
        let mut out: Vec<IMethod> = Vec::new();
        self.collect_iface(t, &mut out, 0);
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    fn collect_iface(&mut self, t: TypeId, out: &mut Vec<IMethod>, d: u32) {
        if d > 12 {
            return;
        }
        let t = match *self.ty(t) {
            Type::TypeParam(p) => match self.constraints.get(&p) {
                Some(&c) => c,
                None => return,
            },
            _ => t,
        };
        let u = self.underlying(t);
        let Type::Interface(it) = self.ty(u).clone() else {
            return;
        };
        for m in it.methods {
            if !out.iter().any(|x| x.name == m.name) {
                out.push(m);
            }
        }
        for e in it.embeds {
            self.collect_iface(e, out, d + 1);
        }
    }

    fn is_interface(&mut self, t: TypeId) -> bool {
        let u = self.underlying(t);
        matches!(self.ty(u), Type::Interface(_))
    }

    /// x.name for a value of type t: fields and methods, promoted through
    /// embedded fields (shallowest depth wins, ties are ambiguous).
    pub(crate) fn lookup_field_or_method(&mut self, t: TypeId, name: &str) -> Option<Selection> {
        let (start, ptr) = self.deref(t);
        let mut current: Vec<(TypeId, bool)> = vec![(start, ptr)];
        let mut seen: HashSet<TypeId> = HashSet::new();
        for depth in 0..10u32 {
            let mut found: Vec<Selection> = Vec::new();
            let mut next: Vec<(TypeId, bool)> = Vec::new();
            for (typ, ind) in current {
                if !seen.insert(typ) {
                    continue;
                }
                if let Type::Named(o, args) = self.ty(typ).clone() {
                    for m in self.methods_of(o) {
                        if self.obj(m).name == name {
                            let ty = self.method_sig_for(m, &args);
                            let ptr_recv = self.obj(m).recv.is_some_and(|r| r.pointer);
                            found.push(Selection {
                                obj: m,
                                kind: SelKind::Method,
                                ty,
                                indirect: ind,
                                depth,
                                ptr_recv,
                                recv: Some(typ),
                            });
                        }
                    }
                }
                let u = match *self.ty(typ) {
                    Type::TypeParam(_) => {
                        for m in self.iface_method_list(typ) {
                            if m.name == name {
                                found.push(Selection {
                                    obj: m.obj,
                                    kind: SelKind::Method,
                                    ty: m.ty,
                                    indirect: ind,
                                    depth,
                                    ptr_recv: false,
                                    recv: None,
                                });
                            }
                        }
                        match self.core_type(typ) {
                            Some(c) => c,
                            None => continue,
                        }
                    }
                    _ => self.underlying(typ),
                };
                match self.ty(u).clone() {
                    Type::Struct(fields) => {
                        for f in fields {
                            if f.name == name {
                                found.push(Selection {
                                    obj: f.obj,
                                    kind: SelKind::Field,
                                    ty: f.ty,
                                    indirect: ind,
                                    depth,
                                    ptr_recv: false,
                                    recv: None,
                                });
                            }
                            if f.embedded {
                                let (ft, p) = self.deref(f.ty);
                                next.push((ft, ind || p));
                            }
                        }
                    }
                    Type::Interface(_) => {
                        for m in self.iface_method_list(u) {
                            if m.name == name {
                                found.push(Selection {
                                    obj: m.obj,
                                    kind: SelKind::Method,
                                    ty: m.ty,
                                    indirect: ind,
                                    depth,
                                    ptr_recv: false,
                                    recv: None,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            found.dedup_by_key(|s| s.obj);
            match found.len() {
                0 => {}
                1 => return found.pop(),
                _ => return None,
            }
            if next.is_empty() {
                return None;
            }
            current = next;
        }
        None
    }

    /// Method set of t, or of *t with pointer; entries flag what only *T has.
    pub(crate) fn method_set_of(&mut self, t: TypeId) -> Vec<MSetEntry> {
        if self.is_interface(t) {
            return self
                .iface_method_list(t)
                .into_iter()
                .map(|m| MSetEntry {
                    name: m.name,
                    obj: m.obj,
                    ty: m.ty,
                    needs_ptr: false,
                    depth: 0,
                })
                .collect();
        }
        let (start, ptr) = self.deref(t);
        let mut current: Vec<(TypeId, bool)> = vec![(start, ptr)];
        let mut seen: HashSet<TypeId> = HashSet::new();
        let mut taken: HashSet<String> = HashSet::new();
        let mut out: Vec<MSetEntry> = Vec::new();
        for depth in 0..10u32 {
            let mut level: Vec<MSetEntry> = Vec::new();
            let mut fields: HashSet<String> = HashSet::new();
            let mut next: Vec<(TypeId, bool)> = Vec::new();
            for (typ, ind) in current {
                if !seen.insert(typ) {
                    continue;
                }
                if let Type::Named(o, args) = self.ty(typ).clone() {
                    for m in self.methods_of(o) {
                        let name = self.obj(m).name.clone();
                        let ty = self.method_sig_for(m, &args);
                        let ptr_recv = self.obj(m).recv.is_some_and(|r| r.pointer);
                        level.push(MSetEntry {
                            name,
                            obj: m,
                            ty,
                            needs_ptr: ptr_recv && !ind,
                            depth,
                        });
                    }
                }
                let u = self.underlying(typ);
                match self.ty(u).clone() {
                    Type::Struct(fs) => {
                        for f in fs {
                            fields.insert(f.name.clone());
                            if f.embedded {
                                let (ft, p) = self.deref(f.ty);
                                next.push((ft, ind || p));
                            }
                        }
                    }
                    Type::Interface(_) if depth > 0 => {
                        for m in self.iface_method_list(u) {
                            level.push(MSetEntry {
                                name: m.name,
                                obj: m.obj,
                                ty: m.ty,
                                needs_ptr: false,
                                depth,
                            });
                        }
                    }
                    _ => {}
                }
            }
            let mut counts: HashMap<String, usize> = HashMap::new();
            for e in &level {
                *counts.entry(e.name.clone()).or_default() += 1;
            }
            for e in level {
                if taken.contains(&e.name) {
                    continue;
                }
                if counts[&e.name] == 1 && !fields.contains(&e.name) {
                    out.push(e);
                }
            }
            for (n, _) in counts {
                taken.insert(n);
            }
            taken.extend(fields);
            if next.is_empty() {
                break;
            }
            current = next;
        }
        if ptr {
            for e in &mut out {
                e.needs_ptr = false;
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// Whether t (or *t) implements interface iface.
    pub(crate) fn implements_type(&mut self, t: TypeId, iface: TypeId) -> Implements {
        if !self.is_interface(iface) || t == self.u.invalid {
            return Implements::No;
        }
        let want = self.iface_method_list(iface);
        let have = self.method_set_of(t);
        let mut pointer = false;
        for m in &want {
            let Some(h) = have.iter().find(|h| h.name == m.name) else {
                return Implements::No;
            };
            if !self.identical(h.ty, m.ty) {
                return Implements::No;
            }
            pointer |= h.needs_ptr;
        }
        if pointer {
            Implements::Pointer
        } else {
            Implements::Value
        }
    }
}
