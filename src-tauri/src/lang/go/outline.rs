//! Go document outline without an LSP.
//!
//! A small declaration parser over a Go token stream, close to what gopls
//! reports as document symbols. Comments and string literals are consumed by
//! the scanner, so braces, parentheses or keywords inside them never affect
//! structure, and semicolons are inserted at line ends the way the Go scanner
//! does. Function bodies and initializer expressions are skipped as balanced
//! bracket groups, so locals and func-literal internals never reach the
//! outline. The TS version this replaces lived in
//! src/features/codeintel/symbols/go.ts.

use super::super::{cap_detail_utf16, ident_char_len, line_starts, outline_position, OutlineSymbol};

const GO_IDENT: u8 = 1;
const GO_KEYWORD: u8 = 2;
const GO_LITERAL: u8 = 3;
const GO_STRING: u8 = 4;
const GO_OP: u8 = 5;
const GO_SEMI: u8 = 6;

const GO_KEYWORDS: &[&str] = &[
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
    "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
    "return", "select", "struct", "switch", "type", "var",
];

/// Keywords after which a line break still ends the statement.
const GO_SEMI_KEYWORDS: &[&str] = &["break", "continue", "fallthrough", "return"];

/// gofmt never starts a line inside a body or group with one of these, so one
/// at column 1 means the previous declaration was left unbalanced (typically
/// mid-edit) and parsing restarts there instead of losing the rest of the file.
const GO_TOP_LEVEL_KEYWORDS: &[&str] = &["func", "type", "var", "const", "import"];

const GO_OPERATORS_3: &[&str] = &["<<=", ">>=", "&^=", "..."];
const GO_OPERATORS_2: &[&str] = &[
    "&&", "||", "<-", "++", "--", "==", "!=", "<=", ">=", ":=", "+=", "-=", "*=", "/=", "%=",
    "&=", "|=", "^=", "<<", ">>", "&^",
];

fn char_at(text: &str, index: usize) -> Option<char> {
    text.get(index..).and_then(|rest| rest.chars().next())
}

struct GoTokens {
    text: String,
    kind: Vec<u8>,
    start: Vec<usize>,
    end: Vec<usize>,
}

impl GoTokens {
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
            && self.kind[index] == GO_OP
            && self.end[index] - self.start[index] == op.len()
            && self.text_at(index) == op
    }

    fn is_keyword(&self, index: usize, keyword: &str) -> bool {
        index < self.count() && self.kind[index] == GO_KEYWORD && self.text_at(index) == keyword
    }

    /// 1 for an opening bracket, -1 for a closing one, 0 otherwise.
    fn bracket(&self, index: usize) -> i32 {
        if index >= self.count()
            || self.kind[index] != GO_OP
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

    fn is_resync_point(&self, index: usize) -> bool {
        if index >= self.count() || self.kind[index] != GO_KEYWORD {
            return false;
        }
        let offset = self.start[index];
        let line_start = offset == 0 || self.text.as_bytes()[offset - 1] == b'\n';
        line_start && GO_TOP_LEVEL_KEYWORDS.contains(&self.text_at(index))
    }

    /// Index after the bracket group opened at `open`, or where an unterminated
    /// one gives up.
    fn skip_group(&self, open: usize) -> usize {
        let mut depth = 0i32;
        let mut index = open;
        while index < self.count() {
            if index > open && self.is_resync_point(index) {
                return index;
            }
            let bracket = self.bracket(index);
            if bracket > 0 {
                depth += 1;
            } else if bracket < 0 {
                depth -= 1;
                if depth <= 0 {
                    return index + 1;
                }
            }
            index += 1;
        }
        self.count()
    }

    /// Index of the token ending the construct that starts at `from`: a
    /// semicolon, or a closing bracket of the enclosing group (or "=" with
    /// `stop_at_assign`), at nesting level 0. Nested groups are skipped whole.
    fn skip_to(&self, from: usize, stop_at_assign: bool) -> usize {
        let mut depth = 0i32;
        let mut index = from;
        while index < self.count() {
            let kind = self.kind[index];
            if kind == GO_SEMI {
                if depth == 0 {
                    return index;
                }
            } else if kind == GO_OP {
                let bracket = self.bracket(index);
                if bracket > 0 {
                    depth += 1;
                } else if bracket < 0 {
                    if depth == 0 {
                        return index;
                    }
                    depth -= 1;
                } else if stop_at_assign && depth == 0 && self.is_op(index, "=") {
                    return index;
                }
            } else if index > from && self.is_resync_point(index) {
                return index;
            }
            index += 1;
        }
        self.count()
    }

    fn group_is_empty(&self, from: usize, to: usize) -> bool {
        let mut index = from;
        while index < to {
            if index >= self.count() || self.kind[index] != GO_SEMI {
                return false;
            }
            index += 1;
        }
        true
    }

    /// Type expression text on one line, spaced like gofmt. Nested struct and
    /// interface bodies collapse to {…} so a field type stays short.
    fn type_text(&self, from: usize, to: usize) -> String {
        let mut out = String::new();
        let mut previous: Option<usize> = None;
        let mut previous_text = String::new();
        let mut index = from;
        while index < to {
            let mut piece = String::new();
            let mut last = index;
            if self.kind[index] != GO_SEMI {
                let text = self.text_at(index);
                if self.kind[index] == GO_KEYWORD
                    && (text == "struct" || text == "interface")
                    && self.is_op(index + 1, "{")
                {
                    let after = self.skip_group(index + 1).min(to);
                    let body = if self.group_is_empty(index + 2, after.saturating_sub(1)) {
                        "{}"
                    } else {
                        "{…}"
                    };
                    piece = format!("{text}{body}");
                    last = index.max(after.saturating_sub(1));
                } else {
                    piece = text.to_string();
                    last = index;
                }
            }
            if !piece.is_empty() {
                let closes = piece == ")" || piece == "]";
                if let Some(prev) = previous {
                    if self.start[index] > self.end[prev] {
                        let opens = previous_text == "(" || previous_text == "[";
                        if !opens && !closes && piece != "," {
                            out.push(' ');
                        }
                    }
                }
                if closes && out.ends_with(',') {
                    out.pop();
                }
                out.push_str(&piece);
                previous = Some(last);
                previous_text = piece;
            }
            index = last + 1;
        }
        cap_detail_utf16(&out)
    }

    /// Kind and detail of the type expression in [from, to).
    fn type_head(&self, from: usize, to: usize) -> GoTypeHead {
        let keyword = if from < to && self.kind[from] == GO_KEYWORD {
            self.text_at(from)
        } else {
            ""
        };
        if (keyword == "struct" || keyword == "interface") && self.is_op(from + 1, "{") {
            let after = self.skip_group(from + 1);
            if after >= to {
                let empty = self.group_is_empty(from + 2, after.saturating_sub(1));
                return GoTypeHead {
                    kind: if keyword == "struct" { "struct" } else { "interface" },
                    detail: if empty {
                        format!("{keyword}{{}}")
                    } else {
                        keyword.to_string()
                    },
                    body: if empty { None } else { Some(from + 1) },
                };
            }
        }
        GoTypeHead {
            kind: "type",
            detail: self.type_text(from, to),
            body: None,
        }
    }

    /// Whether the "[" after a type name opens type parameters rather than an
    /// array length. Mirrors the go/parser decision: [N] and [N+1] are arrays,
    /// while [T any], [S ~[]E] and [K, V any] are parameter lists.
    fn is_type_params(&self, open: usize) -> bool {
        let close = self.skip_group(open).saturating_sub(1);
        let first = open + 1;
        let second = open + 2;
        if second >= close || self.kind.get(first) != Some(&GO_IDENT) {
            return false;
        }
        if self.kind.get(second) == Some(&GO_IDENT) || self.kind.get(second) == Some(&GO_KEYWORD)
        {
            return true;
        }
        if self.is_op(second, "~") || self.is_op(second, "[") || self.is_op(second, ",") {
            return true;
        }
        if !self.is_op(second, "*") && !self.is_op(second, "(") {
            return false;
        }
        // [P *C] and [P (C)] are array lengths unless a type literal follows,
        // or a comma or ~ shows a parameter list.
        if self.is_op(second + 1, "[") || self.kind.get(second + 1) == Some(&GO_KEYWORD) {
            return true;
        }
        let mut index = second;
        while index < close {
            if self.bracket(index) > 0 {
                index = self.skip_group(index);
            } else {
                if self.is_op(index, ",") || self.is_op(index, "~") {
                    return true;
                }
                index += 1;
            }
        }
        false
    }

    /// Name token of an embedded field or element ([*]T, pkg.T, T[args]), or
    /// None.
    fn embedded_name(&self, from: usize, to: usize) -> Option<usize> {
        let mut index = if self.is_op(from, "*") { from + 1 } else { from };
        if index >= to || self.kind.get(index) != Some(&GO_IDENT) {
            return None;
        }
        let mut name = index;
        index += 1;
        if self.is_op(index, ".")
            && index + 1 < to
            && self.kind.get(index + 1) == Some(&GO_IDENT)
        {
            name = index + 1;
            index += 2;
        }
        if self.is_op(index, "[") {
            index = self.skip_group(index);
        }
        if index == to {
            Some(name)
        } else {
            None
        }
    }

    /// "(*Server)" for receivers such as (s *Server) or (l *List[T]).
    fn receiver_detail(&self, from: usize, to: usize) -> Option<String> {
        let mut pointer = false;
        let mut name: Option<usize> = None;
        let mut index = from;
        while index < to {
            if self.is_op(index, "[") {
                index = self.skip_group(index);
                continue;
            }
            if self.is_op(index, "*") {
                pointer = true;
            } else if self.kind.get(index) == Some(&GO_IDENT) {
                name = Some(index);
            }
            index += 1;
        }
        name.map(|name| {
            format!(
                "({}{})",
                if pointer { "*" } else { "" },
                self.text_at(name)
            )
        })
    }
}

struct GoTypeHead {
    kind: &'static str,
    detail: String,
    /// Index of "{" when the type is a struct or interface literal with members.
    body: Option<usize>,
}

fn tokenize_go(text: &str) -> GoTokens {
    let mut tokens = GoTokens {
        text: text.to_string(),
        kind: Vec::new(),
        start: Vec::new(),
        end: Vec::new(),
    };
    let length = text.len();
    let mut semicolon_due = false;
    let mut index = 0usize;
    while index < length {
        let Some(ch) = char_at(text, index) else {
            break;
        };
        if ch == '\n' {
            if semicolon_due {
                tokens.push(GO_SEMI, index, index);
            }
            semicolon_due = false;
            index += 1;
            continue;
        }
        if matches!(ch, ' ' | '\t' | '\r' | '\u{feff}') {
            index += ch.len_utf8();
            continue;
        }
        if ch == '/' && text[index..].starts_with("//") {
            index = text[index..]
                .find('\n')
                .map(|offset| index + offset)
                .unwrap_or(length);
            continue;
        }
        if ch == '/' && text[index..].starts_with("/*") {
            let close = text[index + 2..].find("*/").map(|offset| index + 2 + offset);
            let stop = close.map(|close| close + 2).unwrap_or(length);
            let line_break = text[index..].find('\n').map(|offset| index + offset);
            if semicolon_due && line_break.is_some_and(|line_break| line_break < stop) {
                tokens.push(GO_SEMI, index, index);
                semicolon_due = false;
            }
            index = stop;
            continue;
        }
        if ch == '"' || ch == '\'' {
            // An unterminated string or rune ends at the line end, as in the
            // Go scanner, so a quote typed mid-edit does not swallow the file.
            let mut cursor = index + 1;
            while cursor < length {
                let Some(current) = char_at(text, cursor) else {
                    break;
                };
                if current == ch {
                    cursor += 1;
                    break;
                }
                if current == '\n' {
                    break;
                }
                if current == '\\' {
                    let next = cursor + 1;
                    match char_at(text, next) {
                        Some(next_char) if next_char != '\n' => cursor = next + next_char.len_utf8(),
                        _ => cursor = next,
                    }
                } else {
                    cursor += current.len_utf8();
                }
            }
            let cursor = cursor.min(length);
            tokens.push(if ch == '"' { GO_STRING } else { GO_LITERAL }, index, cursor);
            semicolon_due = true;
            index = cursor;
            continue;
        }
        if ch == '`' {
            let close = text[index + 1..].find('`').map(|offset| index + 1 + offset);
            let stop = close.map(|close| close + 1).unwrap_or(length);
            tokens.push(GO_STRING, index, stop);
            semicolon_due = true;
            index = stop;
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
                // Exponent signs (1e+9, 0x1p-2) belong to the literal.
                if (current == '+' || current == '-') && (previous == 'e' || previous == 'p') {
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
            tokens.push(GO_LITERAL, index, cursor);
            semicolon_due = true;
            index = cursor;
            continue;
        }
        let ident_length = ident_char_len(text, index, true);
        if ident_length > 0 {
            let mut cursor = index + ident_length;
            loop {
                let part = ident_char_len(text, cursor, false);
                if part == 0 {
                    break;
                }
                cursor += part;
            }
            let word = &text[index..cursor];
            let keyword = GO_KEYWORDS.contains(&word);
            tokens.push(if keyword { GO_KEYWORD } else { GO_IDENT }, index, cursor);
            semicolon_due = !keyword || GO_SEMI_KEYWORDS.contains(&word);
            index = cursor;
            continue;
        }
        if ch == ';' {
            tokens.push(GO_SEMI, index, index + 1);
            semicolon_due = false;
            index += 1;
            continue;
        }
        let rest = &text[index..];
        let width = if GO_OPERATORS_3.iter().any(|op| rest.starts_with(op)) {
            3
        } else if GO_OPERATORS_2.iter().any(|op| rest.starts_with(op)) {
            2
        } else {
            ch.len_utf8()
        };
        tokens.push(GO_OP, index, index + width);
        semicolon_due = if width == 1 {
            matches!(ch, ')' | ']' | '}')
        } else if width == 2 {
            rest.starts_with("++") || rest.starts_with("--")
        } else {
            false
        };
        index += width;
    }
    if semicolon_due {
        tokens.push(GO_SEMI, length, length);
    }
    tokens
}

struct GoOutline {
    line_starts: Vec<usize>,
    symbols: Vec<OutlineSymbol>,
}

impl GoOutline {
    fn new(text: &str) -> Self {
        GoOutline {
            line_starts: line_starts(text),
            symbols: Vec::new(),
        }
    }

    fn emit(
        &mut self,
        t: &GoTokens,
        name_index: usize,
        kind: &str,
        depth: u32,
        detail: Option<String>,
    ) {
        let name = t.text_at(name_index).to_string();
        let offset = t.start[name_index];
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

    /// Children of the struct or interface literal whose "{" is at `open`.
    fn members(&mut self, t: &GoTokens, open: usize, is_interface: bool, depth: u32) {
        let mut index = open + 1;
        while index < t.count() {
            if t.kind[index] == GO_SEMI {
                index += 1;
                continue;
            }
            if t.bracket(index) < 0 || t.is_resync_point(index) {
                return;
            }
            let stop = t.skip_to(index, false);
            if is_interface {
                self.interface_element(t, index, stop, depth);
            } else {
                self.struct_field(t, index, stop, depth);
            }
            index = stop.max(index + 1);
        }
    }

    fn struct_field(&mut self, t: &GoTokens, from: usize, to: usize, depth: u32) {
        // The trailing string literal is the field tag, not part of the type.
        let stop = if to > from && t.kind[to - 1] == GO_STRING {
            to - 1
        } else {
            to
        };
        if stop <= from {
            return;
        }
        if let Some(embedded) = t.embedded_name(from, stop) {
            // Like gopls, an embedded field is named by its type name.
            self.emit(t, embedded, "field", depth, Some(t.type_text(from, stop)));
            return;
        }
        let mut names = Vec::new();
        let mut index = from;
        while index < stop && t.kind[index] == GO_IDENT {
            names.push(index);
            index += 1;
            if !t.is_op(index, ",") {
                break;
            }
            index += 1;
        }
        if names.is_empty() || index >= stop {
            return;
        }
        let head = t.type_head(index, stop);
        for name in names.iter().copied() {
            self.emit(t, name, "field", depth, Some(head.detail.clone()));
        }
        if let Some(body) = head.body {
            if names.len() == 1 {
                self.members(t, body, head.kind == "interface", depth + 1);
            }
        }
    }

    fn interface_element(&mut self, t: &GoTokens, from: usize, to: usize, depth: u32) {
        if t.kind.get(from) == Some(&GO_IDENT) && t.is_op(from + 1, "(") {
            self.emit(t, from, "method", depth, None);
            return;
        }
        // Embedded interfaces are fields as in gopls; unions such as
        // ~int | ~string name no symbol and are left out.
        if let Some(embedded) = t.embedded_name(from, to) {
            self.emit(t, embedded, "field", depth, Some(t.type_text(from, to)));
        }
    }

    fn func_decl(&mut self, t: &GoTokens, at: usize) -> usize {
        let mut index = at + 1;
        let mut receiver: Option<String> = None;
        let is_method = t.is_op(index, "(");
        if is_method {
            let after = t.skip_group(index);
            receiver = t.receiver_detail(index + 1, after.saturating_sub(1));
            index = after;
        }
        if index >= t.count() || t.kind[index] != GO_IDENT {
            return index;
        }
        self.emit(
            t,
            index,
            if is_method { "method" } else { "function" },
            0,
            receiver,
        );
        index += 1;
        if t.is_op(index, "[") {
            index = t.skip_group(index);
        }
        if t.is_op(index, "(") {
            index = t.skip_group(index);
        }
        // Results run up to the body; braces of struct{} and interface{} in a
        // result type are part of the type.
        while index < t.count() && t.kind[index] != GO_SEMI && !t.is_resync_point(index) {
            if t.is_op(index, "{") {
                return t.skip_group(index);
            }
            if (t.is_keyword(index, "struct") || t.is_keyword(index, "interface"))
                && t.is_op(index + 1, "{")
            {
                index = t.skip_group(index + 1);
                continue;
            }
            let bracket = t.bracket(index);
            if bracket < 0 {
                return index;
            }
            index = if bracket > 0 {
                t.skip_group(index)
            } else {
                index + 1
            };
        }
        index
    }

    fn type_spec(&mut self, t: &GoTokens, from: usize) -> usize {
        if t.kind.get(from) != Some(&GO_IDENT) {
            return t.skip_to(from, false);
        }
        let mut index = from + 1;
        if t.is_op(index, "[") && t.is_type_params(index) {
            index = t.skip_group(index);
        }
        let alias = t.is_op(index, "=");
        if alias {
            index += 1;
        }
        let stop = t.skip_to(index, false);
        let head = t.type_head(index, stop);
        let detail = if head.detail.is_empty() {
            None
        } else if alias {
            Some(format!("= {}", head.detail))
        } else {
            Some(head.detail.clone())
        };
        self.emit(t, from, head.kind, 0, detail);
        if let Some(body) = head.body {
            if head.kind == "interface" {
                self.members(t, body, true, 1);
            } else {
                self.members(t, body, false, 1);
            }
        }
        stop
    }

    /// In a const group, a spec without values repeats the previous expression
    /// list and its type (iota enums), so it inherits the previous type detail.
    fn value_spec(
        &mut self,
        t: &GoTokens,
        from: usize,
        is_const: bool,
        repeated: Option<&str>,
    ) -> ValueSpecResult {
        let mut names = Vec::new();
        let mut index = from;
        while index < t.count() && t.kind[index] == GO_IDENT {
            names.push(index);
            index += 1;
            if !t.is_op(index, ",") {
                break;
            }
            index += 1;
        }
        if names.is_empty() {
            return ValueSpecResult {
                next: t.skip_to(from, false),
                ty: None,
                has_value: false,
            };
        }
        let type_end = t.skip_to(index, true);
        let head = if type_end > index {
            Some(t.type_head(index, type_end))
        } else {
            None
        };
        let ty = head
            .as_ref()
            .map(|head| head.detail.clone())
            .filter(|detail| !detail.is_empty());
        let has_value = t.is_op(type_end, "=");
        let next = if has_value {
            t.skip_to(type_end + 1, false)
        } else {
            type_end
        };
        let detail = if is_const && !has_value && ty.is_none() {
            repeated.map(str::to_string)
        } else {
            ty.clone()
        };
        for name in names.iter().copied() {
            self.emit(
                t,
                name,
                if is_const { "constant" } else { "variable" },
                0,
                detail.clone(),
            );
        }
        if let Some(head) = head {
            if let Some(body) = head.body {
                if names.len() == 1 {
                    if head.kind == "interface" {
                        self.members(t, body, true, 1);
                    } else {
                        self.members(t, body, false, 1);
                    }
                }
            }
        }
        ValueSpecResult {
            next,
            ty,
            has_value,
        }
    }

    fn type_decl(&mut self, t: &GoTokens, at: usize) -> usize {
        if !t.is_op(at + 1, "(") {
            return self.type_spec(t, at + 1);
        }
        let mut index = at + 2;
        while index < t.count() {
            if t.kind[index] == GO_SEMI {
                index += 1;
                continue;
            }
            if t.is_op(index, ")") {
                return index + 1;
            }
            if t.bracket(index) < 0 || t.is_resync_point(index) {
                return index;
            }
            let next = self.type_spec(t, index);
            index = next.max(index + 1);
        }
        index
    }

    fn value_decl(&mut self, t: &GoTokens, at: usize) -> usize {
        let is_const = t.is_keyword(at, "const");
        let mut repeated: Option<String> = None;
        if !t.is_op(at + 1, "(") {
            let result = self.value_spec(t, at + 1, is_const, None);
            return result.next;
        }
        let mut index = at + 2;
        while index < t.count() {
            if t.kind[index] == GO_SEMI {
                index += 1;
                continue;
            }
            if t.is_op(index, ")") {
                return index + 1;
            }
            if t.bracket(index) < 0 || t.is_resync_point(index) {
                return index;
            }
            let result = self.value_spec(t, index, is_const, repeated.as_deref());
            if result.has_value {
                repeated = result.ty;
            }
            index = result.next.max(index + 1);
        }
        index
    }
}

struct ValueSpecResult {
    next: usize,
    ty: Option<String>,
    has_value: bool,
}

/// Outline symbols for one Go document, in source order.
pub fn outline_sync(text: &str) -> Vec<OutlineSymbol> {
    let t = tokenize_go(text);
    let mut out = GoOutline::new(text);
    let mut index = 0usize;
    while index < t.count() {
        if t.kind[index] == GO_SEMI {
            index += 1;
            continue;
        }
        let mut next = index;
        if t.kind[index] == GO_KEYWORD {
            let keyword = t.text_at(index);
            if keyword == "func" {
                next = out.func_decl(&t, index);
            } else if keyword == "type" {
                next = out.type_decl(&t, index);
            } else if keyword == "var" || keyword == "const" {
                next = out.value_decl(&t, index);
            }
        }
        // package and import clauses, or stray tokens: skip the statement.
        if next == index {
            next = t.skip_to(index + 1, false);
        }
        index = next.max(index + 1);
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
    fn generic_declarations_and_method_receivers() {
        let text = [
            "package demo",
            "",
            "func Index[S ~[]E, E comparable](s S, v E) int {",
            "\tfor i := range s {",
            "\t\tif v == s[i] {",
            "\t\t\treturn i",
            "\t\t}",
            "\t}",
            "\treturn -1",
            "}",
            "",
            "type Set[K comparable, V any] map[K]V",
            "",
            "type List[T any] struct {",
            "\thead *node[T]",
            "}",
            "",
            "func (l *List[T]) Push(v T) {}",
            "",
            "func (m *Map[K, V]) Load(key K) (value V, ok bool) { return }",
            "",
            "func (Server) Name() string { return \"\" }",
            "",
            "func (s Server) Addr() string { return s.addr }",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "function Index",
                "type Set map[K]V",
                "struct List struct",
                "  field head *node[T]",
                "method Push (*List)",
                "method Load (*Map)",
                "method Name (Server)",
                "method Addr (Server)",
            ]
        );
    }

    #[test]
    fn braces_parens_and_keywords_in_comments_and_strings_are_ignored() {
        let text = [
            "package demo",
            "",
            "var (",
            "\tusage = `",
            ")",
            "func fake() {",
            "`",
            "\tafter = 1",
            ")",
            "",
            "/*",
            "func x( ) {",
            "*/",
            "",
            "func real() {",
            "\topen := \"{\"",
            "\tr := '{'",
            "\t_ = \"\\\"}\" // }",
            "}",
            "",
            "// func commented() {}",
            "func last() {}",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec!["variable usage", "variable after", "function real", "function last"]
        );
    }

    #[test]
    fn struct_fields_and_interface_methods_are_children_of_their_type() {
        let text = [
            "package demo",
            "",
            "type Server struct {",
            "\t*sync.Mutex",
            "\tfmt.Stringer",
            "\tList[int]",
            "\tAddr, Host string `json:\"addr\"`",
            "\tHandler    func(w ResponseWriter, r *Request) error",
            "\tconns      map[*conn]struct{}",
            "\tbuf        [4]byte",
            "\tlimits     struct {",
            "\t\tmax int",
            "\t}",
            "\tcases      []struct{ in, want string }",
            "\t_          noCopy",
            "}",
            "",
            "type Handler interface {",
            "\tServeHTTP(w ResponseWriter, r *Request)",
            "\tio.Closer",
            "}",
            "",
            "type Number interface {",
            "\t~int | ~int64 |",
            "\t\t~float64",
            "}",
            "",
            "type point struct{ x, y int }",
            "",
            "type empty struct{}",
            "",
            "type anything interface{}",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "struct Server struct",
                "  field Mutex *sync.Mutex",
                "  field Stringer fmt.Stringer",
                "  field List List[int]",
                "  field Addr string",
                "  field Host string",
                "  field Handler func(w ResponseWriter, r *Request) error",
                "  field conns map[*conn]struct{}",
                "  field buf [4]byte",
                "  field limits struct",
                "    field max int",
                "  field cases []struct{…}",
                "  field _ noCopy",
                "interface Handler interface",
                "  method ServeHTTP",
                "  field Closer io.Closer",
                "interface Number interface",
                "struct point struct",
                "  field x int",
                "  field y int",
                "struct empty struct{}",
                "interface anything interface{}",
            ]
        );
    }

    #[test]
    fn grouped_const_var_and_type_blocks() {
        let text = [
            "package demo",
            "",
            "const (",
            "\tKindA Kind = iota",
            "\tKindB",
            "\t_",
            "\tKindC",
            "\tx, y = 1, 2",
            "\tz",
            ")",
            "",
            "const Version string = \"1.0\"",
            "",
            "var (",
            "\tmu, other sync.Mutex",
            "\tdefaults = Config{",
            "\t\tName: \"x\",",
            "\t\tPort: 80,",
            "\t}",
            "\thook = func(w io.Writer) error {",
            "\t\tvar inner = 2",
            "\t\treturn nil",
            "\t}",
            "\tErrClosed error = errors.New(\"closed\")",
            ")",
            "",
            "var config struct {",
            "\tPort int",
            "}",
            "",
            "type (",
            "\tAlias = other.T",
            "\tID    int64",
            "\tPair[K comparable, V any] struct {",
            "\t\tKey K",
            "\t}",
            "\tArr [4]int",
            ")",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "constant KindA Kind",
                "constant KindB Kind",
                "constant _ Kind",
                "constant KindC Kind",
                "constant x",
                "constant y",
                "constant z",
                "constant Version string",
                "variable mu sync.Mutex",
                "variable other sync.Mutex",
                "variable defaults",
                "variable hook",
                "variable ErrClosed error",
                "variable config struct",
                "  field Port int",
                "type Alias = other.T",
                "type ID int64",
                "struct Pair struct",
                "  field Key K",
                "type Arr [4]int",
            ]
        );
    }

    #[test]
    fn only_top_level_declarations_never_locals_or_func_literal_internals() {
        let text = [
            "package demo",
            "",
            "func run() {",
            "\tvar wg sync.WaitGroup",
            "\tconst limit = 3",
            "\ttype local struct {",
            "\t\tfield int",
            "\t}",
            "\tgo func() {",
            "\t\tvar inner int",
            "\t}()",
            "}",
            "",
            "var handler = func(w io.Writer) {",
            "\ttype hidden int",
            "\tvar nested = 1",
            "}",
            "",
            "func after() {}",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec!["function run", "variable handler", "function after"]
        );
    }

    #[test]
    fn positions_point_at_the_name_token() {
        let text = [
            "package demo",
            "",
            "func (s *Server) S() {}",
            "",
            "type T struct{ A, B int }",
            "",
            "var é, ü = 1, 2",
        ]
        .join("\r\n");
        let symbols = outline_sync(&text);
        let rows: Vec<(&str, u32, u32)> = symbols
            .iter()
            .map(|symbol| (symbol.name.as_str(), symbol.line, symbol.column_utf16))
            .collect();
        assert_eq!(
            rows,
            vec![
                ("S", 3, 18),
                ("T", 5, 6),
                ("A", 5, 16),
                ("B", 5, 19),
                ("é", 7, 5),
                ("ü", 7, 8),
            ]
        );
        assert!(symbols.iter().find(|s| s.name == "é").unwrap().detail.is_none());
    }

    #[test]
    fn recovers_from_unbalanced_code_while_editing() {
        let text = [
            "package demo",
            "",
            "func open() {",
            "\tif ready {",
            "\t\ts := \"unterminated",
            "}",
            "",
            "type Partial struct {",
            "\tA int",
            "",
            "func next() {}",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "function open",
                "struct Partial struct",
                "  field A int",
                "function next",
            ]
        );
    }

    #[test]
    fn tells_array_lengths_from_type_parameter_lists() {
        let text = [
            "package demo",
            "",
            "type A [N]int",
            "type B [N * 2]byte",
            "type C[P *struct{}] struct{}",
            "type D [P *int]int",
            "type E[P *int,] int",
            "type F[T interface{ ~int }] []T",
        ]
        .join("\n");
        assert_eq!(
            outline(&text),
            vec![
                "type A [N]int",
                "type B [N * 2]byte",
                "struct C struct{}",
                "type D [P *int]int",
                "type E int",
                "type F []T",
            ]
        );
    }

    #[test]
    fn details_are_single_line_and_bounded() {
        let mut wide_args = Vec::new();
        for index in 0..20 {
            wide_args.push(format!("argument{index} int"));
        }
        let text = [
            "package demo",
            "",
            "type HandlerFunc func(",
            "\tw ResponseWriter, // the writer",
            "\tr *Request,",
            ")",
            "",
            &format!("type Wide func({})", wide_args.join(", ")),
        ]
        .join("\n");
        let symbols = outline_sync(&text);
        let handler = symbols.iter().find(|s| s.name == "HandlerFunc").unwrap();
        assert_eq!(
            handler.detail.as_deref(),
            Some("func(w ResponseWriter, r *Request)")
        );
        let wide = symbols.iter().find(|s| s.name == "Wide").unwrap();
        let detail = wide.detail.as_deref().unwrap_or("");
        assert_eq!(detail.encode_utf16().count(), 120);
        assert!(detail.starts_with("func(argument0 int, argument1 int"));
        assert!(detail.ends_with('…'));
    }
}
