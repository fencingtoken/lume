//! Commit history: walking, ref decorations and commit detail.

use git2::{BranchType, Delta, DiffFindOptions, DiffOptions, Oid, Patch, Repository, Sort, Tree};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::repo::{
    canonical_workdir, delta_is_binary, delta_paths, delta_status, lossy, open_repo, repo_path,
    resolve_commit, short_oid, workspace_prefix,
};
use super::{GitCommit, GitCommitDetail, GitCommitFile, GitCommitRef};

const DEFAULT_LOG_LIMIT: usize = 100;
const DEFAULT_FILE_HISTORY_LIMIT: usize = 50;
/// One history read never returns more rows than this. The History pane grows
/// its request in steps up to the same number (GitPanel.tsx HISTORY_MAX) and
/// says so at the bottom of the list once it is reached.
const MAX_LIMIT: usize = 2_000;
/// Decorations rendered on one history row; keeps the chip row readable.
const MAX_REFS_PER_COMMIT: usize = 6;
/// Upper bound for the local-only commits collected for one history read.
const MAX_LOCAL_ONLY: usize = 5_000;

/// Map one full reference name to `(sort_rank, display_name, kind)`.
/// HEAD decorations sort first, then local branches, remotes and tags.
fn ref_decoration(full_name: &str) -> Option<(u8, String, &'static str)> {
    if let Some(name) = full_name.strip_prefix("refs/heads/") {
        return Some((1, name.to_string(), "branch"));
    }
    if let Some(name) = full_name.strip_prefix("refs/remotes/") {
        // `origin/HEAD` is a symbolic alias of another remote branch.
        if name.ends_with("/HEAD") {
            return None;
        }
        return Some((2, name.to_string(), "remote"));
    }
    full_name
        .strip_prefix("refs/tags/")
        .map(|name| (3, name.to_string(), "tag"))
}

/// Commit decorations shared by one history read: a ref map plus the commits
/// of `upstream..HEAD` (when the HEAD branch has an upstream).
#[derive(Default)]
struct CommitDecorations {
    refs: HashMap<Oid, Vec<GitCommitRef>>,
    local_only: Option<HashSet<Oid>>,
}

impl CommitDecorations {
    fn decorate(&self, oid: Oid, commit: &mut GitCommit) {
        if let Some(refs) = self.refs.get(&oid) {
            commit.refs = refs.clone();
        }
        if let Some(local_only) = &self.local_only {
            commit.local_only = local_only.contains(&oid);
        }
    }
}

/// Collect every branch / remote branch / tag and attach it to its commit OID.
fn collect_refs(repo: &Repository) -> HashMap<Oid, Vec<GitCommitRef>> {
    let head_name = repo
        .find_reference("HEAD")
        .ok()
        .and_then(|head| head.symbolic_target().map(str::to_string));
    // Keep the sort rank beside each ref so a commit with many decorations can
    // be ordered head → local branch → remote → tag before capping.
    let mut ranked: HashMap<Oid, Vec<(u8, GitCommitRef)>> = HashMap::new();
    if let Ok(references) = repo.references() {
        for reference in references.flatten() {
            let Some(full_name) = reference.name().map(str::to_string) else {
                continue;
            };
            let Some((rank, name, kind)) = ref_decoration(&full_name) else {
                continue;
            };
            // Annotated tags point at a tag object: peel to the commit it tags.
            let oid = match reference.peel_to_commit() {
                Ok(commit) => commit.id(),
                Err(_) => continue,
            };
            let is_head = head_name.as_deref() == Some(full_name.as_str());
            ranked.entry(oid).or_default().push((
                if is_head { 0 } else { rank },
                GitCommitRef {
                    name,
                    kind: kind.to_string(),
                    is_head,
                },
            ));
        }
    }

    let mut refs: HashMap<Oid, Vec<GitCommitRef>> = HashMap::new();
    for (oid, mut list) in ranked {
        list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
        let decorations: Vec<GitCommitRef> = list
            .into_iter()
            .take(MAX_REFS_PER_COMMIT)
            .map(|(_, decoration)| decoration)
            .collect();
        if !decorations.is_empty() {
            refs.insert(oid, decorations);
        }
    }
    refs
}

/// Tip of the current HEAD branch's upstream. `None` means the branch has no
/// upstream (or HEAD is detached), so nothing can be called local-only.
fn upstream_tip(repo: &Repository) -> Option<Oid> {
    let head = repo.head().ok()?;
    if !head.is_branch() {
        return None;
    }
    let branch = repo
        .find_branch(head.shorthand()?, BranchType::Local)
        .ok()?;
    let upstream = branch.upstream().ok()?;
    upstream.get().target()
}

/// Commits reachable from HEAD but not from its upstream (`upstream..HEAD`):
/// for a history walked from HEAD, exactly the local-only ones. The hidden
/// walk stops near the merge base. Scanning a fixed window of upstream commits
/// instead cost the same on every read and flagged every commit once HEAD
/// fell further behind its upstream than that window.
fn local_only_commits(repo: &Repository, upstream: Oid) -> Option<HashSet<Oid>> {
    let mut revwalk = repo.revwalk().ok()?;
    revwalk.push_head().ok()?;
    revwalk.hide(upstream).ok()?;
    Some(
        revwalk
            .take(MAX_LOCAL_ONLY)
            .filter_map(Result::ok)
            .collect(),
    )
}

fn collect_decorations(repo: &Repository) -> CommitDecorations {
    CommitDecorations {
        refs: collect_refs(repo),
        local_only: upstream_tip(repo).and_then(|upstream| local_only_commits(repo, upstream)),
    }
}

fn commit_to_commit(commit: &git2::Commit<'_>) -> GitCommit {
    let author = commit.author();
    let summary = commit.summary_bytes().map(lossy).unwrap_or_default();
    let body = commit.body_bytes().map(lossy).unwrap_or_default();
    GitCommit {
        id: commit.id().to_string(),
        short_id: short_oid(commit.id()),
        summary,
        body,
        author: lossy(author.name_bytes()),
        email: lossy(author.email_bytes()),
        time: commit.time().seconds().saturating_mul(1000),
        parents: commit.parent_ids().map(|oid| oid.to_string()).collect(),
        refs: Vec::new(),
        local_only: false,
    }
}

fn commit_touches_path(
    repo: &Repository,
    commit: &git2::Commit<'_>,
    repo_relative: &str,
) -> Result<bool, String> {
    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());
    // Most commits leave the path alone, and equal tree entries (same id and
    // mode, or absent on both sides) prove it without building a diff. A
    // changed entry still goes through the diff so the submodule and
    // type-change rules below decide exactly as before.
    let entry_key = |tree: Option<&Tree<'_>>| {
        tree.and_then(|tree| tree.get_path(Path::new(repo_relative)).ok())
            .map(|entry| (entry.id(), entry.filemode()))
    };
    if entry_key(Some(&new_tree)) == entry_key(old_tree.as_ref()) {
        return Ok(false);
    }
    let mut options = DiffOptions::new();
    // Literal match: brackets or a leading "!" in a file name are not patterns.
    options
        .pathspec(repo_relative)
        .disable_pathspec_match(true)
        .include_typechange(true)
        .ignore_submodules(true);
    let diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot inspect the commit diff ({e})"))?;
    Ok(diff.deltas().len() > 0)
}

fn walk_history(
    repo: &Repository,
    prefix: &str,
    rel_path: Option<&str>,
    limit: usize,
) -> Result<Vec<GitCommit>, String> {
    let max = limit.clamp(1, MAX_LIMIT);
    let mut revwalk = repo
        .revwalk()
        .map_err(|e| format!("Cannot walk the commit history ({e})"))?;
    revwalk
        .set_sorting(Sort::TIME)
        .map_err(|e| format!("Cannot sort the commit history ({e})"))?;
    if revwalk.push_head().is_err() {
        // Unborn HEAD (empty repository) or a missing reference: there is no
        // history to walk, which is a perfectly normal state.
        return Ok(Vec::new());
    }

    // Read decorations once per history walk; each commit then only copies its
    // own refs and local-only flag.
    let decorations = collect_decorations(repo);
    let pathspec = rel_path.map(|rel| repo_path(prefix, rel));
    let mut commits: Vec<GitCommit> = Vec::new();
    for oid in revwalk {
        if commits.len() >= max {
            break;
        }
        let oid = match oid {
            Ok(oid) => oid,
            Err(_) => continue,
        };
        let commit = match repo.find_commit(oid) {
            Ok(commit) => commit,
            Err(_) => continue,
        };
        if let Some(spec) = pathspec.as_deref() {
            match commit_touches_path(repo, &commit, spec) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => continue,
            }
        }
        let mut decorated = commit_to_commit(&commit);
        decorations.decorate(oid, &mut decorated);
        commits.push(decorated);
    }
    Ok(commits)
}

fn commit_detail(repo: &Repository, commit: &git2::Commit<'_>) -> Result<GitCommitDetail, String> {
    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_unmodified(false)
        .ignore_submodules(false)
        .context_lines(0);
    let mut diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute the commit diff ({e})"))?;
    let mut find_options = DiffFindOptions::new();
    find_options.renames(true).copies(true).rename_limit(200);
    let _ = diff.find_similar(Some(&mut find_options));

    let mut files: Vec<GitCommitFile> = Vec::new();
    let count = diff.deltas().len();
    for index in 0..count {
        let delta = match diff.get_delta(index) {
            Some(delta) => delta,
            None => continue,
        };
        let status = match delta_status(delta.status()) {
            Some(status) => status,
            None => continue,
        };
        let (path, old_path) = delta_paths(&delta);
        if path.is_empty() {
            continue;
        }
        let mut additions = 0u32;
        let mut deletions = 0u32;
        let binary = delta_is_binary(repo, &delta);
        if !binary {
            if let Ok(Some(patch)) = Patch::from_diff(&diff, index) {
                if let Ok((_, added, removed)) = patch.line_stats() {
                    additions = added as u32;
                    deletions = removed as u32;
                }
            }
        }
        let old_path = match (delta.status(), old_path) {
            (Delta::Renamed, Some(old)) if old != path => Some(old),
            (Delta::Copied, Some(old)) if old != path => Some(old),
            _ => None,
        };
        files.push(GitCommitFile {
            path,
            old_path,
            status: status.to_string(),
            additions,
            deletions,
            binary,
        });
    }

    let mut decorated = commit_to_commit(commit);
    if let Some(refs) = collect_refs(repo).remove(&commit.id()) {
        decorated.refs = refs;
    }
    // Any commit can be opened here, not only ones on HEAD's history, so ask
    // whether the upstream reaches it rather than consulting upstream..HEAD.
    if let Some(upstream) = upstream_tip(repo) {
        decorated.local_only = upstream != commit.id()
            && repo
                .graph_descendant_of(upstream, commit.id())
                .map(|reachable| !reachable)
                .unwrap_or(false);
    }
    Ok(GitCommitDetail {
        commit: decorated,
        files,
    })
}
#[tauri::command]
pub async fn git_log(
    workspace_path: String,
    rel_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    crate::blocking::run(move || git_log_sync(workspace_path, rel_path, limit)).await
}

pub(crate) fn git_log_sync(
    workspace_path: String,
    rel_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    walk_history(
        &repo,
        &prefix,
        rel_path.as_deref().filter(|value| !value.trim().is_empty()),
        limit.unwrap_or(DEFAULT_LOG_LIMIT),
    )
}

#[tauri::command]
pub async fn git_commit_detail(
    workspace_path: String,
    commit_id: String,
) -> Result<GitCommitDetail, String> {
    crate::blocking::run(move || git_commit_detail_sync(workspace_path, commit_id)).await
}

pub(crate) fn git_commit_detail_sync(
    workspace_path: String,
    commit_id: String,
) -> Result<GitCommitDetail, String> {
    let (repo, _workspace) = open_repo(&workspace_path)?;
    let commit = resolve_commit(&repo, &commit_id)?;
    commit_detail(&repo, &commit)
}
#[tauri::command]
pub async fn git_file_history(
    workspace_path: String,
    rel_path: String,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    crate::blocking::run(move || git_file_history_sync(workspace_path, rel_path, limit)).await
}

pub(crate) fn git_file_history_sync(
    workspace_path: String,
    rel_path: String,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let rel = rel_path.trim();
    if rel.is_empty() {
        return Err("No file path was given".into());
    }
    walk_history(
        &repo,
        &prefix,
        Some(rel),
        limit.unwrap_or(DEFAULT_FILE_HISTORY_LIMIT),
    )
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    use crate::git::git_commit_diff_sync;
    use std::fs;
    use std::path::Path;

    #[test]
    fn log_attaches_refs_and_marks_local_only_commits() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false).expect("branch");
            repo.tag_lightweight("v1.0.0", base_commit.as_object(), false)
                .expect("tag");
        }

        // No upstream configured yet: refs are attached but nothing is local-only.
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 1);
        let head_branch = log[0]
            .refs
            .iter()
            .find(|reference| reference.kind == "branch" && reference.name == "main")
            .expect("main branch ref");
        assert!(head_branch.is_head, "main should be flagged as HEAD");
        assert!(log[0]
            .refs
            .iter()
            .any(|reference| reference.kind == "branch"
                && reference.name == "feature"
                && !reference.is_head));
        assert!(log[0]
            .refs
            .iter()
            .any(|reference| reference.kind == "tag" && reference.name == "v1.0.0"));
        assert!(log[0].refs.len() <= MAX_REFS_PER_COMMIT);
        assert!(!log[0].local_only, "no upstream means no local-only badge");

        // Track origin/main at the base commit, then commit locally.
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track origin")
            .expect("remote ref");
        {
            let mut branch = repo.find_branch("main", BranchType::Local).expect("main");
            branch.set_upstream(Some("origin/main")).expect("upstream");
        }
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "local work");

        let log = git_log_sync(temp.display(), None, None).expect("log after upstream");
        assert_eq!(log.len(), 2);
        assert!(log[0].local_only, "new commit should be local-only");
        assert!(
            !log[1].local_only,
            "upstream commit should not be local-only"
        );
        assert!(
            log[0]
                .refs
                .iter()
                .any(|reference| reference.kind == "branch"
                    && reference.name == "main"
                    && reference.is_head),
            "HEAD branch ref should move to the new commit"
        );
        assert!(
            log[1]
                .refs
                .iter()
                .any(|reference| reference.kind == "remote" && reference.name == "origin/main"),
            "remote ref should decorate the tracked commit"
        );

        let detail = git_commit_detail_sync(temp.display(), log[0].id.clone()).expect("detail");
        assert!(detail.commit.local_only);
        assert!(detail
            .commit
            .refs
            .iter()
            .any(|reference| reference.kind == "branch" && reference.is_head));
    }

    #[test]
    fn log_commit_detail_and_rename() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "docs/readme.md", "line one\nline two\n");
        stage(&repo, "docs/readme.md");
        stage_commit(&repo, "feat: initial docs");

        write_file(&repo, "docs/readme.md", "line one\nline two\nline three\n");
        stage(&repo, "docs/readme.md");
        stage_commit(&repo, "docs: extend readme");

        fs::rename(
            repo.workdir().unwrap().join("docs/readme.md"),
            repo.workdir().unwrap().join("docs/guide.md"),
        )
        .unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("docs/readme.md")).unwrap();
        index.add_path(Path::new("docs/guide.md")).unwrap();
        index.write().unwrap();
        stage_commit(&repo, "docs: rename readme");

        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 3);
        assert_eq!(log[0].summary, "docs: rename readme");
        assert_eq!(log[0].author, "Test Author");
        assert_eq!(log[0].email, "test@example.com");
        assert_eq!(log[0].short_id.len(), 7);
        assert!(log[0].time > 1_600_000_000_000);
        assert_eq!(log[2].parents.len(), 0);
        assert_eq!(log[1].parents.len(), 1);

        let scoped =
            git_log_sync(temp.display(), Some("docs/readme.md".into()), None).expect("log path");
        assert_eq!(scoped.len(), 3);

        let limited = git_log_sync(temp.display(), None, Some(2)).expect("log limit");
        assert_eq!(limited.len(), 2);

        let head = log[0].id.clone();
        let detail = git_commit_detail_sync(temp.display(), head).expect("detail");
        assert_eq!(detail.commit.id, log[0].id);
        let renamed = detail
            .files
            .iter()
            .find(|file| file.status == "renamed")
            .expect("renamed file");
        assert_eq!(renamed.path, "docs/guide.md");
        assert_eq!(renamed.old_path.as_deref(), Some("docs/readme.md"));

        let detail2 = git_commit_detail_sync(temp.display(), log[1].id.clone()).expect("detail 2");
        let modified = detail2
            .files
            .iter()
            .find(|file| file.path == "docs/readme.md")
            .expect("modified file");
        assert_eq!(modified.status, "modified");
        assert_eq!(modified.additions, 1);
        assert_eq!(modified.deletions, 0);
        assert!(!modified.binary);

        let diff = git_commit_diff_sync(temp.display(), log[1].id.clone(), "docs/readme.md".into())
            .expect("commit diff");
        assert_eq!(diff.original, "line one\nline two\n");
        assert_eq!(diff.modified, "line one\nline two\nline three\n");
        assert_eq!(diff.status, "modified");
    }

    #[test]
    fn local_only_follows_reachability_from_the_upstream() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        let base = commit_all(&repo, "base");
        write_file(&repo, "a.txt", "two\n");
        let pushed = commit_all(&repo, "pushed");
        // origin/main is one commit ahead of the local branch.
        let ahead = {
            let tree = repo.find_commit(pushed).unwrap().tree().unwrap();
            let parent = repo.find_commit(pushed).unwrap();
            let sig = signature_at(next_commit_time(&repo));
            repo.commit(None, &sig, &sig, "upstream only", &tree, &[&parent])
                .unwrap()
        };
        repo.remote("origin", "https://example.com/lume.git")
            .unwrap();
        repo.reference("refs/remotes/origin/main", ahead, true, "fetch")
            .unwrap();
        {
            let mut main = repo.find_branch("main", BranchType::Local).unwrap();
            main.set_upstream(Some("origin/main")).unwrap();
        }

        // Behind the upstream: everything on HEAD is already published.
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 2);
        assert!(log.iter().all(|commit| !commit.local_only));

        // A commit on an unpushed side branch is local-only in its detail.
        let side = {
            let parent = repo.find_commit(base).unwrap();
            let tree = parent.tree().unwrap();
            let sig = signature_at(next_commit_time(&repo));
            repo.commit(
                Some("refs/heads/side"),
                &sig,
                &sig,
                "side",
                &tree,
                &[&parent],
            )
            .unwrap()
        };
        let detail = git_commit_detail_sync(temp.display(), side.to_string()).expect("side");
        assert!(detail.commit.local_only);
        let detail = git_commit_detail_sync(temp.display(), base.to_string()).expect("base");
        assert!(!detail.commit.local_only);
    }

    #[test]
    fn file_history_matches_bracketed_paths_literally() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "app/[slug]/page.tsx", "one\n");
        write_file(&repo, "app/s/page.tsx", "one\n");
        commit_all(&repo, "routes");
        write_file(&repo, "app/s/page.tsx", "two\n");
        commit_all(&repo, "plain route");

        // As a pattern, "[slug]" also matched the single-letter folder "s".
        let history = git_file_history_sync(temp.display(), "app/[slug]/page.tsx".into(), None)
            .expect("history");
        let summaries: Vec<&str> = history
            .iter()
            .map(|commit| commit.summary.as_str())
            .collect();
        assert_eq!(summaries, vec!["routes"]);
        let folder = git_file_history_sync(temp.display(), "app".into(), None).expect("folder");
        assert_eq!(folder.len(), 2);
    }

    #[test]
    fn file_history_is_filtered_and_capped() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        write_file(&repo, "b.txt", "one\n");
        stage(&repo, "a.txt");
        stage(&repo, "b.txt");
        stage_commit(&repo, "first");

        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "second");

        write_file(&repo, "b.txt", "two\n");
        stage(&repo, "b.txt");
        stage_commit(&repo, "third");

        let history =
            git_file_history_sync(temp.display(), "a.txt".into(), Some(10)).expect("history");
        let summaries: Vec<&str> = history
            .iter()
            .map(|commit| commit.summary.as_str())
            .collect();
        assert_eq!(summaries, vec!["second", "first"]);

        let capped =
            git_file_history_sync(temp.display(), "a.txt".into(), Some(1)).expect("capped");
        assert_eq!(capped.len(), 1);
    }
}
