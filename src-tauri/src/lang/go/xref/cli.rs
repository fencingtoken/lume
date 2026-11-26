//! Benchmark seam: the go_nav_cli example (tests/go-eval harness) calls
//! these with the harness's request shape { workspacePath, filePath,
//! utf16Offset, ... } and gets its answer shape back: locations as
//! { path, line, column } with a 1-based line and 1-based UTF-16 column,
//! hover as { signature }. No editor buffer: files are read from disk.

use super::locate::GoLocation;
use super::{shared_state, Request};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Args {
    workspace_path: String,
    file_path: String,
    /// UTF-16 offset into the file on disk.
    utf16_offset: Option<u32>,
    /// Fallback when utf16Offset is absent: also UTF-16.
    offset: Option<u32>,
    text: Option<String>,
}

fn request(args: Value) -> Result<Request, String> {
    let a: Args = serde_json::from_value(args).map_err(|e| format!("bad arguments: {e}"))?;
    Ok(Request {
        workspace: a.workspace_path,
        path: a.file_path,
        text: a.text,
        offset: a.utf16_offset.or(a.offset).unwrap_or(0),
    })
}

fn harness_location(loc: &GoLocation) -> Value {
    json!({
        "path": loc.path,
        "line": loc.start.line + 1,
        "column": loc.start.column_utf16 + 1,
        "external": loc.external,
        "kind": loc.kind,
    })
}

const CLIENT: &str = "cli";

pub fn definition(args: Value) -> Result<Value, String> {
    let found = super::definition_sync(shared_state(), CLIENT, request(args)?)?;
    Ok(
        json!({ "locations": found.iter().map(harness_location).collect::<Vec<_>>(), "approximate": false }),
    )
}

pub fn hover(args: Value) -> Result<Value, String> {
    let found = super::hover_sync(shared_state(), CLIENT, request(args)?)?;
    Ok(match found {
        Some(h) => json!({ "signature": h.signature, "typeString": h.type_string, "doc": h.doc }),
        None => Value::Null,
    })
}

pub fn implementations(args: Value) -> Result<Value, String> {
    let found = super::implementations_sync(shared_state(), CLIENT, request(args)?)?;
    let list: Vec<Value> = found
        .iter()
        .map(|i| harness_location(&i.location))
        .collect();
    Ok(json!({ "locations": list, "approximate": false }))
}

pub fn references(args: Value) -> Result<Value, String> {
    let found = super::references_sync(shared_state(), CLIENT, request(args)?)?;
    let list: Vec<Value> = found
        .iter()
        .map(|r| harness_location(&r.location))
        .collect();
    Ok(json!({ "locations": list, "approximate": false }))
}
