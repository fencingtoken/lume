//! Package loading: file selection (build constraints, tests), parsing,
//! import resolution through modules.rs, freshness and invalidation.

use super::*;
use crate::lang::go::build::{current_goos_goarch, matches_platform};
use crate::lang::go::modules::ResolveContext;
use crate::lang::go::syntax::{parse_file_with, ParseOptions};
use std::fs;
use std::time::Duration;

/// How often a loaded package re-stats its directory.
const FRESHNESS_INTERVAL: Duration = Duration::from_millis(800);
/// Dead files kept before the whole world is rebuilt.
const GARBAGE_LIMIT: usize = 4000;

struct Candidate {
    path: PathBuf,
    src: String,
    pkg_name: String,
    test: bool,
    matches: bool,
}

pub(crate) fn natural_variant(path: &Path, pkg_name: &str) -> Variant {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if !name.ends_with("_test.go") {
        Variant::Lib
    } else if pkg_name.ends_with("_test") {
        Variant::XTest
    } else {
        Variant::Test
    }
}

/// //go:build expression, or the old // +build lines converted to one.
pub(crate) fn constraint_of(ast: &syntax::File) -> Option<String> {
    if let Some(e) = &ast.go_build {
        return Some(e.clone());
    }
    if ast.plus_build.is_empty() {
        return None;
    }
    let lines: Vec<String> = ast
        .plus_build
        .iter()
        .map(|line| {
            let ors: Vec<String> = line
                .split_whitespace()
                .map(|term| {
                    let ands: Vec<String> = term
                        .split(',')
                        .filter(|t| !t.is_empty())
                        .map(|t| match t.strip_prefix('!') {
                            Some(rest) => format!("!{rest}"),
                            None => t.to_string(),
                        })
                        .collect();
                    format!("({})", ands.join(" && "))
                })
                .collect();
            format!("({})", ors.join(" || "))
        })
        .collect();
    Some(lines.join(" && "))
}

impl Checker {
    pub fn new(workspace: &str, env: GoEnv) -> Checker {
        let (goos, goarch) = current_goos_goarch();
        let mut c = Checker {
            workspace: workspace.to_string(),
            env,
            goos,
            goarch,
            types: Vec::new(),
            intern: HashMap::new(),
            objs: Vec::new(),
            pkgs: Vec::new(),
            pkg_index: HashMap::new(),
            files: Vec::new(),
            infos: Vec::new(),
            file_index: HashMap::new(),
            overlays: HashMap::new(),
            named: HashMap::new(),
            func_tparams: HashMap::new(),
            constraints: HashMap::new(),
            import_targets: HashMap::new(),
            import_cache: HashMap::new(),
            file_scopes: HashMap::new(),
            inst_under: HashMap::new(),
            iface_owner: HashMap::new(),
            iface_methods: HashSet::new(),
            iface_of_method: HashMap::new(),
            local_scope: HashMap::new(),
            universe: HashMap::new(),
            builtin_pkg: HashMap::new(),
            goroot_cache: HashMap::new(),
            query_file: None,
            u: universe::Common::default(),
            hover_promoted: false,
            type_depth: 0,
        };
        c.init_universe();
        c
    }

    /// Forget everything except overlays.
    pub fn clear(&mut self) {
        let overlays = std::mem::take(&mut self.overlays);
        let fresh = Checker::new(&self.workspace, self.env.clone());
        let (goos, goarch) = (self.goos.clone(), self.goarch.clone());
        *self = fresh;
        self.goos = goos;
        self.goarch = goarch;
        self.overlays = overlays;
    }

    /// Build for another platform (tests); drops everything loaded.
    pub fn set_platform(&mut self, goos: &str, goarch: &str) {
        self.goos = goos.to_string();
        self.goarch = goarch.to_string();
        let overlays = std::mem::take(&mut self.overlays);
        self.clear();
        self.goos = goos.to_string();
        self.goarch = goarch.to_string();
        self.overlays = overlays;
    }

    pub(crate) fn read_source(&self, path: &Path) -> Option<String> {
        if let Some(text) = self.overlays.get(&path_key(path)) {
            return Some(text.clone());
        }
        let bytes = fs::read(path).ok()?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Unsaved buffer contents for one file (None: read the disk again).
    pub fn set_overlay(&mut self, path: &Path, text: Option<String>) {
        let key = path_key(path);
        let changed = match &text {
            Some(t) => self.overlays.get(&key) != Some(t),
            None => self.overlays.contains_key(&key),
        };
        match text {
            Some(t) => {
                self.overlays.insert(key.clone(), t);
            }
            None => {
                self.overlays.remove(&key);
            }
        }
        if changed {
            self.invalidate(&key);
        }
    }

    pub(crate) fn is_external_dir(&self, dir: &Path) -> bool {
        let ws = path_key(Path::new(self.workspace.trim()));
        if self.workspace.trim().is_empty() || !dir.starts_with(&ws) {
            return true;
        }
        let rel = dir.strip_prefix(&ws).unwrap_or(dir);
        rel.components().any(|c| c.as_os_str() == "vendor")
    }

    /// The package (natural variant) containing a file, loaded with bodies.
    pub(crate) fn package_for_file(&mut self, file: &Path) -> Option<FileId> {
        let key = path_key(file);
        self.query_file = Some(key.clone());
        if let Some(&fid) = self.file_index.get(&key) {
            let pkg = self.files[fid.0 as usize].pkg;
            if self.fresh(pkg) && self.pkg(pkg).bodies {
                return Some(fid);
            }
        }
        let src = self.read_source(&key)?;
        let head = parse_file_with(
            &src,
            ParseOptions {
                imports_only: true,
                ..ParseOptions::default()
            },
        );
        let name = head.package_name().unwrap_or("").to_string();
        let fname = key
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let matches = matches_platform(
            &fname,
            constraint_of(&head).as_deref(),
            &self.goos,
            &self.goarch,
        );
        let variant = if matches {
            natural_variant(&key, &name)
        } else {
            Variant::Forced
        };
        let dir = key.parent()?.to_path_buf();
        let external = self.is_external_dir(&dir);
        let pid = self.load_package(&dir, variant, true, Some(&key), None, external)?;
        if self.pkg(pid).dead {
            return None;
        }
        self.file_index.get(&key).copied()
    }

    /// Whether a package still matches the disk; stale ones are dropped.
    fn fresh(&mut self, pid: PkgId) -> bool {
        let p = &self.pkgs[pid.0 as usize];
        if p.dead {
            return false;
        }
        if p.checked_at.elapsed() < FRESHNESS_INTERVAL {
            return true;
        }
        let dir = p.dir.clone();
        let now = stamps(&dir);
        if now == self.pkgs[pid.0 as usize].stamps {
            self.pkgs[pid.0 as usize].checked_at = Instant::now();
            return true;
        }
        self.invalidate(&dir);
        false
    }

    /// Drop the packages of a file or directory and everything importing
    /// them. go.mod / go.work changes also forget import resolutions.
    pub fn invalidate(&mut self, path: &Path) {
        let key = path_key(path);
        let name = key
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if name == "go.mod" || name == "go.work" || name == "modules.txt" {
            self.import_cache.clear();
            self.goroot_cache.clear();
        }
        let dir = if key.extension().is_some_and(|e| e == "go") || key.is_file() {
            key.parent().map(Path::to_path_buf).unwrap_or(key.clone())
        } else {
            key.clone()
        };
        let mut doomed: HashSet<PkgId> = HashSet::new();
        for (i, p) in self.pkgs.iter().enumerate() {
            if !p.dead && p.dir == dir {
                doomed.insert(PkgId(i as u32));
            }
        }
        self.invalidate_pkgs(doomed);
    }

    /// Drop packages and every package importing them, transitively.
    pub(crate) fn invalidate_pkgs(&mut self, mut doomed: HashSet<PkgId>) {
        if doomed.is_empty() {
            return;
        }
        loop {
            let before = doomed.len();
            for (i, p) in self.pkgs.iter().enumerate() {
                let id = PkgId(i as u32);
                if !p.dead && !doomed.contains(&id) && p.deps.iter().any(|d| doomed.contains(d)) {
                    doomed.insert(id);
                }
            }
            if doomed.len() == before {
                break;
            }
        }
        for id in doomed {
            self.kill(id);
        }
        let dead_files = self
            .pkgs
            .iter()
            .filter(|p| p.dead)
            .map(|p| p.files.len())
            .sum::<usize>();
        if dead_files > GARBAGE_LIMIT {
            self.clear();
        }
    }

    fn kill(&mut self, id: PkgId) {
        let p = &mut self.pkgs[id.0 as usize];
        p.dead = true;
        let key = (p.dir.clone(), p.variant);
        let files = p.files.clone();
        if self.pkg_index.get(&key) == Some(&id) {
            self.pkg_index.remove(&key);
        }
        for f in files {
            let path = self.files[f.0 as usize].path.clone();
            if self.file_index.get(&path) == Some(&f) {
                self.file_index.remove(&path);
            }
            self.infos[f.0 as usize] = FileInfo::default();
        }
        self.builtin_pkg.retain(|_, p| *p != Some(id));
    }

    pub fn loaded_packages(&self) -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = self
            .pkgs
            .iter()
            .filter(|p| !p.dead)
            .map(|p| p.dir.clone())
            .collect();
        dirs.sort();
        dirs.dedup();
        dirs
    }

    pub(crate) fn load_package(
        &mut self,
        dir: &Path,
        variant: Variant,
        want_bodies: bool,
        target: Option<&Path>,
        import_path: Option<&str>,
        external: bool,
    ) -> Option<PkgId> {
        let dir = path_key(dir);
        if let Some(&pid) = self.pkg_index.get(&(dir.clone(), variant)) {
            let ok_bodies = !want_bodies || self.pkg(pid).bodies;
            let has_target = target.is_none_or(|t| self.file_index.contains_key(t));
            // Only query targets re-stat: an import must not drop its importer
            // in the middle of a check.
            if ok_bodies && has_target && (target.is_none() || self.fresh(pid)) {
                return Some(pid);
            }
            if !self.pkg(pid).dead {
                self.invalidate_pkgs(HashSet::from([pid]));
            }
        }
        let mut cands: Vec<Candidate> = Vec::new();
        let entries = fs::read_dir(&dir).ok()?;
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                let n = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                n.ends_with(".go") && !n.starts_with('.') && !n.starts_with('_') && p.is_file()
            })
            .collect();
        paths.sort();
        for path in paths {
            let Some(src) = self.read_source(&path) else {
                continue;
            };
            let head = parse_file_with(
                &src,
                ParseOptions {
                    imports_only: true,
                    ..ParseOptions::default()
                },
            );
            let fname = path.file_name().unwrap().to_string_lossy().to_string();
            let constraint = constraint_of(&head);
            let matches = matches_platform(&fname, constraint.as_deref(), &self.goos, &self.goarch);
            cands.push(Candidate {
                test: fname.ends_with("_test.go"),
                pkg_name: head.package_name().unwrap_or("").to_string(),
                path,
                src,
                matches,
            });
        }
        let target_cand = target.and_then(|t| cands.iter().find(|c| c.path == t));
        let target_test = target_cand.is_some_and(|c| c.test);
        let lib_name = match target_cand {
            Some(c) if variant == Variant::Forced => c.pkg_name.clone(),
            Some(c) if variant == Variant::XTest => {
                c.pkg_name.trim_end_matches("_test").to_string()
            }
            Some(c) => c.pkg_name.clone(),
            None => majority_name(&cands, &dir),
        };
        let wanted = |c: &Candidate| -> bool {
            if !c.matches && target.is_none_or(|t| t != c.path) {
                return false;
            }
            match variant {
                Variant::Lib => !c.test && c.pkg_name == lib_name,
                Variant::Test => c.pkg_name == lib_name,
                Variant::XTest => c.test && c.pkg_name == format!("{lib_name}_test"),
                Variant::Forced => c.pkg_name == lib_name && (target_test || !c.test),
            }
        };
        let name = if variant == Variant::XTest {
            format!("{lib_name}_test")
        } else {
            lib_name.clone()
        };
        let forced = target
            .filter(|t| cands.iter().any(|c| &c.path == t && !c.matches))
            .map(Path::to_path_buf);
        let path = import_path
            .map(str::to_string)
            .unwrap_or_else(|| self.guess_import_path(&dir));
        let pid = PkgId(self.pkgs.len() as u32);
        self.pkgs.push(Package {
            dir: dir.clone(),
            path,
            name,
            external,
            variant,
            files: Vec::new(),
            scope: HashMap::new(),
            methods: HashMap::new(),
            bodies: want_bodies,
            stamps: stamps(&dir),
            checked_at: Instant::now(),
            deps: HashSet::new(),
            dead: false,
            forced,
        });
        self.pkg_index.insert((dir.clone(), variant), pid);
        // The target file goes first so its declarations win duplicates.
        cands.sort_by_key(|c| target.is_none_or(|t| t != c.path));
        let opts = ParseOptions {
            skip_bodies: !want_bodies,
            imports_only: false,
        };
        for c in cands.into_iter().filter(|c| wanted(c)) {
            let ast = parse_file_with(&c.src, opts);
            let fid = FileId(self.files.len() as u32);
            let natural = if variant == Variant::Forced {
                target.is_some_and(|t| t == c.path)
            } else {
                natural_variant(&c.path, &c.pkg_name) == variant
            };
            if natural {
                self.file_index.insert(c.path.clone(), fid);
            }
            self.files.push(Arc::new(SourceFile {
                path: c.path,
                src: c.src,
                ast,
                pkg: pid,
                imports: Vec::new(),
                dot_imports: Vec::new(),
            }));
            self.infos.push(FileInfo::default());
            self.pkgs[pid.0 as usize].files.push(fid);
        }
        self.collect_package(pid);
        Some(pid)
    }

    /// Package an import path names, as seen from one file.
    pub(crate) fn import_package(&mut self, from: FileId, import_path: &str) -> Option<PkgId> {
        if import_path == "C" || import_path.is_empty() {
            return None;
        }
        let from_pkg = self.file(from).pkg;
        let from_dir = self.pkg(from_pkg).dir.clone();
        let (dir, external, _) = self.resolve_import_dir(from, import_path)?;
        let variant = if self.pkg(from_pkg).variant == Variant::XTest && dir == from_dir {
            Variant::Test
        } else {
            Variant::Lib
        };
        let external = external || self.is_external_dir(&dir);
        let pid = self.load_package(&dir, variant, !external, None, Some(import_path), external)?;
        if pid != from_pkg {
            self.pkgs[from_pkg.0 as usize].deps.insert(pid);
        }
        Some(pid)
    }

    /// GOROOT for a file: modules.rs toolchain selection, cached per directory.
    pub(crate) fn goroot_for(&mut self, file: &Path) -> Option<PathBuf> {
        let dir = file.parent().map(Path::to_path_buf).unwrap_or_default();
        if let Some(r) = self.goroot_cache.get(&dir) {
            return r.clone();
        }
        let env = self.env.clone();
        let r = crate::lang::go::modules::selected_goroot(
            &self.workspace,
            &file.to_string_lossy(),
            &*env,
        )
        .or_else(|| (env)("GOROOT"));
        self.goroot_cache.insert(dir, r.clone());
        r
    }

    /// Directory, external flag and package clause name of an import.
    pub(crate) fn resolve_import_dir(
        &mut self,
        from: FileId,
        import_path: &str,
    ) -> Option<(PathBuf, bool, Option<String>)> {
        let file = self.file(from);
        let from_dir = self.pkg(file.pkg).dir.clone();
        let key = (from_dir, import_path.to_string());
        if let Some(r) = self.import_cache.get(&key) {
            return r.clone();
        }
        let env = self.env.clone();
        let ctx = ResolveContext::new(&self.workspace, &file.path.to_string_lossy(), &*env);
        let r = ctx.resolve(import_path).ok().and_then(|res| {
            let name = res.package_name.clone();
            res.dir
                .map(|d| (path_key(Path::new(&d)), res.external, name))
        });
        self.import_cache.insert(key, r.clone());
        r
    }

    /// Import path of a directory from its surroundings: go.mod module path,
    /// vendor/, GOROOT/src or a module cache directory (name@version).
    pub(crate) fn guess_import_path(&self, dir: &Path) -> String {
        let comps: Vec<String> = dir
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect();
        if let Some(v) = comps.iter().rposition(|c| c == "vendor") {
            if v + 1 < comps.len() {
                return comps[v + 1..].join("/");
            }
        }
        // Inside some GOROOT (default or a toolchain module): path below src.
        for anc in dir.ancestors() {
            if anc.file_name().is_some_and(|n| n == "src") && anc.join("runtime").is_dir() {
                if let Ok(rel) = dir.strip_prefix(anc) {
                    return rel.to_string_lossy().replace('\\', "/");
                }
            }
        }
        if let Some(at) = comps.iter().rposition(|c| c.contains('@')) {
            if let Some(m) = comps.iter().rposition(|c| c == "mod") {
                if m < at {
                    let mut parts: Vec<String> = comps[m + 1..at].to_vec();
                    parts.push(comps[at].split('@').next().unwrap_or("").to_string());
                    parts.extend(comps[at + 1..].iter().cloned());
                    return unescape_module(&parts.join("/"));
                }
            }
        }
        let mut cur = Some(dir);
        while let Some(d) = cur {
            if let Ok(text) = fs::read_to_string(d.join("go.mod")) {
                if let Some(module) = module_line(&text) {
                    let rel = dir.strip_prefix(d).unwrap_or(Path::new(""));
                    let rel = rel.to_string_lossy().replace('\\', "/");
                    return if rel.is_empty() {
                        module
                    } else {
                        format!("{module}/{rel}")
                    };
                }
                break;
            }
            cur = d.parent();
        }
        comps.last().cloned().unwrap_or_default()
    }
}

fn module_line(text: &str) -> Option<String> {
    text.lines().find_map(|l| {
        let l = l.trim();
        let rest = l.strip_prefix("module")?;
        if !rest.starts_with([' ', '\t']) {
            return None;
        }
        let v = rest
            .split("//")
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .to_string();
        (!v.is_empty()).then_some(v)
    })
}

/// Module cache escaping: !x stands for X.
fn unescape_module(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut bang = false;
    for ch in s.chars() {
        if bang {
            out.extend(ch.to_uppercase());
            bang = false;
        } else if ch == '!' {
            bang = true;
        } else {
            out.push(ch);
        }
    }
    out
}

fn majority_name(cands: &[Candidate], dir: &Path) -> String {
    let base = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for c in cands
        .iter()
        .filter(|c| c.matches && !c.test && !c.pkg_name.is_empty())
    {
        *counts.entry(c.pkg_name.as_str()).or_default() += 1;
    }
    if counts.is_empty() {
        for c in cands
            .iter()
            .filter(|c| !c.pkg_name.is_empty() && !c.pkg_name.ends_with("_test"))
        {
            *counts.entry(c.pkg_name.as_str()).or_default() += 1;
        }
    }
    let mut best: Vec<(&str, usize)> = counts.into_iter().collect();
    best.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| (a.0 != base).cmp(&(b.0 != base)))
            .then(a.0.cmp(b.0))
    });
    best.first().map(|b| b.0.to_string()).unwrap_or(base)
}

/// Modification times of the .go files in a directory.
fn stamps(dir: &Path) -> Vec<(PathBuf, Option<SystemTime>)> {
    let mut out: Vec<(PathBuf, Option<SystemTime>)> = fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "go"))
                .map(|p| {
                    let t = fs::metadata(&p).and_then(|m| m.modified()).ok();
                    (p, t)
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}
