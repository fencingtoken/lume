//! Tokenizer for TypeScript and JavaScript sources (TS, TSX, JS, JSX).
//!
//! Produces a flat token list for the declaration scanner. It understands
//! template literals (substitutions are lexed as code), the regex/division
//! ambiguity (decided by the previous significant token), JSX/TSX elements
//! (text children are skipped, tag names and attribute expressions are kept)
//! and records comments so JSDoc blocks can be attached to declarations.
//! Offsets are byte offsets into the source.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tok {
    Ident,
    PrivateName,
    Str,
    Num,
    /// A template literal piece: whole, head, middle or tail.
    Template,
    Regex,
    Punct,
}

/// Where a JSX identifier sits; Code for ordinary tokens.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Jsx {
    Code,
    /// Tag name part, e.g. Foo and Bar in <Foo.Bar>.
    Tag,
    /// Attribute name, attribute string or the { of a JSX expression.
    Attr,
}

#[derive(Clone, Copy, Debug)]
pub struct Token {
    pub kind: Tok,
    pub start: u32,
    pub end: u32,
    /// A line break separates this token from the previous one.
    pub nl_before: bool,
    pub jsx: Jsx,
}

pub struct Lexed {
    pub tokens: Vec<Token>,
    /// (start, end) of every comment.
    pub comments: Vec<(u32, u32)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Brace,
    TemplateBrace,
    JsxExpr,
    JsxTag { closing: bool },
    JsxChildren,
}

const REGEX_KEYWORDS: &[&str] = &[
    "return",
    "typeof",
    "case",
    "do",
    "else",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "throw",
    "instanceof",
    "yield",
    "await",
    "extends",
];

const PUNCTS: &[&str] = &[
    ">>>=", "...", "===", "!==", "**=", "<<=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", "&&",
    "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<",
];

pub fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

pub fn is_ident_part(b: u8) -> bool {
    is_ident_start(b) || b.is_ascii_digit()
}

struct Lexer<'a> {
    s: &'a [u8],
    i: usize,
    jsx: bool,
    /// Nesting depth of type arguments inside a JSX opening tag
    /// (`<Comp<Prop>>`): the closing `>` returns to the tag header instead of
    /// ending the tag and switching to JSX children.
    type_args_depth: i32,
    out: Vec<Token>,
    comments: Vec<(u32, u32)>,
    modes: Vec<Mode>,
    nl: bool,
}

pub fn lex(src: &str, jsx: bool) -> Lexed {
    let mut lx = Lexer {
        s: src.as_bytes(),
        i: 0,
        jsx,
        type_args_depth: 0,
        out: Vec::new(),
        comments: Vec::new(),
        modes: Vec::new(),
        nl: false,
    };
    lx.run();
    Lexed {
        tokens: lx.out,
        comments: lx.comments,
    }
}

impl<'a> Lexer<'a> {
    fn peek(&self, k: usize) -> u8 {
        *self.s.get(self.i + k).unwrap_or(&0)
    }

    fn push(&mut self, kind: Tok, start: usize, jsx: Jsx) {
        self.out.push(Token {
            kind,
            start: start as u32,
            end: self.i as u32,
            nl_before: self.nl,
            jsx,
        });
        self.nl = false;
    }

    fn text(&self, t: &Token) -> &str {
        std::str::from_utf8(&self.s[t.start as usize..t.end as usize]).unwrap_or("")
    }

    /// Whether an expression may start here (regex literal or JSX).
    fn expr_allowed(&self) -> bool {
        let Some(t) = self.out.last() else {
            return true;
        };
        match t.kind {
            Tok::Punct => {
                t.jsx != Jsx::Code || !matches!(self.text(t), ")" | "]" | "}" | "++" | "--" | ">")
            }
            Tok::Ident => t.jsx == Jsx::Code && REGEX_KEYWORDS.contains(&self.text(t)),
            Tok::Template => self.text(t).ends_with("${"),
            _ => false,
        }
    }

    /// Skip whitespace and comments; false at end of input.
    fn trivia(&mut self) -> bool {
        while self.i < self.s.len() {
            let c = self.s[self.i];
            if c == b'\n' {
                self.nl = true;
                self.i += 1;
            } else if c == b' ' || c == b'\t' || c == b'\r' || c == 0x0c || c == 0x0b {
                self.i += 1;
            } else if c == b'/' && self.peek(1) == b'/' {
                let start = self.i;
                while self.i < self.s.len() && self.s[self.i] != b'\n' {
                    self.i += 1;
                }
                self.comments.push((start as u32, self.i as u32));
            } else if c == b'/' && self.peek(1) == b'*' {
                let start = self.i;
                self.i += 2;
                while self.i < self.s.len() && !(self.s[self.i] == b'*' && self.peek(1) == b'/') {
                    if self.s[self.i] == b'\n' {
                        self.nl = true;
                    }
                    self.i += 1;
                }
                self.i = (self.i + 2).min(self.s.len());
                self.comments.push((start as u32, self.i as u32));
            } else if c == 0xC2 && self.peek(1) == 0xA0 {
                self.i += 2;
            } else if c == 0xEF && self.peek(1) == 0xBB && self.peek(2) == 0xBF {
                self.i += 3;
            } else {
                return true;
            }
        }
        false
    }

    fn run(&mut self) {
        if self.s.starts_with(b"#!") {
            while self.i < self.s.len() && self.s[self.i] != b'\n' {
                self.i += 1;
            }
        }
        while self.i < self.s.len() {
            if self.type_args_depth > 0 {
                if !self.trivia() {
                    break;
                }
                self.type_arg();
                continue;
            }
            match self.modes.last().copied() {
                Some(Mode::JsxTag { closing }) => self.jsx_tag(closing),
                Some(Mode::JsxChildren) => self.jsx_children(),
                _ => {
                    if self.trivia() {
                        self.code();
                    }
                }
            }
        }
    }

    fn ident_end(&self, mut j: usize, jsx_name: bool) -> usize {
        while j < self.s.len()
            && (is_ident_part(self.s[j]) || jsx_name && (self.s[j] == b'-' || self.s[j] == b':'))
        {
            j += 1;
        }
        j
    }

    fn type_arg(&mut self) {
        let start = self.i;
        let c = self.s[self.i];
        if c == b'<' {
            self.i += 1;
            self.type_args_depth += 1;
            self.push(Tok::Punct, start, Jsx::Tag);
            return;
        }
        if c == b'>' {
            self.i += 1;
            self.type_args_depth -= 1;
            self.push(Tok::Punct, start, Jsx::Tag);
            return;
        }
        self.code();
    }

    fn code(&mut self) {
        let start = self.i;
        let c = self.s[self.i];
        if is_ident_start(c) || c == b'\\' {
            self.i = self.ident_end(self.i + 1, false);
            self.push(Tok::Ident, start, Jsx::Code);
        } else if c == b'#' && is_ident_start(self.peek(1)) {
            self.i = self.ident_end(self.i + 1, false);
            self.push(Tok::PrivateName, start, Jsx::Code);
        } else if c.is_ascii_digit() || c == b'.' && self.peek(1).is_ascii_digit() {
            self.i += 1;
            let hex = self.s[start..].starts_with(b"0x") || self.s[start..].starts_with(b"0X");
            while self.i < self.s.len() {
                let d = self.s[self.i];
                let prev = self.s[self.i - 1];
                if d.is_ascii_alphanumeric()
                    || d == b'_'
                    || d == b'.'
                    || (d == b'+' || d == b'-') && (prev == b'e' || prev == b'E') && !hex
                {
                    self.i += 1;
                } else {
                    break;
                }
            }
            self.push(Tok::Num, start, Jsx::Code);
        } else if c == b'"' || c == b'\'' {
            self.i += 1;
            while self.i < self.s.len() && self.s[self.i] != c && self.s[self.i] != b'\n' {
                self.i += if self.s[self.i] == b'\\' { 2 } else { 1 };
            }
            self.i = (self.i + 1).min(self.s.len());
            self.push(Tok::Str, start, Jsx::Code);
        } else if c == b'`' {
            self.i += 1;
            self.template(start);
        } else if c == b'}' {
            self.i += 1;
            if self.modes.pop() == Some(Mode::TemplateBrace) {
                self.template(start);
            } else {
                self.push(Tok::Punct, start, Jsx::Code);
            }
        } else if c == b'{' {
            self.i += 1;
            self.modes.push(Mode::Brace);
            self.push(Tok::Punct, start, Jsx::Code);
        } else if c == b'/' && self.expr_allowed() {
            self.regex(start);
        } else if c == b'<'
            && self.type_args_depth == 0
            && self.jsx
            && self.expr_allowed()
            && self.jsx_starts()
        {
            self.i += 1;
            self.push(Tok::Punct, start, Jsx::Tag);
            self.modes.push(Mode::JsxTag { closing: false });
        } else {
            let rest = &self.s[self.i..];
            let len = PUNCTS
                .iter()
                .find(|p| {
                    rest.starts_with(p.as_bytes())
                        && !(**p == "?." && rest.get(2).is_some_and(u8::is_ascii_digit))
                })
                .map(|p| p.len())
                .unwrap_or_else(|| utf8_len(c));
            self.i = (self.i + len).min(self.s.len());
            self.push(Tok::Punct, start, Jsx::Code);
        }
    }

    fn template(&mut self, start: usize) {
        while self.i < self.s.len() {
            match self.s[self.i] {
                b'\\' => self.i += 2,
                b'`' => {
                    self.i += 1;
                    break;
                }
                b'$' if self.peek(1) == b'{' => {
                    self.i += 2;
                    self.modes.push(Mode::TemplateBrace);
                    break;
                }
                _ => self.i += 1,
            }
        }
        self.i = self.i.min(self.s.len());
        self.push(Tok::Template, start, Jsx::Code);
    }

    fn regex(&mut self, start: usize) {
        self.i += 1;
        let mut class = false;
        while self.i < self.s.len() {
            let c = self.s[self.i];
            if c == b'\n' {
                break;
            } else if c == b'\\' {
                self.i += 2;
                continue;
            } else if c == b'[' {
                class = true;
            } else if c == b']' {
                class = false;
            } else if c == b'/' && !class {
                self.i += 1;
                break;
            }
            self.i += 1;
        }
        self.i = self.ident_end(self.i.min(self.s.len()), false);
        self.push(Tok::Regex, start, Jsx::Code);
    }

    /// After '<' in expression position: a JSX element unless it reads as
    /// a generic arrow (<T,> or <T extends U>).
    fn jsx_starts(&self) -> bool {
        let n = self.peek(1);
        if n == b'>' {
            return true;
        }
        if !is_ident_start(n) {
            return false;
        }
        let mut j = self.ident_end(self.i + 1, true);
        while j < self.s.len() && self.s[j].is_ascii_whitespace() {
            j += 1;
        }
        let rest = &self.s[j.min(self.s.len())..];
        !(rest.starts_with(b",") || rest.starts_with(b"extends ") || rest.starts_with(b"extends\n"))
    }

    fn jsx_tag(&mut self, closing: bool) {
        if !self.trivia() {
            return;
        }
        let start = self.i;
        let c = self.s[self.i];
        match c {
            b'>' => {
                self.i += 1;
                self.push(Tok::Punct, start, Jsx::Tag);
                self.modes.pop();
                if !closing {
                    self.modes.push(Mode::JsxChildren);
                }
            }
            b'/' if self.peek(1) == b'>' => {
                self.i += 2;
                self.push(Tok::Punct, start, Jsx::Tag);
                self.modes.pop();
            }
            b'<' => {
                self.i += 1;
                self.type_args_depth = 1;
                self.push(Tok::Punct, start, Jsx::Tag);
            }
            b'{' => {
                self.i += 1;
                self.push(Tok::Punct, start, Jsx::Attr);
                self.modes.push(Mode::JsxExpr);
            }
            b'"' | b'\'' => {
                self.i += 1;
                while self.i < self.s.len() && self.s[self.i] != c {
                    self.i += 1;
                }
                self.i = (self.i + 1).min(self.s.len());
                self.push(Tok::Str, start, Jsx::Attr);
            }
            _ if is_ident_start(c) => {
                let tag = self.out.last().is_some_and(|t| {
                    t.kind == Tok::Punct
                        && t.jsx == Jsx::Tag
                        && matches!(self.text(t), "<" | "/" | ".")
                });
                self.i = self.ident_end(self.i + 1, true);
                self.push(Tok::Ident, start, if tag { Jsx::Tag } else { Jsx::Attr });
            }
            _ => {
                self.i = (self.i + utf8_len(c)).min(self.s.len());
                self.push(Tok::Punct, start, Jsx::Tag);
            }
        }
    }

    fn jsx_children(&mut self) {
        while self.i < self.s.len() && self.s[self.i] != b'<' && self.s[self.i] != b'{' {
            if self.s[self.i] == b'\n' {
                self.nl = true;
            }
            self.i += 1;
        }
        if self.i >= self.s.len() {
            return;
        }
        let start = self.i;
        self.i += 1;
        if self.s[start] == b'{' {
            self.push(Tok::Punct, start, Jsx::Attr);
            self.modes.push(Mode::JsxExpr);
            return;
        }
        self.push(Tok::Punct, start, Jsx::Tag);
        let mut j = self.i;
        while j < self.s.len() && self.s[j].is_ascii_whitespace() {
            j += 1;
        }
        if self.s.get(j) == Some(&b'/') {
            self.modes.pop();
            self.modes.push(Mode::JsxTag { closing: true });
        } else {
            self.modes.push(Mode::JsxTag { closing: false });
        }
    }
}

fn utf8_len(first: u8) -> usize {
    match first {
        0xF0..=0xFF => 4,
        0xE0..=0xEF => 3,
        0xC0..=0xDF => 2,
        _ => 1,
    }
}

/// For every bracket token ((, [, {) the index of its partner, both ways;
/// u32::MAX when unbalanced.
pub fn match_brackets(src: &str, tokens: &[Token]) -> Vec<u32> {
    let mut out = vec![u32::MAX; tokens.len()];
    let mut stack: Vec<(usize, u8)> = Vec::new();
    for (i, t) in tokens.iter().enumerate() {
        if t.kind != Tok::Punct || t.end - t.start != 1 {
            continue;
        }
        let c = src.as_bytes()[t.start as usize];
        match c {
            b'(' | b'[' | b'{' => stack.push((i, c)),
            b')' | b']' | b'}' => {
                let want = match c {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                if let Some(pos) = stack.iter().rposition(|&(_, o)| o == want) {
                    let (open, _) = stack[pos];
                    stack.truncate(pos);
                    out[open] = i as u32;
                    out[i] = open as u32;
                }
            }
            _ => {}
        }
    }
    out
}
