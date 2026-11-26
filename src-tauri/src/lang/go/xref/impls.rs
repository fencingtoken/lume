//! Go to implementation, both directions, by method sets (as gopls):
//! an interface type or method yields its subtypes (concrete types and
//! larger interfaces), a concrete type or method yields the interfaces it
//! satisfies. Types without methods yield nothing (everything is an any).
//! Candidates: workspace packages and the packages in their forward import
//! closure (as gopls searches) whose declarations could take part (by the
//! index), plus every package the checker has already loaded.

use super::engine::{Engine, Obj};
use super::queries::{implements_any, sort_dedupe, GoImplementation, Query};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

impl Query<'_> {
    pub fn implementations(&mut self, file: &Path, offset: u32) -> Vec<GoImplementation> {
        let Some(obj) = self.engine.object_at(file, offset) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (target, is_interface) in self.related(obj) {
            let Some(info) = self.engine.info(target) else {
                continue;
            };
            let Some(def) = info.def else { continue };
            if let Some(location) = self.texts.location(
                Path::new(&def.path),
                def.span,
                &def.name,
                def.kind,
                def.external,
            ) {
                out.push(GoImplementation {
                    location,
                    is_interface,
                });
            }
        }
        sort_dedupe(&mut out, |i| &i.location);
        out
    }

    /// Implementation partners of a type or method: (object, is_interface).
    pub(super) fn related(&mut self, obj: Obj) -> Vec<(Obj, bool)> {
        let Some(info) = self.engine.info(obj) else {
            return Vec::new();
        };
        match info.kind {
            "type" => {
                let types = self.partner_types(obj, info.is_interface);
                types
                    .into_iter()
                    .map(|(t, _, abstract_)| (t, abstract_))
                    .collect()
            }
            // Interface-literal methods may report kind "func".
            "method" | "func" => {
                if info.kind == "func"
                    && info.recv.is_none()
                    && self.engine.owner_interface_methods(obj).is_empty()
                {
                    return Vec::new();
                }
                let partners = match info.recv {
                    Some(recv) => {
                        let recv_is_iface = self.engine.info(recv).is_some_and(|r| r.is_interface);
                        self.partner_types(recv, recv_is_iface)
                    }
                    // A method of an interface literal: its subtypes.
                    None => self.literal_subtypes(obj),
                };
                let mut out = Vec::new();
                for (ty, _, abstract_) in partners {
                    let methods = if abstract_ {
                        self.engine.interface_methods(ty)
                    } else {
                        self.engine.method_set(ty, true)
                    };
                    if let Some(m) = methods.into_iter().find(|m| m.name == info.name) {
                        if m.obj != obj {
                            out.push((m.obj, abstract_));
                        }
                    }
                }
                out
            }
            _ => Vec::new(),
        }
    }

    /// Subtypes of an interface or supertypes of a concrete type:
    /// (type, implements, is_interface).
    fn partner_types(&mut self, ty: Obj, is_interface: bool) -> Vec<(Obj, bool, bool)> {
        let names: Vec<String> = if is_interface {
            self.engine
                .interface_methods(ty)
                .into_iter()
                .map(|m| m.name)
                .collect()
        } else {
            self.engine
                .method_set(ty, true)
                .into_iter()
                .map(|m| m.name)
                .collect()
        };
        if names.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for dir in self.candidate_dirs(&names, is_interface) {
            if self.ticket.stale() {
                return Vec::new();
            }
            self.touched.push(dir.clone());
            for cand in self.engine.package_type_names(&dir) {
                if cand == ty {
                    continue;
                }
                let Some(ci) = self.engine.info(cand) else {
                    continue;
                };
                let hit = if is_interface {
                    // Subtypes: concrete types and larger interfaces.
                    implements_any(self.engine.implements(cand, ty))
                } else if ci.is_interface {
                    !self.engine.interface_methods(cand).is_empty()
                        && implements_any(self.engine.implements(ty, cand))
                } else {
                    false
                };
                if hit {
                    out.push((cand, true, ci.is_interface));
                }
            }
        }
        out
    }

    /// Named types implementing the interface literal declaring method.
    fn literal_subtypes(&mut self, method: Obj) -> Vec<(Obj, bool, bool)> {
        let names: Vec<String> = self
            .engine
            .owner_interface_methods(method)
            .into_iter()
            .map(|m| m.name)
            .collect();
        if names.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for dir in self.candidate_dirs(&names, true) {
            if self.ticket.stale() {
                return Vec::new();
            }
            for cand in self.engine.package_type_names(&dir) {
                if implements_any(self.engine.implements_owner(cand, method)) {
                    let is_interface = self.engine.info(cand).is_some_and(|i| i.is_interface);
                    out.push((cand, true, is_interface));
                }
            }
        }
        out
    }

    /// Workspace dirs whose declarations could take part, then loaded
    /// packages. A subtype must declare every method (or embed); a
    /// supertype interface must name one of them (or embed).
    fn candidate_dirs(&mut self, names: &[String], subtypes: bool) -> Vec<PathBuf> {
        match self.engine.go_env() {
            Some(env) => self.index.ensure_deps(env.as_ref()),
            None => self.index.ensure(),
        }
        let mut seen: HashSet<PathBuf> = HashSet::new();
        let mut dirs = Vec::new();
        for (dir, pkg) in self.index.dirs.iter().chain(self.index.deps.iter()) {
            let fits = if subtypes {
                pkg.may_have_all(names)
            } else {
                pkg.may_have_some(names)
            };
            if fits && seen.insert(dir.clone()) {
                dirs.push(dir.clone());
            }
        }
        for dir in loaded(self.engine) {
            if seen.insert(dir.clone()) {
                dirs.push(dir);
            }
        }
        dirs
    }
}

fn loaded(engine: &mut dyn Engine) -> Vec<PathBuf> {
    engine.loaded_packages()
}
