//! Sample answers of the git commands for the IPC shape snapshot
//! (see crate::ipc_contract). Struct literals, so a new payload field fails
//! the test build until the sample and tests/contract/ipc-shapes.json follow.

use super::blame::{GitBlame, GitBlameCommit, GitBlameHunk, GitFileAt, GitLineBefore};
use super::diff::{GitHunk, GitHunkSet};
use super::range::{GitRangeDiff, GitRangeEnd};
use super::status::{GitHeadText, GitSnapshot};
use super::types::*;
use crate::ipc_contract::{sample, Sample};
use std::collections::HashMap;

fn s(text: &str) -> String {
    text.to_string()
}

fn info() -> GitInfo {
    GitInfo {
        root: s("/repo"),
        branch: s("main"),
        upstream: Some(s("origin/main")),
        ahead: 1,
        behind: 1,
        dirty: true,
        head: s("0123456789abcdef0123456789abcdef01234567"),
        head_short: s("0123456"),
        remote: Some(s("git@example.com:repo.git")),
    }
}

fn status_entry() -> GitStatusEntry {
    GitStatusEntry {
        path: s("/repo/src/a.ts"),
        rel_path: s("src/a.ts"),
        status: s("modified"),
        staged: false,
        additions: Some(1),
        deletions: Some(1),
    }
}

fn commit() -> GitCommit {
    GitCommit {
        id: s("0123456789abcdef0123456789abcdef01234567"),
        short_id: s("0123456"),
        summary: s("summary"),
        body: s("body"),
        author: s("Author"),
        email: s("a@example.com"),
        time: 1,
        parents: vec![s("fedcba9876543210fedcba9876543210fedcba98")],
        refs: vec![GitCommitRef {
            name: s("main"),
            kind: s("branch"),
            is_head: true,
        }],
        local_only: true,
    }
}

fn commit_file() -> GitCommitFile {
    GitCommitFile {
        path: s("src/a.ts"),
        old_path: Some(s("src/old.ts")),
        status: s("modified"),
        additions: 1,
        deletions: 1,
        binary: false,
    }
}

fn diff() -> GitDiff {
    GitDiff {
        path: s("/repo/src/a.ts"),
        old_path: Some(s("/repo/src/old.ts")),
        original: s("a\n"),
        modified: s("b\n"),
        binary: false,
        status: s("modified"),
        additions: 1,
        deletions: 1,
        original_image: Some(s("lume://localhost/__git-blob/0123456.png?ws=%2Frepo")),
        modified_image: Some(s("lume://localhost/repo/a.png")),
    }
}

/// Image fields are only sent for image files (skip_serializing_if).
const DIFF_OPTIONAL: &[&str] = &["$.originalImage", "$.modifiedImage"];

fn range_end(rev: &str) -> GitRangeEnd {
    GitRangeEnd {
        rev: s(rev),
        id: s("0123456789abcdef0123456789abcdef01234567"),
        short_id: s("0123456"),
        summary: s("summary"),
        worktree: false,
    }
}

fn hunk() -> GitHunk {
    GitHunk {
        id: s("h1"),
        side: s("unstaged"),
        header: s("@@ -1 +1 @@"),
        old_start: 1,
        old_lines: 1,
        new_start: 1,
        new_lines: 1,
        anchor_line: 1,
        body: s("-a\n+b\n"),
    }
}

pub(crate) fn samples() -> Vec<Sample> {
    let mut commits = HashMap::new();
    commits.insert(
        s("0123456789abcdef0123456789abcdef01234567"),
        GitBlameCommit {
            oid: s("0123456789abcdef0123456789abcdef01234567"),
            short_oid: s("0123456"),
            author: s("Author"),
            author_email: s("a@example.com"),
            time: 1,
            summary: s("summary"),
            message: s("message"),
            parents: vec![s("fedcba9876543210fedcba9876543210fedcba98")],
            is_boundary: false,
        },
    );
    vec![
        sample("git_info", Some(info())),
        // Line counts are left out for binary / large files and long lists.
        sample("git_status", vec![status_entry()]).optional(&["$[].additions", "$[].deletions"]),
        sample(
            "git_status_and_info",
            Some(GitSnapshot {
                info: info(),
                status: vec![status_entry()],
            }),
        )
        .optional(&["$.status[].additions", "$.status[].deletions"]),
        sample(
            "git_head_text",
            GitHeadText {
                head: s("0123456789abcdef0123456789abcdef01234567"),
                state: s("text"),
                text: s("a\n"),
            },
        ),
        sample("git_log", vec![commit()]),
        sample("git_file_history", vec![commit()]),
        sample(
            "git_commit_detail",
            GitCommitDetail {
                commit: commit(),
                files: vec![commit_file()],
            },
        ),
        sample("git_worktree_diff", diff()).optional(DIFF_OPTIONAL),
        sample("git_commit_diff", diff()).optional(DIFF_OPTIONAL),
        sample("git_diff_range_file", diff()).optional(DIFF_OPTIONAL),
        sample(
            "git_diff_range",
            GitRangeDiff {
                base: range_end("main"),
                head: range_end("feature"),
                mode: s("mergeBase"),
                merge_base: Some(s("0123456789abcdef0123456789abcdef01234567")),
                ahead: 1,
                behind: 1,
                files: vec![commit_file()],
                total_files: 1,
                additions: 1,
                deletions: 1,
                truncated: false,
            },
        ),
        sample(
            "git_worktree_hunks",
            GitHunkSet {
                unstaged: vec![hunk()],
                staged: vec![hunk()],
                unsupported: Some(s("binary")),
            },
        ),
        sample(
            "git_blame",
            GitBlame {
                state: s("ok"),
                rel_path: s("src/a.ts"),
                rev: Some(s("0123456789abcdef0123456789abcdef01234567")),
                line_count: 1,
                partial: false,
                hunks: vec![GitBlameHunk {
                    start_line: 1,
                    end_line: 1,
                    commit: Some(s("0123456789abcdef0123456789abcdef01234567")),
                    orig_path: s("src/a.ts"),
                    orig_start_line: 1,
                }],
                commits,
            },
        )
        .maps(&["$.commits"]),
        sample(
            "git_file_at",
            GitFileAt {
                state: s("ok"),
                rel_path: s("src/a.ts"),
                rev: s("0123456789abcdef0123456789abcdef01234567"),
                short_rev: s("0123456"),
                text: s("a\n"),
                truncated: false,
                parent_id: Some(s("fedcba9876543210fedcba9876543210fedcba98")),
                parent_path: Some(s("src/a.ts")),
            },
        ),
        sample(
            "git_line_before",
            GitLineBefore {
                state: s("ok"),
                parent_id: Some(s("fedcba9876543210fedcba9876543210fedcba98")),
                parent_short_id: Some(s("fedcba9")),
                rel_path: Some(s("src/a.ts")),
                line: Some(1),
                exact: true,
            },
        ),
        sample(
            "git_branches",
            GitBranches {
                current: Some(s("main")),
                branches: vec![GitBranch {
                    name: s("main"),
                    full_name: s("refs/heads/main"),
                    is_remote: false,
                    is_current: true,
                    upstream: Some(s("origin/main")),
                    ahead: 1,
                    behind: 1,
                    last_commit_time: 1,
                }],
                remote_count: 1,
                worktrees: vec![GitWorktree {
                    path: s("/repo"),
                    name: s("repo"),
                    branch: Some(s("main")),
                    head: s("0123456"),
                    is_current: true,
                    is_main: true,
                    dirty: true,
                }],
            },
        ),
        sample("git_checkout", GitCheckoutResult { branch: s("main") }),
        sample(
            "git_commit",
            GitCommitResult {
                id: s("0123456789abcdef0123456789abcdef01234567"),
                short_id: s("0123456"),
                summary: s("summary"),
            },
        ),
        sample("git_stage", 1usize),
        sample("git_unstage", 1usize),
        sample("git_discard", 1usize),
    ]
}
