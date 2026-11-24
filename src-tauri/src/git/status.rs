//! Repository info and working-tree status.

use git2::{BranchType, Oid};
use std::path::Path;

use super::repo::{
    abs_path, build_globs, canonical_workdir, index_status, is_ignored, lossy, open_repo,
    path_string, short_oid, status_options, workspace_prefix, workspace_rel, worktree_status,
};
use super::{GitInfo, GitStatusEntry};

/// Upper bound for the number of status entries returned in one call.
const MAX_STATUS_ENTRIES: usize = 4096;

#[tauri::command]
pub async fn git_info(workspace_path: String) -> Result<Option<GitInfo>, String> {
    crate::blocking::run(move || git_info_sync(workspace_path)).await
}

pub(crate) fn git_info_sync(workspace_path: String) -> Result<Option<GitInfo>, String> {
    let (repo, _workspace) = match open_repo(&workspace_path) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    let workdir = canonical_workdir(&repo)?;

    let head_reference = repo.head().ok();
    let mut branch = String::new();
    let mut branch_name: Option<String> = None;
    let mut head = String::new();
    let mut head_short = String::new();

    if let Some(reference) = &head_reference {
        if reference.is_branch() {
            if let Some(name) = reference.shorthand() {
                branch = name.to_string();
                branch_name = Some(name.to_string());
            }
        } else if let Some(target) = reference.target() {
            branch = short_oid(target);
        }
    } else if let Ok(reference) = repo.find_reference("HEAD") {
        if let Some(symbolic) = reference.symbolic_target() {
            branch = symbolic
                .strip_prefix("refs/heads/")
                .unwrap_or(symbolic)
                .to_string();
        }
    }

    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut upstream: Option<String> = None;
    let mut head_oid: Option<Oid> = None;

    if let Some(reference) = &head_reference {
        if let Some(target) = reference.target() {
            head_oid = Some(target);
            head = target.to_string();
            head_short = short_oid(target);
        }
    }

    if let (Some(name), Some(local_oid)) = (branch_name.as_deref(), head_oid) {
        if let Ok(local_branch) = repo.find_branch(name, BranchType::Local) {
            if let Ok(upstream_branch) = local_branch.upstream() {
                if let Some(name) = upstream_branch.get().shorthand() {
                    upstream = Some(name.to_string());
                }
                if let Some(upstream_oid) = upstream_branch.get().target() {
                    if let Ok((a, b)) = repo.graph_ahead_behind(local_oid, upstream_oid) {
                        ahead = a.min(u32::MAX as usize) as u32;
                        behind = b.min(u32::MAX as usize) as u32;
                    }
                }
            }
        }
    }

    let mut remote: Option<String> = None;
    if let Some(upstream_name) = upstream.as_deref() {
        if let Some((remote_name, _)) = upstream_name.split_once('/') {
            if let Ok(handle) = repo.find_remote(remote_name) {
                if let Some(url) = handle.url() {
                    remote = Some(url.to_string());
                }
            }
        }
    }
    if remote.is_none() {
        if let Ok(names) = repo.remotes() {
            if let Some(first) = names.iter().flatten().next() {
                if let Ok(handle) = repo.find_remote(first) {
                    if let Some(url) = handle.url() {
                        remote = Some(url.to_string());
                    }
                }
            }
        }
    }

    let dirty = match repo.statuses(Some(&mut status_options())) {
        Ok(statuses) => !statuses.is_empty(),
        Err(_) => false,
    };

    let root = path_string(&workdir);

    Ok(Some(GitInfo {
        root,
        branch,
        upstream,
        ahead,
        behind,
        dirty,
        head,
        head_short,
        remote,
    }))
}

#[tauri::command]
pub async fn git_status(
    workspace_path: String,
    ignore: Vec<String>,
) -> Result<Vec<GitStatusEntry>, String> {
    crate::blocking::run(move || git_status_sync(workspace_path, ignore)).await
}

pub(crate) fn git_status_sync(
    workspace_path: String,
    ignore: Vec<String>,
) -> Result<Vec<GitStatusEntry>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let globs = build_globs(&ignore);

    let statuses = repo
        .statuses(Some(&mut status_options()))
        .map_err(|e| format!("Cannot read the git status ({e})"))?;

    let mut entries: Vec<GitStatusEntry> = Vec::new();
    for entry in statuses.iter() {
        if entries.len() >= MAX_STATUS_ENTRIES {
            break;
        }
        let repo_relative = path_string(Path::new(&lossy(entry.path_bytes())));
        if repo_relative.is_empty() || repo_relative.ends_with('/') {
            // Directories are represented by the files they contain.
            continue;
        }
        if repo_relative.starts_with(".git/") || repo_relative == ".git" {
            continue;
        }
        let rel_path = match workspace_rel(&prefix, &repo_relative) {
            Some(rel) => rel,
            None => continue,
        };
        let absolute = abs_path(&workspace, &rel_path);
        if is_ignored(&globs, &absolute, &rel_path) {
            continue;
        }
        let path = path_string(&absolute);
        let status = entry.status();

        if status.is_conflicted() {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: "conflicted".into(),
                staged: false,
            });
            continue;
        }

        if let Some(kind) = index_status(status) {
            entries.push(GitStatusEntry {
                path: path.clone(),
                rel_path: rel_path.clone(),
                status: kind.into(),
                staged: true,
            });
        }
        if let Some(kind) = worktree_status(status) {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: kind.into(),
                staged: false,
            });
        }
    }

    entries.sort_by(|a, b| {
        a.rel_path
            .to_lowercase()
            .cmp(&b.rel_path.to_lowercase())
            .then_with(|| a.rel_path.cmp(&b.rel_path))
            .then_with(|| a.staged.cmp(&b.staged))
    });
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    use crate::git::{git_commit_detail_sync, git_log_sync, git_worktree_diff_sync};
    use std::fs;

    #[test]
    fn info_on_empty_repository() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head, "");
        assert_eq!(info.ahead, 0);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head.len(), 40);
        assert_eq!(info.head_short.len(), 7);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello world\n");
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert!(info.dirty);
    }

    #[test]
    fn info_reports_upstream_ahead_and_behind() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        let base = repo.head().unwrap().target().unwrap();
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track origin")
            .expect("remote ref");
        {
            let mut branch = repo.find_branch("main", BranchType::Local).expect("branch");
            branch.set_upstream(Some("origin/main")).expect("upstream");
        }
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert_eq!(info.upstream.as_deref(), Some("origin/main"));
        assert_eq!(info.ahead, 1);
        assert_eq!(info.behind, 0);
        assert_eq!(info.remote.as_deref(), Some("https://example.com/lume.git"));
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "three\n");
        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert!(info.dirty);
    }

    #[test]
    fn status_maps_changes_staged_untracked_and_ignored() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "tracked.txt", "one\n");
        write_file(&repo, "deleted.txt", "bye\n");
        stage(&repo, "tracked.txt");
        stage(&repo, "deleted.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "tracked.txt", "two\n");
        fs::remove_file(repo.workdir().unwrap().join("deleted.txt")).unwrap();
        write_file(&repo, "fresh.txt", "new\n");
        write_file(&repo, "staged.txt", "staged\n");
        stage(&repo, "staged.txt");
        write_file(&repo, "ignored.log", "noise\n");

        let entries = git_status_sync(temp.display(), vec!["*.log".into()]).expect("status");
        let find = |rel: &str| {
            entries
                .iter()
                .find(|entry| entry.rel_path == rel)
                .unwrap_or_else(|| {
                    let seen: Vec<&str> = entries
                        .iter()
                        .map(|entry| entry.rel_path.as_str())
                        .collect();
                    panic!("missing status for {rel}: {seen:?}")
                })
        };
        assert_eq!(find("tracked.txt").status, "modified");
        assert!(!find("tracked.txt").staged);
        assert_eq!(find("deleted.txt").status, "deleted");
        assert!(!find("deleted.txt").staged);
        assert_eq!(find("fresh.txt").status, "untracked");
        assert!(!find("fresh.txt").staged);
        assert_eq!(find("staged.txt").status, "added");
        assert!(find("staged.txt").staged);
        assert!(entries.iter().all(|entry| entry.rel_path != "ignored.log"));
        assert!(find("tracked.txt").path.ends_with("tracked.txt"));
    }

    #[test]
    fn status_is_scoped_to_a_nested_workspace() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "outside.txt", "outside\n");
        write_file(&repo, "nested/inside.txt", "inside\n");
        commit_all(&repo, "initial");

        write_file(&repo, "outside.txt", "changed outside\n");
        write_file(&repo, "nested/inside.txt", "changed inside\n");
        write_file(&repo, "nested/added.txt", "added\n");

        let nested = temp.path().join("nested");
        let entries =
            git_status_sync(nested.to_string_lossy().to_string(), Vec::new()).expect("status");
        let rels: Vec<&str> = entries
            .iter()
            .map(|entry| entry.rel_path.as_str())
            .collect();
        assert!(rels.contains(&"inside.txt"));
        assert!(rels.contains(&"added.txt"));
        assert!(!rels.iter().any(|rel| rel.contains("outside")));
        assert!(entries
            .iter()
            .all(|entry| !entry.path.contains("nested/../")));

        let diff =
            git_worktree_diff_sync(nested.to_string_lossy().to_string(), "inside.txt".into())
                .expect("nested worktree diff");
        assert_eq!(diff.original, "inside\n");
        assert_eq!(diff.modified, "changed inside\n");
    }

    #[test]
    fn friendly_errors_for_missing_repository_and_commit() {
        let temp = TempDir::new();
        assert!(git_info_sync(temp.display()).expect("no panic").is_none());
        assert!(git_status_sync(temp.display(), Vec::new()).is_err());

        let repo = init_repo(&temp);
        let _ = repo;
        assert!(git_commit_detail_sync(temp.display(), "bad".into()).is_err());
        let log = git_log_sync(temp.display(), None, None).expect("empty log");
        assert!(log.is_empty());
    }
}
