//! IPC payload shapes shared with the browser mock.
//!
//! The browser mock (src/mock) hand-writes the answer of every command for
//! `pnpm dev` and the e2e suites, so a field renamed, added or removed here
//! drifts from what those suites exercise without any compile error. This test
//! serialises one sample of each main command's return value and compares the
//! resulting field list with tests/contract/ipc-shapes.json;
//! src/mock/ipcContract.test.ts checks the mock's answers against that file.
//!
//! Samples are struct literals on purpose: a new payload field stops the test
//! build until the sample (and then the snapshot) is updated. Every Option is
//! Some so the snapshot records the type behind it.
//!
//! After an intended payload change, regenerate the snapshot and update the
//! mock until `pnpm run test:unit` passes again:
//!
//!     LUME_UPDATE_IPC_SHAPES=1 cargo test ipc_contract

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// One command's sample answer.
pub(crate) struct Sample {
    pub command: &'static str,
    pub value: Value,
    /// Field paths the command may leave out (`skip_serializing_if`).
    pub optional: Vec<&'static str>,
    /// Paths of string-keyed maps whose keys are data, not field names.
    pub maps: Vec<&'static str>,
}

pub(crate) fn sample(command: &'static str, value: impl Serialize) -> Sample {
    Sample {
        command,
        value: serde_json::to_value(value).expect("IPC payloads serialise"),
        optional: Vec::new(),
        maps: Vec::new(),
    }
}

impl Sample {
    pub(crate) fn optional(mut self, paths: &[&'static str]) -> Sample {
        self.optional.extend_from_slice(paths);
        self
    }

    pub(crate) fn maps(mut self, paths: &[&'static str]) -> Sample {
        self.maps.extend_from_slice(paths);
        self
    }
}

#[derive(Serialize)]
struct Shape {
    /// Field path ("$", "$.files[].path", "$.commits{}.oid") -> JSON kind.
    fields: BTreeMap<String, String>,
    optional: Vec<&'static str>,
    maps: Vec<&'static str>,
}

fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Same walk as `shapeOf` in src/mock/ipcContract.test.ts.
fn flatten(value: &Value, path: &str, maps: &[&str], out: &mut BTreeMap<String, String>) {
    let is_map = maps.contains(&path);
    let kind = if is_map { "map" } else { kind(value) };
    if let Some(previous) = out.insert(path.to_string(), kind.to_string()) {
        assert_eq!(previous, kind, "{path}: samples disagree on the kind");
    }
    match value {
        Value::Array(items) => {
            assert!(!items.is_empty(), "{path}: give the sample one element");
            for item in items {
                flatten(item, &format!("{path}[]"), maps, out);
            }
        }
        Value::Object(fields) if is_map => {
            assert!(!fields.is_empty(), "{path}: give the sample one entry");
            for item in fields.values() {
                flatten(item, &format!("{path}{{}}"), maps, out);
            }
        }
        Value::Object(fields) => {
            for (key, item) in fields {
                flatten(item, &format!("{path}.{key}"), maps, out);
            }
        }
        Value::Null => panic!("{path}: use Some(..) so the snapshot records a type"),
        _ => {}
    }
}

fn samples() -> Vec<Sample> {
    let mut all = Vec::new();
    all.extend(crate::git::contract::samples());
    all.extend(crate::files::contract::samples());
    all.push(sample(
        "workspace_open",
        crate::workspace::WorkspaceInfo {
            id: "/repo".into(),
            name: "repo".into(),
            path: "/repo".into(),
            is_git: true,
            git_branch: Some("main".into()),
            git_root: Some("/repo".into()),
        },
    ));
    all.push(sample(
        "terminal_create",
        crate::terminal::TerminalInfo {
            id: "t1".into(),
            shell: "/bin/zsh".into(),
            cwd: "/repo".into(),
            cols: 80,
            rows: 24,
        },
    ));
    all.push(sample(
        "update_check",
        Some(crate::app::updater::UpdateInfo {
            version: "0.2.0".into(),
            current_version: "0.1.0".into(),
            date: Some("2026-12-01T00:00:00Z".into()),
            notes: Some("Notes".into()),
        }),
    ));
    all.push(sample(
        "update_location",
        crate::app::updater::UpdateLocation {
            writable: false,
            reason: Some("dmg".into()),
        },
    ));
    all.push(sample(
        "terminal_foreground",
        crate::terminal::TerminalForeground {
            busy: true,
            name: Some("vim".into()),
        },
    ));
    all
}

fn render() -> String {
    let mut shapes = BTreeMap::new();
    for sample in samples() {
        let mut fields = BTreeMap::new();
        flatten(&sample.value, "$", &sample.maps, &mut fields);
        let shape = Shape {
            fields,
            optional: sample.optional,
            maps: sample.maps,
        };
        assert!(
            shapes.insert(sample.command, shape).is_none(),
            "{}: two samples for one command",
            sample.command
        );
    }
    serde_json::to_string_pretty(&shapes).expect("shapes serialise") + "\n"
}

#[test]
fn ipc_shapes_snapshot_is_current() {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/contract/ipc-shapes.json");
    let current = render();
    if std::env::var_os("LUME_UPDATE_IPC_SHAPES").is_some() {
        std::fs::write(&path, &current).expect("write ipc-shapes.json");
        return;
    }
    let stored = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        stored == current,
        "tests/contract/ipc-shapes.json is out of date with the Rust payloads.\n\
         Regenerate it with LUME_UPDATE_IPC_SHAPES=1 cargo test ipc_contract,\n\
         then make src/mock agree (pnpm run test:unit runs src/mock/ipcContract.test.ts)."
    );
}
