//! Python definition and hover resolution on top of scope.rs and the native
//! module lookup functions in nav.rs. All native lookups are synchronous
//! direct calls, memoized for the lifetime of one request.

#![allow(dead_code)]

use super::nav::{
    find_py_symbols_sync, resolve_py_import_sync, resolve_py_name_sync, PyImportResolution,
    PyNameResolution, PySymbolHit,
};
use super::query::PyLocation;
use super::scope::{
    self, Analysis, BindingId, BindingKind, ImportKind, ImportSpec, Role, ScopeId, ScopeKind,
};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;

const MAX_LOCATIONS: usize = 20;
const MAX_DEPTH: u32 = 24;
/// Cross-file unannotated-return inference hops per request.
const MAX_CROSS_DEPTH: u32 = 3;

pub const BUILTIN_SIGNATURES: &[(&str, &str)] = &[
    ("abs", "abs(x, /)"),
    ("all", "all(iterable, /) -> bool"),
    ("any", "any(iterable, /) -> bool"),
    ("bool", "class bool(x=False, /)"),
    ("bytes", "class bytes(source=b'', encoding='utf-8', errors='strict')"),
    ("callable", "callable(obj, /) -> bool"),
    ("dict", "class dict(**kwargs)"),
    ("dir", "dir([object]) -> list[str]"),
    ("enumerate", "class enumerate(iterable, start=0)"),
    ("filter", "class filter(function, iterable, /)"),
    ("float", "class float(x=0, /)"),
    ("frozenset", "class frozenset(iterable=(), /)"),
    ("getattr", "getattr(object, name, default=..., /)"),
    ("hasattr", "hasattr(obj, name, /) -> bool"),
    ("int", "class int(x=0, /, base=10)"),
    ("isinstance", "isinstance(obj, class_or_tuple, /) -> bool"),
    ("issubclass", "issubclass(cls, class_or_tuple, /) -> bool"),
    ("iter", "iter(iterable, /)"),
    ("len", "len(obj, /) -> int"),
    ("list", "class list(iterable=(), /)"),
    ("map", "class map(function, iterable, /, *iterables)"),
    ("max", "max(iterable, /, *, key=None, default=...)"),
    ("min", "min(iterable, /, *, key=None, default=...)"),
    ("next", "next(iterator, default=..., /)"),
    ("object", "class object()"),
    ("open", "open(file, mode='r', buffering=-1, encoding=None, errors=None, newline=None, closefd=True, opener=None)"),
    ("print", "print(*values, sep=' ', end='\\n', file=None, flush=False) -> None"),
    ("range", "class range(start, stop[, step], /)"),
    ("repr", "repr(obj, /) -> str"),
    ("reversed", "class reversed(sequence, /)"),
    ("set", "class set(iterable=(), /)"),
    ("setattr", "setattr(obj, name, value, /) -> None"),
    ("sorted", "sorted(iterable, /, *, key=None, reverse=False) -> list"),
    ("str", "class str(object='')"),
    ("sum", "sum(iterable, /, start=0)"),
    ("super", "class super(type, object_or_type=None, /)"),
    ("tuple", "class tuple(iterable=(), /)"),
    ("type", "class type(object, /)"),
    ("zip", "class zip(*iterables, strict=False)"),
];

const OTHER_BUILTINS: &[&str] = &[
    "ascii", "bin", "breakpoint", "bytearray", "chr", "classmethod", "compile", "complex", "delattr",
    "divmod", "eval", "exec", "format", "globals", "hash", "help", "hex", "id", "input", "locals",
    "memoryview", "oct", "ord", "pow", "property", "round", "slice", "staticmethod", "vars",
    "__import__", "__name__", "__file__", "__doc__", "NotImplemented", "Ellipsis", "Exception",
    "BaseException", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
    "RuntimeError", "StopIteration", "OSError", "IOError", "NotImplementedError", "ImportError",
    "FileNotFoundError", "PermissionError", "AssertionError", "ZeroDivisionError", "LookupError",
    "UnicodeDecodeError", "UnicodeEncodeError", "TimeoutError", "KeyboardInterrupt", "SystemExit",
    "DeprecationWarning", "UserWarning", "Warning", "ArithmeticError", "RecursionError",
];

const BUILTIN_TYPES: &[&str] = &[
    "str", "int", "float", "complex", "bool", "bytes", "bytearray", "list", "dict", "set", "frozenset",
    "tuple", "object", "type", "None", "Any", "List", "Dict", "Set", "FrozenSet", "Tuple", "Sequence",
    "Mapping", "MutableMapping", "MutableSequence", "Iterable", "Iterator", "Generator", "Callable",
    "Collection", "Optional", "Union", "Literal", "TypeVar", "Awaitable", "Coroutine", "AsyncIterator",
    "AsyncIterable", "AsyncGenerator", "DefaultDict", "OrderedDict", "Counter", "Deque", "deque",
    "defaultdict", "memoryview", "range", "slice",
];

const MAPPING_TYPES: &[&str] = &[
    "dict", "Dict", "Mapping", "MutableMapping", "DefaultDict", "defaultdict", "OrderedDict",
    "Counter", "ChainMap",
];
const SEQUENCE_TYPES: &[&str] = &[
    "list", "List", "Sequence", "MutableSequence", "deque", "Deque", "set", "Set", "frozenset",
    "FrozenSet", "MutableSet", "AbstractSet",
];
const STR_TO_STR: &[&str] = &[
    "strip", "lstrip", "rstrip", "lower", "upper", "title", "capitalize", "casefold", "replace",
    "format", "format_map", "join", "center", "ljust", "rjust", "zfill", "expandtabs", "swapcase",
    "removeprefix", "removesuffix", "translate",
];
const CALLABLE_KINDS: &[&str] = &["function", "method", "class", "builtin"];

pub fn is_builtin(name: &str) -> bool {
    BUILTIN_SIGNATURES.iter().any(|(key, _)| *key == name) || OTHER_BUILTINS.contains(&name)
}

fn builtin_signature(name: &str) -> Option<&'static str> {
    BUILTIN_SIGNATURES
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, sig)| *sig)
}

#[derive(Debug, Clone)]
pub struct TypeRef {
    pub expr: String,
    pub file: String,
    pub at: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ModRef {
    pub module: String,
    pub level: u32,
    pub from: String,
    pub target: String,
    pub entry: String,
    pub external: bool,
}

#[derive(Debug, Clone)]
pub struct ClassDecl {
    pub name: String,
    pub file: String,
    pub scope: Option<ScopeId>,
    pub hit: Option<PySymbolHit>,
    /// Concrete type arguments for a generic class use, e.g. `Box[User]`
    /// maps T -> User for members and return annotations.
    pub subst: HashMap<String, String>,
    /// Module where each type argument was written, so `Box[User]` can
    /// resolve `User` even when the generic class is defined elsewhere.
    pub subst_files: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub enum Val {
    Instance(TypeRef),
    Object(ClassDecl),
    Class(ClassDecl),
    Super(ClassDecl),
    Module(ModRef),
    Func {
        name: String,
        returns: Option<TypeRef>,
        owner: Option<ClassDecl>,
        /// Value inferred from a simple `return <expr>` when no annotation
        /// is present.
        inferred: Option<Box<Val>>,
    },
    /// Alternatives merged from a union type or multiple inferred returns.
    Union(Vec<Val>),
}

#[derive(Debug, Clone)]
struct MemberValue {
    local: Option<(BindingId, Option<ClassDecl>)>,
    hit: Option<(PySymbolHit, String, Option<ClassDecl>)>,
    module: Option<ModRef>,
    builtin: Option<(String, Option<TypeRef>)>,
}

#[derive(Debug, Clone)]
struct Member {
    location: PyLocation,
    value: MemberValue,
}

impl Member {
    fn empty() -> MemberValue {
        MemberValue {
            local: None,
            hit: None,
            module: None,
            builtin: None,
        }
    }
}

#[derive(Debug, Clone)]
struct SearchRow {
    path: String,
    line: u32,
    column: u32,
    preview: String,
    rel_path: String,
}

#[derive(Debug, Clone)]
pub struct Outcome {
    pub locations: Vec<PyLocation>,
    pub approximate: bool,
}

impl Outcome {
    pub fn none() -> Outcome {
        Outcome {
            locations: Vec::new(),
            approximate: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Definition,
    Hover,
}

#[derive(Debug, Clone)]
struct Behind {
    cls: ClassDecl,
    is_class: bool,
    super_only: bool,
}

#[derive(Debug, Clone)]
enum Head {
    Name(String),
    Literal(String),
    Paren(String),
}

#[derive(Debug, Clone)]
enum Step {
    Attr(String),
    Call(String),
    Index(String),
}

struct Chain {
    head: Head,
    steps: Vec<Step>,
}

pub struct Resolver<'a> {
    workspace: String,
    path: String,
    analysis: &'a Analysis,
    mode: Mode,
    roots: Vec<String>,
    imports_cache: HashMap<String, Option<ModRef>>,
    symbols_cache: HashMap<String, Vec<PySymbolHit>>,
    names_cache: HashMap<String, Option<PyNameResolution>>,
    searches_cache: HashMap<String, Vec<SearchRow>>,
    inferred_cache: HashMap<String, Option<TypeRef>>,
    cross_depth: u32,
}

fn dirname(path: &str) -> String {
    match path.rfind(['/', '\\']) {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(index) if index == 2 && path.as_bytes().get(1) == Some(&b':') => {
            path[..=index].to_string()
        }
        Some(index) => path[..index].to_string(),
    }
}

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn root_for(roots: &[String], path: &str) -> Option<String> {
    let mut best: Option<String> = None;
    for raw in roots {
        let trimmed = raw.trim_end_matches(['/', '\\']);
        let root = if trimmed.is_empty() {
            raw.as_str()
        } else {
            trimmed
        };
        let matches = path == root
            || (path.starts_with(root)
                && (root.ends_with(['/', '\\'])
                    || path[root.len()..].starts_with(['/', '\\'])));
        if matches {
            if best.as_ref().is_none_or(|b| root.len() > b.len()) {
                best = Some(root.to_string());
            }
        }
    }
    best
}

pub fn guess_py_package(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let rest = ["/site-packages/", "/dist-packages/", "/typeshed/stdlib/"]
        .iter()
        .find_map(|marker| normalized.rsplit_once(marker).map(|(_, rest)| rest.to_string()))
        .or_else(|| {
            static RE: OnceLock<Regex> = OnceLock::new();
            let re = RE.get_or_init(|| {
                Regex::new(r"/lib/python\d+(?:\.\d+)*/(.+)$").expect("package regex")
            });
            re.captures(&normalized)
                .and_then(|caps| caps.get(1))
                .map(|m| m.as_str().to_string())
        })
        .unwrap_or_else(|| basename(path).to_string());
    let first = rest.split('/').next().unwrap_or(rest.as_str());
    let trimmed = first.strip_suffix(".pyi").or_else(|| first.strip_suffix(".py")).unwrap_or(first);
    trimmed.to_string()
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn last_segment(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or(name)
}

fn escape_regex(value: &str) -> String {
    regex::escape(value)
}

fn is_keyword_name(name: &str) -> bool {
    scope::is_keyword(name) && !matches!(name, "None" | "True" | "False")
}

fn is_special_keyword(name: &str) -> bool {
    matches!(name, "None" | "True" | "False")
}

impl<'a> Resolver<'a> {
    pub fn new(workspace: &str, path: &str, analysis: &'a Analysis, mode: Mode) -> Self {
        let mut roots = Vec::new();
        if !workspace.is_empty() {
            roots.push(workspace.to_string());
        }
        Resolver {
            workspace: workspace.to_string(),
            path: path.to_string(),
            analysis,
            mode,
            roots,
            imports_cache: HashMap::new(),
            symbols_cache: HashMap::new(),
            names_cache: HashMap::new(),
            searches_cache: HashMap::new(),
            inferred_cache: HashMap::new(),
            cross_depth: 0,
        }
    }

    fn is_external(&self, path: &str, hint: Option<bool>) -> bool {
        if self.roots.is_empty() {
            hint.unwrap_or(false)
        } else {
            root_for(&self.roots, path).is_none()
        }
    }

    fn detail(&self, path: &str, line: u32, external: bool) -> String {
        if external {
            return format!("{} · {}:{}", guess_py_package(path), basename(path), line);
        }
        let root = root_for(&self.roots, path);
        let rel = match root {
            Some(root) => {
                let rest = path
                    .strip_prefix(&root)
                    .unwrap_or(path)
                    .trim_start_matches(['/', '\\']);
                if rest.is_empty() {
                    basename(path).to_string()
                } else {
                    rest.replace('\\', "/")
                }
            }
            _ => basename(path).to_string(),
        };
        format!("{}:{}", rel, line)
    }

    fn to_mod(&self, resolution: Option<&PyImportResolution>, module: &str, level: u32, from: &str) -> Option<ModRef> {
        let resolution = resolution?;
        let target = resolution.dir.clone().or_else(|| resolution.path.clone())?;
        let entry = resolution
            .path
            .clone()
            .unwrap_or_else(|| {
                let dir = resolution.dir.as_deref().unwrap_or("");
                if dir.is_empty() {
                    "__init__.py".to_string()
                } else {
                    Path::new(dir).join("__init__.py").to_string_lossy().into_owned()
                }
            });
        let external = self.is_external(&entry, Some(resolution.external));
        Some(ModRef {
            module: module.to_string(),
            level,
            from: from.to_string(),
            target,
            entry,
            external,
        })
    }

    fn import_mod(&mut self, module: &str, level: u32, from: &str) -> Option<ModRef> {
        let key = format!(
            "{}\u{0}{}\u{0}{}",
            if level > 0 { from.to_string() } else { dirname(from) },
            level,
            module
        );
        if let Some(cached) = self.imports_cache.get(&key) {
            return cached.clone();
        }
        let resolution = resolve_py_import_sync(&self.workspace, from, module, level).ok();
        let result = self.to_mod(resolution.as_ref(), module, level, from);
        self.imports_cache.insert(key, result.clone());
        result
    }

    fn find_symbols(&mut self, path: &str, name: &str, owner: Option<&str>) -> Vec<PySymbolHit> {
        let key = format!("{}\u{0}{}\u{0}{}", path, name, owner.unwrap_or(""));
        if let Some(cached) = self.symbols_cache.get(&key) {
            return cached.clone();
        }
        let hits = find_py_symbols_sync(path, name, owner).unwrap_or_default();
        let hits: Vec<PySymbolHit> = hits.into_iter().filter(|hit| !hit.path.is_empty()).collect();
        self.symbols_cache.insert(key, hits.clone());
        hits
    }

    fn resolve_name(&mut self, name: &str, file: &str) -> Option<PyNameResolution> {
        let key = format!("{}\u{0}{}", file, name);
        if let Some(cached) = self.names_cache.get(&key) {
            return cached.clone();
        }
        let result = resolve_py_name_sync(&self.workspace, file, name);
        let result = Some(result);
        self.names_cache.insert(key, result.clone());
        result
    }

    fn search_rows(&mut self, pattern: &str) -> Vec<SearchRow> {
        if let Some(cached) = self.searches_cache.get(pattern) {
            return cached.clone();
        }
        let hits = crate::files::search::search_python_fallback(&self.workspace, pattern);
        let rows: Vec<SearchRow> = hits
            .into_iter()
            .map(|hit| SearchRow {
                path: hit.path,
                line: hit.line,
                column: hit.column,
                preview: hit.preview,
                rel_path: hit.rel_path,
            })
            .collect();
        self.searches_cache.insert(pattern.to_string(), rows.clone());
        rows
    }

    fn hit_kind(hit: &PySymbolHit) -> String {
        if hit.kind == "function" && hit.owner.is_some() {
            "method".to_string()
        } else {
            hit.kind.clone()
        }
    }

    fn hit_signature(hit: &PySymbolHit, name: &str) -> String {
        if let Some(signature) = hit.signature.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if hit.kind == "attribute" || hit.kind == "variable" {
                return format!(
                    "{} {}",
                    if hit.kind == "attribute" { "attribute" } else { "var" },
                    signature
                );
            }
            return signature.to_string();
        }
        let collapsed = collapse(&hit.preview);
        let preview = collapsed.strip_suffix(':').unwrap_or(&collapsed);
        if !preview.is_empty() {
            return preview.to_string();
        }
        format!("{} {}", hit.kind, name)
    }

    fn hit_location(&self, hit: &PySymbolHit, name: &str, external: Option<bool>) -> PyLocation {
        let ext = self.is_external(&hit.path, external);
        let doc = hit.doc.clone().filter(|d| !d.is_empty());
        PyLocation {
            path: hit.path.clone(),
            line: hit.line,
            column: hit.column,
            external: ext,
            kind: Self::hit_kind(hit),
            name: name.to_string(),
            signature: Some(Self::hit_signature(hit, name)),
            doc,
            detail: self.detail(&hit.path, hit.line, ext),
        }
    }

    fn text_location(
        &self,
        offset: usize,
        name: &str,
        kind: &str,
        signature: Option<String>,
        doc: Option<String>,
    ) -> PyLocation {
        let (line, column) = self.analysis.position(offset);
        PyLocation {
            path: self.path.clone(),
            line,
            column,
            external: self.is_external(&self.path, Some(false)),
            kind: kind.to_string(),
            name: name.to_string(),
            signature: signature.filter(|s| !s.is_empty()),
            doc: doc.filter(|d| !d.is_empty()),
            detail: self.detail(&self.path, line, false),
        }
    }

    fn module_location(&self, module: &ModRef, name: &str) -> PyLocation {
        let label = if module.level > 0 {
            format!("{}{}", ".".repeat(module.level as usize), module.module)
        } else {
            module.module.clone()
        };
        let signature = format!(
            "module {}",
            if label.is_empty() { name } else { &label }
        );
        let detail = if module.external {
            format!("{} · {}", guess_py_package(&module.entry), basename(&module.entry))
        } else {
            let raw = self.detail(&module.entry, 1, false);
            raw.strip_suffix(":1").unwrap_or(&raw).to_string()
        };
        PyLocation {
            path: module.entry.clone(),
            line: 1,
            column: 1,
            external: module.external,
            kind: "module".to_string(),
            name: name.to_string(),
            signature: Some(signature),
            doc: None,
            detail,
        }
    }

    fn builtin_location(&self, name: &str, owner: Option<&str>) -> PyLocation {
        let signature = match owner {
            Some(owner) => format!("{}.{}()", owner, name),
            None => builtin_signature(name).unwrap_or(name).to_string(),
        };
        PyLocation {
            path: String::new(),
            line: 1,
            column: 1,
            external: true,
            kind: "builtin".to_string(),
            name: name.to_string(),
            signature: Some(signature),
            doc: None,
            detail: "builtins".to_string(),
        }
    }

    fn local_class(&self, scope: ScopeId) -> ClassDecl {
        ClassDecl {
            name: self
                .analysis
                .scopes
                .get(scope)
                .map(|s| s.name.clone())
                .unwrap_or_default(),
            file: self.path.clone(),
            scope: Some(scope),
            hit: None,
            subst: HashMap::new(),
            subst_files: HashMap::new(),
        }
    }

    fn hit_val(
        &mut self,
        hit: &PySymbolHit,
        name: &str,
        owner: Option<ClassDecl>,
        depth: u32,
    ) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        let subst = owner
            .as_ref()
            .map(|cls| cls.subst.clone())
            .unwrap_or_default();
        let subst_files = owner
            .as_ref()
            .map(|cls| cls.subst_files.clone())
            .unwrap_or_default();
        // An enum class attribute is an enum member: its value is an instance
        // of the enum class, not the assigned literal's type.
        if let Some(owner) = owner.as_ref() {
            if hit.kind == "attribute"
                && hit.owner.as_deref() == Some(owner.name.as_str())
                && self.is_enum_class(owner)
                && !is_self_attribute_hit(hit)
            {
                return Some(Val::Instance(TypeRef {
                    expr: owner.name.clone(),
                    file: owner.file.clone(),
                    at: None,
                }));
            }
        }
        let mut type_ref = hit
            .type_expr
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|expr| TypeRef {
                expr: expr.to_string(),
                file: hit.path.clone(),
                at: None,
            });
        if let Some(tr) = type_ref.as_mut() {
            *tr = subst_type_ref(tr, &subst, &subst_files);
        }
        let inferred = if type_ref.is_none()
            && matches!(hit.kind.as_str(), "function" | "method" | "property")
        {
            self.infer_hit_return(hit, depth + 1)
        } else {
            None
        };
        match hit.kind.as_str() {
            "class" => Some(Val::Class(ClassDecl {
                name: hit.name.clone(),
                file: hit.path.clone(),
                scope: None,
                hit: Some(hit.clone()),
                subst: HashMap::new(),
                subst_files: HashMap::new(),
            })),
            "function" | "method" => Some(Val::Func {
                name: name.to_string(),
                returns: type_ref.or(inferred),
                owner,
                inferred: None,
            }),
            _ => {
                if let Some(type_ref) = type_ref {
                    return Some(Val::Instance(type_ref));
                }
                if let Some(inferred) = inferred {
                    return Some(Val::Instance(inferred));
                }
                let init = hit.init_expr.as_deref().filter(|s| !s.is_empty())?;
                let mut val = self.eval_expr(init, &hit.path, None, depth + 1)?;
                if !subst.is_empty() {
                    val = self.subst_val(val, &subst, &subst_files, depth + 1);
                }
                Some(val)
            }
        }
    }

    /// Infer the return value of an unannotated function/method declared in
    /// another file by reusing the local analyzer on that file. Results are
    /// cached for this request only and hops are bounded.
    fn infer_hit_return(&mut self, hit: &PySymbolHit, depth: u32) -> Option<TypeRef> {
        if self.cross_depth >= MAX_CROSS_DEPTH || depth > MAX_DEPTH {
            return None;
        }
        let key = format!("{}:{}:{}:{}", hit.path, hit.line, hit.column, hit.name);
        if let Some(cached) = self.inferred_cache.get(&key) {
            return cached.clone();
        }
        let result = self.infer_hit_return_uncached(hit, depth);
        self.inferred_cache.insert(key, result.clone());
        result
    }

    fn infer_hit_return_uncached(&mut self, hit: &PySymbolHit, depth: u32) -> Option<TypeRef> {
        let metadata = std::fs::metadata(&hit.path).ok()?;
        if !metadata.is_file() || metadata.len() > 4 * 1024 * 1024 {
            return None;
        }
        let bytes = std::fs::read(&hit.path).ok()?;
        let text = String::from_utf8(bytes)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
        let analysis = scope::analyze(&text);
        let binding = analysis
            .bindings
            .iter()
            .position(|b| {
                b.kind == BindingKind::Function && b.name == hit.name && b.line == hit.line
            })?;
        let mut nested = Resolver::new(&self.workspace, &hit.path, &analysis, self.mode);
        nested.cross_depth = self.cross_depth + 1;
        let val = nested.binding_val(binding, 0)?;
        let inferred = match val {
            Val::Func {
                returns: Some(returns),
                ..
            } => return Some(returns),
            Val::Func {
                inferred: Some(inferred),
                ..
            } => *inferred,
            other => other,
        };
        nested.val_to_type_ref(&inferred, &hit.path, depth + 1)
    }

    fn val_to_type_ref(&self, val: &Val, fallback_file: &str, depth: u32) -> Option<TypeRef> {
        if depth > MAX_DEPTH {
            return None;
        }
        match val {
            Val::Instance(type_ref) => Some(type_ref.clone()),
            Val::Object(cls) | Val::Class(cls) | Val::Super(cls) => Some(TypeRef {
                expr: cls.name.clone(),
                file: cls.file.clone(),
                at: None,
            }),
            Val::Union(variants) => {
                let mut exprs: Vec<String> = Vec::new();
                let mut file: Option<String> = None;
                for variant in variants {
                    let type_ref = self.val_to_type_ref(variant, fallback_file, depth + 1)?;
                    if file.is_none() {
                        file = Some(type_ref.file.clone());
                    }
                    if !exprs.contains(&type_ref.expr) {
                        exprs.push(type_ref.expr);
                    }
                }
                if exprs.is_empty() {
                    None
                } else {
                    Some(TypeRef {
                        expr: exprs.join(" | "),
                        file: file.unwrap_or_else(|| fallback_file.to_string()),
                        at: None,
                    })
                }
            }
            _ => None,
        }
    }

    fn resolution_val(
        &mut self,
        resolution: Option<PyNameResolution>,
        name: &str,
        file: &str,
        depth: u32,
    ) -> Option<Val> {
        let resolution = resolution?;
        if let Some(hit) = resolution.symbols.first() {
            return self.hit_val(hit, name, None, depth + 1);
        }
        if let Some(module) = resolution.module.as_ref() {
            let module_name = module.module.clone();
            if let Some(mod_ref) = self.to_mod(Some(module), &module_name, 0, file) {
                return Some(Val::Module(mod_ref));
            }
        }
        None
    }

    fn name_val(&mut self, name: &str, file: &str, at: Option<usize>, depth: u32) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        if file == self.path {
            let binding = match at {
                Some(at) => self.analysis.lookup_binding(name, at),
                None => self.analysis.module_last_binding(name),
            };
            if let Some(binding) = binding {
                return self.binding_val(binding, depth + 1);
            }
            if is_builtin(name) {
                return None;
            }
        }
        let resolution = self.resolve_name(name, file);
        self.resolution_val(resolution, name, file, depth + 1)
    }

    fn class_of_type(&mut self, type_ref: &TypeRef, depth: u32) -> Option<ClassDecl> {
        if depth > MAX_DEPTH {
            return None;
        }
        let unwrapped = scope::py_unwrap_type(&type_ref.expr);
        let (base, args) = scope::py_generic(&unwrapped);
        if !is_qualified_name(&base) {
            return None;
        }
        let parts: Vec<&str> = base.split('.').collect();
        let last = *parts.last()?;
        let qualified_builtin = base.starts_with("typing.")
            || base.starts_with("builtins.")
            || base.starts_with("collections.")
            || base.starts_with("t.");
        if BUILTIN_TYPES.contains(&last) && (parts.len() == 1 || qualified_builtin) {
            return None;
        }
        let mut val = self.name_val(parts[0], &type_ref.file, type_ref.at, depth + 1);
        for part in parts.iter().skip(1) {
            let current = val?;
            let members = self.attr_members(current, part, depth + 1);
            val = self.first_value(members, depth + 1);
        }
        match val {
            Some(Val::Class(cls)) => Some(self.with_args(cls, args, Some(&type_ref.file))),
            Some(Val::Instance(inner)) => {
                // A type alias (`type Alias = Client`, `Alias: TypeAlias = ...`,
                // `Alias = Client`) evaluates to the aliased class; a generic
                // alias such as `list[Client]` resolves no further here. A
                // TypeVar/NewType initializer may itself have been recorded
                // as a constructor call, so fall back to the alias target.
                if inner.expr != type_ref.expr && inner.expr != unwrapped {
                    if let Some(cls) = self.class_of_type(&inner, depth + 1) {
                        return Some(cls);
                    }
                }
                self.alias_class(&base, &type_ref.file, type_ref.at, depth + 1)
            }
            _ => self.alias_class(&base, &type_ref.file, type_ref.at, depth + 1),
        }
    }

    /// Type parameters declared by a generic class: PEP 695 `[T]` list, or
    /// `Generic[T]` / `Protocol[T]` in the base list.
    fn class_type_params(&mut self, cls: &ClassDecl) -> Vec<String> {
        let mut params = Vec::new();
        if let Some(scope_id) = cls.scope {
            if let Some(scope) = self.analysis.scopes.get(scope_id) {
                params.extend(scope.type_params.iter().cloned());
                for base in &scope.bases {
                    collect_generic_params(base, &mut params);
                }
            }
        }
        if let Some(hit) = &cls.hit {
            params.extend(hit.type_params.iter().cloned());
            for base in &hit.bases {
                collect_generic_params(base, &mut params);
            }
        }
        let mut seen = HashSet::new();
        params.retain(|param| seen.insert(param.clone()));
        params
    }

    fn with_args(&mut self, mut cls: ClassDecl, args: Vec<String>, arg_file: Option<&str>) -> ClassDecl {
        if args.is_empty() {
            return cls;
        }
        let params = self.class_type_params(&cls);
        if params.is_empty() {
            return cls;
        }
        for (param, arg) in params.iter().zip(args.iter()) {
            let arg = arg.trim();
            if !arg.is_empty() {
                cls.subst.insert(param.clone(), arg.to_string());
                if let Some(file) = arg_file {
                    cls.subst_files.insert(param.clone(), file.to_string());
                }
            }
        }
        cls
    }

    /// Resolve a bare TypeVar to its bound/constraint, or a NewType to its
    /// underlying type, so annotations using them still navigate.
    fn alias_class(
        &mut self,
        expr: &str,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> Option<ClassDecl> {
        if depth > MAX_DEPTH || expr.contains('.') {
            return None;
        }
        let (init, origin) = self.binding_init_expr(expr, file, at, depth + 1)?;
        let target = alias_target(&init)?;
        if target == expr {
            return None;
        }
        let resolve_in = |this: &mut Self, origin_file: &str, at: Option<usize>| {
            this.class_of_type(
                &TypeRef {
                    expr: target.clone(),
                    file: origin_file.to_string(),
                    at,
                },
                depth + 1,
            )
        };
        if origin != file {
            if let Some(cls) = resolve_in(self, &origin, None) {
                return Some(cls);
            }
        }
        resolve_in(self, file, at)
    }

    fn binding_init_expr(
        &mut self,
        name: &str,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> Option<(String, String)> {
        if depth > MAX_DEPTH {
            return None;
        }
        if file == self.path {
            let binding = match at {
                Some(at) => self.analysis.lookup_binding(name, at),
                None => self.analysis.module_last_binding(name),
            };
            if let Some(binding) = binding {
                let b = self.analysis.bindings.get(binding)?;
                if b.kind != BindingKind::Import {
                    if let Some(init) = b.extra.init_expr.clone().filter(|s| !s.is_empty()) {
                        return Some((init, self.path.clone()));
                    }
                    return None;
                }
            }
        }
        let resolution = self.resolve_name(name, file)?;
        let hit = resolution.symbols.first()?;
        let init = hit.init_expr.clone().filter(|s| !s.is_empty())?;
        Some((init, hit.path.clone()))
    }

    fn subst_val(
        &mut self,
        val: Val,
        subst: &HashMap<String, String>,
        subst_files: &HashMap<String, String>,
        depth: u32,
    ) -> Val {
        if subst.is_empty() || depth > MAX_DEPTH {
            return val;
        }
        match val {
            Val::Instance(tr) => Val::Instance(subst_type_ref(&tr, subst, subst_files)),
            Val::Func {
                name,
                returns,
                owner,
                inferred,
            } => Val::Func {
                name,
                returns: returns.map(|r| subst_type_ref(&r, subst, subst_files)),
                owner: owner.map(|cls| self.apply_class_subst(cls, subst, subst_files, depth + 1)),
                inferred: inferred.map(|val| {
                    Box::new(self.subst_val(*val, subst, subst_files, depth + 1))
                }),
            },
            Val::Object(cls) => Val::Object(self.apply_class_subst(cls, subst, subst_files, depth + 1)),
            Val::Class(cls) => Val::Class(self.apply_class_subst(cls, subst, subst_files, depth + 1)),
            Val::Super(cls) => Val::Super(self.apply_class_subst(cls, subst, subst_files, depth + 1)),
            Val::Module(module) => Val::Module(module),
            Val::Union(variants) => Val::Union(
                variants
                    .into_iter()
                    .map(|variant| self.subst_val(variant, subst, subst_files, depth + 1))
                    .collect(),
            ),
        }
    }

    /// Map an outer type substitution into a class value. A bare `self` value
    /// inside a generic class has no arguments of its own, so it inherits the
    /// receiver's arguments for its own type parameters.
    fn apply_class_subst(
        &mut self,
        mut cls: ClassDecl,
        subst: &HashMap<String, String>,
        subst_files: &HashMap<String, String>,
        depth: u32,
    ) -> ClassDecl {
        if subst.is_empty() || depth > MAX_DEPTH {
            return cls;
        }
        if cls.subst.is_empty() {
            let params = self.class_type_params(&cls);
            let mut resolved = HashMap::new();
            let mut resolved_files = HashMap::new();
            for param in params {
                if let Some(value) = subst.get(&param) {
                    resolved.insert(param.clone(), value.clone());
                    if let Some(file) = subst_files.get(&param) {
                        resolved_files.insert(param, file.clone());
                    }
                }
            }
            if !resolved.is_empty() {
                cls.subst = resolved;
                cls.subst_files = resolved_files;
                return cls;
            }
        }
        if !cls.subst.is_empty() {
            let mut mapped = HashMap::new();
            let mut mapped_files = cls.subst_files.clone();
            for (key, value) in &cls.subst {
                let (next, origin) = subst_type_impl(value, subst, Some(subst_files));
                mapped.insert(key.clone(), next);
                if let Some(file) = origin {
                    mapped_files.insert(key.clone(), file);
                }
            }
            cls.subst = mapped;
            cls.subst_files = mapped_files;
        }
        cls
    }

    fn first_value(&mut self, members: Vec<Member>, depth: u32) -> Option<Val> {
        for member in members.into_iter().take(3) {
            if let Some(val) = self.member_value(&member, depth) {
                return Some(val);
            }
        }
        None
    }

    fn class_behind(&mut self, val: &Val, depth: u32) -> Option<Behind> {
        match val {
            Val::Object(cls) => Some(Behind {
                cls: cls.clone(),
                is_class: false,
                super_only: false,
            }),
            Val::Class(cls) => Some(Behind {
                cls: cls.clone(),
                is_class: true,
                super_only: false,
            }),
            Val::Super(cls) => Some(Behind {
                cls: cls.clone(),
                is_class: false,
                super_only: true,
            }),
            Val::Instance(type_ref) => {
                let expr = scope::py_unwrap_type(&type_ref.expr);
                let (meta, inner) = type_meta(&expr);
                let cls = self.class_of_type(
                    &TypeRef {
                        expr: inner,
                        file: type_ref.file.clone(),
                        at: type_ref.at,
                    },
                    depth + 1,
                )?;
                Some(Behind {
                    cls,
                    is_class: meta,
                    super_only: false,
                })
            }
            _ => None,
        }
    }

    fn binding_val(&mut self, binding: BindingId, depth: u32) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        let Some(b) = self.analysis.bindings.get(binding).cloned() else {
            return None;
        };
        let file = self.path.clone();
        if b.kind == BindingKind::Param {
            if let Some(of_class) = b.extra.of_class {
                let cls = self.local_class(of_class);
                return Some(if b.extra.is_class_ref {
                    Val::Class(cls)
                } else {
                    Val::Object(cls)
                });
            }
        }
        if b.kind == BindingKind::Function {
            let returns = b
                .extra
                .returns
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|expr| TypeRef {
                    expr: expr.to_string(),
                    file: file.clone(),
                    at: Some(b.offset),
                });
            let owner = b.extra.scope.and_then(|scope| {
                self.analysis
                    .scopes
                    .get(scope)
                    .and_then(|sc| sc.method_of)
                    .map(|method_of| self.local_class(method_of))
            });
            let inferred = if returns.is_none() {
                let candidates: Vec<Val> = b
                    .extra
                    .return_exprs
                    .iter()
                    .filter_map(|candidate| {
                        self.eval_expr(&candidate.expr, &file, candidate.at, depth + 1)
                    })
                    .collect();
                merge_vals(candidates).map(Box::new)
            } else {
                None
            };
            if b.extra.decorators.iter().any(|name| is_property_decorator(name)) {
                if let Some(returns) = returns {
                    return Some(Val::Instance(returns));
                }
                return inferred.map(|val| *val);
            }
            return Some(Val::Func {
                name: b.name.clone(),
                returns,
                owner,
                inferred,
            });
        }
        // Enum members are instances of their enum class, not plain values of
        // the assigned literal type; `Member.value`, `.name` and custom
        // attributes then navigate through the enum class and its bases.
        if b.kind == BindingKind::Var && self.analysis.binding_in_class_scope(binding) {
            if let Some(owner) = self.binding_class_scope(binding) {
                let cls = self.local_class(owner);
                if self.is_enum_class(&cls) {
                    return Some(Val::Instance(TypeRef {
                        expr: cls.name,
                        file,
                        at: Some(b.offset),
                    }));
                }
            }
        }
        if b.kind == BindingKind::Class {
            if let Some(scope) = b.extra.scope {
                return Some(Val::Class(self.local_class(scope)));
            }
        }
        if b.kind == BindingKind::Import {
            if let Some(index) = b.extra.import {
                if let Some(spec) = self.analysis.imports.get(index).cloned() {
                    return self.import_val(&spec, depth);
                }
            }
        }
        let unpacked = !b.extra.unpack.is_empty();
        if let Some(type_expr) = b
            .extra
            .type_expr
            .as_deref()
            .filter(|s| !s.is_empty() && !is_bare_annotation(s))
        {
            if !unpacked || b.kind == BindingKind::Param {
                return Some(Val::Instance(TypeRef {
                    expr: type_expr.to_string(),
                    file,
                    at: Some(b.offset),
                }));
            }
        }
        let init_expr = b.extra.init_expr.as_deref().filter(|s| !s.is_empty());
        if init_expr.is_none() || b.extra.star.is_some() {
            return None;
        }
        let at = b.extra.value_from.or(Some(b.offset));
        let mut val = self.eval_expr(init_expr.unwrap(), &file, at, depth + 1);
        if let Some(v) = val.take() {
            val = match b.extra.role {
                Some(Role::Iter) => self.iter_value(v, depth + 1),
                Some(Role::Enter) => self.enter_val(v, depth + 1, false),
                Some(Role::AsyncEnter) => self.enter_val(v, depth + 1, true),
                _ => Some(v),
            };
        }
        for index in b.extra.unpack.iter().copied() {
            val = match val {
                Some(Val::Union(variants)) => merge_vals(
                    variants
                        .into_iter()
                        .filter_map(|variant| unpack_val(variant, index))
                        .collect(),
                ),
                Some(v) => unpack_val(v, index),
                None => None,
            };
        }
        val
    }

    fn import_val(&mut self, spec: &ImportSpec, depth: u32) -> Option<Val> {
        let targets = self.import_targets(spec, spec.name.as_deref());
        if let Some(mod_ref) = targets.mod_ref {
            return Some(Val::Module(mod_ref));
        }
        let hit = targets.hits.first()?.clone();
        let name = spec.name.clone().unwrap_or_else(|| spec.bound.clone());
        self.hit_val(&hit, &name, None, depth + 1)
    }

    fn import_targets(&mut self, spec: &ImportSpec, name: Option<&str>) -> ImportTargets {
        let path = self.path.clone();
        if spec.kind == ImportKind::Import || name.is_none() {
            let module = if spec.kind == ImportKind::Import && spec.alias.is_none() && name.is_none() {
                spec.module.split('.').next().unwrap_or("").to_string()
            } else {
                spec.module.clone()
            };
            let mod_ref = self.import_mod(&module, spec.level, &path);
            return ImportTargets {
                hits: Vec::new(),
                mod_ref,
                external: false,
            };
        }
        let name = name.unwrap();
        if name == "*" {
            return ImportTargets {
                hits: Vec::new(),
                mod_ref: None,
                external: false,
            };
        }
        let base = self.import_mod(&spec.module, spec.level, &path);
        let hits = match base.as_ref() {
            Some(base) => self.find_symbols(&base.target, name, None),
            None => Vec::new(),
        };
        if !hits.is_empty() {
            return ImportTargets {
                hits,
                mod_ref: None,
                external: base.as_ref().map(|b| b.external).unwrap_or(false),
            };
        }
        let sub_name = if spec.module.is_empty() {
            name.to_string()
        } else {
            format!("{}.{}", spec.module, name)
        };
        let sub = self.import_mod(&sub_name, spec.level, &path);
        ImportTargets {
            external: sub.as_ref().map(|s| s.external).unwrap_or(false),
            mod_ref: sub,
            hits: Vec::new(),
        }
    }

    fn enter_val(&mut self, val: Val, depth: u32, async_: bool) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        match val {
            Val::Union(variants) => {
                let entered: Vec<Val> = variants
                    .into_iter()
                    .filter_map(|variant| self.enter_val(variant, depth + 1, async_))
                    .collect();
                merge_vals(entered)
            }
            Val::Object(_) | Val::Instance(_) => {
                let mut entered = if async_ {
                    let members = self.attr_members(val.clone(), "__aenter__", depth + 1);
                    self.first_value(members, depth + 1)
                } else {
                    None
                };
                if entered.is_none() {
                    let members = self.attr_members(val.clone(), "__enter__", depth + 1);
                    entered = self.first_value(members, depth + 1);
                }
                if let Some(func @ Val::Func { .. }) = entered {
                    if let Val::Func { inferred: Some(val), .. } = &func {
                        return Some((**val).clone());
                    }
                    if let Val::Func { returns: Some(ret), .. } = &func {
                        if scope::py_unwrap_type(&ret.expr) != "Self" {
                            return self.call_val(func, depth + 1);
                        }
                    }
                }
                Some(val)
            }
            other => Some(other),
        }
    }

    /// Element value produced by iterating `val`. Handles union alternatives,
    /// builtin containers and simple custom `__iter__` implementations.
    fn iter_value(&mut self, val: Val, depth: u32) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        match val {
            Val::Union(variants) => {
                let elems: Vec<Val> = variants
                    .into_iter()
                    .filter_map(|variant| self.iter_value(variant, depth + 1))
                    .collect();
                merge_vals(elems)
            }
            Val::Instance(type_ref) => {
                let branches = scope::py_union_types(&type_ref.expr);
                if branches.len() > 1 {
                    let elems: Vec<Val> = branches
                        .into_iter()
                        .filter_map(|branch| {
                            self.iter_value(
                                Val::Instance(TypeRef {
                                    expr: branch,
                                    file: type_ref.file.clone(),
                                    at: type_ref.at,
                                }),
                                depth + 1,
                            )
                        })
                        .collect();
                    return merge_vals(elems);
                }
                if let Some(elem) = scope::py_elem_type(&type_ref.expr) {
                    return Some(Val::Instance(TypeRef {
                        expr: elem,
                        file: type_ref.file,
                        at: type_ref.at,
                    }));
                }
                let members = self.attr_members(Val::Instance(type_ref), "__iter__", depth + 1);
                let iter = self.first_value(members, depth + 1);
                if let Some(func @ Val::Func { .. }) = iter {
                    if let Some(iterated) = self.call_val(func, depth + 1) {
                        return self.iter_value(iterated, depth + 1);
                    }
                }
                None
            }
            Val::Object(_) => {
                let members = self.attr_members(val, "__iter__", depth + 1);
                let iter = self.first_value(members, depth + 1);
                if let Some(func @ Val::Func { .. }) = iter {
                    if let Some(iterated) = self.call_val(func, depth + 1) {
                        return self.iter_value(iterated, depth + 1);
                    }
                }
                None
            }
            Val::Class(cls) => {
                if self.is_enum_class(&cls) {
                    Some(Val::Instance(TypeRef {
                        expr: cls.name,
                        file: cls.file,
                        at: None,
                    }))
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn binding_kind(&self, binding: BindingId) -> &'static str {
        let Some(b) = self.analysis.bindings.get(binding) else {
            return "variable";
        };
        match b.kind {
            BindingKind::Param => "param",
            BindingKind::Function => {
                if b.extra.decorators.iter().any(|name| is_property_decorator(name)) {
                    "property"
                } else {
                    let is_method = b
                        .extra
                        .scope
                        .and_then(|scope| self.analysis.scopes.get(scope))
                        .and_then(|scope| scope.method_of)
                        .is_some();
                    if is_method { "method" } else { "function" }
                }
            }
            BindingKind::Class => "class",
            BindingKind::Import => "import",
            BindingKind::Attribute => "attribute",
            BindingKind::Var if self.analysis.binding_in_class_scope(binding) => "attribute",
            _ => "variable",
        }
    }

    fn binding_class_scope(&self, binding: BindingId) -> Option<ScopeId> {
        self.analysis.scope_order.iter().copied().find(|&scope_id| {
            self.analysis.scopes.get(scope_id).is_some_and(|scope| {
                scope.kind == ScopeKind::Class
                    && (scope.bindings.contains(&binding) || scope.attrs.contains(&binding))
            })
        })
    }

    /// Enum subclasses expose members as instances of the enum class; detect
    /// the common stdlib enum bases without needing to resolve them first.
    fn is_enum_class(&self, cls: &ClassDecl) -> bool {
        let bases: Vec<String> = if let Some(scope_id) = cls.scope {
            self.analysis
                .scopes
                .get(scope_id)
                .map(|scope| scope.bases.clone())
                .unwrap_or_default()
        } else if let Some(hit) = &cls.hit {
            hit.bases.clone()
        } else {
            Vec::new()
        };
        bases.iter().any(|base| {
            let (name, _) = scope::py_generic(&scope::py_unwrap_type(base));
            matches!(
                last_segment(&name),
                "Enum" | "IntEnum" | "StrEnum" | "Flag" | "IntFlag" | "ReprEnum"
            )
        })
    }

    /// The receiver class keeps its own identity for `Self` returns while
    /// inheriting type arguments from the generic base that defined a member.
    fn receiver_class(&self, receiver: &ClassDecl, current: &ClassDecl) -> ClassDecl {
        let mut merged = receiver.clone();
        for (key, value) in &current.subst {
            merged.subst.insert(key.clone(), value.clone());
        }
        for (key, value) in &current.subst_files {
            merged.subst_files.insert(key.clone(), value.clone());
        }
        merged
    }

    fn binding_signature(&self, binding: BindingId, in_class: bool) -> String {
        let Some(b) = self.analysis.bindings.get(binding) else {
            return String::new();
        };
        if let Some(sig) = b.extra.signature.as_deref().filter(|s| !s.is_empty()) {
            return sig.to_string();
        }
        let type_expr = b.extra.type_expr.as_deref().filter(|s| !s.is_empty());
        if b.kind == BindingKind::Var && self.analysis.binding_in_class_scope(binding) {
            if let Some(owner) = self.binding_class_scope(binding) {
                let cls = self.local_class(owner);
                if self.is_enum_class(&cls) {
                    return typed_name("attribute ", &b.name, Some(&cls.name));
                }
            }
        }
        if b.kind == BindingKind::Param {
            let star = b.extra.star.map(|s| s.as_str()).unwrap_or("");
            let prefix = format!("param {}", star);
            let ty = if b.extra.star.is_some() { None } else { type_expr };
            let mut out = typed_name(&prefix, &b.name, ty);
            if let Some(default) = b.extra.default_expr.as_deref().filter(|s| !s.is_empty()) {
                out.push_str(" = ");
                out.push_str(default);
            }
            return out;
        }
        let prefix = if in_class || b.kind == BindingKind::Attribute {
            "attribute "
        } else {
            "var "
        };
        typed_name(prefix, &b.name, type_expr)
    }

    fn local_member(&self, binding: BindingId, cls: Option<ClassDecl>) -> Member {
        let Some(b) = self.analysis.bindings.get(binding) else {
            return Member {
                location: self.text_location(0, "", "variable", None, None),
                value: Member::empty(),
            };
        };
        let location = self.text_location(
            b.offset,
            &b.name,
            self.binding_kind(binding),
            Some(self.binding_signature(binding, cls.is_some())),
            b.extra.doc.clone(),
        );
        Member {
            location,
            value: MemberValue {
                local: Some((binding, cls)),
                ..Member::empty()
            },
        }
    }

    fn hit_member(&self, hit: &PySymbolHit, name: &str, owner: Option<ClassDecl>, external: Option<bool>) -> Member {
        let mut location = self.hit_location(hit, name, external);
        if let Some(owner) = owner.as_ref() {
            if hit.kind == "attribute"
                && hit.owner.as_deref() == Some(owner.name.as_str())
                && self.is_enum_class(owner)
                && !is_self_attribute_hit(hit)
            {
                location.signature = Some(typed_name("attribute ", &hit.name, Some(&owner.name)));
            }
        }
        Member {
            location,
            value: MemberValue {
                hit: Some((hit.clone(), name.to_string(), owner)),
                ..Member::empty()
            },
        }
    }

    fn member_value(&mut self, member: &Member, depth: u32) -> Option<Val> {
        if let Some((binding, cls)) = member.value.local.as_ref() {
            let mut val = self.binding_val(*binding, depth + 1)?;
            if let Val::Func { owner, .. } = &mut val {
                if let Some(cls) = cls.clone() {
                    *owner = Some(cls);
                }
            }
            if let Some(cls) = cls.as_ref() {
                val = self.subst_val(val, &cls.subst, &cls.subst_files, depth + 1);
            }
            return Some(val);
        }
        if let Some((hit, name, owner)) = member.value.hit.as_ref() {
            return self.hit_val(hit, name, owner.clone(), depth + 1);
        }
        if let Some(module) = member.value.module.as_ref() {
            return Some(Val::Module(module.clone()));
        }
        if let Some((name, returns)) = member.value.builtin.as_ref() {
            return Some(Val::Func {
                name: name.clone(),
                returns: returns.clone(),
                owner: None,
                inferred: None,
            });
        }
        None
    }

    fn members_of(&mut self, cls: &ClassDecl, name: &str, depth: u32, super_only: bool) -> Vec<Member> {
        if depth > MAX_DEPTH {
            return Vec::new();
        }
        let chain = self.mro(cls, depth);
        for (index, current) in chain.iter().enumerate() {
            if super_only && index == 0 {
                continue;
            }
            let receiver = self.receiver_class(cls, current);
            if let Some(scope_id) = current.scope {
                let Some(scope) = self.analysis.scopes.get(scope_id).cloned() else {
                    continue;
                };
                let _ = scope;
                let own = self.analysis.class_members(scope_id, name);
                let body = own.iter().copied().find(|id| {
                    self.analysis
                        .bindings
                        .get(*id)
                        .is_some_and(|b| b.kind != BindingKind::Attribute)
                });
                let init = own.iter().copied().find(|id| {
                    self.analysis.bindings.get(*id).is_some_and(|b| {
                        b.kind == BindingKind::Attribute
                            && self.analysis.inside_method(scope_id, b.offset, "__init__")
                    })
                });
                let best = body.or(init).or_else(|| own.first().copied());
                if let Some(best) = best {
                    return vec![self.local_member(best, Some(receiver))];
                }
                continue;
            }
            if current.hit.is_some() {
                let hits = self.find_symbols(&current.file.clone(), name, Some(&current.name));
                let own: Vec<PySymbolHit> = hits
                    .into_iter()
                    .filter(|hit| {
                        hit.path == current.file && hit.owner.as_deref() == Some(current.name.as_str())
                    })
                    .collect();
                if !own.is_empty() {
                    return own
                        .iter()
                        .map(|hit| self.hit_member(hit, name, Some(receiver.clone()), None))
                        .collect();
                }
            }
        }
        if super_only {
            return Vec::new();
        }
        if let Some(scope_id) = cls.scope {
            let parent_is_module = self
                .analysis
                .scopes
                .get(scope_id)
                .and_then(|scope| scope.parent)
                .and_then(|parent| self.analysis.scopes.get(parent))
                .is_some_and(|parent| parent.kind == ScopeKind::Module);
            if parent_is_module {
                let hits = self.find_symbols(&self.path.clone(), name, Some(&cls.name));
                return hits
                    .into_iter()
                    .filter(|hit| hit.path != self.path)
                    .map(|hit| self.hit_member(&hit, name, Some(cls.clone()), None))
                    .collect();
            }
        }
        Vec::new()
    }

    /// Resolved direct bases of a class, with the current generic
    /// substitution applied to each base expression. Typing-only bases that
    /// never contribute runtime members are skipped.
    fn class_bases(&mut self, cls: &ClassDecl, depth: u32) -> Vec<ClassDecl> {
        if depth > MAX_DEPTH {
            return Vec::new();
        }
        let mut raw: Vec<(String, String, Option<usize>)> = Vec::new();
        if let Some(scope_id) = cls.scope {
            if let Some(scope) = self.analysis.scopes.get(scope_id) {
                for base in &scope.bases {
                    raw.push((base.clone(), self.path.clone(), Some(scope.from)));
                }
            }
        } else if let Some(hit) = &cls.hit {
            for base in &hit.bases {
                raw.push((base.clone(), hit.path.clone(), None));
            }
        }
        let mut out = Vec::new();
        for (base, file, at) in raw {
            let expr = subst_type(&base, &cls.subst);
            let (name, _) = scope::py_generic(&scope::py_unwrap_type(&expr));
            let short = last_segment(&name);
            if matches!(
                short,
                "Generic" | "Protocol" | "TypedDict" | "NamedTuple" | "object"
            ) {
                continue;
            }
            if let Some(base_cls) = self.class_of_type(&TypeRef { expr, file, at }, depth + 1) {
                if class_key(&base_cls) != class_key(cls) {
                    out.push(base_cls);
                }
            }
        }
        out
    }

    /// C3 linearization with cycle and inconsistency fallbacks.
    fn mro(&mut self, cls: &ClassDecl, depth: u32) -> Vec<ClassDecl> {
        if depth > MAX_DEPTH {
            return vec![cls.clone()];
        }
        let bases = self.class_bases(cls, depth);
        let mut out = vec![cls.clone()];
        if bases.is_empty() {
            return out;
        }
        let mut seqs: Vec<std::collections::VecDeque<ClassDecl>> = Vec::new();
        for base in &bases {
            seqs.push(self.mro(base, depth + 1).into());
        }
        seqs.push(bases.into_iter().collect());
        let mut seen: HashSet<String> = HashSet::new();
        seen.insert(class_key(cls));
        loop {
            for seq in seqs.iter_mut() {
                while seq.front().is_some_and(|c| seen.contains(&class_key(c))) {
                    seq.pop_front();
                }
            }
            if seqs.iter().all(|seq| seq.is_empty()) {
                break;
            }
            let mut picked = None;
            for (index, seq) in seqs.iter().enumerate() {
                let Some(head) = seq.front() else { continue };
                let key = class_key(head);
                let in_tail = seqs.iter().enumerate().any(|(other_index, other)| {
                    other_index != index
                        && other.iter().skip(1).any(|candidate| {
                            let candidate_key = class_key(candidate);
                            candidate_key == key && !seen.contains(&candidate_key)
                        })
                });
                if !in_tail {
                    picked = Some(index);
                    break;
                }
            }
            match picked {
                Some(index) => {
                    if let Some(item) = seqs[index].pop_front() {
                        if seen.insert(class_key(&item)) {
                            out.push(item);
                        }
                    }
                }
                None => {
                    for seq in seqs.iter_mut() {
                        while let Some(item) = seq.pop_front() {
                            if seen.insert(class_key(&item)) {
                                out.push(item);
                            }
                        }
                    }
                    break;
                }
            }
        }
        out
    }

    fn module_members(&mut self, module: &ModRef, name: &str) -> Vec<Member> {
        let hits = self.find_symbols(&module.target, name, None);
        if !hits.is_empty() {
            return hits
                .iter()
                .map(|hit| self.hit_member(hit, name, None, Some(module.external)))
                .collect();
        }
        let sub_name = if module.module.is_empty() {
            name.to_string()
        } else {
            format!("{}.{}", module.module, name)
        };
        let mut sub = self.import_mod(&sub_name, module.level, &module.from);
        if sub.is_none() && module.level == 0 && sub_name == "os.path" {
            sub = self.import_mod("posixpath", 0, &module.from);
        }
        match sub {
            Some(sub) => vec![Member {
                location: self.module_location(&sub, name),
                value: MemberValue {
                    module: Some(sub),
                    ..Member::empty()
                },
            }],
            None => Vec::new(),
        }
    }

    fn attr_members(&mut self, val: Val, name: &str, depth: u32) -> Vec<Member> {
        if depth > MAX_DEPTH {
            return Vec::new();
        }
        if let Val::Union(variants) = &val {
            let variants = variants.clone();
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            for variant in variants {
                for member in self.attr_members(variant, name, depth + 1) {
                    let key = format!(
                        "{}:{}:{}",
                        member.location.path, member.location.line, member.location.column
                    );
                    if seen.insert(key) {
                        out.push(member);
                    }
                }
            }
            return out;
        }
        if let Val::Instance(type_ref) = &val {
            let branches = scope::py_union_types(&type_ref.expr);
            if branches.len() > 1 {
                let file = type_ref.file.clone();
                let at = type_ref.at;
                let mut out = Vec::new();
                let mut seen = HashSet::new();
                for branch in branches {
                    let branch_val = Val::Instance(TypeRef {
                        expr: branch,
                        file: file.clone(),
                        at,
                    });
                    for member in self.attr_members(branch_val, name, depth + 1) {
                        let key = format!(
                            "{}:{}:{}",
                            member.location.path, member.location.line, member.location.column
                        );
                        if seen.insert(key) {
                            out.push(member);
                        }
                    }
                }
                return out;
            }
        }
        match &val {
            Val::Module(module) => {
                let module = module.clone();
                return self.module_members(&module, name);
            }
            Val::Func { .. } => return Vec::new(),
            _ => {}
        }
        if let Some(behind) = self.class_behind(&val, depth + 1) {
            return self.members_of(&behind.cls, name, depth + 1, behind.super_only);
        }
        if let Val::Instance(type_ref) = &val {
            if let Some(result) = builtin_method(&type_ref.expr, name) {
                let returns = TypeRef {
                    expr: result,
                    file: type_ref.file.clone(),
                    at: type_ref.at,
                };
                let owner = scope::py_unwrap_type(&type_ref.expr);
                let location = self.builtin_location(name, Some(&owner));
                return vec![Member {
                    location,
                    value: MemberValue {
                        builtin: Some((name.to_string(), Some(returns))),
                        ..Member::empty()
                    },
                }];
            }
        }
        Vec::new()
    }

    fn call_val(&mut self, val: Val, depth: u32) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        let val = match val {
            Val::Union(variants) => {
                let results: Vec<Val> = variants
                    .into_iter()
                    .filter_map(|variant| self.call_val(variant, depth + 1))
                    .collect();
                return merge_vals(results);
            }
            other => other,
        };
        if let Val::Instance(type_ref) = &val {
            let branches = scope::py_union_types(&type_ref.expr);
            if branches.len() > 1 {
                let file = type_ref.file.clone();
                let at = type_ref.at;
                let results: Vec<Val> = branches
                    .into_iter()
                    .filter_map(|branch| {
                        self.call_val(
                            Val::Instance(TypeRef {
                                expr: branch,
                                file: file.clone(),
                                at,
                            }),
                            depth + 1,
                        )
                    })
                    .collect();
                return merge_vals(results);
            }
        }
        match val {
            Val::Class(cls) => Some(Val::Object(cls)),
            Val::Func { returns, owner, inferred, .. } => {
                if let Some(inferred) = inferred {
                    return Some(*inferred);
                }
                let returns = returns?;
                let unwrapped = scope::py_unwrap_type(&returns.expr);
                if (unwrapped == "Self" || unwrapped == "typing.Self") && owner.is_some() {
                    return Some(Val::Object(owner.unwrap()));
                }
                Some(Val::Instance(returns))
            }
            Val::Object(_) | Val::Instance(_) => {
                if let Val::Instance(type_ref) = &val {
                    let expr = scope::py_unwrap_type(&type_ref.expr);
                    let (meta, inner) = type_meta(&expr);
                    if meta {
                        if let Some(cls) = self.class_of_type(
                            &TypeRef {
                                expr: inner,
                                file: type_ref.file.clone(),
                                at: type_ref.at,
                            },
                            depth + 1,
                        ) {
                            return Some(Val::Object(cls));
                        }
                    }
                }
                let members = self.attr_members(val, "__call__", depth + 1);
                let call = self.first_value(members, depth + 1);
                match call {
                    Some(func @ Val::Func { .. }) => self.call_val(func, depth + 1),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn index_val(&mut self, val: Val, args: &str, file: &str, depth: u32) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        let val = match val {
            Val::Union(variants) => {
                let results: Vec<Val> = variants
                    .into_iter()
                    .filter_map(|variant| self.index_val(variant, args, file, depth + 1))
                    .collect();
                return merge_vals(results);
            }
            other => other,
        };
        if let Val::Instance(type_ref) = &val {
            let branches = scope::py_union_types(&type_ref.expr);
            if branches.len() > 1 {
                let branch_file = type_ref.file.clone();
                let at = type_ref.at;
                let results: Vec<Val> = branches
                    .into_iter()
                    .filter_map(|branch| {
                        self.index_val(
                            Val::Instance(TypeRef {
                                expr: branch,
                                file: branch_file.clone(),
                                at,
                            }),
                            args,
                            file,
                            depth + 1,
                        )
                    })
                    .collect();
                return merge_vals(results);
            }
        }
        if let Val::Class(cls) = val {
            if self.is_enum_class(&cls) {
                return Some(Val::Instance(TypeRef {
                    expr: cls.name,
                    file: cls.file,
                    at: None,
                }));
            }
            let args: Vec<String> = scope::split_type_args(args, ',');
            return Some(Val::Class(self.with_args(cls, args, Some(file))));
        }
        if let Val::Instance(type_ref) = &val {
            let (base, params) = scope::py_generic(&scope::py_unwrap_type(&type_ref.expr));
            let short = last_segment(&base);
            let mut elem: Option<String> = None;
            if MAPPING_TYPES.contains(&short) {
                elem = params.get(1).cloned();
            } else if short == "tuple" || short == "Tuple" {
                let trimmed = args.trim();
                if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
                    if let Ok(index) = trimmed.parse::<usize>() {
                        elem = scope::py_tuple_elem(&type_ref.expr, index);
                    }
                }
            } else if args.contains(':') {
                elem = Some(scope::py_unwrap_type(&type_ref.expr));
            } else if SEQUENCE_TYPES.contains(&short) || short == "str" {
                elem = if short == "str" {
                    Some("str".to_string())
                } else {
                    params.first().cloned()
                };
            }
            if let Some(elem) = elem {
                return Some(Val::Instance(TypeRef {
                    expr: elem,
                    file: type_ref.file.clone(),
                    at: type_ref.at,
                }));
            }
        }
        if let Val::Object(_) | Val::Instance(_) = &val {
            let members = self.attr_members(val, "__getitem__", depth + 1);
            let getitem = self.first_value(members, depth + 1);
            if let Some(func @ Val::Func { .. }) = getitem {
                return self.call_val(func, depth + 1);
            }
        }
        None
    }

    fn builtin_call(
        &mut self,
        name: &str,
        args: &str,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> Option<Val> {
        let positional = call_args(args);
        let mut values: Vec<Option<Val>> = Vec::new();
        let eval_arg = |this: &mut Self, index: usize, values: &mut Vec<Option<Val>>| -> Option<Val> {
            while values.len() <= index {
                values.push(None);
            }
            if let Some(cached) = values[index].clone() {
                return Some(cached);
            }
            let value = positional
                .get(index)
                .and_then(|source| this.eval_expr(source, file, at, depth + 1));
            values[index] = value.clone();
            value
        };
        let typed = |_this: &Self, expr: String, from: Option<&TypeRef>| -> Val {
            let file = from.map(|f| f.file.clone()).unwrap_or_else(|| file.to_string());
            let at = from.and_then(|f| f.at).or(at);
            Val::Instance(TypeRef { expr, file, at })
        };
        match name {
            "super" => {
                let context = if at.is_some() && file == self.path {
                    self.analysis.enclosing_class(at.unwrap())
                } else {
                    None
                };
                context.map(|(cls, _)| Val::Super(self.local_class(cls)))
            }
            "enumerate" => {
                let elem = elem_text(eval_arg(self, 0, &mut values));
                elem.map(|elem| typed(self, format!("Iterator[tuple[int, {}]]", elem.expr), Some(&elem)))
            }
            "zip" => {
                let mut elems: Vec<Option<TypeRef>> = Vec::new();
                for index in 0..positional.len() {
                    elems.push(elem_text(eval_arg(self, index, &mut values)));
                }
                if elems.is_empty() || elems.iter().any(|e| e.is_none()) {
                    return None;
                }
                let first = elems[0].clone()?;
                if elems.iter().any(|e| e.as_ref().is_some_and(|e| e.file != first.file)) {
                    return None;
                }
                let exprs: Vec<String> = elems.iter().map(|e| e.as_ref().unwrap().expr.clone()).collect();
                Some(typed(
                    self,
                    format!("Iterator[tuple[{}]]", exprs.join(", ")),
                    Some(&first),
                ))
            }
            "list" | "sorted" | "reversed" | "set" | "frozenset" | "iter" => {
                let elem = elem_text(eval_arg(self, 0, &mut values));
                let container = if name == "set" || name == "frozenset" { name } else { "list" };
                match elem {
                    Some(elem) => Some(typed(self, format!("{}[{}]", container, elem.expr), Some(&elem))),
                    None => Some(typed(self, container.to_string(), None)),
                }
            }
            "next" => {
                let elem = elem_text(eval_arg(self, 0, &mut values));
                elem.map(|elem| typed(self, elem.expr.clone(), Some(&elem)))
            }
            "len" | "int" | "hash" | "ord" | "id" => Some(typed(self, "int".to_string(), None)),
            "str" | "repr" | "chr" | "format" | "input" => Some(typed(self, "str".to_string(), None)),
            "bool" | "isinstance" | "callable" | "hasattr" => Some(typed(self, "bool".to_string(), None)),
            "dict" | "tuple" | "float" | "bytes" => Some(typed(self, name.to_string(), None)),
            _ => None,
        }
    }

    fn apply_step(
        &mut self,
        val: Val,
        step: &Step,
        file: &str,
        depth: u32,
    ) -> Option<Val> {
        match step {
            Step::Attr(name) => {
                let members = self.attr_members(val, name, depth + 1);
                self.first_value(members, depth + 1)
            }
            Step::Call(_) => self.call_val(val, depth + 1),
            Step::Index(args) => self.index_val(val, args, file, depth + 1),
        }
    }

    fn eval_expr(
        &mut self,
        source: &str,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> Option<Val> {
        if depth > MAX_DEPTH {
            return None;
        }
        let chain = parse_chain(source)?;
        let mut val: Option<Val>;
        let mut next = 0usize;
        if let Some((special, consumed)) = self.typing_special(&chain, file, at, depth) {
            val = Some(special);
            next = consumed;
        } else {
        match &chain.head {
            Head::Literal(kind) => {
                val = Some(Val::Instance(TypeRef {
                    expr: kind.clone(),
                    file: file.to_string(),
                    at,
                }));
            }
            Head::Paren(inner) => {
                val = self.eval_expr(inner, file, at, depth + 1);
            }
            Head::Name(name) => {
                let local = if file == self.path {
                    at.and_then(|at| self.analysis.lookup_binding(name, at))
                } else {
                    None
                };
                let first_is_call = matches!(chain.steps.first(), Some(Step::Call(_)));
                let generic = if local.is_none() {
                    match chain.steps.first() {
                        Some(Step::Index(args)) => self
                            .generic_builtin_name(name, at)
                            .map(|base| {
                                let called = base != "type"
                                    && matches!(chain.steps.get(1), Some(Step::Call(_)));
                                (format!("{}[{}]", base, args), called)
                            }),
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some((expr, called)) = generic {
                    val = Some(Val::Instance(TypeRef {
                        expr,
                        file: file.to_string(),
                        at,
                    }));
                    next = if called { 2 } else { 1 };
                } else if local.is_none() && first_is_call && is_builtin(name) {
                    let args = match &chain.steps[0] {
                        Step::Call(args) => args.as_str(),
                        _ => "",
                    };
                    let result = self.builtin_call(name, args, file, at, depth + 1);
                    if let Some(value) = result {
                        val = Some(value);
                        next = 1;
                    } else {
                        val = None;
                    }
                } else if let Some(local) = local {
                    val = self.binding_val(local, depth + 1);
                } else {
                    val = self.name_val(name, file, at, depth + 1);
                }
            }
        }
        }
        let mut index = next;
        while index < chain.steps.len() {
            let Some(current) = val.take() else { break };
            val = self.apply_step(current, &chain.steps[index], file, depth + 1);
            index += 1;
        }
        val
    }

    /// `typing.cast(T, value)` and `from typing import cast; cast(T, value)`
    /// return the value typed as T. Only the leading call is consumed so a
    /// chain such as `cast(Client, raw).get` keeps resolving.
    fn typing_special(
        &mut self,
        chain: &Chain,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> Option<(Val, usize)> {
        let Head::Name(head) = &chain.head else {
            return None;
        };
        if let Some(Step::Attr(member)) = chain.steps.first() {
            if member == "cast" {
                if let Some(Step::Call(args)) = chain.steps.get(1) {
                    if self.is_typing_qualifier(head, file, at, depth) {
                        return self.cast_val(args, file, at).map(|val| (val, 2));
                    }
                }
            }
            return None;
        }
        if let Some(Step::Call(args)) = chain.steps.first() {
            if self.is_typing_member(head, file, at, "cast") {
                return self.cast_val(args, file, at).map(|val| (val, 1));
            }
        }
        None
    }

    fn cast_val(&self, args: &str, file: &str, at: Option<usize>) -> Option<Val> {
        let first = call_args(args).into_iter().next()?;
        let expr = scope::py_unwrap_type(first.trim());
        if expr.is_empty() || expr == "..." {
            return None;
        }
        Some(Val::Instance(TypeRef {
            expr,
            file: file.to_string(),
            at,
        }))
    }

    fn is_typing_qualifier(
        &mut self,
        head: &str,
        file: &str,
        at: Option<usize>,
        depth: u32,
    ) -> bool {
        if depth > MAX_DEPTH {
            return false;
        }
        if file == self.path {
            let binding = match at {
                Some(at) => self.analysis.lookup_binding(head, at),
                None => self.analysis.module_last_binding(head),
            };
            if let Some(binding) = binding {
                if let Some(index) = self.analysis.bindings.get(binding).and_then(|b| b.extra.import) {
                    if let Some(spec) = self.analysis.imports.get(index) {
                        if spec.kind == ImportKind::Import
                            && matches!(spec.module.as_str(), "typing" | "typing_extensions")
                        {
                            return true;
                        }
                    }
                }
                return false;
            }
        }
        self.resolve_name(head, file)
            .and_then(|res| res.module)
            .is_some_and(|module| matches!(module.module.as_str(), "typing" | "typing_extensions"))
    }

    fn is_typing_member(
        &mut self,
        name: &str,
        file: &str,
        at: Option<usize>,
        member: &str,
    ) -> bool {
        if file == self.path {
            let binding = match at {
                Some(at) => self.analysis.lookup_binding(name, at),
                None => self.analysis.module_last_binding(name),
            };
            if let Some(binding) = binding {
                if let Some(index) = self.analysis.bindings.get(binding).and_then(|b| b.extra.import) {
                    if let Some(spec) = self.analysis.imports.get(index) {
                        if spec.kind == ImportKind::From
                            && matches!(spec.module.as_str(), "typing" | "typing_extensions")
                            && spec.name.as_deref() == Some(member)
                        {
                            return true;
                        }
                    }
                }
            }
        }
        self.resolve_name(name, file)
            .and_then(|res| res.symbols.into_iter().next())
            .is_some_and(|hit| hit.name == member && is_typing_path(&hit.path))
    }

    /// Builtin/typing generic type names usable as `list[T]()` style
    /// expressions; typing aliases map to their runtime builtin spelling.
    fn generic_builtin_name(&mut self, name: &str, at: Option<usize>) -> Option<String> {
        if matches!(
            name,
            "list" | "dict" | "set" | "frozenset" | "tuple" | "type"
        ) {
            return Some(name.to_string());
        }
        let binding = match at {
            Some(at) => self.analysis.lookup_binding(name, at),
            None => self.analysis.module_last_binding(name),
        }?;
        let index = self.analysis.bindings.get(binding)?.extra.import?;
        let spec = self.analysis.imports.get(index)?;
        if spec.kind != ImportKind::From
            || !matches!(spec.module.as_str(), "typing" | "typing_extensions")
        {
            return None;
        }
        let original = spec.name.as_deref()?;
        let mapped = match original {
            "List" => "list",
            "Dict" => "dict",
            "Set" => "set",
            "FrozenSet" => "frozenset",
            "Tuple" => "tuple",
            "Type" => "type",
            "Sequence" => "Sequence",
            "MutableSequence" => "MutableSequence",
            "Iterable" => "Iterable",
            "Iterator" => "Iterator",
            "Mapping" => "Mapping",
            "MutableMapping" => "MutableMapping",
            "Deque" => "Deque",
            _ => return None,
        };
        Some(mapped.to_string())
    }

    fn display_val(&self, val: Option<Val>) -> Option<String> {
        match val? {
            Val::Instance(type_ref) => Some(display_type(&type_ref.expr)),
            Val::Object(cls) => Some(cls.name),
            Val::Class(cls) => Some(format!("type[{}]", cls.name)),
            Val::Module(module) => Some(format!("module {}", module.module)),
            Val::Union(variants) => {
                let mut parts: Vec<String> = Vec::new();
                for variant in variants {
                    if let Some(part) = self.display_val(Some(variant)) {
                        if !parts.contains(&part) {
                            parts.push(part);
                        }
                    }
                }
                (!parts.is_empty()).then(|| parts.join(" | "))
            }
            _ => None,
        }
    }

    fn binding_location(&mut self, binding: BindingId) -> PyLocation {
        let Some(b) = self.analysis.bindings.get(binding).cloned() else {
            return self.text_location(0, "", "variable", None, None);
        };
        let in_class = self.analysis.binding_in_class_scope(binding);
        let mut location = self.text_location(
            b.offset,
            &b.name,
            self.binding_kind(binding),
            Some(self.binding_signature(binding, in_class)),
            b.extra.doc.clone(),
        );
        if self.mode == Mode::Hover
            && b.extra.type_expr.as_deref().filter(|s| !s.is_empty()).is_none()
            && b.extra.signature.as_deref().filter(|s| !s.is_empty()).is_none()
            && b.kind != BindingKind::Import
        {
            let value = self.binding_val(binding, 0);
            let ty = self.display_val(value);
            if let Some(ty) = ty {
                let current = location.signature.clone().unwrap_or_default();
                let first = current.split(' ').next().unwrap_or("");
                location.signature = Some(typed_name(&format!("{} ", first), &b.name, Some(&ty)));
            }
        }
        location
    }

    fn import_locations(
        &mut self,
        spec: &ImportSpec,
        name: Option<&str>,
        label: &str,
    ) -> Vec<PyLocation> {
        let targets = self.import_targets(spec, name);
        if let Some(mod_ref) = targets.mod_ref {
            return vec![self.module_location(&mod_ref, label)];
        }
        let external = targets.external;
        targets
            .hits
            .iter()
            .map(|hit| self.hit_location(hit, name.unwrap_or(label), Some(external)))
            .collect()
    }

    fn resolve_import_ref(&mut self, cursor: &scope::Cursor) -> Outcome {
        let Some(reference) = cursor.import_ref.clone() else {
            return Outcome::none();
        };
        let spec = self.analysis.imports.get(reference.spec).cloned();
        if let Some(spec) = spec.as_ref() {
            if reference.name.is_some() && spec.kind == ImportKind::From {
                let locations = self.import_locations(spec, reference.name.as_deref(), &cursor.name);
                return Outcome {
                    locations,
                    approximate: false,
                };
            }
        }
        let mod_ref = self.import_mod(&reference.module, reference.level, &self.path.clone());
        match mod_ref {
            Some(mod_ref) => Outcome {
                locations: vec![self.module_location(&mod_ref, &cursor.name)],
                approximate: false,
            },
            None => Outcome::none(),
        }
    }

    fn resolve_bare(&mut self, cursor: &scope::Cursor) -> Outcome {
        let name = cursor.name.clone();
        let binding = self.analysis.find_binding(&name, cursor.from);
        if let Some(binding) = binding {
            let b = self.analysis.bindings.get(binding).cloned();
            if let Some(b) = b.as_ref() {
                if b.kind == BindingKind::Import {
                    if let Some(index) = b.extra.import {
                        if let Some(spec) = self.analysis.imports.get(index).cloned() {
                            let arg_name = if spec.kind == ImportKind::From {
                                spec.name.as_deref()
                            } else {
                                None
                            };
                            let found = self.import_locations(&spec, arg_name, &name);
                            if !found.is_empty() {
                                return Outcome {
                                    locations: found,
                                    approximate: false,
                                };
                            }
                            return Outcome {
                                locations: vec![self.binding_location(binding)],
                                approximate: false,
                            };
                        }
                    }
                }
            }
            return Outcome {
                locations: vec![self.binding_location(binding)],
                approximate: false,
            };
        }
        if is_builtin(&name) {
            return Outcome {
                locations: vec![self.builtin_location(&name, None)],
                approximate: false,
            };
        }
        let resolution = self.resolve_name(&name, &self.path.clone());
        if let Some(resolution) = resolution {
            if !resolution.symbols.is_empty() {
                let locations = resolution
                    .symbols
                    .iter()
                    .map(|hit| self.hit_location(hit, &name, None))
                    .collect();
                return Outcome {
                    locations,
                    approximate: false,
                };
            }
            if let Some(module) = resolution.module.as_ref() {
                let module_name = module.module.clone();
                if let Some(mod_ref) = self.to_mod(Some(module), &module_name, 0, &self.path.clone()) {
                    return Outcome {
                        locations: vec![self.module_location(&mod_ref, &name)],
                        approximate: false,
                    };
                }
            }
        }
        self.search_fallback(&name, false)
    }

    fn resolve_attribute(&mut self, cursor: &scope::Cursor) -> Outcome {
        let receiver = self.eval_expr(
            cursor.qualifier_expr.as_deref().unwrap_or(""),
            &self.path.clone(),
            Some(cursor.from),
            0,
        );
        if let Some(receiver) = receiver {
            let members = self.attr_members(receiver.clone(), &cursor.name, 0);
            if !members.is_empty() {
                return Outcome {
                    locations: members.into_iter().map(|m| m.location).collect(),
                    approximate: false,
                };
            }
            if matches!(receiver, Val::Instance(_)) && self.class_behind(&receiver, 0).is_none() {
                return Outcome::none();
            }
        }
        self.member_fallback(&cursor.name)
    }

    fn resolve_keyword(&mut self, cursor: &scope::Cursor) -> Outcome {
        let Some(callee) = cursor.keyword_of.clone() else {
            return Outcome::none();
        };
        let Some(chain) = parse_chain(&callee) else {
            return Outcome::none();
        };
        let mut members: Vec<Member> = Vec::new();
        let last = chain.steps.last().cloned();
        if let Head::Name(head_name) = &chain.head {
            if chain.steps.is_empty() {
                let binding = self.analysis.lookup_binding(head_name, cursor.from);
                if let Some(binding) = binding {
                    members = vec![self.local_member(binding, None)];
                } else {
                    let resolution = self.resolve_name(head_name, &self.path.clone());
                    if let Some(resolution) = resolution {
                        members = resolution
                            .symbols
                            .iter()
                            .map(|hit| self.hit_member(hit, head_name, None, None))
                            .collect();
                    }
                }
            }
        }
        if members.is_empty() {
            if let Some(Step::Attr(last_name)) = last {
                let receiver_expr = match callee.rfind('.') {
                    Some(index) => &callee[..index],
                    None => {
                        let end = callee
                            .char_indices()
                            .next_back()
                            .map(|(index, _)| index)
                            .unwrap_or(0);
                        &callee[..end]
                    }
                };
                let receiver = self.eval_expr(
                    receiver_expr,
                    &self.path.clone(),
                    Some(cursor.from),
                    0,
                );
                if let Some(receiver) = receiver {
                    members = self.attr_members(receiver, &last_name, 0);
                }
            }
        }
        for member in members.into_iter().take(3) {
            let mut val = self.member_value(&member, 0);
            let mut location = member.location.clone();
            if matches!(val, Some(Val::Class(_))) {
                let cls_val = val.clone().unwrap();
                let init_members = self.attr_members(cls_val, "__init__", 0);
                let Some(init_member) = init_members.into_iter().next() else {
                    return Outcome {
                        locations: vec![location],
                        approximate: false,
                    };
                };
                location = init_member.location.clone();
                val = self.member_value(&init_member, 0);
                let _ = val;
            }
            if location.path == self.path {
                let target_line = location.line;
                let scope_id = self.analysis.scope_order.iter().copied().find(|sid| {
                    let Some(sc) = self.analysis.scopes.get(*sid) else { return false };
                    if sc.kind != ScopeKind::Function {
                        return false;
                    }
                    let Some(binding) = sc.binding else { return false };
                    let Some(b) = self.analysis.bindings.get(binding) else { return false };
                    self.analysis.position(b.offset).0 == target_line
                });
                if let Some(scope_id) = scope_id {
                    let param = self
                        .analysis
                        .scopes
                        .get(scope_id)
                        .and_then(|sc| {
                            sc.bindings.iter().copied().find(|id| {
                                self.analysis.bindings.get(*id).is_some_and(|b| {
                                    b.kind == BindingKind::Param && b.name == cursor.name
                                })
                            })
                        });
                    if let Some(param) = param {
                        return Outcome {
                            locations: vec![self.binding_location(param)],
                            approximate: false,
                        };
                    }
                }
            }
            if !location.path.is_empty() {
                location.name = cursor.name.clone();
                location.kind = "param".to_string();
                return Outcome {
                    locations: vec![location],
                    approximate: false,
                };
            }
        }
        Outcome::none()
    }

    fn member_fallback(&mut self, name: &str) -> Outcome {
        let mut own: Vec<PyLocation> = Vec::new();
        let scope_ids = self.analysis.scope_order.clone();
        for scope_id in scope_ids {
            if self.analysis.scope_kind(scope_id) != Some(ScopeKind::Class) {
                continue;
            }
            let cls = self.local_class(scope_id);
            for binding in self.analysis.class_members(scope_id, name) {
                own.push(self.local_member(binding, Some(cls.clone())).location);
            }
        }
        let module_bindings = self
            .analysis
            .scopes
            .get(self.analysis.module)
            .map(|m| m.bindings.clone())
            .unwrap_or_default();
        for binding in module_bindings {
            let Some(b) = self.analysis.bindings.get(binding) else { continue };
            if b.name == name && b.kind == BindingKind::Function {
                own.push(self.binding_location(binding));
            }
        }
        if !own.is_empty() {
            return Outcome {
                locations: own,
                approximate: true,
            };
        }
        self.search_fallback(name, true)
    }

    fn search_fallback(&mut self, name: &str, member: bool) -> Outcome {
        if self.mode == Mode::Hover {
            return Outcome::none();
        }
        let pattern = decl_pattern(name, member);
        let rows = self.search_rows(&pattern);
        let word = format!("\\b{}\\b", escape_regex(name));
        let word_re = Regex::new(&word).ok();
        let locations: Vec<PyLocation> = rows
            .into_iter()
            .map(|row| {
                let preview = row.preview.strip_prefix('…').unwrap_or(&row.preview).trim().to_string();
                let at: isize = if row.preview.starts_with('…') {
                    -1
                } else {
                    word_re
                        .as_ref()
                        .and_then(|re| re.find(&row.preview))
                        .map(|m| row.preview[..m.start()].encode_utf16().count() as isize)
                        .unwrap_or(-1)
                };
                let external = self.is_external(&row.path, Some(false));
                let kind = if is_def_preview(&preview) {
                    "function"
                } else if is_class_preview(&preview) {
                    "class"
                } else if member {
                    "attribute"
                } else {
                    "variable"
                };
                let column = if at < 0 { row.column } else { at as u32 + 1 };
                let signature = preview.strip_suffix(':').unwrap_or(&preview).to_string();
                let detail = if external {
                    self.detail(&row.path, row.line, true)
                } else {
                    format!("{}:{}", row.rel_path, row.line)
                };
                PyLocation {
                    path: row.path,
                    line: row.line,
                    column,
                    external,
                    kind: kind.to_string(),
                    name: name.to_string(),
                    signature: Some(signature),
                    doc: None,
                    detail,
                }
            })
            .collect();
        Outcome {
            locations,
            approximate: true,
        }
    }

    fn rank(&self, outcome: Outcome, prefer_callable: bool) -> Outcome {
        let mut seen: HashSet<String> = HashSet::new();
        let mut unique: Vec<PyLocation> = Vec::new();
        for location in outcome.locations {
            let key = format!("{}:{}", location.path, location.line);
            if seen.insert(key) {
                unique.push(location);
            }
        }
        let score = |location: &PyLocation| -> i32 {
            let test_path = is_test_path(&location.path);
            let callable = CALLABLE_KINDS.contains(&location.kind.as_str());
            (if test_path { 2 } else { 0 })
                + if outcome.approximate && (callable != prefer_callable) { 1 } else { 0 }
        };
        let mut indexed: Vec<(usize, PyLocation)> = unique.into_iter().enumerate().collect();
        indexed.sort_by(|(ia, a), (ib, b)| score(a).cmp(&score(b)).then(ia.cmp(ib)));
        let locations: Vec<PyLocation> = indexed
            .into_iter()
            .take(MAX_LOCATIONS)
            .map(|(_, location)| location)
            .collect();
        Outcome {
            locations,
            approximate: outcome.approximate,
        }
    }

    pub fn run(&mut self, offset_utf16: u32) -> Outcome {
        let Some(cursor) = scope::cursor_at(self.analysis, offset_utf16) else {
            return Outcome::none();
        };
        if cursor.in_comment_or_string {
            return Outcome::none();
        }
        let outcome = if cursor.import_ref.is_some() {
            self.resolve_import_ref(&cursor)
        } else if is_keyword_name(&cursor.name) || is_special_keyword(&cursor.name) {
            Outcome::none()
        } else if cursor.keyword_of.is_some() {
            self.resolve_keyword(&cursor)
        } else if cursor.qualifier_expr.is_some() {
            self.resolve_attribute(&cursor)
        } else {
            self.resolve_bare(&cursor)
        };
        self.rank(outcome, cursor.is_call)
    }
}

struct ImportTargets {
    hits: Vec<PySymbolHit>,
    mod_ref: Option<ModRef>,
    external: bool,
}

fn is_qualified_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes
        .iter()
        .skip(1)
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'.')
}

fn type_meta(expr: &str) -> (bool, String) {
    let trimmed = expr.trim();
    let rest = trimmed.strip_prefix("typing.").unwrap_or(trimmed);
    for prefix in ["type[", "Type["] {
        if let Some(rest) = rest.strip_prefix(prefix) {
            if let Some(inner) = rest.strip_suffix(']') {
                if !inner.is_empty() && !inner.contains('\n') {
                    return (true, inner.to_string());
                }
            }
        }
    }
    (false, trimmed.to_string())
}

fn is_property_decorator(name: &str) -> bool {
    matches!(
        last_segment(name),
        "property" | "cached_property" | "abstractproperty"
    )
}

/// Self attributes are declared as `self.x = ...` inside methods; class-body
/// attributes (including enum members) do not start with `self.`/`cls.`.
fn is_self_attribute_hit(hit: &PySymbolHit) -> bool {
    let preview = hit.preview.trim_start();
    preview.starts_with("self.") || preview.starts_with("cls.")
}

/// Annotations that carry no type by themselves; the initializer supplies it.
fn is_bare_annotation(expr: &str) -> bool {
    let (base, args) = scope::py_generic(expr.trim());
    args.is_empty()
        && matches!(
            last_segment(&base),
            "Final" | "ClassVar" | "ReadOnly" | "TypeAlias" | "InitVar"
        )
}

fn is_typing_path(path: &str) -> bool {
    matches!(
        path.rsplit(['/', '\\']).next().unwrap_or(path),
        "typing.py" | "typing.pyi" | "typing_extensions.py" | "typing_extensions.pyi"
    )
}

fn collect_generic_params(base: &str, out: &mut Vec<String>) {
    let (name, args) = scope::py_generic(base);
    if !matches!(last_segment(&name), "Generic" | "Protocol") {
        return;
    }
    for arg in args {
        let arg = arg.trim();
        if arg.is_empty()
            || !arg
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        {
            continue;
        }
        if !out.iter().any(|existing| existing == arg) {
            out.push(arg.to_string());
        }
    }
}

fn class_key(cls: &ClassDecl) -> String {
    if let Some(scope) = cls.scope {
        format!("{}#{}", cls.file, scope)
    } else if let Some(hit) = &cls.hit {
        format!("{}#{}:{}", hit.path, hit.line, hit.name)
    } else {
        format!("{}#{}", cls.file, cls.name)
    }
}

fn subst_type(expr: &str, subst: &HashMap<String, String>) -> String {
    subst_type_impl(expr, subst, None).0
}

/// Substitute identifiers and report the module of the first substituted
/// type argument, so a substituted type keeps its original namespace.
fn subst_type_impl(
    expr: &str,
    subst: &HashMap<String, String>,
    files: Option<&HashMap<String, String>>,
) -> (String, Option<String>) {
    if subst.is_empty() {
        return (expr.to_string(), None);
    }
    let mut out = String::with_capacity(expr.len());
    let mut i = 0usize;
    let mut origin: Option<String> = None;
    while i < expr.len() {
        let Some(ch) = expr[i..].chars().next() else {
            break;
        };
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            i += ch.len_utf8();
            while i < expr.len() {
                let Some(next) = expr[i..].chars().next() else {
                    break;
                };
                if next.is_ascii_alphanumeric() || next == '_' {
                    i += next.len_utf8();
                } else {
                    break;
                }
            }
            let ident = &expr[start..i];
            if let Some(replacement) = subst.get(ident) {
                out.push_str(replacement);
                if origin.is_none() {
                    if let Some(file) = files.and_then(|files| files.get(ident)) {
                        origin = Some(file.clone());
                    }
                }
            } else {
                out.push_str(ident);
            }
        } else {
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    (out, origin)
}

fn subst_type_ref(
    type_ref: &TypeRef,
    subst: &HashMap<String, String>,
    files: &HashMap<String, String>,
) -> TypeRef {
    let (expr, origin) = subst_type_impl(&type_ref.expr, subst, Some(files));
    TypeRef {
        expr,
        file: origin.unwrap_or_else(|| type_ref.file.clone()),
        at: type_ref.at,
    }
}

fn split_call(source: &str) -> Option<(&str, &str)> {
    let trimmed = source.trim();
    let open = trimmed.find('(')?;
    if !trimmed.ends_with(')') || trimmed.len() <= open + 1 {
        return None;
    }
    let callee = trimmed[..open].trim();
    if callee.is_empty() || !is_qualified_name(callee) {
        return None;
    }
    Some((callee, &trimmed[open + 1..trimmed.len() - 1]))
}

/// The type a TypeVar or NewType alias stands for, from its initializer.
fn alias_target(init: &str) -> Option<String> {
    let (callee, inner) = split_call(init)?;
    let short = last_segment(callee);
    let args = scope::split_type_args(inner, ',');
    match short {
        "TypeVar" => {
            for keyword in ["bound", "default"] {
                for arg in &args {
                    if let Some((key, value)) = arg.split_once('=') {
                        if key.trim() == keyword {
                            let value = value.trim();
                            if !value.is_empty() && value != "None" {
                                return Some(value.to_string());
                            }
                        }
                    }
                }
            }
            for arg in args.iter().skip(1) {
                let arg = arg.trim();
                if arg.is_empty() || arg.contains('=') || arg.starts_with(['\'', '"']) {
                    continue;
                }
                return Some(arg.to_string());
            }
            None
        }
        "NewType" => args
            .get(1)
            .map(|arg| arg.trim().to_string())
            .filter(|arg| !arg.is_empty()),
        _ => None,
    }
}

fn typed_name(prefix: &str, name: &str, type_expr: Option<&str>) -> String {
    let mut out = String::new();
    out.push_str(prefix);
    out.push_str(name);
    if let Some(ty) = type_expr.filter(|t| !t.is_empty()) {
        out.push_str(": ");
        out.push_str(ty);
    }
    out
}

fn iter_val(val: Val) -> Option<Val> {
    match val {
        Val::Instance(type_ref) => {
            let elem = scope::py_elem_type(&type_ref.expr)?;
            Some(Val::Instance(TypeRef {
                expr: elem,
                file: type_ref.file,
                at: type_ref.at,
            }))
        }
        _ => None,
    }
}

fn val_key(val: &Val) -> String {
    match val {
        Val::Instance(type_ref) => format!("i:{}", scope::py_unwrap_type(&type_ref.expr)),
        Val::Object(cls) => format!("i:{}", cls.name),
        Val::Class(cls) => format!("c:{}:{}", cls.file, cls.name),
        Val::Super(cls) => format!("s:{}:{}", cls.file, cls.name),
        Val::Module(module) => format!("m:{}", module.module),
        Val::Func { name, owner, .. } => format!(
            "f:{}:{}",
            name,
            owner.as_ref().map(|cls| cls.name.as_str()).unwrap_or("")
        ),
        Val::Union(variants) => variants.iter().map(val_key).collect::<Vec<_>>().join("|"),
    }
}

/// Type text for hover: keep all non-None union alternatives visible while
/// still unwrapping Optional/Annotated/ClassVar and quoted forward refs.
fn display_type(expr: &str) -> String {
    let parts = scope::py_union_types(expr);
    if parts.len() > 1 {
        parts.join(" | ")
    } else {
        scope::py_unwrap_type(expr)
    }
}

/// Merge alternative values in order, dropping duplicates; a single value
/// stays unwrapped so existing fast paths are unchanged.
fn merge_vals(vals: Vec<Val>) -> Option<Val> {
    let mut flat = Vec::new();
    for val in vals {
        match val {
            Val::Union(inner) => flat.extend(inner),
            other => flat.push(other),
        }
    }
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for val in flat {
        if seen.insert(val_key(&val)) {
            unique.push(val);
        }
    }
    match unique.len() {
        0 => None,
        1 => unique.pop(),
        _ => Some(Val::Union(unique)),
    }
}

fn unpack_val(val: Val, index: usize) -> Option<Val> {
    match val {
        Val::Instance(type_ref) => {
            let elem = scope::py_tuple_elem(&type_ref.expr, index)?;
            Some(Val::Instance(TypeRef {
                expr: elem,
                file: type_ref.file,
                at: type_ref.at,
            }))
        }
        _ => None,
    }
}

fn elem_text(val: Option<Val>) -> Option<TypeRef> {
    let elem = iter_val(val?)?;
    match elem {
        Val::Instance(type_ref) => Some(type_ref),
        _ => None,
    }
}

fn builtin_method(ty: &str, name: &str) -> Option<String> {
    let unwrapped = scope::py_unwrap_type(ty);
    let (base, args) = scope::py_generic(&unwrapped);
    let short = last_segment(&base);
    if MAPPING_TYPES.contains(&short) {
        let key = args.first().cloned().unwrap_or_else(|| "Any".to_string());
        let value = if short == "Counter" {
            "int".to_string()
        } else {
            args.get(1).cloned().unwrap_or_else(|| "Any".to_string())
        };
        return match name {
            "items" => Some(format!("list[tuple[{}, {}]]", key, value)),
            "keys" => Some(format!("list[{}]", key)),
            "values" => Some(format!("list[{}]", value)),
            "get" | "pop" | "setdefault" => Some(value),
            "copy" => Some(unwrapped),
            _ => None,
        };
    }
    if SEQUENCE_TYPES.contains(&short) {
        return match name {
            "pop" => args.first().cloned(),
            "copy" => Some(unwrapped),
            "index" | "count" => Some("int".to_string()),
            _ => None,
        };
    }
    if short == "str" {
        if STR_TO_STR.contains(&name) {
            return Some("str".to_string());
        }
        if matches!(name, "split" | "rsplit" | "splitlines") {
            return Some("list[str]".to_string());
        }
        if matches!(name, "partition" | "rpartition") {
            return Some("tuple[str, str, str]".to_string());
        }
        if name == "encode" {
            return Some("bytes".to_string());
        }
        let is_bool = name == "startswith"
            || name == "endswith"
            || (name.starts_with("is")
                && name.len() > 2
                && name[2..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
        if is_bool {
            return Some("bool".to_string());
        }
        if matches!(name, "find" | "index" | "rfind" | "rindex" | "count") {
            return Some("int".to_string());
        }
        return None;
    }
    if short == "bytes" && name == "decode" {
        return Some("str".to_string());
    }
    None
}

fn is_def_preview(preview: &str) -> bool {
    let rest = preview.strip_prefix("async").map(|r| r.trim_start()).unwrap_or(preview);
    let rest = if preview.starts_with("async") {
        if rest.len() == preview.len() - 5 {
            return false;
        }
        rest
    } else {
        rest
    };
    if let Some(after) = rest.strip_prefix("def") {
        return !after
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    }
    false
}

fn is_class_preview(preview: &str) -> bool {
    if let Some(after) = preview.strip_prefix("class") {
        return !after
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    }
    false
}

fn is_test_path(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?:^|/)tests?/|_test\.py$|/test_[^/]*\.py$").expect("test path regex")
    });
    re.is_match(path)
}

fn decl_pattern(name: &str, member: bool) -> String {
    let n = escape_regex(name);
    let defs = format!(
        "^\\s*(?:async\\s+)?def\\s+{}\\b|^\\s*class\\s+{}\\b",
        n, n
    );
    if member {
        format!(
            "{}|^\\s*self\\.{}\\s*(?::[^=]+)?=[^=]|^\\s+{}\\s*:\\s*[\\w\\[\"']",
            defs, n, n
        )
    } else {
        format!("{}|^{}\\s*(?::[^=]+)?=[^=]", defs, n)
    }
}

fn is_keyword_arg(arg: &str) -> bool {
    let bytes = arg.as_bytes();
    let mut i = 0usize;
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    i += 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    while i < bytes.len() {
        let ch = arg[i..].chars().next().unwrap_or('\0');
        if ch.is_whitespace() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    if i >= bytes.len() || bytes[i] != b'=' {
        return false;
    }
    i += 1;
    !(i < bytes.len() && bytes[i] == b'=')
}

fn call_args(args: &str) -> Vec<String> {
    scope::split_type_args(args, ',')
        .into_iter()
        .filter(|arg| !is_keyword_arg(arg) && !arg.starts_with('*'))
        .collect()
}

fn match_close(text: &str, open: usize) -> Option<usize> {
    let mut depth = 0i32;
    let mut i = open;
    let bytes = text.as_bytes();
    while i < bytes.len() {
        let ch = text[i..].chars().next()?;
        if ch == '\'' || ch == '"' {
            let close = text[i + 1..].find(ch).map(|offset| i + 1 + offset)?;
            i = close + 1;
            continue;
        }
        if matches!(ch, '(' | '[' | '{') {
            depth += 1;
        } else if matches!(ch, ')' | ']' | '}') {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += ch.len_utf8();
    }
    None
}

fn string_head(text: &str) -> Option<(usize, char, char)> {
    let bytes = text.as_bytes();
    for prefix_len in (0..=2usize.min(bytes.len())).rev() {
        if !bytes[..prefix_len]
            .iter()
            .all(|b| matches!(b, b'r' | b'R' | b'b' | b'B' | b'u' | b'U' | b'f' | b'F'))
        {
            continue;
        }
        if prefix_len < bytes.len() && matches!(bytes[prefix_len], b'\'' | b'"') {
            let quote = bytes[prefix_len] as char;
            let has_b = bytes[..prefix_len].iter().any(|b| matches!(b, b'b' | b'B'));
            return Some((prefix_len + 1, quote, if has_b { 'b' } else { 's' }));
        }
    }
    None
}

fn truncate_utf16(text: &str, max: usize) -> String {
    let mut used = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.len_utf16();
        if used + width > max {
            break;
        }
        out.push(ch);
        used += width;
    }
    out
}

fn parse_chain(source: &str) -> Option<Chain> {
    let mut text = source.trim().to_string();
    if let Some(rest) = text.strip_prefix("await") {
        let mut count = 0usize;
        let mut iter = rest.chars();
        let mut next = iter.next();
        while next.is_some_and(|c| c.is_whitespace()) {
            count += next.unwrap().len_utf8();
            next = iter.next();
        }
        if count > 0 {
            text = rest[count..].to_string();
        }
    }
    let bytes = text.as_bytes();
    let mut pos: usize;
    let head;
    if let Some((head_len, quote, kind)) = string_head(&text) {
        let mut end = head_len;
        while end < text.len() {
            let ch = text[end..].chars().next()?;
            if ch == quote {
                break;
            }
            if ch == '\\' {
                end += 1;
                if end < text.len() {
                    end += text[end..].chars().next().map_or(1, |c| c.len_utf8());
                }
            } else {
                end += ch.len_utf8();
            }
        }
        pos = (end + 1).min(text.len() + 1);
        head = Head::Literal(if kind == 'b' { "bytes".to_string() } else { "str".to_string() });
    } else if bytes
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
    {
        let mut end = 1usize;
        while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
            end += 1;
        }
        let name = &text[..end];
        if scope::is_keyword(name) {
            return None;
        }
        head = Head::Name(name.to_string());
        pos = end;
    } else if bytes.first().is_some_and(|b| b.is_ascii_digit()) {
        let mut end = 0usize;
        while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'_') {
            end += 1;
        }
        if end < bytes.len() && bytes[end] == b'.' {
            end += 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
        }
        if end < bytes.len() && matches!(bytes[end], b'e' | b'E') {
            let mut k = end + 1;
            if k < bytes.len() && matches!(bytes[k], b'+' | b'-') {
                k += 1;
            }
            let digits_start = k;
            while k < bytes.len() && bytes[k].is_ascii_digit() {
                k += 1;
            }
            if k > digits_start {
                end = k;
            }
        }
        if end < bytes.len() && matches!(bytes[end], b'j' | b'J') {
            end += 1;
        }
        let number = &text[..end];
        let ty = if number.ends_with(['j', 'J']) {
            "complex"
        } else if number.contains(['.', 'e', 'E']) {
            "float"
        } else {
            "int"
        };
        head = Head::Literal(ty.to_string());
        pos = end;
    } else if matches!(bytes.first(), Some(b'[' | b'{' | b'(')) {
        let close = match_close(&text, 0)?;
        let opener = text[..1].to_string();
        let inner = text[1..close].trim().to_string();
        if opener == "[" {
            head = Head::Literal("list".to_string());
        } else if opener == "{" {
            let colon_before_comma = inner
                .find(',')
                .map(|index| inner[..index].contains(':'))
                .unwrap_or_else(|| inner.contains(':'));
            let ty = if inner.is_empty() || colon_before_comma || inner.starts_with("**") {
                "dict"
            } else {
                "set"
            };
            head = Head::Literal(ty.to_string());
        } else {
            let single = scope::split_type_args(&inner, ',').len() == 1
                && !inner.trim_end().ends_with(',');
            if single {
                head = Head::Paren(inner);
            } else {
                head = Head::Literal("tuple".to_string());
            }
        }
        pos = close + 1;
    } else {
        return None;
    }
    let text = truncate_utf16(&text, 400);
    let bytes = text.as_bytes();
    let mut steps = Vec::new();
    while pos < text.len() {
        while pos < bytes.len() && bytes[pos] == b' ' {
            pos += 1;
        }
        if pos >= text.len() {
            break;
        }
        let ch = text[pos..].chars().next()?;
        if ch == '.' {
            let mut j = pos + 1;
            while j < text.len() {
                let c = text[j..].chars().next()?;
                if c.is_whitespace() {
                    j += c.len_utf8();
                } else {
                    break;
                }
            }
            if j >= text.len() || !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
                return None;
            }
            let mut end = j + 1;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            steps.push(Step::Attr(text[j..end].to_string()));
            pos = end;
        } else if ch == '(' || ch == '[' {
            let close = match_close(&text, pos)?;
            let args = text[pos + 1..close].to_string();
            steps.push(if ch == '(' { Step::Call(args) } else { Step::Index(args) });
            pos = close + 1;
        } else {
            return None;
        }
    }
    Some(Chain { head, steps })
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn path_helpers_accept_windows_and_posix_separators() {
        let roots = vec![
            r"C:\Users\me\proj".to_string(),
            "/Users/me/proj".to_string(),
        ];
        assert_eq!(
            root_for(&roots, r"C:\Users\me\proj\app\main.py").as_deref(),
            Some(r"C:\Users\me\proj")
        );
        assert_eq!(
            root_for(&roots, r"C:\Users\me\proj\app/main.py").as_deref(),
            Some(r"C:\Users\me\proj")
        );
        assert_eq!(
            root_for(&roots, "/Users/me/proj/app/main.py").as_deref(),
            Some("/Users/me/proj")
        );
        assert_eq!(root_for(&roots, r"C:\Users\me\proj-other\main.py"), None);
        assert_eq!(root_for(&["/".to_string()], "/a/b.py").as_deref(), Some("/"));
        assert_eq!(basename(r"C:\Users\me\proj\app\main.py"), "main.py");
        assert_eq!(basename("/Users/me/proj/app/main.py"), "main.py");
        assert_eq!(dirname(r"C:\Users\me\proj\app\main.py"), r"C:\Users\me\proj\app");
        assert_eq!(dirname(r"C:\main.py"), "C:\\");
        assert_eq!(dirname("/main.py"), "/");
        assert_eq!(guess_py_package(r"C:\venv\Lib\site-packages\pkg\mod.py"), "pkg");
        assert_eq!(guess_py_package("/venv/lib/python3.12/site-packages/pkg/mod.py"), "pkg");
        assert!(is_typing_path(r"C:\venv\Lib\site-packages\typing.py"));
        assert!(is_typing_path("/venv/lib/python3.12/site-packages/typing.pyi"));
    }
}
