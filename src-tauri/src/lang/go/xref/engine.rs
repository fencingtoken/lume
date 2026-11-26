//! The narrow view of the type checker that xref needs.
//!
//! xref talks to types::Checker only through this trait, so the service,
//! the cancellation logic and the cross-package scans do not depend on the
//! checker's internal representation. Object handles (Obj) are only valid
//! until the next set_overlay/invalidate/clear; Key is the stable identity
//! (declaring file, byte offset of the name, name) used to match references.

use crate::lang::go::syntax::Span;
use std::path::{Path, PathBuf};

/// Opaque per-snapshot object handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Obj(pub u32);

/// Stable object identity across invalidations.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Key {
    pub path: String,
    pub offset: u32,
    pub name: String,
}

/// A declaration site: name identifier span in UTF-8 bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Def {
    pub path: String,
    pub span: Span,
    pub kind: &'static str,
    pub name: String,
    pub external: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HoverInfo {
    pub signature: String,
    pub type_string: String,
    pub doc: String,
}

#[derive(Clone, Debug)]
pub struct ObjInfo {
    pub key: Option<Key>,
    pub name: String,
    pub kind: &'static str,
    pub def: Option<Def>,
    pub pkg_path: String,
    /// Named receiver type of a method (pointer stripped).
    pub recv: Option<Obj>,
    pub is_interface: bool,
    pub exported: bool,
    /// Local to a function: var, param, label, type param.
    pub local: bool,
    /// Enclosing function declaration of a local.
    pub scope: Option<(PathBuf, Span)>,
}

#[derive(Clone, Debug, Default)]
pub struct Pkg {
    pub dir: PathBuf,
    pub import_path: String,
    pub name: String,
    pub files: Vec<PathBuf>,
    pub external: bool,
    pub imports: Vec<String>,
    pub test_imports: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Method {
    pub name: String,
    pub obj: Obj,
    pub pointer_recv: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Implements {
    No,
    Value,
    PointerOnly,
}

pub trait Engine: Send {
    fn set_overlay(&mut self, path: &Path, text: Option<String>);
    fn object_at(&mut self, file: &Path, offset: u32) -> Option<Obj>;
    fn definition_at(&mut self, file: &Path, offset: u32) -> Option<Def>;
    fn hover_at(&mut self, file: &Path, offset: u32) -> Option<HoverInfo>;
    fn info(&mut self, obj: Obj) -> Option<ObjInfo>;
    fn object_by_key(&mut self, key: &Key) -> Option<Obj>;
    fn file_uses(&mut self, file: &Path) -> Vec<(Span, Obj)>;
    fn package_of(&mut self, file: &Path) -> Option<Pkg>;
    fn package_type_names(&mut self, dir: &Path) -> Vec<Obj>;
    fn method_set(&mut self, type_name: Obj, pointer: bool) -> Vec<Method>;
    fn interface_methods(&mut self, iface: Obj) -> Vec<Method>;
    fn implements(&mut self, ty: Obj, iface: Obj) -> Implements;
    fn loaded_packages(&mut self) -> Vec<PathBuf>;
    fn invalidate(&mut self, path: &Path);
    fn clear(&mut self);
    /// Methods of the (named or literal) interface declaring an interface
    /// method; empty for concrete methods.
    fn owner_interface_methods(&mut self, _method: Obj) -> Vec<Method> {
        Vec::new()
    }
    /// Whether type name ty (or *ty) implements the interface declaring method.
    fn implements_owner(&mut self, _ty: Obj, _method: Obj) -> Implements {
        Implements::No
    }
    /// The go env lookup the engine resolves imports with.
    fn go_env(&self) -> Option<std::sync::Arc<super::index::EnvFn>> {
        None
    }
}

/// Placeholder until the checker is wired in: answers nothing.
#[derive(Default)]
pub struct NullEngine;

impl Engine for NullEngine {
    fn set_overlay(&mut self, _: &Path, _: Option<String>) {}
    fn object_at(&mut self, _: &Path, _: u32) -> Option<Obj> {
        None
    }
    fn definition_at(&mut self, _: &Path, _: u32) -> Option<Def> {
        None
    }
    fn hover_at(&mut self, _: &Path, _: u32) -> Option<HoverInfo> {
        None
    }
    fn info(&mut self, _: Obj) -> Option<ObjInfo> {
        None
    }
    fn object_by_key(&mut self, _: &Key) -> Option<Obj> {
        None
    }
    fn file_uses(&mut self, _: &Path) -> Vec<(Span, Obj)> {
        Vec::new()
    }
    fn package_of(&mut self, _: &Path) -> Option<Pkg> {
        None
    }
    fn package_type_names(&mut self, _: &Path) -> Vec<Obj> {
        Vec::new()
    }
    fn method_set(&mut self, _: Obj, _: bool) -> Vec<Method> {
        Vec::new()
    }
    fn interface_methods(&mut self, _: Obj) -> Vec<Method> {
        Vec::new()
    }
    fn implements(&mut self, _: Obj, _: Obj) -> Implements {
        Implements::No
    }
    fn loaded_packages(&mut self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn invalidate(&mut self, _: &Path) {}
    fn clear(&mut self) {}
}
