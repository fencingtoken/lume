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
| **Unstaged** (未暂存) | tracked modifications/deletions in the worktree | Stage, Discard (file or folder) |
| **Untracked** | files that are not in the index | Stage, Move to Trash (file or folder) |
| **Conflicts** | conflicted entries | Mark as resolved (stages the file; file or folder) |

The sections list **exactly what `git status` lists**, `.gitignore` included and
nothing else filtered: the workspace ignore patterns (defaults include
`build`, `dist`, `target`, `node_modules`) belong to the explorer and search. A
tracked file is never ignored by git, so a modified file under `build/` is a
change the command line shows and the panel must show it too; untracked output
there is listed when git lists it and hidden once `.gitignore` covers it.

The Conflicts section carries a one-line hint: fix the conflict in your editor,
then Mark as resolved. Staging a conflicted path is what `git add` does: git2's
`add_path` / `remove_path` drop the conflict stages (moved to REUC), so the
file lands in Staged and the commit that concludes the merge can go through.
"Stage all" still skips conflicts; resolving is always a per-file decision.

Each section is a collapsible **directory tree** built from the relPath segments;
a directory row is an aggregate with the descendant file count (no status dot —
inside Changes every folder has changes by definition). A header toggle switches
the same sections to a **flat list**, persisted in localStorage under
lume.git.changesView. File rows lead with the real FileTypeIcon, then the
filename, a compact solid status badge (M/A/D/U/R/C), the relative directory and
a reserved action slot. Actions appear on hover or keyboard focus and never
overlay the badge, count or path. Row text is not selectable (rows are controls);
diff and code content stay selectable. The commit composer sits below the tree
with a staged count and a Commit button. Its whole header toggles it (chevron
icon). With no remembered choice it opens as soon as the first change is staged;
an explicit open/close is remembered in localStorage under lume.git.commitBox.

Working-tree Diff tabs repeat the row actions in their header: Stage and
Discard / Move to Trash for an unstaged file, Unstage for a staged one, Mark as
resolved for a conflict. They read the file's live status, use the same
confirmation dialog, and show nothing for commit diffs.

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
  removed when the caller passes includeUntracked: true; they are moved to the
  system Trash (trash::delete_all, the same crate as the file tree's delete),
  file by file, never a directory and never anything under .git. Unit tests
  inject a plain remover (git_discard_with) so fixtures do not land in the
  developer's Trash.
- Commit: trims the message (non-empty, max 10 000 chars), refreshes/writes the
  index, builds the tree and requires it to differ from HEAD (or a non-empty
  index in an unborn repo). The author/committer come from repo.signature()
  (repo or global git config); Lume never invents an identity. repo.commit
  updates HEAD, then the index stat cache is refreshed and the new
  { id, shortId, summary } is returned. A repository with commit hooks is the
  exception: it commits through the git binary (see [Commit hooks](#commit-hooks)).
- Errors are `CODE: English detail` strings with a stable code: GIT_PATH,
  GIT_TOO_MANY, GIT_STATUS, GIT_INDEX, GIT_MISSING, GIT_DISCARD, GIT_TRASH,
  GIT_MESSAGE_EMPTY, GIT_MESSAGE_LONG, GIT_CONFLICTS, GIT_NOTHING_STAGED,
  GIT_IDENTITY, GIT_COMMIT, GIT_HOOK, GIT_AMEND, GIT_AMEND_PUBLISHED, GIT_SYNC,
  GIT_SYNC_AUTH, GIT_SYNC_NO_UPSTREAM, GIT_SYNC_DIVERGED, GIT_SYNC_DIRTY and GIT_REPO. src/features/git/gitErrors.ts maps each
  code to localized copy (`git.err.*`); an uncoded error keeps its detail
  behind "Git action failed". A commit failure shows once, inline in the
  composer; every other failure shows once, as a toast. A failed discard keeps
  its dialog open with the error inside. No partial write is reported as success.

There is no push, merge, rebase, tag or history rewrite. Two commands move refs
without writing a commit: branch checkout and [sync](#sync), and both refuse a
dirty worktree instead of forcing over local changes.

## Sync

The Changes toolbar has a **Sync** button: it fetches the branch's remote and
fast-forwards onto it — the safe half of `git pull`. Everything that needs a
decision is refused rather than guessed, with a code the panel explains:

- No upstream (`GIT_SYNC_NO_UPSTREAM`): the branch tracks nothing, so there is
  nothing to fetch for it. The button is disabled with that hint.
- Network or authentication failure (`GIT_SYNC`, `GIT_SYNC_AUTH`): the fetch
  runs on libgit2, so ssh goes through the agent and https through the
  configured credential helper (the macOS keychain entry the terminal already
  stored). When neither finds a credential the panel says to run `git fetch`
  in the terminal once, instead of echoing git's own message.
- Diverged (`GIT_SYNC_DIVERGED`): the branch has commits the upstream does not
  *and* the upstream has commits the branch does not. Merging and rebasing stay
  in the terminal.
- Tracked changes (`GIT_SYNC_DIRTY`) or untracked files in the way: refuse, so
  nothing is overwritten. The fast-forward does its checkout while the branch
  still points at the old commit and moves the branch afterwards, exactly like
  the branch switcher (docs/GIT.md, checkout safety).

A successful fetch with nothing to move reports "Already up to date"; when the
branch moves the panel reports the new short hash. The fetch runs no hooks, and
every branch of that remote is refreshed, so the branch list and the ahead /
behind counts are current afterwards.

## Amend

Amend folds what is staged into the last commit instead of adding a new one:
the commit at the tip is rewritten with the same parents and author, so its
hash changes but nothing is lost. The composer has an Amend toggle; arming it
fills the box with HEAD's message, so a reword starts from the text that is
already there.

- The new commit keeps the original author (identity and date) and takes the
  committer from the config now, as `git commit --amend` does. Its parents are
  the old commit's parents; for a merge that means both are kept.
- A staged change is optional: rewording alone is the point of an amend. An
  amend that changes neither the tree nor the message is refused (`GIT_AMEND`),
  because it would only move the hash.
- Nothing to amend (an unborn branch) is refused (`GIT_AMEND`), and so is an
  amend in the middle of a merge, where there is no commit to replace yet.
- A commit that is already on its upstream branch is refused
  (`GIT_AMEND_PUBLISHED`) unless the renderer passes `allowPublished`. The panel
  shows a confirmation and retries with it: rewriting published history is fine
  for the person doing it and disruptive for everyone else.
- The hook path is `git commit --amend` (hooks.rs), so a commit-msg hook sees
  the amended message exactly as it would in the terminal.

## Commit hooks

git runs hooks as subprocesses of the git binary and libgit2 runs none at all,
so a repository with commit hooks commits through the git binary — the same one
the terminal uses. Without that, a commit made here would skip lint-staged,
commitlint and prepare-commit-msg, and the same change would behave differently
depending on where it was committed from.

- Detection reads `core.hooksPath` (a relative value resolves against the
  worktree), then `$GIT_DIR/hooks`, and counts only executable files among the
  five names a commit runs: pre-commit, pre-merge-commit, prepare-commit-msg,
  commit-msg, post-commit. A hook unrelated to committing (pre-push,
  post-checkout) does not change the path.
- The binary is looked up on PATH and then in the usual install locations
  (/opt/homebrew/bin, /usr/local/bin, /usr/bin, the Command Line Tools copy; on
  Windows `%LOCALAPPDATA%\Programs\Git` and `%ProgramFiles%\Git`), because a
  bundle opened from Finder or Explorer inherits the launcher's minimal PATH.
- The message is written to a temporary file and handed over with
  `git commit --file`, never through a shell and never through stdin: hooks
  inherit stdin and one that reads it must not swallow the message.
- Hooks see the PATH of the user's login shell, with the resolved git directory
  in front, so a husky or lefthook shim that calls git or node also works from a
  Finder launch. `GIT_DIR` and its siblings are removed: the repository is the
  one named by `-C`.
- Exit 0 commits. Anything else returns `GIT_HOOK: <hook output>` and the
  composer shows the hook's own words (the lint error, the commitlint rule);
  HEAD does not move. A hook that never returns is killed after ten minutes.
- The commit is read back from the repository afterwards, so the message and
  hash reported are the ones the hooks produced, not the ones that were typed.
- Repositories without commit hooks keep the libgit2 path, and Lume still needs
  no git installed for them. A repository that has hooks on a machine without a
  git binary falls back to libgit2 too: there is nothing to run them with.

## Discard semantics

- Discard on a tracked file restores the version in the index: unstaged edits
  are undone, a staged version is preserved. The dialog says exactly that and
  warns that undone edits cannot be recovered.
- Discard on a folder applies to every tracked worktree change below it.
- Move to Trash on an untracked file (or folder of untracked files) moves those
  files to the system Trash; they can be restored from Finder. Empty folders are
  left in place. The row icon is a trash can only here; discarding tracked edits
  uses an undo arrow.
- Both paths open a confirmation dialog that names the tracked/untracked counts.
  Cancel is always safe; a failure keeps the dialog open and shows why.
- Worktree renames are restored by checkout on the reported path; the old path
  may reappear as an untracked file. This edge case is documented rather than
  auto-resolved.

## File row context menu

Right-click a file row for: Open diff (row click), Open file (the working-tree
file in a normal Lume tab), Reveal in Finder, then the row's write actions
(Stage and Discard / Move to Trash, Unstage, or Mark as resolved), then Copy
relative path and Copy absolute path. Copies confirm with a "Copied" toast, or
"Could not copy" when nothing reached the clipboard. The row click itself keeps
opening the diff.

## Commit behaviour

- Commit is disabled while the message is empty, while nothing is staged (or,
  when amending, while nothing would change), during another write, or before
  the repo has a valid signature. Cmd+Enter / Ctrl+Enter in the message box
  commits.
- On success the message clears, status refreshes (sections, counts, branch dirty
  state and history) and a toast shows Committed <short hash>.
- Commits go to the current branch (HEAD). Detached HEAD commits are allowed by
  git and are not moved to a branch by Lume.

## Commit detail layout

The commit (and range comparison) view is a file list on the left and the diff
on the right, separated by a draggable divider — the same 5 px band and hairline
as the viewer split, with the accent line on hover, focus and during the drag.

- The width is remembered in `lume.git.commitSide` (localStorage) and shared by
  both views. 304 px by default, clamped to 220–560 px and always leaving 320 px
  for the diff.
- Pointer moves write the width straight to the pane (pointerDrag in `src/lib`),
  so a drag re-renders nothing; the state and storage update on release.
- Keyboard: the divider is a `separator` — Left/Right move it 16 px, and a
  double-click restores the default.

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
  commits (`尚未推送到远程` / `Not pushed to the remote yet` tooltip). Chips shrink
  and ellipsize, and live on their own line so author, time and short hash never
  move. The commit detail header repeats the same chips.
- History loads 100 commits, then grows in steps (+100 up to 500, then +500)
  up to 2000, the MAX_LIMIT of git_log. Once the cap is reached the list ends
  with "Showing the latest 2000 commits". The filter only searches loaded
  commits; while more can be loaded and a filter is active, a note says so above
  Load more. Copy commit message copies the subject and the body.
- The history list refreshes when Git status refreshes after stage/unstage/
  discard/commit; refresh keeps the previous rows visible until the new page
  arrives, so a new local commit appears with its Local badge without a reload.

## Branch switcher (title bar)

The branch chip in the title bar is now interactive: it opens a portal popover
anchored under the chip instead of switching the sidebar to the Git panel. The
workspace chip stays separate.

- The popover has an autofocus search field, **Recent / Local** sections, a
  current-branch check, the upstream shorthand, ahead/behind counts,
  the relative tip time, loading/error states and an inline error area. The list
  scrolls inside a capped max-height; at 980x620 the popover stays inside the
  viewport with no horizontal overflow.
- **Remote branches are lazy.** Opening the popover requests local branches only
  (`includeRemote=false`); a full-width footer button labelled
  "Remote branches (N)" / "远程分支（N）" shows the cheap `remoteCount` and loads
  the remote rows on click (`includeRemote=true`), with a spinner while it runs
  and a retry when it fails. The **Remote** section appears after that click,
  or when a search matches no local branch: then the remote refs load once
  (empty state "No local match. Searching remote branches…" while it runs) and
  the search covers them too. A search with a local match never loads them, and
  a failed automatic load is not retried (the footer keeps its retry). The
  footer button is keyboard reachable;
  ArrowUp/Down/Enter keep working on rows and hand focus back to search after
  the Remote section is revealed.
- Keyboard: ArrowUp / ArrowDown move the active row, Enter checks it out,
  Escape closes and returns focus to the chip; a click outside or a window blur
  also closes it.
- IPC:

      api.gitBranches(workspacePath, includeRemote = false)
      // -> { current, branches, remoteCount, worktrees }
      api.gitCheckout(workspacePath, branchName) // -> { branch }

  `GitBranch` is `{ name, fullName, isRemote, isCurrent, upstream, ahead,
  behind, lastCommitTime }`. Local branches come from `refs/heads/*`, remotes
  from `refs/remotes/*` (`origin/HEAD` aliases are skipped). `current` is the
  canonical HEAD shorthand (null for a detached HEAD); `upstream` and
  ahead/behind come from `branch.upstream()` + `graph_ahead_behind`. The list is
  current-first, then most recent tip, capped at 200 entries.
- `worktrees` lists every worktree of that repository: `{ path, name, branch,
  head, isCurrent, isMain, dirty }`, ordered current first, then the main
  worktree, then the rest by folder name. `repo::list_worktrees` opens the main
  worktree from `repo.commondir()` and each linked one through
  `repo.worktrees()`; unreadable or prunable entries are skipped. `dirty`
  uses `repo::has_changes` — staged, unstaged or untracked files, ignored files
  excluded — the same definition as `GitInfo.dirty`, computed for every
  worktree on its own repository handle (a broken index reads as clean and the
  row still lists). A linked worktree is just as much a repository root as the
  main one (`workspace_open` and every git command use `Repository::discover`),
  so the same list is returned whichever worktree the workspace opened.
- **Dirty checks run in parallel.** Each dirty flag is a full status walk of
  that checkout, so listing N worktrees sequentially costs N walks. In a real
  repository with 9 worktrees (3892 tracked files) `git_branches` took
  ~290 ms warm / ~730 ms cold in a release build sequentially, nearly all of it
  in those walks (opening the repository handles was ~3 ms). The walks now run
  on a small pool of up to 4 threads (`repo::worktree_dirty_flags`), and the
  flags are merged back in listing order, so the sorted result is identical.
  The same repository measured ~145 ms warm with the pool (~2x faster); the
  first call after a cold start is ~335 ms. Single-worktree repositories stay
  on the calling thread (no threads are spawned). The branch rows themselves
  (24 local / 685 remote refs) are cheap; the remote rows only load on demand.
  - **Dirty flags are cached per worktree while watched.** A watcher covers the
    opened workspace root and, best effort, the other worktrees of the same
    repository, so a save or `git` command in any checkout is observed. For a
    watched checkout `git_branches` reuses the last flag without walking it
    again. The cache entry is dropped when, and only when, one of these says
    the answer may differ:
    - a raw watcher path inside that worktree root (tracked edit, untracked
      file, `.gitignore`); only that row is re-walked;
    - an event for its own git dir (`index`, `HEAD`, `logs/HEAD`; a linked
      worktree's own `.git/worktrees/<name>`); only that row is re-walked;
    - a shared git-dir event (`refs`, `packed-refs`, `info/exclude`, `config`):
      every cached row of that repository is re-walked; a commit, checkout,
      stage, discard or sync initiated by Lume drops every cached row (it is
      a rare user action, and invalidating directly avoids waiting for the
      watcher tick);
    - the metadata fingerprint moved: index mtime/size/inode, resolved HEAD
      commit, and the rule files that decide untracked files (`.git/info/exclude`,
      repo/global/XDG config, `core.excludesfile` / XDG ignore). This catches
      a `reset --soft` (HEAD moved, index and files untouched) and rule edits;
    - the entry is older than 60 s (FSEvents can coalesce or drop events under
      heavy churn), or the worktree's watcher was closed and reopened (edits
      made while closed are not trusted).
    Index mtime alone is not enough: editing a tracked file in place, adding or
    removing an untracked file, and editing ignore rules never touch the index.
    Worktrees not covered by a watcher (a workspace opened on a subfolder, or
    if the extra root watch failed to start) are never cached and keep walking
    fresh. The cache is in memory only (bounded to 512 worktrees), is per
    process, and survives nothing across restarts by design. The dirty walks
    hold a shared gate that Lume's git write commands take exclusively, so a
    walk never caches a half-applied checkout. With the cache a repeat
    `git_branches` on the 9-worktree repository does no status walks at all
    (only the cheap stamps and branch refs); a single changed worktree costs
    one walk instead of nine.
- **Worktrees section.** The popover renders it above Recent/Local only when the
  repository actually has a linked worktree (more than one entry, or one that is
  not main), so ordinary single-checkout repositories look unchanged. Each row
  shows the folder name, its branch (or `git.detached`), the compacted path and
  the current check. Clicking a row or pressing Enter calls `addWorkspace(path)`:
  a worktree already open as a folder workspace is simply selected, a new one is
  opened as a folder workspace and added to the workspace switcher (a root of a
  multi-root group gets its own folder workspace). A toast `Opened <name>`
  confirms the switch. Worktree rows are searchable by name, path or branch; searching
  them does not trigger the lazy remote load. A worktree with uncommitted
  changes shows the same small amber dot as a dirty folder workspace before its
  Current pill (`data-branch-worktree-dirty`, the dot carries
  `data-branch-worktree-dirty-dot` and the tooltip `branch.worktreeDirty`).
  Only that worktree is marked: other worktrees of the same repository stay
  clean, and staging/committing there clears the dot on the next refresh.
- **The list follows the repository while open.** The popover re-reads
  `git_branches` in place whenever a git refresh lands while it is open
  (`gitVersion` from the watcher / the app's own writes / the refresh button,
  and `.git` metadata changes). A worktree added or removed with
  `git worktree add/remove` in another program, or made dirty by an editor
  save in another worktree, shows up without closing and reopening; the
  refresh is silent (no loading state, rows stay mounted, search focus stays in
  the input) and keeps already-expanded remote rows expanded. A request that
  was in flight when a newer refresh arrived is superseded and re-read. The
  watcher reports `.git/worktrees/...` events (including a bare
  `.git/worktrees` folder add/remove) as the `.git` marker for this (see
  WATCH.md), and the shared common git dir is already watched from a linked
  worktree. Adding/removing worktrees from Lume itself is not offered yet;
  the list only reflects what git and the terminal do.
- **Branches checked out in another worktree.** When a local branch is checked
  out in a linked worktree, its row is marked `data-branch-worktree-occupied`
  and its meta line reads "Open worktree <name>" (tooltip: "Checked out in
  another worktree — open it (<path>)") with a chevron instead of the compare
  button. Clicking it opens that worktree through the same `addWorkspace` path
  instead of sending a checkout the Rust side would refuse. Remote rows are
  never marked. This is presentation only: the Rust check
  (`checked_out_elsewhere`, see checkout safety) remains the enforcement, and
  the popover still maps its "already checked out in another worktree" error to
  `branch.checkoutFailed` if a checkout ever reaches it.
- **Multi-root groups** still have no title-bar chip (the status bar names the
  first git root's branch). Worktree switching is a title-bar/folder-workspace
  feature; a worktree opened as a folder workspace gets its own chip and
  worktree list.
- The Rust command is `git_branches(workspace_path, include_remote: Option<bool>)`
  (`#[serde(default)]`-style default `false`). With `false` it only builds
  `refs/heads/*` rows and never peeks at remote tips; `remoteCount` is still
  computed by walking `refs/remotes/*` and skipping `*/HEAD`. With `true` the
  remote rows are appended before the same 200-row cap. This keeps the popover
  cheap on repositories with thousands of remote branches.

### Checkout safety (Rust, git2)

- Changes to tracked files are refused before any ref moves: staged or
  unstaged edits, deletions and conflicts (`repo::has_tracked_changes`). The
  error is tagged `DIRTY:`; the popover shows `branch.dirty` ("commit, or
  stash with git stash in the terminal"), stays open and offers **Review
  changes**, which opens the Git panel.
- Untracked files do not block. The safe checkout keeps them unless the target
  branch has a file at the same path; then nothing moves, the conflicting paths
  (collected through the checkout CONFLICT notification) come back as
  `OVERWRITE: path\npath…`, and the popover lists up to four of them
  ("and N more") with the same Review changes action. A local tracking branch
  created for that attempt from a remote branch is deleted again.
- Submodules: new commits or edits inside a submodule do not block (they live in
  its own repository and checkout does not touch it, as with plain
  `git switch` without `--recurse-submodules`); a staged submodule pointer does.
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
  chip and shows a "Switched to <branch>" toast.
- **Recent is per repository**, shared by all its worktrees (the store lives in
  `src/features/git/recentBranches.ts`): localStorage
  `lume.git.recentBranches.v2` maps the **main worktree path** — the stable
  identity every linked worktree's `git_branches.worktrees` reports as
  `isMain` — to its branch names, most recent first (up to 50 repositories). A
  switch in any worktree records both the branch switched to and the one left,
  so the previous branch is one click away in every worktree; the current
  branch is hidden. With no recorded switch the section is absent (no fallback
  to the newest local tips), and it is hidden while searching because Local
  already holds every match. Entries an earlier build keyed by a checkout path
  instead of the repository key are merged in (newest list first, deduplicated)
  and removed on the next switch. The old shared `v1` list is ignored.
- Multi-root groups show the branches of their first available git root and
  name that root in the popover ("Branches from atlas (first git root)"). Lume
  does not merge branches across repositories.

i18n keys live in `src/i18n/{en,zh}/git.ts`: `branch.switch`, `branch.search`,
`branch.recent`, `branch.local`, `branch.remote`, `branch.remoteBranches`,
`branch.current`, `branch.switched`, `branch.dirty`, `branch.none`,
`branch.loadFailed`, plus `branch.noMatches`, `branch.noUpstream`,
`branch.checkoutFailed`, `branch.rootHint`, `branch.navHint`,
`branch.openHint`, `branch.overwrite`, `branch.overwriteMore`,
`branch.reviewChanges`, `branch.searchingRemote`, and the worktree keys
`branch.worktrees`, `branch.searchWorktrees`, `branch.openWorktree`,
`branch.openWorktreeHint`, `branch.worktreeSwitched`, `branch.worktreeFailed`.

### Worktree ignore rules and external Git changes

A linked worktree's `.git` is a `gitdir:` **file** pointing at
`<main>/.git/worktrees/<name>`, whose `commondir` file points back at the
shared `<main>/.git`. Two things follow for the file tree, search and live
refresh:

- **`.git/info/exclude` is shared.** `ignore_rules::exclude_file` resolves the
  repository top's `.git`: a directory means `<top>/.git/info/exclude`; a
  `gitdir:` file is followed to its git dir, then its `commondir` (if present;
  a submodule git dir has none) and the exclude file is
  `<common>/info/exclude`. The tree (`fs_list_dir`), the index
  (`fs_file_index`), text search and the watcher all read it through
  `folder_rules`/`outer_rules`, so a rule written once in the main repository
  hides files in every worktree, and the same rules apply when the workspace is
  a subfolder of a linked worktree (outer rules).
- **External Git metadata refreshes linked worktrees too.** The recursive watch
  of the workspace root never reaches `<main>/.git/worktrees/<name>`, so
  `watch_workspace` additionally watches the repository's common git dir when
  it lies outside the root (`external_git_dir`: linked worktree, submodule, or
  a workspace on a subfolder). Its events are folded into workspace-relative
  `.git/...` paths, so the existing filter turns `worktrees/<name>/index`,
  `HEAD`, `MERGE_HEAD` etc. into the same `.git` marker and the renderer
  refreshes Git like it does for the main worktree; object churn still stays
  out. An exclude edit arriving that way invalidates the real common-dir file
  (`ignore_rules::exclude_path`) and refreshes Git as a rule change. A plain
  repository top (its `.git` is a directory inside the root) adds no second
  watch. The extra watch is best effort: if it cannot be started, the workspace
  watch still runs.

## Range comparison

A read-only tab (`kind: "git-range"`, src/features/git/CompareView.tsx) that answers
"what did **head** change relative to **base**". Nothing is written to the repository.

**Entry points**

- Branch switcher: every non-current row has a compare button (and ⌥↵ on the
  highlighted row). It opens *current branch ↔ chosen branch*: base = the chosen
  branch, head = the current branch, merge-base mode. That is "what my branch
  did since it forked from that one".
- History panel, commit row menu: "Compare with working tree" (base = the commit,
  head = the working tree) and "Compare with current HEAD" (base = the commit,
  head = HEAD). Both open in direct mode.

**Modes** (switchable in the tab header; the tab keeps the mode it opened with)

| Mode | git equivalent | Old side |
| --- | --- | --- |
| Since the fork (`mergeBase`, default) | `git diff base...head` | merge base of base and head |
| Direct (`direct`) | `git diff base head` | base as it is |

Unrelated histories have no merge base: the tab says so (`GIT_NO_BASE`) and offers
"Compare directly". The header also shows how many commits head is ahead of /
behind base (`graph_ahead_behind`, counted up to 10 000).

**Working tree as head** (`:worktree`, never a valid ref name): the new side is the
files on disk plus the index (`diff_tree_to_workdir_with_index`). **Untracked files
are included** and listed as added (ignored files are not), and the header says
the working-tree side contains untracked files. Merge-base mode uses HEAD to find
the fork. Swapping sides is disabled for the working tree.

**Rust** (src-tauri/src/git/range.rs)

- `git_diff_range(workspacePath, base, head, mode)` → sides (rev, id, short id,
  summary), mode, merge base, ahead/behind, files (repository-relative path, old
  path for renames/copies, status, +/−, binary), totals and `truncated`. At most
  3 000 files are listed; the rest are counted (`totalFiles`). Renames and copies
  use the commit view's detection budget (200).
- `git_diff_range_file(…, relPath)` → one `GitDiff`; each side is capped like other
  diffs (1.5 MiB, larger or binary sides show as binary). `relPath` gets the
  write commands' checks (relative, no `..`, nothing in `.git`); the working-tree
  side is only read inside the opened workspace folder, a symlink is its target
  path and non-regular files have no content.
- Revisions are branch names or commit ids. Empty values, range syntax (`..`),
  option-like values (`-…`) and path forms (`rev:path`) are refused before
  rev-parse. Errors: `GIT_REV: <rev>` (not found), `GIT_NO_BASE`, `GIT_RANGE`,
  `GIT_PATH`, `GIT_REPO`; gitErrors.ts maps them to copy.

**Restored tabs.** A range tab is part of the session. If a branch was deleted or a
commit is gone since, the tab shows "`<rev>` was not found" with Retry and Close tab
instead of an empty page.

**Mock** (src/mock/gitRange.ts): known branch names and mock commit ids resolve;
anything else rejects with `GIT_REV`. Four files change since the fork; direct mode
adds the base branch's `CHANGELOG.md`; the working tree adds untracked
`scratch/notes.txt`; `orphan/history` has no merge base. e2e: `e2e-git-read` suite
`compare`.

## Hunk actions and ignoring whitespace

A working-tree Diff tab offers per-hunk buttons. In **split** view they sit in a
32 px column between the two editors (`mountHunkGap` in `hunkBars.ts`), as an
icon stack top-aligned with the hunk's first changed line: **+** stage, **→**
discard (put the original back), **−** unstage; names are in the tooltip. The
split ratio applies to the width left after that column. In **unified** view a
small bar sits above every hunk instead:

- **Unstaged** hunks (index -> worktree) offer **暂存这块** (stage) and
  **撤销这块** (discard). Discard asks first and cannot be undone.
- **Staged** hunks (HEAD -> index) offer **取消暂存这块** (unstage).
- The bar sits above the first changed line (git's anchor plus its leading
  context). Staged hunks are mapped from index lines to worktree lines through
  the unstaged hunks, because the tab shows HEAD -> worktree. A staged and an
  unstaged hunk on the same line share one bar.
- The buttons are real buttons inside the read-only editor: Tab reaches them,
  Enter / Space run them. One hunk action runs at a time.
- After an action Lume re-reads the status and bumps `gitMetadataVersion`, so
  the diff, the hunks, the Changes list and the status bar refresh. The file
  tree is not re-listed.
- No per-hunk actions for untracked, new (staged as added), deleted, renamed,
  type-changed, conflicted or binary files; the whole-file buttons stay.

Rust (`git_worktree_hunks` in diff.rs, `git_apply_hunk` in write.rs):

- Hunks come from git2 with 3 lines of context. The renderer sends a hunk's
  header and body back; `git_apply_hunk` recomputes the diff and looks the hunk
  up again. If it is gone (the file changed in between) the call fails with
  `GIT_HUNK_STALE`; the renderer says "文件已经变了，差异已刷新" and reloads.
- The patch is rebuilt from the fresh diff's bytes, never from renderer text,
  and applied with `Diff::from_buffer` + `Repository::apply`: stage = the hunk
  onto the index; unstage = the staged hunk reversed onto the index; discard =
  the unstaged hunk reversed onto the worktree. Reversing swaps the ranges and
  +/- and keeps removals before additions so "No newline at end of file"
  markers stay valid. The index is written after an index apply.
- Paths go through the same checks as the other writes (`GIT_PATH`: relative,
  no `..`, no absolute paths, no `.git`). Other failures are `GIT_HUNK`.
- Tests: staging only the middle of three hunks and unstaging it, discarding
  one hunk, a stale hunk being refused (nothing written), CRLF files keeping
  their line endings, a file without a final newline plus a path with spaces,
  and the unsupported cases.

**忽略空白** (Ignore whitespace) is a toggle in the Diff toolbar
(`DiffWhitespaceToggle`), saved as `settings.diffIgnoreWhitespace`. Every
`DiffSurface` follows it unless the caller pins `ignoreWhitespace`, so commit
diffs, file comparisons and range comparisons use it too. It is done in the
renderer: `whitespaceInsensitiveDiff` (diffModel.ts) is passed to
@codemirror/merge as `diffConfig.override`. Lines that only differ in
whitespace (like `git diff -w`) count as equal; changed blocks are diffed
again on the real text so word highlights still work. The text on screen is
unchanged. While it is on, hunk bars are hidden and a note explains why: the
blocks on screen no longer match the real hunks.

The browser mock (src/mock/hunks.ts) keeps a mock index text per file next to
HEAD and the worktree, so stage / unstage / discard behave like the Rust
commands for e2e.

## Review progress (viewed marks)

Diff toolbar notes: "mark viewed, open next" and the viewed toggle are icon
buttons (names and shortcuts in the tooltip). An **open file** button opens the
working copy in its normal editor / preview tab at the current change. The
manual refresh button only shows when *Settings → auto refresh* is off; with it
on, the diff follows edits to the file and index writes (the watcher's `.git`
marker) by itself.

Reviewing a large change (an agent touching 40 files) needs to remember what
was already read. Implementation: `src/store/slices/review.ts` (store),
`src/features/git/reviewBar.tsx`, `ChangesTree.tsx`, `DiffViewer.tsx`.

- **Marking.** Every file row in Changes has a round checkbox in its indent
  (shown on hover / focus, always shown once checked), the row context menu
  has "Mark as viewed / Mark as not viewed", and ⌥V toggles the focused row or
  the focused working-tree diff tab. Viewed rows fade to 50 %.
- **What a mark means.** A mark is keyed by root path + root-relative path and
  stores a 64-bit FNV-1a fingerprint of the file's HEAD..worktree diff
  (status, binary flag, both sides). Staging or unstaging does not change that
  diff, so marks survive stage / unstage. A file staged *and* edited again
  counts once.
- **Changed after viewing.** When a filesystem batch touches a marked file, its
  diff is read again (4 at a time); a different fingerprint removes the mark
  and flags the row "changed" (pill) with "Changed since you viewed it" on the
  diff tab. All marks of a root are re-checked once per session when its
  status first loads, which covers edits made while Lume was closed. Files that
  leave the Changes list (committed, discarded, reverted) lose their mark.
- **Progress bar.** Above each root's sections: "Viewed 12/40", the number of
  files changed since viewed, a "next not viewed" button and "Clear viewed".
  Multi-root groups show one bar per root. When every file is viewed the bar
  says so and offers "Write commit message", which opens the commit box and
  focuses it.
- **Diff tab.** Working-tree diffs get previous / next changed file, a mark
  toggle and the primary "Mark viewed, open next". Commit and range diffs show
  none of these.
- **Keys.** ⌥] / ⌥[ open the next / previous changed file not viewed yet
  (wrapping, across roots of a group); ⌥⇧] marks the focused diff and opens the
  next; ⌥V toggles. Stepping past the last unviewed file shows the finished
  state: the Git pane opens and the commit box gets focus. Text fields keep
  these keys, except the read-only diff editors.
- **Persistence.** Marks ride in the session blob (`session.reviewed`,
  `{ version: 1, roots: { rootPath: { relPath: { fp, at } } } }`): only
  fingerprints and timestamps, never content. Writes keep the newest 500 marks
  per root and the newest 50 roots. Hydration validates the shape (relative
  paths only, no `..` / `.git`, 16-hex fingerprints) and drops anything
  else instead of throwing. "Changed since viewed" flags are session-only.
- **Browser mock.** git_worktree_diff returns saved edits (fs_write) on the
  worktree side, so e2e can edit a viewed file and see the flag; a scene URL
  keeps `session.reviewed` across reloads like drafts.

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
tracked changes. `experiment/reading` is seeded as tracking two files that are
untracked in atlas, so switching to it with only untracked files left throws
`OVERWRITE:` with those paths.
`window.__lumeMockCleanWorktree()` empties those statuses so a Playwright run
can prove the rejection first and then a successful checkout;
`__lumeMockCleanWorktree(undefined, { keepUntracked: true })` drops only the
tracked changes.

The worktree switcher has its own browser scenario: `?scene=worktrees` starts
on `/Users/demo/atlas` and `git_branches` returns three worktrees for that
repository — main `atlas` (`feat/lume-v1`), linked `atlas-experiment`
(`experiment/reading`) and `atlas-main` (`main`) — so the Worktrees section
and the "Open worktree …" rows for occupied branches can be exercised without
a repository on disk. Every other scene reports `worktrees: []`. Opening a
linked worktree path through `workspace_open` creates a seeded session
workspace there (git, clean status, its own branch and worktree list);
`git_checkout` refuses a branch checked out in another mocked worktree with the
same "already checked out in another worktree (<path>)" message.

## QA

    pnpm typecheck
    cd src-tauri && cargo test    # git write tests: stage/folder, unstage, discard, commit, scope, refs/localOnly
    pnpm build
    node tests/e2e/e2e-git-write.mjs   # tree/flat, stage, unstage, discard, delete, commit, menu
    LUME_E2E_GREP=git-menu node tests/e2e/e2e-git-read.mjs    # history menu + diff navigation regression
    LUME_E2E_GREP=git-refs node tests/e2e/e2e-git-read.mjs    # branch/remote/tag/local-only chips, commit flow, ink/paper, 980
    LUME_E2E_GREP=branch node tests/e2e/e2e-git-read.mjs      # lazy remote, search, dirty rejection, local/remote checkout, keyboard, worktree switcher
    pnpm test:ui

Screenshots are written to .screenshots/e2e-git-write-*.png (ink/paper, 1440/980,
tree and flat), .screenshots/e2e-git-refs-*.png (history chips and detail,
ink/paper, 1440/980, plus the after-commit Local badge) and
.screenshots/e2e-branch-*.png (local-only popover and the revealed Remote
section in ink/paper at 1440/980, remote-loading spinner, dirty rejection,
switched chip and the multi-root root note). Packaged-app smoke: open a scratch repository, stage a file,
unstage it, discard a modification, move an untracked file to the Trash (check
it is in Finder's Trash), commit with Cmd+Enter, then verify with the git CLI
that the index/worktree match the UI. Keep a copy of the repo first — discarding
tracked edits is irreversible by design.
