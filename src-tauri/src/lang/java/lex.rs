//! Java tokenizer: identifiers, keywords, numbers, string / text block /
//! char literals, operators and comments (kept aside for Javadoc). Every
//! '>' is its own token so nested generics close one bracket at a time.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tok {
    Ident,
    Num,
    Str,
    Char,
    /// Operators and punctuation; "->", "::", "...", "++", "--", "&&",
    /// "||", "==" and "!=" are single tokens, everything else one char.
    Op,
}

#[derive(Clone, Copy, Debug)]
pub struct Token {
    pub kind: Tok,
    pub start: u32,
    pub end: u32,
}

pub struct Lexed {
    pub tokens: Vec<Token>,
    /// Byte ranges of comments, in source order.
    pub comments: Vec<(u32, u32)>,
}

pub const KEYWORDS: &[&str] = &[
    "abstract",
    "assert",
    "boolean",
    "break",
    "byte",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "continue",
    "default",
    "do",
    "double",
    "else",
    "enum",
    "extends",
    "final",
    "finally",
    "float",
    "for",
    "goto",
    "if",
    "implements",
    "import",
    "instanceof",
    "int",
    "interface",
    "long",
    "native",
    "new",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "short",
    "static",
    "strictfp",
    "super",
    "switch",
    "synchronized",
    "this",
    "throw",
    "throws",
    "transient",
    "try",
    "void",
    "volatile",
    "while",
    "true",
    "false",
    "null",
];

pub fn is_keyword(s: &str) -> bool {
    KEYWORDS.contains(&s)
}

pub const PRIMITIVES: &[&str] = &[
    "boolean", "byte", "char", "short", "int", "long", "float", "double", "void",
];

fn ident_start(c: char) -> bool {
    c == '_' || c == '$' || c.is_alphabetic()
}

fn ident_part(c: char) -> bool {
    c == '_' || c == '$' || c.is_alphanumeric()
}

pub fn lex(text: &str) -> Lexed {
    let b = text.as_bytes();
    let n = b.len();
    let mut tokens = Vec::with_capacity(n / 4);
    let mut comments = Vec::new();
    let mut i = 0usize;
    let push = |tokens: &mut Vec<Token>, kind, s: usize, e: usize| {
        tokens.push(Token {
            kind,
            start: s as u32,
            end: e as u32,
        })
    };
    while i < n {
        let c = b[i];
        if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' || c == 0x0c {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'/' {
            let s = i;
            while i < n && b[i] != b'\n' {
                i += 1;
            }
            comments.push((s as u32, i as u32));
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            let s = i;
            i += 2;
            while i < n && !(b[i] == b'*' && i + 1 < n && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(n);
            comments.push((s as u32, i as u32));
            continue;
        }
        if c == b'"' {
            let s = i;
            if i + 2 < n && b[i + 1] == b'"' && b[i + 2] == b'"' {
                // Text block: """ ... """ (backslash escapes still apply).
                i += 3;
                while i < n {
                    if b[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if b[i] == b'"' && i + 2 < n && b[i + 1] == b'"' && b[i + 2] == b'"' {
                        i += 3;
                        break;
                    }
                    i += 1;
                }
            } else {
                i += 1;
                while i < n && b[i] != b'"' && b[i] != b'\n' {
                    if b[i] == b'\\' {
                        i += 1;
                    }
                    i += 1;
                }
                i = (i + 1).min(n);
            }
            push(&mut tokens, Tok::Str, s, i.min(n));
            i = i.min(n);
            continue;
        }
        if c == b'\'' {
            let s = i;
            i += 1;
            while i < n && b[i] != b'\'' && b[i] != b'\n' {
                if b[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
            i = (i + 1).min(n);
            push(&mut tokens, Tok::Char, s, i);
            continue;
        }
        if c.is_ascii_digit() || c == b'.' && i + 1 < n && b[i + 1].is_ascii_digit() {
            let s = i;
            i += 1;
            while i < n {
                let d = b[i];
                if d.is_ascii_alphanumeric() || d == b'_' || d == b'.' {
                    i += 1;
                } else if (d == b'+' || d == b'-')
                    && matches!(b[i - 1], b'e' | b'E' | b'p' | b'P')
                    && !(b[s] == b'0'
                        && s + 1 < n
                        && matches!(b[s + 1], b'x' | b'X')
                        && matches!(b[i - 1], b'e' | b'E'))
                {
                    i += 1;
                } else {
                    break;
                }
            }
            push(&mut tokens, Tok::Num, s, i);
            continue;
        }
        if c >= 0x80 || ident_start(c as char) {
            let ch = text[i..].chars().next().unwrap();
            if ident_start(ch) {
                let s = i;
                i += ch.len_utf8();
                while i < n {
                    let ch = text[i..].chars().next().unwrap();
                    if ident_part(ch) {
                        i += ch.len_utf8();
                    } else {
                        break;
                    }
                }
                push(&mut tokens, Tok::Ident, s, i);
            } else {
                i += ch.len_utf8();
            }
            continue;
        }
        let two = if i + 1 < n {
            &b[i..i + 2]
        } else {
            &b[i..i + 1]
        };
        if i + 2 < n && &b[i..i + 3] == b"..." {
            push(&mut tokens, Tok::Op, i, i + 3);
            i += 3;
            continue;
        }
        if matches!(
            two,
            b"->" | b"::" | b"++" | b"--" | b"&&" | b"||" | b"==" | b"!="
        ) {
            push(&mut tokens, Tok::Op, i, i + 2);
            i += 2;
            continue;
        }
        push(&mut tokens, Tok::Op, i, i + 1);
        i += 1;
    }
    Lexed { tokens, comments }
}
