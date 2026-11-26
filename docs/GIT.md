# Git working tree — model, safety and QA

Lume is still a reader first, but the Git panel now has an explicit, narrow write
surface for the working tree: **stage, unstage, discard, commit and branch
checkout**. Everything else in Git (history, diffs, commit details, patch
parsing) stays read-only.

## Model

The Changes tab groups the worktree status into four sections:

| Section | Entries | Write actions |
| --- | --- | --- |
| **Staged** | index changes (staged: true) | Unstage (file or folder) |
| **Changes** | tracked modifications/deletions in the worktree | Stage, Discard (file or folder) |
| **Untracked** | files that are not in the index | Stage, Delete (file or folder) |
| **Conflicts** | conflicted entries | none (resolve in your editor) |

Each section is a collapsible **directory tree** built from the relPath segments;
a directory row is an aggregate with the descendant file count (no status dot —
inside Changes every folder has changes by definition). A header toggle switches
the same sections to a **flat list**, persisted in localStorage under
lume.git.changesView. File rows lead with the real FileTypeIcon, then the
filename, a compact solid status badge (M/A/D/U/R/C), the relative directory and
a reserved action slot. Actions appear on hover or keyboard focus and never
overlay the badge, count or path. Row text is not selectable (rows are controls);
diff and code content stay selectable. The commit composer sits below the tree
with a staged count and a Commit button.

The write IPC is:

    api.gitStage(workspacePath, paths)                 // files or a folder prefix
    api.gitUnstage(workspacePath, paths)
    api.gitDiscard(workspacePath, paths, includeUntracked)
    api.gitCommit(workspacePath, message)              // -> { id, shortId, summary }

paths are **workspace-relative**, forward-slash paths. Multi-root workspaces
route each action to the owning folder root; the commit composer has a root
selector when a group contains more than one repository.

## Write safety (Rust, git2)

- Every command runs scope::require on the canonical workspace, opens the repo
  with Repository::discover, and refuses a workspace outside its workdir.
- Paths are cleaned (no absolute paths, no .., no .git component). Missing files
  (a deleted tracked file) are validated through their nearest existing ancestor,
  so symlink escapes and prefix siblings are rejected.
- Requests are de-duplicated and capped (4096 paths). The index is written only
  after at least one entry changed.
- Stage: index.add_path for files that exist, index.remove_path for tracked
  deletions. A directory (or a prefix expanding to several entries) stages all
  descendants.
- Unstage: repo.reset_default(Some(HEAD), paths) restores the index from HEAD
  without touching the worktree. An unborn HEAD (fresh repository) falls back to
  index.remove_path, so entries become untracked again.
- Discard: only **worktree** changes are touched. Tracked modifications,
  deletions and type changes are restored from the index with
  repo.checkout_index + CheckoutBuilder::force(). Untracked files are only
  deleted when the caller passes includeUntracked: true; deletion is file-by-file
  and never removes a directory or anything under .git.
- Commit: trims the message (non-empty, max 10 000 chars), refreshes/writes the
  index, builds the tree and requires it to differ from HEAD (or a non-empty
  index in an unborn repo). The author/committer come from repo.signature()
  (repo or global git config); Lume never invents an identity. repo.commit
  updates HEAD, then the index stat cache is refreshed and the new
  { id, shortId, summary } is returned.
- Errors are user-safe English strings and are surfaced inline in the composer
  or as a localized toast; no partial write is reported as success.

There is no push, pull, merge, rebase, amend, tag or history rewrite. Branch
checkout is the one ref-moving command, and it refuses a dirty worktree instead
of forcing over local changes.

## Discard semantics

- Discard on a tracked file restores the version in the index. If the file was
  also staged, the staged version is preserved.
- Discard on a folder applies to every tracked worktree change below it.
- Delete on an untracked file (or folder of untracked files) removes those files
  from disk and is irreversible. Empty folders are left in place.
- Both paths open a confirmation dialog that names the tracked/untracked counts
  and warns that the action cannot be undone. Cancel is always safe.
- Worktree renames are restored by checkout on the reported path; the old path
  may reappear as an untracked file. This edge case is documented rather than
  auto-resolved.

## File row context menu

Right-click a file row for: Open diff (row click), Open file, Reveal in Finder,
Copy relative path, Copy absolute path, and Open original file (opens the
working-tree file in a normal Lume tab, exactly like the explorer tree). The row
click itself keeps opening the diff.

## Commit behaviour

- Commit is disabled while the message is empty, while nothing is staged, during
  another write, or before the repo has a valid signature. Cmd+Enter /
  Ctrl+Enter in the message box commits.
- On success the message clears, status refreshes (sections, counts, branch dirty
  state and history) and a toast shows Committed <short hash>.
- Commits go to the current branch (HEAD). Detached HEAD commits are allowed by
  git and are not moved to a branch by Lume.

## History decorations

History remains read-only, but each row now carries its Git decorations:

- `GitCommit.refs` is a list of `{ name, kind, isHead }` entries read from
  `repo.references()`: `refs/heads/*` → `branch`, `refs/remotes/*` → `remote`
  (`origin/HEAD` aliases are skipped), `refs/tags/*` → `tag` (annotated tags are
  peeled to their commit). The reference that `HEAD` points at is marked
  `isHead`. Decorations are ordered HEAD → local branch → remote → tag, capped
  at six per commit.
- `GitCommit.localOnly` is true when the commit is **not** reachable from the
  upstream of the current HEAD branch. The upstream set is collected with a
  revwalk capped at 5000 commits; a detached HEAD or a branch without an
  upstream means no commit is flagged (no false badges).
- The history row shows compact chips under the summary: HEAD/local branch with
  a branch icon (accent), remote branches with a cloud icon (muted blue), tags
  with a dashed tag chip, and a Local badge with a cloud-off icon for local-only
  commits (`尚未推送到远端` / `Not pushed to the remote yet` tooltip). Chips shrink
  and ellipsize, and live on their own line so author, time and short hash never
  move. The commit detail header repeats the same chips.
- The history list refreshes when Git status refreshes after stage/unstage/
  discard/commit; refresh keeps the previous rows visible until the new page
  arrives, so a new local commit appears with its Local badge without a reload.

## Branch switcher (title bar)

The branch chip in the title bar is now interactive: it opens a portal popover
anchored under the chip instead of switching the sidebar to the Git panel. The
workspace chip stays separate.

- The popover has an autofocus search field, **Recent / Local** sections by
  default, a current-branch check, the upstream shorthand, ahead/behind counts,
  the relative tip time, loading/error states and an inline error area. The list
  scrolls inside a capped max-height; at 980x620 the popover stays inside the
  viewport with no horizontal overflow.
- **Remote branches are lazy.** Opening the popover requests local branches only
  (`includeRemote=false`); a full-width footer button labelled
  "Remote branches (N)" / "远程分支（N）" shows the cheap `remoteCount` and loads
  the remote rows on click (`includeRemote=true`), with a spinner while it runs
  and a retry when it fails. The **Remote** section appears only after that
  click, and search filters the already-loaded set — typing a remote-only name
  never auto-fetches thousands of refs. The footer button is keyboard reachable;
  ArrowUp/Down/Enter keep working on rows and hand focus back to search after
  the Remote section is revealed.
- Keyboard: ArrowUp / ArrowDown move the active row, Enter checks it out,
  Escape closes and returns focus to the chip; a click outside or a window blur
  also closes it.
- IPC:

      api.gitBranches(workspacePath, includeRemote = false)
      // -> { current, branches, remoteCount }
      api.gitCheckout(workspacePath, branchName) // -> { branch }

  `GitBranch` is `{ name, fullName, isRemote, isCurrent, upstream, ahead,
  behind, lastCommitTime }`. Local branches come from `refs/heads/*`, remotes
  from `refs/remotes/*` (`origin/HEAD` aliases are skipped). `current` is the
  canonical HEAD shorthand (null for a detached HEAD); `upstream` and
  ahead/behind come from `branch.upstream()` + `graph_ahead_behind`. The list is
  current-first, then most recent tip, capped at 200 entries.
- The Rust command is `git_branches(workspace_path, include_remote: Option<bool>)`
  (`#[serde(default)]`-style default `false`). With `false` it only builds
  `refs/heads/*` rows and never peeks at remote tips; `remoteCount` is still
  computed by walking `refs/remotes/*` and skipping `*/HEAD`. With `true` the
  remote rows are appended before the same 200-row cap. This keeps the popover
  cheap on repositories with thousands of remote branches.

### Checkout safety (Rust, git2)

- A dirty worktree is always refused before any ref moves. The error is tagged
  `DIRTY:`; the popover maps it to the localized `branch.dirty` message and
  stays open so the user can go and commit/stash.
- A local branch is checked out with `CheckoutBuilder::safe()` against the
  target tree **while HEAD still points at the old branch**, then `set_head`
  moves HEAD. Doing it the other way round makes the index look staged against
  the new HEAD and a safe checkout would silently leave the worktree behind.
  Nothing is forced, and untracked files are never removed.
- A remote branch is checked out through a local tracking branch: an existing
  local branch with the stripped name is reused; otherwise one is created at the
  remote tip (`origin/feat/x` -> `feat/x`), set upstream to the remote branch,
  and checked out. Branch names are normalised and validated with
  `Reference::is_valid_name`.
- Checkout is scope-checked through the workspace like every other write
  command. A workspace nested inside a repository still checks out the whole
  enclosing repository worktree (same as stage/commit); this is a documented
  limitation rather than a silent surprise.
- On success the component calls `refreshGit` + `refreshWorkspace`, updates the
  chip and shows a "Switched to <branch>" toast. Recently checked-out branches
  are remembered in localStorage under `lume.git.recentBranches.v1`.
- Multi-root groups show the branches of their first available git root and
  name that root in the popover ("Branches from atlas (first git root)"). Lume
  does not merge branches across repositories.

i18n keys live in `src/i18n/{en,zh}/git.ts`: `branch.switch`, `branch.search`,
`branch.recent`, `branch.local`, `branch.remote`, `branch.remoteBranches`,
`branch.current`, `branch.switched`, `branch.dirty`, `branch.none`,
`branch.loadFailed`, plus `branch.noMatches`, `branch.noUpstream`,
`branch.checkoutFailed`, `branch.rootHint`, `branch.navHint` and
`branch.openHint`.

## Browser mock

The browser build keeps an **in-memory working tree** per root, seeded with
staged, unstaged and untracked files across nested folders. git_stage,
git_unstage, git_discard and git_commit mutate that state and return the same
shapes as Rust; history and git_info read it back, so Playwright can exercise the
whole workflow without a repository on disk. Seeded commits carry branch, remote
and tag decorations plus `localOnly` flags; a mock commit moves the branch chip
to the new HEAD and marks it local-only until the next push (which the mock does
not simulate).

Branches are mocked per root too: `git_branches` returns a mutable list with
upstream/ahead/behind hints, honours `includeRemote` (local rows only by
default, remote rows on demand) and always reports `remoteCount`, and
`git_checkout` moves the mock current branch (creating a local tracking branch
for remote refs) or throws the same `DIRTY:` error when the seeded worktree has
changes.
`window.__lumeMockCleanWorktree()` empties those statuses so a Playwright run
can prove the rejection first and then a successful checkout.

## QA

    pnpm typecheck
    cd src-tauri && cargo test    # git write tests: stage/folder, unstage, discard, commit, scope, refs/localOnly
    pnpm build
    node tests/e2e/e2e-git-write.mjs   # tree/flat, stage, unstage, discard, delete, commit, menu
    LUME_E2E_GREP=git-menu node tests/e2e/e2e-git-read.mjs    # history menu + diff navigation regression
    LUME_E2E_GREP=git-refs node tests/e2e/e2e-git-read.mjs    # branch/remote/tag/local-only chips, commit flow, ink/paper, 980
    LUME_E2E_GREP=branch node tests/e2e/e2e-git-read.mjs      # lazy remote, search, dirty rejection, local/remote checkout, keyboard
    pnpm test:ui

Screenshots are written to .screenshots/e2e-git-write-*.png (ink/paper, 1440/980,
tree and flat), .screenshots/e2e-git-refs-*.png (history chips and detail,
ink/paper, 1440/980, plus the after-commit Local badge) and
.screenshots/e2e-branch-*.png (local-only popover and the revealed Remote
section in ink/paper at 1440/980, remote-loading spinner, dirty rejection,
switched chip and the multi-root root note). Packaged-app smoke: open a scratch repository, stage a file,
unstage it, discard a modification, commit with Cmd+Enter, then verify with the
git CLI that the index/worktree match the UI. Keep a copy of the repo first —
discard and untracked deletion are irreversible by design.
