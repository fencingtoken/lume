//! Fetching the upstream branch and fast-forwarding onto it.
//!
//! Only the safe half of `git pull` lives here: fetch the remote, then move the
//! current branch when the remote simply moved ahead of it. Anything that needs
//! a decision — a diverged branch, local changes, untracked files in the way —
//! is refused with a code the panel explains, so nothing is merged or rebased
//! behind the user's back. Fetching runs no hooks, the same as the rest of the
//! write surface.

use std::cell::RefCell;

use git2::{
    build::CheckoutBuilder, CheckoutNotificationType, Config, Cred, CredentialType, FetchOptions,
    Oid, RemoteCallbacks, Repository,
};

use super::repo::{has_tracked_changes, open_for_write, short_oid};
use super::GitSyncResult;

const E_SYNC: &str = "GIT_SYNC";
const E_SYNC_AUTH: &str = "GIT_SYNC_AUTH";
const E_SYNC_NO_UPSTREAM: &str = "GIT_SYNC_NO_UPSTREAM";
const E_SYNC_DIVERGED: &str = "GIT_SYNC_DIVERGED";
const E_SYNC_DIRTY: &str = "GIT_SYNC_DIRTY";

fn coded(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

#[tauri::command]
pub async fn git_sync(workspace_path: String) -> Result<GitSyncResult, String> {
    let result = crate::blocking::run(move || git_sync_sync(workspace_path)).await;
    // A fetch/fast-forward may move refs, HEAD or the working tree even when it
    // fails halfway; cached dirty flags are no longer known to be true.
    super::worktree_cache_invalidate_all();
    result
}

pub(crate) fn git_sync_sync(workspace_path: String) -> Result<GitSyncResult, String> {
    let (repo, _workspace, _prefix) = open_for_write(&workspace_path)?;
    let head = repo
        .head()
        .map_err(|_| coded(E_SYNC, "There is no branch to sync"))?;
    if !head.is_branch() {
        return Err(coded(E_SYNC, "Switch to a branch before syncing"));
    }
    let branch_name = head.shorthand().unwrap_or_default().to_string();
    let head_ref = "refs/heads/".to_string() + &branch_name;
    let no_upstream = || {
        coded(
            E_SYNC_NO_UPSTREAM,
            format!("Branch \"{branch_name}\" does not track a remote branch"),
        )
    };
    // The remote is whichever one the branch tracks; a branch without an
    // upstream has nothing to sync with.
    let remote_name = repo
        .branch_upstream_remote(&head_ref)
        .ok()
        .and_then(|buf| buf.as_str().map(str::to_string))
        .ok_or_else(no_upstream)?;
    let upstream_name = repo
        .branch_upstream_name(&head_ref)
        .ok()
        .and_then(|buf| buf.as_str().map(str::to_string))
        .ok_or_else(no_upstream)?;

    let mut remote = repo
        .find_remote(&remote_name)
        .map_err(|e| coded(E_SYNC, format!("Cannot open the remote \"{remote_name}\" ({e})")))?;
    // Read the config through the repository so the helper lookup sees the
    // repo-local credential.helper / credential.<url>.helper a terminal would
    // use, not only the global and system files Config::open_default() reads.
    // repo.config() still includes both of those levels beneath the local one.
    let config = repo
        .config()
        .map_err(|e| coded(E_SYNC, format!("Cannot read the git config ({e})")))?;
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(|url, username, allowed| {
        credentials_for(&config, url, username, allowed)
    });
    let mut fetch_options = FetchOptions::new();
    fetch_options.remote_callbacks(callbacks);
    // An empty refspec list means the remote's configured ones: every branch of
    // that remote is refreshed, not just the tracked tip.
    let fetch = remote.fetch(&[] as &[&str], Some(&mut fetch_options), None);
    if let Err(error) = fetch {
        let detail = format!("Cannot fetch from \"{remote_name}\" ({error})");
        // Authentication is the one failure the user can act on, and the
        // terminal is where they can: say so instead of echoing git.
        if error.class() == git2::ErrorClass::Http || error.code() == git2::ErrorCode::Auth {
            return Err(coded(E_SYNC_AUTH, detail));
        }
        return Err(coded(E_SYNC, detail));
    }

    // Everything past the fetch reads and moves HEAD, the branch ref, the
    // index and the working tree. Take the repository write lock so a commit,
    // discard or branch switch in another window cannot interleave with the
    // fast-forward. The fetch itself stays outside the lock: it changes only
    // remote-tracking refs and may wait on the network for minutes.
    let _guard = super::write_guard();
    let _walk = super::worktree_walk_write_guard();
    let upstream_oid = repo
        .refname_to_id(&upstream_name)
        .map_err(|e| coded(E_SYNC, format!("Cannot read \"{upstream_name}\" ({e})")))?;
    let head_oid = repo
        .head()
        .and_then(|reference| reference.peel_to_commit())
        .map(|commit| commit.id())
        .map_err(|e| coded(E_SYNC, format!("Cannot read HEAD ({e})")))?;
    let (ahead, behind) = repo
        .graph_ahead_behind(head_oid, upstream_oid)
        .map_err(|e| coded(E_SYNC, format!("Cannot compare with the upstream ({e})")))?;
    let ahead = ahead.min(u32::MAX as usize) as u32;
    let behind = behind.min(u32::MAX as usize) as u32;

    if behind > 0 && ahead > 0 {
        return Err(coded(
            E_SYNC_DIVERGED,
            format!(
                "\"{branch_name}\" has {ahead} commit(s) the upstream does not and {behind} it has: merge in the terminal",
            ),
        ));
    }
    if behind > 0 {
        fast_forward(&repo, &branch_name, upstream_oid)?;
    }

    let new_head = repo
        .head()
        .and_then(|reference| reference.peel_to_commit())
        .map(|commit| commit.id())
        .unwrap_or(head_oid);
    if let Ok(mut index) = repo.index() {
        let _ = index.read(false);
    }

    Ok(GitSyncResult {
        branch: branch_name,
        upstream: upstream_name.trim_start_matches("refs/remotes/").to_string(),
        updated: behind > 0,
        ahead,
        behind,
        head: new_head.to_string(),
        short_id: short_oid(new_head),
    })
}

/// Pick the credential for one authentication attempt, the way the git CLI
/// would for a terminal fetch.
///
/// Kept separate from the callback so tests can call it directly: libgit2 only
/// runs the callback against a real server.
fn credentials_for(
    config: &Config,
    url: &str,
    username: Option<&str>,
    allowed: CredentialType,
) -> Result<Cred, git2::Error> {
    // ssh: the agent is the one the terminal would use.
    if allowed.contains(CredentialType::SSH_KEY) {
        if let Some(user) = username {
            return Cred::ssh_key_from_agent(user);
        }
    }
    // https: hand over to the configured credential helper, which is where
    // macOS keeps the keychain entry the terminal already stored. A plain
    // https://host/owner/repo.git URL has no user@, so libgit2 passes
    // username=None here; the helper still needs to be asked, and it resolves
    // the username itself from the URL config or the stored credential.
    if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
        return Cred::credential_helper(config, url, username);
    }
    if allowed.contains(CredentialType::USERNAME) {
        if let Some(user) = username {
            return Cred::username(user);
        }
    }
    Cred::default()
}

/// Move the current branch onto the upstream tip and check its tree out.
///
/// The checkout happens while the branch still points at the old commit (a safe
/// checkout against a moved HEAD would leave the worktree behind) and only then
/// is the branch moved, exactly like the branch switcher does it.
fn fast_forward(repo: &Repository, branch_name: &str, upstream_oid: Oid) -> Result<(), String> {
    if has_tracked_changes(repo).unwrap_or(false) {
        return Err(coded(
            E_SYNC_DIRTY,
            "Commit or stash your changes before syncing",
        ));
    }
    let object = repo
        .find_object(upstream_oid, None)
        .map_err(|e| coded(E_SYNC, format!("Cannot read the upstream commit ({e})")))?;
    let blocked: RefCell<Vec<String>> = RefCell::new(Vec::new());
    // The notify callback borrows `blocked`, so it has to be dropped before the
    // paths are read: the checkout lives in its own scope.
    let outcome = {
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
        repo.checkout_tree(&object, Some(&mut options))
    };
    if let Err(error) = outcome {
        let mut paths = blocked.into_inner();
        if paths.is_empty() {
            return Err(coded(E_SYNC, format!("Cannot update the working tree ({error})")));
        }
        paths.sort();
        paths.dedup();
        return Err(coded(
            E_SYNC,
            format!("These untracked files are in the way: {}", paths.join(", ")),
        ));
    }
    let mut reference = repo
        .find_reference(&("refs/heads/".to_string() + branch_name))
        .map_err(|e| coded(E_SYNC, format!("Cannot read the branch ({e})")))?;
    reference
        .set_target(upstream_oid, "sync: fast-forward")
        .map_err(|e| coded(E_SYNC, format!("Cannot move the branch ({e})")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    /// A bare repository plus a working clone with `origin` wired and the first
    /// commit pushed: the starting point of every sync test.
    fn fixture(temp: &TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
        let remote = temp.path().join("remote.git");
        let bare = Repository::init_bare(&remote).expect("bare remote");
        // A fresh bare repository points HEAD at master; the fixture pushes main,
        // and a clone only checks a branch out when the remote HEAD names it.
        bare.set_head("refs/heads/main").expect("bare HEAD");
        drop(bare);
        let work = temp.path().join("work");
        let repo = init_repo_at(&work);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        wire_origin(&repo, &remote, "main");
        drop(repo);
        (remote, work)
    }

    /// Moves the remote on from another clone, the way a teammate would.
    fn push_from_elsewhere(temp: &TempDir, remote: &std::path::Path, rel: &str, message: &str) {
        let other = temp.path().join("other");
        let repo = match Repository::open(&other) {
            Ok(repo) => repo,
            Err(_) => {
                let repo = Repository::clone(&remote.to_string_lossy(), &other).expect("clone");
                let mut config = repo.config().expect("config");
                config.set_str("user.name", "Test Author").expect("name");
                config.set_str("user.email", "test@example.com").expect("email");
                config.set_bool("commit.gpgsign", false).expect("signing");
                repo
            }
        };
        write_file(&repo, rel, "remote\n");
        stage(&repo, rel);
        stage_commit(&repo, message);
        let mut origin = repo.find_remote("origin").expect("origin");
        origin
            .push(&["+refs/heads/main:refs/heads/main"], None)
            .expect("push");
    }

    fn sync(path: &std::path::Path) -> Result<GitSyncResult, String> {
        git_sync_sync(path.to_string_lossy().to_string())
    }

    fn head_of(path: &std::path::Path) -> String {
        let repo = Repository::open(path).expect("reopen");
        let commit = repo.head().expect("head").peel_to_commit().expect("commit");
        commit.id().to_string()
    }

    #[test]
    fn sync_fast_forwards_when_only_the_remote_moved() {
        let temp = TempDir::new();
        let (remote, work) = fixture(&temp);
        push_from_elsewhere(&temp, &remote, "b.txt", "second");

        let result = sync(&work).expect("sync");
        assert!(result.updated, "the branch was not fast-forwarded");
        assert_eq!(result.branch, "main");
        assert_eq!(result.upstream, "origin/main");
        assert_eq!((result.ahead, result.behind), (0, 1));
        assert!(work.join("b.txt").is_file(), "the new file did not land");
        assert_eq!(head_of(&work), result.head, "HEAD is not the upstream tip");
    }

    #[test]
    fn sync_reports_an_up_to_date_branch() {
        let temp = TempDir::new();
        let (_remote, work) = fixture(&temp);
        let first = sync(&work).expect("sync");
        assert!(!first.updated);
        assert_eq!((first.ahead, first.behind), (0, 0));
        let again = sync(&work).expect("sync again");
        assert!(!again.updated);
        assert_eq!(again.head, first.head);
    }

    #[test]
    fn sync_refuses_a_diverged_branch() {
        let temp = TempDir::new();
        let (remote, work) = fixture(&temp);
        push_from_elsewhere(&temp, &remote, "b.txt", "second");
        {
            let repo = Repository::open(&work).expect("reopen");
            write_file(&repo, "local.txt", "local\n");
            stage(&repo, "local.txt");
            stage_commit(&repo, "local");
        }
        let error = sync(&work).err().expect("diverged");
        assert!(error.starts_with("GIT_SYNC_DIVERGED:"), "{error}");
    }

    #[test]
    fn sync_refuses_a_dirty_worktree() {
        let temp = TempDir::new();
        let (remote, work) = fixture(&temp);
        push_from_elsewhere(&temp, &remote, "b.txt", "second");
        std::fs::write(work.join("a.txt"), "edited\n").expect("edit");
        let error = sync(&work).err().expect("dirty");
        assert!(error.starts_with("GIT_SYNC_DIRTY:"), "{error}");
    }

    /// A plain https://host/owner/repo.git URL has no user@, so libgit2 passes
    /// username=None to the credentials callback. The helper must still be
    /// consulted then, and must see repo-local configuration (a terminal can
    /// have set credential.helper there), which Config::open_default misses.
    #[test]
    fn credentials_use_the_repository_helper_without_a_username() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        // A self-contained helper: no keychain, no network, and it answers the
        // username itself because the URL carries none.
        repo.config()
            .and_then(|mut config| {
                config.set_str(
                    "credential.helper",
                    "!f() { echo username=helper-user; echo password=helper-secret; }; f",
                )
            })
            .expect("credential.helper");
        let config = repo.config().expect("repo config");
        assert_eq!(
            config.get_string("credential.helper").expect("repo-local helper"),
            "!f() { echo username=helper-user; echo password=helper-secret; }; f",
            "the repository config must expose its own credential.helper"
        );
        let url = "https://git.example.invalid/owner/repo.git";

        // USER_PASS_PLAINTEXT with username=None is what libgit2 asks for on a
        // plain https remote; it must yield a helper-backed credential.
        let cred = credentials_for(
            &config,
            url,
            None,
            CredentialType::USER_PASS_PLAINTEXT,
        )
        .expect("credential helper should answer for a username-less https URL");
        assert_eq!(
            // libgit2's `git_credtype_t` is a signed c_int on Windows and
            // unsigned elsewhere; compare as u32 on every target.
            cred.credtype() as u32,
            CredentialType::USER_PASS_PLAINTEXT.bits() as u32
        );

        // The SSH path is unchanged: it still asks the agent for the user. An
        // agent may be absent here, so only assert the credential's type when
        // one answered; either way the https helper must not be used for ssh.
        let ssh = credentials_for(
            &config,
            "git@example.invalid:owner/repo.git",
            Some("git"),
            CredentialType::SSH_KEY,
        );
        if let Ok(cred) = ssh {
            assert_eq!(cred.credtype() as u32, CredentialType::SSH_KEY.bits() as u32);
        }
    }

    #[test]
    fn sync_needs_an_upstream() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        let error = sync(temp.path()).err().expect("no upstream");
        assert!(error.starts_with("GIT_SYNC_NO_UPSTREAM:"), "{error}");
    }
}
