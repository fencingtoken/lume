//! Engine implementation over the real types::Checker.

use super::engine::{Def, Engine, HoverInfo, Implements, Key, Method, Obj, ObjInfo, Pkg};
use crate::lang::go::syntax::Span;
use crate::lang::go::types::{self, Checker, DefLocation, GoEnv, ObjKey, ObjectId};
use std::path::{Path, PathBuf};

pub struct CheckerEngine {
    checker: Checker,
    env: GoEnv,
}

impl CheckerEngine {
    pub fn new(workspace: &Path, env: GoEnv) -> CheckerEngine {
        CheckerEngine {
            checker: Checker::new(&workspace.to_string_lossy(), env.clone()),
            env,
        }
    }
}

fn id(o: Obj) -> ObjectId {
    types::ObjId(o.0)
}

fn obj(o: ObjectId) -> Obj {
    Obj(o.0)
}

fn def(d: DefLocation) -> Def {
    Def {
        path: d.path,
        span: d.span,
        kind: d.kind,
        name: d.name,
        external: d.external,
    }
}

impl Engine for CheckerEngine {
    fn set_overlay(&mut self, path: &Path, text: Option<String>) {
        self.checker.set_overlay(path, text);
    }
    fn object_at(&mut self, file: &Path, offset: u32) -> Option<Obj> {
        self.checker.object_at(file, offset).map(obj)
    }
    fn definition_at(&mut self, file: &Path, offset: u32) -> Option<Def> {
        self.checker.definition_at(file, offset).map(def)
    }
    fn hover_at(&mut self, file: &Path, offset: u32) -> Option<HoverInfo> {
        self.checker.hover_at(file, offset).map(|h| HoverInfo {
            signature: h.signature,
            type_string: h.type_string,
            doc: h.doc,
        })
    }
    fn info(&mut self, o: Obj) -> Option<ObjInfo> {
        let key = self.checker.object_key(id(o));
        let info = self.checker.object(id(o));
        Some(ObjInfo {
            key: (!key.path.is_empty()).then(|| Key {
                path: key.path,
                offset: key.offset,
                name: key.name,
            }),
            name: info.name,
            kind: info.kind,
            def: info.def.map(def),
            pkg_path: info.pkg_path,
            recv: info.recv.map(obj),
            is_interface: info.is_interface,
            exported: info.exported,
            local: info.local,
            scope: info.scope_span.map(|(p, s)| (PathBuf::from(p), s)),
        })
    }
    fn object_by_key(&mut self, key: &Key) -> Option<Obj> {
        let key = ObjKey {
            path: key.path.clone(),
            offset: key.offset,
            name: key.name.clone(),
        };
        self.checker.object_by_key(&key).map(obj)
    }
    fn file_uses(&mut self, file: &Path) -> Vec<(Span, Obj)> {
        self.checker
            .file_uses(file)
            .into_iter()
            .map(|(s, o)| (s, obj(o)))
            .collect()
    }
    fn package_of(&mut self, file: &Path) -> Option<Pkg> {
        self.checker.package_of(file).map(|p| Pkg {
            dir: p.dir,
            import_path: p.import_path,
            name: p.name,
            files: p.files,
            external: p.external,
            imports: p.imports,
            test_imports: p.test_imports,
        })
    }
    fn package_type_names(&mut self, dir: &Path) -> Vec<Obj> {
        self.checker
            .package_type_names(dir)
            .into_iter()
            .map(obj)
            .collect()
    }
    fn method_set(&mut self, type_name: Obj, pointer: bool) -> Vec<Method> {
        // Signature-free: xref only needs names and objects.
        self.checker
            .method_set_ids(id(type_name), pointer)
            .into_iter()
            .map(|(name, o, _)| Method {
                name,
                obj: obj(o),
                pointer_recv: false,
            })
            .collect()
    }
    fn interface_methods(&mut self, iface: Obj) -> Vec<Method> {
        self.checker
            .interface_method_ids(id(iface))
            .into_iter()
            .map(|(name, o)| Method {
                name,
                obj: obj(o),
                pointer_recv: false,
            })
            .collect()
    }
    fn implements(&mut self, ty: Obj, iface: Obj) -> Implements {
        match self.checker.implements(id(ty), id(iface)) {
            types::Implements::No => Implements::No,
            types::Implements::Value => Implements::Value,
            types::Implements::Pointer => Implements::PointerOnly,
        }
    }
    fn loaded_packages(&mut self) -> Vec<PathBuf> {
        self.checker.loaded_packages()
    }
    fn invalidate(&mut self, path: &Path) {
        self.checker.invalidate(path);
    }
    fn clear(&mut self) {
        self.checker.clear();
    }
    fn owner_interface_methods(&mut self, method: Obj) -> Vec<Method> {
        self.checker
            .owner_interface_methods(id(method))
            .into_iter()
            .map(|(name, o)| Method {
                name,
                obj: obj(o),
                pointer_recv: false,
            })
            .collect()
    }
    fn implements_owner(&mut self, ty: Obj, method: Obj) -> Implements {
        match self.checker.implements_owner(id(ty), id(method)) {
            types::Implements::No => Implements::No,
            types::Implements::Value => Implements::Value,
            types::Implements::Pointer => Implements::PointerOnly,
        }
    }
    fn go_env(&self) -> Option<std::sync::Arc<super::index::EnvFn>> {
        Some(self.env.clone())
    }
}
