//! Code navigation for the languages the viewer understands without an LSP.

use serde::Serialize;

pub(crate) mod go;
pub(crate) mod java;
pub(crate) mod python;
pub(crate) mod ts;

/// One outline entry of the Go / Python scanners. Field names cross the IPC
/// boundary and match ts_outline / java_outline.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSymbol {
    pub name: String,
    /// A CodeSymbolKind.
    pub kind: String,
    /// 1-based.
    pub line: u32,
    /// 1-based, in code points.
    pub column: u32,
    /// 1-based, in UTF-16 code units.
    pub column_utf16: u32,
    pub depth: u32,
    pub detail: Option<String>,
}

/// UTF-8 byte length of the identifier character at `index`, or 0. Mirrors
/// the TS scanners' \p{L} / \p{Nd} rules closely enough for outline names.
pub(crate) fn ident_char_len(text: &str, index: usize, first: bool) -> usize {
    let Some(ch) = text.get(index..).and_then(|rest| rest.chars().next()) else {
        return 0;
    };
    if ch.is_ascii() {
        let code = ch as u8;
        let letter = code.is_ascii_alphabetic() || code == b'_';
        if letter || (!first && code.is_ascii_digit()) {
            1
        } else {
            0
        }
    } else if first {
        if ch.is_alphabetic() {
            ch.len_utf8()
        } else {
            0
        }
    } else if ch.is_alphanumeric() {
        ch.len_utf8()
    } else {
        0
    }
}

/// Cap a detail line at 120 UTF-16 code units, ending in an ellipsis when cut.
pub(crate) fn cap_detail_utf16(text: &str) -> String {
    const DETAIL_MAX: usize = 120;
    if text.encode_utf16().count() <= DETAIL_MAX {
        return text.to_string();
    }
    let mut out = String::new();
    let mut units = 0usize;
    for ch in text.chars() {
        let width = ch.len_utf16();
        if units + width > DETAIL_MAX - 1 {
            break;
        }
        out.push(ch);
        units += width;
    }
    out.push('…');
    out
}

/// (line, column in code points, column in UTF-16), all 1-based.
pub(crate) fn outline_position(line_starts: &[usize], text: &str, offset: usize) -> (u32, u32, u32) {
    let line = line_starts.partition_point(|&start| start <= offset).max(1);
    let start = line_starts[line - 1];
    let end = offset.min(text.len());
    let slice = text.get(start..end).unwrap_or("");
    let column = slice.chars().count() as u32;
    let column_utf16 = slice.chars().map(|ch| ch.len_utf16() as u32).sum::<u32>();
    (line as u32, column + 1, column_utf16 + 1)
}

pub(crate) fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            starts.push(index + 1);
        }
    }
    starts
}
