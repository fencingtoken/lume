//! Branch listing and checkout for the title-bar switcher.

use git2::{build::CheckoutBuilder, BranchType, CheckoutNotificationType, Oid, Repository};
use std::cell::RefCell;
use std::path::Path;

use super::repo::{has_tracked_changes, open_for_write, open_repo};
use super::{GitBranch, GitBranches, GitCheckoutResult};

/// Upper bound for the branch switcher list (local + remote refs).
const MAX_BRANCHES: usize = 200;

/// Read the branch list for the title-bar switcher.
///
/// Local refs/heads are always returned. Remote refs/remotes are only built
/// when include_remote is true (default false): a large repository can carry
/// thousands of remote refs and the popover only needs them after the user asks
/// for them. The cheap remote_count is computed in both cases by walking the
/// remote refs without peeking at each tip, so the UI can offer
/// "Remote branches (N)" lazily. Remote HEAD aliases are skipped in both cases.
#[tauri::command]
pub async fn git_branches(
    workspace_path: String,
    include_remote: Option<bool>,
) -> Result<GitBranches, String> {
    crate::blocking::run(move || git_branches_sync(workspace_path, include_remote)).await
}

pub(crate) fn git_branches_sync(
    workspace_path: String,
    include_remote: Option<bool>,
) -> Result<GitBranches, String> {
    let (repo, _workspace) = open_repo(&workspace_path)?;
    let current = current_branch(&repo);
    let worktrees = super::repo::list_worktrees(&repo);
    let include_remote = include_remote.unwrap_or(false);
    let mut branches: Vec<(GitBranch, Option<(Oid, Oid)>)> = Vec::new();

    if let Ok(local) = repo.branches(Some(BranchType::Local)) {
        for (branch, _) in local.flatten() {
            if let Some(entry) = branch_entry(&branch, false, current.as_deref()) {
                branches.push(entry);
            }
        }
    }

    // Count remote refs cheaply; only build GitBranch rows on demand.
    let mut remote_count = 0usize;
    if let Ok(remote) = repo.branches(Some(BranchType::Remote)) {
        for (branch, _) in remote.flatten() {
            let name = match branch.name().ok().flatten() {
                Some(name) => name.to_string(),
                None => continue,
            };
            // refs/remotes/origin/HEAD is a symbolic alias of another remote branch.
            if name.ends_with("/HEAD") {
                continue;
            }
            remote_count += 1;
            if include_remote {
                if let Some(entry) = branch_entry(&branch, true, current.as_deref()) {
                    branches.push(entry);
                }
            }
        }
    }

    // The current branch always leads; everything else is most-recent first so
    // the popover can show a useful Recent section without its own sort.
    branches.sort_by(|(a, _), (b, _)| {
        b.is_current
            .cmp(&a.is_current)
            .then_with(|| b.last_commit_time.cmp(&a.last_commit_time))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.is_remote.cmp(&b.is_remote))
    });
    branches.truncate(MAX_BRANCHES);
    // Ahead/behind walks the commit graph, so it only runs for the rows that
    // survive the cap instead of for every branch in a large repository.
    let branches: Vec<GitBranch> = branches
        .into_iter()
        .map(|(mut branch, tips)| {
            if let Some((local_oid, upstream_oid)) = tips {
                if let Ok((a, b)) = repo.graph_ahead_behind(local_oid, upstream_oid) {
                    branch.ahead = a.min(u32::MAX as usize) as u32;
                    branch.behind = b.min(u32::MAX as usize) as u32;
                }
            }
            branch
        })
        .collect();

    Ok(GitBranches {
        current,
        branches,
        remote_count,
        worktrees,
    })
}

fn current_branch(repo: &Repository) -> Option<String> {
    repo.head()
        .ok()
        .filter(|head| head.is_branch())
        .and_then(|head| head.shorthand().map(str::to_string))
}

/// One switcher row plus the (local, upstream) tips its ahead/behind counts
/// are computed from once the list has been capped.
fn branch_entry(
    branch: &git2::Branch<'_>,
    is_remote: bool,
    current: Option<&str>,
) -> Option<(GitBranch, Option<(Oid, Oid)>)> {
    let name = branch.name().ok().flatten()?.to_string();
    // refs/remotes/origin/HEAD is a symbolic alias of another remote branch.
    if is_remote && name.ends_with("/HEAD") {
        return None;
    }
    let reference = branch.get();
    let full_name = reference.name()?.to_string();

    let mut is_current = false;
    let mut upstream = None;
    let mut tips = None;
    if is_remote {
        // A remote ref is never checked out directly; its local counterpart is.
    } else {
        is_current = current == Some(name.as_str());
        if let Ok(tracking) = branch.upstream() {
            upstream = tracking.get().shorthand().map(str::to_string);
            if let (Some(local_oid), Some(upstream_oid)) =
                (reference.target(), tracking.get().target())
            {
                tips = Some((local_oid, upstream_oid));
            }
        }
    }

    let last_commit_time = reference
        .peel_to_commit()
        .ok()
        .map(|commit| commit.time().seconds().saturating_mul(1000))
        .unwrap_or(0);

    Some((
        GitBranch {
            name,
            full_name,
            is_remote,
            is_current,
            upstream,
            ahead: 0,
            behind: 0,
            last_commit_time,
        },
        tips,
    ))
}

/// Dirty check for checkout: a change to a tracked file (staged or not) or a
/// conflict means the working tree must not be switched under the user.
/// Untracked files do not block; the safe checkout refuses the ones it would
/// overwrite and reports them as `OVERWRITE:`.
fn worktree_has_changes(repo: &Repository) -> Result<bool, String> {
    has_tracked_changes(repo).map_err(|e| format!("Cannot read the git status ({e})"))
}

/// Folder of another worktree whose HEAD is `full_name`. Git refuses to check
/// a branch out twice: a commit in one worktree would move the other's HEAD
/// out from under its index and files.
fn checked_out_elsewhere(repo: &Repository, full_name: &str) -> Option<String> {
    let own_gitdir = dunce::canonicalize(repo.path()).ok();
    // The main worktree owns the common dir; linked ones are listed there.
    let mut others: Vec<Repository> = Vec::new();
    if let Ok(main) = Repository::open(repo.commondir()) {
        others.push(main);
    }
    if let Ok(names) = repo.worktrees() {
        for name in names.iter().flatten() {
            if let Ok(linked) = repo
                .find_worktree(name)
                .and_then(|worktree| Repository::open_from_worktree(&worktree))
            {
                others.push(linked);
            }
        }
    }
    others.into_iter().find_map(|other| {
        if other.is_bare() || dunce::canonicalize(other.path()).ok() == own_gitdir {
            return None;
        }
        let head = other.find_reference("HEAD").ok()?;
        if head.symbolic_target() != Some(full_name) {
            return None;
        }
        Some(other.workdir().map(Path::display)?.to_string())
    })
}

fn normalize_branch_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("No branch name was given".into());
    }
    if name.len() > 255 {
        return Err("The branch name is too long".into());
    }
    if name.starts_with('-')
        || name.contains("..")
        || name.contains('\\')
        || name.contains(char::is_whitespace)
        || name.contains('\0')
    {
        return Err("This is not a valid branch name".into());
    }
    if !git2::Reference::is_valid_name(&format!("refs/heads/{name}")) {
        return Err("This is not a valid branch name".into());
    }
    Ok(name.to_string())
}

/// Switch the working tree to a local branch. Remote branches are checked out
/// through a local tracking branch: an existing local branch is reused,
/// otherwise one is created at the remote tip with the remote configured as its
/// upstream. Changes to tracked files are always refused (no forced checkout);
/// untracked files stay in place unless the target branch has a file at the
/// same path, in which case nothing moves and the paths come back tagged
/// `OVERWRITE:` (one per line).
#[tauri::command]
pub async fn git_checkout(
    workspace_path: String,
    branch_name: String,
) -> Result<GitCheckoutResult, String> {
    super::run_write(move || git_checkout_sync(workspace_path, branch_name)).await
}

pub(crate) fn git_checkout_sync(
    workspace_path: String,
    branch_name: String,
) -> Result<GitCheckoutResult, String> {
    let (repo, _workspace, _prefix) = open_for_write(&workspace_path)?;
    let requested = normalize_branch_name(&branch_name)?;

    if worktree_has_changes(&repo)? {
        return Err(
            "DIRTY: Tracked files have uncommitted changes. Commit or stash them before switching branches."
                .into(),
        );
    }

    let current = current_branch(&repo);
    // Set when this call creates the local tracking branch, so a refused
    // checkout does not leave a stray branch behind.
    let mut created_local = false;

    let (local_name, target_ref) = match repo.find_branch(&requested, BranchType::Local) {
        Ok(branch) => {
            let full_name = branch
                .get()
                .name()
                .map(str::to_string)
                .ok_or_else(|| "This branch has no readable name".to_string())?;
            let name = branch
                .name()
                .ok()
                .flatten()
                .map(str::to_string)
                .ok_or_else(|| "This branch has no readable name".to_string())?;
            (name, full_name)
        }
        Err(_) => {
            let remote = repo
                .find_branch(&requested, BranchType::Remote)
                .map_err(|_| format!("Branch \"{requested}\" does not exist"))?;
            // origin/feature/x -> feature/x. Remote names may contain '/', so
            // ask which remote owns the ref before falling back to the first
            // slash.
            let owner = remote
                .get()
                .name()
                .and_then(|full_name| repo.branch_remote_name(full_name).ok())
                .and_then(|buf| buf.as_str().map(|name| format!("{name}/")));
            let local_name = owner
                .and_then(|owner| requested.strip_prefix(owner.as_str()).map(str::to_string))
                .or_else(|| requested.split_once('/').map(|(_, rest)| rest.to_string()))
                .filter(|rest| !rest.is_empty())
                .ok_or_else(|| "This remote branch has no local name".to_string())?;
            if repo.find_branch(&local_name, BranchType::Local).is_err() {
                let commit = remote
                    .get()
                    .peel_to_commit()
                    .map_err(|e| format!("Cannot read the remote branch ({e})"))?;
                let mut created = repo.branch(&local_name, &commit, false).map_err(|e| {
                    format!("Cannot create the local branch \"{local_name}\" ({e})")
                })?;
                // A missing remote configuration simply leaves the new local
                // branch without an upstream; the checkout still succeeds.
                let _ = created.set_upstream(Some(&requested));
                created_local = true;
            }
            (local_name.clone(), format!("refs/heads/{local_name}"))
        }
    };

    if current.as_deref() == Some(local_name.as_str()) {
        return Ok(GitCheckoutResult { branch: local_name });
    }
    if let Some(location) = checked_out_elsewhere(&repo, &target_ref) {
        return Err(format!(
            "Branch \"{local_name}\" is already checked out in another worktree ({location})"
        ));
    }

    // Check out the target tree while HEAD still points at the old branch, then
    // move HEAD. Doing it the other way round makes the index look staged
    // against the new HEAD and a safe checkout would leave the worktree behind.
    let target = repo
        .revparse_single(&target_ref)
        .map_err(|e| format!("Cannot read branch \"{local_name}\" ({e})"))?;
    // Paths the safe checkout refuses to overwrite (untracked files in the way).
    let blocked: RefCell<Vec<String>> = RefCell::new(Vec::new());
    let checkout = {
        let mut options = CheckoutBuilder::new();
        options
            .safe()
            .remove_untracked(false)
            .update_index(true)
            .notify_on(CheckoutNotificationType::CONFLICT)
            .notify(|_, path, _, _, _| {
                if let Some(path) = path {
                    blocked
                        .borrow_mut()
                        .push(path.to_string_lossy().replace('\\', "/"));
                }
                true
            });
        repo.checkout_tree(&target, Some(&mut options))
    };
    if let Err(error) = checkout {
        if created_local {
            if let Ok(mut branch) = repo.find_branch(&local_name, BranchType::Local) {
                let _ = branch.delete();
            }
        }
        let mut paths = blocked.into_inner();
        if !paths.is_empty() {
            paths.sort();
            paths.dedup();
            return Err(format!("OVERWRITE: {}", paths.join("\n")));
        }
        return Err(format!("Cannot switch to branch \"{local_name}\" ({error})"));
    }
    repo.set_head(&target_ref)
        .map_err(|e| format!("Cannot switch to branch \"{local_name}\" ({e})"))?;
    if let Ok(mut index) = repo.index() {
        let _ = index.read(false);
    }

    Ok(GitCheckoutResult { branch: local_name })
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;
    // The checkout wrapper only forwards to the blocking pool; the tests call
    // the synchronous implementation directly.
    use super::git_checkout_sync as git_checkout;

    use crate::git::git_discard_sync as git_discard;
    use std::fs;

    #[test]
    fn branches_list_current_local_remote_upstream_and_recent_order() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track main")
            .expect("remote main");
        repo.reference("refs/remotes/origin/feature", base, true, "track feature")
            .expect("remote feature");
        repo.reference("refs/remotes/origin/HEAD", base, true, "remote head alias")
            .expect("remote head");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false)
                .expect("feature");
        }
        {
            let mut main = repo.find_branch("main", BranchType::Local).expect("main");
            main.set_upstream(Some("origin/main"))
                .expect("main upstream");
        }

        let result = git_branches_sync(temp.display(), Some(true)).expect("branches");
        assert_eq!(result.current.as_deref(), Some("main"));
        assert_eq!(result.remote_count, 2);
        assert!(result.branches.len() >= 3);

        let head = &result.branches[0];
        assert_eq!(head.name, "main");
        assert!(head.is_current && !head.is_remote);
        assert_eq!(head.full_name, "refs/heads/main");
        assert_eq!(head.upstream.as_deref(), Some("origin/main"));
        assert_eq!((head.ahead, head.behind), (1, 0));
        assert!(head.last_commit_time > 1_600_000_000_000);

        let feature = result
            .branches
            .iter()
            .find(|branch| branch.name == "feature")
            .expect("local feature branch");
        assert!(!feature.is_remote && !feature.is_current);
        assert_eq!(feature.full_name, "refs/heads/feature");
        assert!(feature.upstream.is_none());

        let remote_feature = result
            .branches
            .iter()
            .find(|branch| branch.name == "origin/feature")
            .expect("remote feature branch");
        assert!(remote_feature.is_remote && !remote_feature.is_current);
        assert_eq!(remote_feature.full_name, "refs/remotes/origin/feature");
        assert!(
            result
                .branches
                .iter()
                .all(|branch| branch.name != "origin/HEAD"),
            "remote HEAD alias must be skipped"
        );

        // Current first, then most recent commit time.
        let rest = &result.branches[1..];
        assert!(rest
            .windows(2)
            .all(|pair| pair[0].last_commit_time >= pair[1].last_commit_time));
    }

    #[test]
    fn branches_remote_rows_are_opt_in_and_remote_count_is_always_reported() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track main")
            .expect("remote main");
        repo.reference("refs/remotes/origin/feature", base, true, "track feature")
            .expect("remote feature");
        repo.reference("refs/remotes/origin/HEAD", base, true, "remote head alias")
            .expect("remote head");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false)
                .expect("feature");
        }

        // Default (None) is the cheap local-only payload: no remote rows are
        // built, but the count is still available for the lazy button.
        let local_only = git_branches_sync(temp.display(), None).expect("local branches");
        assert_eq!(local_only.current.as_deref(), Some("main"));
        assert_eq!(local_only.remote_count, 2);
        assert_eq!(
            local_only
                .branches
                .iter()
                .filter(|branch| branch.is_remote)
                .count(),
            0,
            "remote rows must not be built by default"
        );
        assert_eq!(local_only.branches.len(), 2);
        assert!(local_only
            .branches
            .iter()
            .any(|branch| branch.name == "main"));
        assert!(local_only
            .branches
            .iter()
            .any(|branch| branch.name == "feature"));

        // Explicit false behaves like the default.
        let explicit_false =
            git_branches_sync(temp.display(), Some(false)).expect("false branches");
        assert_eq!(explicit_false.remote_count, 2);
        assert!(explicit_false
            .branches
            .iter()
            .all(|branch| !branch.is_remote));

        // Opt-in: remote rows appear with the same metadata as before.
        let with_remote = git_branches_sync(temp.display(), Some(true)).expect("all branches");
        assert_eq!(with_remote.remote_count, 2);
        let remote: Vec<&GitBranch> = with_remote
            .branches
            .iter()
            .filter(|branch| branch.is_remote)
            .collect();
        assert_eq!(remote.len(), 2);
        let origin_main = remote
            .iter()
            .find(|branch| branch.name == "origin/main")
            .expect("remote main row");
        assert_eq!(origin_main.full_name, "refs/remotes/origin/main");
        assert!(origin_main.last_commit_time > 1_600_000_000_000);
        assert!(
            with_remote
                .branches
                .iter()
                .all(|branch| branch.name != "origin/HEAD"),
            "remote HEAD alias must be skipped from rows and the count"
        );
    }

    #[test]
    fn checkout_switches_clean_branches_and_updates_the_worktree() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("feature", &base, false).expect("feature");
        }

        let checked_out = git_checkout(temp.display(), "feature".into()).expect("checkout feature");
        assert_eq!(checked_out.branch, "feature");
        assert_eq!(repo.head().unwrap().shorthand(), Some("feature"));
        assert_eq!(fs::read_to_string(workdir.join("a.txt")).unwrap(), "main\n");

        write_file(&repo, "a.txt", "feature\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "feature work");

        let back = git_checkout(temp.display(), "main".into()).expect("checkout main");
        assert_eq!(back.branch, "main");
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert_eq!(fs::read_to_string(workdir.join("a.txt")).unwrap(), "main\n");
        assert!(!worktree_has_changes(&repo).expect("clean status"));

        // Re-checking out the current branch is a no-op, not an error.
        let same = git_checkout(temp.display(), "main".into()).expect("no-op checkout");
        assert_eq!(same.branch, "main");
    }

    #[test]
    fn checkout_refuses_a_dirty_worktree_and_leaves_it_untouched() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("feature", &base, false).expect("feature");
        }

        write_file(&repo, "a.txt", "dirty\n");
        let error = git_checkout(temp.display(), "feature".into()).expect_err("dirty checkout");
        assert!(
            error.contains("DIRTY"),
            "dirty error should be tagged: {error}"
        );
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert_eq!(
            fs::read_to_string(workdir.join("a.txt")).unwrap(),
            "dirty\n"
        );

        // Discarding clears the block; a staged-only change blocks again.
        git_discard(temp.display(), vec!["a.txt".into()], false).expect("restore tracked");
        assert!(!worktree_has_changes(&repo).expect("clean after discard"));
        write_file(&repo, "a.txt", "staged\n");
        stage(&repo, "a.txt");
        write_file(&repo, "a.txt", "main\n");
        let error = git_checkout(temp.display(), "feature".into()).expect_err("staged checkout");
        assert!(error.contains("DIRTY"), "staged error should be tagged: {error}");
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
    }

    #[test]
    fn checkout_keeps_untracked_files_that_the_target_does_not_track() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        let base = commit_all(&repo, "base");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false).expect("feature");
        }

        // An untracked scratch file (.env, notes) no longer blocks a switch.
        write_file(&repo, "scratch.txt", "scratch\n");
        let switched = git_checkout(temp.display(), "feature".into()).expect("untracked stays");
        assert_eq!(switched.branch, "feature");
        assert_eq!(repo.head().unwrap().shorthand(), Some("feature"));
        assert_eq!(
            fs::read_to_string(workdir.join("scratch.txt")).unwrap(),
            "scratch\n"
        );
    }

    #[test]
    fn checkout_refuses_to_overwrite_an_untracked_file_and_names_it() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        git_checkout(temp.display(), "main".into()).expect("on main");
        {
            let head = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("head commit");
            repo.branch("feature", &head, false).expect("feature");
        }
        git_checkout(temp.display(), "feature".into()).expect("switch feature");
        write_file(&repo, "notes/plan.md", "feature plan\n");
        stage(&repo, "notes/plan.md");
        let feature_tip = stage_commit(&repo, "feature plan");
        git_checkout(temp.display(), "main".into()).expect("back to main");
        assert!(!workdir.join("notes/plan.md").exists());

        // The same path exists untracked on main: switching would overwrite it.
        write_file(&repo, "notes/plan.md", "my local draft\n");
        let error = git_checkout(temp.display(), "feature".into()).expect_err("overwrite");
        assert!(error.starts_with("OVERWRITE: "), "{error}");
        assert!(error.contains("notes/plan.md"), "{error}");
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert_eq!(
            fs::read_to_string(workdir.join("notes/plan.md")).unwrap(),
            "my local draft\n"
        );
        assert_eq!(fs::read_to_string(workdir.join("a.txt")).unwrap(), "main\n");

        // A refused remote checkout does not leave a new local branch behind.
        repo.reference("refs/remotes/origin/plan", feature_tip, true, "fetch")
            .expect("remote ref");
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        let error = git_checkout(temp.display(), "origin/plan".into()).expect_err("remote overwrite");
        assert!(error.starts_with("OVERWRITE: "), "{error}");
        assert!(repo.find_branch("plan", BranchType::Local).is_err());
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
    }

    #[test]
    fn submodule_work_does_not_block_but_a_staged_submodule_pointer_does() {
        let upstream_dir = TempDir::new();
        let upstream = init_repo(&upstream_dir);
        write_file(&upstream, "lib.txt", "v1\n");
        commit_all(&upstream, "lib v1");

        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        {
            // file:///C:/… on Windows, file:///tmp/… elsewhere.
            let path = upstream_dir.display().to_string().replace('\\', "/");
            let url = if path.starts_with('/') {
                format!("file://{path}")
            } else {
                format!("file:///{path}")
            };
            let mut module = repo
                .submodule(&url, Path::new("vendor/lib"), true)
                .expect("add submodule");
            module.clone(None).expect("clone submodule");
            module.add_finalize().expect("finalize submodule");
        }
        let with_module = stage_commit(&repo, "add submodule");
        {
            let commit = repo.find_commit(with_module).expect("commit");
            repo.branch("feature", &commit, false).expect("feature");
        }

        // New commits and edits inside the submodule stay in its own repository.
        let inner = Repository::open(temp.path().join("vendor/lib")).expect("open submodule");
        {
            let mut config = inner.config().expect("config");
            config.set_str("user.name", "Test Author").expect("name");
            config.set_str("user.email", "test@example.com").expect("email");
        }
        write_file(&inner, "lib.txt", "v2\n");
        commit_all(&inner, "lib v2");
        write_file(&inner, "lib.txt", "v3 draft\n");
        assert!(!worktree_has_changes(&repo).expect("status"));
        git_checkout(temp.display(), "feature".into()).expect("submodule work does not block");
        assert_eq!(repo.head().unwrap().shorthand(), Some("feature"));

        // Staging the new submodule commit is a change Lume would carry over.
        stage(&repo, "vendor/lib");
        let error = git_checkout(temp.display(), "main".into()).expect_err("staged pointer");
        assert!(error.contains("DIRTY"), "{error}");
    }

    #[test]
    fn checkout_of_a_remote_branch_strips_a_slashed_remote_name() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        let base = commit_all(&repo, "base");
        repo.remote("team/fork", "https://example.com/fork.git")
            .expect("remote");
        repo.reference("refs/remotes/team/fork/feature", base, true, "fetch")
            .expect("remote ref");

        let result = git_checkout(temp.display(), "team/fork/feature".into()).expect("checkout");
        assert_eq!(result.branch, "feature");
        let local = repo
            .find_branch("feature", BranchType::Local)
            .expect("local branch");
        assert_eq!(
            local.upstream().expect("upstream").name().unwrap(),
            Some("team/fork/feature")
        );
    }

    #[test]
    fn checkout_refuses_a_branch_checked_out_in_another_worktree() {
        let temp = TempDir::new();
        let linked_parent = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        let base = commit_all(&repo, "base");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false)
                .expect("feature");
            repo.branch("free", &base_commit, false).expect("free");
        }
        let linked = linked_parent.path().join("feature-tree");
        {
            let feature = repo.find_reference("refs/heads/feature").expect("ref");
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&feature));
            repo.worktree("feature-tree", &linked, Some(&options))
                .expect("linked worktree");
        }

        let error = git_checkout(temp.display(), "feature".into()).expect_err("in use");
        assert!(error.contains("another worktree"), "{error}");
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));

        // The same rule applies from inside the linked worktree.
        let linked_path = linked.to_string_lossy().to_string();
        let error = git_checkout(linked_path.clone(), "main".into()).expect_err("main in use");
        assert!(error.contains("another worktree"), "{error}");
        let switched = git_checkout(linked_path, "free".into()).expect("free branch");
        assert_eq!(switched.branch, "free");
    }

    #[test]
    fn checkout_creates_a_local_tracking_branch_from_a_remote_branch() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("remote-work", &base, false)
                .expect("remote work");
        }
        git_checkout(temp.display(), "remote-work".into()).expect("switch remote-work");
        write_file(&repo, "a.txt", "remote\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "remote work");
        let remote_tip = repo.head().unwrap().target().unwrap();
        git_checkout(temp.display(), "main".into()).expect("back to main");

        repo.reference(
            "refs/remotes/origin/remote-work",
            remote_tip,
            true,
            "remote work",
        )
        .expect("remote ref");
        {
            let mut stale = repo
                .find_branch("remote-work", BranchType::Local)
                .expect("local branch");
            stale.delete().expect("delete local branch");
        }

        let result =
            git_checkout(temp.display(), "origin/remote-work".into()).expect("remote checkout");
        assert_eq!(result.branch, "remote-work");
        assert_eq!(repo.head().unwrap().shorthand(), Some("remote-work"));
        assert_eq!(
            fs::read_to_string(workdir.join("a.txt")).unwrap(),
            "remote\n"
        );

        let local = repo
            .find_branch("remote-work", BranchType::Local)
            .expect("local tracking branch");
        let upstream = local.upstream().expect("upstream configured");
        assert_eq!(upstream.name().unwrap(), Some("origin/remote-work"));

        let branches = git_branches_sync(temp.display(), None).expect("branches");
        let entry = branches
            .branches
            .iter()
            .find(|branch| branch.name == "remote-work" && !branch.is_remote)
            .expect("local branch entry");
        assert_eq!(entry.upstream.as_deref(), Some("origin/remote-work"));
        assert!(entry.is_current);

        assert!(git_checkout(temp.display(), "origin/missing".into()).is_err());
        assert!(git_checkout(temp.display(), "   ".into()).is_err());
        assert!(git_checkout(temp.display(), "-bad".into()).is_err());
    }

    #[test]
    fn branches_payload_lists_worktrees_current_first() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        {
            let commit = repo.find_commit(head_id(&repo)).unwrap();
            repo.branch("feature", &commit, false).unwrap();
        }
        let linked_parent = TempDir::new();
        let linked = linked_parent.path().join("feature-tree");
        {
            let feature = repo.find_reference("refs/heads/feature").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&feature));
            repo.worktree("feature-tree", &linked, Some(&options))
                .expect("linked worktree");
        }
        let main_path = dunce::canonicalize(temp.path()).unwrap();
        let linked_path = dunce::canonicalize(&linked).unwrap();

        let from_main = git_branches_sync(temp.display(), None).expect("branches from main");
        assert_eq!(from_main.current.as_deref(), Some("main"));
        assert_eq!(from_main.worktrees.len(), 2);
        let current = &from_main.worktrees[0];
        assert!(current.is_current && current.is_main);
        assert_eq!(Path::new(&current.path), main_path);
        assert_eq!(
            current.name,
            main_path.file_name().unwrap().to_string_lossy().to_string()
        );
        assert_eq!(current.branch.as_deref(), Some("main"));
        assert_eq!(current.head.len(), 7);
        let other = &from_main.worktrees[1];
        assert!(!other.is_current && !other.is_main);
        assert_eq!(Path::new(&other.path), linked_path);
        assert_eq!(other.name, "feature-tree");
        assert_eq!(other.branch.as_deref(), Some("feature"));

        // From inside the linked worktree the same repository lists it first
        // as the current worktree, with the main worktree still marked main.
        let from_linked =
            git_branches_sync(linked_path.to_string_lossy().to_string(), None)
                .expect("branches from linked");
        assert_eq!(from_linked.current.as_deref(), Some("feature"));
        assert_eq!(from_linked.worktrees.len(), 2);
        assert!(from_linked.worktrees[0].is_current);
        assert!(!from_linked.worktrees[0].is_main);
        assert_eq!(Path::new(&from_linked.worktrees[0].path), linked_path);
        assert_eq!(from_linked.worktrees[0].branch.as_deref(), Some("feature"));
        let main_entry = &from_linked.worktrees[1];
        assert!(main_entry.is_main && !main_entry.is_current);
        assert_eq!(Path::new(&main_entry.path), main_path);
        assert_eq!(main_entry.branch.as_deref(), Some("main"));
    }

    #[test]
    fn worktree_listing_reports_uncommitted_changes_per_worktree() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        {
            let commit = repo.find_commit(head_id(&repo)).unwrap();
            repo.branch("feature", &commit, false).unwrap();
        }
        let linked_parent = TempDir::new();
        let linked = linked_parent.path().join("dirty-tree");
        {
            let feature = repo.find_reference("refs/heads/feature").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&feature));
            repo.worktree("dirty-tree", &linked, Some(&options))
                .expect("linked worktree");
        }
        let clean = git_branches_sync(temp.display(), None).expect("branches");
        assert!(
            clean.worktrees.iter().all(|entry| !entry.dirty),
            "fresh worktrees start clean: {:?}",
            clean.worktrees.iter().map(|entry| (entry.name.as_str(), entry.dirty)).collect::<Vec<_>>()
        );

        // A modified tracked file in the linked worktree marks only that row.
        let linked_repo = git2::Repository::open(&linked).expect("open linked");
        write_file(&linked_repo, "a.txt", "changed in linked\n");
        let modified = git_branches_sync(temp.display(), None).expect("branches after edit");
        let linked_entry = modified
            .worktrees
            .iter()
            .find(|entry| entry.name == "dirty-tree")
            .expect("linked row");
        assert!(linked_entry.dirty, "modified linked worktree should be dirty");
        let main_entry = modified
            .worktrees
            .iter()
            .find(|entry| entry.is_main)
            .expect("main row");
        assert!(!main_entry.dirty, "the main worktree is still clean");

        // The same is seen from inside the linked worktree (its own row first).
        let from_linked =
            git_branches_sync(linked.to_string_lossy().to_string(), None).expect("branches from linked");
        assert!(from_linked.worktrees[0].dirty, "current linked row is dirty");
        assert!(!from_linked.worktrees[1].dirty, "main row stays clean");

        // Untracked files count as dirty too, like GitInfo.dirty.
        fs::write(linked.join("new-file.txt"), "new\n").expect("write untracked");
        let untracked = git_branches_sync(temp.display(), None).expect("branches with untracked");
        assert!(
            untracked
                .worktrees
                .iter()
                .find(|entry| entry.name == "dirty-tree")
                .unwrap()
                .dirty
        );

        // Staging the tracked edit still reports dirty; once committed it clears.
        {
            let mut index = linked_repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
        }
        let staged = git_branches_sync(temp.display(), None).expect("branches with staged edit");
        assert!(staged.worktrees.iter().find(|entry| entry.name == "dirty-tree").unwrap().dirty);
        {
            let mut index = linked_repo.index().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = linked_repo.find_tree(tree_id).unwrap();
            let sig = linked_repo.signature().unwrap();
            let parent = linked_repo.head().unwrap().peel_to_commit().unwrap();
            linked_repo
                .commit(Some("HEAD"), &sig, &sig, "linked edit", &tree, &[&parent])
                .unwrap();
        }
        fs::remove_file(linked.join("new-file.txt")).expect("remove untracked");
        let committed = git_branches_sync(temp.display(), None).expect("branches after commit");
        assert!(
            !committed.worktrees.iter().find(|entry| entry.name == "dirty-tree").unwrap().dirty,
            "committed linked worktree is clean again"
        );

        // The main worktree reports its own edits independently.
        write_file(&repo, "a.txt", "changed in main\n");
        let main_dirty = git_branches_sync(temp.display(), None).expect("branches with main edit");
        assert!(main_dirty.worktrees.iter().find(|entry| entry.is_main).unwrap().dirty);
        assert!(!main_dirty.worktrees.iter().find(|entry| entry.name == "dirty-tree").unwrap().dirty);
    }

    #[test]
    fn worktree_listing_handles_detached_prunable_and_unborn_trees() {
        // Detached HEAD in a linked worktree: branch is None, head is the short id.
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        {
            let commit = repo.find_commit(head_id(&repo)).unwrap();
            repo.branch("feature", &commit, false).unwrap();
        }
        let linked_parent = TempDir::new();
        let linked = linked_parent.path().join("detached-tree");
        {
            let feature = repo.find_reference("refs/heads/feature").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&feature));
            repo.worktree("detached-tree", &linked, Some(&options))
                .expect("linked worktree");
        }
        let linked_repo = git2::Repository::open(&linked).expect("open linked");
        let feature_id = linked_repo
            .head()
            .unwrap()
            .target()
            .expect("feature head id");
        linked_repo
            .set_head_detached(feature_id)
            .expect("detach linked HEAD");
        let listed = git_branches_sync(temp.display(), None).expect("branches");
        let detached = listed
            .worktrees
            .iter()
            .find(|entry| entry.name == "detached-tree")
            .expect("detached worktree listed");
        assert_eq!(detached.branch, None);
        assert_eq!(detached.head, &feature_id.to_string()[..7]);
        assert!(!detached.is_current && !detached.is_main);

        // A linked worktree whose folder was removed (prunable) is skipped.
        let gone_parent = TempDir::new();
        let gone = gone_parent.path().join("gone-tree");
        {
            let feature = repo.find_reference("refs/heads/feature").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&feature));
            repo.worktree("gone-tree", &gone, Some(&options))
                .expect("linked worktree to remove");
        }
        fs::remove_dir_all(&gone).expect("remove linked worktree folder");
        let listed = git_branches_sync(temp.display(), None).expect("branches after prune");
        assert_eq!(listed.worktrees.len(), 2);
        assert!(listed.worktrees.iter().all(|entry| entry.name != "gone-tree"));

        // Unborn branch: no commit yet, the symbolic name is still reported.
        let fresh = TempDir::new();
        let _unborn = init_repo(&fresh);
        let listed = git_branches_sync(fresh.display(), None).expect("branches of unborn repo");
        assert_eq!(listed.worktrees.len(), 1);
        let only = &listed.worktrees[0];
        assert!(only.is_current && only.is_main);
        assert_eq!(only.branch.as_deref(), Some("main"));
        assert_eq!(only.head, "");
        assert!(!only.dirty, "an empty unborn worktree has no changes");
    }

    #[test]
    fn worktree_listing_merges_parallel_dirty_checks_in_order() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "main\n");
        commit_all(&repo, "base");
        {
            let commit = repo.find_commit(head_id(&repo)).unwrap();
            for index in 0..6 {
                repo.branch(&format!("feature-{index}"), &commit, false).unwrap();
            }
        }
        let linked_parent = TempDir::new();
        let mut linked_paths = Vec::new();
        // More worktrees than worker threads, so buckets run several each.
        for index in 0..6 {
            let linked = linked_parent.path().join(format!("tree-{index}"));
            let reference = repo.find_reference(&format!("refs/heads/feature-{index}")).unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&reference));
            repo.worktree(&format!("tree-{index}"), &linked, Some(&options))
                .expect("linked worktree");
            linked_paths.push(linked);
        }

        let clean = git_branches_sync(temp.display(), None).expect("clean branches");
        assert_eq!(clean.worktrees.len(), 7);
        assert!(clean.worktrees.iter().all(|entry| !entry.dirty));
        // Current first (it is also the main checkout here), then the linked
        // rows by folder name.
        let current = &clean.worktrees[0];
        assert!(current.is_current && current.is_main);
        let rest: Vec<&str> = clean.worktrees[1..]
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        let mut expected = rest.clone();
        expected.sort_by_key(|name| name.to_lowercase());
        assert_eq!(rest, expected, "linked rows are sorted by folder name");

        // Edit every other linked worktree; each row must carry its own flag.
        for (index, path) in linked_paths.iter().enumerate().filter(|(index, _)| index % 2 == 0) {
            fs::write(path.join("a.txt"), format!("changed in {index}\n")).expect("edit linked");
        }
        let mixed = git_branches_sync(temp.display(), None).expect("mixed branches");
        assert_eq!(mixed.worktrees.len(), 7);
        let names = |listed: &GitBranches| -> Vec<String> {
            listed.worktrees.iter().map(|entry| entry.name.clone()).collect()
        };
        assert_eq!(
            names(&mixed),
            names(&clean),
            "dirty checks do not disturb the listing order"
        );
        for (index, path) in linked_paths.iter().enumerate() {
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let row = mixed.worktrees.iter().find(|entry| entry.name == name).expect("row");
            assert_eq!(row.dirty, index % 2 == 0, "dirty flag for {name}");
        }
        assert!(!mixed.worktrees.iter().find(|entry| entry.is_main).unwrap().dirty);
        assert!(!mixed.worktrees.iter().find(|entry| entry.is_current).unwrap().dirty);
    }
}
