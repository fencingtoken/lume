//! Sample answers of the file commands for the IPC shape snapshot
//! (see crate::ipc_contract). Struct literals, so a new payload field fails
//! the test build until the sample and tests/contract/ipc-shapes.json follow.

use super::assets::AssetResult;
use super::search::{SearchHit, SearchResult};
use super::stat::FileStat;
use super::types::{DiffStats, FileContent, FileNode, WriteResult};
use crate::ipc_contract::{sample, Sample};

fn s(text: &str) -> String {
    text.to_string()
}

fn node() -> FileNode {
    FileNode {
        name: s("a.ts"),
        path: s("/repo/src/a.ts"),
        rel_path: s("src/a.ts"),
        kind: s("file"),
        size: 1,
        is_symlink: false,
        hidden: false,
    }
}

fn asset() -> AssetResult {
    AssetResult {
        path: s("/repo/docs/assets/a.png"),
        relative: s("assets/a.png"),
        created: true,
    }
}

pub(crate) fn samples() -> Vec<Sample> {
    vec![
        sample("fs_list_dir", vec![node()]),
        sample("fs_create", node()),
        sample("fs_rename", node()),
        sample("fs_copy", node()),
        sample(
            "fs_read_file",
            FileContent {
                path: s("/repo/src/a.ts"),
                name: s("a.ts"),
                rel_path: s("src/a.ts"),
                kind: s("text"),
                content: Some(s("a\n")),
                encoding: s("utf-8"),
                size: 1,
                truncated: false,
                eol: s("lf"),
                lines: 1,
                mtime: 1,
            },
        ),
        sample(
            "fs_diff_stats",
            DiffStats {
                additions: 1,
                deletions: 1,
            },
        ),
        sample(
            "fs_write",
            WriteResult {
                path: s("/repo/src/a.ts"),
                mtime: 1,
                size: 1,
            },
        ),
        sample(
            "fs_stat",
            vec![Some(FileStat {
                path: s("/repo/src/a.ts"),
                mtime: 1,
                size: 1,
            })],
        ),
        sample("fs_file_index", vec![s("src/a.ts")]),
        sample(
            "search_text",
            SearchResult {
                hits: vec![SearchHit {
                    path: s("/repo/src/a.ts"),
                    rel_path: s("src/a.ts"),
                    line: 1,
                    column: 1,
                    preview: s("a"),
                    match_start: 0,
                    match_end: 1,
                }],
                truncated: false,
                files_scanned: 1,
                cancelled: false,
            },
        ),
        sample("md_asset_write", asset()),
        sample("md_asset_import", asset()),
    ]
}
