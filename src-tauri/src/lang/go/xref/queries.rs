//! The four xref queries on one workspace session: definition, hover,
//! implementations and references.

use super::engine::{Def, Engine, Implements, Key, Obj, ObjInfo};
use super::index::WorkspaceIndex;
use super::locate::{position, GoLocation, GoPosition, Texts};
use super::state::Ticket;
use crate::lang::go::syntax::{self, walk, Span};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoHover {
    /// gopls-like declaration line, e.g. "func (c *Client) Do(req *Request) (*Response, error)".
    pub signature: String,
    pub type_string: String,
    pub doc: String,
    /// The identifier under the cursor.
    pub start: Option<GoPosition>,
    pub end: Option<GoPosition>,
    pub definition: Option<GoLocation>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoImplementation {
    #[serde(flatten)]
    pub location: GoLocation,
    /// The result is an interface type or interface method.
    pub is_interface: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoReference {
    #[serde(flatten)]
    pub location: GoLocation,
    /// This occurrence declares the symbol.
    pub is_definition: bool,
    /// Set when the occurrence belongs to a partner method rather than the
    /// queried one: "interface" (an interface method the queried method
    /// implements) or "implementation" (a method implementing it).
    pub via: Option<&'static str>,
    /// Qualified receiver type of that partner method, e.g. "io.Reader".
    pub via_name: Option<String>,
}

/// Everything a query needs: the engine, the workspace index, the files.
pub struct Query<'a> {
    pub engine: &'a mut dyn Engine,
    pub index: &'a mut WorkspaceIndex,
    pub texts: &'a mut Texts,
    pub ticket: &'a Ticket,
    /// Package dirs touched, for the session's package LRU.
    pub touched: &'a mut Vec<PathBuf>,
}

impl Query<'_> {
    fn def_location(&mut self, def: &Def) -> Option<GoLocation> {
        if def.path.is_empty() {
            return None;
        }
        self.texts.location(
            Path::new(&def.path),
            def.span,
            &def.name,
            def.kind,
            def.external,
        )
    }

    pub fn definition(&mut self, file: &Path, offset: u32) -> Vec<GoLocation> {
        let Some(def) = self.engine.definition_at(file, offset) else {
            return Vec::new();
        };
        self.def_location(&def).into_iter().collect()
    }

    pub fn hover(&mut self, file: &Path, offset: u32) -> Option<GoHover> {
        let hover = self.engine.hover_at(file, offset)?;
        let definition = self
            .engine
            .definition_at(file, offset)
            .and_then(|d| self.def_location(&d));
        let (start, end) = match self.texts.get(file) {
            Some((text, index)) => {
                let parsed = syntax::parse_file(text);
                match walk::ident_at(&parsed, offset) {
                    Some(id) => (
                        Some(position(text, index, id.span.start)),
                        Some(position(text, index, id.span.end)),
                    ),
                    None => (None, None),
                }
            }
            None => (None, None),
        };
        Some(GoHover {
            signature: hover.signature,
            type_string: hover.type_string,
            doc: hover.doc,
            start,
            end,
            definition,
        })
    }
}

pub(super) fn info_of(engine: &mut dyn Engine, obj: Obj) -> Option<ObjInfo> {
    engine.info(obj)
}

pub(super) fn key_of(info: &ObjInfo) -> Option<Key> {
    info.key.clone().or_else(|| {
        info.def.as_ref().map(|d| Key {
            path: d.path.clone(),
            offset: d.span.start,
            name: d.name.clone(),
        })
    })
}

/// Stable key per object handle, memoized for one request.
pub(super) struct Keys(HashMap<Obj, Option<Key>>);

impl Keys {
    pub fn new() -> Keys {
        Keys(HashMap::new())
    }
    pub fn get(&mut self, engine: &mut dyn Engine, obj: Obj) -> Option<Key> {
        self.0
            .entry(obj)
            .or_insert_with(|| engine.info(obj).as_ref().and_then(key_of))
            .clone()
    }
}

pub(super) fn sort_dedupe<T, F: Fn(&T) -> &GoLocation>(items: &mut Vec<T>, loc: F) {
    items.sort_by(|a, b| {
        let (a, b) = (loc(a), loc(b));
        (a.external, &a.path, a.start.offset_utf16).cmp(&(
            b.external,
            &b.path,
            b.start.offset_utf16,
        ))
    });
    let mut seen: HashSet<(String, u32)> = HashSet::new();
    items.retain(|i| seen.insert((loc(i).path.clone(), loc(i).start.offset_utf16)));
}

/// Whole-identifier occurrence of name in text (cheap prefilter).
pub(super) fn mentions(text: &str, name: &str) -> bool {
    let bytes = text.as_bytes();
    let is_ident = |b: u8| b == b'_' || b.is_ascii_alphanumeric() || b >= 0x80;
    let mut from = 0;
    while let Some(i) = text[from..].find(name) {
        let start = from + i;
        let end = start + name.len();
        let before = start == 0 || !is_ident(bytes[start - 1]);
        let after = end >= bytes.len() || !is_ident(bytes[end]);
        if before && after {
            return true;
        }
        from = start + 1;
        while from < text.len() && !text.is_char_boundary(from) {
            from += 1;
        }
    }
    false
}

pub(super) fn span_in(outer: Span, inner: Span) -> bool {
    outer.start <= inner.start && inner.end <= outer.end
}

pub(super) fn implements_any(i: Implements) -> bool {
    i != Implements::No
}
