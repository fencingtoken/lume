//! Byte spans and line/column conversion.
//!
//! Every AST position is a UTF-8 byte offset into the parsed source. The
//! editor speaks lines and columns, either in code points or in UTF-16 code
//! units (CodeMirror and LSP style), so LineIndex converts both ways. Lines
//! and columns are zero-based; only '\n' ends a line.

/// Half-open byte range [start, end) into the source.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Span {
    pub start: u32,
    pub end: u32,
}

impl Span {
    pub const fn new(start: u32, end: u32) -> Span {
        Span { start, end }
    }

    pub fn len(self) -> u32 {
        self.end.saturating_sub(self.start)
    }

    pub fn is_empty(self) -> bool {
        self.end <= self.start
    }

    /// True when offset lies inside the span or exactly at its end, which is
    /// what a cursor just after an identifier needs.
    pub fn contains(self, offset: u32) -> bool {
        self.start <= offset && offset <= self.end
    }

    /// Smallest span covering both.
    pub fn to(self, other: Span) -> Span {
        Span::new(self.start.min(other.start), self.end.max(other.end))
    }

    pub fn range(self) -> std::ops::Range<usize> {
        self.start as usize..self.end as usize
    }

    /// The covered text, or "" when the span does not fit the source.
    pub fn text(self, src: &str) -> &str {
        src.get(self.range()).unwrap_or("")
    }
}

/// Line starts of one source text.
#[derive(Clone, Debug)]
pub struct LineIndex {
    starts: Vec<u32>,
    len: u32,
}

impl LineIndex {
    pub fn new(src: &str) -> LineIndex {
        let mut starts = vec![0u32];
        for (i, b) in src.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i as u32 + 1);
            }
        }
        LineIndex {
            starts,
            len: src.len() as u32,
        }
    }

    pub fn line_count(&self) -> usize {
        self.starts.len()
    }

    /// Zero-based line containing offset (offsets past the end clamp).
    pub fn line(&self, offset: u32) -> u32 {
        let offset = offset.min(self.len);
        match self.starts.binary_search(&offset) {
            Ok(line) => line as u32,
            Err(next) => next as u32 - 1,
        }
    }

    /// Byte offset of a line start, None past the last line.
    pub fn line_start(&self, line: u32) -> Option<u32> {
        self.starts.get(line as usize).copied()
    }

    /// Zero-based (line, column in code points).
    pub fn line_col(&self, src: &str, offset: u32) -> (u32, u32) {
        let line = self.line(offset);
        let start = self.starts[line as usize] as usize;
        let end = clamp_char(src, offset.min(self.len) as usize);
        (line, src[start..end].chars().count() as u32)
    }

    /// Zero-based (line, column in UTF-16 code units).
    pub fn line_col_utf16(&self, src: &str, offset: u32) -> (u32, u32) {
        let line = self.line(offset);
        let start = self.starts[line as usize] as usize;
        let end = clamp_char(src, offset.min(self.len) as usize);
        let col: usize = src[start..end].chars().map(char::len_utf16).sum();
        (line, col as u32)
    }

    /// Byte offset of (line, code point column); columns past the line end
    /// clamp to it, lines past the end clamp to the source end.
    pub fn offset(&self, src: &str, line: u32, col: u32) -> u32 {
        self.offset_by(src, line, col, |_| 1)
    }

    /// Byte offset of (line, UTF-16 column), clamped like offset.
    pub fn offset_utf16(&self, src: &str, line: u32, col: u32) -> u32 {
        self.offset_by(src, line, col, |c| c.len_utf16() as u32)
    }

    fn offset_by(&self, src: &str, line: u32, col: u32, width: impl Fn(char) -> u32) -> u32 {
        let Some(start) = self.line_start(line) else {
            return self.len;
        };
        let rest = &src[start as usize..];
        let mut seen = 0u32;
        for (i, c) in rest.char_indices() {
            if c == '\n' || seen >= col {
                return start + i as u32;
            }
            seen += width(c);
            if seen > col {
                // col points inside a surrogate pair: stay before the char.
                return start + i as u32;
            }
        }
        self.len
    }
}

fn clamp_char(src: &str, mut i: usize) -> usize {
    while i > 0 && !src.is_char_boundary(i) {
        i -= 1;
    }
    i
}
