//! Reading-oriented Go type checker on top of syntax/.
//!
//! It answers navigation questions (definition, hover, object identity,
//! method sets, implements) from source on disk only: packages are found
//! with modules.rs, parsed with syntax/ and typed lazily. Package-level
//! objects get their types on first use; a file's bodies are checked when
//! that file is queried. No diagnostics are produced: anything that does not
//! type-check degrades to an invalid type instead of an error.
//!
//! Identity: objects and types live in arenas owned by Checker. Named types
//! are identified by their declaring object (plus type arguments);
//! identical() handles the structural cases. ObjIds stay valid until the
//! package owning them is invalidated; ObjKey (file + name offset) is stable.

#![allow(dead_code)]

mod api;
mod collect;
mod env;
mod expr;
mod infer;
mod load;
mod lookup;
mod render;
mod stmt;
mod ty;
mod universe;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_env;
#[cfg(test)]
mod tests_generics;
#[cfg(test)]
mod tests_goroot;

pub use api::*;
#[allow(unused_imports)]
pub use env::{file_go_env, file_only_env, EnvSources};
pub(crate) use load::constraint_of;
pub use ty::*;

use crate::lang::go::syntax::{self, ExprId};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, SystemTime};

/// go env lookup (GOROOT, GOMODCACHE, ...). Injected so tests never run go.
pub type GoEnv = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PkgId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FileId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ObjKind {
    Var,
    Param,
    Field,
    Const,
    TypeName,
    Func,
    PkgName,
    Label,
    Builtin,
    Nil,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Builtin {
    Append,
    Cap,
    Clear,
    Close,
    Complex,
    Copy,
    Delete,
    Imag,
    Len,
    Make,
    Max,
    Min,
    New,
    Panic,
    Print,
    Println,
    Real,
    Recover,
}

/// Where an object's type comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    /// Predeclared, or typed when created (locals, fields, params).
    Fixed,
    /// Top-level const/var/type spec: Decl::Gen index, spec index, name index.
    Spec { decl: u32, spec: u32, name: u32 },
    /// Top-level func or method: Decl::Func index.
    Func { decl: u32 },
    /// Import spec: decl and spec index.
    Import { decl: u32, spec: u32 },
}

#[derive(Clone, Debug)]
pub struct Object {
    pub kind: ObjKind,
    pub name: String,
    pub pkg: Option<PkgId>,
    pub file: Option<FileId>,
    /// Byte offset of the declaring identifier (0 for universe objects).
    pub pos: u32,
    pub ty: Option<TypeId>,
    pub origin: Origin,
    /// 0 untyped, 1 resolving (cycle guard), 2 done.
    pub state: u8,
    /// Methods: receiver base type name and pointer receiver.
    pub recv: Option<Recv>,
    pub builtin: Option<Builtin>,
    /// Embedded struct field.
    pub embedded: bool,
    /// Type alias (type A = B).
    pub alias: bool,
    /// Constant value when it was evaluated.
    pub value: Option<ConstVal>,
    /// Span of the declaring construct, for hover rendering (start, end).
    pub decl_span: (u32, u32),
    /// Doc (or line) comment in the declaring file.
    pub doc: Option<syntax::CommentId>,
    /// Struct field tag as written.
    pub tag: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Recv {
    pub base: Option<ObjId>,
    pub pointer: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ConstVal {
    Int(i128),
    Float(f64),
    Str(String),
    Bool(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Variant {
    /// Library files only.
    Lib,
    /// Library files plus in-package _test.go files.
    Test,
    /// The external test package (package foo_test).
    XTest,
    /// A file excluded by build constraints (or ignore tags), opened
    /// directly: its package as seen from that file, kept apart from Lib.
    Forced,
}

pub struct Package {
    pub dir: PathBuf,
    pub path: String,
    pub name: String,
    pub external: bool,
    pub variant: Variant,
    pub files: Vec<FileId>,
    pub scope: HashMap<String, ObjId>,
    /// Methods by receiver base type name object.
    pub methods: HashMap<ObjId, Vec<ObjId>>,
    /// Bodies were parsed.
    pub bodies: bool,
    pub stamps: Vec<(PathBuf, Option<SystemTime>)>,
    pub checked_at: Instant,
    pub deps: HashSet<PkgId>,
    pub dead: bool,
    /// File included even though its build constraints exclude it.
    pub forced: Option<PathBuf>,
}

pub struct SourceFile {
    pub path: PathBuf,
    pub src: String,
    pub ast: syntax::File,
    pub pkg: PkgId,
    /// Import name objects (PkgName), one per import spec ("_" included).
    pub imports: Vec<ObjId>,
    /// Dot imports among them.
    pub dot_imports: Vec<ObjId>,
}

#[derive(Default)]
pub struct FileInfo {
    /// Declaring identifiers by start offset.
    pub defs: HashMap<u32, ObjId>,
    /// Referring identifiers by start offset.
    pub uses: HashMap<u32, ObjId>,
    pub types: HashMap<ExprId, TypeId>,
    /// Instantiated signatures of generic callees, by identifier offset.
    pub inst: HashMap<u32, TypeId>,
    /// Receiver type arguments of methods selected on generic instances.
    pub recv_inst: HashMap<u32, Vec<TypeId>>,
    /// Selectors that reached a promoted field or method.
    pub promoted: HashSet<u32>,
    pub checked: bool,
}

#[derive(Default)]
pub struct NamedInfo {
    pub tparams: Vec<ObjId>,
    pub underlying: Option<TypeId>,
    pub header_done: bool,
    pub resolving: bool,
}

pub struct Checker {
    pub(crate) workspace: String,
    pub(crate) env: GoEnv,
    pub(crate) goos: String,
    pub(crate) goarch: String,
    pub(crate) types: Vec<Type>,
    pub(crate) intern: HashMap<Type, TypeId>,
    pub(crate) objs: Vec<Object>,
    pub(crate) pkgs: Vec<Package>,
    pub(crate) pkg_index: HashMap<(PathBuf, Variant), PkgId>,
    pub(crate) files: Vec<Arc<SourceFile>>,
    pub(crate) infos: Vec<FileInfo>,
    pub(crate) file_index: HashMap<PathBuf, FileId>,
    pub(crate) overlays: HashMap<PathBuf, String>,
    pub(crate) named: HashMap<ObjId, NamedInfo>,
    /// Type parameters of generic funcs and methods (receiver ones first).
    pub(crate) func_tparams: HashMap<ObjId, Vec<ObjId>>,
    /// Constraint of each type parameter.
    pub(crate) constraints: HashMap<ObjId, TypeId>,
    pub(crate) import_targets: HashMap<ObjId, Option<PkgId>>,
    pub(crate) import_cache: HashMap<(PathBuf, String), Option<(PathBuf, bool, Option<String>)>>,
    /// Lazily built file scopes: import names (real package names).
    pub(crate) file_scopes: HashMap<FileId, HashMap<String, ObjId>>,
    pub(crate) inst_under: HashMap<TypeId, TypeId>,
    /// Named interface declaring an interface method object.
    pub(crate) iface_owner: HashMap<ObjId, ObjId>,
    /// Methods declared in interface types (named or literal).
    pub(crate) iface_methods: HashSet<ObjId>,
    /// Interface type (named underlying or literal) declaring each interface method.
    pub(crate) iface_of_method: HashMap<ObjId, TypeId>,
    /// Enclosing top-level decl span of local objects (file, start, end).
    pub(crate) local_scope: HashMap<ObjId, (u32, u32)>,
    pub(crate) universe: HashMap<String, ObjId>,
    /// Package builtin of each GOROOT.
    pub(crate) builtin_pkg: HashMap<PathBuf, Option<PkgId>>,
    /// GOROOT selected for a package directory (go.mod toolchain rules).
    pub(crate) goroot_cache: HashMap<PathBuf, Option<PathBuf>>,
    /// File of the query being answered (selects the GOROOT for builtins).
    pub(crate) query_file: Option<PathBuf>,
    pub(crate) u: universe::Common,
    /// Set while rendering a hover reached through embedding (no tags).
    pub(crate) hover_promoted: bool,
    /// Nesting of lazy object typing (stack guard).
    pub(crate) type_depth: u32,
}

impl Checker {
    pub(crate) fn obj(&self, id: ObjId) -> &Object {
        &self.objs[id.0 as usize]
    }

    pub(crate) fn obj_mut(&mut self, id: ObjId) -> &mut Object {
        &mut self.objs[id.0 as usize]
    }

    pub(crate) fn file(&self, id: FileId) -> Arc<SourceFile> {
        self.files[id.0 as usize].clone()
    }

    pub(crate) fn pkg(&self, id: PkgId) -> &Package {
        &self.pkgs[id.0 as usize]
    }

    /// Structure of a type; aliases are transparent.
    pub(crate) fn ty(&self, id: TypeId) -> &Type {
        let mut t = &self.types[id.0 as usize];
        let mut n = 0;
        while let Type::Alias(_, target) = t {
            t = &self.types[target.0 as usize];
            n += 1;
            if n > 32 {
                break;
            }
        }
        t
    }

    /// The type as written, alias uses included.
    pub(crate) fn raw_ty(&self, id: TypeId) -> &Type {
        &self.types[id.0 as usize]
    }

    pub(crate) fn intern(&mut self, t: Type) -> TypeId {
        if let Some(&id) = self.intern.get(&t) {
            return id;
        }
        let id = TypeId(self.types.len() as u32);
        self.types.push(t.clone());
        self.intern.insert(t, id);
        id
    }

    pub(crate) fn new_obj(&mut self, o: Object) -> ObjId {
        let id = ObjId(self.objs.len() as u32);
        self.objs.push(o);
        id
    }

    pub(crate) fn record_def(&mut self, file: FileId, pos: u32, obj: ObjId) {
        self.infos[file.0 as usize].defs.insert(pos, obj);
    }

    pub(crate) fn record_use(&mut self, file: FileId, pos: u32, obj: ObjId) {
        self.infos[file.0 as usize].uses.insert(pos, obj);
    }

    pub(crate) fn record_type(&mut self, file: FileId, e: ExprId, t: TypeId) {
        self.infos[file.0 as usize].types.insert(e, t);
    }
}

/// Template for a new object; callers fill in the rest.
pub(crate) fn object(
    kind: ObjKind,
    name: &str,
    pkg: Option<PkgId>,
    file: Option<FileId>,
    pos: u32,
) -> Object {
    Object {
        kind,
        name: name.to_string(),
        pkg,
        file,
        pos,
        ty: None,
        origin: Origin::Fixed,
        state: 0,
        recv: None,
        builtin: None,
        embedded: false,
        alias: false,
        value: None,
        decl_span: (0, 0),
        doc: None,
        tag: None,
    }
}

pub(crate) fn path_key(p: &Path) -> PathBuf {
    dunce::canonicalize(&p).unwrap_or_else(|_| p.to_path_buf())
}
