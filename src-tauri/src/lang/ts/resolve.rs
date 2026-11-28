//! Module resolution modelled on TypeScript's bundler / node16 rules for
//! the common cases: relative files with extension substitution and index
//! files, tsconfig paths and baseUrl (JSONC, extends chains, solution-style
//! references), package.json exports / types / typings / main /
//! typesVersions, node_modules and @types lookups, workspace packages and
//! @types/node ambient modules for node: builtins. Results are realpaths so
//! pnpm symlinks land on the store copy, like tsc reports them.

use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

pub type Stamp = (Option<SystemTime>, u64);

pub fn stamp(path: &Path) -> Option<Stamp> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((meta.modified().ok(), meta.len()))
}

/// Remove // and /* */ comments and trailing commas, keeping strings intact.
pub fn strip_jsonc(src: &str) -> String {
    let b = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'"' {
            let start = i;
            i += 1;
            while i < b.len() && b[i] != b'"' {
                i += if b[i] == b'\\' { 2 } else { 1 };
            }
            i = (i + 1).min(b.len());
            out.push_str(&src[start..i]);
        } else if c == b'/' && b.get(i + 1) == Some(&b'/') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(b.len());
        } else if c == b',' {
            let mut j = i + 1;
            while j < b.len() && (b[j].is_ascii_whitespace() || b[j] == b'/') {
                if b[j] == b'/' && b.get(j + 1) == Some(&b'/') {
                    while j < b.len() && b[j] != b'\n' {
                        j += 1;
                    }
                } else if b[j] == b'/' && b.get(j + 1) == Some(&b'*') {
                    j += 2;
                    while j + 1 < b.len() && !(b[j] == b'*' && b[j + 1] == b'/') {
                        j += 1;
                    }
                    j += 2;
                } else if b[j] == b'/' {
                    break;
                } else {
                    j += 1;
                }
            }
            if !matches!(b.get(j), Some(b'}') | Some(b']')) {
                out.push(',');
            }
            i += 1;
        } else {
            let len = src[i..].chars().next().map(char::len_utf8).unwrap_or(1);
            out.push_str(&src[i..i + len]);
            i += len;
        }
    }
    out
}

pub fn parse_jsonc(src: &str) -> Option<Value> {
    serde_json::from_str(&strip_jsonc(src.trim_start_matches('\u{feff}'))).ok()
}

/// Compiler options that affect resolution, with paths made absolute.
#[derive(Clone, Debug, Default)]
pub struct Config {
    pub base_url: Option<PathBuf>,
    /// Patterns and substitutions; substitutions are absolute.
    pub paths: Vec<(String, Vec<PathBuf>)>,
    pub allow_js: bool,
    /// compilerOptions.lib, lower-cased (es2022, dom, dom.iterable).
    pub lib: Vec<String>,
    pub target: Option<String>,
    /// compilerOptions.types: the @types packages included automatically.
    pub types: Option<Vec<String>>,
}

/// Shared JSON cache (package.json, tsconfig.json), validated by stamp.
#[derive(Default)]
pub struct JsonCache {
    entries: HashMap<PathBuf, (Stamp, Option<Arc<Value>>)>,
    pub workspaces: HashMap<PathBuf, (Option<Stamp>, Arc<HashMap<String, PathBuf>>)>,
}

impl JsonCache {
    pub fn get(&mut self, path: &Path, jsonc: bool) -> Option<Arc<Value>> {
        let st = stamp(path)?;
        if let Some((s, v)) = self.entries.get(path) {
            if *s == st {
                return v.clone();
            }
        }
        let text = fs::read_to_string(path).ok();
        let value = text
            .and_then(|t| {
                if jsonc {
                    parse_jsonc(&t)
                } else {
                    serde_json::from_str(&t).ok().or_else(|| parse_jsonc(&t))
                }
            })
            .map(Arc::new);
        if self.entries.len() > 4000 {
            self.entries.clear();
        }
        self.entries.insert(path.to_path_buf(), (st, value.clone()));
        value
    }
}

pub const TS_EXTS: &[&str] = &[".ts", ".tsx", ".d.ts"];
pub const JS_EXTS: &[&str] = &[".js", ".jsx"];
const SOURCE_EXTS: &[&str] = &[
    ".ts", ".tsx", ".d.ts", ".mts", ".cts", ".d.mts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs",
    ".json",
];

pub fn is_file(p: &Path) -> bool {
    fs::metadata(p).map(|m| m.is_file()).unwrap_or(false)
}

fn is_dir(p: &Path) -> bool {
    fs::metadata(p).map(|m| m.is_dir()).unwrap_or(false)
}

fn with_suffix(p: &Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

fn realpath(p: PathBuf) -> PathBuf {
    dunce::canonicalize(&p).unwrap_or(p)
}

/// A resolved module: a file, optionally an ambient module inside it.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub path: PathBuf,
    pub ambient: Option<String>,
}

pub struct Resolver<'c> {
    pub json: &'c mut JsonCache,
    pub workspace: PathBuf,
    configs: HashMap<PathBuf, Arc<Config>>,
    memo: HashMap<(PathBuf, String), Option<Target>>,
}

impl<'c> Resolver<'c> {
    pub fn new(json: &'c mut JsonCache, workspace: PathBuf) -> Self {
        Resolver {
            json,
            workspace,
            configs: HashMap::new(),
            memo: HashMap::new(),
        }
    }

    /// Effective options for a file: the nearest tsconfig.json/jsconfig.json
    /// with its extends chain; a solution-style config contributes the paths
    /// of its references.
    pub fn config_for(&mut self, file: &Path) -> Arc<Config> {
        let dir = file.parent().unwrap_or(Path::new("/")).to_path_buf();
        if let Some(c) = self.configs.get(&dir) {
            return c.clone();
        }
        let mut found = None;
        let mut d = Some(dir.as_path());
        while let Some(cur) = d {
            for name in ["tsconfig.json", "jsconfig.json"] {
                let p = cur.join(name);
                if is_file(&p) {
                    found = Some(p);
                    break;
                }
            }
            if found.is_some() || cur.file_name().is_some_and(|n| n == "node_modules") {
                break;
            }
            d = cur.parent();
        }
        let mut config = Config::default();
        if let Some(path) = found {
            let mut chain = Vec::new();
            self.load_chain(&path, &mut chain, 0);
            apply_chain(&chain, &mut config);
            if config.paths.is_empty() && config.base_url.is_none() {
                let refs = self
                    .json
                    .get(&path, true)
                    .and_then(|v| v.get("references").cloned());
                for r in refs
                    .as_ref()
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let Some(rp) = r.get("path").and_then(Value::as_str) else {
                        continue;
                    };
                    let mut p = path.parent().unwrap().join(rp);
                    if is_dir(&p) {
                        p = p.join("tsconfig.json");
                    }
                    let mut sub = Vec::new();
                    self.load_chain(&p, &mut sub, 0);
                    let mut c = Config::default();
                    apply_chain(&sub, &mut c);
                    if !c.paths.is_empty() || c.base_url.is_some() {
                        config.paths = c.paths;
                        config.base_url = c.base_url;
                        config.allow_js |= c.allow_js;
                        if config.lib.is_empty() {
                            config.lib = c.lib;
                        }
                        config.target = config.target.or(c.target);
                        config.types = config.types.or(c.types);
                        break;
                    }
                }
            }
        }
        let config = Arc::new(config);
        self.configs.insert(dir, config.clone());
        config
    }

    /// (config dir, compilerOptions) from the base of the extends chain up.
    fn load_chain(&mut self, path: &Path, out: &mut Vec<(PathBuf, Arc<Value>)>, depth: u32) {
        if depth > 8 {
            return;
        }
        let Some(v) = self.json.get(path, true) else {
            return;
        };
        let dir = path.parent().unwrap_or(Path::new("/")).to_path_buf();
        let extends: Vec<String> = match v.get("extends") {
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect(),
            _ => Vec::new(),
        };
        for e in extends {
            if let Some(p) = self.extends_path(&dir, &e) {
                self.load_chain(&p, out, depth + 1);
            }
        }
        if let Some(opts) = v.get("compilerOptions") {
            out.push((dir, Arc::new(opts.clone())));
        }
    }

    fn extends_path(&mut self, dir: &Path, e: &str) -> Option<PathBuf> {
        let rel = e.starts_with('.') || Path::new(e).is_absolute();
        let cands: Vec<PathBuf> = if rel {
            let p = dir.join(e);
            vec![p.clone(), with_suffix(&p, ".json"), p.join("tsconfig.json")]
        } else {
            let mut v = Vec::new();
            let mut d = Some(dir);
            while let Some(cur) = d {
                let p = cur.join("node_modules").join(e);
                v.extend([p.clone(), with_suffix(&p, ".json"), p.join("tsconfig.json")]);
                d = cur.parent();
            }
            v
        };
        cands.into_iter().find(|p| is_file(p))
    }

    /// Resolve an import specifier as seen from a file.
    pub fn resolve(&mut self, from: &Path, spec: &str) -> Option<Target> {
        let dir = from.parent().unwrap_or(Path::new("/")).to_path_buf();
        let key = (dir.clone(), spec.to_string());
        if let Some(r) = self.memo.get(&key) {
            return r.clone();
        }
        let js_from = from
            .extension()
            .is_some_and(|e| matches!(e.to_str(), Some("js" | "jsx" | "mjs" | "cjs")));
        let r = self.resolve_uncached(from, &dir, spec, js_from);
        self.memo.insert(key, r.clone());
        r
    }

    fn resolve_uncached(
        &mut self,
        from: &Path,
        dir: &Path,
        spec: &str,
        js_from: bool,
    ) -> Option<Target> {
        let file = |p: Option<PathBuf>| {
            p.map(|p| Target {
                path: realpath(p),
                ambient: None,
            })
        };
        if spec.starts_with("./")
            || spec.starts_with("../")
            || spec == "."
            || spec == ".."
            || spec.starts_with('/')
        {
            let base = dir.join(spec);
            return file(
                self.file_or_dir(&base, true)
                    .or_else(|| self.file_or_dir(&base, false)),
            );
        }
        let config = self.config_for(from);
        for (pattern, subs) in &config.paths {
            let Some(star) = match_pattern(pattern, spec) else {
                continue;
            };
            for s in subs {
                let p = PathBuf::from(s.to_string_lossy().replace('*', &star));
                if let Some(hit) = self.file_or_dir(&p, true).or_else(|| {
                    self.file_or_dir(&p, config.allow_js || js_from)
                        .filter(|_| config.allow_js || js_from)
                }) {
                    return file(Some(hit));
                }
            }
        }
        if let Some(base) = &config.base_url {
            if let Some(hit) = self.file_or_dir(&base.join(spec), true) {
                return file(Some(hit));
            }
        }
        let bare = spec.strip_prefix("node:").unwrap_or(spec);
        let (name, sub) = split_package(bare);
        for ts_only in [true, false] {
            if !ts_only && !(config.allow_js || js_from) {
                break;
            }
            let mut d = Some(dir);
            while let Some(cur) = d {
                if cur.file_name().is_some_and(|n| n == "node_modules") {
                    d = cur.parent();
                    continue;
                }
                let nm = cur.join("node_modules");
                if is_dir(&nm) {
                    if let Some(hit) = self.package(&nm.join(name), sub, ts_only) {
                        return file(Some(hit));
                    }
                    if ts_only {
                        let types = nm.join("@types").join(mangle(name));
                        if let Some(hit) = self.package(&types, sub, true) {
                            return file(Some(hit));
                        }
                        if let Some(t) = self.node_builtin(&nm, spec, bare) {
                            return Some(t);
                        }
                    }
                }
                d = cur.parent();
            }
        }
        let packages = self.workspace_packages();
        if let Some(pkg) = packages.get(name) {
            return file(
                self.package(pkg, sub, true)
                    .or_else(|| self.package(pkg, sub, false)),
            );
        }
        None
    }

    /// A file for base: as is, with extension substitution (.js -> .ts),
    /// with an added extension, or as a directory (package.json, index).
    pub fn file_or_dir(&mut self, base: &Path, ts_only: bool) -> Option<PathBuf> {
        let s = base.to_string_lossy().to_string();
        let swaps: &[(&str, &[&str])] = &[
            (".js", &[".ts", ".tsx", ".d.ts"]),
            (".jsx", &[".tsx", ".d.ts"]),
            (".mjs", &[".mts", ".d.mts"]),
            (".cjs", &[".cts", ".d.cts"]),
        ];
        for (ext, repl) in swaps {
            if let Some(stem) = s.strip_suffix(ext) {
                for r in *repl {
                    let p = PathBuf::from(format!("{stem}{r}"));
                    if is_file(&p) {
                        return Some(p);
                    }
                }
                if !ts_only && is_file(base) {
                    return Some(base.to_path_buf());
                }
            }
        }
        let explicit = SOURCE_EXTS.iter().any(|e| s.ends_with(e))
            && !s.ends_with(".js")
            && !s.ends_with(".jsx")
            && !s.ends_with(".mjs")
            && !s.ends_with(".cjs");
        if explicit && is_file(base) {
            return Some(base.to_path_buf());
        }
        let exts: Vec<&str> = if ts_only {
            TS_EXTS.to_vec()
        } else {
            JS_EXTS.to_vec()
        };
        for e in &exts {
            let p = with_suffix(base, e);
            if is_file(&p) {
                return Some(p);
            }
        }
        if is_dir(base) {
            let pj = base.join("package.json");
            if let Some(v) = self.json.get(&pj, false) {
                let keys: &[&str] = if ts_only {
                    &["types", "typings", "main"]
                } else {
                    &["main"]
                };
                for k in keys {
                    if let Some(m) = v.get(*k).and_then(Value::as_str) {
                        let p = base.join(m);
                        if p != base {
                            if let Some(hit) = self.types_for(&p, ts_only) {
                                return Some(hit);
                            }
                        }
                    }
                }
            }
            for e in &exts {
                let p = base.join(format!("index{e}"));
                if is_file(&p) {
                    return Some(p);
                }
            }
        }
        None
    }

    /// A concrete target file (from exports or main): its declaration file
    /// when looking for types.
    fn types_for(&mut self, p: &Path, ts_only: bool) -> Option<PathBuf> {
        let s = p.to_string_lossy();
        let is_js = [".js", ".jsx", ".mjs", ".cjs"]
            .iter()
            .any(|e| s.ends_with(e));
        if is_js {
            let stem = s
                .rsplit_once('.')
                .map(|(a, _)| a.to_string())
                .unwrap_or_default();
            let ext = s.rsplit('.').next().unwrap_or("");
            let dts = match ext {
                "mjs" => [".d.mts", ".mts", ".d.ts"],
                "cjs" => [".d.cts", ".cts", ".d.ts"],
                _ => [".d.ts", ".ts", ".tsx"],
            };
            for d in dts {
                let c = PathBuf::from(format!("{stem}{d}"));
                if is_file(&c) {
                    return Some(c);
                }
            }
            return if !ts_only && is_file(p) {
                Some(p.to_path_buf())
            } else {
                None
            };
        }
        if is_file(p)
            && (s.ends_with(".ts")
                || s.ends_with(".tsx")
                || s.ends_with(".mts")
                || s.ends_with(".cts")
                || !ts_only)
        {
            return Some(p.to_path_buf());
        }
        self.file_or_dir(p, ts_only)
    }

    /// Resolve a subpath of the package at dir.
    fn package(&mut self, dir: &Path, sub: &str, ts_only: bool) -> Option<PathBuf> {
        if !is_dir(dir) {
            return None;
        }
        let pj = self.json.get(&dir.join("package.json"), false);
        if let Some(v) = &pj {
            if ts_only && v.get("exports").is_none() {
                if let Some(tv) = v.get("typesVersions").and_then(Value::as_object) {
                    if let Some(map) = tv
                        .iter()
                        .find(|(range, _)| version_matches(range))
                        .and_then(|(_, m)| m.as_object())
                    {
                        let key = if sub.is_empty() { "." } else { sub };
                        for (pattern, subs) in map {
                            if let Some(star) =
                                match_pattern(pattern, key).or_else(|| match_pattern(pattern, sub))
                            {
                                for t in subs
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(Value::as_str)
                                {
                                    let p = dir.join(t.replace('*', &star));
                                    if let Some(hit) = self.types_for(&p, true) {
                                        return Some(hit);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if let Some(exports) = v.get("exports") {
                let key = if sub.is_empty() {
                    ".".to_string()
                } else {
                    format!("./{sub}")
                };
                let targets = exports_targets(exports, &key);
                for t in &targets {
                    if let Some(hit) = self.types_for(&dir.join(t), ts_only) {
                        return Some(hit);
                    }
                }
                if !targets.is_empty()
                    || exports.is_object()
                        && exports
                            .as_object()
                            .is_some_and(|o| o.keys().any(|k| k.starts_with('.')))
                {
                    // An exports map hides everything it does not list.
                    if !targets.is_empty() || !sub.is_empty() {
                        return None;
                    }
                }
            }
        }
        if sub.is_empty() {
            return self.file_or_dir(dir, ts_only);
        }
        self.file_or_dir(&dir.join(sub), ts_only)
    }

    /// node:fs and fs: the ambient module in @types/node.
    fn node_builtin(&mut self, nm: &Path, spec: &str, bare: &str) -> Option<Target> {
        let types = nm.join("@types/node");
        if !is_dir(&types) {
            return None;
        }
        for c in [
            types.join(format!("{bare}.d.ts")),
            types.join(bare).join("index.d.ts"),
        ] {
            if is_file(&c) {
                return Some(Target {
                    path: realpath(c),
                    ambient: Some(spec.to_string()),
                });
            }
        }
        None
    }

    /// name -> directory of the packages listed by the workspace's
    /// package.json workspaces or pnpm-workspace.yaml.
    pub fn workspace_packages(&mut self) -> Arc<HashMap<String, PathBuf>> {
        let root = self.workspace.clone();
        let pj = root.join("package.json");
        let pnpm = root.join("pnpm-workspace.yaml");
        let st = stamp(&pj).or_else(|| stamp(&pnpm));
        if let Some((s, map)) = self.json.workspaces.get(&root) {
            if *s == st {
                return map.clone();
            }
        }
        let mut globs: Vec<String> = Vec::new();
        if let Some(v) = self.json.get(&pj, false) {
            let w = v.get("workspaces");
            let list = w
                .and_then(Value::as_array)
                .or_else(|| w.and_then(|w| w.get("packages")).and_then(Value::as_array));
            globs.extend(
                list.into_iter()
                    .flatten()
                    .filter_map(|x| x.as_str().map(String::from)),
            );
        }
        if let Ok(text) = fs::read_to_string(&pnpm) {
            let mut inside = false;
            for line in text.lines() {
                let t = line.trim();
                if t.starts_with("packages:") {
                    inside = true;
                } else if inside && t.starts_with('-') {
                    globs.push(
                        t.trim_start_matches('-')
                            .trim()
                            .trim_matches(['"', '\''])
                            .to_string(),
                    );
                } else if inside && !t.is_empty() && !t.starts_with('#') && !line.starts_with(' ') {
                    inside = false;
                }
            }
        }
        let mut map = HashMap::new();
        for g in globs {
            if g.starts_with('!') {
                continue;
            }
            let g = g.trim_end_matches("/**").trim_end_matches("/*");
            let base = root.join(g);
            let mut dirs = vec![base.clone()];
            if let Ok(rd) = fs::read_dir(&base) {
                dirs.extend(rd.flatten().map(|e| e.path()).filter(|p| is_dir(p)));
            }
            for d in dirs {
                if let Some(name) = self
                    .json
                    .get(&d.join("package.json"), false)
                    .and_then(|v| v.get("name").and_then(Value::as_str).map(String::from))
                {
                    map.entry(name).or_insert(d);
                }
            }
        }
        let map = Arc::new(map);
        self.json.workspaces.insert(root, (st, map.clone()));
        map
    }
}

/// Merge compilerOptions from the base config up; paths and baseUrl are
/// relative to the config that declares them.
fn apply_chain(chain: &[(PathBuf, Arc<Value>)], config: &mut Config) {
    let mut paths: Option<(PathBuf, serde_json::Map<String, Value>)> = None;
    for (dir, opts) in chain {
        if let Some(b) = opts.get("baseUrl").and_then(Value::as_str) {
            config.base_url = Some(dir.join(b));
        }
        if let Some(p) = opts.get("paths").and_then(Value::as_object) {
            paths = Some((dir.clone(), p.clone()));
        }
        if let Some(a) = opts.get("allowJs").and_then(Value::as_bool) {
            config.allow_js = a;
        }
        if let Some(l) = opts.get("lib").and_then(Value::as_array) {
            config.lib = l
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.to_lowercase())
                .collect();
        }
        if let Some(t) = opts.get("target").and_then(Value::as_str) {
            config.target = Some(t.to_lowercase());
        }
        if let Some(t) = opts.get("types").and_then(Value::as_array) {
            config.types = Some(
                t.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect(),
            );
        }
        if opts.get("checkJs").and_then(Value::as_bool) == Some(true) {
            config.allow_js = true;
        }
    }
    if let Some((dir, map)) = paths {
        let base = config.base_url.clone().unwrap_or(dir);
        let mut list: Vec<(String, Vec<PathBuf>)> = map
            .iter()
            .map(|(k, v)| {
                let subs = v
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|s| base.join(s))
                    .collect();
                (k.clone(), subs)
            })
            .collect();
        // Longest prefix first, like TypeScript's pattern matching.
        list.sort_by_key(|(k, _)| std::cmp::Reverse(k.find('*').unwrap_or(k.len() + 1)));
        config.paths = list;
    }
}

/// The text matched by * when spec matches pattern (empty for exact).
pub fn match_pattern(pattern: &str, spec: &str) -> Option<String> {
    match pattern.split_once('*') {
        None => (pattern == spec).then(String::new),
        Some((pre, post)) => {
            if spec.len() >= pre.len() + post.len() && spec.starts_with(pre) && spec.ends_with(post)
            {
                Some(spec[pre.len()..spec.len() - post.len()].to_string())
            } else {
                None
            }
        }
    }
}

/// "@scope/pkg/sub/path" -> ("@scope/pkg", "sub/path").
pub fn split_package(spec: &str) -> (&str, &str) {
    let mut parts = spec.splitn(if spec.starts_with('@') { 3 } else { 2 }, '/');
    let first = parts.next().unwrap_or("");
    let (name_len, rest) = if spec.starts_with('@') {
        let second = parts.next().unwrap_or("");
        (first.len() + 1 + second.len(), parts.next().unwrap_or(""))
    } else {
        (first.len(), parts.next().unwrap_or(""))
    };
    (&spec[..name_len.min(spec.len())], rest)
}

/// @scope/pkg -> scope__pkg (the @types naming).
fn mangle(name: &str) -> String {
    match name.strip_prefix('@') {
        Some(rest) => rest.replacen('/', "__", 1),
        None => name.to_string(),
    }
}

/// Condition preference for types lookup (serde_json maps are sorted, so
/// key order cannot be used; types first matches common package layouts).
const CONDITIONS: &[&str] = &[
    "types", "typings", "import", "module", "node", "default", "require", "browser",
];

fn condition_targets(v: &Value, out: &mut Vec<String>, depth: u32) {
    if depth > 6 {
        return;
    }
    match v {
        Value::String(s) => out.push(s.clone()),
        Value::Array(a) => a.iter().for_each(|x| condition_targets(x, out, depth + 1)),
        Value::Object(o) => {
            for c in CONDITIONS {
                if let Some(x) = o.get(*c) {
                    condition_targets(x, out, depth + 1);
                }
            }
            for (k, x) in o {
                if k.starts_with("types@") {
                    condition_targets(x, out, depth + 1);
                }
            }
        }
        _ => {}
    }
}

/// Candidate targets of package.json exports for "." or "./sub".
pub fn exports_targets(exports: &Value, key: &str) -> Vec<String> {
    let mut out = Vec::new();
    let subpaths = exports
        .as_object()
        .filter(|o| o.keys().any(|k| k.starts_with('.')));
    match subpaths {
        None => {
            if key == "." {
                condition_targets(exports, &mut out, 0);
            }
        }
        Some(map) => {
            if let Some(v) = map.get(key) {
                condition_targets(v, &mut out, 0);
            } else {
                let mut best: Option<(&String, String)> = None;
                for k in map.keys() {
                    let star = if k.contains('*') {
                        match_pattern(k, key)
                    } else if k.ends_with('/') && key.starts_with(k.as_str()) {
                        Some(key[k.len()..].to_string())
                    } else {
                        None
                    };
                    if let Some(s) = star {
                        if best.as_ref().map_or(true, |(b, _)| k.len() > b.len()) {
                            best = Some((k, s));
                        }
                    }
                }
                if let Some((k, star)) = best {
                    let mut raw = Vec::new();
                    condition_targets(&map[k], &mut raw, 0);
                    for r in raw {
                        out.push(if r.contains('*') {
                            r.replace('*', &star)
                        } else {
                            format!("{r}{star}")
                        });
                    }
                }
            }
        }
    }
    out.retain(|t| t.starts_with("./") || t.starts_with('.'));
    out
}

/// Directory holding TypeScript's lib.*.d.ts for a workspace: the
/// typescript package (5.x keeps them in lib/; 7.x in the platform package
/// beside it). None when TypeScript is not installed.
pub fn ts_lib_dir(workspace: &Path) -> Option<PathBuf> {
    let mut d = Some(workspace);
    while let Some(cur) = d {
        let pkg = cur.join("node_modules/typescript");
        if is_dir(&pkg) {
            let real = realpath(pkg);
            if is_file(&real.join("lib/lib.es5.d.ts")) {
                return Some(real.join("lib"));
            }
            for base in [
                real.parent().map(|p| p.join("@typescript")),
                Some(real.join("node_modules/@typescript")),
            ]
            .into_iter()
            .flatten()
            {
                if let Ok(rd) = fs::read_dir(&base) {
                    for e in rd.flatten() {
                        let lib = e.path().join("lib");
                        if is_file(&lib.join("lib.es5.d.ts")) {
                            return Some(lib);
                        }
                    }
                }
            }
        }
        d = cur.parent();
    }
    None
}

/// typesVersions ranges ("*", ">=4.1", "<=5.0", "<5.0 >=4.0") judged for a
/// current TypeScript (taken as 5.9; 7.x matches the same ranges).
fn version_matches(range: &str) -> bool {
    const CURRENT: (u32, u32) = (5, 9);
    range.split_whitespace().all(|part| {
        if part == "*" {
            return true;
        }
        let (op, ver) = ["<=", ">=", "<", ">", "="]
            .iter()
            .find_map(|op| part.strip_prefix(op).map(|v| (*op, v)))
            .unwrap_or(("=", part));
        let mut it = ver
            .trim_start_matches('v')
            .split('.')
            .map(|x| x.parse::<u32>().unwrap_or(0));
        let v = (it.next().unwrap_or(0), it.next().unwrap_or(0));
        match op {
            "<=" => CURRENT <= v,
            ">=" => CURRENT >= v,
            "<" => CURRENT < v,
            ">" => CURRENT > v,
            _ => CURRENT.0 == v.0,
        }
    })
}
