//! Public queries for xref and the Tauri commands.

use super::*;
use crate::lang::go::syntax::{walk, Decl, Span, Spec};
use serde::Serialize;

pub type ObjectId = ObjId;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DefLocation {
    pub path: String,
    /// Declaring identifier (UTF-8 bytes); the import path literal for
    /// unaliased imports.
    pub span: Span,
    pub kind: &'static str,
    pub name: String,
    pub external: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hover {
    pub signature: String,
    pub type_string: String,
    pub doc: String,
}

/// Stable identity of an object across reloads.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjKey {
    pub path: String,
    pub offset: u32,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct ObjectInfo {
    pub name: String,
    pub kind: &'static str,
    pub def: Option<DefLocation>,
    pub pkg_path: String,
    /// Methods: the receiver's named type (pointer stripped) or the
    /// declaring interface of an interface method.
    pub recv: Option<ObjectId>,
    pub is_interface: bool,
    pub exported: bool,
    /// Declared inside a function (locals, params, labels, local types).
    pub local: bool,
    /// Enclosing top-level declaration of locals: (file, span).
    pub scope_span: Option<(String, Span)>,
}

#[derive(Clone, Debug)]
pub struct PackageInfo {
    pub dir: PathBuf,
    pub import_path: String,
    pub name: String,
    pub files: Vec<PathBuf>,
    pub external: bool,
    pub imports: Vec<String>,
    pub test_imports: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct MethodInfo {
    pub name: String,
    pub obj: ObjectId,
    pub signature: String,
    pub pointer_recv: bool,
    /// Only in the method set of the pointer type.
    pub needs_pointer: bool,
    pub depth: u32,
}

pub use super::lookup::Implements;

/// Span of the identifier or import path literal starting at pos.
fn token_span(src: &str, pos: u32) -> Span {
    let b = src.as_bytes();
    let mut i = pos as usize;
    if b.get(i) == Some(&b'"') || b.get(i) == Some(&b'`') {
        let q = b[i];
        i += 1;
        while i < b.len() && b[i] != q && b[i] != b'\n' {
            i += if b[i] == b'\\' { 2 } else { 1 };
        }
        return Span::new(pos, (i + 1).min(b.len()) as u32);
    }
    let rest = &src[i.min(src.len())..];
    let len: usize = rest
        .char_indices()
        .take_while(|(_, c)| c.is_alphanumeric() || *c == '_')
        .last()
        .map(|(j, c)| j + c.len_utf8())
        .unwrap_or(0);
    Span::new(pos, pos + len as u32)
}

impl Checker {
    pub(crate) fn kind_str(&self, o: ObjId) -> &'static str {
        let ob = self.obj(o);
        match ob.kind {
            ObjKind::Var => "var",
            ObjKind::Param => "param",
            ObjKind::Field => "field",
            ObjKind::Const => "const",
            ObjKind::TypeName => match ob.ty.map(|t| self.ty(t)) {
                Some(Type::TypeParam(_)) => "typeparam",
                _ => "type",
            },
            ObjKind::Func if ob.recv.is_some() || self.iface_owner.contains_key(&o) => "method",
            ObjKind::Func => "func",
            ObjKind::PkgName => "pkgname",
            ObjKind::Label => "label",
            ObjKind::Builtin => "builtin",
            ObjKind::Nil => "nil",
        }
    }

    /// The declaration in GOROOT/src/builtin for a universe object.
    fn builtin_decl(&mut self, o: ObjId) -> Option<ObjId> {
        if self.obj(o).file.is_some() {
            return None;
        }
        let file = self.query_file.clone();
        let root = match file {
            Some(f) => self.goroot_for(&f),
            None => (self.env)("GOROOT"),
        }?;
        let pid = match self.builtin_pkg.get(&root) {
            Some(p) => *p,
            None => {
                let dir = root.join("src").join("builtin");
                let p = self.load_package(&dir, Variant::Lib, false, None, Some("builtin"), true);
                self.builtin_pkg.insert(root, p);
                p
            }
        }?;
        let name = self.obj(o).name.clone();
        if self.obj(o).kind == ObjKind::Func {
            // error.Error: the method inside builtin's type error interface.
            let e = self.pkg(pid).scope.get("error").copied()?;
            let t = self.obj_type(e);
            return self
                .iface_method_list(t)
                .into_iter()
                .find(|m| m.name == name)
                .map(|m| m.obj);
        }
        self.pkg(pid).scope.get(&name).copied()
    }

    /// gopls shows grouped builtin constants as their whole declaration.
    fn builtin_signature(&mut self, shown: ObjId, cur: Option<PkgId>) -> String {
        let ob = self.obj(shown).clone();
        if let (ObjKind::Const, Some(fid), Origin::Spec { decl, .. }) =
            (ob.kind, ob.file, ob.origin)
        {
            let f = self.file(fid);
            if let Some(Decl::Gen(g)) = f.ast.decls.get(decl as usize) {
                if g.grouped {
                    return g.span.text(&f.src).to_string();
                }
            }
        }
        let _ = cur;
        // Builtin declarations read unqualified, as in builtin.go.
        let s = self.object_signature(shown, ob.pkg, None, None);
        if ob.kind == ObjKind::Func {
            s.replace("IntegerType", "int")
        } else {
            s
        }
    }

    pub(crate) fn def_location(&mut self, o: ObjId) -> Option<DefLocation> {
        let target = match self.builtin_decl(o) {
            Some(b) => b,
            None => o,
        };
        let ob = self.obj(target).clone();
        let fid = ob.file?;
        let f = self.file(fid);
        let span = token_span(&f.src, ob.pos);
        let external = ob.pkg.is_some_and(|p| self.pkg(p).external);
        Some(DefLocation {
            path: f.path.to_string_lossy().to_string(),
            span,
            kind: self.kind_str(o),
            name: self.obj(o).name.clone(),
            external,
        })
    }

    /// Object declared or referenced at a byte offset of a file.
    pub fn object_at(&mut self, file: &Path, offset: u32) -> Option<ObjectId> {
        let fid = self.package_for_file(file)?;
        self.check_file(fid);
        let f = self.file(fid);
        let info = &self.infos[fid.0 as usize];
        if let Some(id) = walk::ident_at(&f.ast, offset) {
            let pos = id.span.start;
            return info.uses.get(&pos).or_else(|| info.defs.get(&pos)).copied();
        }
        for imp in f.ast.imports() {
            if imp.path.span.contains(offset) {
                return info.uses.get(&imp.path.span.start).copied();
            }
        }
        None
    }

    pub fn definition_at(&mut self, file: &Path, offset: u32) -> Option<DefLocation> {
        let o = self.object_at(file, offset)?;
        self.def_location(o)
    }

    fn doc_of(&mut self, o: ObjId) -> String {
        let ob = self.obj(o).clone();
        if ob.kind == ObjKind::PkgName {
            let Some(p) = self.import_target(o) else {
                return String::new();
            };
            for fid in self.pkg(p).files.clone() {
                let f = self.file(fid);
                if f.ast.doc.is_some() {
                    return f.ast.doc_text(f.ast.doc);
                }
            }
            return String::new();
        }
        let Some(fid) = ob.file else {
            return String::new();
        };
        let f = self.file(fid);
        f.ast.doc_text(ob.doc)
    }

    pub fn hover_at(&mut self, file: &Path, offset: u32) -> Option<Hover> {
        let o = self.object_at(file, offset)?;
        let fid = self.package_for_file(file)?;
        let cur = Some(self.file(fid).pkg);
        let f = self.file(fid);
        let pos = walk::ident_at(&f.ast, offset).map(|i| i.span.start);
        let (inst, recv) = match pos {
            Some(p) => {
                let info = &self.infos[fid.0 as usize];
                self.hover_promoted = info.promoted.contains(&p);
                (info.inst.get(&p).copied(), info.recv_inst.get(&p).cloned())
            }
            None => (None, None),
        };
        let shown = self.builtin_decl(o).unwrap_or(o);
        let signature = if self.obj(o).kind == ObjKind::Builtin && shown == o {
            format!("func {}", self.obj(o).name)
        } else if shown != o {
            self.builtin_signature(shown, cur)
        } else {
            self.object_signature(shown, cur, inst, recv.as_deref())
        };
        let t = match self.obj(o).kind {
            ObjKind::PkgName | ObjKind::Label | ObjKind::Builtin => String::new(),
            _ => {
                let t = inst.unwrap_or_else(|| self.obj_type(o));
                self.type_string(t, cur)
            }
        };
        self.hover_promoted = false;
        let doc = self.doc_of(shown);
        Some(Hover {
            signature,
            type_string: t,
            doc,
        })
    }

    pub fn object_key(&self, o: ObjectId) -> ObjKey {
        let ob = self.obj(o);
        let path = ob
            .file
            .map(|f| self.files[f.0 as usize].path.to_string_lossy().to_string())
            .unwrap_or_default();
        ObjKey {
            path,
            offset: ob.pos,
            name: ob.name.clone(),
        }
    }

    pub fn object_by_key(&mut self, key: &ObjKey) -> Option<ObjectId> {
        if key.path.is_empty() {
            return self.universe.get(&key.name).copied();
        }
        let fid = self.package_for_file(Path::new(&key.path))?;
        self.check_file(fid);
        let o = self.infos[fid.0 as usize].defs.get(&key.offset).copied()?;
        (self.obj(o).name == key.name || self.obj(o).kind == ObjKind::PkgName).then_some(o)
    }

    pub fn object(&mut self, o: ObjectId) -> ObjectInfo {
        let ob = self.obj(o).clone();
        let def = self.def_location(o);
        let pkg_path = ob.pkg.map(|p| self.pkg(p).path.clone()).unwrap_or_default();
        let recv = ob
            .recv
            .and_then(|r| r.base)
            .or_else(|| self.iface_owner.get(&o).copied());
        let is_interface = ob.kind == ObjKind::TypeName && {
            let t = self.obj_type(o);
            !matches!(self.ty(t), Type::TypeParam(_)) && self.is_interface_type(t)
        };
        let scope = self.local_scope.get(&o).copied();
        let scope_span = scope.and_then(|(s, e)| {
            let fid = ob.file?;
            Some((
                self.files[fid.0 as usize]
                    .path
                    .to_string_lossy()
                    .to_string(),
                Span::new(s, e),
            ))
        });
        ObjectInfo {
            name: ob.name.clone(),
            kind: self.kind_str(o),
            def,
            pkg_path,
            recv,
            is_interface,
            exported: collect::is_exported(&ob.name),
            local: scope.is_some(),
            scope_span,
        }
    }

    pub(crate) fn is_interface_type(&mut self, t: TypeId) -> bool {
        let u = self.underlying(t);
        matches!(self.ty(u), Type::Interface(_))
    }

    /// Every resolved identifier of a file: declarations and uses.
    pub fn file_uses(&mut self, file: &Path) -> Vec<(Span, ObjectId)> {
        let Some(fid) = self.package_for_file(file) else {
            return Vec::new();
        };
        self.check_file(fid);
        let f = self.file(fid);
        let info = &self.infos[fid.0 as usize];
        let mut out: Vec<(Span, ObjectId)> = info
            .defs
            .iter()
            .filter(|(p, _)| !info.uses.contains_key(p))
            .chain(info.uses.iter())
            .map(|(&p, &o)| (token_span(&f.src, p), o))
            .collect();
        // Embedded fields are both a field declaration and a type use.
        for (&p, &o) in &info.defs {
            if info.uses.contains_key(&p) && self.obj(o).embedded {
                out.push((token_span(&f.src, p), o));
            }
        }
        out.sort_by_key(|(s, o)| (s.start, o.0));
        out
    }

    pub fn package_of(&mut self, file: &Path) -> Option<PackageInfo> {
        let fid = self.package_for_file(file)?;
        let pid = self.file(fid).pkg;
        Some(self.package_info(pid))
    }

    fn package_info(&self, pid: PkgId) -> PackageInfo {
        let p = self.pkg(pid);
        let mut imports = Vec::new();
        let mut test_imports = Vec::new();
        for &fid in &p.files {
            let f = &self.files[fid.0 as usize];
            let test = f.path.to_string_lossy().ends_with("_test.go");
            for imp in f.ast.imports() {
                let v = imp.path_value();
                let list = if test {
                    &mut test_imports
                } else {
                    &mut imports
                };
                if !list.contains(&v) {
                    list.push(v);
                }
            }
        }
        imports.sort();
        test_imports.sort();
        PackageInfo {
            dir: p.dir.clone(),
            import_path: p.path.clone(),
            name: p.name.clone(),
            files: p
                .files
                .iter()
                .map(|f| self.files[f.0 as usize].path.clone())
                .collect(),
            external: p.external,
            imports,
            test_imports,
        }
    }

    /// Top-level defined (non-alias) type names of a package directory.
    pub fn package_type_names(&mut self, dir: &Path) -> Vec<ObjectId> {
        let dir = path_key(dir);
        let pid = match self.pkg_index.get(&(dir.clone(), Variant::Lib)).copied() {
            Some(p) if !self.pkg(p).dead => p,
            _ => {
                let external = self.is_external_dir(&dir);
                match self.load_package(&dir, Variant::Lib, !external, None, None, external) {
                    Some(p) => p,
                    None => return Vec::new(),
                }
            }
        };
        let mut out: Vec<ObjId> = self
            .pkg(pid)
            .scope
            .values()
            .copied()
            .filter(|&o| self.obj(o).kind == ObjKind::TypeName && !self.obj(o).alias)
            .collect();
        out.sort_by_key(|&o| (self.obj(o).file, self.obj(o).pos));
        out
    }

    fn method_infos(
        &mut self,
        entries: Vec<lookup::MSetEntry>,
        cur: Option<PkgId>,
    ) -> Vec<MethodInfo> {
        entries
            .into_iter()
            .map(|e| MethodInfo {
                signature: self.object_signature(e.obj, cur, None, None),
                pointer_recv: self.obj(e.obj).recv.is_some_and(|r| r.pointer),
                name: e.name,
                obj: e.obj,
                needs_pointer: e.needs_ptr,
                depth: e.depth,
            })
            .collect()
    }

    /// Method set of a named type (or of its pointer), promoted ones included.
    pub fn method_set(&mut self, type_name: ObjectId, pointer: bool) -> Vec<MethodInfo> {
        let mut t = self.obj_type(type_name);
        if pointer {
            t = self.intern(Type::Pointer(t));
        }
        let entries = self.method_set_of(t);
        let cur = self.obj(type_name).pkg;
        self.method_infos(entries, cur)
    }

    /// method_set without rendered signatures: (name, method, needs pointer).
    pub fn method_set_ids(
        &mut self,
        type_name: ObjectId,
        pointer: bool,
    ) -> Vec<(String, ObjectId, bool)> {
        let mut t = self.obj_type(type_name);
        if pointer {
            t = self.intern(Type::Pointer(t));
        }
        self.method_set_of(t)
            .into_iter()
            .map(|e| (e.name, e.obj, e.needs_ptr))
            .collect()
    }

    /// interface_methods without rendered signatures: (name, method).
    pub fn interface_method_ids(&mut self, iface: ObjectId) -> Vec<(String, ObjectId)> {
        let t = self.obj_type(iface);
        self.iface_method_list(t)
            .into_iter()
            .map(|m| (m.name, m.obj))
            .collect()
    }

    /// The interface type (named or literal) declaring an interface method.
    fn owner_iface_type(&mut self, method: ObjectId) -> Option<TypeId> {
        if let Some(&owner) = self.iface_owner.get(&method) {
            return Some(self.obj_type(owner));
        }
        self.iface_of_method.get(&method).copied()
    }

    /// Methods (embedded included) of the interface declaring an interface
    /// method; empty for other methods.
    pub fn owner_interface_methods(&mut self, method: ObjectId) -> Vec<(String, ObjectId)> {
        let Some(t) = self.owner_iface_type(method) else {
            return Vec::new();
        };
        self.iface_method_list(t)
            .into_iter()
            .map(|m| (m.name, m.obj))
            .collect()
    }

    /// Whether type name ty (or *ty) implements the interface declaring method.
    pub fn implements_owner(&mut self, ty: ObjectId, method: ObjectId) -> Implements {
        let Some(i) = self.owner_iface_type(method) else {
            return Implements::No;
        };
        let t = self.obj_type(ty);
        if self.is_interface_type(t) && self.identical(t, i) {
            return Implements::No;
        }
        self.implements_type(t, i)
    }

    /// Methods of an interface type name, embedded interfaces included.
    pub fn interface_methods(&mut self, iface: ObjectId) -> Vec<MethodInfo> {
        let t = self.obj_type(iface);
        let entries: Vec<lookup::MSetEntry> = self
            .iface_method_list(t)
            .into_iter()
            .map(|m| lookup::MSetEntry {
                name: m.name,
                obj: m.obj,
                ty: m.ty,
                needs_ptr: false,
                depth: 0,
            })
            .collect();
        let cur = self.obj(iface).pkg;
        self.method_infos(entries, cur)
    }

    /// Whether type name ty (or *ty) implements interface type name iface.
    pub fn implements(&mut self, ty: ObjectId, iface: ObjectId) -> Implements {
        let t = self.obj_type(ty);
        let i = self.obj_type(iface);
        if ty == iface {
            return Implements::No;
        }
        self.implements_type(t, i)
    }

    /// Whether two method objects have identical signatures (receiver ignored).
    pub fn same_signature(&mut self, a: ObjectId, b: ObjectId) -> bool {
        let ta = self.obj_type(a);
        let tb = self.obj_type(b);
        self.identical(ta, tb)
    }
}

#[allow(unused_imports)]
use Decl as _Decl;
#[allow(unused_imports)]
use Spec as _Spec;
