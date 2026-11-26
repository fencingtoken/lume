//! IPC result types and byte-offset to line/column conversion.
//!
//! The checker works in UTF-8 byte offsets. The renderer works in UTF-16
//! offsets (JS strings, CodeMirror) and shows code-point columns, so every
//! location carries both. Lines and columns are zero-based.

use crate::lang::go::syntax::{LineIndex, Span};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Longest preview line sent over IPC, in chars.
const PREVIEW_CHARS: usize = 160;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoPosition {
    pub line: u32,
    /// Column in code points.
    pub column: u32,
    /// Column in UTF-16 code units.
    pub column_utf16: u32,
    /// Offset from the file start in UTF-16 code units.
    pub offset_utf16: u32,
}

/// One source range with its file, as every xref command returns it.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoLocation {
    pub path: String,
    /// Outside the workspace (GOROOT, module cache, vendor of another tree).
    pub external: bool,
    pub start: GoPosition,
    pub end: GoPosition,
    /// The trimmed source line of start, capped.
    pub preview: String,
    pub name: String,
    /// var const type func method field param pkgname label builtin typeparam.
    pub kind: String,
}

/// Source texts and line indexes of the files one request touches. The
/// overlay (the editor buffer) wins over the disk copy for its path.
#[derive(Default)]
pub struct Texts {
    overlay: Option<(PathBuf, String)>,
    cache: HashMap<PathBuf, Option<(String, LineIndex)>>,
}

impl Texts {
    pub fn new(overlay: Option<(PathBuf, String)>) -> Texts {
        Texts {
            overlay,
            cache: HashMap::new(),
        }
    }

    pub fn get(&mut self, path: &Path) -> Option<&(String, LineIndex)> {
        if !self.cache.contains_key(path) {
            let text = match &self.overlay {
                Some((p, t)) if p == path => Some(t.clone()),
                _ => std::fs::read(path)
                    .ok()
                    .map(|b| String::from_utf8_lossy(&b).into_owned()),
            };
            let entry = text.map(|t| {
                let index = LineIndex::new(&t);
                (t, index)
            });
            self.cache.insert(path.to_path_buf(), entry);
        }
        self.cache.get(path).and_then(|e| e.as_ref())
    }

    pub fn location(
        &mut self,
        path: &Path,
        span: Span,
        name: &str,
        kind: &str,
        external: bool,
    ) -> Option<GoLocation> {
        let (text, index) = self.get(path)?;
        let start = position(text, index, span.start);
        let end = position(text, index, span.end.max(span.start));
        Some(GoLocation {
            path: path.to_string_lossy().into_owned(),
            external,
            preview: preview(text, index, span.start),
            start,
            end,
            name: name.to_string(),
            kind: kind.to_string(),
        })
    }
}

pub fn position(text: &str, index: &LineIndex, offset: u32) -> GoPosition {
    let (line, column) = index.line_col(text, offset);
    let (_, column_utf16) = index.line_col_utf16(text, offset);
    GoPosition {
        line,
        column,
        column_utf16,
        offset_utf16: utf16_offset(text, offset),
    }
}

fn preview(text: &str, index: &LineIndex, offset: u32) -> String {
    let line = index.line(offset);
    let start = index.line_start(line).unwrap_or(0) as usize;
    let end = index
        .line_start(line + 1)
        .map(|e| e as usize)
        .unwrap_or(text.len());
    let raw = text.get(start..end).unwrap_or("").trim();
    if raw.chars().count() <= PREVIEW_CHARS {
        return raw.to_string();
    }
    let mut cut: String = raw.chars().take(PREVIEW_CHARS).collect();
    cut.push('…');
    cut
}

/// UTF-16 offset of a UTF-8 byte offset (clamped to a char boundary).
pub fn utf16_offset(text: &str, offset: u32) -> u32 {
    let mut end = (offset as usize).min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].chars().map(|c| c.len_utf16() as u32).sum()
}

/// UTF-8 byte offset of a UTF-16 offset; an offset inside a surrogate
/// pair stays before the char, past the end clamps to the end.
pub fn byte_offset(text: &str, offset_utf16: u32) -> u32 {
    let mut seen = 0u32;
    for (i, c) in text.char_indices() {
        if seen >= offset_utf16 {
            return i as u32;
        }
        seen += c.len_utf16() as u32;
        if seen > offset_utf16 {
            return i as u32;
        }
    }
    text.len() as u32
}
