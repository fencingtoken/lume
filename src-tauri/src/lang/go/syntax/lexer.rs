//! Go tokenizer with automatic semicolon insertion and comment grouping.
//!
//! The whole file is tokenized up front into a Vec, which keeps the parser
//! simple (cheap arbitrary lookahead) and fast. Comments do not appear in the
//! token stream; they are grouped like go/parser does and each token records
//! how many groups start before it, so the parser can find the comments in
//! any gap between two tokens.

use super::ast::{Comment, CommentGroup, SyntaxError};
use super::pos::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum T {
    Eof,
    Illegal,
    Ident,
    Int,
    Float,
    Imag,
    Char,
    Str,
    Add,
    Sub,
    Mul,
    Quo,
    Rem,
    And,
    Or,
    Xor,
    Shl,
    Shr,
    AndNot,
    AddAssign,
    SubAssign,
    MulAssign,
    QuoAssign,
    RemAssign,
    AndAssign,
    OrAssign,
    XorAssign,
    ShlAssign,
    ShrAssign,
    AndNotAssign,
    LAnd,
    LOr,
    Arrow,
    Inc,
    Dec,
    Eql,
    Lss,
    Gtr,
    Assign,
    Not,
    Neq,
    Leq,
    Geq,
    Define,
    Ellipsis,
    LParen,
    LBrack,
    LBrace,
    Comma,
    Period,
    RParen,
    RBrack,
    RBrace,
    Semi,
    Colon,
    Tilde,
    Break,
    Case,
    Chan,
    Const,
    Continue,
    Default,
    Defer,
    Else,
    Fallthrough,
    For,
    Func,
    Go,
    Goto,
    If,
    Import,
    Interface,
    Map,
    Package,
    Range,
    Return,
    Select,
    Struct,
    Switch,
    Type,
    Var,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Token {
    pub kind: T,
    /// Semicolon inserted at a newline or at EOF.
    pub auto: bool,
    pub start: u32,
    pub end: u32,
    /// Zero-based line of start.
    pub line: u32,
    /// Number of comment groups that start before this token.
    pub gidx: u32,
}

/// Comment group plus what doc attachment needs.
#[derive(Clone, Debug)]
pub(super) struct GroupInfo {
    pub start_line: u32,
    pub end_line: u32,
    /// First group after a token that starts on that token's line (a
    /// candidate line comment, never a doc comment).
    pub trailing: bool,
}

pub(super) struct Lexed {
    pub tokens: Vec<Token>,
    pub groups: Vec<CommentGroup>,
    pub infos: Vec<GroupInfo>,
    pub errors: Vec<SyntaxError>,
}

fn keyword(s: &[u8]) -> Option<T> {
    Some(match s {
        b"break" => T::Break,
        b"case" => T::Case,
        b"chan" => T::Chan,
        b"const" => T::Const,
        b"continue" => T::Continue,
        b"default" => T::Default,
        b"defer" => T::Defer,
        b"else" => T::Else,
        b"fallthrough" => T::Fallthrough,
        b"for" => T::For,
        b"func" => T::Func,
        b"go" => T::Go,
        b"goto" => T::Goto,
        b"if" => T::If,
        b"import" => T::Import,
        b"interface" => T::Interface,
        b"map" => T::Map,
        b"package" => T::Package,
        b"range" => T::Range,
        b"return" => T::Return,
        b"select" => T::Select,
        b"struct" => T::Struct,
        b"switch" => T::Switch,
        b"type" => T::Type,
        b"var" => T::Var,
        _ => return None,
    })
}

struct Pending {
    span: Span,
    start_line: u32,
    end_line: u32,
}

struct Lexer<'a> {
    src: &'a str,
    b: &'a [u8],
    i: usize,
    line: u32,
    semi: bool,
    out: Lexed,
    pending: Vec<Pending>,
    /// Line of the end of the last non-auto token.
    prev_line: Option<u32>,
}

pub(super) fn lex(src: &str) -> Lexed {
    let mut lx = Lexer {
        src,
        b: src.as_bytes(),
        i: 0,
        line: 0,
        semi: false,
        out: Lexed {
            tokens: Vec::with_capacity(src.len() / 4 + 4),
            groups: Vec::new(),
            infos: Vec::new(),
            errors: Vec::new(),
        },
        pending: Vec::new(),
        prev_line: None,
    };
    if src.starts_with('\u{feff}') {
        lx.i = 3;
    }
    lx.run();
    lx.out
}

impl<'a> Lexer<'a> {
    fn error(&mut self, start: usize, end: usize, message: &str) {
        self.out.errors.push(SyntaxError {
            span: Span::new(start as u32, end as u32),
            message: message.to_string(),
        });
    }

    fn push(&mut self, kind: T, start: usize, end: usize, auto: bool, line: u32) {
        if !auto {
            self.flush_comments();
        }
        self.out.tokens.push(Token {
            kind,
            auto,
            start: start as u32,
            end: end as u32,
            line,
            gidx: self.out.groups.len() as u32,
        });
        if !auto {
            self.prev_line = Some(self.line);
        }
        self.semi = matches!(
            kind,
            T::Ident
                | T::Int
                | T::Float
                | T::Imag
                | T::Char
                | T::Str
                | T::Break
                | T::Continue
                | T::Fallthrough
                | T::Return
                | T::Inc
                | T::Dec
                | T::RParen
                | T::RBrack
                | T::RBrace
        );
    }

    /// Group the comments seen since the last real token (go/parser rules:
    /// a first group on the previous token's line takes only comments on
    /// that same line; later groups allow one line break between comments).
    fn flush_comments(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending);
        let mut k = 0;
        let mut first = true;
        while k < pending.len() {
            let trailing = first && self.prev_line == Some(pending[k].start_line);
            let gap = if trailing { 0 } else { 1 };
            let start_line = pending[k].start_line;
            let mut end_line = pending[k].end_line;
            let mut list = vec![self.comment(&pending[k])];
            k += 1;
            while k < pending.len() && pending[k].start_line <= end_line + gap {
                end_line = pending[k].end_line;
                list.push(self.comment(&pending[k]));
                k += 1;
            }
            self.out.groups.push(CommentGroup { list });
            self.out.infos.push(GroupInfo {
                start_line,
                end_line,
                trailing,
            });
            first = false;
        }
    }

    fn comment(&self, p: &Pending) -> Comment {
        Comment {
            span: p.span,
            text: p.span.text(self.src).to_string(),
        }
    }

    fn run(&mut self) {
        let b = self.b;
        loop {
            // whitespace
            while self.i < b.len() {
                match b[self.i] {
                    b' ' | b'\t' | b'\r' => self.i += 1,
                    b'\n' => {
                        if self.semi {
                            self.push(T::Semi, self.i, self.i, true, self.line);
                        }
                        self.i += 1;
                        self.line += 1;
                    }
                    _ => break,
                }
            }
            if self.i >= b.len() {
                if self.semi {
                    self.push(T::Semi, b.len(), b.len(), true, self.line);
                }
                self.flush_comments();
                let (n, line) = (b.len(), self.line);
                self.push(T::Eof, n, n, false, line);
                return;
            }
            let start = self.i;
            let c = b[start];
            let next = b.get(start + 1).copied().unwrap_or(0);
            if c == b'/' && next == b'/' {
                let end = memchr(b, b'\n', start).unwrap_or(b.len());
                let line = self.line;
                self.pending.push(Pending {
                    span: Span::new(start as u32, end as u32),
                    start_line: line,
                    end_line: line,
                });
                self.i = end;
                continue;
            }
            if c == b'/' && next == b'*' {
                let end = find(b, b"*/", start + 2).map(|e| e + 2);
                let end = end.unwrap_or_else(|| {
                    self.error(start, b.len(), "comment not terminated");
                    b.len()
                });
                let newlines = b[start..end].iter().filter(|&&x| x == b'\n').count() as u32;
                if newlines > 0 && self.semi {
                    self.push(T::Semi, start, start, true, self.line);
                    self.semi = false;
                }
                let line = self.line;
                self.line += newlines;
                self.pending.push(Pending {
                    span: Span::new(start as u32, end as u32),
                    start_line: line,
                    end_line: self.line,
                });
                self.i = end;
                continue;
            }
            let line = self.line;
            let kind = self.scan(start, c, next);
            self.push(kind, start, self.i, false, line);
        }
    }

    /// Scan one token starting at start; advances self.i.
    fn scan(&mut self, start: usize, c: u8, next: u8) -> T {
        let b = self.b;
        if c.is_ascii_alphabetic() || c == b'_' || c >= 0x80 {
            if c >= 0x80 && !self.ident_char_at(start) {
                let ch = self.src[start..].chars().next().unwrap_or('\u{fffd}');
                self.i = start + ch.len_utf8().max(1);
                self.error(start, self.i, "invalid character");
                return T::Illegal;
            }
            let mut i = start;
            while i < b.len() {
                let x = b[i];
                if x.is_ascii_alphanumeric() || x == b'_' {
                    i += 1;
                } else if x >= 0x80 && self.ident_char_at(i) {
                    i += utf8_len(x);
                } else {
                    break;
                }
            }
            self.i = i;
            return keyword(&b[start..i]).unwrap_or(T::Ident);
        }
        if c.is_ascii_digit() || (c == b'.' && next.is_ascii_digit()) {
            return self.number(start);
        }
        self.i = start + 1;
        let at = |k: usize| b.get(start + k).copied().unwrap_or(0);
        let (kind, len) = match c {
            b'"' => return self.string(start, b'"'),
            b'\'' => return self.string(start, b'\''),
            b'\x60' => return self.raw_string(start),
            b'(' => (T::LParen, 1),
            b')' => (T::RParen, 1),
            b'[' => (T::LBrack, 1),
            b']' => (T::RBrack, 1),
            b'{' => (T::LBrace, 1),
            b'}' => (T::RBrace, 1),
            b',' => (T::Comma, 1),
            b';' => (T::Semi, 1),
            b'~' => (T::Tilde, 1),
            b'.' if at(1) == b'.' && at(2) == b'.' => (T::Ellipsis, 3),
            b'.' => (T::Period, 1),
            b':' if at(1) == b'=' => (T::Define, 2),
            b':' => (T::Colon, 1),
            b'+' if at(1) == b'+' => (T::Inc, 2),
            b'+' if at(1) == b'=' => (T::AddAssign, 2),
            b'+' => (T::Add, 1),
            b'-' if at(1) == b'-' => (T::Dec, 2),
            b'-' if at(1) == b'=' => (T::SubAssign, 2),
            b'-' => (T::Sub, 1),
            b'*' if at(1) == b'=' => (T::MulAssign, 2),
            b'*' => (T::Mul, 1),
            b'/' if at(1) == b'=' => (T::QuoAssign, 2),
            b'/' => (T::Quo, 1),
            b'%' if at(1) == b'=' => (T::RemAssign, 2),
            b'%' => (T::Rem, 1),
            b'^' if at(1) == b'=' => (T::XorAssign, 2),
            b'^' => (T::Xor, 1),
            b'<' if at(1) == b'-' => (T::Arrow, 2),
            b'<' if at(1) == b'<' && at(2) == b'=' => (T::ShlAssign, 3),
            b'<' if at(1) == b'<' => (T::Shl, 2),
            b'<' if at(1) == b'=' => (T::Leq, 2),
            b'<' => (T::Lss, 1),
            b'>' if at(1) == b'>' && at(2) == b'=' => (T::ShrAssign, 3),
            b'>' if at(1) == b'>' => (T::Shr, 2),
            b'>' if at(1) == b'=' => (T::Geq, 2),
            b'>' => (T::Gtr, 1),
            b'=' if at(1) == b'=' => (T::Eql, 2),
            b'=' => (T::Assign, 1),
            b'!' if at(1) == b'=' => (T::Neq, 2),
            b'!' => (T::Not, 1),
            b'&' if at(1) == b'^' && at(2) == b'=' => (T::AndNotAssign, 3),
            b'&' if at(1) == b'^' => (T::AndNot, 2),
            b'&' if at(1) == b'&' => (T::LAnd, 2),
            b'&' if at(1) == b'=' => (T::AndAssign, 2),
            b'&' => (T::And, 1),
            b'|' if at(1) == b'|' => (T::LOr, 2),
            b'|' if at(1) == b'=' => (T::OrAssign, 2),
            b'|' => (T::Or, 1),
            _ => {
                self.error(start, start + 1, "invalid character");
                (T::Illegal, 1)
            }
        };
        self.i = start + len;
        kind
    }

    fn ident_char_at(&self, i: usize) -> bool {
        self.src
            .get(i..)
            .and_then(|s| s.chars().next())
            .is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
    }

    fn number(&mut self, start: usize) -> T {
        let b = self.b;
        let mut i = start;
        let hex = b[i] == b'0' && matches!(b.get(i + 1), Some(b'x' | b'X'));
        if b[i] == b'0' && matches!(b.get(i + 1), Some(b'x' | b'X' | b'b' | b'B' | b'o' | b'O')) {
            i += 2;
        }
        let mut float = false;
        while i < b.len() {
            let x = b[i];
            if x.is_ascii_alphanumeric() || x == b'_' {
                let exp = if hex {
                    matches!(x, b'p' | b'P')
                } else {
                    matches!(x, b'e' | b'E')
                };
                i += 1;
                if exp {
                    float = true;
                    if matches!(b.get(i), Some(b'+' | b'-')) {
                        i += 1;
                    }
                }
            } else if x == b'.' && !float && b.get(i + 1) != Some(&b'.') {
                float = true;
                i += 1;
            } else {
                break;
            }
        }
        self.i = i;
        if b[i - 1] == b'i' {
            T::Imag
        } else if float {
            T::Float
        } else {
            T::Int
        }
    }

    fn string(&mut self, start: usize, quote: u8) -> T {
        let b = self.b;
        let mut i = start + 1;
        loop {
            match b.get(i) {
                None | Some(b'\n') => {
                    self.error(
                        start,
                        i,
                        if quote == b'"' {
                            "string literal not terminated"
                        } else {
                            "rune literal not terminated"
                        },
                    );
                    break;
                }
                Some(&x) if x == quote => {
                    i += 1;
                    break;
                }
                Some(b'\\') => {
                    i += if b.get(i + 1).is_some_and(|&n| n != b'\n') {
                        2
                    } else {
                        1
                    }
                }
                Some(_) => i += 1,
            }
        }
        self.i = i;
        if quote == b'"' {
            T::Str
        } else {
            T::Char
        }
    }

    fn raw_string(&mut self, start: usize) -> T {
        let b = self.b;
        let end = match memchr(b, b'\x60', start + 1) {
            Some(e) => e + 1,
            None => {
                self.error(start, b.len(), "raw string literal not terminated");
                b.len()
            }
        };
        self.line += b[start..end].iter().filter(|&&x| x == b'\n').count() as u32;
        self.i = end;
        T::Str
    }
}

fn utf8_len(first: u8) -> usize {
    match first {
        0xf0..=0xff => 4,
        0xe0..=0xef => 3,
        0xc0..=0xdf => 2,
        _ => 1,
    }
}

fn memchr(b: &[u8], needle: u8, from: usize) -> Option<usize> {
    b.get(from..)?
        .iter()
        .position(|&x| x == needle)
        .map(|p| p + from)
}

fn find(b: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    b.get(from..)?
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}
