//! Reading-oriented Go front end: lexer and error-tolerant parser.
//!
//! parse_file never fails and never panics: incomplete editor buffers yield a
//! partial tree with Bad nodes and SyntaxError entries. Positions are UTF-8
//! byte offsets (see pos::LineIndex for line/column conversion).

// Consumed by the go types/xref layers being built on top of it.
#![allow(dead_code)]

pub mod ast;
mod lexer;
mod parser;
pub mod pos;
pub mod walk;

#[cfg(test)]
mod tests;

pub use ast::*;
#[allow(unused_imports)]
pub use pos::{LineIndex, Span};

#[derive(Clone, Copy, Debug, Default)]
pub struct ParseOptions {
    /// Skip function and method bodies (Block with no statements), for
    /// loading dependency packages where only signatures matter.
    pub skip_bodies: bool,
    /// Stop after the package clause and the import declarations.
    pub imports_only: bool,
}

/// Parse a whole file.
pub fn parse_file(src: &str) -> File {
    parser::parse(src, ParseOptions::default())
}

pub fn parse_file_with(src: &str, options: ParseOptions) -> File {
    parser::parse(src, options)
}

/// Value of a Go string, raw string or rune literal as written in source
/// (quotes included). None when malformed.
pub fn unquote(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    if bytes.len() < 2 {
        return None;
    }
    let (open, close) = (bytes[0], bytes[bytes.len() - 1]);
    let inner = &raw[1..raw.len() - 1];
    match (open, close) {
        (b'\x60', b'\x60') => Some(inner.replace('\r', "")),
        (b'"', b'"') | (b'\'', b'\'') => unescape(inner),
        _ => None,
    }
}

fn unescape(s: &str) -> Option<String> {
    if !s.contains('\\') {
        return Some(s.to_string());
    }
    let mut out: Vec<u8> = Vec::with_capacity(s.len());
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let c = *b.get(i + 1)?;
        i += 2;
        let simple = match c {
            b'a' => Some(7),
            b'b' => Some(8),
            b'f' => Some(12),
            b'n' => Some(b'\n'),
            b'r' => Some(b'\r'),
            b't' => Some(b'\t'),
            b'v' => Some(11),
            b'\\' => Some(b'\\'),
            b'\'' => Some(b'\''),
            b'"' => Some(b'"'),
            _ => None,
        };
        if let Some(v) = simple {
            out.push(v);
            continue;
        }
        let (digits, radix) = match c {
            b'x' => (2, 16),
            b'u' => (4, 16),
            b'U' => (8, 16),
            b'0'..=b'7' => {
                i -= 1;
                (3, 8)
            }
            _ => return None,
        };
        let text = s.get(i..i + digits)?;
        let v = u32::from_str_radix(text, radix).ok()?;
        i += digits;
        if c == b'x' || radix == 8 {
            out.push(u8::try_from(v).ok()?);
        } else {
            let ch = char::from_u32(v)?;
            let mut buf = [0u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
        }
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}
