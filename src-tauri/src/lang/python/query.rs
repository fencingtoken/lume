//! Synchronous bodies and wire types of the py_definition / py_hover
//! commands.

use super::resolve::{Mode, Outcome, Resolver};
use super::scope;
use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PyLocation {
    pub path: String,
    /// 1-based.
    pub line: u32,
    /// 1-based, in UTF-16 code units (the editor's unit).
    pub column: u32,
    pub external: bool,
    pub kind: String,
    pub name: String,
    pub signature: Option<String>,
    pub doc: Option<String>,
    pub detail: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PyDefinition {
    pub locations: Vec<PyLocation>,
    pub approximate: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PyHover {
    pub name: String,
    pub kind: String,
    pub signature: String,
    pub doc: Option<String>,
    pub location: Option<PyLocation>,
    pub approximate: bool,
}

fn document_text(path: &str, text: Option<String>) -> Option<String> {
    match text {
        Some(text) => Some(text),
        None => std::fs::read_to_string(path).ok(),
    }
}

fn outcome(workspace: &str, path: &str, text: Option<String>, offset: u32, mode: Mode) -> Option<Outcome> {
    let text = document_text(path, text)?;
    let analysis = scope::analyze(&text);
    let mut resolver = Resolver::new(workspace, path, &analysis, mode);
    Some(resolver.run(offset))
}

pub fn definition_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset: u32,
) -> PyDefinition {
    let Some(outcome) = outcome(workspace, path, text, offset, Mode::Definition) else {
        return PyDefinition::default();
    };
    let locations: Vec<PyLocation> = outcome
        .locations
        .into_iter()
        .filter(|location| !location.path.is_empty())
        .collect();
    if locations.is_empty() {
        return PyDefinition::default();
    }
    PyDefinition {
        locations,
        approximate: outcome.approximate,
    }
}

pub fn hover_sync(
    workspace: &str,
    path: &str,
    text: Option<String>,
    offset: u32,
) -> Option<PyHover> {
    let outcome = outcome(workspace, path, text, offset, Mode::Hover)?;
    let best = outcome.locations.first()?.clone();
    let signature = best
        .signature
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{} {}", best.kind, best.name));
    let doc = best.doc.clone().filter(|d| !d.is_empty());
    let location = if best.path.is_empty() {
        None
    } else {
        Some(best.clone())
    };
    Some(PyHover {
        name: best.name,
        kind: best.kind,
        signature,
        doc,
        location,
        approximate: outcome.approximate,
    })
}
