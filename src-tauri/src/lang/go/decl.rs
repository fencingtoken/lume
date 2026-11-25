//! Lightweight Go declaration scanner for navigation without gopls.
//!
//! Go to definition, hover and member lookup only need package-level
//! declarations with their position, a one-line signature, the doc comment and
//! the members of named struct and interface types. A complete parser is not
//! required for that: a lexer that honours comments, string and rune literals
//! and Go's automatic semicolons, plus a declaration-level parser that skips
//! function bodies by bracket matching, is enough and stays fast on the whole
//! standard library.
//!
//! Only std is used so the module compiles and tests on its own:
//! rustc --edition 2021 --test src-tauri/src/lang/go/decl.rs

use std::collections::HashSet;

/// Kind of a declaration reported by scan_go_source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoDeclKind {
    Func,
    Method,
    Type,
    Var,
    Const,
    Field,
    InterfaceMethod,
}

impl GoDeclKind {
    /// Stable wire name shared with the TypeScript side.
    pub fn as_str(self) -> &'static str {
        match self {
            GoDeclKind::Func => "func",
            GoDeclKind::Method => "method",
            GoDeclKind::Type => "type",
            GoDeclKind::Var => "var",
            GoDeclKind::Const => "const",
            GoDeclKind::Field => "field",
            GoDeclKind::InterfaceMethod => "interfaceMethod",
        }
    }
}

/// One declared name of a Go source file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoDecl {
    pub name: String,
    pub kind: GoDeclKind,
    /// 1-based line of the declared name.
    pub line: u32,
    /// 1-based column of the declared name, counted in chars (not bytes).
    pub column: u32,
    /// Methods: receiver base type without pointer or type arguments. Fields
    /// and interface methods: the enclosing top-level named type; fields of an
    /// anonymous struct nested in a field use "Outer.field".
    pub owner: Option<String>,
    /// One-line declaration without comments, clipped with an ellipsis.
    pub signature: String,
    /// Func and method results, field types, explicit or obvious var and const
    /// types; for types "struct", "interface", "= T" (alias) or the underlying
    /// type text.
    pub type_expr: Option<String>,
    /// Doc comment with comment markers stripped, lines joined with \n.
    pub doc: Option<String>,
    /// Embedded struct field or embedded interface (kind Field).
    pub embedded: bool,
}

/// One import spec of the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoImport {
    /// Explicit package name: an identifier, "." or "_".
    pub alias: Option<String>,
    /// Import path without quotes.
    pub path: String,
    /// 1-based line of the path literal.
    pub line: u32,
    /// 1-based char column of the path literal (its opening quote).
    pub column: u32,
}

/// Result of scanning one Go source file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoFileScan {
    pub package: Option<String>,
    /// 1-based line of the package clause.
    pub package_line: Option<u32>,
    /// Doc comment directly above the package clause.
    pub package_doc: Option<String>,
    /// Expression of the first //go:build line before the package clause.
    pub build_constraint: Option<String>,
    pub imports: Vec<GoImport>,
    /// Declarations in source order; struct and interface members follow
    /// their type.
    pub decls: Vec<GoDecl>,
}

/// Scan one Go source file. Never panics: malformed or truncated input yields
/// partial results.
pub fn scan_go_source(text: &str) -> GoFileScan {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    Parser::new(text).parse_file()
}

/// Whether a file takes part in a build for goos/goarch, judged by its name
/// (go/build file name rules) and its //go:build expression.
pub fn matches_platform(
    file_name: &str,
    build_constraint: Option<&str>,
    goos: &str,
    goarch: &str,
) -> bool {
    file_name_matches(file_name, goos, goarch)
        && build_constraint.map_or(true, |expression| {
            // An expression that does not parse excludes nothing.
            eval_constraint(expression, goos, goarch).unwrap_or(true)
        })
}

/// GOOS and GOARCH from the environment, else the host platform in Go terms.
pub fn current_goos_goarch() -> (String, String) {
    let env = |key: &str| {
        std::env::var(key)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    let goos = env("GOOS").unwrap_or_else(|| go_os_name(std::env::consts::OS).to_string());
    let goarch = env("GOARCH").unwrap_or_else(|| go_arch_name(std::env::consts::ARCH).to_string());
    (goos, goarch)
}

fn go_os_name(os: &str) -> &str {
    match os {
        "macos" => "darwin",
        "wasi" => "wasip1",
        other => other,
    }
}

fn go_arch_name(arch: &str) -> &str {
    let little = cfg!(target_endian = "little");
    match arch {
        "x86" => "386",
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "loongarch64" => "loong64",
        "powerpc" => "ppc",
        "powerpc64" if little => "ppc64le",
        "powerpc64" => "ppc64",
        "mips" if little => "mipsle",
        "mips64" if little => "mips64le",
        "wasm32" | "wasm64" => "wasm",
        other => other,
    }
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokKind {
    Ident,
    Int,
    Float,
    Imag,
    Char,
    Str,
    /// Operators and punctuation, brackets included.
    Op,
    /// An explicit ; or one inserted at a line end by Go's semicolon rule.
    Semi,
}

#[derive(Debug, Clone, Copy)]
struct Tok {
    kind: TokKind,
    /// Byte range in the source; inserted semicolons are empty.
    start: usize,
    end: usize,
    /// 1-based line of the first byte.
    line: u32,
}

#[derive(Debug, Clone, Copy)]
struct Comment {
    start: usize,
    end: usize,
    line: u32,
    end_line: u32,
}

/// Longest operators first, so the first prefix match is the token.
const OPERATORS: &[&str] = &[
    "<<=", ">>=", "&^=", "...", "&&", "||", "<-", "++", "--", "==", "!=", "<=", ">=", ":=", "+=",
    "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "&^",
];

const KEYWORDS: &[&str] = &[
    "break",
    "case",
    "chan",
    "const",
    "continue",
    "default",
    "defer",
    "else",
    "fallthrough",
    "for",
    "func",
    "go",
    "goto",
    "if",
    "import",
    "interface",
    "map",
    "package",
    "range",
    "return",
    "select",
    "struct",
    "switch",
    "type",
    "var",
];

/// Tokens (comments split out) plus line start offsets for char columns.
/// Comments, strings and runes are lexed as units, so brackets or keywords
/// inside them never confuse the declaration parser.
fn lex(src: &str) -> (Vec<Tok>, Vec<Comment>, Vec<usize>) {
    let bytes = src.as_bytes();
    let mut toks: Vec<Tok> = Vec::new();
    let mut comments = Vec::new();
    let mut line_starts = vec![0];
    let mut line: u32 = 1;
    let mut pos = 0;
    // Whether a newline here ends a statement (Go's semicolon insertion).
    let mut ends_statement = false;
    let semi = |at: usize, line: u32| Tok {
        kind: TokKind::Semi,
        start: at,
        end: at,
        line,
    };
    while pos < bytes.len() {
        match bytes[pos] {
            b'\n' => {
                if ends_statement {
                    toks.push(semi(pos, line));
                    ends_statement = false;
                }
                pos += 1;
                line += 1;
                line_starts.push(pos);
                continue;
            }
            b' ' | b'\t' | b'\r' => {
                pos += 1;
                continue;
            }
            _ => {}
        }
        let start = pos;
        let (kind, end) = if bytes[pos..].starts_with(b"//") {
            let end = find_byte(bytes, pos, b'\n').unwrap_or(bytes.len());
            comments.push(Comment {
                start,
                end,
                line,
                end_line: line,
            });
            pos = end;
            continue;
        } else if bytes[pos..].starts_with(b"/*") {
            let end = find_bytes(bytes, pos + 2, b"*/").map_or(bytes.len(), |at| at + 2);
            let first_line = line;
            for at in start..end {
                if bytes[at] == b'\n' {
                    line += 1;
                    line_starts.push(at + 1);
                }
            }
            // A general comment spanning lines acts like a newline.
            if line > first_line && ends_statement {
                toks.push(semi(start, first_line));
                ends_statement = false;
            }
            comments.push(Comment {
                start,
                end,
                line: first_line,
                end_line: line,
            });
            pos = end;
            continue;
        } else {
            scan_token(src, pos)
        };
        toks.push(Tok {
            kind,
            start,
            end,
            line,
        });
        // Raw strings are the only tokens that may span lines.
        if bytes[start] == b'`' {
            for at in start..end {
                if bytes[at] == b'\n' {
                    line += 1;
                    line_starts.push(at + 1);
                }
            }
        }
        let text = &src[start..end];
        ends_statement = match kind {
            TokKind::Ident => {
                matches!(text, "break" | "continue" | "fallthrough" | "return")
                    || !KEYWORDS.contains(&text)
            }
            TokKind::Int | TokKind::Float | TokKind::Imag | TokKind::Char | TokKind::Str => true,
            TokKind::Op => matches!(text, ")" | "]" | "}" | "++" | "--"),
            TokKind::Semi => false,
        };
        pos = end;
    }
    if ends_statement {
        toks.push(semi(bytes.len(), line));
    }
    (toks, comments, line_starts)
}

/// Kind and end offset of the token at pos (not whitespace or a comment).
fn scan_token(src: &str, pos: usize) -> (TokKind, usize) {
    let bytes = src.as_bytes();
    let rest = &src[pos..];
    let Some(first) = rest.chars().next() else {
        return (TokKind::Op, bytes.len());
    };
    if first == '_' || first.is_alphabetic() {
        let len = rest
            .char_indices()
            .find(|(_, ch)| !(*ch == '_' || ch.is_alphanumeric()))
            .map_or(rest.len(), |(offset, _)| offset);
        return (TokKind::Ident, pos + len);
    }
    let digit_after_dot = bytes
        .get(pos + 1)
        .map_or(false, |byte| byte.is_ascii_digit());
    if first.is_ascii_digit() || (first == '.' && digit_after_dot) {
        return scan_number(bytes, pos);
    }
    match first {
        '"' => (TokKind::Str, scan_quoted(bytes, pos, b'"')),
        '\'' => (TokKind::Char, scan_quoted(bytes, pos, b'\'')),
        '`' => {
            let end = find_byte(bytes, pos + 1, b'`').map_or(bytes.len(), |at| at + 1);
            (TokKind::Str, end)
        }
        ';' => (TokKind::Semi, pos + 1),
        _ => {
            let len = OPERATORS
                .iter()
                .find(|op| rest.starts_with(**op))
                .map_or(first.len_utf8(), |op| op.len());
            (TokKind::Op, pos + len)
        }
    }
}

fn scan_number(bytes: &[u8], pos: usize) -> (TokKind, usize) {
    let hex = bytes[pos] == b'0' && matches!(bytes.get(pos + 1), Some(b'x' | b'X'));
    let mut end = pos;
    let mut float = false;
    while let Some(&byte) = bytes.get(end) {
        let exponent = if hex {
            matches!(byte, b'p' | b'P')
        } else {
            matches!(byte, b'e' | b'E')
        };
        if exponent {
            float = true;
            end += 1;
            if matches!(bytes.get(end), Some(b'+' | b'-')) {
                end += 1;
            }
        } else if byte == b'.' {
            float = true;
            end += 1;
        } else if byte.is_ascii_alphanumeric() || byte == b'_' {
            end += 1;
        } else {
            break;
        }
    }
    let kind = if bytes[end - 1] == b'i' {
        TokKind::Imag
    } else if float {
        TokKind::Float
    } else {
        TokKind::Int
    };
    (kind, end)
}

/// End of an interpreted string or rune literal. An unterminated literal
/// stops before the newline, as the Go scanner does.
fn scan_quoted(bytes: &[u8], pos: usize, quote: u8) -> usize {
    let mut at = pos + 1;
    while let Some(&byte) = bytes.get(at) {
        if byte == b'\\' {
            at += 2;
        } else if byte == quote {
            return at + 1;
        } else if byte == b'\n' {
            return at;
        } else {
            at += 1;
        }
    }
    // A backslash right before the end can step past it.
    bytes.len()
}

fn find_byte(bytes: &[u8], from: usize, needle: u8) -> Option<usize> {
    bytes
        .get(from..)?
        .iter()
        .position(|&byte| byte == needle)
        .map(|at| from + at)
}

fn find_bytes(bytes: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    bytes
        .get(from..)?
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|at| from + at)
}

// ---------------------------------------------------------------------------
// Declaration parser
// ---------------------------------------------------------------------------

/// Signatures are clipped to this many chars plus an ellipsis.
const SIGNATURE_MAX_CHARS: usize = 240;
/// Anonymous structs nested deeper than this are not expanded.
const MAX_STRUCT_NESTING: u32 = 8;

/// Declaration-level parser over the token stream. Function bodies and
/// initializers are skipped by bracket matching, so malformed code only
/// costs the declaration it appears in.
struct Parser<'a> {
    src: &'a str,
    toks: Vec<Tok>,
    comments: Vec<Comment>,
    line_starts: Vec<usize>,
    /// Index of the matching bracket of every bracket token, else usize::MAX.
    partner: Vec<usize>,
    /// Struct tag tokens, left out of rendered type text.
    tags: HashSet<usize>,
    pos: usize,
    scan: GoFileScan,
}

impl<'a> Parser<'a> {
    fn new(src: &'a str) -> Self {
        let (toks, comments, line_starts) = lex(src);
        let partner = match_brackets(src, &toks);
        Self {
            src,
            toks,
            comments,
            line_starts,
            partner,
            tags: HashSet::new(),
            pos: 0,
            scan: GoFileScan::default(),
        }
    }

    fn text(&self, index: usize) -> &'a str {
        let src = self.src;
        self.toks
            .get(index)
            .map_or("", |tok| &src[tok.start..tok.end])
    }

    fn kind(&self, index: usize) -> Option<TokKind> {
        self.toks.get(index).map(|tok| tok.kind)
    }

    fn is_ident(&self, index: usize) -> bool {
        self.kind(index) == Some(TokKind::Ident)
    }

    fn is_semi(&self, index: usize) -> bool {
        self.kind(index) == Some(TokKind::Semi)
    }

    fn is_open(&self, index: usize) -> bool {
        self.kind(index) == Some(TokKind::Op) && matches!(self.text(index), "(" | "[" | "{")
    }

    /// Index of the bracket closing the one at index; an unclosed bracket
    /// runs to the end of the file.
    fn close_of(&self, index: usize) -> usize {
        match self.partner.get(index) {
            Some(&close) if close != usize::MAX => close,
            _ => self.toks.len(),
        }
    }

    fn after_group(&self, index: usize) -> usize {
        (self.close_of(index) + 1).min(self.toks.len())
    }

    /// Index of the semicolon (or limit) ending the spec that starts at at.
    fn spec_end(&self, mut at: usize, limit: usize) -> usize {
        while at < limit && !self.is_semi(at) {
            at = if self.is_open(at) {
                self.after_group(at)
            } else {
                at + 1
            };
        }
        at.min(limit)
    }

    fn parse_file(mut self) -> GoFileScan {
        while self.is_semi(self.pos) {
            self.pos += 1;
        }
        if self.text(self.pos) == "package" {
            let keyword = self.pos;
            let tok = self.toks[keyword];
            self.scan.build_constraint = self.build_constraint_before(tok.start);
            self.scan.package_doc = self.lead_doc(keyword);
            self.scan.package_line = Some(tok.line);
            self.pos += 1;
            if self.is_ident(self.pos) {
                self.scan.package = Some(self.text(self.pos).to_string());
                self.pos += 1;
            }
        }
        while self.pos < self.toks.len() {
            let start = self.pos;
            match self.text(self.pos) {
                "import" => self.parse_import_decl(),
                "func" => self.parse_func_decl(),
                "type" | "var" | "const" => self.parse_gen_decl(),
                _ => {}
            }
            // Finish the statement (skipping anything unparsed), then step
            // past its semicolon.
            let end = self.spec_end(self.pos.max(start), self.toks.len());
            self.pos = if end == start { start + 1 } else { end + 1 };
        }
        self.scan
    }

    fn build_constraint_before(&self, offset: usize) -> Option<String> {
        self.comments
            .iter()
            .take_while(|comment| comment.start < offset)
            .find_map(|comment| {
                let rest = self.src[comment.start..comment.end].strip_prefix("//go:build")?;
                let spaced = rest.starts_with(|ch: char| ch == ' ' || ch == '\t');
                spaced.then(|| rest.trim().to_string())
            })
    }

    fn parse_import_decl(&mut self) {
        let at = self.pos + 1;
        if self.text(at) != "(" {
            self.pos = self.parse_import_spec(at);
            return;
        }
        let close = self.close_of(at);
        let mut spec = at + 1;
        while spec < close {
            spec = if self.is_semi(spec) {
                spec + 1
            } else {
                self.parse_import_spec(spec).max(spec + 1)
            };
        }
        self.pos = (close + 1).min(self.toks.len());
    }

    /// One import spec; returns the index after it.
    fn parse_import_spec(&mut self, at: usize) -> usize {
        let named = self.is_ident(at) || self.text(at) == ".";
        let path_at = if named { at + 1 } else { at };
        if self.kind(path_at) != Some(TokKind::Str) {
            return path_at;
        }
        let literal = self.text(path_at);
        let path = literal
            .get(1..)
            .map(|rest| rest.strip_suffix(&literal[..1]).unwrap_or(rest))
            .unwrap_or("");
        let (line, column) = self.position(path_at);
        self.scan.imports.push(GoImport {
            alias: named.then(|| self.text(at).to_string()),
            path: path.to_string(),
            line,
            column,
        });
        path_at + 1
    }

    fn parse_func_decl(&mut self) {
        let keyword = self.pos;
        let mut at = keyword + 1;
        let mut kind = GoDeclKind::Func;
        let mut owner = None;
        if self.text(at) == "(" {
            let close = self.close_of(at);
            owner = self.receiver_base(at + 1, close);
            kind = GoDeclKind::Method;
            at = (close + 1).min(self.toks.len());
        }
        if !self.is_ident(at) {
            self.pos = at;
            return;
        }
        let name = at;
        at += 1;
        if self.text(at) == "[" {
            at = self.after_group(at);
        }
        if self.text(at) != "(" {
            self.pos = at;
            return;
        }
        let params_end = self.after_group(at);
        let end = self.result_end(params_end);
        if let Some(mut decl) = self.decl(name, kind) {
            decl.owner = owner;
            decl.signature = clip(self.render(keyword, end));
            decl.type_expr = (end > params_end).then(|| self.render(params_end, end));
            decl.doc = self.lead_doc(keyword);
            self.scan.decls.push(decl);
        }
        self.pos = if self.text(end) == "{" {
            self.after_group(end)
        } else {
            end
        };
    }

    /// Receiver base type: the last identifier outside type arguments, so
    /// (l *List[T]), (*List) and (List) all give List.
    fn receiver_base(&self, from: usize, to: usize) -> Option<String> {
        let mut base = None;
        let mut at = from;
        while at < to {
            if self.text(at) == "[" {
                at = self.after_group(at);
                continue;
            }
            if self.is_ident(at) {
                base = Some(at);
            }
            at += 1;
        }
        base.map(|at| self.text(at).to_string())
    }

    /// Index after a result list or single result type starting at at.
    fn result_end(&self, at: usize) -> usize {
        if self.text(at) == "(" {
            self.after_group(at)
        } else if self.starts_type(at) {
            self.type_end(at)
        } else {
            at
        }
    }

    fn starts_type(&self, at: usize) -> bool {
        let text = self.text(at);
        match self.kind(at) {
            Some(TokKind::Ident) => {
                !KEYWORDS.contains(&text)
                    || matches!(text, "map" | "chan" | "func" | "struct" | "interface")
            }
            Some(TokKind::Op) => matches!(text, "*" | "[" | "(" | "<-"),
            _ => false,
        }
    }

    /// Index after the type expression starting at at (at itself when there
    /// is none). Prefixes are walked in a loop instead of recursively, so
    /// absurd nesting cannot overflow the stack.
    fn type_end(&self, mut at: usize) -> usize {
        loop {
            match self.text(at) {
                "*" | "~" => at += 1,
                "[" => at = self.after_group(at),
                "<-" | "chan" => {
                    let arrow = matches!(self.text(at + 1), "chan" | "<-");
                    at += if arrow { 2 } else { 1 };
                }
                "map" if self.text(at + 1) == "[" => at = self.after_group(at + 1),
                "(" => return self.after_group(at),
                "struct" | "interface" => {
                    return if self.text(at + 1) == "{" {
                        self.after_group(at + 1)
                    } else {
                        at + 1
                    };
                }
                "func" => {
                    if self.text(at + 1) != "(" {
                        return at + 1;
                    }
                    let params_end = self.after_group(at + 1);
                    if self.text(params_end) == "(" {
                        return self.after_group(params_end);
                    }
                    if !self.starts_type(params_end) {
                        return params_end;
                    }
                    // A single result type ends the func type.
                    at = params_end;
                }
                _ if self.is_ident(at) => {
                    let mut end = at + 1;
                    if self.text(end) == "." && self.is_ident(end + 1) {
                        end += 2;
                    }
                    if self.text(end) == "[" {
                        end = self.after_group(end);
                    }
                    return end;
                }
                _ => return at,
            }
        }
    }

    /// type, var or const declaration, single or grouped.
    fn parse_gen_decl(&mut self) {
        let keyword = self.pos;
        let word = self.text(keyword);
        let group_doc = self.lead_doc(keyword);
        // Previous const spec type for implicit repetition (iota groups).
        let mut repeated: Option<String> = None;
        if self.text(keyword + 1) != "(" {
            let end = self.spec_end(keyword + 1, self.toks.len());
            self.parse_spec(word, keyword + 1, end, group_doc, &mut repeated);
            self.pos = end;
            return;
        }
        let close = self.close_of(keyword + 1);
        let mut at = keyword + 2;
        while at < close {
            if self.is_semi(at) {
                at += 1;
                continue;
            }
            let end = self.spec_end(at, close);
            let doc = self
                .lead_doc(at)
                .or_else(|| self.trailing_doc(end - 1))
                .or_else(|| group_doc.clone());
            self.parse_spec(word, at, end, doc, &mut repeated);
            at = end.max(at + 1);
        }
        self.pos = (close + 1).min(self.toks.len());
    }

    fn parse_spec(
        &mut self,
        word: &str,
        at: usize,
        end: usize,
        doc: Option<String>,
        repeated: &mut Option<String>,
    ) {
        if word == "type" {
            self.parse_type_spec(at, end, doc);
        } else {
            self.parse_value_spec(word, at, end, doc, repeated);
        }
    }

    fn parse_type_spec(&mut self, at: usize, end: usize, doc: Option<String>) {
        let Some(mut decl) = self.decl(at, GoDeclKind::Type) else {
            return;
        };
        let mut body = at + 1;
        if self.text(body) == "[" && self.is_type_params(body) {
            body = self.after_group(body);
        }
        let alias = self.text(body) == "=";
        if alias {
            body += 1;
        }
        decl.type_expr = Some(match self.text(body) {
            _ if alias => format!("= {}", self.render(body, end)),
            "struct" => "struct".to_string(),
            "interface" => "interface".to_string(),
            _ => self.render(body, end),
        });
        decl.doc = doc;
        let owner = decl.name.clone();
        let index = self.scan.decls.len();
        self.scan.decls.push(decl);
        // Members follow their type; tags are collected before rendering.
        if self.text(body + 1) == "{" && !alias {
            match self.text(body) {
                "struct" => self.parse_struct_fields(body + 1, &owner, 0),
                "interface" => self.parse_interface(body + 1, &owner),
                _ => {}
            }
        }
        self.scan.decls[index].signature = clip(format!("type {}", self.render(at, end)));
    }

    /// type T[P any] declares type parameters while type T [N]int is an
    /// array; like go/parser, [P *C] is read as an array length.
    fn is_type_params(&self, open: usize) -> bool {
        if !self.is_ident(open + 1) {
            return false;
        }
        let second = open + 2;
        match self.kind(second) {
            Some(TokKind::Ident) => true,
            Some(TokKind::Op) => match self.text(second) {
                "," | "[" | "~" => true,
                "*" => self.is_ident(second + 1) && self.text(second + 2) == ",",
                _ => false,
            },
            _ => false,
        }
    }

    /// Fields of the struct body opened at open. Fields of anonymous structs
    /// nested in field types are reported with the same top-level owner.
    fn parse_struct_fields(&mut self, open: usize, owner: &str, depth: u32) {
        let close = self.close_of(open);
        let mut at = open + 1;
        while at < close {
            if self.is_semi(at) {
                at += 1;
                continue;
            }
            let end = self.spec_end(at, close);
            self.parse_field(at, end, owner, depth);
            at = end.max(at + 1);
        }
    }

    fn parse_field(&mut self, at: usize, end: usize, owner: &str, depth: u32) {
        let mut limit = end;
        if end > at + 1 && self.kind(end - 1) == Some(TokKind::Str) {
            self.tags.insert(end - 1);
            limit = end - 1;
        }
        let doc = self.lead_doc(at).or_else(|| self.trailing_doc(end - 1));
        let (names, type_start) = self.field_names(at, limit);
        let type_text = self.render(type_start, limit);
        if names.is_empty() {
            // Embedded field: named after its base type, typed as written.
            if let Some(mut decl) = self
                .embedded_base(at, limit)
                .and_then(|base| self.decl(base, GoDeclKind::Field))
            {
                decl.owner = Some(owner.to_string());
                decl.signature = clip(type_text.clone());
                decl.type_expr = Some(type_text);
                decl.doc = doc;
                decl.embedded = true;
                self.scan.decls.push(decl);
            }
            return;
        }
        for name in names {
            if let Some(mut decl) = self.decl(name, GoDeclKind::Field) {
                decl.owner = Some(owner.to_string());
                decl.signature = clip(format!("{} {}", decl.name, type_text));
                decl.type_expr = Some(type_text.clone());
                decl.doc = doc.clone();
                self.scan.decls.push(decl);
            }
        }
        if depth < MAX_STRUCT_NESTING {
            let mut at = type_start;
            while at < limit {
                if self.text(at) == "struct" && self.text(at + 1) == "{" {
                    self.parse_struct_fields(at + 1, owner, depth + 1);
                    at = self.after_group(at + 1);
                } else {
                    at += 1;
                }
            }
        }
    }

    /// Field names and the index where the field type starts; no names for an
    /// embedded field. A single name followed by [ is an embedded generic
    /// type (List[int]) when nothing follows the brackets, else a field of
    /// array or slice type (Buf [8]byte).
    fn field_names(&self, at: usize, limit: usize) -> (Vec<usize>, usize) {
        if !self.is_ident(at) {
            return (Vec::new(), at);
        }
        let mut names = vec![at];
        let mut next = at + 1;
        while self.text(next) == "," && self.is_ident(next + 1) && next + 1 < limit {
            names.push(next + 1);
            next += 2;
        }
        if names.len() > 1 {
            return (names, next);
        }
        let embedded = next >= limit
            || self.text(next) == "."
            || (self.text(next) == "[" && self.after_group(next) >= limit);
        if embedded {
            (Vec::new(), at)
        } else {
            (names, next)
        }
    }

    /// Identifier naming an embedded type: Reader in *bufio.Reader.
    fn embedded_base(&self, at: usize, limit: usize) -> Option<usize> {
        let mut base = at;
        while base < limit && matches!(self.text(base), "*" | "(") {
            base += 1;
        }
        if base >= limit || !self.is_ident(base) {
            return None;
        }
        if self.text(base + 1) == "." && self.is_ident(base + 2) && base + 2 < limit {
            return Some(base + 2);
        }
        Some(base)
    }

    /// Methods and embedded interfaces of the interface body opened at open.
    /// Type-set terms (~int | ~string) and basic types are not members.
    fn parse_interface(&mut self, open: usize, owner: &str) {
        let close = self.close_of(open);
        let mut at = open + 1;
        while at < close {
            if self.is_semi(at) {
                at += 1;
                continue;
            }
            let end = self.spec_end(at, close);
            let doc = self.lead_doc(at).or_else(|| self.trailing_doc(end - 1));
            if self.is_ident(at) && self.text(at + 1) == "(" {
                let params_end = self.after_group(at + 1);
                let result_end = self.result_end(params_end).min(end);
                if let Some(mut decl) = self.decl(at, GoDeclKind::InterfaceMethod) {
                    decl.owner = Some(owner.to_string());
                    decl.signature = clip(self.render(at, end));
                    decl.type_expr =
                        (result_end > params_end).then(|| self.render(params_end, result_end));
                    decl.doc = doc;
                    self.scan.decls.push(decl);
                }
            } else if !(at..end).any(|index| matches!(self.text(index), "|" | "~")) {
                let base = self.embedded_base(at, end);
                let qualified = base.map_or(false, |base| self.text(base - 1) == ".");
                let embedded = base
                    .filter(|&base| qualified || !BASIC_TYPES.contains(&self.text(base)))
                    .and_then(|base| self.decl(base, GoDeclKind::Field));
                if let Some(mut decl) = embedded {
                    let type_text = self.render(at, end);
                    decl.owner = Some(owner.to_string());
                    decl.signature = clip(type_text.clone());
                    decl.type_expr = Some(type_text);
                    decl.doc = doc;
                    decl.embedded = true;
                    self.scan.decls.push(decl);
                }
            }
            at = end.max(at + 1);
        }
    }

    /// var or const spec: names, an optional type and optional values. In a
    /// const group a spec without both repeats the previous type (iota).
    fn parse_value_spec(
        &mut self,
        word: &str,
        at: usize,
        end: usize,
        doc: Option<String>,
        repeated: &mut Option<String>,
    ) {
        let mut names = Vec::new();
        let mut next = at;
        while next < end && self.is_ident(next) {
            names.push(next);
            next += 1;
            if self.text(next) != "," {
                break;
            }
            next += 1;
        }
        let type_start = next;
        let mut type_stop = next;
        while type_stop < end && self.text(type_stop) != "=" {
            type_stop = if self.is_open(type_stop) {
                self.after_group(type_stop)
            } else {
                type_stop + 1
            };
        }
        let type_stop = type_stop.min(end);
        let explicit = (type_stop > type_start).then(|| self.render(type_start, type_stop));
        let values = if self.text(type_stop) == "=" && type_stop < end {
            self.split_commas(type_stop + 1, end)
        } else {
            Vec::new()
        };
        let implicit = word == "const" && explicit.is_none() && values.is_empty();
        let split = !values.is_empty() && values.len() == names.len();
        for (index, &name) in names.iter().enumerate() {
            let Some(mut decl) = self.decl(name, kind_of(word)) else {
                continue;
            };
            decl.type_expr = if implicit {
                repeated.clone()
            } else if explicit.is_some() {
                explicit.clone()
            } else if split {
                self.literal_type(values[index].0, values[index].1)
            } else {
                None
            };
            decl.signature = clip(if split {
                let (from, to) = values[index];
                let typed = explicit
                    .as_ref()
                    .map_or(String::new(), |text| format!(" {text}"));
                format!("{word} {}{typed} = {}", decl.name, self.render(from, to))
            } else if implicit {
                let typed = repeated
                    .as_ref()
                    .map_or(String::new(), |text| format!(" {text}"));
                format!("{word} {}{typed}", decl.name)
            } else {
                format!("{word} {}", self.render(at, end))
            });
            decl.doc = doc.clone();
            self.scan.decls.push(decl);
        }
        if word == "const" && !implicit {
            *repeated = explicit;
        }
    }

    /// Token ranges of a comma-separated list, split at depth zero.
    fn split_commas(&self, from: usize, to: usize) -> Vec<(usize, usize)> {
        let mut ranges = Vec::new();
        let mut start = from;
        let mut at = from;
        while at < to {
            if self.text(at) == "," {
                ranges.push((start, at));
                start = at + 1;
                at += 1;
            } else if self.is_open(at) {
                at = self.after_group(at);
            } else {
                at += 1;
            }
        }
        if start < to {
            ranges.push((start, to));
        }
        ranges
    }

    /// Type of an initializer that needs no type checking: T{...} is T,
    /// &T{...} is *T and new(T) is *T (also for pkg.T, []T and map types).
    fn literal_type(&self, from: usize, to: usize) -> Option<String> {
        if self.text(from) == "new"
            && self.text(from + 1) == "("
            && self.after_group(from + 1) == to
        {
            let type_end = self.type_end(from + 2);
            return (type_end > from + 2).then(|| format!("*{}", self.render(from + 2, type_end)));
        }
        let pointer = self.text(from) == "&";
        let start = if pointer { from + 1 } else { from };
        if self.text(start) == "func" {
            return None;
        }
        let type_end = self.type_end(start);
        let composite =
            type_end > start && self.text(type_end) == "{" && self.after_group(type_end) == to;
        composite.then(|| {
            let text = self.render(start, type_end);
            if pointer {
                format!("*{text}")
            } else {
                text
            }
        })
    }

    /// A declaration named by the token at name, with its position; None for
    /// the blank identifier.
    fn decl(&self, name: usize, kind: GoDeclKind) -> Option<GoDecl> {
        let text = self.text(name);
        if !self.is_ident(name) || text == "_" {
            return None;
        }
        let (line, column) = self.position(name);
        Some(GoDecl {
            name: text.to_string(),
            kind,
            line,
            column,
            owner: None,
            signature: String::new(),
            type_expr: None,
            doc: None,
            embedded: false,
        })
    }

    /// 1-based line and char column of a token.
    fn position(&self, index: usize) -> (u32, u32) {
        let tok = self.toks[index];
        let line_start = self
            .line_starts
            .get(tok.line as usize - 1)
            .copied()
            .unwrap_or(0);
        let prefix = self.src.get(line_start..tok.start).unwrap_or("");
        let column = prefix.chars().count() + 1;
        (tok.line, column.min(u32::MAX as usize) as u32)
    }

    /// The comment group ending on the line right above the token, with no
    /// other token in between (go/parser's lead comment).
    fn lead_doc(&self, index: usize) -> Option<String> {
        let tok = self.toks.get(index)?;
        let from = index
            .checked_sub(1)
            .map_or(0, |previous| self.toks[previous].end);
        let low = self
            .comments
            .partition_point(|comment| comment.start < from);
        let high = self
            .comments
            .partition_point(|comment| comment.start < tok.start);
        let group = self.comments.get(low..high)?;
        let last = group.last()?;
        if last.end_line + 1 != tok.line {
            return None;
        }
        let mut first = group.len() - 1;
        while first > 0 && group[first - 1].end_line + 1 >= group[first].line {
            first -= 1;
        }
        comment_text(self.src, &group[first..])
    }

    /// A comment starting on the same line right after the token at index.
    fn trailing_doc(&self, index: usize) -> Option<String> {
        let tok = self.toks.get(index)?;
        let at = self
            .comments
            .partition_point(|comment| comment.start < tok.end);
        let comment = self.comments.get(at)?;
        let next_start = self
            .toks
            .get(index + 1..)?
            .iter()
            .find(|next| next.kind != TokKind::Semi)
            .map_or(usize::MAX, |next| next.start);
        let same_line = comment.line == tok.line && comment.start < next_start;
        same_line
            .then(|| comment_text(self.src, std::slice::from_ref(comment)))
            .flatten()
    }

    /// Tokens [from, to) as one line: comments dropped, line breaks inside
    /// braces rendered as "; ", other line breaks as one space (none just
    /// inside parentheses or brackets, trailing commas dropped), struct tags
    /// left out.
    fn render(&self, from: usize, to: usize) -> String {
        let mut out = String::new();
        let mut previous: Option<Tok> = None;
        let mut pending_break = false;
        for index in from..to.min(self.toks.len()) {
            let tok = self.toks[index];
            if tok.kind == TokKind::Semi {
                pending_break = true;
                continue;
            }
            if self.tags.contains(&index) {
                continue;
            }
            let text = &self.src[tok.start..tok.end];
            if let Some(prev) = previous {
                let prev_text = &self.src[prev.start..prev.end];
                let gap = &self.src[prev.end..tok.start];
                let closing = matches!(text, ")" | "]" | "}");
                if pending_break && prev_text != "{" && text != "}" {
                    out.push_str("; ");
                } else if gap.contains('\n') {
                    if closing {
                        while out.ends_with(',') {
                            out.pop();
                        }
                    }
                    let tight = matches!(prev_text, "(" | "[")
                        || matches!(text, ")" | "]")
                        || (prev_text == "{" && text == "}");
                    if !tight {
                        out.push(' ');
                    }
                } else if !gap.is_empty() || pending_break {
                    out.push(' ');
                }
            }
            pending_break = false;
            out.push_str(text);
            previous = Some(tok);
        }
        out
    }
}

fn kind_of(word: &str) -> GoDeclKind {
    if word == "const" {
        GoDeclKind::Const
    } else {
        GoDeclKind::Var
    }
}

/// Basic predeclared types; embedding one in an interface is a type-set term.
const BASIC_TYPES: &[&str] = &[
    "bool",
    "string",
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "uint",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "uintptr",
    "float32",
    "float64",
    "complex64",
    "complex128",
    "byte",
    "rune",
];

/// One line, clipped to SIGNATURE_MAX_CHARS plus an ellipsis. Raw strings
/// are the only tokens that can still contain line breaks.
fn clip(text: String) -> String {
    let text = if text.contains('\n') {
        text.replace(|ch: char| ch == '\r' || ch == '\n', " ")
    } else {
        text
    };
    if text.chars().count() <= SIGNATURE_MAX_CHARS {
        return text;
    }
    let mut clipped: String = text.chars().take(SIGNATURE_MAX_CHARS).collect();
    clipped.push('…');
    clipped
}

/// Comment group text following go/ast CommentGroup.Text: markers and the
/// first space after // removed (deeper indentation kept for code blocks),
/// directive lines such as //go:build or //nolint:x dropped, leading and
/// trailing blank lines trimmed, runs of blank lines collapsed into one.
fn comment_text(src: &str, comments: &[Comment]) -> Option<String> {
    let mut lines: Vec<&str> = Vec::new();
    for comment in comments {
        let text = &src[comment.start..comment.end];
        if let Some(body) = text.strip_prefix("//") {
            if let Some(stripped) = body.strip_prefix(' ') {
                lines.push(stripped);
            } else if !is_directive(body) {
                lines.push(body);
            }
        } else if let Some(body) = text.strip_prefix("/*") {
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
    (!kept.is_empty()).then(|| kept.join("\n"))
}

/// go/ast isDirective for a line comment without its //: //line, //extern
/// and //export, or a lowercase word and a colon (//go:generate, //nolint:x).
fn is_directive(body: &str) -> bool {
    if ["line ", "extern ", "export "]
        .iter()
        .any(|prefix| body.starts_with(prefix))
    {
        return true;
    }
    let word_byte = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    match body.find(':') {
        Some(colon) if colon > 0 => {
            body.as_bytes()[..colon].iter().all(|&byte| word_byte(byte))
                && body
                    .as_bytes()
                    .get(colon + 1)
                    .map_or(false, |&byte| word_byte(byte))
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Platform matching
// ---------------------------------------------------------------------------

/// go/build knownOS and knownArch: only these name suffixes constrain a file.
const KNOWN_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "wasip1",
    "windows",
    "zos",
];
const KNOWN_ARCH: &[&str] = &[
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "ppc64",
    "ppc64le",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc",
    "sparc64",
    "wasm",
];
/// GOOS values satisfying the unix build tag.
const UNIX_OS: &[&str] = &[
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "linux",
    "netbsd",
    "openbsd",
    "solaris",
];

/// go/build goodOSArchFile: *_GOOS, *_GOARCH and *_GOOS_GOARCH suffixes
/// (before an optional _test) restrict a file; the part before the first _
/// never does.
fn file_name_matches(file_name: &str, goos: &str, goarch: &str) -> bool {
    let name = file_name.rsplit('/').next().unwrap_or(file_name);
    let name = name.split('.').next().unwrap_or(name);
    let Some(underscore) = name.find('_') else {
        return true;
    };
    let mut parts: Vec<&str> = name[underscore..].split('_').collect();
    if parts.last() == Some(&"test") {
        parts.pop();
    }
    let count = parts.len();
    if count >= 2 && KNOWN_OS.contains(&parts[count - 2]) && KNOWN_ARCH.contains(&parts[count - 1])
    {
        return tag_matches(parts[count - 2], goos, goarch) && parts[count - 1] == goarch;
    }
    match parts.last() {
        Some(last) if KNOWN_OS.contains(last) || KNOWN_ARCH.contains(last) => {
            tag_matches(last, goos, goarch)
        }
        _ => true,
    }
}

/// Build tags of a default build: GOOS (android also builds linux files,
/// illumos solaris files, ios darwin files), GOARCH, unix, the gc compiler,
/// cgo and every go1.N release tag. Custom tags such as ignore never match.
fn tag_matches(tag: &str, goos: &str, goarch: &str) -> bool {
    let implied = matches!(
        (goos, tag),
        ("android", "linux") | ("illumos", "solaris") | ("ios", "darwin")
    );
    let release = tag.strip_prefix("go1.").map_or(false, |minor| {
        !minor.is_empty() && minor.bytes().all(|byte| byte.is_ascii_digit())
    });
    tag == goos
        || tag == goarch
        || implied
        || release
        || matches!(tag, "gc" | "cgo")
        || (tag == "unix" && UNIX_OS.contains(&goos))
}

/// Evaluate a //go:build expression (||, &&, !, parentheses, tags). None
/// when it does not parse.
fn eval_constraint(expression: &str, goos: &str, goarch: &str) -> Option<bool> {
    let mut tokens = Vec::new();
    let mut rest = expression.trim();
    while !rest.is_empty() {
        let len = if rest.starts_with("&&") || rest.starts_with("||") {
            2
        } else if rest.starts_with(|ch: char| matches!(ch, '!' | '(' | ')')) {
            1
        } else {
            rest.find(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '.'))
                .unwrap_or(rest.len())
        };
        if len == 0 {
            return None;
        }
        tokens.push(&rest[..len]);
        rest = rest[len..].trim_start();
    }
    let mut parser = ConstraintParser {
        tokens: &tokens,
        pos: 0,
        depth: 0,
        goos,
        goarch,
    };
    let value = parser.or()?;
    (parser.pos == tokens.len()).then_some(value)
}

struct ConstraintParser<'a> {
    tokens: &'a [&'a str],
    pos: usize,
    /// Nesting guard: a pathological line must not overflow the stack.
    depth: u32,
    goos: &'a str,
    goarch: &'a str,
}

impl ConstraintParser<'_> {
    fn or(&mut self) -> Option<bool> {
        let mut value = self.and()?;
        while self.eat("||") {
            value |= self.and()?;
        }
        Some(value)
    }

    fn and(&mut self) -> Option<bool> {
        let mut value = self.unary()?;
        while self.eat("&&") {
            value &= self.unary()?;
        }
        Some(value)
    }

    fn unary(&mut self) -> Option<bool> {
        self.depth += 1;
        if self.depth > 64 {
            return None;
        }
        let value = if self.eat("!") {
            self.unary().map(|value| !value)
        } else if self.eat("(") {
            let value = self.or()?;
            self.eat(")").then_some(value)
        } else {
            let tag = *self.tokens.get(self.pos)?;
            if matches!(tag, "&&" | "||" | "!" | "(" | ")") {
                return None;
            }
            self.pos += 1;
            Some(tag_matches(tag, self.goos, self.goarch))
        };
        self.depth -= 1;
        value
    }

    fn eat(&mut self, token: &str) -> bool {
        let matched = self.tokens.get(self.pos) == Some(&token);
        if matched {
            self.pos += 1;
        }
        matched
    }
}

/// Pair every bracket token with its partner. Closers without a matching
/// opener are ignored, so one stray bracket does not shift every pair.
fn match_brackets(src: &str, toks: &[Tok]) -> Vec<usize> {
    let mut partner = vec![usize::MAX; toks.len()];
    let mut stack: Vec<(usize, &str)> = Vec::new();
    for (index, tok) in toks.iter().enumerate() {
        if tok.kind != TokKind::Op {
            continue;
        }
        let opener = match &src[tok.start..tok.end] {
            open @ ("(" | "[" | "{") => {
                stack.push((index, open));
                continue;
            }
            ")" => "(",
            "]" => "[",
            "}" => "{",
            _ => continue,
        };
        if let Some(depth) = stack.iter().rposition(|(_, open)| *open == opener) {
            let open = stack[depth].0;
            stack.truncate(depth);
            partner[open] = index;
            partner[index] = open;
        }
    }
    partner
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kind_names_are_stable() {
        assert_eq!(GoDeclKind::Func.as_str(), "func");
        assert_eq!(GoDeclKind::InterfaceMethod.as_str(), "interfaceMethod");
    }

    fn find<'a>(scan: &'a GoFileScan, name: &str) -> &'a GoDecl {
        scan.decls
            .iter()
            .find(|decl| decl.name == name)
            .unwrap_or_else(|| panic!("{name} not found in {:#?}", scan.decls))
    }

    fn names(scan: &GoFileScan) -> Vec<&str> {
        scan.decls.iter().map(|decl| decl.name.as_str()).collect()
    }

    #[test]
    fn reads_package_clause_doc_constraint_and_imports() {
        let scan = scan_go_source(
            "// Copyright 2024.\n\n//go:build linux && !cgo\n\n// Package cfg holds settings.\n//\n//\tcode block\n//go:generate stringer\npackage cfg // import \"x/cfg\"\n\nimport \"fmt\"\nimport (\n\tnethttp \"net/http\" // http\n\t_ \"embed\"\n\t. \"strings\"\n\t`raw/path`\n)\n\nfunc F() {}\n",
        );
        assert_eq!(scan.package.as_deref(), Some("cfg"));
        assert_eq!(scan.package_line, Some(9));
        assert_eq!(scan.build_constraint.as_deref(), Some("linux && !cgo"));
        assert_eq!(
            scan.package_doc.as_deref(),
            Some("Package cfg holds settings.\n\n\tcode block")
        );
        let imports: Vec<(Option<&str>, &str, u32, u32)> = scan
            .imports
            .iter()
            .map(|spec| {
                (
                    spec.alias.as_deref(),
                    spec.path.as_str(),
                    spec.line,
                    spec.column,
                )
            })
            .collect();
        assert_eq!(
            imports,
            vec![
                (None, "fmt", 11, 8),
                (Some("nethttp"), "net/http", 13, 10),
                (Some("_"), "embed", 14, 4),
                (Some("."), "strings", 15, 4),
                (None, "raw/path", 16, 2),
            ]
        );
        assert_eq!(names(&scan), vec!["F"]);
    }

    #[test]
    fn comments_strings_and_runes_do_not_confuse_brackets() {
        let scan = scan_go_source(
            "package p\n\nvar s = \"}{\\\"(\"\nvar r = '}'\nvar raw = `\n}\n`\n/* { */ // }\nfunc F() { if s == \"{\" { return } }\n\nfunc G() {}\n",
        );
        assert_eq!(names(&scan), vec!["s", "r", "raw", "F", "G"]);
        // The raw string spans lines 5 to 7.
        assert_eq!(find(&scan, "G").line, 11);
        assert_eq!(find(&scan, "raw").signature, "var raw = ` } `");
    }

    #[test]
    fn grouped_consts_repeat_types_and_multi_name_specs_split() {
        let scan = scan_go_source(
            "package p\n\n// Kinds of things.\nconst (\n\t// A is first.\n\tA Kind = iota\n\tB // second\n\tC\n\t_\n\tD = \"d\"\n)\n\nvar (\n\tx, y int\n\tm, n = 1, 2\n\tq, r = f()\n)\n",
        );
        assert_eq!(
            names(&scan),
            vec!["A", "B", "C", "D", "x", "y", "m", "n", "q", "r"]
        );
        let b = find(&scan, "B");
        assert_eq!(b.kind, GoDeclKind::Const);
        assert_eq!(b.type_expr.as_deref(), Some("Kind"));
        assert_eq!(b.signature, "const B Kind");
        assert_eq!(b.doc.as_deref(), Some("second"));
        assert_eq!(find(&scan, "A").doc.as_deref(), Some("A is first."));
        assert_eq!(find(&scan, "C").doc.as_deref(), Some("Kinds of things."));
        assert_eq!(find(&scan, "D").type_expr, None);
        assert_eq!(find(&scan, "y").signature, "var x, y int");
        assert_eq!(find(&scan, "y").type_expr.as_deref(), Some("int"));
        assert_eq!(find(&scan, "n").signature, "var n = 2");
        assert_eq!((find(&scan, "n").line, find(&scan, "n").column), (15, 5));
        assert_eq!(find(&scan, "r").signature, "var q, r = f()");
    }

    #[test]
    fn reports_struct_fields_embedded_and_nested_members() {
        let scan = scan_go_source(
            "package cfg\n\n// RedisConfig holds redis settings.\ntype RedisConfig struct {\n\tSentinel bool\n\tSentinelPass string // comment\n\t// Pass is the password.\n\tPass, User string `json:\"pass\"`\n\tInner struct {\n\t\tDeep []struct{ Leaf int }\n\t}\n\t*Base\n\tbufio.Reader\n\tList[int]\n\tBuf [8]byte\n}\n",
        );
        let pass = find(&scan, "SentinelPass");
        assert_eq!(pass.kind, GoDeclKind::Field);
        assert_eq!(pass.owner.as_deref(), Some("RedisConfig"));
        assert_eq!((pass.line, pass.column), (6, 2));
        assert_eq!(pass.type_expr.as_deref(), Some("string"));
        assert_eq!(pass.signature, "SentinelPass string");
        assert_eq!(pass.doc.as_deref(), Some("comment"));
        let user = find(&scan, "User");
        assert_eq!(user.signature, "User string");
        assert_eq!(user.doc.as_deref(), Some("Pass is the password."));
        assert_eq!(find(&scan, "Leaf").owner.as_deref(), Some("RedisConfig"));
        assert_eq!(
            find(&scan, "Deep").type_expr.as_deref(),
            Some("[]struct{ Leaf int }")
        );
        let embedded: Vec<(&str, &str)> = scan
            .decls
            .iter()
            .filter(|decl| decl.embedded)
            .map(|decl| (decl.name.as_str(), decl.type_expr.as_deref().unwrap_or("")))
            .collect();
        assert_eq!(
            embedded,
            vec![
                ("Base", "*Base"),
                ("Reader", "bufio.Reader"),
                ("List", "List[int]")
            ]
        );
        assert_eq!(find(&scan, "Buf").type_expr.as_deref(), Some("[8]byte"));
        let config = find(&scan, "RedisConfig");
        assert_eq!(config.type_expr.as_deref(), Some("struct"));
        assert!(config.signature.starts_with("type RedisConfig struct { Sentinel bool; SentinelPass string; Pass, User string; Inner struct {"));
        assert!(!config.signature.contains("json"));
        assert_eq!(
            config.doc.as_deref(),
            Some("RedisConfig holds redis settings.")
        );
    }

    #[test]
    fn reports_interface_methods_and_embedded_interfaces() {
        let scan = scan_go_source(
            "package p\n\ntype ReadCloser interface {\n\t// Read reads.\n\tRead(p []byte) (n int, err error)\n\tio.Closer\n\tfmt.Stringer // also prints\n\terror\n\tClose()\n}\n\ntype Number interface {\n\t~int | ~float64\n\tint\n}\n",
        );
        let read = find(&scan, "Read");
        assert_eq!(read.kind, GoDeclKind::InterfaceMethod);
        assert_eq!(read.owner.as_deref(), Some("ReadCloser"));
        assert_eq!(read.signature, "Read(p []byte) (n int, err error)");
        assert_eq!(read.type_expr.as_deref(), Some("(n int, err error)"));
        assert_eq!(read.doc.as_deref(), Some("Read reads."));
        assert_eq!(find(&scan, "Close").type_expr, None);
        let closer = find(&scan, "Closer");
        assert_eq!(closer.kind, GoDeclKind::Field);
        assert!(closer.embedded);
        assert_eq!(closer.type_expr.as_deref(), Some("io.Closer"));
        assert_eq!(find(&scan, "Stringer").doc.as_deref(), Some("also prints"));
        assert!(find(&scan, "error").embedded);
        let number_members = scan
            .decls
            .iter()
            .filter(|decl| decl.owner.as_deref() == Some("Number"))
            .count();
        assert_eq!(number_members, 0);
        assert_eq!(
            find(&scan, "Number").type_expr.as_deref(),
            Some("interface")
        );
    }

    #[test]
    fn handles_generics_and_receivers() {
        let scan = scan_go_source(
            "package p\n\ntype Set[T comparable] map[T]struct{}\ntype Pair[K comparable, V any] struct{ Key K; Val V }\ntype Array [N]int\ntype Alias = other.T\n\nfunc Map[S ~[]E, E any, R any](s S, f func(E) R) []R { return nil }\n\nfunc (m *Pair[K, V]) Get(k K) (V, bool) { var zero V; return zero, false }\nfunc (*Set[T]) Len() int { return 0 }\nfunc (Array) Size() int { return 0 }\n",
        );
        assert_eq!(
            find(&scan, "Set").type_expr.as_deref(),
            Some("map[T]struct{}")
        );
        assert_eq!(
            find(&scan, "Set").signature,
            "type Set[T comparable] map[T]struct{}"
        );
        assert_eq!(find(&scan, "Key").owner.as_deref(), Some("Pair"));
        assert_eq!(find(&scan, "Array").type_expr.as_deref(), Some("[N]int"));
        assert_eq!(find(&scan, "Alias").type_expr.as_deref(), Some("= other.T"));
        let map = find(&scan, "Map");
        assert_eq!(map.kind, GoDeclKind::Func);
        assert_eq!(
            map.signature,
            "func Map[S ~[]E, E any, R any](s S, f func(E) R) []R"
        );
        assert_eq!(map.type_expr.as_deref(), Some("[]R"));
        let get = find(&scan, "Get");
        assert_eq!(get.kind, GoDeclKind::Method);
        assert_eq!(get.owner.as_deref(), Some("Pair"));
        assert_eq!(get.type_expr.as_deref(), Some("(V, bool)"));
        assert_eq!(find(&scan, "Len").owner.as_deref(), Some("Set"));
        assert_eq!(find(&scan, "Size").owner.as_deref(), Some("Array"));
        assert!(!names(&scan).contains(&"zero"));
    }

    #[test]
    fn renders_signatures_docs_and_literal_types() {
        let scan = scan_go_source(
            "package p\n\n// Multi spans lines.\n//\n// Second paragraph.\n//nolint:errcheck\nfunc Multi(\n\ta int, // first\n\tb string,\n) (n int, err error) {\n\treturn 0, nil\n}\n\n/*\nBlock doc.\n*/\nfunc Block() {}\n\n// Detached.\n\nfunc NoDoc() {}\n\nvar (\n\tc = &Client{Timeout: 1}\n\td = Client{}\n\te = http.Client{}\n\tf = new(Client)\n\tg = []string{\"a\"}\n\th = 5\n\ti = f()\n)\n\nvar long = \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\n",
        );
        let multi = find(&scan, "Multi");
        assert_eq!(
            multi.signature,
            "func Multi(a int, b string) (n int, err error)"
        );
        assert_eq!(multi.type_expr.as_deref(), Some("(n int, err error)"));
        assert_eq!(
            multi.doc.as_deref(),
            Some("Multi spans lines.\n\nSecond paragraph.")
        );
        assert_eq!(find(&scan, "Block").doc.as_deref(), Some("Block doc."));
        assert_eq!(find(&scan, "NoDoc").doc, None);
        let types: Vec<Option<&str>> = ["c", "d", "e", "f", "g", "h", "i"]
            .iter()
            .map(|name| find(&scan, name).type_expr.as_deref())
            .collect();
        assert_eq!(
            types,
            vec![
                Some("*Client"),
                Some("Client"),
                Some("http.Client"),
                Some("*Client"),
                Some("[]string"),
                None,
                None
            ]
        );
        let long = &find(&scan, "long").signature;
        assert_eq!(long.chars().count(), SIGNATURE_MAX_CHARS + 1);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn columns_count_chars_not_bytes() {
        let scan =
            scan_go_source("package p\n\nvar é, b = 1, 2\n\ntype T struct {\n\tÄ, Ö int\n}\n");
        assert_eq!(find(&scan, "b").column, 8);
        assert_eq!(find(&scan, "Ö").column, 5);
    }

    #[test]
    fn malformed_input_yields_partial_results() {
        for source in [
            "",
            "package",
            "package p\nfunc",
            "package p\nfunc (",
            "package p\ntype T struct {",
            "package p\nvar s = \"unterminated\nfunc F() {}\n",
            "package p\n/* unterminated",
            "package p\nimport (\n\"fmt\"",
            "package p\n}}}))) func G() {}\nfunc H() {}\n",
            "package p\nconst ( A = iota; B",
            "\u{feff}package p\nfunc F[T any, ](x T) {}\n",
        ] {
            let _ = scan_go_source(source);
        }
        let scan = scan_go_source("package p\n}}}))) func G() {}\nfunc H() {}\n");
        assert!(names(&scan).contains(&"H"));
        let nested = format!(
            "package p\nvar x {}int\nfunc K() {{}}\n",
            "[]*".repeat(20_000)
        );
        assert!(names(&scan_go_source(&nested)).contains(&"K"));
    }

    #[test]
    fn matches_file_names_like_go_build() {
        let on = |name: &str, goos: &str, goarch: &str| matches_platform(name, None, goos, goarch);
        assert!(on("server.go", "darwin", "arm64"));
        assert!(on("linux.go", "darwin", "arm64"));
        assert!(on("x_darwin.go", "darwin", "arm64"));
        assert!(!on("x_linux.go", "darwin", "arm64"));
        assert!(on("x_arm64.go", "darwin", "arm64"));
        assert!(!on("x_amd64.go", "darwin", "arm64"));
        assert!(on("x_darwin_arm64_test.go", "darwin", "arm64"));
        assert!(!on("x_linux_arm64.go", "darwin", "arm64"));
        assert!(on("x_darwin.go", "ios", "arm64"));
        assert!(on("x_linux.go", "android", "arm64"));
        assert!(on("x_unix.go", "windows", "amd64"));
        assert!(on("zsyscall_darwin_arm64.s.go", "darwin", "arm64"));
    }

    #[test]
    fn evaluates_build_constraints() {
        let on = |expression: &str| matches_platform("x.go", Some(expression), "darwin", "arm64");
        assert!(on("darwin"));
        assert!(on("unix && arm64"));
        assert!(!on("linux || windows"));
        assert!(on("!windows"));
        assert!(on("(linux || darwin) && !386"));
        assert!(!on("ignore"));
        assert!(!on("purego"));
        assert!(on("!purego"));
        assert!(on("go1.21"));
        assert!(on("gc && cgo"));
        assert!(on("linux ||"));
        assert!(!matches_platform("x.go", Some("unix"), "windows", "amd64"));
    }
}
