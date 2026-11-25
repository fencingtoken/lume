//! Go declaration search: package headers, qualifier resolution, package entry
//! files and the per-file scan cache used by go_find_symbols.

use super::decl::{self, GoDecl, GoDeclKind, GoFileScan};
use super::modules::{display_path, GoImportResolution, ResolveContext};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

/// The viewer shows at most this many declaration hits for one package.
const MAX_SYMBOL_HITS: usize = 40;
/// Skip implausibly large .go files instead of blocking the IPC call.
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;

/// One declaration line found inside a Go package directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoSymbolHit {
    /// Absolute path of the .go file that declares the symbol.
    pub path: String,
    /// 1-based line number.
    pub line: u32,
    /// 1-based character column of the declared name.
    pub column: u32,
    /// One-line declaration (the signature), clipped for the definition menu.
    pub preview: String,
    /// func, method, type, var, const, field or interfaceMethod.
    pub kind: String,
    /// Receiver base type of a method; enclosing named type of a field or an
    /// interface method.
    pub owner: Option<String>,
    /// One-line declaration, e.g. "func (c *Client) Do(req *Request) (*Response, error)".
    pub signature: Option<String>,
    /// Declared type text: a var/const/field type, a func's results, or a type
    /// declaration's underlying type ("struct", "int", "= other.T", ...).
    pub type_expr: Option<String>,
    /// Doc comment above the declaration, without comment markers.
    pub doc: Option<String>,
    /// Embedded struct field or embedded interface.
    pub embedded: bool,
    /// False when the file name or its //go:build line excludes the current
    /// GOOS/GOARCH.
    pub platform_match: bool,
    /// Declared in a _test.go file.
    pub test: bool,
}

/// The file that best represents a package directory: where opening an
/// import lands and where hover reads the package doc comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoPackageEntry {
    /// Absolute path of the chosen .go file.
    pub path: String,
    /// 1-based line of the package clause (1 when it cannot be found).
    pub line: u32,
    /// Package clause name, when the file declares one.
    pub package_name: Option<String>,
    /// Package doc comment without comment markers.
    pub doc: Option<String>,
}

// ---------------------------------------------------------------------------
// Package headers: package clause, package doc comment and imports
// ---------------------------------------------------------------------------

/// Bytes read to find a package clause before falling back to the whole file;
/// only very long package doc comments exceed this.
const HEADER_PROBE_BYTES: u64 = 64 * 1024;

/// Token of the minimal header lexer. Operators and numbers are not needed:
/// header scans stop at the first token that cannot continue the package
/// clause or an import declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeaderToken<'a> {
    /// A // or /* */ comment including its markers.
    Comment(&'a str),
    Ident(&'a str),
    /// String literal contents without quotes; escapes are kept as written.
    Str(&'a str),
    Punct(char),
}

/// Yields header tokens with their first and last 1-based line.
struct HeaderLexer<'a> {
    text: &'a str,
    pos: usize,
    line: u32,
}

impl<'a> HeaderLexer<'a> {
    fn new(text: &'a str) -> Self {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        Self {
            text,
            pos: 0,
            line: 1,
        }
    }
}

impl<'a> Iterator for HeaderLexer<'a> {
    type Item = (HeaderToken<'a>, u32, u32);

    fn next(&mut self) -> Option<Self::Item> {
        let bytes = self.text.as_bytes();
        while let Some(&byte) = bytes.get(self.pos) {
            match byte {
                b'\n' => self.line += 1,
                b' ' | b'\t' | b'\r' => {}
                _ => break,
            }
            self.pos += 1;
        }
        let start = self.pos;
        let rest = self.text.get(start..)?;
        let first = rest.chars().next()?;
        let line = self.line;
        if rest.starts_with("//") {
            let end = rest
                .find('\n')
                .map_or(self.text.len(), |offset| start + offset);
            self.pos = end;
            return Some((HeaderToken::Comment(&self.text[start..end]), line, line));
        }
        if rest.starts_with("/*") {
            let end = rest[2..]
                .find("*/")
                .map_or(self.text.len(), |offset| start + offset + 4);
            let comment = &self.text[start..end];
            self.line += comment.matches('\n').count() as u32;
            self.pos = end;
            return Some((HeaderToken::Comment(comment), line, self.line));
        }
        if first == '"' || first == '`' {
            // Quotes, backslashes and newlines are ASCII, so byte offsets
            // found here are always char boundaries.
            let quote = first as u8;
            let mut index = start + 1;
            let mut escaped = false;
            while let Some(&byte) = bytes.get(index) {
                if byte == b'\n' {
                    if quote == b'"' {
                        break;
                    }
                    self.line += 1;
                } else if escaped {
                    escaped = false;
                } else if byte == b'\\' && quote == b'"' {
                    escaped = true;
                } else if byte == quote {
                    break;
                }
                index += 1;
            }
            let terminated = bytes.get(index) == Some(&quote);
            self.pos = if terminated { index + 1 } else { index };
            let body = &self.text[start + 1..index];
            return Some((HeaderToken::Str(body), line, self.line));
        }
        if first.is_alphabetic() || first == '_' {
            let len = rest
                .char_indices()
                .find(|(_, ch)| !(ch.is_alphanumeric() || *ch == '_'))
                .map_or(rest.len(), |(offset, _)| offset);
            self.pos = start + len;
            return Some((HeaderToken::Ident(&rest[..len]), line, line));
        }
        self.pos = start + first.len_utf8();
        Some((HeaderToken::Punct(first), line, line))
    }
}

/// Package clause of a Go file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PackageClause {
    name: String,
    /// 1-based line of the package keyword.
    line: u32,
    /// Doc comment directly above the clause, without comment markers.
    doc: Option<String>,
    /// Expression of the first //go:build line above the clause.
    build_constraint: Option<String>,
}

/// Find the package clause and its doc comment: the comment group that ends
/// on the line right above the clause, as go/parser attaches it.
fn scan_package_clause(text: &str) -> Option<PackageClause> {
    let mut lexer = HeaderLexer::new(text);
    let mut group: Vec<&str> = Vec::new();
    let mut group_end = 0;
    let mut build_constraint: Option<String> = None;
    while let Some((token, line, end_line)) = lexer.next() {
        match token {
            HeaderToken::Comment(comment) => {
                // A blank line between comments starts a new group.
                if line > group_end + 1 {
                    group.clear();
                }
                if build_constraint.is_none() {
                    build_constraint = comment
                        .strip_prefix("//go:build")
                        .filter(|rest| rest.starts_with(|ch: char| ch == ' ' || ch == '\t'))
                        .map(|rest| rest.trim().to_string());
                }
                group.push(comment);
                group_end = end_line;
            }
            HeaderToken::Ident("package") => {
                let (HeaderToken::Ident(name), _, _) = lexer.next()? else {
                    return None;
                };
                let doc = (!group.is_empty() && group_end + 1 == line)
                    .then(|| comment_text(&group))
                    .filter(|doc| !doc.is_empty());
                return Some(PackageClause {
                    name: name.to_string(),
                    line,
                    doc,
                    build_constraint,
                });
            }
            _ => return None,
        }
    }
    None
}

/// Comment group text as go/ast CommentGroup.Text renders it: markers and
/// the first space of line comments removed, directives such as //go:build
/// dropped, surrounding blank lines trimmed, inner blank runs collapsed.
fn comment_text(comments: &[&str]) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for comment in comments {
        if let Some(body) = comment.strip_prefix("//") {
            if let Some(text) = body.strip_prefix(' ') {
                lines.push(text);
            } else if !is_directive(body) {
                lines.push(body);
            }
        } else if let Some(body) = comment.strip_prefix("/*") {
            lines.extend(body.strip_suffix("*/").unwrap_or(body).split('\n'));
        }
    }
    let mut kept: Vec<&str> = Vec::new();
    for line in lines {
        let line = line.trim_end();
        if line.is_empty() && kept.last().map_or(true, |last| last.is_empty()) {
            continue;
        }
        kept.push(line);
    }
    while kept.last().map_or(false, |last| last.is_empty()) {
        kept.pop();
    }
    kept.join("\n")
}

/// go/ast's isDirective for a line comment without its //: line, extern and
/// export directives, or a lowercase word, a colon and a lowercase character.
fn is_directive(body: &str) -> bool {
    if ["line ", "extern ", "export "]
        .iter()
        .any(|prefix| body.starts_with(prefix))
    {
        return true;
    }
    let directive_byte = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    match body.find(':') {
        Some(colon) if colon > 0 => {
            body.as_bytes()[..colon]
                .iter()
                .all(|&byte| directive_byte(byte))
                && body
                    .as_bytes()
                    .get(colon + 1)
                    .map_or(false, |&byte| directive_byte(byte))
        }
        _ => false,
    }
}

/// Whether a file builds for the current platform, judged by its name and
/// the //go:build line of its header.
fn clause_matches_platform(
    path: &Path,
    clause: Option<&PackageClause>,
    (goos, goarch): &(String, String),
) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let constraint = clause.and_then(|clause| clause.build_constraint.as_deref());
    decl::matches_platform(name, constraint, goos, goarch)
}

/// One import spec of a Go file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ImportSpec {
    /// Explicit package name: an identifier, "_" or ".".
    alias: Option<String>,
    path: String,
}

/// Import specs of the single and grouped import declarations that follow
/// the package clause. Comments are skipped; the scan stops at the first
/// other declaration.
fn parse_imports(text: &str) -> Vec<ImportSpec> {
    let mut tokens = HeaderLexer::new(text)
        .map(|(token, _, _)| token)
        .filter(|token| !matches!(token, HeaderToken::Comment(_)));
    let mut specs = Vec::new();
    if tokens.next() != Some(HeaderToken::Ident("package"))
        || !matches!(tokens.next(), Some(HeaderToken::Ident(_)))
    {
        return specs;
    }
    loop {
        match tokens.next() {
            Some(HeaderToken::Punct(';')) => continue,
            Some(HeaderToken::Ident("import")) => {}
            _ => break,
        }
        match tokens.next() {
            Some(HeaderToken::Punct('(')) => loop {
                match tokens.next() {
                    None | Some(HeaderToken::Punct(')')) => break,
                    Some(HeaderToken::Punct(';')) => {}
                    Some(first) => specs.extend(import_spec(first, &mut tokens)),
                }
            },
            Some(first) => specs.extend(import_spec(first, &mut tokens)),
            None => break,
        }
    }
    specs
}

fn import_spec<'a>(
    first: HeaderToken<'a>,
    tokens: &mut impl Iterator<Item = HeaderToken<'a>>,
) -> Option<ImportSpec> {
    let (alias, path) = match first {
        HeaderToken::Str(path) => (None, path),
        HeaderToken::Ident(name) => match tokens.next()? {
            HeaderToken::Str(path) => (Some(name), path),
            _ => return None,
        },
        HeaderToken::Punct('.') => match tokens.next()? {
            HeaderToken::Str(path) => (Some("."), path),
            _ => return None,
        },
        _ => return None,
    };
    let path = path.trim();
    (!path.is_empty()).then(|| ImportSpec {
        alias: alias.map(str::to_string),
        path: path.to_string(),
    })
}

/// Package name an import path conventionally implies, tried before reading
/// package clauses: the last element without a /vN major version suffix, a
/// gopkg.in style .vN suffix or go-/-go decorations
/// (github.com/redis/go-redis/v9 is package redis).
fn guess_package_name(import_path: &str) -> &str {
    let mut elements = import_path.rsplit('/');
    let mut name = elements.next().unwrap_or(import_path);
    if is_major_version(name) {
        if let Some(previous) = elements.next() {
            name = previous;
        }
    }
    if let Some((base, version)) = name.rsplit_once(".v") {
        if !base.is_empty() && !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()) {
            name = base;
        }
    }
    if let Some(rest) = name.strip_prefix("go-").filter(|rest| !rest.is_empty()) {
        name = rest;
    }
    if let Some(rest) = name.strip_suffix("-go").filter(|rest| !rest.is_empty()) {
        name = rest;
    }
    name
}

/// vN with N >= 2: the last element of a major-version module path.
fn is_major_version(element: &str) -> bool {
    element.strip_prefix('v').map_or(false, |digits| {
        !digits.is_empty()
            && digits.bytes().all(|byte| byte.is_ascii_digit())
            && !digits.starts_with('0')
            && digits != "1"
    })
}

fn is_go_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    chars
        .next()
        .map_or(false, |first| first.is_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_alphanumeric() || ch == '_')
}

/// Body of go_resolve_qualifier with an injectable environment lookup.
pub(super) fn resolve_qualifier_with_env(
    workspace_path: &str,
    file_path: &str,
    qualifier: &str,
    go_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<GoImportResolution> {
    let qualifier = qualifier.trim();
    if !is_go_identifier(qualifier) || qualifier == "_" {
        return None;
    }
    let path = Path::new(file_path.trim());
    if path.extension().and_then(|ext| ext.to_str()) != Some("go") {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    let imports = parse_imports(&text);
    let context = ResolveContext::new(workspace_path, file_path, go_env);

    // An explicit name is authoritative; _ and . imports never provide one.
    if let Some(spec) = imports
        .iter()
        .find(|spec| spec.alias.as_deref() == Some(qualifier))
    {
        return context.resolve(&spec.path).ok();
    }
    // cgo's import "C" has no package directory.
    let (guessed, others): (Vec<&ImportSpec>, Vec<&ImportSpec>) = imports
        .iter()
        .filter(|spec| spec.alias.is_none() && spec.path != "C")
        .partition(|spec| guess_package_name(&spec.path) == qualifier);
    // The cheap guess first; package clauses of the other imports are read
    // only when it fails.
    let mut unverified = None;
    for spec in guessed {
        let Ok(found) = context.resolve(&spec.path) else {
            continue;
        };
        match found.package_name.as_deref() {
            Some(name) if name == qualifier => return Some(found),
            // No source on disk: nothing contradicts the guess.
            None => {
                unverified.get_or_insert(found);
            }
            Some(_) => {}
        }
    }
    for spec in others {
        let Ok(found) = context.resolve(&spec.path) else {
            continue;
        };
        if found.package_name.as_deref() == Some(qualifier) {
            return Some(found);
        }
    }
    unverified
}

/// Regular .go files of a directory in sorted order. Like the go command,
/// names starting with _ or . are ignored.
fn go_files(dir: &Path, include_tests: bool) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .map(|entry| entry.path())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            name.ends_with(".go")
                && !name.starts_with('_')
                && !name.starts_with('.')
                && (include_tests || !name.ends_with("_test.go"))
        })
        .collect();
    files.sort();
    files
}

/// Package clause of a file, reading only its head unless the package doc
/// comment is longer than the probe.
fn read_package_clause(path: &Path) -> Option<PackageClause> {
    use std::io::Read;
    let mut head = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(HEADER_PROBE_BYTES)
        .read_to_end(&mut head)
        .ok()?;
    let complete = (head.len() as u64) < HEADER_PROBE_BYTES;
    let text = String::from_utf8_lossy(&head);
    if let Some(clause) = scan_package_clause(&text) {
        // A clause on the last probed line may have been cut off.
        if complete || (clause.line as usize) < text.lines().count() {
            return Some(clause);
        }
    }
    if complete || fs::metadata(path).ok()?.len() > MAX_SOURCE_BYTES {
        return None;
    }
    scan_package_clause(&fs::read_to_string(path).ok()?)
}

/// Package clause name of a directory, from its first non-test file in sorted
/// order that builds for this platform. Excluded files only count when
/// nothing else declares a name: //go:build ignore generators often declare
/// package main.
pub(super) fn read_package_name(dir: &Path) -> Option<String> {
    let platform = decl::current_goos_goarch();
    let mut excluded = None;
    for file in go_files(dir, false) {
        let Some(clause) = read_package_clause(&file) else {
            continue;
        };
        if clause_matches_platform(&file, Some(&clause), &platform) {
            return Some(clause.name);
        }
        excluded.get_or_insert(clause.name);
    }
    excluded
}

/// Pick the file that represents a package directory: doc.go, else the file
/// carrying the package doc comment, else <package name>.go or
/// <dir name>.go, else the first file. Test files count only when the
/// directory has nothing else.
pub fn package_entry_sync(dir: &str) -> Option<GoPackageEntry> {
    let root = Path::new(dir.trim()).canonicalize().ok()?;
    if !root.is_dir() {
        return None;
    }
    let mut files = go_files(&root, false);
    if files.is_empty() {
        files = go_files(&root, true);
    }
    let entry = |path: &Path, clause: Option<PackageClause>| GoPackageEntry {
        path: display_path(path),
        line: clause.as_ref().map_or(1, |clause| clause.line),
        package_name: clause.as_ref().map(|clause| clause.name.clone()),
        doc: clause.and_then(|clause| clause.doc),
    };
    let named = |path: &Path, wanted: &str| path.file_name().map_or(false, |name| name == wanted);
    if let Some(doc_file) = files.iter().find(|path| named(path, "doc.go")) {
        return Some(entry(doc_file, read_package_clause(doc_file)));
    }
    let platform = decl::current_goos_goarch();
    let mut candidates: Vec<(PathBuf, Option<PackageClause>, bool)> = files
        .into_iter()
        .map(|path| {
            let clause = read_package_clause(&path);
            let builds = clause_matches_platform(&path, clause.as_ref(), &platform);
            (path, clause, builds)
        })
        .collect();
    // Files built for this platform first; the stable sort keeps name order.
    candidates.sort_by_key(|(_, _, builds)| !*builds);
    let documented = candidates.iter().position(|(_, clause, builds)| {
        *builds && clause.as_ref().map_or(false, |clause| clause.doc.is_some())
    });
    let package_name = candidates
        .iter()
        .find_map(|(_, clause, _)| clause.as_ref().map(|clause| clause.name.clone()));
    let dir_name = root
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string);
    let conventional = package_name
        .iter()
        .chain(dir_name.iter())
        .find_map(|wanted| {
            let file_name = format!("{wanted}.go");
            candidates
                .iter()
                .position(|(path, _, _)| named(path, &file_name))
        });
    let index = documented.or(conventional).unwrap_or(0);
    let (path, clause, _) = candidates.into_iter().nth(index)?;
    Some(entry(&path, clause))
}

// ---------------------------------------------------------------------------
// Declaration search
// ---------------------------------------------------------------------------

/// How many levels of same-package embedded fields member lookups follow.
const PROMOTION_DEPTH: usize = 3;
/// Scan cache bound; the whole cache is dropped when it grows past this.
const MAX_CACHED_SCANS: usize = 4000;

/// Filters of one go_find_symbols call.
#[derive(Debug, Clone, Copy)]
pub struct SymbolQuery<'a> {
    pub name: &'a str,
    /// Without an owner, also report methods named name.
    pub include_methods: bool,
    /// Only members of this type (receiver base type or enclosing type).
    pub owner: Option<&'a str>,
    /// Also scan _test.go files.
    pub include_tests: bool,
}

/// One scanned file of a package directory.
struct PackageFile {
    path: String,
    scan: Arc<GoFileScan>,
    platform_match: bool,
    test: bool,
}

struct CachedScan {
    modified: Option<SystemTime>,
    len: u64,
    scan: Arc<GoFileScan>,
}

/// Hover calls go_find_symbols often and net/http alone has about 80 files,
/// so scans are cached per canonical path and reused while the file's
/// modification time and size are unchanged.
fn scan_cache() -> std::sync::MutexGuard<'static, HashMap<PathBuf, CachedScan>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedScan>>> = OnceLock::new();
    CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cached_scan(path: &Path) -> Option<Arc<GoFileScan>> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let modified = metadata.modified().ok();
    if let Some(cached) = scan_cache().get(path) {
        if cached.modified == modified && cached.len == metadata.len() {
            return Some(Arc::clone(&cached.scan));
        }
    }
    // Scan without holding the lock so parallel lookups do not queue up.
    let text = fs::read_to_string(path).ok()?;
    let scan = Arc::new(decl::scan_go_source(&text));
    let mut cache = scan_cache();
    if cache.len() >= MAX_CACHED_SCANS {
        cache.clear();
    }
    cache.insert(
        path.to_path_buf(),
        CachedScan {
            modified,
            len: metadata.len(),
            scan: Arc::clone(&scan),
        },
    );
    Some(scan)
}

/// Scans of a package directory's files with their platform and test flags.
fn scan_package(root: &Path, include_tests: bool) -> Vec<PackageFile> {
    let (goos, goarch) = decl::current_goos_goarch();
    go_files(root, include_tests)
        .into_iter()
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.to_string();
            let scan = cached_scan(&path)?;
            let constraint = scan.build_constraint.as_deref();
            Some(PackageFile {
                platform_match: decl::matches_platform(&name, constraint, &goos, &goarch),
                test: name.ends_with("_test.go"),
                path: display_path(&path),
                scan,
            })
        })
        .collect()
}

/// Synchronous symbol search used by the command and by unit tests.
pub fn find_symbols_sync(dir: &str, query: &SymbolQuery) -> Result<Vec<GoSymbolHit>, String> {
    let name = query.name.trim();
    let owner = query
        .owner
        .map(normalize_owner)
        .filter(|owner| !owner.is_empty());
    if name.is_empty() && owner.is_none() {
        return Err("符号名称不能为空".to_string());
    }
    let root = Path::new(dir.trim())
        .canonicalize()
        .map_err(|_| "目录不存在或不可读".to_string())?;
    if !root.is_dir() {
        return Err("目录不存在或不可读".to_string());
    }
    let files = scan_package(&root, query.include_tests);
    let mut hits = match owner {
        None => collect_hits(&files, 0, |decl| {
            decl.name == name
                && match decl.kind {
                    GoDeclKind::Func | GoDeclKind::Type | GoDeclKind::Var | GoDeclKind::Const => {
                        true
                    }
                    GoDeclKind::Method => query.include_methods,
                    GoDeclKind::Field | GoDeclKind::InterfaceMethod => false,
                }
        }),
        Some(owner) if name.is_empty() => embedded_members(&files, owner),
        Some(owner) => owned_members(&files, owner, name),
    };
    // Files built for this platform first (x_darwin.go before x_linux.go),
    // then non-test files, then source order.
    hits.sort_by(|(depth_a, a), (depth_b, b)| {
        depth_a
            .cmp(depth_b)
            .then_with(|| b.platform_match.cmp(&a.platform_match))
            .then_with(|| a.test.cmp(&b.test))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });
    hits.truncate(MAX_SYMBOL_HITS);
    Ok(hits.into_iter().map(|(_, hit)| hit).collect())
}

/// Bare type name as callers may spell an owner: "*List[T]" and "list.List"
/// both mean List (decl owners never contain dots).
fn normalize_owner(owner: &str) -> &str {
    let owner = owner.trim().trim_start_matches('*').trim_start();
    let owner = owner.split('[').next().unwrap_or(owner);
    owner.rsplit('.').next().unwrap_or(owner).trim()
}

/// Hits for every declaration accepted by keep, tagged with a promotion depth.
fn collect_hits(
    files: &[PackageFile],
    depth: usize,
    keep: impl Fn(&GoDecl) -> bool,
) -> Vec<(usize, GoSymbolHit)> {
    let mut hits = Vec::new();
    for file in files {
        for decl in file.scan.decls.iter().filter(|decl| keep(decl)) {
            hits.push((depth, symbol_hit(file, decl)));
        }
    }
    hits
}

/// Members named name of owner, else members promoted through same-package
/// embedded fields, breadth first: the shallowest depth wins, as in Go's
/// selector rules, and promoted hits keep their real owner.
fn owned_members(files: &[PackageFile], owner: &str, name: &str) -> Vec<(usize, GoSymbolHit)> {
    let mut level = vec![owner.to_string()];
    let mut seen: HashSet<String> = level.iter().cloned().collect();
    for depth in 0..=PROMOTION_DEPTH {
        let hits = collect_hits(files, depth, |decl| {
            decl.name == name && is_member(decl) && owned_by(decl, &level)
        });
        if !hits.is_empty() {
            return hits;
        }
        level = embedded_local_types(files, &level, &mut seen);
        if level.is_empty() {
            break;
        }
    }
    Vec::new()
}

/// Embedded fields and interfaces of owner, then of the same-package types it
/// embeds (breadth first, PROMOTION_DEPTH levels), so callers can continue
/// through package-qualified embedded types such as *bufio.Reader themselves.
fn embedded_members(files: &[PackageFile], owner: &str) -> Vec<(usize, GoSymbolHit)> {
    let mut level = vec![owner.to_string()];
    let mut seen: HashSet<String> = level.iter().cloned().collect();
    let mut hits = Vec::new();
    for depth in 1..=PROMOTION_DEPTH {
        hits.extend(collect_hits(files, depth, |decl| {
            decl.embedded && owned_by(decl, &level)
        }));
        level = embedded_local_types(files, &level, &mut seen);
        if level.is_empty() {
            break;
        }
    }
    hits
}

fn is_member(decl: &GoDecl) -> bool {
    matches!(
        decl.kind,
        GoDeclKind::Method | GoDeclKind::Field | GoDeclKind::InterfaceMethod
    )
}

fn owned_by(decl: &GoDecl, owners: &[String]) -> bool {
    decl.owner
        .as_ref()
        .map_or(false, |owner| owners.contains(owner))
}

/// Types declared in this directory that any of owners embeds, minus the
/// ones already visited (embedding cycles are legal for pointer embeds).
fn embedded_local_types(
    files: &[PackageFile],
    owners: &[String],
    seen: &mut HashSet<String>,
) -> Vec<String> {
    let decls = || files.iter().flat_map(|file| file.scan.decls.iter());
    let declared: HashSet<&str> = decls()
        .filter(|decl| decl.kind == GoDeclKind::Type)
        .map(|decl| decl.name.as_str())
        .collect();
    let mut next = Vec::new();
    for decl in decls().filter(|decl| decl.embedded && owned_by(decl, owners)) {
        let Some(type_name) = decl.type_expr.as_deref().and_then(local_embedded_type) else {
            continue;
        };
        if declared.contains(type_name) && seen.insert(type_name.to_string()) {
            next.push(type_name.to_string());
        }
    }
    next
}

/// Type name of a same-package embedded type: "*Base[T]" is Base. A package
/// qualified type ("io.Reader") lives in another directory.
fn local_embedded_type(type_expr: &str) -> Option<&str> {
    let bare = type_expr.trim().trim_start_matches('*').trim_start();
    let bare = bare.split('[').next().unwrap_or(bare).trim_end();
    (!bare.is_empty() && !bare.contains('.')).then_some(bare)
}

fn symbol_hit(file: &PackageFile, decl: &GoDecl) -> GoSymbolHit {
    let kind = decl.kind.as_str();
    let signature = (!decl.signature.is_empty()).then(|| decl.signature.clone());
    // decl already clips signatures to one short line.
    let preview = signature
        .clone()
        .unwrap_or_else(|| format!("{kind} {}", decl.name));
    GoSymbolHit {
        path: file.path.clone(),
        line: decl.line,
        column: decl.column,
        preview,
        kind: kind.to_string(),
        owner: decl.owner.clone(),
        signature,
        type_expr: decl.type_expr.clone(),
        doc: decl.doc.clone(),
        embedded: decl.embedded,
        platform_match: file.platform_match,
        test: file.test,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang::go::test_support::{env_map, put, resolve_in, temp_dir, text};

    fn find(dir: &Path, name: &str, owner: Option<&str>, include_tests: bool) -> Vec<GoSymbolHit> {
        let query = SymbolQuery {
            name,
            include_methods: true,
            owner,
            include_tests,
        };
        find_symbols_sync(&text(dir), &query).unwrap()
    }

    #[test]
    fn finds_declarations_and_skips_tests() {
        let root = temp_dir("symbols");
        fs::write(
            root.join("cfg.go"),
            "package cfg\n\ntype Config struct {}\nfunc Load() {}\nfunc (c *Config) Reload() {}\n",
        )
        .unwrap();
        fs::write(root.join("cfg_test.go"), "package cfg\nfunc Load() {}\n").unwrap();
        let hits = find(&root, "Load", None, false);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, "func");
        assert!(!hits[0].test);
        let methods = find(&root, "Reload", None, false);
        assert_eq!(methods[0].kind, "method");
        assert_eq!(methods[0].owner.as_deref(), Some("Config"));
        let query = SymbolQuery {
            name: "Reload",
            include_methods: false,
            owner: None,
            include_tests: false,
        };
        let no_methods = find_symbols_sync(&text(&root), &query).unwrap();
        assert!(no_methods.is_empty());
        let with_tests = find(&root, "Load", None, true);
        assert_eq!(with_tests.len(), 2);
        assert!(with_tests[1].test);
    }

    #[test]
    fn guesses_package_names_from_import_paths() {
        for (path, name) in [
            ("fmt", "fmt"),
            ("net/http", "http"),
            ("github.com/redis/go-redis/v9", "redis"),
            ("gopkg.in/yaml.v3", "yaml"),
            ("github.com/mattn/go-sqlite3", "sqlite3"),
            ("github.com/opentracing/opentracing-go", "opentracing"),
            ("example.com/v1", "v1"),
            ("example.com/lib/v2", "lib"),
        ] {
            assert_eq!(guess_package_name(path), name, "{path}");
        }
    }

    #[test]
    fn parses_single_grouped_and_aliased_imports() {
        let source = "// Package main.\npackage main // import \"example.com/x\"\n\nimport \"fmt\" // trailing\nimport (\n\tnethttp \"net/http\"\n\t_ \"embed\"\n\t. \"strings\"\n\t/* block */ \"github.com/redis/go-redis/v9\"\n\t`gopkg.in/yaml.v3`\n)\nimport (\"a\"; b \"c\")\n\nimport \"C\"\n\nfunc main() {}\nimport \"late\"\n";
        let specs: Vec<(Option<String>, String)> = parse_imports(source)
            .into_iter()
            .map(|spec| (spec.alias, spec.path))
            .collect();
        let owned = |alias: Option<&str>, path: &str| (alias.map(str::to_string), path.to_string());
        assert_eq!(
            specs,
            vec![
                owned(None, "fmt"),
                owned(Some("nethttp"), "net/http"),
                owned(Some("_"), "embed"),
                owned(Some("."), "strings"),
                owned(None, "github.com/redis/go-redis/v9"),
                owned(None, "gopkg.in/yaml.v3"),
                owned(None, "a"),
                owned(Some("b"), "c"),
                owned(None, "C"),
            ]
        );
    }

    #[test]
    fn resolves_qualifiers_through_file_imports() {
        let root = temp_dir("qualifier");
        put(
            &root,
            "go.mod",
            "module example.com/app\nrequire (\n\tgithub.com/redis/go-redis/v9 v9.0.0\n\tgopkg.in/yaml.v3 v3.0.1\n)\n",
        );
        let cache = temp_dir("qualifier-cache");
        put(
            &cache,
            "github.com/redis/go-redis/v9@v9.0.0/redis.go",
            "package redis\n",
        );
        put(&cache, "gopkg.in/yaml.v3@v3.0.1/yaml.go", "package yaml\n");
        put(
            &root,
            "weird/w.go",
            "// Package odd is not named after its directory.\npackage odd\n",
        );
        let goroot = temp_dir("qualifier-goroot");
        put(&goroot, "src/net/http/h.go", "package http\n");
        put(&goroot, "src/fmt/f.go", "package fmt\n");
        put(&goroot, "src/strings/s.go", "package strings\n");
        let main = put(
            &root,
            "main.go",
            "package main\n\nimport \"fmt\"\nimport (\n\tnethttp \"net/http\"\n\t. \"strings\"\n\t\"github.com/redis/go-redis/v9\"\n\t\"gopkg.in/yaml.v3\"\n\t\"example.com/app/weird\"\n\t\"github.com/acme/gone\"\n)\n",
        );
        let env = env_map(&[("GOMODCACHE", cache.clone()), ("GOROOT", goroot.clone())]);
        let lookup = |qualifier: &str| {
            resolve_qualifier_with_env(&text(&root), &text(&main), qualifier, &env)
                .and_then(|found| found.dir)
        };
        assert_eq!(lookup("nethttp"), Some(text(&goroot.join("src/net/http"))));
        assert_eq!(lookup("http"), None);
        assert_eq!(lookup("strings"), None);
        assert_eq!(lookup("fmt"), Some(text(&goroot.join("src/fmt"))));
        assert_eq!(
            lookup("redis"),
            Some(text(&cache.join("github.com/redis/go-redis/v9@v9.0.0")))
        );
        assert_eq!(
            lookup("yaml"),
            Some(text(&cache.join("gopkg.in/yaml.v3@v3.0.1")))
        );
        assert_eq!(lookup("odd"), Some(text(&root.join("weird"))));
        assert_eq!(lookup("C"), None);
        assert_eq!(lookup(""), None);
        // An import whose source is missing is still the best guess.
        let gone = resolve_qualifier_with_env(&text(&root), &text(&main), "gone", &env).unwrap();
        assert_eq!(gone.import_path, "github.com/acme/gone");
        assert_eq!(gone.dir, None);
    }

    #[test]
    fn scans_package_clause_and_doc_comment() {
        let clause = scan_package_clause(
            "// Copyright 2024 The Authors.\n\n//go:build linux\n\n// Package x does things.\n//\n//\n// Second paragraph.\n//go:generate stringer\npackage x\n",
        )
        .unwrap();
        assert_eq!(clause.name, "x");
        assert_eq!(clause.line, 10);
        assert_eq!(
            clause.doc.as_deref(),
            Some("Package x does things.\n\nSecond paragraph.")
        );
        assert_eq!(clause.build_constraint.as_deref(), Some("linux"));
        let block = scan_package_clause("/*\nPackage y is\n  indented.\n*/\npackage y\n").unwrap();
        assert_eq!(block.doc.as_deref(), Some("Package y is\n  indented."));
        assert_eq!(block.line, 5);
        let detached = scan_package_clause("// Not a doc.\n\npackage z\n").unwrap();
        assert_eq!(detached.doc, None);
        let generator = scan_package_clause("//go:build ignore\n\npackage main\n").unwrap();
        assert_eq!(generator.build_constraint.as_deref(), Some("ignore"));
        assert_eq!(
            scan_package_clause("/* package fake */\nfunc x() {}\n"),
            None
        );
    }

    #[test]
    fn picks_package_entry_files() {
        let root = temp_dir("entry");
        let entry_of = |relative: &str| package_entry_sync(&text(&root.join(relative)));
        let canonical = |relative: &str| text(&root.join(relative).canonicalize().unwrap());

        put(&root, "documented/a.go", "package foo\n");
        put(
            &root,
            "documented/doc.go",
            "// Copyright\n\n// Package foo does X.\npackage foo\n",
        );
        let doc = entry_of("documented").unwrap();
        assert_eq!(doc.path, canonical("documented/doc.go"));
        assert_eq!(doc.line, 4);
        assert_eq!(doc.package_name.as_deref(), Some("foo"));
        assert_eq!(doc.doc.as_deref(), Some("Package foo does X."));

        put(&root, "comment/a.go", "// Copyright\n\npackage bar\n");
        put(
            &root,
            "comment/b.go",
            "// Package bar is documented here.\npackage bar\n",
        );
        let comment = entry_of("comment").unwrap();
        assert_eq!(comment.path, canonical("comment/b.go"));
        assert_eq!(
            comment.doc.as_deref(),
            Some("Package bar is documented here.")
        );

        put(&root, "qux/a.go", "package baz\n");
        put(&root, "qux/baz.go", "package baz\n");
        assert_eq!(entry_of("qux").unwrap().path, canonical("qux/baz.go"));
        put(&root, "zed/a.go", "package other\n");
        put(&root, "zed/zed.go", "package other\n");
        assert_eq!(entry_of("zed").unwrap().path, canonical("zed/zed.go"));

        put(
            &root,
            "gen/aaa_gen.go",
            "//go:build ignore\n\n// Command gen.\npackage main\n",
        );
        put(&root, "gen/b.go", "\n\npackage gen2\n");
        put(
            &root,
            "gen/b_test.go",
            "// Package gen2 tests.\npackage gen2\n",
        );
        let generated = entry_of("gen").unwrap();
        assert_eq!(generated.path, canonical("gen/b.go"));
        assert_eq!(generated.line, 3);
        assert_eq!(generated.doc, None);
        assert_eq!(
            read_package_name(&root.join("gen")).as_deref(),
            Some("gen2")
        );

        put(&root, "tests_only/x_test.go", "package x\n");
        assert_eq!(
            entry_of("tests_only").unwrap().path,
            canonical("tests_only/x_test.go")
        );
        fs::create_dir_all(root.join("empty")).unwrap();
        assert_eq!(entry_of("empty"), None);
        assert_eq!(entry_of("missing"), None);
    }

    #[test]
    fn finds_grouped_declarations() {
        let root = temp_dir("grouped");
        put(
            &root,
            "status.go",
            "package p\n\nconst (\n\tA = iota\n\t// StatusOK is RFC 9110, 15.3.1.\n\tStatusOK = 200\n)\n\nvar (\n\tx, Y int\n)\n\ntype (\n\tT1 struct{}\n)\n",
        );
        let status = find(&root, "StatusOK", None, false);
        assert_eq!(status.len(), 1);
        assert_eq!(status[0].kind, "const");
        assert_eq!((status[0].line, status[0].column), (6, 2));
        assert_eq!(
            status[0].doc.as_deref(),
            Some("StatusOK is RFC 9110, 15.3.1.")
        );
        assert_eq!(status[0].preview, status[0].signature.clone().unwrap());
        assert_eq!(find(&root, "Y", None, false)[0].kind, "var");
        assert_eq!(find(&root, "T1", None, false)[0].kind, "type");
    }

    #[test]
    fn finds_fields_of_a_one_field_per_line_struct() {
        let root = temp_dir("redis");
        put(
            &root,
            "cfg.go",
            "package cfg\n\ntype RedisConfig struct {\n\tSentinel     bool\n\tSentinelPass string // comment\n\tPass         string\n}\n",
        );
        let hits = find(&root, "SentinelPass", Some("RedisConfig"), false);
        assert_eq!(hits.len(), 1, "{hits:?}");
        let hit = &hits[0];
        assert_eq!(hit.kind, "field");
        assert_eq!((hit.line, hit.column), (5, 2));
        assert_eq!(hit.type_expr.as_deref(), Some("string"));
        assert_eq!(hit.doc.as_deref(), Some("comment"));
        assert_eq!(hit.owner.as_deref(), Some("RedisConfig"));
        assert!(hit.path.ends_with("/cfg.go"));
        assert_eq!(find(&root, "Pass", Some("RedisConfig"), false)[0].line, 6);
    }

    #[test]
    fn filters_members_by_owner() {
        let root = temp_dir("owner");
        put(
            &root,
            "client.go",
            "package p\n\ntype Client struct {\n\tTimeout int\n}\n\nfunc (c *Client) Do(req string) (string, error) { return req, nil }\n\nfunc Do() {}\n\ntype Other struct{ Timeout int }\n\ntype Doer interface {\n\tDo() error\n}\n",
        );
        let method = find(&root, "Do", Some("Client"), false);
        assert_eq!(method.len(), 1);
        assert_eq!(method[0].kind, "method");
        assert_eq!(method[0].owner.as_deref(), Some("Client"));
        assert_eq!(find(&root, "Do", Some("*Client"), false).len(), 1);
        let interface = find(&root, "Do", Some("Doer"), false);
        assert_eq!(interface[0].kind, "interfaceMethod");
        let field = find(&root, "Timeout", Some("Client"), false);
        assert_eq!(field.len(), 1);
        assert_eq!(field[0].kind, "field");
        assert_eq!(field[0].line, 4);
        // Without an owner: the func and the method, never fields or interface methods.
        let kinds: Vec<String> = find(&root, "Do", None, false)
            .into_iter()
            .map(|hit| hit.kind)
            .collect();
        assert_eq!(kinds, vec!["method", "func"]);
        assert!(find(&root, "Timeout", None, false).is_empty());
    }

    #[test]
    fn promotes_members_through_same_package_embedded_fields() {
        let root = temp_dir("promotion");
        put(
            &root,
            "conn.go",
            "package p\n\nimport \"bufio\"\n\ntype base struct{ ID int }\n\nfunc (b *base) Close() error { return nil }\n\ntype mid struct{ *base }\n\ntype Conn struct {\n\tmid\n\t*bufio.Reader\n}\n\ntype A struct{ *B }\ntype B struct{ *A }\n",
        );
        let close = find(&root, "Close", Some("Conn"), false);
        assert_eq!(close.len(), 1);
        assert_eq!(close[0].owner.as_deref(), Some("base"));
        assert_eq!(
            find(&root, "ID", Some("Conn"), false)[0].owner.as_deref(),
            Some("base")
        );
        // Members of package-qualified embedded types are the caller's job.
        assert!(find(&root, "Read", Some("Conn"), false).is_empty());
        assert!(find(&root, "Missing", Some("A"), false).is_empty());
        let embedded: Vec<(Option<String>, Option<String>)> = find(&root, "", Some("Conn"), false)
            .into_iter()
            .map(|hit| (hit.owner, hit.type_expr))
            .collect();
        let pair =
            |owner: &str, type_expr: &str| (Some(owner.to_string()), Some(type_expr.to_string()));
        assert_eq!(
            embedded,
            vec![
                pair("Conn", "mid"),
                pair("Conn", "*bufio.Reader"),
                pair("mid", "*base")
            ]
        );
    }

    #[test]
    fn ranks_files_built_for_this_platform_first() {
        let root = temp_dir("platform");
        let (goos, _) = decl::current_goos_goarch();
        let other = if goos == "linux" { "windows" } else { "linux" };
        // Name order alone would put the foreign file first.
        put(
            &root,
            &format!("a_{other}.go"),
            "package p\n\nfunc Open() {}\n",
        );
        put(
            &root,
            &format!("z_{goos}.go"),
            "package p\n\nfunc Open() {}\n",
        );
        put(
            &root,
            "gen.go",
            "//go:build ignore\n\npackage main\n\nfunc Open() {}\n",
        );
        let hits = find(&root, "Open", None, false);
        assert_eq!(hits.len(), 3);
        assert!(
            hits[0].path.ends_with(&format!("z_{goos}.go")),
            "{}",
            hits[0].path
        );
        assert!(hits[0].platform_match);
        assert!(!hits[1].platform_match && !hits[2].platform_match);
        assert_eq!(read_package_name(&root).as_deref(), Some("p"));
    }

    #[test]
    fn rescans_files_that_changed() {
        let root = temp_dir("rescan");
        put(&root, "a.go", "package p\n\nfunc Old() {}\n");
        assert_eq!(find(&root, "Old", None, false).len(), 1);
        put(
            &root,
            "a.go",
            "package p\n\n// New replaced Old.\nfunc New() {}\n",
        );
        assert!(find(&root, "Old", None, false).is_empty());
        assert_eq!(find(&root, "New", None, false)[0].line, 4);
    }

    /// Sanity check against a real toolchain, reading GOROOT from the env:
    /// GOROOT=$(go env GOROOT) cargo test --lib real_goroot -- --ignored
    #[test]
    #[ignore]
    fn real_goroot_navigation() {
        let goroot = PathBuf::from(std::env::var("GOROOT").expect("GOROOT must be set"));
        let src = goroot.join("src");
        let http = src.join("net/http");
        let server = http.join("server.go");
        let env = env_map(&[("GOROOT", goroot.clone())]);

        let guts = resolve_in(&src, &server, "golang.org/x/net/http/httpguts", &env);
        assert_eq!(
            guts.dir,
            Some(text(&src.join("vendor/golang.org/x/net/http/httpguts")))
        );
        assert_eq!(guts.package_name.as_deref(), Some("httpguts"));
        assert_eq!(guts.module.as_deref(), Some("golang.org/x/net"));
        let qualified = resolve_qualifier_with_env(&text(&src), &text(&server), "httpguts", &env);
        assert_eq!(qualified.and_then(|found| found.dir), guts.dir);
        let url = resolve_qualifier_with_env(&text(&src), &text(&server), "url", &env).unwrap();
        assert_eq!(url.import_path, "net/url");

        // GOROOT/src/cmd is its own module with its own vendor tree.
        let modload = src.join("cmd/go/internal/modload/load.go");
        let module = resolve_in(&src, &modload, "golang.org/x/mod/module", &env);
        assert_eq!(
            module.dir,
            Some(text(&src.join("cmd/vendor/golang.org/x/mod/module")))
        );
        let base = resolve_in(&src, &modload, "cmd/go/internal/base", &env);
        assert!(!base.external);
        assert_eq!(base.package_name.as_deref(), Some("base"));
        let godebug = resolve_in(&src, &modload, "internal/godebug", &env);
        assert_eq!(godebug.dir, Some(text(&src.join("internal/godebug"))));

        let status = find(&http, "StatusOK", None, false);
        assert_eq!(status.len(), 1, "{status:?}");
        assert_eq!(status[0].kind, "const");
        assert!(status[0].path.ends_with("/net/http/status.go"));
        let started = std::time::Instant::now();
        let call = find(&http, "Do", Some("Client"), false);
        assert_eq!(call.len(), 1, "{call:?}");
        assert_eq!(call[0].kind, "method");
        assert!(call[0].path.ends_with("/net/http/client.go"));
        let timeout = find(&http, "Timeout", Some("Client"), false);
        assert_eq!(timeout.len(), 1, "{timeout:?}");
        assert_eq!(timeout[0].kind, "field");
        assert_eq!(timeout[0].type_expr.as_deref(), Some("time.Duration"));
        // Both owner queries after StatusOK reuse the cached scans.
        assert!(started.elapsed() < std::time::Duration::from_millis(200));

        let entry = package_entry_sync(&text(&http)).unwrap();
        assert!(entry.path.ends_with("/net/http/doc.go"), "{}", entry.path);
        assert_eq!(entry.package_name.as_deref(), Some("http"));
        assert!(entry.doc.unwrap().starts_with("Package http provides"));
    }
}
