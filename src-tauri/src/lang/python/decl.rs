//! Declaration scanner for one Python source file.
//!
//! Lume reads code without a language server, so Python navigation needs a
//! cheap, never-failing view of what a module declares: top-level functions,
//! classes and variables, class members (methods, properties, class
//! attributes, self.x assignments) and the module's imports. A small lexer
//! keeps byte offsets while skipping comments and every string form, groups
//! tokens into logical lines (backslash continuations, open brackets) and
//! records indentation; the parser then tracks blocks by indentation alone.
//! Function bodies only contribute self.x assignments of methods, so locals
//! are never reported. Half-edited code degrades to fewer results; nothing
//! here panics on any input.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// What a declaration is, as reported to the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PyDeclKind {
    Function,
    Class,
    Method,
    Variable,
    Attribute,
    Property,
}

impl PyDeclKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PyDeclKind::Function => "function",
            PyDeclKind::Class => "class",
            PyDeclKind::Method => "method",
            PyDeclKind::Variable => "variable",
            PyDeclKind::Attribute => "attribute",
            PyDeclKind::Property => "property",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PyDecl {
    pub name: String,
    pub kind: PyDeclKind,
    /// 1-based line and column (in chars) of the name.
    pub line: u32,
    pub column: u32,
    /// Enclosing class for members and nested classes.
    pub owner: Option<String>,
    pub signature: String,
    pub type_expr: Option<String>,
    pub doc: Option<String>,
    pub decorators: Vec<String>,
    pub bases: Vec<String>,
    /// Dotted right-hand side of a plain alias (X = sub.X), which navigation
    /// follows like a re-export.
    pub value_ref: Option<String>,
    /// Type parameters of a generic class: Generic[T], Protocol[T] or the
    /// PEP 695 `class Box[T]` form.
    pub type_params: Vec<String>,
    /// Right-hand side of a plain assignment, used to infer the value of
    /// variables and attributes whose annotation is missing or too loose.
    pub init_expr: Option<String>,
    /// The trimmed source line of the name.
    pub preview: String,
}

/// One binding created by an import statement at module level.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PyImport {
    /// import a.b.c binds "a" to module a; import a.b as c binds c to a.b.
    Module {
        module: String,
        alias: Option<String>,
        line: u32,
    },
    /// from .x import y as z; level counts the leading dots.
    From {
        module: String,
        level: u32,
        name: String,
        alias: Option<String>,
        line: u32,
    },
    /// from x import *
    Star {
        module: String,
        level: u32,
        line: u32,
    },
}

impl PyImport {
    /// The name this import binds in the importing module (None for *).
    pub fn bound_name(&self) -> Option<&str> {
        match self {
            PyImport::Module { module, alias, .. } => Some(match alias {
                Some(alias) => alias.as_str(),
                None => module.split('.').next().unwrap_or(module),
            }),
            PyImport::From { name, alias, .. } => Some(alias.as_deref().unwrap_or(name)),
            PyImport::Star { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PyFileScan {
    pub decls: Vec<PyDecl>,
    pub imports: Vec<PyImport>,
    /// String items of __all__ when the module defines it.
    pub all: Option<Vec<String>>,
    pub module_doc: Option<String>,
}

/// Scans one Python source in roughly linear time.
pub fn scan_py_source(src: &str) -> PyFileScan {
    let lexed = lex(src);
    let mut parser = Parser::new(src, &lexed);
    for line in &lexed.lines {
        parser.logical_line(line);
    }
    parser.finish()
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokKind {
    Name,
    Number,
    Str,
    Op,
}

#[derive(Debug, Clone, Copy)]
struct Tok {
    kind: TokKind,
    start: usize,
    end: usize,
    /// 1-based line of the first byte.
    line: u32,
}

struct LogicalLine {
    /// Indentation width of the first physical line (tabs to multiples of 8).
    indent: u32,
    toks: Vec<Tok>,
}

struct Lexed {
    lines: Vec<LogicalLine>,
    /// Comment span per 1-based line.
    comments: HashMap<u32, (usize, usize)>,
    /// Byte offset of each line start; index 0 is line 1.
    line_starts: Vec<usize>,
}

const OPERATORS: &[&str] = &[
    "**=", "//=", ">>=", "<<=", "...", "->", "==", "!=", "<=", ">=", ":=", "+=", "-=", "*=", "/=",
    "%=", "&=", "|=", "^=", "@=", "**", "//", "<<", ">>",
];

/// Inner f-string nesting followed before the rest of a replacement field is
/// treated as plain text.
const MAX_FSTRING_NESTING: u32 = 4;

fn lex(src: &str) -> Lexed {
    let bytes = src.as_bytes();
    let mut lines = Vec::new();
    let mut comments = HashMap::new();
    let mut line_starts = vec![0];
    let mut toks: Vec<Tok> = Vec::new();
    let mut indent = 0u32;
    let mut depth = 0u32;
    let mut line = 1u32;
    let mut at_line_start = true;
    let mut pos = 0;
    while pos < bytes.len() {
        if at_line_start {
            at_line_start = false;
            let mut width = 0u32;
            let mut p = pos;
            while p < bytes.len() {
                match bytes[p] {
                    b' ' => width += 1,
                    b'\t' => width = (width / 8 + 1) * 8,
                    b'\x0c' => width = 0,
                    _ => break,
                }
                p += 1;
            }
            // An unclosed bracket would otherwise swallow the rest of a
            // half-edited file; a new top-level def or class ends it.
            if depth > 0 && width == 0 && starts_block_keyword(&bytes[p..]) {
                depth = 0;
                if !toks.is_empty() {
                    lines.push(LogicalLine {
                        indent,
                        toks: std::mem::take(&mut toks),
                    });
                }
            }
            if toks.is_empty() {
                indent = width;
            }
            pos = p;
            continue;
        }
        match bytes[pos] {
            b'\n' => {
                line += 1;
                pos += 1;
                line_starts.push(pos);
                at_line_start = true;
                if depth == 0 && !toks.is_empty() {
                    lines.push(LogicalLine {
                        indent,
                        toks: std::mem::take(&mut toks),
                    });
                }
            }
            b' ' | b'\t' | b'\r' | b'\x0c' => pos += 1,
            b'#' => {
                let end = find_byte(bytes, pos, b'\n').unwrap_or(bytes.len());
                comments.insert(line, (pos, end));
                pos = end;
            }
            b'\\' => {
                // Explicit line joining: the next physical line continues
                // this logical line and its indentation is irrelevant.
                pos += 1;
                if bytes.get(pos) == Some(&b'\r') {
                    pos += 1;
                }
                if bytes.get(pos) == Some(&b'\n') {
                    pos += 1;
                    line += 1;
                    line_starts.push(pos);
                }
            }
            _ => {
                let (kind, end) = scan_token(bytes, pos);
                let end = end.clamp(pos + 1, bytes.len());
                let start_line = line;
                for (offset, &byte) in bytes[pos..end].iter().enumerate() {
                    if byte == b'\n' {
                        line += 1;
                        line_starts.push(pos + offset + 1);
                    }
                }
                if kind == TokKind::Op {
                    match bytes[pos] {
                        b'(' | b'[' | b'{' => depth += 1,
                        b')' | b']' | b'}' => depth = depth.saturating_sub(1),
                        _ => {}
                    }
                }
                toks.push(Tok {
                    kind,
                    start: pos,
                    end,
                    line: start_line,
                });
                pos = end;
            }
        }
    }
    if !toks.is_empty() {
        lines.push(LogicalLine { indent, toks });
    }
    Lexed {
        lines,
        comments,
        line_starts,
    }
}

fn starts_block_keyword(rest: &[u8]) -> bool {
    ["def ", "class ", "async def ", "@"]
        .iter()
        .any(|keyword| rest.starts_with(keyword.as_bytes()))
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 0x80
}

fn find_byte(bytes: &[u8], from: usize, needle: u8) -> Option<usize> {
    bytes
        .get(from..)?
        .iter()
        .position(|&byte| byte == needle)
        .map(|offset| from + offset)
}

/// One token starting at pos (not whitespace, a comment or a backslash).
fn scan_token(bytes: &[u8], pos: usize) -> (TokKind, usize) {
    let first = bytes[pos];
    if is_ident_byte(first) && !first.is_ascii_digit() {
        let mut end = pos + 1;
        while end < bytes.len() && is_ident_byte(bytes[end]) {
            end += 1;
        }
        if matches!(bytes.get(end), Some(b'"') | Some(b'\'')) {
            if let Some(fstring) = string_prefix(&bytes[pos..end]) {
                return (TokKind::Str, scan_string(bytes, end, fstring, 0));
            }
        }
        return (TokKind::Name, end);
    }
    if first.is_ascii_digit()
        || (first == b'.' && bytes.get(pos + 1).is_some_and(u8::is_ascii_digit))
    {
        let hex = bytes[pos..].starts_with(b"0x") || bytes[pos..].starts_with(b"0X");
        let mut end = pos + 1;
        while end < bytes.len() {
            let byte = bytes[end];
            let exponent_sign =
                matches!(byte, b'+' | b'-') && !hex && matches!(bytes[end - 1], b'e' | b'E');
            if !(byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'.' || exponent_sign) {
                break;
            }
            end += 1;
        }
        return (TokKind::Number, end);
    }
    if first == b'"' || first == b'\'' {
        return (TokKind::Str, scan_string(bytes, pos, false, 0));
    }
    for op in OPERATORS {
        if bytes[pos..].starts_with(op.as_bytes()) {
            return (TokKind::Op, pos + op.len());
        }
    }
    (TokKind::Op, pos + 1)
}

/// Some(is_fstring) when the identifier is a valid string prefix
/// (r, u, b, f, t and the two-letter raw combinations, any case).
fn string_prefix(prefix: &[u8]) -> Option<bool> {
    let lower: Vec<u8> = prefix.iter().map(u8::to_ascii_lowercase).collect();
    let valid = matches!(
        lower.as_slice(),
        b"r" | b"u" | b"b" | b"f" | b"t" | b"br" | b"rb" | b"fr" | b"rf" | b"tr" | b"rt"
    );
    valid.then(|| lower.contains(&b'f') || lower.contains(&b't'))
}

/// End of the string literal whose opening quote is at pos. A single-quoted
/// string also ends at an unescaped line break, like the tokenizer's error
/// recovery, so one broken literal cannot hide the rest of the file.
fn scan_string(bytes: &[u8], pos: usize, fstring: bool, nesting: u32) -> usize {
    let quote = bytes[pos];
    let triple = bytes.get(pos + 1) == Some(&quote) && bytes.get(pos + 2) == Some(&quote);
    let mut index = pos + if triple { 3 } else { 1 };
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'\\' {
            index += 2;
            continue;
        }
        if byte == quote {
            if !triple {
                return index + 1;
            }
            if bytes.get(index + 1) == Some(&quote) && bytes.get(index + 2) == Some(&quote) {
                return index + 3;
            }
        } else if byte == b'\n' && !triple {
            return index;
        } else if fstring && byte == b'{' {
            if bytes.get(index + 1) == Some(&b'{') {
                index += 2;
                continue;
            }
            index = scan_replacement_field(bytes, index + 1, triple, nesting);
            continue;
        }
        index += 1;
    }
    bytes.len()
}

/// End of an f-string replacement field starting after its "{". Quotes in
/// the expression start nested strings (Python 3.12 allows reusing the outer
/// quote); after a top-level ":" the format spec is plain text again, with
/// nested fields.
fn scan_replacement_field(bytes: &[u8], from: usize, triple: bool, nesting: u32) -> usize {
    let mut depth = 0u32;
    let mut in_spec = false;
    let mut index = from;
    while index < bytes.len() {
        let byte = bytes[index];
        match byte {
            b'\n' if !triple => return index,
            b'\'' | b'"' if !in_spec && nesting < MAX_FSTRING_NESTING => {
                let fstring = index > 0 && matches!(bytes[index - 1], b'f' | b'F' | b't' | b'T');
                index = scan_string(bytes, index, fstring, nesting + 1);
                continue;
            }
            b'{' if in_spec && nesting < MAX_FSTRING_NESTING => {
                index = scan_replacement_field(bytes, index + 1, triple, nesting + 1);
                continue;
            }
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' => depth = depth.saturating_sub(1),
            b'}' => {
                if depth == 0 {
                    return index + 1;
                }
                depth -= 1;
            }
            b':' if depth == 0 && bytes.get(index + 1) != Some(&b'=') => in_spec = true,
            _ => {}
        }
        index += 1;
    }
    bytes.len()
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

const SIGNATURE_MAX_CHARS: usize = 240;
const PREVIEW_MAX_CHARS: usize = 180;
/// Docstrings longer than this are cut; hover cards never show more.
const DOC_MAX_CHARS: usize = 8000;

const KEYWORDS: &[&str] = &[
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import",
    "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while",
    "with", "yield",
];

fn depth_delta(text: &str) -> i32 {
    match text {
        "(" | "[" | "{" => 1,
        ")" | "]" | "}" => -1,
        _ => 0,
    }
}

/// Splits at sep tokens outside brackets.
fn split_top<'t>(src: &str, toks: &'t [Tok], sep: &str) -> Vec<&'t [Tok]> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut start = 0;
    for (index, tok) in toks.iter().enumerate() {
        let text = &src[tok.start..tok.end];
        depth += depth_delta(text);
        if depth == 0 && tok.kind == TokKind::Op && text == sep {
            parts.push(&toks[start..index]);
            start = index + 1;
        }
    }
    parts.push(&toks[start..]);
    parts
}

/// Index of the first sep token outside brackets.
fn find_top(src: &str, toks: &[Tok], sep: &str) -> Option<usize> {
    let mut depth = 0i32;
    for (index, tok) in toks.iter().enumerate() {
        let text = &src[tok.start..tok.end];
        if depth == 0 && tok.kind == TokKind::Op && text == sep {
            return Some(index);
        }
        depth += depth_delta(text);
    }
    None
}

/// Index of the bracket closing the one at open.
fn matching_close(src: &str, toks: &[Tok], open: usize) -> Option<usize> {
    let mut depth = 0i32;
    for (index, tok) in toks.iter().enumerate().skip(open) {
        depth += depth_delta(&src[tok.start..tok.end]);
        if depth == 0 {
            return Some(index);
        }
    }
    None
}

/// Source text of tokens on one line: any gap (spaces, line breaks,
/// comments) becomes one space, except inside brackets and before commas;
/// a trailing comma before a closing bracket on the next line is dropped.
fn join_tokens(src: &str, toks: &[Tok]) -> String {
    let mut out = String::new();
    let mut previous: Option<&str> = None;
    for (index, tok) in toks.iter().enumerate() {
        let text = &src[tok.start..tok.end];
        if text == "," {
            if let Some(next) = toks.get(index + 1) {
                let next_text = &src[next.start..next.end];
                if next.line > tok.line && matches!(next_text, ")" | "]" | "}") {
                    continue;
                }
            }
        }
        if let (Some(prev), Some(prev_tok)) = (previous, index.checked_sub(1).map(|i| toks[i])) {
            let gap = tok.start > prev_tok.end;
            let opener = matches!(prev, "(" | "[" | "{");
            let closer = matches!(text, ")" | "]" | "}" | "," | ":");
            let spaced = if gap {
                !opener && !(closer && tok.kind == TokKind::Op)
            } else {
                prev == ","
            };
            if spaced {
                out.push(' ');
            }
        }
        out.push_str(text);
        previous = Some(text);
        // A huge literal (data tables) would be clipped anyway.
        if out.len() > SIGNATURE_MAX_CHARS * 4 {
            break;
        }
    }
    clip(out, SIGNATURE_MAX_CHARS)
}

/// One line, clipped to max chars plus an ellipsis.
fn clip(text: String, max: usize) -> String {
    let text = if text.contains(['\n', '\r']) {
        text.replace("\r\n", " ").replace(['\r', '\n'], " ")
    } else {
        text
    };
    if text.chars().count() <= max {
        return text;
    }
    let mut clipped: String = text.chars().take(max).collect();
    clipped.push('…');
    clipped
}

fn is_name(src: &str, tok: &Tok) -> bool {
    tok.kind == TokKind::Name && !KEYWORDS.contains(&&src[tok.start..tok.end])
}

/// A dotted name (a or a.b.c) spanning all tokens.
fn dotted(src: &str, toks: &[Tok]) -> Option<String> {
    if toks.is_empty() || toks.len() % 2 == 0 {
        return None;
    }
    let mut out = String::new();
    for (index, tok) in toks.iter().enumerate() {
        let text = &src[tok.start..tok.end];
        let ok = if index % 2 == 0 {
            is_name(src, tok)
        } else {
            text == "."
        };
        if !ok {
            return None;
        }
        out.push_str(text);
    }
    Some(out)
}

/// Value of one string literal token: prefix and quotes removed, simple
/// escapes decoded unless the literal is raw.
fn string_value(src: &str, tok: &Tok) -> String {
    let text = &src[tok.start..tok.end];
    let Some(quote_at) = text.find(['"', '\'']) else {
        return String::new();
    };
    let raw = text[..quote_at].contains(['r', 'R']);
    let body = &text[quote_at..];
    let quote = &body[..1];
    let triple = body.len() >= 6 && body.starts_with(&quote.repeat(3));
    let width = if triple { 3 } else { 1 };
    let mut inner = &body[width.min(body.len())..];
    if inner.ends_with(&quote.repeat(width)) && body.len() >= 2 * width {
        inner = &inner[..inner.len() - width];
    }
    if raw {
        inner.to_string()
    } else {
        unescape(inner)
    }
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('\n') => {}
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('\\') => out.push('\\'),
            Some('\'') => out.push('\''),
            Some('"') => out.push('"'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// inspect.cleandoc: tabs expanded, the first line's leading blanks and the
/// common indentation of the other lines removed, blank edge lines dropped.
pub fn cleandoc(text: &str) -> Option<String> {
    let expanded = text.replace('\t', "        ");
    let lines: Vec<&str> = expanded.lines().collect();
    let margin = lines
        .iter()
        .skip(1)
        .filter(|line| !line.trim().is_empty())
        .map(|line| line.len() - line.trim_start_matches(' ').len())
        .min()
        .unwrap_or(0);
    let mut cleaned: Vec<&str> = Vec::with_capacity(lines.len());
    for (index, line) in lines.iter().enumerate() {
        let line = if index == 0 {
            line.trim_start()
        } else if line.trim().is_empty() {
            ""
        } else {
            &line[margin.min(line.len() - line.trim_start_matches(' ').len())..]
        };
        cleaned.push(line.trim_end());
    }
    while cleaned.first().is_some_and(|line| line.is_empty()) {
        cleaned.remove(0);
    }
    while cleaned.last().is_some_and(|line| line.is_empty()) {
        cleaned.pop();
    }
    if cleaned.is_empty() {
        return None;
    }
    let doc = cleaned.join("\n");
    if doc.chars().count() <= DOC_MAX_CHARS {
        return Some(doc);
    }
    let mut clipped: String = doc.chars().take(DOC_MAX_CHARS).collect();
    clipped.push('…');
    Some(clipped)
}

/// Docstring of a line made only of string literals (implicitly
/// concatenated); bytes literals are not docstrings.
fn docstring(src: &str, toks: &[Tok]) -> Option<String> {
    if toks.is_empty() || toks.iter().any(|tok| tok.kind != TokKind::Str) {
        return None;
    }
    let first = &src[toks[0].start..toks[0].end];
    let prefix = &first[..first.find(['"', '\'']).unwrap_or(0)];
    if prefix.contains(['b', 'B']) {
        return None;
    }
    let text: String = toks.iter().map(|tok| string_value(src, tok)).collect();
    cleandoc(&text)
}

fn all_strings(toks: &[Tok]) -> bool {
    !toks.is_empty() && toks.iter().all(|tok| tok.kind == TokKind::Str)
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/// The method whose body is being read: its self.x assignments become
/// attributes of the class.
struct MethodCtx {
    class_id: usize,
    class_name: String,
    self_name: Option<String>,
    is_init: bool,
    /// Parameter annotations, so self.client = client takes client's type.
    params: HashMap<String, String>,
}

#[derive(Clone)]
enum Ctx {
    Module,
    /// id is the index of the class declaration.
    Class {
        id: usize,
        name: Rc<str>,
    },
    Function {
        method: Option<Rc<MethodCtx>>,
    },
}

struct Frame {
    indent: u32,
    ctx: Ctx,
}

/// (object, name, type, alias, init) of one assignment target; object is the
/// self of a self.x target.
type AssignTarget = (Option<Tok>, Tok, Option<String>, Option<String>, Option<String>);

struct SelfAttr {
    decl: PyDecl,
    class_id: usize,
    from_init: bool,
}

/// Compound statements whose block keeps the surrounding context
/// (imports under if TYPE_CHECKING, assignments in try/except, ...).
const BLOCK_KEYWORDS: &[&str] = &[
    "if", "elif", "else", "for", "while", "try", "except", "finally", "with",
];

struct Parser<'a> {
    src: &'a str,
    lexed: &'a Lexed,
    stack: Vec<Frame>,
    scan: PyFileScan,
    decorators: Vec<String>,
    /// Declaration (or None for the module) waiting for a docstring in the
    /// first line of its body, with the header's indentation.
    pending_doc: Option<(Option<usize>, u32)>,
    /// Assignments of the previous line, which a string literal on the next
    /// line documents.
    attr_doc: (Vec<usize>, u32),
    self_attrs: Vec<SelfAttr>,
    /// Names declared directly in each class body (by class id).
    class_members: HashSet<(usize, String)>,
}

impl<'a> Parser<'a> {
    fn new(src: &'a str, lexed: &'a Lexed) -> Self {
        Parser {
            src,
            lexed,
            stack: Vec::new(),
            scan: PyFileScan::default(),
            decorators: Vec::new(),
            pending_doc: Some((None, 0)),
            attr_doc: (Vec::new(), 0),
            self_attrs: Vec::new(),
            class_members: HashSet::new(),
        }
    }

    fn text(&self, tok: &Tok) -> &'a str {
        &self.src[tok.start..tok.end]
    }

    fn is(&self, toks: &[Tok], index: usize, text: &str) -> bool {
        toks.get(index).is_some_and(|tok| self.text(tok) == text)
    }

    fn logical_line(&mut self, line: &LogicalLine) {
        let toks = line.toks.as_slice();
        while self
            .stack
            .last()
            .is_some_and(|frame| frame.indent >= line.indent)
        {
            self.stack.pop();
        }
        let attr_doc = std::mem::take(&mut self.attr_doc);
        if let Some((target, header_indent)) = self.pending_doc.take() {
            let in_body = target.is_none() || line.indent > header_indent;
            if in_body && all_strings(toks) {
                let doc = docstring(self.src, toks);
                match target {
                    Some(index) => self.scan.decls[index].doc = doc,
                    None => self.scan.module_doc = doc,
                }
                return;
            }
        }
        if !attr_doc.0.is_empty() && attr_doc.1 == line.indent && all_strings(toks) {
            let doc = docstring(self.src, toks);
            for index in attr_doc.0 {
                if self.scan.decls[index].doc.is_none() {
                    self.scan.decls[index].doc = doc.clone();
                }
            }
            return;
        }
        let ctx = self
            .stack
            .last()
            .map(|frame| frame.ctx.clone())
            .unwrap_or(Ctx::Module);
        let first = self.text(&toks[0]);
        if first == "@" {
            let end = toks
                .iter()
                .position(|tok| self.text(tok) == "(")
                .unwrap_or(toks.len());
            let name = dotted(self.src, &toks[1..end.max(1)]).unwrap_or_default();
            self.decorators.push(name);
            return;
        }
        if first == "def" || (first == "async" && self.is(toks, 1, "def")) {
            self.function(&ctx, toks, line.indent);
            return;
        }
        if first == "class" {
            self.class(&ctx, toks, line.indent);
            return;
        }
        self.decorators.clear();
        if self.is_block_header(toks) {
            self.stack.push(Frame {
                indent: line.indent,
                ctx,
            });
            return;
        }
        let mut documented = Vec::new();
        for statement in split_top(self.src, toks, ";") {
            if !statement.is_empty() {
                self.statement(&ctx, statement, &mut documented);
            }
        }
        if !documented.is_empty() {
            self.attr_doc = (documented, line.indent);
        }
    }

    fn is_block_header(&self, toks: &[Tok]) -> bool {
        let first = self.text(&toks[0]);
        let ends_with_colon = find_top(self.src, toks, ":").is_some();
        if BLOCK_KEYWORDS.contains(&first) {
            return true;
        }
        if first == "async" && (self.is(toks, 1, "for") || self.is(toks, 1, "with")) {
            return true;
        }
        // match and case are soft keywords: match = 3 and match: int are
        // declarations, match.group(1) is an expression.
        (first == "match" || first == "case")
            && toks.len() > 1
            && ends_with_colon
            && !self.is(toks, 1, ":")
            && !self.is(toks, 1, ".")
            && find_top(self.src, toks, "=").is_none()
    }

    fn decl(
        &self,
        name_tok: &Tok,
        kind: PyDeclKind,
        owner: Option<String>,
        signature: String,
    ) -> PyDecl {
        let line_start = self
            .lexed
            .line_starts
            .get(name_tok.line as usize - 1)
            .copied()
            .unwrap_or(0)
            .min(name_tok.start);
        let line_end = self.src[name_tok.start..]
            .find('\n')
            .map_or(self.src.len(), |offset| name_tok.start + offset);
        PyDecl {
            name: self.text(name_tok).to_string(),
            kind,
            line: name_tok.line,
            column: self.src[line_start..name_tok.start].chars().count() as u32 + 1,
            owner,
            signature,
            type_expr: None,
            doc: None,
            decorators: Vec::new(),
            bases: Vec::new(),
            value_ref: None,
            type_params: Vec::new(),
            init_expr: None,
            preview: clip(
                self.src[line_start..line_end].trim().to_string(),
                PREVIEW_MAX_CHARS,
            ),
        }
    }

    /// def / async def header: report it in a module or class body, then
    /// open a function block whose locals stay hidden.
    fn function(&mut self, ctx: &Ctx, toks: &[Tok], indent: u32) {
        let decorators = std::mem::take(&mut self.decorators);
        let def_at = if self.text(&toks[0]) == "async" { 1 } else { 0 };
        let mut method = None;
        let name_tok = toks
            .get(def_at + 1)
            .filter(|tok| is_name(self.src, tok))
            .copied();
        let colon = find_top(self.src, toks, ":");
        let mut index = None;
        if let Some(name_tok) = name_tok {
            let header = &toks[..colon.unwrap_or(toks.len())];
            let open = def_at + 2;
            let close = self
                .is(toks, open, "(")
                .then(|| matching_close(self.src, header, open))
                .flatten();
            let params = close.map_or(&header[0..0], |close| &header[open + 1..close]);
            let returns = header
                .iter()
                .position(|tok| self.text(tok) == "->")
                .map(|arrow| join_tokens(self.src, &header[arrow + 1..]))
                .filter(|text| !text.is_empty());
            let last = |name: &String| name.rsplit('.').next().unwrap_or(name).to_string();
            let owner = match ctx {
                Ctx::Module => Some(None),
                Ctx::Class { name, .. } => Some(Some(name.to_string())),
                Ctx::Function { .. } => None,
            };
            if let Some(owner) = owner {
                let accessor = decorators.iter().any(|name| {
                    name.ends_with(".setter")
                        || name.ends_with(".deleter")
                        || name.ends_with(".getter")
                });
                let property = decorators.iter().any(|name| {
                    matches!(
                        last(name).as_str(),
                        "property" | "cached_property" | "abstractproperty"
                    )
                });
                let kind = match (&owner, property) {
                    (None, _) => PyDeclKind::Function,
                    (Some(_), true) => PyDeclKind::Property,
                    (Some(_), false) => PyDeclKind::Method,
                };
                if let Ctx::Class { id, name } = ctx {
                    let param_list = self.params(params);
                    let static_method = decorators.iter().any(|name| last(name) == "staticmethod");
                    method = Some(Rc::new(MethodCtx {
                        class_id: *id,
                        class_name: name.to_string(),
                        self_name: if static_method {
                            None
                        } else {
                            param_list.first().map(|(name, _)| name.clone())
                        },
                        is_init: self.text(&name_tok) == "__init__",
                        params: param_list
                            .into_iter()
                            .filter_map(|(name, ty)| Some((name, ty?)))
                            .collect(),
                    }));
                }
                // A property's setter and deleter repeat its name; the
                // getter is the declaration.
                if !accessor {
                    let mut decl = self.decl(&name_tok, kind, owner, join_tokens(self.src, header));
                    decl.type_expr = returns;
                    decl.decorators = decorators;
                    if let Ctx::Class { id, .. } = ctx {
                        self.class_members.insert((*id, decl.name.clone()));
                    }
                    self.scan.decls.push(decl);
                    index = Some(self.scan.decls.len() - 1);
                }
            }
        }
        self.open_body(index, colon, toks, indent, Ctx::Function { method });
    }

    /// Pushes the block of a def or class and wires its docstring: inline
    /// after the colon, or the first line of the indented body.
    fn open_body(
        &mut self,
        index: Option<usize>,
        colon: Option<usize>,
        toks: &[Tok],
        indent: u32,
        ctx: Ctx,
    ) {
        self.stack.push(Frame { indent, ctx });
        let Some(index) = index else { return };
        let inline = colon.map_or(&toks[0..0], |colon| &toks[colon + 1..]);
        if inline.is_empty() {
            self.pending_doc = Some((Some(index), indent));
        } else if let Some(statement) = split_top(self.src, inline, ";").first() {
            if all_strings(statement) {
                self.scan.decls[index].doc = docstring(self.src, statement);
            }
        }
    }

    /// Parameter names with their annotations ("*", "/" markers skipped).
    fn params(&self, toks: &[Tok]) -> Vec<(String, Option<String>)> {
        let mut out = Vec::new();
        for part in split_top(self.src, toks, ",") {
            let part = match part.first().map(|tok| self.text(tok)) {
                Some("*") | Some("**") => &part[1..],
                _ => part,
            };
            let Some(name) = part.first().filter(|tok| is_name(self.src, tok)) else {
                continue;
            };
            let annotation = self.is(part, 1, ":").then(|| {
                let end = find_top(self.src, part, "=").unwrap_or(part.len()).max(2);
                join_tokens(self.src, &part[2..end])
            });
            out.push((
                self.text(name).to_string(),
                annotation.filter(|text| !text.is_empty()),
            ));
        }
        out
    }

    fn class(&mut self, ctx: &Ctx, toks: &[Tok], indent: u32) {
        let decorators = std::mem::take(&mut self.decorators);
        let colon = find_top(self.src, toks, ":");
        let name_tok = toks.get(1).filter(|tok| is_name(self.src, tok)).copied();
        let owner = match ctx {
            Ctx::Module => Some(None),
            Ctx::Class { name, .. } => Some(Some(name.to_string())),
            Ctx::Function { .. } => None,
        };
        let (Some(name_tok), Some(owner)) = (name_tok, owner) else {
            // Classes inside functions are locals.
            self.stack.push(Frame {
                indent,
                ctx: Ctx::Function { method: None },
            });
            return;
        };
        let header = &toks[..colon.unwrap_or(toks.len())];
        let mut type_params = Vec::new();
        let mut open_at = 2usize;
        if self.is(header, 2, "[") {
            if let Some(close) = matching_close(self.src, header, 2) {
                for part in split_top(self.src, &header[3..close], ",") {
                    if let Some(name) = part.iter().find(|tok| is_name(self.src, tok)) {
                        type_params.push(self.text(name).to_string());
                    }
                }
                open_at = close + 1;
            }
        }
        let mut bases = Vec::new();
        if self.is(header, open_at, "(") {
            if let Some(close) = matching_close(self.src, header, open_at) {
                for part in split_top(self.src, &header[open_at + 1..close], ",") {
                    // metaclass=M and other keywords are not bases.
                    if part.is_empty() || find_top(self.src, part, "=").is_some() {
                        continue;
                    }
                    if matches!(self.text(&part[0]), "*" | "**") {
                        continue;
                    }
                    bases.push(join_tokens(self.src, part));
                }
            }
        }
        if let Ctx::Class { id, .. } = ctx {
            self.class_members
                .insert((*id, self.text(&name_tok).to_string()));
        }
        let mut decl = self.decl(
            &name_tok,
            PyDeclKind::Class,
            owner,
            join_tokens(self.src, header),
        );
        decl.decorators = decorators;
        decl.bases = bases;
        decl.type_params = type_params;
        for base in &decl.bases {
            generic_params(base, &mut decl.type_params);
        }
        let name: Rc<str> = Rc::from(decl.name.as_str());
        self.scan.decls.push(decl);
        let id = self.scan.decls.len() - 1;
        self.open_body(Some(id), colon, toks, indent, Ctx::Class { id, name });
    }

    /// One simple statement: imports at module level, assignments in module
    /// and class bodies, self.x assignments in methods.
    fn statement(&mut self, ctx: &Ctx, st: &[Tok], documented: &mut Vec<usize>) {
        let first = self.text(&st[0]);
        match ctx {
            Ctx::Module if first == "import" || first == "from" => self.import(st),
            Ctx::Module | Ctx::Class { .. } => {
                if ctx_is_module(ctx) && first == "__all__" && self.is(st, 1, "+=") {
                    let items = self.string_items(&st[2..]);
                    self.scan.all.get_or_insert_with(Vec::new).extend(items);
                    return;
                }
                let owner = match ctx {
                    Ctx::Class { name, .. } => Some(name.to_string()),
                    _ => None,
                };
                let kind = if owner.is_some() {
                    PyDeclKind::Attribute
                } else {
                    PyDeclKind::Variable
                };
                for (obj, name_tok, type_expr, value_ref, init_expr) in self.assignment(st) {
                    if obj.is_some() {
                        continue;
                    }
                    let mut decl =
                        self.decl(&name_tok, kind, owner.clone(), join_tokens(self.src, st));
                    decl.type_expr = type_expr;
                    decl.value_ref = value_ref;
                    decl.init_expr = init_expr;
                    decl.doc = self.trailing_comment(st);
                    if let Ctx::Class { id, .. } = ctx {
                        self.class_members.insert((*id, decl.name.clone()));
                    }
                    if owner.is_none() && decl.name == "__all__" {
                        if let Some(eq) = find_top(self.src, st, "=") {
                            self.scan.all = Some(self.string_items(&st[eq + 1..]));
                        }
                    }
                    self.scan.decls.push(decl);
                    documented.push(self.scan.decls.len() - 1);
                }
            }
            Ctx::Function {
                method: Some(method),
            } => {
                let Some(self_name) = method.self_name.as_deref() else {
                    return;
                };
                for (obj, name_tok, type_expr, _, init_expr) in self.assignment(st) {
                    if obj.map(|obj| self.text(&obj)) != Some(self_name) {
                        continue;
                    }
                    let mut decl = self.decl(
                        &name_tok,
                        PyDeclKind::Attribute,
                        Some(method.class_name.clone()),
                        join_tokens(self.src, st),
                    );
                    decl.type_expr = type_expr.or_else(|| {
                        let eq = find_top(self.src, st, "=")?;
                        let value = st.get(eq + 1..).filter(|value| value.len() == 1)?;
                        method.params.get(self.text(&value[0])).cloned()
                    });
                    decl.init_expr = init_expr;
                    decl.doc = self.trailing_comment(st);
                    self.self_attrs.push(SelfAttr {
                        decl,
                        class_id: method.class_id,
                        from_init: method.is_init,
                    });
                }
            }
            Ctx::Function { method: None } => {}
        }
    }

    /// Assignment targets of one statement as (object, name, type, alias, init):
    /// object is Some(self) for self.x targets, type comes from the
    /// annotation or an obvious constructor call, alias is a dotted
    /// right-hand side (X = sub.X). Augmented assignments declare nothing.
    fn assignment(&self, st: &[Tok]) -> Vec<AssignTarget> {
        let src = self.src;
        if self.text(&st[0]) == "type"
            && st.get(1).is_some_and(|tok| is_name(src, tok))
            && (self.is(st, 2, "=") || self.is(st, 2, "["))
        {
            let init = find_top(src, st, "=")
                .map(|eq| join_tokens(src, &st[eq + 1..]))
                .filter(|text| !text.is_empty())
                .map(|text| clip(text, 200));
            return vec![(None, st[1], None, None, init)];
        }
        let leading_ok = match st[0].kind {
            TokKind::Name => is_name(src, &st[0]),
            TokKind::Op => matches!(self.text(&st[0]), "(" | "[" | "*"),
            _ => false,
        };
        if !leading_ok {
            return Vec::new();
        }
        let eq = find_top(src, st, "=");
        if let Some(colon) =
            find_top(src, st, ":").filter(|colon| eq.map_or(true, |eq| *colon < eq))
        {
            let target = match colon {
                1 if is_name(src, &st[0]) => (None, st[0]),
                3 if self.is(st, 1, ".") && is_name(src, &st[0]) && is_name(src, &st[2]) => {
                    (Some(st[0]), st[2])
                }
                _ => return Vec::new(),
            };
            let annotation =
                join_tokens(src, &st[colon + 1..eq.unwrap_or(st.len()).max(colon + 1)]);
            let annotation = (!annotation.is_empty()).then_some(annotation);
            let init = eq
                .map(|eq| join_tokens(src, &st[eq + 1..]))
                .filter(|text| !text.is_empty())
                .map(|text| clip(text, 200));
            return vec![(target.0, target.1, annotation, None, init)];
        }
        // Every top-level "=" before a lambda separates chained targets.
        let mut eqs = Vec::new();
        let mut depth = 0i32;
        for (index, tok) in st.iter().enumerate() {
            let text = self.text(tok);
            if depth == 0 && text == "lambda" {
                break;
            }
            if depth == 0 && tok.kind == TokKind::Op && text == "=" {
                eqs.push(index);
            }
            depth += depth_delta(text);
        }
        let Some(&last_eq) = eqs.last() else {
            return Vec::new();
        };
        let value = &st[last_eq + 1..];
        let mut targets = Vec::new();
        let mut start = 0;
        for eq in eqs {
            self.collect_targets(&st[start..eq], 0, &mut targets);
            start = eq + 1;
        }
        if targets.len() != 1 {
            let init = join_tokens(src, value);
            let init = (!init.is_empty()).then(|| clip(init, 200));
            return targets
                .into_iter()
                .map(|(obj, name)| (obj, name, None, None, init.clone()))
                .collect();
        }
        let (obj, name) = targets[0];
        let init = join_tokens(src, value);
        let init = (!init.is_empty()).then(|| clip(init, 200));
        vec![(obj, name, self.constructor(value), dotted(src, value), init)]
    }

    fn collect_targets(&self, seg: &[Tok], depth: u32, out: &mut Vec<(Option<Tok>, Tok)>) {
        for element in split_top(self.src, seg, ",") {
            let element = if self.is(element, 0, "*") {
                &element[1..]
            } else {
                element
            };
            match element.len() {
                0 => {}
                1 if is_name(self.src, &element[0]) => out.push((None, element[0])),
                3 if self.is(element, 1, ".")
                    && is_name(self.src, &element[0])
                    && is_name(self.src, &element[2]) =>
                {
                    out.push((Some(element[0]), element[2]))
                }
                len if depth < 8
                    && (self.is(element, 0, "(") || self.is(element, 0, "["))
                    && matching_close(self.src, element, 0) == Some(len - 1) =>
                {
                    self.collect_targets(&element[1..len - 1], depth + 1, out)
                }
                _ => {}
            }
        }
    }

    /// Client(...) or pkg.Client(...) spanning the whole value: a class
    /// instantiation by naming convention.
    fn constructor(&self, value: &[Tok]) -> Option<String> {
        let mut index = 1;
        while self.is(value, index, ".")
            && value
                .get(index + 1)
                .is_some_and(|tok| is_name(self.src, tok))
        {
            index += 2;
        }
        if !self.is(value, index, "(")
            || matching_close(self.src, value, index) != Some(value.len() - 1)
        {
            return None;
        }
        let callee = dotted(self.src, &value[..index])?;
        let last = callee.rsplit('.').next().unwrap_or(&callee);
        // Typing factories construct type aliases/classes, not instances of
        // themselves; treating `UserId = NewType(...)` as a NewType instance
        // would shadow its real target type.
        if matches!(
            last,
            "TypeVar"
                | "ParamSpec"
                | "TypeVarTuple"
                | "NewType"
                | "NamedTuple"
                | "TypedDict"
        ) {
            return None;
        }
        last.starts_with(|ch: char| ch.is_ascii_uppercase())
            .then_some(callee)
    }

    fn string_items(&self, toks: &[Tok]) -> Vec<String> {
        toks.iter()
            .filter(|tok| tok.kind == TokKind::Str)
            .map(|tok| string_value(self.src, tok))
            .collect()
    }

    /// "x = 3  # retries" documents x; tool directives do not.
    fn trailing_comment(&self, st: &[Tok]) -> Option<String> {
        let last = st.last()?;
        let line = last.line + self.text(last).matches('\n').count() as u32;
        let &(start, end) = self.lexed.comments.get(&line)?;
        if start < last.end {
            return None;
        }
        let text = self.src[start..end].trim_start_matches('#').trim();
        const DIRECTIVES: &[&str] = &[
            "type:", "noqa", "pragma", "pylint:", "fmt:", "mypy:", "pyright:", "isort:", "nosec",
        ];
        if text.is_empty()
            || DIRECTIVES
                .iter()
                .any(|directive| text.starts_with(directive))
        {
            return None;
        }
        Some(text.to_string())
    }

    fn import(&mut self, st: &[Tok]) {
        let src = self.src;
        let line = st[0].line;
        let names_with_alias = |toks: &[Tok]| -> Vec<(String, Option<String>)> {
            let mut out = Vec::new();
            for part in split_top(src, toks, ",") {
                let as_at = part.iter().position(|tok| &src[tok.start..tok.end] == "as");
                let name = dotted(src, &part[..as_at.unwrap_or(part.len())]);
                let alias = as_at.and_then(|at| dotted(src, &part[at + 1..]));
                if let Some(name) = name {
                    out.push((name, alias));
                }
            }
            out
        };
        if self.text(&st[0]) == "import" {
            for (module, alias) in names_with_alias(&st[1..]) {
                self.scan.imports.push(PyImport::Module {
                    module,
                    alias,
                    line,
                });
            }
            return;
        }
        let mut index = 1;
        let mut level = 0;
        while let Some(tok) = st.get(index) {
            match self.text(tok) {
                "." => level += 1,
                "..." => level += 3,
                _ => break,
            }
            index += 1;
        }
        let Some(import_at) = st.iter().position(|tok| self.text(tok) == "import") else {
            return;
        };
        let module = if import_at > index {
            match dotted(src, &st[index..import_at]) {
                Some(module) => module,
                None => return,
            }
        } else {
            String::new()
        };
        let mut names = &st[import_at + 1..];
        if self.is(names, 0, "(") {
            let close = matching_close(src, names, 0).unwrap_or(names.len());
            names = &names[1..close.max(1)];
        }
        if self.is(names, 0, "*") {
            self.scan.imports.push(PyImport::Star {
                module,
                level,
                line,
            });
            return;
        }
        for (name, alias) in names_with_alias(names) {
            self.scan.imports.push(PyImport::From {
                module: module.clone(),
                level,
                name,
                alias,
                line,
            });
        }
    }

    /// Adds self.x attributes not declared in the class body: the first
    /// assignment in __init__, otherwise the first one in source order.
    fn finish(mut self) -> PyFileScan {
        let mut chosen: HashMap<(usize, String), usize> = HashMap::new();
        for (index, attr) in self.self_attrs.iter().enumerate() {
            let key = (attr.class_id, attr.decl.name.clone());
            if self.class_members.contains(&key) {
                continue;
            }
            match chosen.get(&key) {
                Some(&best) if self.self_attrs[best].from_init || !attr.from_init => {}
                _ => {
                    chosen.insert(key, index);
                }
            }
        }
        let mut picked: Vec<usize> = chosen.into_values().collect();
        picked.sort_unstable();
        let mut attrs: Vec<Option<SelfAttr>> = self.self_attrs.into_iter().map(Some).collect();
        for index in picked {
            if let Some(attr) = attrs[index].take() {
                self.scan.decls.push(attr.decl);
            }
        }
        self.scan.decls.sort_by_key(|decl| (decl.line, decl.column));
        self.scan
    }
}

fn ctx_is_module(ctx: &Ctx) -> bool {
    matches!(ctx, Ctx::Module)
}

/// Type parameters declared through a `Generic[T]` / `Protocol[T]` base.
fn generic_params(base: &str, out: &mut Vec<String>) {
    let Some(open) = base.find('[') else { return };
    let Some(inner) = base.get(open + 1..).and_then(|rest| rest.strip_suffix(']')) else {
        return;
    };
    let name = base[..open].trim();
    let short = name.rsplit('.').next().unwrap_or(name);
    if !matches!(short, "Generic" | "Protocol") {
        return;
    }
    let mut depth = 0i32;
    let mut start = 0usize;
    for (index, ch) in inner.char_indices() {
        match ch {
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => depth -= 1,
            ',' if depth == 0 => {
                push_type_param(&inner[start..index], out);
                start = index + ch.len_utf8();
            }
            _ => {}
        }
    }
    push_type_param(&inner[start..], out);
}

fn push_type_param(part: &str, out: &mut Vec<String>) {
    let part = part.trim();
    let name: String = part
        .chars()
        .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
        .collect();
    if name.is_empty()
        || !name
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_')
    {
        return;
    }
    if !out.iter().any(|existing| existing == &name) {
        out.push(name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find<'s>(scan: &'s PyFileScan, name: &str) -> &'s PyDecl {
        scan.decls
            .iter()
            .find(|decl| decl.name == name)
            .unwrap_or_else(|| panic!("{name} not found in {:?}", names(scan)))
    }

    fn names(scan: &PyFileScan) -> Vec<String> {
        scan.decls
            .iter()
            .map(|decl| match &decl.owner {
                Some(owner) => format!("{owner}.{}", decl.name),
                None => decl.name.clone(),
            })
            .collect()
    }

    #[test]
    fn reports_module_level_functions_classes_and_variables() {
        let src = "\"\"\"Module doc.\"\"\"\nimport os\n\nretries: int = 3\nNAME = 'x'\na, (b, *c) = 1, (2, 3)\ncount += 1\n\ndef load(\n    self,\n    path: str,\n    *,\n    strict: bool = False,\n) -> Config:\n    \"\"\"Load it.\n\n    Details here.\n    \"\"\"\n    local = 1\n    return local\n\nasync def fetch(url): pass\n\nclass Config(Base, metaclass=Meta):\n    pass\n";
        let scan = scan_py_source(src);
        assert_eq!(
            names(&scan),
            ["retries", "NAME", "a", "b", "c", "load", "fetch", "Config"]
        );
        assert_eq!(scan.module_doc.as_deref(), Some("Module doc."));
        let load = find(&scan, "load");
        assert_eq!(load.kind, PyDeclKind::Function);
        assert_eq!(
            load.signature,
            "def load(self, path: str, *, strict: bool = False) -> Config"
        );
        assert_eq!(load.type_expr.as_deref(), Some("Config"));
        assert_eq!(load.doc.as_deref(), Some("Load it.\n\nDetails here."));
        assert_eq!((load.line, load.column), (9, 5));
        assert_eq!(find(&scan, "fetch").signature, "async def fetch(url)");
        let retries = find(&scan, "retries");
        assert_eq!(retries.signature, "retries: int = 3");
        assert_eq!(retries.type_expr.as_deref(), Some("int"));
        let config = find(&scan, "Config");
        assert_eq!(config.signature, "class Config(Base, metaclass=Meta)");
        assert_eq!(config.bases, ["Base"]);
    }

    #[test]
    fn reports_class_members_properties_and_self_attributes() {
        let src = r#"
@dataclass(frozen=True)
class User(models.Model):
    """A user."""
    id: int
    name: str = ""
    tags = []  # free-form labels
    limit = 10
    """How many."""

    def __init__(self, client: Client, name):
        self.client = client
        self.name = name
        self.session = requests.Session()
        self.cache: dict[str, int] = {}
        def inner():
            self.hidden = 1
        local = 2

    def reset(self):
        self.session = None
        self.later = 1

    @property
    def title(self) -> str:
        return self.name

    @title.setter
    def title(self, value):
        self._title = value

    @functools.cached_property
    def size(self): ...

    @staticmethod
    def make(x): ...

    @classmethod
    async def build(cls): ...

    class Meta:
        ordering = ["id"]
"#;
        let scan = scan_py_source(src);
        let mut got = names(&scan);
        got.sort();
        let mut want = vec![
            "User",
            "User.id",
            "User.name",
            "User.tags",
            "User.limit",
            "User.__init__",
            "User.client",
            "User.session",
            "User.cache",
            "User.reset",
            "User.later",
            "User.title",
            "User._title",
            "User.size",
            "User.make",
            "User.build",
            "User.Meta",
            "Meta.ordering",
        ];
        want.sort();
        assert_eq!(got, want);
        let user = find(&scan, "User");
        assert_eq!(user.decorators, ["dataclass"]);
        assert_eq!(user.bases, ["models.Model"]);
        assert_eq!(user.doc.as_deref(), Some("A user."));
        let id = find(&scan, "id");
        assert_eq!(
            (id.kind, id.type_expr.as_deref()),
            (PyDeclKind::Attribute, Some("int"))
        );
        assert_eq!(find(&scan, "tags").doc.as_deref(), Some("free-form labels"));
        assert_eq!(find(&scan, "limit").doc.as_deref(), Some("How many."));
        let client = find(&scan, "client");
        assert_eq!(client.owner.as_deref(), Some("User"));
        assert_eq!(client.type_expr.as_deref(), Some("Client"));
        let session = find(&scan, "session");
        assert_eq!(session.line, 14, "__init__ assignment wins");
        assert_eq!(session.type_expr.as_deref(), Some("requests.Session"));
        assert_eq!(
            find(&scan, "cache").type_expr.as_deref(),
            Some("dict[str, int]")
        );
        let title = find(&scan, "title");
        assert_eq!(
            (title.kind, title.type_expr.as_deref()),
            (PyDeclKind::Property, Some("str"))
        );
        assert_eq!(find(&scan, "size").kind, PyDeclKind::Property);
        assert_eq!(find(&scan, "make").decorators, ["staticmethod"]);
        assert_eq!(find(&scan, "build").signature, "async def build(cls)");
        assert_eq!(find(&scan, "ordering").owner.as_deref(), Some("Meta"));
        assert_eq!(find(&scan, "Meta").owner.as_deref(), Some("User"));
    }

    #[test]
    fn strings_and_comments_hide_fake_declarations() {
        let src = concat!(
            "def real():\n",
            "    \"\"\"Example:\n\n        def fake():\n            pass\n    class Fake: ...\n    \"\"\"\n",
            "TEXT = '''\ndef fake2():\n    pass\n'''\n",
            "R = r'\\'' + rb\"\\\"\" + u'x' + Rb'''\nclass Fake3: pass'''\n",
            "F = f\"{x['a']}{y:>{width}} \" + f'{\"nested\" + f\"{z}\"}'\n",
            "G = f\"{d[\"key\"]}\"  # 3.12 reuses the quote\n",
            "# def commented(): pass\n",
            "S = 'unterminated\n",
            "def after(): pass\n",
        );
        let scan = scan_py_source(src);
        assert_eq!(names(&scan), ["real", "TEXT", "R", "F", "G", "S", "after"]);
        assert!(find(&scan, "real")
            .doc
            .as_deref()
            .unwrap()
            .contains("def fake():"));
        assert_eq!(find(&scan, "after").line, 18);
    }

    #[test]
    fn logical_lines_follow_brackets_and_backslashes() {
        let src = "X = [\n    1,\n    2,\n]\nY = 1 + \\\n    2\nclass A(\n    Base,\n):\n    def m(\n        self,\n    ) -> \\\n            int:\n        pass\n    z = {\n  'k': 1}\n";
        let scan = scan_py_source(src);
        assert_eq!(names(&scan), ["X", "Y", "A", "A.m", "A.z"]);
        assert_eq!(find(&scan, "A").bases, ["Base"]);
        assert_eq!(find(&scan, "m").signature, "def m(self) -> int");
        assert_eq!(find(&scan, "m").type_expr.as_deref(), Some("int"));
    }

    #[test]
    fn locals_and_compound_blocks() {
        let src = "if TYPE_CHECKING:\n    from typing import Any\n    ALIAS = int\nelse:\n    ALIAS = str\ntry:\n    import ujson as json\nexcept ImportError:\n    json = None\nfor item in []:\n    pass\nwith open('f') as handle:\n    INSIDE = 1\nmatch = 3\nmatch command:\n    case 'go':\n        TARGET = 1\ndef outer():\n    x = 1\n    class Local:\n        y = 2\n    def nested():\n        z = 3\n    global G\nf = lambda a=1: a\nW = V = 0\nobj.attr = 1\nitems[0] = 2\ntype Point = tuple[int, int]\n";
        let scan = scan_py_source(src);
        assert_eq!(
            names(&scan),
            [
                "ALIAS", "ALIAS", "json", "INSIDE", "match", "TARGET", "outer", "f", "W", "V",
                "Point"
            ]
        );
        assert_eq!(scan.imports.len(), 2);
    }

    #[test]
    fn imports_all_forms() {
        let src = "import a.b.c, d as e\nfrom . import x\nfrom ..pkg.sub import (\n    y as z,\n    w,\n)\nfrom .... import deep\nfrom mod import *\nimport os.path as osp\n__all__ = ['one', \"two\"]\n__all__ += ('three',)\ndef f():\n    import hidden\n";
        let scan = scan_py_source(src);
        let bound: Vec<Option<&str>> = scan.imports.iter().map(PyImport::bound_name).collect();
        assert_eq!(
            bound,
            [
                Some("a"),
                Some("e"),
                Some("x"),
                Some("z"),
                Some("w"),
                Some("deep"),
                None,
                Some("osp")
            ]
        );
        assert_eq!(
            scan.imports[3],
            PyImport::From {
                module: "pkg.sub".into(),
                level: 2,
                name: "y".into(),
                alias: Some("z".into()),
                line: 3,
            }
        );
        assert!(
            matches!(&scan.imports[5], PyImport::From { level: 4, module, .. } if module.is_empty())
        );
        assert!(
            matches!(&scan.imports[6], PyImport::Star { module, level: 0, .. } if module == "mod")
        );
        assert_eq!(
            scan.all,
            Some(vec!["one".into(), "two".into(), "three".into()])
        );
    }

    #[test]
    fn aliases_and_constructor_types() {
        let src = "from . import sub\nX = sub.X\nclient = Client(timeout=3)\nother = pkg.mod.Client()\nlower = make()\nnot_call = Client(1) + 1\n";
        let scan = scan_py_source(src);
        assert_eq!(find(&scan, "X").value_ref.as_deref(), Some("sub.X"));
        assert_eq!(find(&scan, "client").type_expr.as_deref(), Some("Client"));
        assert_eq!(
            find(&scan, "other").type_expr.as_deref(),
            Some("pkg.mod.Client")
        );
        assert_eq!(find(&scan, "lower").type_expr, None);
        assert_eq!(find(&scan, "not_call").type_expr, None);
    }

    #[test]
    fn generic_type_params_and_initializer_expressions() {
        let src = [
            "from typing import Generic, TypeVar",
            "T = TypeVar('T')",
            "class Box(Generic[T]):",
            "    def __init__(self, value: T):",
            "        self.value = value",
            "    def get(self) -> T:",
            "        return self.value",
            "class Pair[K, V](Box[K]):",
            "    pass",
            "alias = make()",
            "current: Final = Client()",
            "type Modern = Client",
            "",
        ]
        .join("\n");
        let scan = scan_py_source(&src);
        assert_eq!(find(&scan, "Box").type_params, ["T"]);
        assert_eq!(find(&scan, "Pair").type_params, ["K", "V"]);
        assert_eq!(find(&scan, "Pair").bases, ["Box[K]"]);
        assert_eq!(find(&scan, "value").init_expr.as_deref(), Some("value"));
        assert_eq!(find(&scan, "alias").init_expr.as_deref(), Some("make()"));
        assert_eq!(find(&scan, "current").init_expr.as_deref(), Some("Client()"));
        assert_eq!(find(&scan, "Modern").init_expr.as_deref(), Some("Client"));
    }

    #[test]
    fn columns_count_chars_and_tabs_indent() {
        let src = "# café\r\nclass Ünïcode:\r\n\tdef méthode(self):\r\n\t\tself.été = 1\r\n";
        let scan = scan_py_source(src);
        assert_eq!(names(&scan), ["Ünïcode", "Ünïcode.méthode", "Ünïcode.été"]);
        let method = find(&scan, "méthode");
        assert_eq!((method.line, method.column), (3, 6));
        assert_eq!(method.preview, "def méthode(self):");
    }

    #[test]
    fn never_panics_on_broken_input() {
        let samples = [
            "",
            "\\",
            "(",
            ")))",
            "'''",
            "f'{",
            "f'{x:{",
            "def",
            "def (",
            "class",
            "class A(",
            "@",
            "@\n",
            "x:",
            "x =",
            "import",
            "from",
            "from . import (",
            "async",
            "\u{feff}x = 1",
            "def f(:\n  '''",
            "class A:\n  def m(self\n    self.x = 1\nclass B: pass\n",
            "\t\x0c\r",
            "x = f'''{\n'''",
            "'\\",
            "b'\\'",
            "rb",
            "f\"{'{'}\"",
        ];
        for sample in samples {
            let _ = scan_py_source(sample);
        }
        let scan = scan_py_source("X = (\n\ndef later():\n    pass\n");
        assert_eq!(find(&scan, "later").line, 3);
        let deep = "f'".to_string() + &"{f'".repeat(500);
        let _ = scan_py_source(&deep);
        let nested = "x = ".to_string() + &"(".repeat(10000);
        let _ = scan_py_source(&nested);
    }

    #[test]
    fn cleandoc_matches_inspect() {
        assert_eq!(
            cleandoc("  First.\n\n      Indented.\n    Back.\n  ").as_deref(),
            Some("First.\n\n  Indented.\nBack.")
        );
        assert_eq!(cleandoc("\n   \n"), None);
        assert_eq!(
            cleandoc("\n    Starts late.\n").as_deref(),
            Some("Starts late.")
        );
    }
}
