//! Python lexical, scope, binding and type-string analysis for the current
//! document. Mirrors the former TypeScript pyScope.ts without an AST or
//! unsafe pointers: scopes and bindings live in arenas and refer to each
//! other by index.

#![allow(dead_code)]

pub type ScopeId = usize;
pub type BindingId = usize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokKind {
    Name,
    Op,
    Num,
    Str,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokKind,
    pub value: String,
    pub from: usize,
    pub to: usize,
    pub depth: usize,
}

#[derive(Debug, Clone)]
pub struct Line {
    pub start: usize,
    pub end: usize,
    pub indent: usize,
    pub from: usize,
    pub to: usize,
    pub semi: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportKind {
    Import,
    From,
}

#[derive(Debug, Clone)]
pub struct Segment {
    pub name: String,
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone)]
pub struct ImportSpec {
    pub kind: ImportKind,
    pub module: String,
    pub level: u32,
    pub name: Option<String>,
    pub alias: Option<String>,
    pub bound: String,
    pub offset: usize,
    pub line: u32,
    pub column: u32,
    pub segments: Vec<Segment>,
    pub name_from: Option<usize>,
    pub alias_from: Option<usize>,
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeKind {
    Module,
    Class,
    Function,
    Lambda,
    Comprehension,
}

impl ScopeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ScopeKind::Module => "module",
            ScopeKind::Class => "class",
            ScopeKind::Function => "function",
            ScopeKind::Lambda => "lambda",
            ScopeKind::Comprehension => "comprehension",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindingKind {
    Param,
    Var,
    For,
    With,
    Except,
    Walrus,
    Comprehension,
    Match,
    Function,
    Class,
    Import,
    Attribute,
}

impl BindingKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BindingKind::Param => "param",
            BindingKind::Var => "var",
            BindingKind::For => "for",
            BindingKind::With => "with",
            BindingKind::Except => "except",
            BindingKind::Walrus => "walrus",
            BindingKind::Comprehension => "comprehension",
            BindingKind::Match => "match",
            BindingKind::Function => "function",
            BindingKind::Class => "class",
            BindingKind::Import => "import",
            BindingKind::Attribute => "attribute",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Value,
    Iter,
    Enter,
    AsyncEnter,
}

/// One simple `return <expr>` candidate of an unannotated function.
#[derive(Debug, Clone)]
pub struct ReturnExpr {
    pub expr: String,
    pub at: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Star {
    One,
    Two,
}

impl Star {
    pub fn as_str(self) -> &'static str {
        match self {
            Star::One => "*",
            Star::Two => "**",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct BindingExtra {
    pub type_expr: Option<String>,
    pub init_expr: Option<String>,
    pub role: Option<Role>,
    pub value_from: Option<usize>,
    pub value_to: Option<usize>,
    pub unpack: Vec<usize>,
    pub star: Option<Star>,
    pub default_expr: Option<String>,
    pub signature: Option<String>,
    pub returns: Option<String>,
    /// Simple expressions of meaningful `return` statements in a function
    /// whose return annotation is absent; evaluated lazily during navigation.
    pub return_exprs: Vec<ReturnExpr>,
    pub doc: Option<String>,
    pub decorators: Vec<String>,
    pub scope: Option<ScopeId>,
    pub import: Option<usize>,
    pub of_class: Option<ScopeId>,
    pub is_class_ref: bool,
}

#[derive(Debug, Clone)]
pub struct Binding {
    pub name: String,
    pub kind: BindingKind,
    pub offset: usize,
    pub line: u32,
    pub column: u32,
    pub extra: BindingExtra,
}

#[derive(Debug, Clone)]
pub struct Scope {
    pub kind: ScopeKind,
    pub name: String,
    pub from: usize,
    pub to: usize,
    pub header_to: usize,
    pub indent: i32,
    pub parent: Option<ScopeId>,
    pub children: Vec<ScopeId>,
    pub bindings: Vec<BindingId>,
    pub globals: Vec<String>,
    pub nonlocals: Vec<String>,
    pub bases: Vec<String>,
    pub type_params: Vec<String>,
    pub attrs: Vec<BindingId>,
    pub method_of: Option<ScopeId>,
    pub binding: Option<BindingId>,
}

#[derive(Debug, Clone)]
pub struct Analysis {
    pub text: String,
    pub blank: String,
    pub code: String,
    pub tokens: Vec<Token>,
    pub pairs: Vec<Option<usize>>,
    pub lines: Vec<Line>,
    pub scopes: Vec<Scope>,
    pub bindings: Vec<Binding>,
    pub scope_order: Vec<ScopeId>,
    pub module: ScopeId,
    pub imports: Vec<ImportSpec>,
    pub doc: Option<String>,
    pub line_starts: Vec<usize>,
}

#[derive(Debug, Clone)]
pub struct ImportRef {
    pub spec: usize,
    pub module: String,
    pub level: u32,
    pub name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Cursor {
    pub name: String,
    pub from: usize,
    pub to: usize,
    pub line: u32,
    pub column: u32,
    pub qualifier: Vec<String>,
    pub complex_qualifier: bool,
    pub qualifier_expr: Option<String>,
    pub in_comment_or_string: bool,
    pub is_call: bool,
    pub keyword_of: Option<String>,
    pub import_ref: Option<ImportRef>,
    pub is_declaration_site: bool,
}

const OPERATORS: &[&str] = &[
    "**=", "//=", ">>=", "<<=", "...", "->", ":=", "**", "//", "==", "!=", "<=", ">=", "+=", "-=",
    "*=", "/=", "%=", "&=", "|=", "^=", "@=", "<<", ">>",
];

const COMPOUND: &[&str] = &[
    "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "def", "class",
    "async", "match", "case",
];

const STATEMENT_WORDS: &[&str] = &[
    "return", "raise", "del", "assert", "pass", "break", "continue", "yield", "await",
];

const PATTERN_WORDS: &[&str] = &[
    "as", "if", "or", "and", "not", "None", "True", "False", "_", "in", "is",
];

const IMPLICIT_CLASSMETHODS: &[&str] = &["__new__", "__init_subclass__", "__class_getitem__"];

pub const PY_KEYWORDS: &[&str] = &[
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
];

pub fn is_keyword(value: &str) -> bool {
    PY_KEYWORDS.contains(&value)
}

fn is_name_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_' || ch >= '\u{00C0}'
}

fn is_name_part(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch >= '\u{00C0}'
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn clip(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let limit = max.saturating_sub(1);
    let mut used = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.len_utf16();
        if used + width > limit {
            break;
        }
        out.push(ch);
        used += width;
    }
    out.push('…');
    out
}

pub fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            starts.push(i + 1);
        }
    }
    starts
}

pub fn position_in(text: &str, starts: &[usize], offset: usize) -> (u32, u32) {
    let offset = offset.min(text.len());
    let mut low = 0usize;
    let mut high = starts.len().saturating_sub(1);
    while low < high {
        let mid = (low + high + 1) / 2;
        if starts[mid] <= offset {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    let start = starts.get(low).copied().unwrap_or(0).min(offset);
    let mut column = 1u32;
    if let Some(slice) = text.get(start..offset) {
        column += slice.chars().map(|c| c.len_utf16() as u32).sum::<u32>();
    }
    (low as u32 + 1, column)
}

pub fn utf16_to_byte(text: &str, offset: u32) -> usize {
    let mut units = 0u32;
    for (i, c) in text.char_indices() {
        if units >= offset {
            return i;
        }
        units += c.len_utf16() as u32;
    }
    text.len()
}

pub fn clean_docstring(raw: &str) -> String {
    let expanded = raw.replace('\t', "        ");
    let lines: Vec<&str> = expanded.split('\n').collect();
    let mut margin: Option<usize> = None;
    for line in lines.iter().skip(1) {
        let content = line.trim_start();
        if !content.is_empty() {
            let width = line.chars().count() - content.chars().count();
            margin = Some(margin.map_or(width, |m| m.min(width)));
        }
    }
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    if let Some(first) = lines.first() {
        out.push(first.trim().to_string());
    }
    for line in lines.iter().skip(1) {
        let line = match margin {
            None => line.to_string(),
            Some(m) => {
                let chars: Vec<char> = line.chars().collect();
                chars.into_iter().skip(m).collect::<String>()
            }
        };
        out.push(line.trim_end().to_string());
    }
    while out.first().is_some_and(|l| l.is_empty()) {
        out.remove(0);
    }
    while out.last().is_some_and(|l| l.is_empty()) {
        out.pop();
    }
    out.join("\n")
}

fn literal_text(source: &str) -> Option<String> {
    let bytes = source.as_bytes();
    let mut chosen = None;
    for p in (0..=2usize.min(source.len())).rev() {
        if !bytes[..p]
            .iter()
            .all(|b| matches!(b, b'r' | b'R' | b'u' | b'U'))
        {
            continue;
        }
        if p < source.len() && matches!(bytes[p], b'\'' | b'"') {
            chosen = Some(p);
            break;
        }
    }
    let prefix = chosen?;
    let quote_ch = bytes[prefix] as char;
    let quote: String = std::iter::repeat(quote_ch).take(3).collect();
    let single: String = quote_ch.to_string();
    let (open, closing) = if source[prefix..].starts_with(&quote) {
        (quote.as_str(), quote.as_str())
    } else {
        (single.as_str(), single.as_str())
    };
    let mut body = &source[prefix + open.len()..];
    if body.ends_with(closing) {
        body = &body[..body.len() - closing.len()];
    }
    if source[..prefix].chars().any(|c| matches!(c, 'r' | 'R')) {
        return Some(body.to_string());
    }
    let mut out = String::new();
    let mut chars = body.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.peek().copied() {
            Some('\n') => {
                chars.next();
            }
            Some('\\') => {
                chars.next();
                out.push('\\');
            }
            Some('\'') => {
                chars.next();
                out.push('\'');
            }
            Some('"') => {
                chars.next();
                out.push('"');
            }
            Some('n') => {
                chars.next();
                out.push('\n');
            }
            Some('t') => {
                chars.next();
                out.push('\t');
            }
            Some(_) => out.push('\\'),
            None => out.push('\\'),
        }
    }
    Some(out)
}

fn string_prefix(text: &str, i: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut j = i;
    while j < bytes.len() && j - i < 2 && matches!(bytes[j], b'r' | b'R' | b'b' | b'B' | b'u' | b'U' | b'f' | b'F') {
        j += 1;
    }
    for k in i..=j {
        if k < bytes.len() && matches!(bytes[k], b'\'' | b'"') {
            return Some(k - i);
        }
    }
    None
}

fn inline_body(text: &str, after: usize, tokens: &[Token], line_start: usize) -> bool {
    let Some(head) = tokens.get(line_start) else {
        return false;
    };
    if head.kind != TokKind::Name || !COMPOUND.contains(&head.value.as_str()) {
        return false;
    }
    let mut lambdas = 0usize;
    let mut colons = 0usize;
    for token in tokens.iter().skip(line_start).take(tokens.len().saturating_sub(line_start).saturating_sub(1)) {
        if token.depth != 0 {
            continue;
        }
        if token.kind == TokKind::Name && token.value == "lambda" {
            lambdas += 1;
        } else if token.kind == TokKind::Op && token.value == ":" {
            colons += 1;
        }
    }
    if lambdas > colons {
        return false;
    }
    let mut j = after;
    let bytes = text.as_bytes();
    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
        j += 1;
    }
    j < bytes.len() && !matches!(bytes[j], b'\n' | b'\r' | b'#')
}

fn resync(text: &str) -> bool {
    let trimmed = text.trim_start_matches([' ', '\t']);
    if trimmed.starts_with('@') {
        return true;
    }
    for kw in ["def", "class"] {
        if let Some(rest) = trimmed.strip_prefix(kw) {
            if rest.chars().next().is_some_and(|c| c.is_whitespace()) {
                return true;
            }
        }
    }
    if let Some(rest) = trimmed.strip_prefix("async") {
        if let Some(rest) = rest.trim_start().strip_prefix("def") {
            if rest.chars().next().is_some_and(|c| c.is_whitespace()) {
                return true;
            }
        }
    }
    false
}

struct Lexed {
    tokens: Vec<Token>,
    lines: Vec<Line>,
    pairs: Vec<Option<usize>>,
    blank: String,
    code: String,
}

fn lex(text: &str) -> Lexed {
    let mut tokens: Vec<Token> = Vec::new();
    let mut lines: Vec<Line> = Vec::new();
    let mut pairs: Vec<Option<usize>> = Vec::new();
    let mut blank: Vec<u8> = text.as_bytes().to_vec();
    let mut code: Vec<u8> = text.as_bytes().to_vec();
    let mut stack: Vec<usize> = Vec::new();
    let mut line_start = 0usize;
    let mut line_indent = 0usize;
    let mut semi = false;
    let mut at_line_head = true;
    let mut i = 0usize;
    let len = text.len();

    let end_line = |to: usize, tokens: &[Token], lines: &mut Vec<Line>, line_start: &mut usize, line_indent: usize, semi: bool, stack: &mut Vec<usize>| {
        if tokens.len() > *line_start {
            if let Some(first) = tokens.get(*line_start) {
                lines.push(Line {
                    start: *line_start,
                    end: tokens.len(),
                    indent: line_indent,
                    from: first.from,
                    to,
                    semi,
                });
            }
        }
        *line_start = tokens.len();
        stack.clear();
    };

    while i < len {
        let ch = text[i..].chars().next().unwrap_or('\0');
        if at_line_head {
            let mut width = 0usize;
            let mut j = i;
            let bytes = text.as_bytes();
            while j < len && matches!(bytes[j], b' ' | b'\t' | b'\x0c') {
                if bytes[j] == b'\t' {
                    width = (width / 8 + 1) * 8;
                } else {
                    width += 1;
                }
                j += 1;
            }
            if tokens.len() == line_start && stack.is_empty() {
                line_indent = width;
                semi = false;
            }
            at_line_head = false;
            i = j;
            continue;
        }
        let bytes = text.as_bytes();
        if bytes[i] == b'\n' {
            if !stack.is_empty() && resync(&text[i + 1..]) {
                stack.clear();
            }
            if stack.is_empty() {
                end_line(i, &tokens, &mut lines, &mut line_start, line_indent, semi, &mut stack);
            }
            at_line_head = true;
            i += 1;
            continue;
        }
        if matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\x0c') {
            i += 1;
            continue;
        }
        if bytes[i] == b'#' {
            let j = text[i..].find('\n').map_or(len, |offset| i + offset);
            for k in i..j {
                if bytes[k] != b'\n' {
                    blank[k] = b' ';
                    code[k] = b' ';
                }
            }
            i = j;
            continue;
        }
        if bytes[i] == b'\\' && i + 1 < len && (bytes[i + 1] == b'\n' || (bytes[i + 1] == b'\r' && i + 2 < len && bytes[i + 2] == b'\n')) {
            i += if bytes[i + 1] == b'\n' { 2 } else { 3 };
            continue;
        }
        let prefix = if is_name_start(ch) || ch == '\'' || ch == '"' {
            string_prefix(text, i)
        } else {
            None
        };
        if let Some(prefix) = prefix {
            let open = i + prefix;
            let quote = text[open..].chars().next().unwrap_or('\'');
            let quote_str = quote.to_string();
            let triple = text[open..].starts_with(&quote_str.repeat(3));
            let width = if triple { 3 } else { 1 };
            let mut j = open + width;
            let mut end = len;
            let mut content_to = len;
            while j < len {
                let c = text[j..].chars().next().unwrap_or('\0');
                if c == '\\' {
                    j += 1;
                    if j < len {
                        j += text[j..].chars().next().map_or(1, |x| x.len_utf8());
                    }
                    continue;
                }
                if !triple && c == '\n' {
                    end = j;
                    content_to = j;
                    break;
                }
                if c == quote && (!triple || text[j..].starts_with(&quote_str.repeat(3))) {
                    content_to = j;
                    end = j + width;
                    break;
                }
                j += c.len_utf8();
            }
            let wipe_to = content_to.min(len);
            for k in (open + width).min(wipe_to)..wipe_to {
                if bytes[k] != b'\n' {
                    blank[k] = b' ';
                }
            }
            pairs.push(None);
            tokens.push(Token {
                kind: TokKind::Str,
                value: String::new(),
                from: i,
                to: end,
                depth: stack.len(),
            });
            i = end;
            continue;
        }
        if is_name_start(ch) {
            let mut j = i + ch.len_utf8();
            while j < len {
                let c = text[j..].chars().next().unwrap_or('\0');
                if !is_name_part(c) {
                    break;
                }
                j += c.len_utf8();
            }
            pairs.push(None);
            tokens.push(Token {
                kind: TokKind::Name,
                value: text[i..j].to_string(),
                from: i,
                to: j,
                depth: stack.len(),
            });
            i = j;
            continue;
        }
        let is_digit = ch.is_ascii_digit()
            || (ch == '.' && text[i + 1..].chars().next().is_some_and(|c| c.is_ascii_digit()));
        if is_digit {
            if let Some((num_len, value)) = scan_number(text, i) {
                pairs.push(None);
                tokens.push(Token {
                    kind: TokKind::Num,
                    value,
                    from: i,
                    to: i + num_len,
                    depth: stack.len(),
                });
                i += num_len;
                continue;
            }
        }
        let mut op = String::new();
        for candidate in OPERATORS {
            if text[i..].starts_with(candidate) {
                op = (*candidate).to_string();
                break;
            }
        }
        if op.is_empty() {
            op = ch.to_string();
        }
        if matches!(op.as_str(), ")" | "]" | "}") {
            if let Some(open) = stack.pop() {
                if let Some(slot) = pairs.get_mut(open) {
                    *slot = Some(tokens.len());
                }
            }
        }
        let depth = stack.len();
        pairs.push(None);
        tokens.push(Token {
            kind: TokKind::Op,
            value: op.clone(),
            from: i,
            to: i + op.len(),
            depth,
        });
        if matches!(op.as_str(), "(" | "[" | "{") {
            stack.push(tokens.len() - 1);
        }
        i += op.len();
        if op == ";" && stack.is_empty() {
            end_line(i - 1, &tokens, &mut lines, &mut line_start, line_indent, semi, &mut stack);
            semi = true;
        } else if op == ":" && stack.is_empty() && inline_body(text, i, &tokens, line_start) {
            end_line(i, &tokens, &mut lines, &mut line_start, line_indent, semi, &mut stack);
            line_indent += 1;
            semi = true;
        }
    }
    end_line(len, &tokens, &mut lines, &mut line_start, line_indent, semi, &mut stack);
    Lexed {
        tokens,
        lines,
        pairs,
        blank: String::from_utf8(blank).unwrap_or_default(),
        code: String::from_utf8(code).unwrap_or_default(),
    }
}

fn scan_number(text: &str, i: usize) -> Option<(usize, String)> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    if i + 2 < len && bytes[i] == b'0' && matches!(bytes[i + 1], b'x' | b'X' | b'o' | b'O' | b'b' | b'B') {
        let mut j = i + 2;
        while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
            j += 1;
        }
        if j > i + 2 {
            return Some((j - i, text[i..j].to_string()));
        }
    }
    let mut j = i;
    if bytes.get(j).is_some_and(|b| b.is_ascii_digit()) {
        while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b'_') {
            j += 1;
        }
        if j < len && bytes[j] == b'.' {
            j += 1;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b'_') {
                j += 1;
            }
        }
    } else if j < len && bytes[j] == b'.' && j + 1 < len && bytes[j + 1].is_ascii_digit() {
        j += 1;
        while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b'_') {
            j += 1;
        }
    } else {
        return None;
    }
    if j < len && matches!(bytes[j], b'e' | b'E') {
        let mut k = j + 1;
        if k < len && matches!(bytes[k], b'+' | b'-') {
            k += 1;
        }
        let digits_start = k;
        while k < len && bytes[k].is_ascii_digit() {
            k += 1;
        }
        if k > digits_start {
            j = k;
        }
    }
    if j < len && matches!(bytes[j], b'j' | b'J') {
        j += 1;
    }
    if j <= i {
        return None;
    }
    Some((j - i, text[i..j].to_string()))
}

struct PendingAttr {
    owner: usize,
    name: usize,
    extra: BindingExtra,
}

struct Builder {
    text: String,
    code: String,
    blank: String,
    tokens: Vec<Token>,
    pairs: Vec<Option<usize>>,
    lines: Vec<Line>,
    scopes: Vec<Scope>,
    bindings: Vec<Binding>,
    imports: Vec<ImportSpec>,
    attrs: Vec<PendingAttr>,
    starts: Vec<usize>,
}

impl Builder {
    fn is_name(&self, index: usize, value: &str) -> bool {
        self.tokens
            .get(index)
            .is_some_and(|t| t.kind == TokKind::Name && t.value == value)
    }

    fn is_name_any(&self, index: usize) -> bool {
        self.tokens.get(index).is_some_and(|t| t.kind == TokKind::Name)
    }

    fn is_op(&self, index: usize, value: &str) -> bool {
        self.tokens
            .get(index)
            .is_some_and(|t| t.kind == TokKind::Op && t.value == value)
    }

    fn pair(&self, open: usize) -> Option<usize> {
        self.pairs.get(open).copied().flatten()
    }

    fn position(&self, offset: usize) -> (u32, u32) {
        position_in(&self.text, &self.starts, offset)
    }

    fn src(&self, s: usize, e: usize, max: usize) -> String {
        if e <= s || s >= self.tokens.len() || e - 1 >= self.tokens.len() {
            return String::new();
        }
        let from = self.tokens[s].from;
        let to = self.tokens[e - 1].to;
        let slice = self.code.get(from..to).unwrap_or("");
        clip(&collapse(slice), max)
    }

    fn new_scope(&mut self, kind: ScopeKind, parent: ScopeId, from: usize) -> ScopeId {
        let id = self.scopes.len();
        self.scopes.push(Scope {
            kind,
            name: String::new(),
            from,
            to: from,
            header_to: from,
            indent: -1,
            parent: Some(parent),
            children: Vec::new(),
            bindings: Vec::new(),
            globals: Vec::new(),
            nonlocals: Vec::new(),
            bases: Vec::new(),
            type_params: Vec::new(),
            attrs: Vec::new(),
            method_of: None,
            binding: None,
        });
        self.scopes[parent].children.push(id);
        id
    }

    fn bind_token(&mut self, scope: ScopeId, token: usize, kind: BindingKind, extra: BindingExtra) -> Option<BindingId> {
        let tok = self.tokens.get(token)?;
        let (line, column) = self.position(tok.from);
        let id = self.bindings.len();
        self.bindings.push(Binding {
            name: tok.value.clone(),
            kind,
            offset: tok.from,
            line,
            column,
            extra,
        });
        self.scopes[scope].bindings.push(id);
        Some(id)
    }

    fn literal_type(&self, s: usize, e: usize) -> Option<String> {
        if e <= s {
            return None;
        }
        let first = self.tokens.get(s)?;
        if first.kind == TokKind::Str {
            if (s..e).any(|k| self.tokens.get(k).map(|t| t.kind) != Some(TokKind::Str)) {
                return None;
            }
            let slice = self.text.get(first.from..(first.from + 3).min(self.text.len())).unwrap_or("");
            let mut bytes = false;
            for ch in slice.chars().take(3) {
                if !ch.is_ascii_alphabetic() {
                    break;
                }
                if matches!(ch, 'b' | 'B') {
                    bytes = true;
                    break;
                }
            }
            return Some(if bytes { "bytes".to_string() } else { "str".to_string() });
        }
        if e - s == 1 || (e - s == 2 && self.is_op(s, "-")) {
            let last = self.tokens.get(e - 1)?;
            if last.kind == TokKind::Num {
                let value = &last.value;
                if value.ends_with(['j', 'J']) {
                    return Some("complex".to_string());
                }
                let prefix = value.get(..2).unwrap_or("").to_ascii_lowercase();
                let int_prefix = matches!(prefix.as_str(), "0x" | "0o" | "0b");
                if int_prefix || !value.contains(['.', 'e', 'E']) {
                    return Some("int".to_string());
                }
                return Some("float".to_string());
            }
            if e - s == 1 && (first.value == "True" || first.value == "False") {
                return Some("bool".to_string());
            }
            return None;
        }
        if first.kind == TokKind::Op
            && matches!(first.value.as_str(), "[" | "{" | "(")
            && self.pair(s) == Some(e - 1)
        {
            match first.value.as_str() {
                "[" => return Some("list".to_string()),
                "{" => {
                    if e - s == 2 || self.find_op(s + 1, e - 1, first.depth + 1, ":") >= 0 {
                        return Some("dict".to_string());
                    }
                    return Some(if self.is_op(s + 1, "**") { "dict" } else { "set" }.to_string());
                }
                "(" => {
                    if e - s == 2 || self.find_op(s + 1, e - 1, first.depth + 1, ",") >= 0 {
                        return Some("tuple".to_string());
                    }
                    return self.literal_type(s + 1, e - 1);
                }
                _ => {}
            }
        }
        None
    }

    fn split_at(&self, s: usize, e: usize, depth: usize, sep: &str) -> Vec<(usize, usize)> {
        let mut parts = Vec::new();
        let mut from = s;
        for k in s..e {
            if let Some(token) = self.tokens.get(k) {
                if token.kind == TokKind::Op && token.value == sep && token.depth == depth {
                    parts.push((from, k));
                    from = k + 1;
                }
            }
        }
        parts.push((from, e));
        parts.retain(|(a, b)| b > a);
        parts
    }

    fn find_op(&self, s: usize, e: usize, depth: usize, op: &str) -> isize {
        if s >= e {
            return -1;
        }
        for k in s..e.min(self.tokens.len()) {
            if let Some(token) = self.tokens.get(k) {
                if token.kind == TokKind::Op && token.value == op && token.depth == depth {
                    return k as isize;
                }
            }
        }
        -1
    }

    fn parse_targets(
        &self,
        s: usize,
        e: usize,
        depth: usize,
        path: &[usize],
        names: &mut Vec<(usize, Vec<usize>, bool)>,
        attrs: &mut Option<&mut Vec<(usize, usize, Vec<usize>)>>,
    ) {
        let parts = self.split_at(s, e, depth, ",");
        let tuple = parts.len() > 1 || (e > s && self.is_op(e - 1, ","));
        for (index, (from, to)) in parts.into_iter().enumerate() {
            let where_path: Vec<usize> = if tuple {
                let mut p = path.to_vec();
                p.push(index);
                p
            } else {
                path.to_vec()
            };
            let mut a = from;
            let star = self.is_op(a, "*");
            if star {
                a += 1;
            }
            let head_op = self.tokens.get(a).map(|t| t.kind == TokKind::Op && matches!(t.value.as_str(), "(" | "[")).unwrap_or(false);
            if head_op && self.pair(a) == Some(to.saturating_sub(1)) && to > a + 1 {
                self.parse_targets(a + 1, to - 1, depth + 1, &where_path, names, attrs);
            } else if to == a + 1 && self.is_name_any(a) && !is_keyword(&self.tokens[a].value) {
                names.push((a, where_path, star));
            } else if to == a + 3
                && self.is_name_any(a)
                && self.is_op(a + 1, ".")
                && self.is_name_any(a + 2)
            {
                if let Some(list) = attrs.as_deref_mut() {
                    list.push((a, a + 2, where_path));
                }
            }
        }
    }

    fn parse_params(&mut self, s: usize, e: usize, depth: usize, scope: ScopeId, lambda: bool) -> Vec<BindingId> {
        let mut params = Vec::new();
        for (from, to) in self.split_at(s, e, depth, ",") {
            let mut a = from;
            let mut star: Option<Star> = None;
            if self.is_op(a, "*") || self.is_op(a, "**") {
                star = Some(if self.is_op(a, "**") { Star::Two } else { Star::One });
                a += 1;
            }
            if a >= to || !self.is_name_any(a) {
                continue;
            }
            let name_tok = a;
            let eq = self.find_op(a + 1, to, depth, "=");
            let colon = if lambda {
                -1
            } else {
                self.find_op(a + 1, if eq < 0 { to } else { eq as usize }, depth, ":")
            };
            let annotation = if colon >= 0 {
                let end = if eq < 0 { to } else { eq as usize };
                let text = self.src(colon as usize + 1, end, 200);
                if text.is_empty() { None } else { Some(text) }
            } else {
                None
            };
            let mut extra = BindingExtra::default();
            if let Some(star) = star {
                extra.star = Some(star);
                extra.type_expr = Some(match (star, annotation.as_deref()) {
                    (Star::One, Some(a)) => format!("tuple[{}, ...]", a),
                    (Star::One, None) => "tuple".to_string(),
                    (Star::Two, Some(a)) => format!("dict[str, {}]", a),
                    (Star::Two, None) => "dict".to_string(),
                });
            } else if let Some(annotation) = annotation {
                extra.type_expr = Some(annotation);
            }
            if eq >= 0 {
                let default = self.src(eq as usize + 1, to, 80);
                if !default.is_empty() {
                    extra.default_expr = Some(default);
                }
                if extra.type_expr.is_none() {
                    extra.type_expr = self.literal_type(eq as usize + 1, to);
                }
            }
            if let Some(id) = self.bind_token(scope, name_tok, BindingKind::Param, extra) {
                params.push(id);
            }
        }
        params
    }

    fn doc_at(&self, index: usize, header_indent: i32) -> Option<String> {
        let line = self.lines.get(index)?;
        if line.indent as i64 <= header_indent as i64 {
            return None;
        }
        for k in line.start..line.end {
            if self.tokens.get(k).map(|t| t.kind) != Some(TokKind::Str) {
                return None;
            }
        }
        if line.end.saturating_sub(line.start) != 1 {
            return None;
        }
        let token = self.tokens.get(line.start)?;
        let source = self.text.get(token.from..token.to)?;
        let value = literal_text(source)?;
        let doc = clean_docstring(&value);
        if doc.is_empty() { None } else { Some(doc) }
    }

    fn parse_def(&mut self, index: usize, s: usize, scope: ScopeId, decorators: &[String]) -> Option<ScopeId> {
        let line = self.lines.get(index)?.clone();
        let at = if self.is_name(s, "async") { s + 1 } else { s };
        if !self.is_name_any(at + 1) {
            return None;
        }
        let name_tok = at + 1;
        let open = if self.is_op(at + 2, "[") {
            self.pair(at + 2).unwrap_or(line.end) + 1
        } else {
            at + 2
        };
        let close = if self.is_op(open, "(") {
            self.pair(open).unwrap_or(line.end) as isize
        } else {
            -1
        };
        let after = if close >= 0 { close as usize + 1 } else { at + 2 };
        let mut colon = self.find_op(after, line.end, 0, ":");
        if colon < 0 {
            colon = line.end as isize;
        }
        let arrow = self.find_op(after, colon as usize, 0, "->");
        let header_to = if (colon as usize) < line.end {
            self.tokens.get(colon as usize).map(|t| t.to).unwrap_or(line.to)
        } else {
            line.to
        };
        let from = self.tokens.get(s)?.from;
        let fn_id = self.new_scope(ScopeKind::Function, scope, from);
        let name_value = self.tokens.get(name_tok)?.value.clone();
        self.scopes[fn_id].name = name_value.clone();
        self.scopes[fn_id].header_to = header_to;
        self.scopes[fn_id].indent = line.indent as i32;
        let sig_end = if (colon as usize) < line.end {
            self.tokens.get(colon as usize).map(|t| t.from).unwrap_or(line.to)
        } else {
            line.to
        };
        let signature = clip(&collapse(self.code.get(from..sig_end).unwrap_or("")), 300);
        let mut extra = BindingExtra {
            signature: Some(signature),
            scope: Some(fn_id),
            ..Default::default()
        };
        if arrow >= 0 {
            let ret = self.src(arrow as usize + 1, colon as usize, 200);
            if !ret.is_empty() {
                extra.returns = Some(ret);
            }
        }
        if let Some(doc) = self.doc_at(index + 1, line.indent as i32) {
            extra.doc = Some(doc);
        }
        if !decorators.is_empty() {
            extra.decorators = decorators.to_vec();
        }
        let binding_id = self.bind_token(scope, name_tok, BindingKind::Function, extra);
        self.scopes[fn_id].binding = binding_id;
        if self.scopes.get(scope).map(|sc| sc.kind) == Some(ScopeKind::Class) {
            self.scopes[fn_id].method_of = Some(scope);
        }
        let params = if close >= 0 {
            let open_depth = self.tokens.get(open).map(|t| t.depth + 1).unwrap_or(0);
            self.parse_params(open + 1, close as usize, open_depth, fn_id, false)
        } else {
            Vec::new()
        };
        if let (Some(first), Some(method_of)) = (params.first().copied(), self.scopes[fn_id].method_of) {
            let first_star = self.bindings.get(first).and_then(|b| b.extra.star).is_some();
            if !first_star && !decorators.iter().any(|d| d == "staticmethod") {
                if let Some(binding) = self.bindings.get_mut(first) {
                    binding.extra.of_class = Some(method_of);
                    if decorators.iter().any(|d| d == "classmethod")
                        || IMPLICIT_CLASSMETHODS.contains(&name_value.as_str())
                    {
                        binding.extra.is_class_ref = true;
                    }
                }
            }
        }
        Some(fn_id)
    }

    fn parse_class(&mut self, index: usize, s: usize, scope: ScopeId, decorators: &[String]) -> Option<ScopeId> {
        let line = self.lines.get(index)?.clone();
        if !self.is_name_any(s + 1) {
            return None;
        }
        let name_tok = s + 1;
        let mut bases = Vec::new();
        let mut type_params = Vec::new();
        let open = if self.is_op(s + 2, "[") {
            let close = self.pair(s + 2).unwrap_or(line.end);
            let open_depth = self.tokens.get(s + 2).map(|t| t.depth + 1).unwrap_or(0);
            for (from, to) in self.split_at(s + 3, close, open_depth, ",") {
                if let Some(tok) = (from..to).find(|&k| self.is_name_any(k) && !is_keyword(&self.tokens[k].value)) {
                    type_params.push(self.tokens[tok].value.clone());
                }
            }
            close + 1
        } else {
            s + 2
        };
        let mut after = open;
        if self.is_op(open, "(") {
            let close = self.pair(open).unwrap_or(line.end);
            let open_depth = self.tokens.get(open).map(|t| t.depth + 1).unwrap_or(0);
            for (from, to) in self.split_at(open + 1, close, open_depth, ",") {
                if self.is_op(from + 1, "=") || self.is_op(from, "*") || self.is_op(from, "**") {
                    continue;
                }
                bases.push(self.src(from, to, 120));
            }
            after = close + 1;
        }
        let mut colon = self.find_op(after, line.end, 0, ":");
        if colon < 0 {
            colon = line.end as isize;
        }
        let header_to = if (colon as usize) < line.end {
            self.tokens.get(colon as usize).map(|t| t.to).unwrap_or(line.to)
        } else {
            line.to
        };
        let from = self.tokens.get(s)?.from;
        let cls_id = self.new_scope(ScopeKind::Class, scope, from);
        let name_value = self.tokens.get(name_tok)?.value.clone();
        self.scopes[cls_id].name = name_value;
        self.scopes[cls_id].header_to = header_to;
        self.scopes[cls_id].indent = line.indent as i32;
        self.scopes[cls_id].bases = bases;
        self.scopes[cls_id].type_params = type_params;
        let sig_end = if (colon as usize) < line.end {
            self.tokens.get(colon as usize).map(|t| t.from).unwrap_or(line.to)
        } else {
            line.to
        };
        let signature = clip(&collapse(self.code.get(from..sig_end).unwrap_or("")), 300);
        let mut extra = BindingExtra {
            signature: Some(signature),
            scope: Some(cls_id),
            ..Default::default()
        };
        if let Some(doc) = self.doc_at(index + 1, line.indent as i32) {
            extra.doc = Some(doc);
        }
        if !decorators.is_empty() {
            extra.decorators = decorators.to_vec();
        }
        let binding_id = self.bind_token(scope, name_tok, BindingKind::Class, extra);
        self.scopes[cls_id].binding = binding_id;
        Some(cls_id)
    }

    fn dotted(&self, k: usize, end: usize) -> (Vec<Segment>, usize) {
        let mut segments = Vec::new();
        let mut cursor = k;
        while cursor < end {
            let Some(token) = self.tokens.get(cursor) else { break };
            if token.kind != TokKind::Name || is_keyword(&token.value) {
                break;
            }
            segments.push(Segment {
                name: token.value.clone(),
                from: token.from,
                to: token.to,
            });
            if !self.is_op(cursor + 1, ".") {
                return (segments, cursor + 1);
            }
            cursor += 2;
        }
        (segments, cursor)
    }

    fn import_spec(&self, mut spec: ImportSpec) -> ImportSpec {
        let (line, column) = self.position(spec.offset);
        spec.line = line;
        spec.column = column;
        spec
    }

    fn parse_import(&mut self, s: usize, e: usize, scope: ScopeId, line: &Line) {
        let range_from = line.from;
        let range_to = line.to;
        if self.is_name(s, "import") {
            for (from, to) in self.split_at(s + 1, e, 0, ",") {
                let (segments, next) = self.dotted(from, to);
                if segments.is_empty() {
                    continue;
                }
                let alias_tok = if self.is_name(next, "as") && self.is_name_any(next + 1) {
                    Some(next + 1)
                } else {
                    None
                };
                let bound_tok = alias_tok.unwrap_or(from);
                let module = segments.iter().map(|seg| seg.name.as_str()).collect::<Vec<_>>().join(".");
                let offset = self.tokens.get(bound_tok).map(|t| t.from).unwrap_or(0);
                let bound = self.tokens.get(bound_tok).map(|t| t.value.clone()).unwrap_or_default();
                let mut spec = self.import_spec(ImportSpec {
                    kind: ImportKind::Import,
                    module,
                    level: 0,
                    name: None,
                    alias: None,
                    bound,
                    offset,
                    line: 0,
                    column: 0,
                    segments,
                    name_from: None,
                    alias_from: None,
                    from: range_from,
                    to: range_to,
                });
                if let Some(alias_tok) = alias_tok {
                    if let Some(tok) = self.tokens.get(alias_tok) {
                        spec.alias = Some(tok.value.clone());
                        spec.alias_from = Some(tok.from);
                    }
                }
                let spec_index = self.imports.len();
                self.imports.push(spec);
                let mut extra = BindingExtra::default();
                extra.import = Some(spec_index);
                self.bind_token(scope, bound_tok, BindingKind::Import, extra);
            }
            return;
        }
        let mut k = s + 1;
        let mut level = 0u32;
        while self.is_op(k, ".") || self.is_op(k, "...") {
            if let Some(tok) = self.tokens.get(k) {
                level += tok.value.len() as u32;
            }
            k += 1;
        }
        let (segments, next) = self.dotted(k, e);
        if !self.is_name(next, "import") {
            return;
        }
        let mut a = next + 1;
        let mut z = e;
        let mut depth = 0usize;
        if self.is_op(a, "(") {
            depth = self.tokens.get(a).map(|t| t.depth + 1).unwrap_or(1);
            z = self.pair(a).unwrap_or(e);
            a += 1;
        }
        let module = segments.iter().map(|seg| seg.name.as_str()).collect::<Vec<_>>().join(".");
        for (from, to) in self.split_at(a, z, depth, ",") {
            if self.is_op(from, "*") {
                let offset = self.tokens.get(from).map(|t| t.from).unwrap_or(0);
                let spec = self.import_spec(ImportSpec {
                    kind: ImportKind::From,
                    module: module.clone(),
                    level,
                    name: Some("*".to_string()),
                    alias: None,
                    bound: String::new(),
                    offset,
                    line: 0,
                    column: 0,
                    segments: segments.clone(),
                    name_from: Some(offset),
                    alias_from: None,
                    from: range_from,
                    to: range_to,
                });
                self.imports.push(spec);
                continue;
            }
            if !self.is_name_any(from) {
                continue;
            }
            let alias_tok = if self.is_name(from + 1, "as") && from + 2 < to && self.is_name_any(from + 2) {
                Some(from + 2)
            } else {
                None
            };
            let bound_tok = alias_tok.unwrap_or(from);
            let name_value = self.tokens.get(from).map(|t| t.value.clone()).unwrap_or_default();
            let offset = self.tokens.get(bound_tok).map(|t| t.from).unwrap_or(0);
            let bound = self.tokens.get(bound_tok).map(|t| t.value.clone()).unwrap_or_default();
            let name_from = self.tokens.get(from).map(|t| t.from);
            let mut spec = self.import_spec(ImportSpec {
                kind: ImportKind::From,
                module: module.clone(),
                level,
                name: Some(name_value),
                alias: None,
                bound,
                offset,
                line: 0,
                column: 0,
                segments: segments.clone(),
                name_from,
                alias_from: None,
                from: range_from,
                to: range_to,
            });
            if let Some(alias_tok) = alias_tok {
                if let Some(tok) = self.tokens.get(alias_tok) {
                    spec.alias = Some(tok.value.clone());
                    spec.alias_from = Some(tok.from);
                }
            }
            let spec_index = self.imports.len();
            self.imports.push(spec);
            let mut extra = BindingExtra::default();
            extra.import = Some(spec_index);
            self.bind_token(scope, bound_tok, BindingKind::Import, extra);
        }
    }

    fn value_extra(&self, s: usize, e: usize, role: Role) -> BindingExtra {
        if e <= s {
            return BindingExtra::default();
        }
        let from = self.tokens.get(s).map(|t| t.from);
        let to = self.tokens.get(e - 1).map(|t| t.to);
        let init = self.src(s, e, 200);
        BindingExtra {
            init_expr: if init.is_empty() { None } else { Some(init) },
            role: Some(role),
            value_from: from,
            value_to: to,
            ..Default::default()
        }
    }

    fn bind_targets(
        &mut self,
        s: usize,
        e: usize,
        depth: usize,
        scope: ScopeId,
        kind: BindingKind,
        value: &BindingExtra,
        type_expr: Option<String>,
    ) {
        let mut names = Vec::new();
        let mut attrs_list = Vec::new();
        {
            let mut attrs_opt = Some(&mut attrs_list);
            self.parse_targets(s, e, depth, &[], &mut names, &mut attrs_opt);
        }
        for (token, unpack, star) in names {
            let mut extra = value.clone();
            if !unpack.is_empty() {
                extra.unpack = unpack;
            }
            if star {
                extra.star = Some(Star::One);
            }
            if let Some(ref t) = type_expr {
                if extra.unpack.is_empty() && !star && !t.is_empty() {
                    extra.type_expr = Some(t.clone());
                } else if star {
                    extra.type_expr = Some("list".to_string());
                }
            } else if star {
                extra.type_expr = Some("list".to_string());
            }
            self.bind_token(scope, token, kind, extra);
        }
        for (owner, name, unpack) in attrs_list {
            let mut extra = value.clone();
            if !unpack.is_empty() {
                extra.unpack = unpack;
            }
            if let Some(ref t) = type_expr {
                if extra.unpack.is_empty() && !t.is_empty() {
                    extra.type_expr = Some(t.clone());
                }
            }
            self.attrs.push(PendingAttr {
                owner,
                name,
                extra,
            });
        }
    }

    fn parse_for(&mut self, s: usize, e: usize, scope: ScopeId, depth: usize, kind: BindingKind) -> usize {
        let mut in_at = -1isize;
        for k in (s + 1)..e {
            if self.is_name(k, "in") && self.tokens.get(k).map(|t| t.depth) == Some(depth) {
                in_at = k as isize;
                break;
            }
        }
        if in_at < 0 {
            return e;
        }
        let in_at = in_at as usize;
        let mut end = e;
        for k in (in_at + 1)..e {
            let Some(token) = self.tokens.get(k) else { break };
            if token.depth != depth {
                continue;
            }
            if (token.kind == TokKind::Name && matches!(token.value.as_str(), "for" | "if" | "async"))
                || (token.kind == TokKind::Op && token.value == ":")
            {
                end = k;
                break;
            }
        }
        let value = self.value_extra(in_at + 1, end, Role::Iter);
        self.bind_targets(s + 1, in_at, depth, scope, kind, &value, None);
        end
    }

    fn find_as(&self, s: usize, e: usize, depth: usize) -> isize {
        for k in s..e.min(self.tokens.len()) {
            if self.is_name(k, "as") && self.tokens.get(k).map(|t| t.depth) == Some(depth) {
                return k as isize;
            }
        }
        -1
    }

    fn parse_with(&mut self, s: usize, e: usize, scope: ScopeId, async_: bool) {
        let mut a = s + 1;
        let z = self.find_op(a, e, 0, ":");
        let mut z = if z < 0 { e } else { z as usize };
        let mut depth = 0usize;
        if self.is_op(a, "(")
            && self.pair(a) == Some(z.saturating_sub(1))
            && self.find_as(a + 1, z.saturating_sub(1), self.tokens.get(a).map(|t| t.depth + 1).unwrap_or(1)) >= 0
        {
            depth = self.tokens.get(a).map(|t| t.depth + 1).unwrap_or(1);
            a += 1;
            z = z.saturating_sub(1);
        }
        for (from, to) in self.split_at(a, z, depth, ",") {
            let as_idx = self.find_as(from, to, depth);
            if as_idx < 0 {
                continue;
            }
            let as_idx = as_idx as usize;
            let value = self.value_extra(
                from,
                as_idx,
                if async_ { Role::AsyncEnter } else { Role::Enter },
            );
            self.bind_targets(as_idx + 1, to, depth, scope, BindingKind::With, &value, None);
        }
    }

    fn parse_except(&mut self, s: usize, e: usize, scope: ScopeId) {
        let start = if self.is_op(s + 1, "*") { s + 2 } else { s + 1 };
        let as_idx = self.find_as(start, e, 0);
        if as_idx < 0 || !self.is_name_any(as_idx as usize + 1) {
            return;
        }
        let as_idx = as_idx as usize;
        let type_text = self.src(start, as_idx, 120);
        let mut inner = type_text.as_str();
        if inner.starts_with('(') && inner.ends_with(')') && inner.len() >= 2 {
            inner = &inner[1..inner.len() - 1];
        }
        let types: Vec<String> = inner
            .split(',')
            .map(|part| part.trim().to_string())
            .filter(|part| !part.is_empty())
            .collect();
        let mut extra = BindingExtra::default();
        if !types.is_empty() {
            extra.type_expr = Some(if types.len() == 1 {
                types[0].clone()
            } else {
                format!("Union[{}]", types.join(", "))
            });
        }
        self.bind_token(scope, as_idx + 1, BindingKind::Except, extra);
    }

    fn parse_case(&mut self, s: usize, e: usize, scope: ScopeId) {
        let mut end = self.find_op(s + 1, e, 0, ":");
        if end < 0 {
            end = e as isize;
        }
        let end = end as usize;
        for k in (s + 1)..end {
            let Some(token) = self.tokens.get(k).cloned() else { break };
            if token.kind != TokKind::Name {
                continue;
            }
            if token.value == "if" && token.depth == 0 {
                break;
            }
            if PATTERN_WORDS.contains(&token.value.as_str()) {
                continue;
            }
            let next = self.tokens.get(k + 1);
            let prev = if k > 0 { self.tokens.get(k - 1) } else { None };
            if next.is_some_and(|t| t.kind == TokKind::Op && matches!(t.value.as_str(), "(" | "." | "="))
                || prev.is_some_and(|t| t.kind == TokKind::Op && t.value == ".")
            {
                continue;
            }
            let mut extra = BindingExtra::default();
            if prev.is_some_and(|t| t.kind == TokKind::Name && t.value == "as")
                && self.is_op(k.saturating_sub(2), ")")
            {
                let mut open = k.saturating_sub(2);
                while open > s && self.pair(open) != Some(k.saturating_sub(2)) {
                    open -= 1;
                }
                if open > 0 && self.is_name_any(open - 1) {
                    extra.type_expr = self.tokens.get(open - 1).map(|t| t.value.clone());
                }
            }
            self.bind_token(scope, k, BindingKind::Match, extra);
        }
    }

    fn parse_names(&self, s: usize, e: usize) -> Vec<String> {
        let mut out = Vec::new();
        for k in s..e {
            if let Some(token) = self.tokens.get(k) {
                if token.kind == TokKind::Name {
                    out.push(token.value.clone());
                }
            }
        }
        out
    }

    fn parse_assignment(&mut self, s: usize, e: usize, scope: ScopeId) {
        let mut eqs: Vec<usize> = Vec::new();
        let mut colon: isize = -1;
        for k in s..e {
            let Some(token) = self.tokens.get(k) else { break };
            if token.depth != 0 || token.kind == TokKind::Str {
                continue;
            }
            if token.kind == TokKind::Name && token.value == "lambda" {
                break;
            }
            if token.kind == TokKind::Op && token.value == "=" {
                eqs.push(k);
            } else if token.kind == TokKind::Op && token.value == ":" && colon < 0 && eqs.is_empty() {
                colon = k as isize;
            }
        }
        if colon > s as isize {
            let colon = colon as usize;
            let ann_end = eqs.first().copied().unwrap_or(e);
            let value = if !eqs.is_empty() {
                self.value_extra(eqs[0] + 1, e, Role::Value)
            } else {
                BindingExtra::default()
            };
            let ann = self.src(colon + 1, ann_end, 200);
            self.bind_targets(
                s,
                colon,
                0,
                scope,
                BindingKind::Var,
                &value,
                if ann.is_empty() { None } else { Some(ann) },
            );
            return;
        }
        if eqs.is_empty() {
            return;
        }
        let last = *eqs.last().unwrap();
        let value = self.value_extra(last + 1, e, Role::Value);
        let type_expr = self.literal_type(last + 1, e);
        let mut from = s;
        for eq in eqs {
            self.bind_targets(from, eq, 0, scope, BindingKind::Var, &value, type_expr.clone());
            from = eq + 1;
        }
    }

    /// Meaningful simple `return <expr>` candidates of a function without a
    /// return annotation. Candidates are evaluated only when a caller needs
    /// the inferred type, capped so huge functions stay cheap and unions do
    /// not grow without bound.
    fn parse_return(&mut self, s: usize, e: usize, scope: ScopeId) {
        const MAX_RETURN_CANDIDATES: usize = 4;
        if self.scopes.get(scope).map(|sc| sc.kind) != Some(ScopeKind::Function) {
            return;
        }
        let Some(binding) = self.scopes.get(scope).and_then(|sc| sc.binding) else {
            return;
        };
        let from = s + 1;
        if from >= e {
            return;
        }
        let expr = self.src(from, e, 200);
        if expr.is_empty() || expr == "None" || expr == "..." {
            return;
        }
        let at = self.tokens.get(from).map(|t| t.from);
        if let Some(b) = self.bindings.get_mut(binding) {
            if b.extra.returns.is_some()
                || b.extra.return_exprs.len() >= MAX_RETURN_CANDIDATES
                || b.extra.return_exprs.iter().any(|candidate| candidate.expr == expr)
            {
                return;
            }
            b.extra.return_exprs.push(ReturnExpr { expr, at });
        }
    }

    /// PEP 695 type alias: `type Alias[T] = Target`. The right-hand side is
    /// kept as the initializer so aliases to classes navigate like the class.
    fn parse_type_alias(&mut self, s: usize, e: usize, scope: ScopeId) {
        let Some(name_tok) = (s + 1 < e && self.is_name_any(s + 1)).then_some(s + 1) else {
            return;
        };
        let mut eq = None;
        for k in (s + 2)..e {
            if self.tokens.get(k).is_some_and(|t| t.kind == TokKind::Op && t.value == "=" && t.depth == 0) {
                eq = Some(k);
                break;
            }
        }
        let Some(eq) = eq else { return };
        let from = eq + 1;
        if from >= e {
            return;
        }
        let init = self.src(from, e, 200);
        if init.is_empty() {
            return;
        }
        let extra = BindingExtra {
            init_expr: Some(init),
            value_from: self.tokens.get(from).map(|t| t.from),
            value_to: self.tokens.get(e - 1).map(|t| t.to),
            ..Default::default()
        };
        self.bind_token(scope, name_tok, BindingKind::Var, extra);
    }

    fn expr_end(&self, k: usize, e: usize, depth: usize) -> usize {
        for j in k..e {
            let Some(token) = self.tokens.get(j) else { break };
            if token.depth < depth || (token.depth == depth && token.kind == TokKind::Op && token.value == ",") {
                return j;
            }
        }
        e
    }

    fn scan_expressions(&mut self, s: usize, e: usize, block: ScopeId) {
        let mut open: Vec<(ScopeId, usize)> = Vec::new();
        let mut k = s;
        while k < e {
            while open.last().is_some_and(|(_, end)| k >= *end) {
                open.pop();
            }
            let current = open.last().map(|(scope, _)| *scope).unwrap_or(block);
            let Some(token) = self.tokens.get(k).cloned() else { break };
            if token.kind == TokKind::Op && matches!(token.value.as_str(), "(" | "[" | "{") {
                let close = self.pair(k).unwrap_or(e).min(e);
                let inner = token.depth + 1;
                let mut first_for = None;
                for j in (k + 1)..close {
                    if self.tokens.get(j).map(|t| t.depth) == Some(inner) && self.is_name(j, "for") {
                        first_for = Some(j);
                        break;
                    }
                }
                if let Some(first_for) = first_for {
                    let to = if close < self.tokens.len() {
                        self.tokens.get(close).map(|t| t.to).unwrap_or(self.text.len())
                    } else {
                        self.text.len()
                    };
                    let scope = self.new_scope(ScopeKind::Comprehension, current, token.from);
                    self.scopes[scope].to = to;
                    let mut j = first_for;
                    while j < close {
                        if self.tokens.get(j).map(|t| t.depth) == Some(inner) && self.is_name(j, "for") {
                            j = self.parse_for(j, close, scope, inner, BindingKind::Comprehension);
                        } else {
                            j += 1;
                        }
                    }
                    open.push((scope, close + 1));
                }
            } else if token.kind == TokKind::Name && token.value == "lambda" {
                let colon = self.find_op(k + 1, e, token.depth, ":");
                if colon >= 0 {
                    let colon = colon as usize;
                    let end = self.expr_end(colon + 1, e, token.depth);
                    let scope = self.new_scope(ScopeKind::Lambda, current, token.from);
                    let to = if end < e {
                        self.tokens.get(end).map(|t| t.from).unwrap_or(self.text.len())
                    } else {
                        self.tokens.get(e.saturating_sub(1)).map(|t| t.to).unwrap_or(self.text.len())
                    };
                    self.scopes[scope].to = to;
                    self.parse_params(k + 1, colon, token.depth, scope, true);
                    open.push((scope, end));
                }
            } else if token.kind == TokKind::Op && token.value == ":=" && k > 0 && self.is_name_any(k - 1) {
                let mut target = current;
                while self.scopes.get(target).map(|s| s.kind) == Some(ScopeKind::Comprehension) {
                    match self.scopes.get(target).and_then(|s| s.parent) {
                        Some(parent) => target = parent,
                        None => break,
                    }
                }
                let end = self.expr_end(k + 1, e, token.depth);
                let mut extra = self.value_extra(k + 1, end, Role::Value);
                extra.type_expr = self.literal_type(k + 1, end);
                self.bind_token(target, k - 1, BindingKind::Walrus, extra);
            }
            k += 1;
        }
    }

    fn decorator_name(&self, s: usize, e: usize) -> String {
        let (segments, _) = self.dotted(s + 1, e);
        segments.iter().map(|seg| seg.name.as_str()).collect::<Vec<_>>().join(".")
    }

    fn find_name(&self, s: usize, e: usize, value: &str) -> isize {
        for k in s..e {
            if self.is_name(k, value) && self.tokens.get(k).map(|t| t.depth) == Some(0) {
                return k as isize;
            }
        }
        -1
    }

    fn attach_attributes(&mut self, module: ScopeId) {
        let pending = std::mem::take(&mut self.attrs);
        for item in pending {
            let Some(owner_tok) = self.tokens.get(item.owner).cloned() else { continue };
            let Some(owner_binding) = lookup_binding_parts(&self.scopes, &self.bindings, module, &owner_tok.value, owner_tok.from) else {
                continue;
            };
            let owner_kind = self.bindings.get(owner_binding).map(|b| b.kind);
            if owner_kind != Some(BindingKind::Param) {
                continue;
            }
            let Some(cls) = self.bindings.get(owner_binding).and_then(|b| b.extra.of_class) else {
                continue;
            };
            if self.scopes.get(cls).map(|s| s.kind) != Some(ScopeKind::Class) {
                continue;
            }
            let Some(name_tok) = self.tokens.get(item.name).cloned() else { continue };
            let (line, column) = self.position(name_tok.from);
            let id = self.bindings.len();
            self.bindings.push(Binding {
                name: name_tok.value,
                kind: BindingKind::Attribute,
                offset: name_tok.from,
                line,
                column,
                extra: item.extra,
            });
            self.scopes[cls].attrs.push(id);
        }
    }
}

/// Internal helper for attach_attributes before Analysis exists.
fn lookup_binding_parts(
    scopes: &[Scope],
    bindings: &[Binding],
    module: ScopeId,
    name: &str,
    offset: usize,
) -> Option<BindingId> {
    let innermost = scope_in_parts(scopes, module, offset);
    let mut scope = Some(innermost);
    while let Some(id) = scope {
        let sc = scopes.get(id)?;
        if sc.kind == ScopeKind::Class && id != innermost {
            scope = sc.parent;
            continue;
        }
        if sc.globals.iter().any(|g| g == name) {
            return pick_parts(scopes, bindings, module, name, offset);
        }
        if !sc.nonlocals.iter().any(|n| n == name) {
            if let Some(found) = pick_parts(scopes, bindings, id, name, offset) {
                return Some(found);
            }
        }
        scope = sc.parent;
    }
    None
}

fn has_header(scopes: &[Scope], id: ScopeId) -> bool {
    matches!(scopes.get(id).map(|s| s.kind), Some(ScopeKind::Function | ScopeKind::Class))
}

fn scope_in_parts(scopes: &[Scope], root: ScopeId, offset: usize) -> ScopeId {
    let mut scope = root;
    loop {
        let mut next = None;
        if let Some(current) = scopes.get(scope) {
            for &child in &current.children {
                let Some(child_scope) = scopes.get(child) else { continue };
                if offset < child_scope.from || offset >= child_scope.to {
                    continue;
                }
                if has_header(scopes, child) && offset < child_scope.header_to {
                    continue;
                }
                next = Some(child);
                break;
            }
        }
        match next {
            Some(child) => scope = child,
            None => return scope,
        }
    }
}

fn pick_parts(
    scopes: &[Scope],
    bindings: &[Binding],
    scope: ScopeId,
    name: &str,
    offset: usize,
) -> Option<BindingId> {
    let mut first = None;
    let mut before = None;
    let Some(sc) = scopes.get(scope) else { return None };
    for &binding_id in &sc.bindings {
        let Some(binding) = bindings.get(binding_id) else { continue };
        if binding.name != name {
            continue;
        }
        if let Some(value_from) = binding.extra.value_from {
            let value_to = binding.extra.value_to.unwrap_or(0);
            if offset >= value_from && offset < value_to {
                continue;
            }
        }
        if first.is_none() {
            first = Some(binding_id);
        }
        if binding.offset <= offset {
            before = Some(binding_id);
        }
    }
    before.or(first)
}

pub fn analyze(text: &str) -> Analysis {
    let lexed = lex(text);
    let starts = line_starts(text);
    let mut b = Builder {
        text: text.to_string(),
        code: lexed.code,
        blank: lexed.blank,
        tokens: lexed.tokens,
        pairs: lexed.pairs,
        lines: lexed.lines,
        scopes: Vec::new(),
        bindings: Vec::new(),
        imports: Vec::new(),
        attrs: Vec::new(),
        starts,
    };
    let module = 0usize;
    b.scopes.push(Scope {
        kind: ScopeKind::Module,
        name: String::new(),
        from: 0,
        to: text.len(),
        header_to: 0,
        indent: -1,
        parent: None,
        children: Vec::new(),
        bindings: Vec::new(),
        globals: Vec::new(),
        nonlocals: Vec::new(),
        bases: Vec::new(),
        type_params: Vec::new(),
        attrs: Vec::new(),
        method_of: None,
        binding: None,
    });
    let mut blocks: Vec<ScopeId> = vec![module];
    let mut decorators: Vec<String> = Vec::new();
    let mut previous_to = 0usize;
    let line_count = b.lines.len();
    for index in 0..line_count {
        let line = b.lines[index].clone();
        while blocks.len() > 1 {
            let top = *blocks.last().unwrap();
            let top_indent = b.scopes.get(top).map(|s| s.indent).unwrap_or(-1);
            if line.indent as i64 <= top_indent as i64 {
                let popped = blocks.pop().unwrap();
                if let Some(scope) = b.scopes.get_mut(popped) {
                    scope.to = previous_to;
                }
            } else {
                break;
            }
        }
        previous_to = line.to;
        let scope = *blocks.last().unwrap();
        let s = line.start;
        let e = line.end;
        if s >= e || s >= b.tokens.len() {
            continue;
        }
        b.scan_expressions(s, e, scope);
        if b.is_op(s, "@") {
            let name = b.decorator_name(s, e);
            decorators.push(name);
            continue;
        }
        let head = b.tokens.get(s).cloned();
        let keyword = head
            .as_ref()
            .filter(|t| t.kind == TokKind::Name)
            .map(|t| t.value.clone())
            .unwrap_or_default();
        let second_is = |value: &str| b.is_name(s + 1, value);
        if keyword == "def" || (keyword == "async" && second_is("def")) {
            if let Some(fn_id) = b.parse_def(index, s, scope, &decorators) {
                blocks.push(fn_id);
            }
        } else if keyword == "class" {
            if let Some(cls_id) = b.parse_class(index, s, scope, &decorators) {
                blocks.push(cls_id);
            }
        } else if keyword == "import"
            || (keyword == "from" && e - s > 2 && b.find_name(s, e, "import") > 0)
        {
            b.parse_import(s, e, scope, &line);
        } else if keyword == "global" {
            let names = b.parse_names(s + 1, e);
            if let Some(sc) = b.scopes.get_mut(scope) {
                sc.globals.extend(names);
            }
        } else if keyword == "nonlocal" {
            let names = b.parse_names(s + 1, e);
            if let Some(sc) = b.scopes.get_mut(scope) {
                sc.nonlocals.extend(names);
            }
        } else if keyword == "return" {
            b.parse_return(s, e, scope);
        } else if keyword == "type"
            && b.is_name_any(s + 1)
            && (b.is_op(s + 2, "=") || b.is_op(s + 2, "["))
        {
            b.parse_type_alias(s, e, scope);
        } else if keyword == "for" || (keyword == "async" && second_is("for")) {
            let start = if keyword == "for" { s } else { s + 1 };
            b.parse_for(start, e, scope, 0, BindingKind::For);
        } else if keyword == "with" || (keyword == "async" && second_is("with")) {
            let start = if keyword == "with" { s } else { s + 1 };
            b.parse_with(start, e, scope, keyword == "async");
        } else if keyword == "except" {
            b.parse_except(s, e, scope);
        } else if keyword == "case"
            && b.is_op(e - 1, ":")
            && !b.is_op(s + 1, "=")
            && !b.is_op(s + 1, ".")
        {
            b.parse_case(s, e, scope);
        } else if ((keyword == "match" || keyword == "case") && !b.is_op(e - 1, ":"))
            || (!COMPOUND.contains(&keyword.as_str()) && !STATEMENT_WORDS.contains(&keyword.as_str()))
        {
            b.parse_assignment(s, e, scope);
        }
        decorators.clear();
    }
    while blocks.len() > 1 {
        let popped = blocks.pop().unwrap();
        if let Some(scope) = b.scopes.get_mut(popped) {
            scope.to = previous_to.max(text.len());
        }
    }
    b.attach_attributes(module);
    let mut scope_order: Vec<ScopeId> = (0..b.scopes.len()).collect();
    scope_order.sort_by(|&a, &c| {
        let sa = &b.scopes[a];
        let sc = &b.scopes[c];
        let by_from = sa.from.cmp(&sc.from);
        if by_from != std::cmp::Ordering::Equal {
            return by_from;
        }
        match (sa.kind == ScopeKind::Module, sc.kind == ScopeKind::Module) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => std::cmp::Ordering::Equal,
        }
    });
    let doc = b.doc_at(0, -1);
    Analysis {
        text: b.text,
        blank: b.blank,
        code: b.code,
        tokens: b.tokens,
        pairs: b.pairs,
        lines: b.lines,
        scopes: b.scopes,
        bindings: b.bindings,
        scope_order,
        module,
        imports: b.imports,
        doc,
        line_starts: b.starts,
    }
}

impl Analysis {
    pub fn position(&self, offset: usize) -> (u32, u32) {
        position_in(&self.text, &self.line_starts, offset)
    }

    pub fn scope_at(&self, offset: usize) -> ScopeId {
        scope_in_parts(&self.scopes, self.module, offset)
    }

    pub fn pick(&self, scope: ScopeId, name: &str, offset: usize) -> Option<BindingId> {
        pick_parts(&self.scopes, &self.bindings, scope, name, offset)
    }

    pub fn lookup_binding(&self, name: &str, offset: usize) -> Option<BindingId> {
        let innermost = self.scope_at(offset);
        let mut scope = Some(innermost);
        while let Some(id) = scope {
            let Some(sc) = self.scopes.get(id) else { return None };
            if sc.kind == ScopeKind::Class && id != innermost {
                scope = sc.parent;
                continue;
            }
            if sc.globals.iter().any(|g| g == name) {
                return self.pick(self.module, name, offset);
            }
            if !sc.nonlocals.iter().any(|n| n == name) {
                if let Some(found) = self.pick(id, name, offset) {
                    return Some(found);
                }
            }
            scope = sc.parent;
        }
        None
    }

    pub fn binding_at(&self, offset: usize) -> Option<BindingId> {
        for &scope_id in &self.scope_order {
            let Some(scope) = self.scopes.get(scope_id) else { continue };
            let end = scope.to.max(scope.from + 1);
            if offset < scope.from || offset >= end {
                continue;
            }
            for &binding in &scope.bindings {
                if self.bindings.get(binding).map(|b| b.offset) == Some(offset) {
                    return Some(binding);
                }
            }
            for &attr in &scope.attrs {
                if self.bindings.get(attr).map(|b| b.offset) == Some(offset) {
                    return Some(attr);
                }
            }
        }
        None
    }

    pub fn find_binding(&self, name: &str, offset: usize) -> Option<BindingId> {
        self.binding_at(offset).or_else(|| self.lookup_binding(name, offset))
    }

    pub fn enclosing_class(&self, offset: usize) -> Option<(ScopeId, Option<ScopeId>)> {
        let mut scope = Some(self.scope_at(offset));
        while let Some(id) = scope {
            let Some(sc) = self.scopes.get(id) else { break };
            if sc.kind == ScopeKind::Class {
                return Some((id, None));
            }
            if sc.kind == ScopeKind::Function {
                if let Some(method_of) = sc.method_of {
                    return Some((method_of, Some(id)));
                }
            }
            scope = sc.parent;
        }
        None
    }

    pub fn top_level(&self, name: &str) -> Vec<BindingId> {
        self.scopes
            .get(self.module)
            .map(|m| {
                m.bindings
                    .iter()
                    .copied()
                    .filter(|id| self.bindings.get(*id).is_some_and(|b| b.name == name))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn module_last_binding(&self, name: &str) -> Option<BindingId> {
        self.scopes
            .get(self.module)?
            .bindings
            .iter()
            .copied()
            .rev()
            .find(|id| self.bindings.get(*id).is_some_and(|b| b.name == name))
    }

    pub fn class_members(&self, cls: ScopeId, name: &str) -> Vec<BindingId> {
        let Some(scope) = self.scopes.get(cls) else { return Vec::new() };
        let mut out: Vec<BindingId> = scope
            .bindings
            .iter()
            .copied()
            .filter(|id| self.bindings.get(*id).is_some_and(|b| b.name == name))
            .collect();
        out.extend(
            scope
                .attrs
                .iter()
                .copied()
                .filter(|id| self.bindings.get(*id).is_some_and(|b| b.name == name)),
        );
        out
    }

    pub fn binding_in_class_scope(&self, binding: BindingId) -> bool {
        self.scope_order.iter().any(|&scope_id| {
            self.scopes.get(scope_id).is_some_and(|scope| {
                scope.kind == ScopeKind::Class && scope.bindings.contains(&binding)
            })
        })
    }

    pub fn inside_method(&self, cls: ScopeId, offset: usize, method: &str) -> bool {
        self.scopes
            .get(cls)
            .map(|scope| {
                scope.children.iter().any(|&child| {
                    self.scopes.get(child).is_some_and(|sc| {
                        sc.kind == ScopeKind::Function
                            && sc.name == method
                            && offset >= sc.from
                            && offset < sc.to
                    })
                })
            })
            .unwrap_or(false)
    }

    pub fn scope_parent(&self, id: ScopeId) -> Option<ScopeId> {
        self.scopes.get(id).and_then(|s| s.parent)
    }

    pub fn scope_kind(&self, id: ScopeId) -> Option<ScopeKind> {
        self.scopes.get(id).map(|s| s.kind)
    }

    pub fn imports_for_cursor(&self, from: usize) -> Option<ImportRef> {
        for (index, spec) in self.imports.iter().enumerate() {
            if from < spec.from || from > spec.to {
                continue;
            }
            if let Some(segment_index) = spec.segments.iter().position(|part| part.from == from) {
                let module = spec.segments[..=segment_index]
                    .iter()
                    .map(|part| part.name.as_str())
                    .collect::<Vec<_>>()
                    .join(".");
                return Some(ImportRef {
                    spec: index,
                    module,
                    level: spec.level,
                    name: None,
                });
            }
            if spec.name_from == Some(from) || spec.alias_from == Some(from) {
                if spec.kind == ImportKind::Import {
                    return Some(ImportRef {
                        spec: index,
                        module: spec.module.clone(),
                        level: 0,
                        name: None,
                    });
                }
                return Some(ImportRef {
                    spec: index,
                    module: spec.module.clone(),
                    level: spec.level,
                    name: spec.name.clone(),
                });
            }
        }
        None
    }
}

fn token_index_at(tokens: &[Token], from: usize) -> Option<usize> {
    let mut low = 0isize;
    let mut high = tokens.len() as isize - 1;
    while low <= high {
        let mid = (low + high) / 2;
        let Some(token) = tokens.get(mid as usize) else { break };
        if token.from == from {
            return Some(mid as usize);
        }
        if token.from < from {
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    None
}

fn open_of(analysis: &Analysis, close: usize) -> Option<usize> {
    let mut j = close;
    while j > 0 {
        j -= 1;
        if analysis.pairs.get(j).copied().flatten() == Some(close) {
            return Some(j);
        }
        if close - j > 4000 {
            break;
        }
    }
    None
}

struct ChainStart {
    start: isize,
    complex: bool,
}

fn chain_start(analysis: &Analysis, end: isize) -> ChainStart {
    let tokens = &analysis.tokens;
    let mut k = end;
    let mut complex = false;
    let element = |k: &mut isize, complex: &mut bool| -> bool {
        loop {
            if *k < 0 {
                return false;
            }
            let Some(token) = tokens.get(*k as usize) else {
                return false;
            };
            if token.kind == TokKind::Name {
                return !is_keyword(&token.value) || matches!(token.value.as_str(), "None" | "True" | "False");
            }
            if token.kind == TokKind::Str || token.kind == TokKind::Num {
                *complex = true;
                while token.kind == TokKind::Str
                    && *k > 0
                    && tokens.get((*k - 1) as usize).is_some_and(|t| t.kind == TokKind::Str)
                {
                    *k -= 1;
                }
                return true;
            }
            if token.kind == TokKind::Op && matches!(token.value.as_str(), ")" | "]" | "}") {
                let Some(open) = open_of(analysis, *k as usize) else {
                    return false;
                };
                *complex = true;
                *k = open as isize;
                let before = if *k > 0 { tokens.get((*k - 1) as usize) } else { None };
                let opener_value = tokens.get(*k as usize).map(|t| t.value.as_str()).unwrap_or("");
                if let Some(before) = before {
                    let callee = if before.kind == TokKind::Name {
                        !is_keyword(&before.value)
                    } else {
                        before.kind == TokKind::Op && matches!(before.value.as_str(), ")" | "]" | "}")
                    };
                    if callee && opener_value != "{" {
                        *k -= 1;
                        continue;
                    }
                    if before.kind == TokKind::Str {
                        *k -= 1;
                        continue;
                    }
                }
                return true;
            }
            return false;
        }
    };
    if !element(&mut k, &mut complex) {
        return ChainStart {
            start: end + 1,
            complex,
        };
    }
    while k > 0 && analysis.tokens.get((k - 1) as usize).is_some_and(|t| t.kind == TokKind::Op && t.value == ".") {
        let keep = k;
        k -= 2;
        if !element(&mut k, &mut complex) {
            k = keep;
            break;
        }
    }
    ChainStart {
        start: k,
        complex,
    }
}

fn line_of_token<'a>(analysis: &'a Analysis, index: usize) -> Option<&'a Line> {
    let mut low = 0isize;
    let mut high = analysis.lines.len() as isize - 1;
    while low <= high {
        let mid = (low + high) / 2;
        let line = analysis.lines.get(mid as usize)?;
        if index < line.start {
            high = mid - 1;
        } else if index >= line.end {
            low = mid + 1;
        } else {
            return Some(line);
        }
    }
    None
}

pub fn cursor_at(analysis: &Analysis, offset_utf16: u32) -> Option<Cursor> {
    let text = &analysis.text;
    let clamped = (offset_utf16 as usize).min(text.encode_utf16().count());
    let mut byte = utf16_to_byte(text, clamped as u32);
    while byte > 0 {
        let Some(prev) = text[..byte].chars().next_back() else { break };
        if is_name_part(prev) {
            byte -= prev.len_utf8();
        } else {
            break;
        }
    }
    let from = byte;
    let mut to = byte;
    while to < text.len() {
        let Some(ch) = text[to..].chars().next() else { break };
        if is_name_part(ch) {
            to += ch.len_utf8();
        } else {
            break;
        }
    }
    if from == to {
        return None;
    }
    let first = text[from..].chars().next()?;
    if !is_name_start(first) {
        return None;
    }
    let (line, column) = position_in(text, &analysis.line_starts, from);
    let mut cursor = Cursor {
        name: text[from..to].to_string(),
        from,
        to,
        line,
        column,
        qualifier: Vec::new(),
        complex_qualifier: false,
        qualifier_expr: None,
        in_comment_or_string: false,
        is_call: false,
        keyword_of: None,
        import_ref: None,
        is_declaration_site: false,
    };
    let tokens = &analysis.tokens;
    let Some(index) = token_index_at(tokens, from) else {
        cursor.in_comment_or_string = true;
        return Some(cursor);
    };
    let Some(token) = tokens.get(index) else {
        cursor.in_comment_or_string = true;
        return Some(cursor);
    };
    if token.kind != TokKind::Name || token.to != to {
        cursor.in_comment_or_string = true;
        return Some(cursor);
    }
    let next = tokens.get(index + 1);
    cursor.is_call = next.is_some_and(|t| t.kind == TokKind::Op && t.value == "(");
    if let Some(logical) = line_of_token(analysis, index) {
        if let Some(head) = tokens.get(logical.start) {
            if head.kind == TokKind::Name && (head.value == "import" || head.value == "from") {
                cursor.import_ref = analysis.imports_for_cursor(from);
            }
        }
    }
    if index > 0
        && tokens.get(index - 1).is_some_and(|t| t.kind == TokKind::Op && t.value == ".")
        && cursor.import_ref.is_none()
    {
        let chain = chain_start(analysis, index as isize - 2);
        if chain.start <= index as isize - 2 && chain.start >= 0 {
            let dot = &tokens[index - 1];
            let start_tok = &tokens[chain.start as usize];
            cursor.complex_qualifier = chain.complex;
            cursor.qualifier_expr = Some(clip(
                &collapse(analysis.code.get(start_tok.from..dot.from).unwrap_or("")),
                200,
            ));
            if !chain.complex {
                let mut k = chain.start as usize;
                while k + 1 < index {
                    if let Some(tok) = tokens.get(k) {
                        cursor.qualifier.push(tok.value.clone());
                    }
                    k += 2;
                }
            }
        }
    }
    if next.is_some_and(|t| t.kind == TokKind::Op && t.value == "=")
        && token.depth > 0
        && cursor.qualifier.is_empty()
        && !cursor.complex_qualifier
    {
        let prev = tokens.get(index - 1);
        if prev.is_some_and(|t| t.kind == TokKind::Op && matches!(t.value.as_str(), "(" | ",")) {
            let mut j = index as isize - 1;
            while j >= 0 {
                let Some(candidate) = tokens.get(j as usize) else { break };
                if candidate.depth < token.depth - 1 {
                    break;
                }
                let closes_after = analysis
                    .pairs
                    .get(j as usize)
                    .copied()
                    .flatten()
                    .map(|close| close >= index)
                    .unwrap_or(true);
                if candidate.depth != token.depth - 1
                    || candidate.kind != TokKind::Op
                    || candidate.value != "("
                    || !closes_after
                {
                    j -= 1;
                    continue;
                }
                let callee = chain_start(analysis, j - 1);
                if callee.start <= j - 1 && callee.start >= 0 {
                    let start_tok = &tokens[callee.start as usize];
                    cursor.keyword_of = Some(clip(
                        &collapse(analysis.code.get(start_tok.from..candidate.from).unwrap_or("")),
                        200,
                    ));
                }
                break;
            }
        }
    }
    cursor.is_declaration_site = analysis.binding_at(from).is_some();
    Some(cursor)
}

// ---------------------------------------------------------------------------
// Type text helpers
// ---------------------------------------------------------------------------

pub fn split_type_args(inner: &str, sep: char) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (i, ch) in inner.char_indices() {
        if matches!(ch, '[' | '(' | '{') {
            depth += 1;
        } else if matches!(ch, ']' | ')' | '}') {
            depth -= 1;
        } else if ch == sep && depth == 0 {
            parts.push(inner[start..i].trim().to_string());
            start = i + ch.len_utf8();
        }
    }
    parts.push(inner[start..].trim().to_string());
    parts.into_iter().filter(|part| !part.is_empty()).collect()
}

pub fn py_generic(ty: &str) -> (String, Vec<String>) {
    let trimmed = ty.trim();
    let bytes = trimmed.as_bytes();
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return (trimmed.to_string(), Vec::new());
    }
    let mut i = 1usize;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.') {
        i += 1;
    }
    let base = trimmed[..i].to_string();
    let mut j = i;
    while j < bytes.len() {
        let ch = trimmed[j..].chars().next().unwrap_or('\0');
        if ch.is_whitespace() {
            j += ch.len_utf8();
        } else {
            break;
        }
    }
    if j < bytes.len() && bytes[j] == b'[' && trimmed.ends_with(']') && trimmed.len() > j + 1 {
        let inner = &trimmed[j + 1..trimmed.len() - 1];
        return (base, split_type_args(inner, ','));
    }
    (trimmed.to_string(), Vec::new())
}

const NONE_TYPES: &[&str] = &["None", "NoneType", "type(None)"];
const WRAPPERS: &[&str] = &[
    "Optional", "Annotated", "ClassVar", "Final", "Required", "NotRequired", "ReadOnly", "InitVar",
];
const ITERABLES: &[&str] = &[
    "list", "List", "set", "Set", "frozenset", "FrozenSet", "Sequence", "MutableSequence",
    "Iterable", "Iterator", "Collection", "AbstractSet", "MutableSet", "Generator",
    "AsyncIterator", "AsyncIterable", "AsyncGenerator", "Deque", "deque", "KeysView",
    "ValuesView", "Reversible", "Container",
];
const MAPPINGS: &[&str] = &[
    "dict", "Dict", "Mapping", "MutableMapping", "DefaultDict", "defaultdict", "OrderedDict",
    "Counter", "ChainMap",
];

pub fn last_segment(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or(name)
}

pub fn py_unwrap_type(ty: &str) -> String {
    let mut current = ty.trim().to_string();
    for _ in 0..8 {
        let chars: Vec<char> = current.chars().collect();
        if chars.len() >= 2 && (chars[0] == '\'' || chars[0] == '"') && chars[chars.len() - 1] == chars[0] {
            let inner: String = chars[1..chars.len() - 1].iter().collect();
            current = inner.trim().to_string();
            continue;
        }
        let union: Vec<String> = split_union_parts(&current)
            .into_iter()
            .filter(|part| !NONE_TYPES.contains(&part.as_str()))
            .collect();
        if union.len() > 1 || (union.len() == 1 && union[0] != current) {
            current = union.first().cloned().unwrap_or(current);
            continue;
        }
        let (base, args) = py_generic(&current);
        let short = last_segment(&base);
        if !args.is_empty() && WRAPPERS.contains(&short) {
            current = args[0].clone();
            continue;
        }
        if !args.is_empty() && short == "Union" {
            current = args
                .iter()
                .find(|arg| !NONE_TYPES.contains(&arg.as_str()))
                .cloned()
                .unwrap_or_else(|| args[0].clone());
            continue;
        }
        return current;
    }
    current
}

/// Top-level `A | B` split that ignores pipes inside brackets and quotes.
fn split_union_parts(text: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut start = 0usize;
    let mut chars = text.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if let Some(active) = quote {
            if ch == '\\' {
                let _ = chars.next();
            } else if ch == active {
                quote = None;
            }
            continue;
        }
        match ch {
            '\'' | '"' => quote = Some(ch),
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => depth -= 1,
            '|' if depth == 0 => {
                parts.push(text[start..index].trim().to_string());
                start = index + 1;
            }
            _ => {}
        }
    }
    parts.push(text[start..].trim().to_string());
    parts.into_iter().filter(|part| !part.is_empty()).collect()
}

/// All non-`None` alternatives of a union/optional type in source order.
/// Wrappers such as Optional/Annotated/ClassVar/Final and quoted forward
/// references are unwrapped recursively; a non-union type yields one entry.
pub fn py_union_types(ty: &str) -> Vec<String> {
    let mut out = Vec::new();
    collect_union_types(ty, &mut out, 0);
    if out.is_empty() {
        out.push(py_unwrap_type(ty));
    }
    out
}

fn collect_union_types(ty: &str, out: &mut Vec<String>, depth: u32) {
    if depth > 8 {
        return;
    }
    let mut current = ty.trim().to_string();
    loop {
        let chars: Vec<char> = current.chars().collect();
        if chars.len() >= 2
            && (chars[0] == '\'' || chars[0] == '"')
            && chars[chars.len() - 1] == chars[0]
        {
            current = chars[1..chars.len() - 1]
                .iter()
                .collect::<String>()
                .trim()
                .to_string();
        } else {
            break;
        }
    }
    if current.is_empty() {
        return;
    }
    let parts = split_union_parts(&current);
    if parts.len() > 1 {
        for part in parts {
            if NONE_TYPES.contains(&part.as_str()) {
                continue;
            }
            collect_union_types(&part, out, depth + 1);
        }
        return;
    }
    let (base, args) = py_generic(&current);
    let short = last_segment(&base);
    if !args.is_empty() && WRAPPERS.contains(&short) {
        collect_union_types(&args[0], out, depth + 1);
        return;
    }
    if !args.is_empty() && short == "Union" {
        for arg in args {
            if NONE_TYPES.contains(&arg.as_str()) {
                continue;
            }
            collect_union_types(&arg, out, depth + 1);
        }
        return;
    }
    if NONE_TYPES.contains(&current.as_str()) {
        return;
    }
    if !out.iter().any(|existing| existing == &current) {
        out.push(current);
    }
}

pub fn py_elem_type(ty: &str) -> Option<String> {
    let unwrapped = py_unwrap_type(ty);
    if unwrapped == "str" {
        return Some("str".to_string());
    }
    let (base, args) = py_generic(&unwrapped);
    let short = last_segment(&base);
    if args.is_empty() {
        return None;
    }
    if ITERABLES.contains(&short) || MAPPINGS.contains(&short) {
        return Some(args[0].clone());
    }
    if short == "tuple" || short == "Tuple" {
        if args[0] == "()" {
            return None;
        }
        return Some(args[0].clone());
    }
    None
}

pub fn py_tuple_elem(ty: &str, index: usize) -> Option<String> {
    let (base, args) = py_generic(&py_unwrap_type(ty));
    let short = last_segment(&base);
    if short != "tuple" && short != "Tuple" {
        return None;
    }
    if args.len() == 2 && args[1] == "..." {
        return Some(args[0].clone());
    }
    args.get(index).cloned()
}
