//! Python document outline without an LSP.
//!
//! Python structure is lines and indentation, so the scanner produces logical
//! lines (physical lines joined inside brackets or after a backslash) with
//! their indentation. Comments and every string form, including triple-quoted
//! docstrings and f-strings with nested quotes, are consumed whole, so code
//! inside them never becomes a symbol. A block stack then separates module,
//! class and function scope; everything in a function body is a local. The TS
//! version this replaces lived in src/features/codeintel/symbols/python.ts.

use super::super::{cap_detail_utf16, ident_char_len, line_starts, outline_position, OutlineSymbol};

const PY_NAME: u8 = 1;
const PY_NUMBER: u8 = 2;
const PY_STRING: u8 = 3;
const PY_OP: u8 = 4;

const PY_KEYWORDS: &[&str] = &[
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
    "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global",
    "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return",
    "try", "while", "with", "yield",
];

/// Blocks that do not open a scope: names bound in an if, try or for body at
/// module level are still module names.
const PY_BLOCK_KEYWORDS: &[&str] = &[
    "if", "elif", "else", "for", "while", "try", "except", "finally", "with",
];

const PY_STRING_PREFIXES: &[&str] = &[
    "r", "u", "b", "br", "rb", "f", "fr", "rf", "t", "tr", "rt", "ur",
];

const PY_OPERATORS_3: &[&str] = &["**=", "//=", ">>=", "<<=", "..."];
const PY_OPERATORS_2: &[&str] = &[
    "**", "//", "<<", ">>", "<=", ">=", "==", "!=", "<>", "->", ":=", "+=", "-=", "*=", "/=",
    "%=", "&=", "|=", "^=", "@=",
];

const PY_TYPE_FACTORIES: &[&str] = &["TypeVar", "ParamSpec", "TypeVarTuple", "NewType"];
const PY_MARKER_DECORATORS: &[&str] = &[
    "property", "cached_property", "staticmethod", "classmethod", "abstractmethod", "overload",
];
const PY_ACCESSOR_DECORATORS: &[&str] = &["setter", "getter", "deleter"];

fn char_at(text: &str, index: usize) -> Option<char> {
    text.get(index..).and_then(|rest| rest.chars().next())
}

/// Index of the quote that opens a string, if `index` starts a string prefix.
fn py_prefixed_quote(text: &str, index: usize, word_end: usize) -> Option<usize> {
    let quote = char_at(text, word_end)?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let prefix = text.get(index..word_end)?.to_lowercase();
    PY_STRING_PREFIXES.contains(&prefix.as_str()).then_some(word_end)
}

/// End of the string literal whose opening quote is at `quote`. Replacement
/// fields of f-strings are scanned as code, so nested quotes (PEP 701) and
/// format specs do not end the literal early.
fn py_string_end(text: &str, quote: usize, raw: bool, formatted: bool) -> usize {
    let mark = char_at(text, quote).unwrap_or('"');
    let triple =
        char_at(text, quote + 1) == Some(mark) && char_at(text, quote + 2) == Some(mark);
    let length = text.len();
    let mut index = quote + if triple { 3 } else { 1 };
    while index < length {
        let Some(ch) = char_at(text, index) else {
            break;
        };
        if ch == mark
            && (!triple
                || (char_at(text, index + 1) == Some(mark)
                    && char_at(text, index + 2) == Some(mark)))
        {
            return index + if triple { 3 } else { 1 };
        }
        // An unterminated one-line string ends at the line end, so a quote
        // typed mid-edit does not swallow the rest of the file.
        if ch == '\n' && !triple {
            return index;
        }
        if ch == '\\' {
            // \N{NAME} escapes contain braces that are not replacement fields.
            if formatted
                && !raw
                && char_at(text, index + 1) == Some('N')
                && char_at(text, index + 2) == Some('{')
            {
                let close = text[index + 3..].find('}').map(|offset| index + 3 + offset);
                index = close.map(|close| close + 1).unwrap_or(length);
            } else {
                index += 1;
                if let Some(next) = char_at(text, index) {
                    index += next.len_utf8();
                }
            }
            continue;
        }
        if formatted && ch == '{' {
            index = if char_at(text, index + 1) == Some('{') {
                index + 2
            } else {
                py_field_end(text, index + 1, mark, triple)
            };
            continue;
        }
        index += ch.len_utf8();
    }
    length
}

/// Index after the "}" closing the f-string replacement field that starts at
/// `index`.
fn py_field_end(text: &str, mut index: usize, mark: char, triple: bool) -> usize {
    let length = text.len();
    let mut depth = 0i32;
    while index < length {
        let Some(ch) = char_at(text, index) else {
            break;
        };
        if ch == '\n' && !triple {
            return index;
        }
        if ch == '"' || ch == '\'' {
            index = py_string_end(text, index, false, false);
            continue;
        }
        let word = ident_char_len(text, index, true);
        if word > 0 {
            let mut word_end = index + word;
            loop {
                let part = ident_char_len(text, word_end, false);
                if part == 0 {
                    break;
                }
                word_end += part;
            }
            if let Some(quote) = py_prefixed_quote(text, index, word_end) {
                let prefix = text[index..quote].to_lowercase();
                index = py_string_end(
                    text,
                    quote,
                    prefix.contains('r'),
                    prefix.contains('f') || prefix.contains('t'),
                );
            } else {
                index = word_end;
            }
            continue;
        }
        if ch == '(' || ch == '[' || ch == '{' {
            depth += 1;
        } else if ch == ')' || ch == ']' {
            depth -= 1;
        } else if ch == '}' {
            if depth <= 0 {
                return index + 1;
            }
            depth -= 1;
        } else if ch == ':' && depth <= 0 {
            // The format spec is literal text that may hold nested fields.
            index += 1;
            while index < length {
                let Some(spec) = char_at(text, index) else {
                    break;
                };
                if spec == '}' {
                    return index + 1;
                }
                if (spec == '\n' && !triple) || spec == mark {
                    return index;
                }
                index = if spec == '{' {
                    py_field_end(text, index + 1, mark, triple)
                } else {
                    index + spec.len_utf8()
                };
            }
            return length;
        }
        index += ch.len_utf8();
    }
    length
}

/// Whether a logical line starts a def/class after an unclosed bracket.
fn py_resync(text: &str, index: usize) -> bool {
    let rest = match text.get(index..) {
        Some(rest) => rest,
        None => return false,
    };
    let word_followed = |word: &str| {
        rest.starts_with(word)
            && rest[word.len()..]
                .chars()
                .next()
                .is_some_and(|ch| ch == ' ' || ch == '\t')
    };
    if word_followed("def") || word_followed("class") {
        return true;
    }
    if rest.starts_with("async") {
        let mut cursor = index + 5;
        let mut skipped = false;
        while let Some(ch) = char_at(text, cursor) {
            if ch == ' ' || ch == '\t' {
                skipped = true;
                cursor += 1;
            } else {
                break;
            }
        }
        if skipped {
            let tail = &text[cursor..];
            let word = if tail.starts_with("def") {
                Some("def")
            } else if tail.starts_with("class") {
                Some("class")
            } else {
                None
            };
            if let Some(word) = word {
                return tail[word.len()..]
                    .chars()
                    .next()
                    .is_some_and(|ch| ch == ' ' || ch == '\t');
            }
        }
    }
    false
}

struct PyLine {
    from: usize,
    to: usize,
    indent: usize,
}

struct PyTokens {
    text: String,
    kind: Vec<u8>,
    start: Vec<usize>,
    end: Vec<usize>,
    lines: Vec<PyLine>,
}

impl PyTokens {
    fn push(&mut self, kind: u8, from: usize, to: usize) {
        self.kind.push(kind);
        self.start.push(from);
        self.end.push(to);
    }

    fn count(&self) -> usize {
        self.kind.len()
    }

    fn text_at(&self, index: usize) -> &str {
        if index < self.count() {
            &self.text[self.start[index]..self.end[index]]
        } else {
            ""
        }
    }

    fn is_op(&self, index: usize, op: &str) -> bool {
        index < self.count()
            && self.kind[index] == PY_OP
            && self.end[index] - self.start[index] == op.len()
            && self.text_at(index) == op
    }

    /// An identifier that can be bound (soft keywords such as match or type
    /// included).
    fn is_plain_name(&self, index: usize) -> bool {
        index < self.count()
            && self.kind[index] == PY_NAME
            && !PY_KEYWORDS.contains(&self.text_at(index))
    }

    fn bracket(&self, index: usize) -> i32 {
        if index >= self.count()
            || self.kind[index] != PY_OP
            || self.end[index] - self.start[index] != 1
        {
            return 0;
        }
        match self.text.as_bytes()[self.start[index]] {
            b'(' | b'[' | b'{' => 1,
            b')' | b']' | b'}' => -1,
            _ => 0,
        }
    }

    /// Index after the bracket group opened at `open`, bounded by `to`.
    fn skip_group(&self, open: usize, to: usize) -> usize {
        let mut depth = 0i32;
        let mut index = open;
        while index < to {
            depth += self.bracket(index);
            if depth <= 0 {
                return index + 1;
            }
            index += 1;
        }
        to
    }

    /// Positions of `op` at bracket depth 0 in [from, to).
    fn find_all(&self, from: usize, to: usize, op: &str, first: bool) -> Vec<usize> {
        let mut found = Vec::new();
        let mut depth = 0i32;
        let mut index = from;
        while index < to {
            let bracket = self.bracket(index);
            if bracket != 0 {
                depth = (depth + bracket).max(0);
            } else if depth == 0 && self.is_op(index, op) {
                found.push(index);
                if first {
                    break;
                }
            }
            index += 1;
        }
        found
    }

    fn find(&self, from: usize, to: usize, op: &str) -> Option<usize> {
        self.find_all(from, to, op, true).first().copied()
    }

    /// [from, to) split at depth-0 occurrences of `op`.
    fn split(&self, from: usize, to: usize, op: &str) -> Vec<(usize, usize)> {
        let mut parts = Vec::new();
        let mut start = from;
        for at in self.find_all(from, to, op, false) {
            parts.push((start, at));
            start = at + 1;
        }
        parts.push((start, to));
        parts
    }

    fn has_name(&self, from: usize, to: usize, name: &str) -> bool {
        let mut index = from;
        while index < to {
            if self.kind.get(index) == Some(&PY_NAME) && self.text_at(index) == name {
                return true;
            }
            index += 1;
        }
        false
    }

    fn compact(&self, from: usize, to: usize) -> String {
        let mut out = String::new();
        let mut previous: Option<usize> = None;
        let mut previous_text = String::new();
        let mut index = from;
        while index < to {
            let text = self.text_at(index);
            if !text.is_empty() {
                let closes = text == ")" || text == "]";
                if let Some(prev) = previous {
                    if self.start[index] > self.end[prev] {
                        let opens = previous_text == "(" || previous_text == "[";
                        if !opens && !closes && text != "," {
                            out.push(' ');
                        }
                    }
                }
                if closes && out.ends_with(',') {
                    out.pop();
                }
                out.push_str(text);
                previous = Some(index);
                previous_text = text.to_string();
            }
            index += 1;
        }
        cap_detail_utf16(&out)
    }
}

fn close_line(tokens: &mut PyTokens, line_from: &mut Option<usize>, indent: usize) {
    if let Some(from) = *line_from {
        if tokens.count() > from {
            tokens.lines.push(PyLine {
                from,
                to: tokens.count(),
                indent,
            });
        }
    }
    *line_from = None;
}

fn push_token(
    tokens: &mut PyTokens,
    line_from: &mut Option<usize>,
    kind: u8,
    from: usize,
    to: usize,
) {
    if line_from.is_none() {
        *line_from = Some(tokens.count());
    }
    tokens.push(kind, from, to);
}

fn tokenize_python(text: &str) -> PyTokens {
    let mut tokens = PyTokens {
        text: text.to_string(),
        kind: Vec::new(),
        start: Vec::new(),
        end: Vec::new(),
        lines: Vec::new(),
    };
    let length = text.len();
    let mut depth = 0i32;
    let mut line_from: Option<usize> = None;
    let mut indent = 0usize;
    let mut line_start = true;
    let mut index = 0usize;
    while index < length {
        if line_start {
            line_start = false;
            let mut width = 0usize;
            while index < length {
                let Some(ch) = char_at(text, index) else {
                    break;
                };
                if ch == ' ' {
                    width += 1;
                    index += 1;
                } else if ch == '\t' {
                    width += 8 - (width % 8);
                    index += 1;
                } else if ch == '\u{000c}' {
                    index += 1;
                } else {
                    break;
                }
            }
            if depth > 0 && py_resync(text, index) {
                close_line(&mut tokens, &mut line_from, indent);
                depth = 0;
            }
            if depth == 0 {
                indent = width;
            }
            continue;
        }
        let Some(ch) = char_at(text, index) else {
            break;
        };
        if ch == '\n' {
            if depth == 0 {
                close_line(&mut tokens, &mut line_from, indent);
            }
            line_start = true;
            index += 1;
            continue;
        }
        if matches!(ch, ' ' | '\t' | '\r' | '\u{000c}' | '\u{feff}') {
            index += ch.len_utf8();
            continue;
        }
        if ch == '#' {
            index = text[index..]
                .find('\n')
                .map(|offset| index + offset)
                .unwrap_or(length);
            continue;
        }
        if ch == '\\' {
            // A backslash before the line end joins the next physical line.
            let next = if char_at(text, index + 1) == Some('\r') {
                index + 2
            } else {
                index + 1
            };
            if next >= length || char_at(text, next) == Some('\n') {
                index = next + 1;
                continue;
            }
        }
        if ch == '"' || ch == '\'' {
            let stop = py_string_end(text, index, false, false);
            push_token(&mut tokens, &mut line_from, PY_STRING, index, stop);
            index = stop;
            continue;
        }
        let word = ident_char_len(text, index, true);
        if word > 0 {
            let mut word_end = index + word;
            loop {
                let part = ident_char_len(text, word_end, false);
                if part == 0 {
                    break;
                }
                word_end += part;
            }
            if let Some(quote) = py_prefixed_quote(text, index, word_end) {
                let prefix = text[index..quote].to_lowercase();
                let stop = py_string_end(
                    text,
                    quote,
                    prefix.contains('r'),
                    prefix.contains('f') || prefix.contains('t'),
                );
                push_token(&mut tokens, &mut line_from, PY_STRING, index, stop);
                index = stop;
            } else {
                push_token(&mut tokens, &mut line_from, PY_NAME, index, word_end);
                index = word_end;
            }
            continue;
        }
        if ch.is_ascii_digit()
            || (ch == '.'
                && char_at(text, index + 1).is_some_and(|next| next.is_ascii_digit()))
        {
            let mut cursor = index + 1;
            while cursor < length {
                let Some(current) = char_at(text, cursor) else {
                    break;
                };
                let previous = text[..cursor]
                    .chars()
                    .next_back()
                    .map(|prev| prev.to_ascii_lowercase())
                    .unwrap_or('\0');
                if (current == '+' || current == '-') && previous == 'e' {
                    cursor += 1;
                } else if current == '.'
                    || current == '_'
                    || ident_char_len(text, cursor, false) > 0
                {
                    cursor += current.len_utf8();
                } else {
                    break;
                }
            }
            push_token(&mut tokens, &mut line_from, PY_NUMBER, index, cursor);
            index = cursor;
            continue;
        }
        let rest = &text[index..];
        let width = if PY_OPERATORS_3.iter().any(|op| rest.starts_with(op)) {
            3
        } else if PY_OPERATORS_2.iter().any(|op| rest.starts_with(op)) {
            2
        } else {
            ch.len_utf8()
        };
        if width == 1 && (ch == '(' || ch == '[' || ch == '{') {
            depth += 1;
        } else if width == 1 && (ch == ')' || ch == ']' || ch == '}') {
            depth = (depth - 1).max(0);
        }
        push_token(&mut tokens, &mut line_from, PY_OP, index, index + width);
        index += width;
    }
    close_line(&mut tokens, &mut line_from, indent);
    tokens
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PyBlockKind {
    Class,
    Def,
    Block,
}

#[derive(Clone, Copy)]
struct PyBlock {
    indent: usize,
    kind: PyBlockKind,
    /// Depth of the symbols declared directly in this scope.
    depth: u32,
}

struct PyOutline {
    line_starts: Vec<usize>,
    symbols: Vec<OutlineSymbol>,
}

impl PyOutline {
    fn new(text: &str) -> Self {
        PyOutline {
            line_starts: line_starts(text),
            symbols: Vec::new(),
        }
    }

    fn emit(
        &mut self,
        t: &PyTokens,
        index: usize,
        kind: &str,
        depth: u32,
        detail: Option<String>,
    ) {
        let name = t.text_at(index).to_string();
        let offset = t.start[index];
        let (line, column, column_utf16) = outline_position(&self.line_starts, &t.text, offset);
        self.symbols.push(OutlineSymbol {
            name,
            kind: kind.to_string(),
            line,
            column,
            column_utf16,
            depth,
            detail: detail.filter(|detail| !detail.is_empty()),
        });
    }

    fn markers(&self, t: &PyTokens, decorators: &[(usize, usize)]) -> Vec<String> {
        let mut out = Vec::new();
        for &(from, to) in decorators {
            // Plain dotted names only; a call such as @lru_cache(maxsize=1) is skipped.
            let mut dotted = (to.saturating_sub(from)) % 2 == 1;
            let mut index = from;
            while dotted && index < to {
                dotted = if (index - from) % 2 == 0 {
                    t.kind.get(index) == Some(&PY_NAME)
                } else {
                    t.is_op(index, ".")
                };
                index += 1;
            }
            if !dotted {
                continue;
            }
            let last = t.text_at(to.saturating_sub(1));
            if PY_ACCESSOR_DECORATORS.contains(&last) && to.saturating_sub(from) == 3 {
                out.push(format!("@{}.{}", t.text_at(from), last));
            } else if PY_MARKER_DECORATORS.contains(&last) {
                out.push(format!("@{last}"));
            }
        }
        out
    }

    /// "(path, *args, **kwargs) -> str": parameter names only, without the
    /// implied self or cls of a method.
    fn signature(
        &self,
        t: &PyTokens,
        open: Option<usize>,
        close: usize,
        returns: &str,
        is_method: bool,
        decorators: &[(usize, usize)],
    ) -> String {
        let mut parts = self.markers(t, decorators);
        let accessor = parts
            .iter()
            .any(|part| part == "@property" || part == "@cached_property" || part.contains('.'));
        let mut params: Vec<String> = Vec::new();
        if let Some(open) = open {
            for (from, to) in t.split(open + 1, close, ",") {
                let starred = t.is_op(from, "*") || t.is_op(from, "**");
                let name = if starred { from + 1 } else { from };
                if name < to && t.kind.get(name) == Some(&PY_NAME) {
                    params.push(
                        (if starred {
                            t.text_at(from).to_string()
                        } else {
                            String::new()
                        }) + t.text_at(name),
                    );
                }
            }
        }
        if is_method
            && !parts.iter().any(|part| part == "@staticmethod")
            && !params.is_empty()
            && !params[0].starts_with('*')
        {
            params.remove(0);
        }
        if !accessor {
            parts.push(format!("({})", params.join(", ")));
        }
        if !returns.is_empty() {
            parts.push(format!("-> {returns}"));
        }
        cap_detail_utf16(&parts.join(" "))
    }

    fn def_statement(
        &mut self,
        t: &PyTokens,
        head: usize,
        to: usize,
        indent: usize,
        scope: Option<PyBlock>,
        decorators: &[(usize, usize)],
        stack: &mut Vec<PyBlock>,
    ) {
        let name = head + 1;
        let depth = scope.map(|scope| scope.depth).unwrap_or(0);
        // Even a header still being typed opens a body that must stay hidden.
        stack.push(PyBlock {
            indent,
            kind: PyBlockKind::Def,
            depth: depth + 1,
        });
        if name >= to || !t.is_plain_name(name) {
            return;
        }
        let mut index = name + 1;
        if t.is_op(index, "[") {
            index = t.skip_group(index, to);
        }
        let mut open: Option<usize> = None;
        let mut close = 0usize;
        if t.is_op(index, "(") {
            open = Some(index);
            index = t.skip_group(index, to);
            close = index.saturating_sub(1);
        }
        let colon = t.find(index, to, ":");
        let end = colon.unwrap_or(to);
        let arrow = t.find(index, end, "->");
        let returns = arrow
            .map(|arrow| t.compact(arrow + 1, end))
            .unwrap_or_default();
        let is_method = scope.is_some_and(|scope| scope.kind == PyBlockKind::Class);
        let detail = self.signature(t, open, close, &returns, is_method, decorators);
        self.emit(
            t,
            name,
            if is_method { "method" } else { "function" },
            depth,
            Some(detail),
        );
    }

    fn class_statement(
        &mut self,
        t: &PyTokens,
        head: usize,
        to: usize,
        indent: usize,
        scope: Option<PyBlock>,
        stack: &mut Vec<PyBlock>,
    ) {
        let name = head + 1;
        let depth = scope.map(|scope| scope.depth).unwrap_or(0);
        if name >= to || !t.is_plain_name(name) {
            // A nameless header still being typed: hide its body.
            stack.push(PyBlock {
                indent,
                kind: PyBlockKind::Def,
                depth: depth + 1,
            });
            return;
        }
        let mut index = name + 1;
        if t.is_op(index, "[") {
            index = t.skip_group(index, to);
        }
        let mut bases = String::new();
        if t.is_op(index, "(") {
            let after = t.skip_group(index, to);
            bases = t.compact(index + 1, after.saturating_sub(1));
            index = after;
        }
        let detail = if bases.is_empty() {
            None
        } else {
            Some(cap_detail_utf16(&format!("({bases})")))
        };
        self.emit(t, name, "class", depth, detail);
        let block = PyBlock {
            indent,
            kind: PyBlockKind::Class,
            depth: depth + 1,
        };
        stack.push(block);
        let colon = t.find(index, to, ":");
        if let Some(colon) = colon {
            if colon + 1 < to {
                self.simple_statements(t, colon + 1, to, Some(block));
            }
        }
    }

    fn assignment(&mut self, t: &PyTokens, from: usize, to: usize, scope: Option<PyBlock>) {
        if from >= to {
            return;
        }
        let in_class = scope.is_some_and(|scope| scope.kind == PyBlockKind::Class);
        let depth = scope.map(|scope| scope.depth).unwrap_or(0);
        // PEP 695 alias: type Vector = list[float]
        if t.text_at(from) == "type" && t.is_plain_name(from + 1) {
            let mut index = from + 2;
            if t.is_op(index, "[") {
                index = t.skip_group(index, to);
            }
            if t.is_op(index, "=") {
                self.emit(
                    t,
                    from + 1,
                    "type",
                    depth,
                    Some(py_alias_detail(t, index + 1, to)),
                );
                return;
            }
        }
        // Annotated: name: T [= value]. Dataclass and pydantic fields have no value.
        if t.is_plain_name(from) && t.is_op(from + 1, ":") {
            let equals = t.find(from + 2, to, "=");
            let annotation = t.compact(from + 2, equals.unwrap_or(to));
            if in_class {
                self.emit(t, from, "field", depth, Some(annotation));
            } else if annotation == "TypeAlias" || annotation.ends_with(".TypeAlias") {
                self.emit(
                    t,
                    from,
                    "type",
                    depth,
                    equals.map(|equals| py_alias_detail(t, equals + 1, to)),
                );
            } else {
                let kind = py_module_kind(t, from, equals.map(|equals| equals + 1), to);
                self.emit(t, from, kind, depth, Some(annotation));
            }
            return;
        }
        // a = b = value and a, *rest = value; augmented assignments use other
        // operators and bind nothing new.
        let mut targets: Vec<(usize, usize)> = Vec::new();
        let mut start = from;
        for equal in t.find_all(from, to, "=", false) {
            // Lambda defaults use "=" too; from the lambda on, it is all value.
            if t.has_name(start, equal, "lambda") {
                break;
            }
            targets.push((start, equal));
            start = equal + 1;
        }
        for (target, equal) in targets {
            let mut names = Vec::new();
            py_targets(t, target, equal, &mut names);
            for name in names {
                let kind = if in_class {
                    "field"
                } else {
                    py_module_kind(t, name, Some(start), to)
                };
                self.emit(t, name, kind, depth, None);
            }
        }
    }

    fn simple_statements(&mut self, t: &PyTokens, from: usize, to: usize, scope: Option<PyBlock>) {
        for (start, stop) in t.split(from, to, ";") {
            self.assignment(t, start, stop, scope);
        }
    }
}

/// "= value" for an alias, without the parentheses that only allow line breaks.
fn py_alias_detail(t: &PyTokens, from: usize, to: usize) -> String {
    let wrapped = t.is_op(from, "(")
        && t.skip_group(from, to) == to
        && t.find(from + 1, to.saturating_sub(1), ",").is_none();
    let body = if wrapped {
        t.compact(from + 1, to.saturating_sub(1))
    } else {
        t.compact(from, to)
    };
    format!("= {body}")
}

/// Names bound by an assignment target list: a, b = …, (x, *rest) = …
fn py_targets(t: &PyTokens, from: usize, to: usize, out: &mut Vec<usize>) {
    for (start, stop) in t.split(from, to, ",") {
        let index = if t.is_op(start, "*") { start + 1 } else { start };
        if index + 1 == stop && t.is_plain_name(index) {
            out.push(index);
        } else if (t.is_op(index, "(") || t.is_op(index, "["))
            && t.skip_group(index, stop) == stop
        {
            py_targets(t, index + 1, stop.saturating_sub(1), out);
        }
    }
}

fn py_is_constant_name(name: &str) -> bool {
    let mut chars = name.chars().peekable();
    while chars.peek() == Some(&'_') {
        chars.next();
    }
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_uppercase() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
}

/// Kind of a module-level name: T = TypeVar("T") declares a type, MAX_SIZE is
/// a constant.
fn py_module_kind(
    t: &PyTokens,
    name: usize,
    value_from: Option<usize>,
    to: usize,
) -> &'static str {
    if let Some(mut index) = value_from {
        while t.kind.get(index) == Some(&PY_NAME) && t.is_op(index + 1, ".") && index + 2 < to {
            index += 2;
        }
        if t.kind.get(index) == Some(&PY_NAME)
            && PY_TYPE_FACTORIES.contains(&t.text_at(index))
            && t.is_op(index + 1, "(")
        {
            return "type";
        }
    }
    if py_is_constant_name(t.text_at(name)) {
        "constant"
    } else {
        "variable"
    }
}

/// match and case are soft keywords: headers only when a subject or pattern
/// and a block colon follow, unlike match = re.match(...) or match.group().
fn is_soft_block(t: &PyTokens, head: usize, to: usize) -> bool {
    let word = t.text_at(head);
    if (word != "match" && word != "case") || head + 1 >= to {
        return false;
    }
    let next = head + 1;
    if t.kind.get(next) == Some(&PY_OP)
        && !["(", "[", "{", "-", "*", "~"].contains(&t.text_at(next))
    {
        return false;
    }
    t.find(next, to, ":").is_some()
}

/// Outline symbols for one Python document, in source order.
pub fn outline_sync(text: &str) -> Vec<OutlineSymbol> {
    let t = tokenize_python(text);
    let mut out = PyOutline::new(text);
    let mut stack: Vec<PyBlock> = Vec::new();
    let mut decorators: Vec<(usize, usize)> = Vec::new();
    for line in &t.lines {
        while stack
            .last()
            .is_some_and(|block| block.indent >= line.indent)
        {
            stack.pop();
        }
        let scope = stack
            .iter()
            .rev()
            .find(|block| block.kind != PyBlockKind::Block)
            .copied();
        if scope.is_some_and(|scope| scope.kind == PyBlockKind::Def) {
            decorators.clear();
            continue;
        }
        let (from, to, indent) = (line.from, line.to, line.indent);
        if t.is_op(from, "@") {
            decorators.push((from + 1, to));
            continue;
        }
        let head = if t.text_at(from) == "async" && t.kind.get(from) == Some(&PY_NAME) {
            from + 1
        } else {
            from
        };
        let keyword = if t.kind.get(head) == Some(&PY_NAME) {
            t.text_at(head)
        } else {
            ""
        };
        if keyword == "def" {
            out.def_statement(&t, head, to, indent, scope, &decorators, &mut stack);
        } else if keyword == "class" {
            out.class_statement(&t, head, to, indent, scope, &mut stack);
        } else if PY_BLOCK_KEYWORDS.contains(&keyword) || is_soft_block(&t, head, to) {
            let depth = scope.map(|scope| scope.depth).unwrap_or(0);
            stack.push(PyBlock {
                indent,
                kind: PyBlockKind::Block,
                depth,
            });
            let colon = t.find(head, to, ":");
            if let Some(colon) = colon {
                if colon + 1 < to {
                    out.simple_statements(&t, colon + 1, to, scope);
                }
            }
        } else {
            out.simple_statements(&t, from, to, scope);
        }
        decorators.clear();
    }
    out.symbols
}

#[cfg(test)]
mod tests {
    use super::outline_sync;

    /// One line per symbol: indentation by depth, kind, name and detail.
    fn outline(text: &str) -> Vec<String> {
        outline_sync(text)
            .into_iter()
            .map(|symbol| {
                "  ".repeat(symbol.depth as usize)
                    + &symbol.kind
                    + " "
                    + &symbol.name
                    + &symbol
                        .detail
                        .map(|detail| " ".to_string() + &detail)
                        .unwrap_or_default()
            })
            .collect()
    }

    #[test]
    fn strings_and_comments_never_produce_symbols() {
        let text = [
            "\"\"\"Module docstring.",
            "",
            "def fake():",
            "    pass",
            "",
            "class Fake:",
            "    pass",
            "\"\"\"",
            "# def commented(): pass",
            "PATTERN = r'\\d+(' + b\"class X:\" + rb'\\''",
            "message = f\"{name!r:>{width}} {'def inner():'} {data[\"key\"]}\"",
            "template = '''",
            "class AlsoFake:",
            "'''",
            "",
            "def real():",
            "    '''Docstring with class Inner: and def x(): inside.'''",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "constant PATTERN",
                "variable message",
                "variable template",
                "function real ()",
            ]
        );
    }

    #[test]
    fn module_level_assignments() {
        let text = [
            "import os",
            "T = TypeVar(\"T\")",
            "UserId = typing.NewType(\"UserId\", int)",
            "MAX_SIZE = 10",
            "_cache: dict[str, int] = {}",
            "Vector: TypeAlias = list[float]",
            "type Pair[K] = tuple[K, K]",
            "a, (b, *rest) = 1, (2, 3, 4)",
            "x = y = 0",
            "counter += 1",
            "obj.attr = 1",
            "items[0] = 2",
            "handler = lambda event, retry=3: event",
            "first = 1; second = 2",
            "",
            "try:",
            "    import json",
            "except ImportError:",
            "    json = None",
            "",
            "if __name__ == \"__main__\":",
            "    args = parse()",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "type T",
                "type UserId",
                "constant MAX_SIZE",
                "variable _cache dict[str, int]",
                "type Vector = list[float]",
                "type Pair = tuple[K, K]",
                "variable a",
                "variable b",
                "variable rest",
                "variable x",
                "variable y",
                "variable handler",
                "variable first",
                "variable second",
                "variable json",
                "variable args",
            ]
        );
    }

    #[test]
    fn class_members_are_children_with_decorators_and_signatures() {
        let text = [
            "@dataclass(frozen=True)",
            "class Point(Base, metaclass=ABCMeta):",
            "    \"\"\"Point.\"\"\"",
            "    x: int",
            "    y: int = field(default=0)",
            "    label: \"str | None\" = None",
            "    ORIGIN = None",
            "    a, b = 1, 2",
            "",
            "    class Config:",
            "        frozen = True",
            "",
            "    @property",
            "    def norm(self) -> float:",
            "        return 0.0",
            "",
            "    @norm.setter",
            "    def norm(self, value):",
            "        pass",
            "",
            "    @staticmethod",
            "    def make(a, b=2, *args, key, **kwargs):",
            "        pass",
            "",
            "    @classmethod",
            "    @abc.abstractmethod",
            "    def parse(cls, data: str) -> \"Point\":",
            "        pass",
            "",
            "    @functools.lru_cache(maxsize=None)",
            "    async def fetch(self, url, /, *, timeout=10):",
            "        pass",
            "",
            "    if DEBUG:",
            "        def debug(self): pass",
            "",
            "class Empty: pass",
            "",
            "def top(path: str, *, mode: int = 0) -> dict[str, int]:",
            "    pass",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "class Point (Base, metaclass=ABCMeta)",
                "  field x int",
                "  field y int",
                "  field label \"str | None\"",
                "  field ORIGIN",
                "  field a",
                "  field b",
                "  class Config",
                "    field frozen",
                "  method norm @property -> float",
                "  method norm @norm.setter",
                "  method make @staticmethod (a, b, *args, key, **kwargs)",
                "  method parse @classmethod @abstractmethod (data) -> \"Point\"",
                "  method fetch (url, timeout)",
                "  method debug ()",
                "class Empty",
                "function top (path, mode) -> dict[str, int]",
            ]
        );
    }

    #[test]
    fn locals_and_nested_function_bodies_stay_out() {
        let text = [
            "def outer(items):",
            "    total = 0",
            "    def inner():",
            "        nested = 1",
            "    class Local:",
            "        hidden = 2",
            "    for item in items:",
            "        total += item",
            "    return total",
            "",
            "class Service:",
            "    def run(self):",
            "        self.state = 1",
            "        result = 2",
            "",
            "after = 1",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "function outer (items)",
                "class Service",
                "  method run ()",
                "variable after",
            ]
        );
    }

    #[test]
    fn positions_tabs_crlf_and_unclosed_brackets() {
        let text = [
            "class A:",
            "\tx = 1",
            "\tdef m(self):",
            "\t\tpass",
            "value = call(",
            "",
            "async def after():",
            "    pass",
            "é = 1",
        ]
        .join("\r\n");
        let symbols = outline_sync(&text);
        let rows: Vec<(&str, u32, u32, u32)> = symbols
            .iter()
            .map(|symbol| {
                (
                    symbol.name.as_str(),
                    symbol.depth,
                    symbol.line,
                    symbol.column_utf16,
                )
            })
            .collect();
        assert_eq!(
            rows,
            vec![
                ("A", 0, 1, 7),
                ("x", 1, 2, 2),
                ("m", 1, 3, 6),
                ("value", 0, 5, 1),
                ("after", 0, 7, 11),
                ("é", 0, 9, 1),
            ]
        );
        assert_eq!(
            outline("from x import y\nclass Stub:\n    def f(self) -> int: ...\n"),
            vec!["class Stub", "  method f () -> int"]
        );
    }

    #[test]
    fn f_strings_and_multiline_brackets_are_ignored_as_code() {
        let text = [
            "def render(name, *args, **kwargs):",
            "    text = f\"{name!r:>{width}} {'def fake():'} {data[\"key\"]}\"",
            "    joined = (",
            "        'class NotReal:'",
            "        + 'def nope():'",
            "    )",
            "    return text, joined",
            "",
            "class Real:",
            "    @property",
            "    def value(self) -> int:",
            "        return 1",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "function render (name, *args, **kwargs)",
                "class Real",
                "  method value @property -> int",
            ]
        );
    }
}
