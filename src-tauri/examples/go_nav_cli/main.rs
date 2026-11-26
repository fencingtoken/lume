//! JSON-lines CLI over Lume's native Go navigation commands, for the
//! accuracy benchmark in tests/go-eval (see docs/GO-NAV-EVAL.md). Not part
//! of the app bundle; build with
//!
//!   cargo build --release --example go_nav_cli --manifest-path src-tauri/Cargo.toml
//!
//! Protocol: one JSON request per stdin line,
//!   {"id": 1, "cmd": "go_definition", "args": {"workspacePath": "...", "filePath": "...", "offset": 120}}
//! answered by one stdout line, {"id": 1, "ok": <value>} or {"id": 1, "error": "..."}.
//! Argument names are the camelCase names the frontend passes to invoke().
//! "commands" lists what is registered.
//!
//! The CLI never runs the go command: go env comes from its environment
//! variables and files on disk (types::file_only_env).
#![allow(dead_code, unused_imports)]

#[path = "../../src/blocking.rs"]
mod blocking;
mod lang;

use lang::go;
use serde_json::{json, Value};
use std::io::{BufRead, Write};

type Handler = fn(Value) -> Result<Value, String>;

/// Registered commands. Adapter seam: a new native command gets one line
/// here and is then reachable from the harness by its name.
const COMMANDS: &[(&str, Handler)] = &[
    ("go_definition", go::xref::cli::definition),
    ("go_hover", go::xref::cli::hover),
    ("go_implementations", go::xref::cli::implementations),
    ("go_references", go::xref::cli::references),
];

fn dispatch(cmd: &str, args: Value) -> Result<Value, String> {
    if cmd == "commands" {
        return Ok(json!(COMMANDS
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>()));
    }
    match COMMANDS.iter().find(|(name, _)| *name == cmd) {
        Some((_, handler)) => handler(args),
        None => Err(format!("unknown command {cmd}")),
    }
}

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => {
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                let cmd = request
                    .get("cmd")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let args = request.get("args").cloned().unwrap_or(json!({}));
                let started = std::time::Instant::now();
                let result = std::panic::catch_unwind(|| dispatch(&cmd, args))
                    .unwrap_or_else(|_| Err(format!("{cmd} panicked")));
                let micros = started.elapsed().as_micros() as u64;
                match result {
                    Ok(value) => json!({ "id": id, "ok": value, "us": micros }),
                    Err(error) => json!({ "id": id, "error": error, "us": micros }),
                }
            }
            Err(error) => json!({ "id": null, "error": format!("bad request: {error}") }),
        };
        let _ = writeln!(stdout, "{response}");
        let _ = stdout.flush();
    }
}
