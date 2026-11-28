//! Tests for git_blame, git_file_at and git_line_before on temporary repositories.

use super::super::test_support::*;
use super::*;
use git2::{IndexEntry, IndexTime, Signature, Time};
use std::fs;

fn blame(temp: &TempDir, rel: &str, rev: Option<&str>, range: Option<(usize, usize)>) -> GitBlame {
    git_blame_sync(
        temp.display(),
        rel.to_string(),
        rev.map(str::to_string),
        range.map(|(start_line, end_line)| GitBlameRange {
            start_line,
            end_line,
        }),
    )
    .expect("blame")
}

/// Line -> commit id ("" for uncommitted), expanded from the hunks.
fn per_line(result: &GitBlame) -> Vec<String> {
    let mut lines = Vec::new();
    for hunk in &result.hunks {
        for _ in hunk.start_line..=hunk.end_line {
            lines.push(hunk.commit.clone().unwrap_or_default());
        }
    }
    lines
}

fn assert_well_formed(result: &GitBlame) {
    let mut previous_end = 0;
    for (index, hunk) in result.hunks.iter().enumerate() {
        assert!(hunk.start_line <= hunk.end_line, "{hunk:?}");
        assert!(hunk.start_line > previous_end, "overlap at {hunk:?}");
        if index > 0 {
            let before = &result.hunks[index - 1];
            let joins = before.end_line + 1 == hunk.start_line
                && before.commit == hunk.commit
                && before.orig_path == hunk.orig_path
                && (hunk.commit.is_none()
                    || before.orig_start_line + (before.end_line - before.start_line) + 1
                        == hunk.orig_start_line);
            assert!(!joins, "hunks {before:?} and {hunk:?} should be merged");
        }
        previous_end = hunk.end_line;
        if let Some(commit) = &hunk.commit {
            assert!(
                result.commits.contains_key(commit),
                "missing commit {commit}"
            );
        }
    }
    for oid in result.commits.keys() {
        assert!(
            result
                .hunks
                .iter()
                .any(|hunk| hunk.commit.as_deref() == Some(oid)),
            "unreferenced commit {oid}"
        );
    }
}

fn sig(seconds: i64) -> Signature<'static> {
    Signature::new("Side Author", "side@example.com", &Time::new(seconds, 0)).unwrap()
}

/// A commit whose tree is HEAD's tree with `rel` set to `content`.
fn side_commit(
    repo: &Repository,
    parents: &[Oid],
    rel: &str,
    content: &str,
    message: &str,
    seconds: i64,
    update_head: bool,
) -> Oid {
    let base = repo.find_commit(parents[0]).unwrap().tree().unwrap();
    let blob = repo.blob(content.as_bytes()).unwrap();
    let mut builder = repo.treebuilder(Some(&base)).unwrap();
    builder.insert(rel, blob, 0o100644).unwrap();
    let tree = repo.find_tree(builder.write().unwrap()).unwrap();
    let parents: Vec<git2::Commit> = parents
        .iter()
        .map(|oid| repo.find_commit(*oid).unwrap())
        .collect();
    let parent_refs: Vec<&git2::Commit> = parents.iter().collect();
    let signature = sig(seconds);
    repo.commit(
        update_head.then_some("HEAD"),
        &signature,
        &signature,
        message,
        &tree,
        &parent_refs,
    )
    .unwrap()
}

fn sync_worktree(repo: &Repository, rel: &str) {
    let head = repo.head().unwrap().peel_to_tree().unwrap();
    let entry = head.get_path(Path::new(rel)).unwrap();
    let blob = repo.find_blob(entry.id()).unwrap();
    write_bytes(repo, rel, blob.content());
    stage(repo, rel);
}

#[test]
fn merges_runs_and_builds_the_commit_table() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\nthree\n");
    let c1 = commit_all(&repo, "feat: first\n\nbody line\nsecond body line");
    write_file(&repo, "a.txt", "one\nTWO\nthree\nfour\nfive\n");
    let c2 = commit_all(&repo, "fix: second");

    let result = blame(&temp, "a.txt", None, None);
    assert_eq!(result.state, "ok");
    assert!(!result.partial);
    assert_eq!(result.line_count, 5);
    assert_well_formed(&result);
    let (c1s, c2s) = (c1.to_string(), c2.to_string());
    assert_eq!(
        per_line(&result),
        vec![&c1s, &c2s, &c1s, &c2s, &c2s]
            .into_iter()
            .cloned()
            .collect::<Vec<_>>()
    );
    // Lines 4 and 5 are one run; lines 1 and 3 stay apart (line 2 between).
    assert_eq!(result.hunks.len(), 4);
    assert_eq!(
        (result.hunks[3].start_line, result.hunks[3].end_line),
        (4, 5)
    );
    assert_eq!(result.hunks[2].orig_start_line, 3);
    let first = &result.commits[&c1s];
    assert_eq!(first.short_oid, c1s[..7]);
    assert_eq!(first.summary, "feat: first");
    assert_eq!(first.message, "feat: first\n\nbody line\nsecond body line");
    assert_eq!(first.author, "Test Author");
    assert_eq!(first.author_email, "test@example.com");
    assert_eq!(
        first.time,
        repo.find_commit(c1).unwrap().author().when().seconds()
    );
    assert!(first.time < 10_000_000_000, "time is in seconds");
    assert!(first.is_boundary, "the root commit is a boundary");
    assert!(!result.commits[&c2s].is_boundary);
    assert_eq!(result.commits[&c2s].parents, vec![c1s.clone()]);
}

#[test]
fn merge_rule_keeps_discontinuous_original_lines_apart() {
    let oid = Oid::from_str("1111111111111111111111111111111111111111").unwrap();
    let hunk = |start, end, orig_start| RawHunk {
        start,
        end,
        commit: Some(oid),
        orig_path: "a".into(),
        orig_start,
        boundary: false,
    };
    let mut hunks = Vec::new();
    push_merged(&mut hunks, hunk(1, 2, 10));
    push_merged(&mut hunks, hunk(3, 3, 12));
    push_merged(&mut hunks, hunk(4, 4, 20));
    assert_eq!(hunks, vec![hunk(1, 3, 10), hunk(4, 4, 20)]);
}

#[test]
fn message_is_capped_to_twenty_lines() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "x\n");
    let body: Vec<String> = (1..=40).map(|n| format!("line {n}")).collect();
    let c1 = commit_all(&repo, &format!("subject\n\n{}", body.join("\n")));
    let result = blame(&temp, "a.txt", None, None);
    let message = &result.commits[&c1.to_string()].message;
    assert_eq!(message.lines().count(), MAX_MESSAGE_LINES);
    assert!(message.starts_with("subject\n\nline 1"));
}

#[test]
fn uncommitted_lines_have_no_commit() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\nthree\nfour\n");
    let c1 = commit_all(&repo, "first").to_string();
    write_file(&repo, "a.txt", "one\nnew\ntwo\nthree\nFOUR\n");

    let result = blame(&temp, "a.txt", None, None);
    assert_eq!(result.state, "ok");
    assert_eq!(result.line_count, 5);
    assert_well_formed(&result);
    assert_eq!(
        per_line(&result),
        vec![c1.clone(), "".into(), c1.clone(), c1.clone(), "".into()]
    );
    // Unchanged lines keep their original line in the commit.
    let two = result.hunks.iter().find(|h| h.start_line == 3).unwrap();
    assert_eq!(
        (two.end_line, two.orig_start_line, two.orig_path.as_str()),
        (4, 2, "a.txt")
    );
    let uncommitted = result.hunks.iter().find(|h| h.start_line == 2).unwrap();
    assert_eq!(
        (uncommitted.orig_path.as_str(), uncommitted.orig_start_line),
        ("a.txt", 2)
    );

    // Staged but not committed is still uncommitted.
    stage(&repo, "a.txt");
    assert_eq!(per_line(&blame(&temp, "a.txt", None, None))[1], "");
}

#[test]
fn reports_states_for_files_without_a_blame() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\n");
    write_bytes(&repo, "image.bin", &[0x89, b'P', 0, 1, 2, 0]);
    commit_all(&repo, "first");

    write_file(&repo, "untracked.txt", "x\n");
    assert_eq!(blame(&temp, "untracked.txt", None, None).state, "untracked");
    assert_eq!(blame(&temp, "image.bin", None, None).state, "binary");
    assert_eq!(blame(&temp, "nope.txt", None, None).state, "missing");
    fs::create_dir_all(temp.path().join("folder")).unwrap();
    assert_eq!(blame(&temp, "folder", None, None).state, "missing");

    // A staged new file is tracked: every line is uncommitted.
    write_file(&repo, "new.txt", "a\nb\n");
    stage(&repo, "new.txt");
    let staged = blame(&temp, "new.txt", None, None);
    assert_eq!(staged.state, "ok");
    assert_eq!(per_line(&staged), vec!["", ""]);
    assert!(staged.commits.is_empty());

    // Deleted from disk.
    fs::remove_file(temp.path().join("a.txt")).unwrap();
    assert_eq!(blame(&temp, "a.txt", None, None).state, "missing");

    // Outside any repository.
    let plain = TempDir::new();
    fs::write(plain.path().join("x.txt"), "x\n").unwrap();
    assert_eq!(blame(&plain, "x.txt", None, None).state, "not-repo");
    let at = git_file_at_sync(plain.display(), "x.txt".into(), "HEAD".into()).unwrap();
    assert_eq!(at.state, "not-repo");

    // Paths that leave the workspace are errors, not states.
    assert!(git_blame_sync(temp.display(), "../x".into(), None, None).is_err());
    assert!(git_blame_sync(temp.display(), ".git/HEAD".into(), None, None).is_err());
}

#[test]
fn submodules_are_reported() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\n");
    let c1 = commit_all(&repo, "first");
    let mut index = repo.index().unwrap();
    let time = IndexTime::new(0, 0);
    index
        .add(&IndexEntry {
            ctime: time,
            mtime: time,
            dev: 0,
            ino: 0,
            mode: 0o160000,
            uid: 0,
            gid: 0,
            file_size: 0,
            id: c1,
            flags: 0,
            flags_extended: 0,
            path: b"vendor/lib".to_vec(),
        })
        .unwrap();
    index.write().unwrap();
    let c2 = commit_index(&repo, &mut index, "add submodule").to_string();
    fs::create_dir_all(temp.path().join("vendor/lib/.git")).unwrap();

    assert_eq!(blame(&temp, "vendor/lib", None, None).state, "submodule");
    assert_eq!(
        blame(&temp, "vendor/lib", Some(&c2), None).state,
        "submodule"
    );
    let at = git_file_at_sync(temp.display(), "vendor/lib".into(), c2).unwrap();
    assert_eq!(at.state, "submodule");
    // A nested repository that is not in HEAD is a submodule on disk too.
    fs::create_dir_all(temp.path().join("other/.git")).unwrap();
    assert_eq!(blame(&temp, "other", None, None).state, "submodule");
}

#[test]
fn blames_the_file_at_a_revision() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\n");
    let c1 = commit_all(&repo, "first").to_string();
    write_file(&repo, "a.txt", "zero\none\ntwo\n");
    let c2 = commit_all(&repo, "second").to_string();
    write_file(&repo, "a.txt", "dirty\n");

    let at_first = blame(&temp, "a.txt", Some(&c1), None);
    assert_eq!(at_first.state, "ok");
    assert_eq!(at_first.rev.as_deref(), Some(c1.as_str()));
    assert_eq!(per_line(&at_first), vec![c1.clone(), c1.clone()]);

    let short = &c2[..7];
    let at_second = blame(&temp, "a.txt", Some(short), None);
    assert_eq!(at_second.rev.as_deref(), Some(c2.as_str()));
    assert_eq!(
        per_line(&at_second),
        vec![c2.clone(), c1.clone(), c1.clone()]
    );
    // HEAD~1 style revisions resolve too.
    assert_eq!(
        per_line(&blame(&temp, "a.txt", Some("HEAD~1"), None)),
        vec![c1.clone(), c1]
    );

    assert_eq!(blame(&temp, "b.txt", Some(&c2), None).state, "missing");
    assert!(git_blame_sync(
        temp.display(),
        "a.txt".into(),
        Some("no-such-rev".into()),
        None
    )
    .is_err());
}

#[test]
fn range_limits_the_computed_lines() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    let lines: Vec<String> = (1..=30).map(|n| format!("line {n}")).collect();
    write_file(&repo, "a.txt", &(lines.join("\n") + "\n"));
    let c1 = commit_all(&repo, "first").to_string();
    let mut changed = lines.clone();
    changed[19] = "changed 20".into();
    write_file(&repo, "a.txt", &(changed.join("\n") + "\n"));
    let c2 = commit_all(&repo, "second").to_string();

    let ranged = blame(&temp, "a.txt", Some(&c2), Some((18, 22)));
    assert!(ranged.partial);
    assert_eq!(ranged.line_count, 30);
    assert_well_formed(&ranged);
    assert_eq!(ranged.hunks.first().unwrap().start_line, 18);
    assert_eq!(ranged.hunks.last().unwrap().end_line, 22);
    assert_eq!(
        per_line(&ranged),
        vec![c1.clone(), c1.clone(), c2.clone(), c1.clone(), c1.clone()]
    );

    // Working tree with an inserted line above the range: lines shift by one.
    let mut dirty = changed.clone();
    dirty.insert(0, "inserted".into());
    write_file(&repo, "a.txt", &(dirty.join("\n") + "\n"));
    let ranged = blame(&temp, "a.txt", None, Some((19, 23)));
    assert!(ranged.partial);
    assert_eq!(ranged.line_count, 31);
    assert_eq!(
        per_line(&ranged),
        vec![c1.clone(), c1.clone(), c2.clone(), c1.clone(), c1.clone()]
    );
    let top = blame(&temp, "a.txt", None, Some((1, 2)));
    assert_eq!(per_line(&top), vec!["".to_string(), c1.clone()]);
    // A range past the end is clamped; an empty range has no hunks.
    assert_eq!(
        blame(&temp, "a.txt", None, Some((30, 99)))
            .hunks
            .last()
            .unwrap()
            .end_line,
        31
    );
    assert!(blame(&temp, "a.txt", None, Some((40, 50))).hunks.is_empty());

    // The full result matches the ranged one where they overlap.
    let full = blame(&temp, "a.txt", None, None);
    assert!(!full.partial);
    assert_eq!(per_line(&full)[18..23], per_line(&ranged)[..]);
    // Once the full blame is cached, a range request gets the whole file.
    let after = blame(&temp, "a.txt", None, Some((19, 23)));
    assert!(!after.partial);
    assert_eq!(after.hunks, full.hunks);
}

#[test]
fn follows_renames_and_maps_lines_to_the_parent() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "old.txt", "alpha\nbeta\ngamma\ndelta\nepsilon\n");
    let c1 = commit_all(&repo, "first").to_string();
    fs::remove_file(temp.path().join("old.txt")).unwrap();
    write_file(
        &repo,
        "new.txt",
        "alpha\nbeta\nGAMMA\nextra\ndelta\nepsilon\n",
    );
    let mut index = repo.index().unwrap();
    index.remove_path(Path::new("old.txt")).unwrap();
    index.add_path(Path::new("new.txt")).unwrap();
    index.write().unwrap();
    let c2 = commit_index(&repo, &mut index, "rename").to_string();

    let result = blame(&temp, "new.txt", None, None);
    assert_well_formed(&result);
    assert_eq!(
        per_line(&result),
        vec![
            c1.clone(),
            c1.clone(),
            c2.clone(),
            c2.clone(),
            c1.clone(),
            c1.clone()
        ]
    );
    let first = &result.hunks[0];
    assert_eq!(
        (first.orig_path.as_str(), first.orig_start_line),
        ("old.txt", 1)
    );
    let tail = result.hunks.last().unwrap();
    assert_eq!(
        (
            tail.start_line,
            tail.orig_path.as_str(),
            tail.orig_start_line
        ),
        (5, "old.txt", 4)
    );

    // Lines changed by the rename commit map into old.txt in the parent.
    let before = git_line_before_sync(temp.display(), c2.clone(), "new.txt".into(), 3).unwrap();
    assert_eq!(before.state, "ok");
    assert_eq!(before.parent_id.as_deref(), Some(c1.as_str()));
    assert_eq!(before.parent_short_id.as_deref(), Some(&c1[..7]));
    assert_eq!(before.rel_path.as_deref(), Some("old.txt"));
    assert_eq!((before.line, before.exact), (Some(3), false));
    let added = git_line_before_sync(temp.display(), c2.clone(), "new.txt".into(), 4).unwrap();
    assert_eq!((added.line, added.exact), (Some(3), false));
    let shifted = git_line_before_sync(temp.display(), c2.clone(), "new.txt".into(), 6).unwrap();
    assert_eq!((shifted.line, shifted.exact), (Some(5), true));

    let root = git_line_before_sync(temp.display(), c1.clone(), "old.txt".into(), 1).unwrap();
    assert_eq!(root.state, "root-commit");
    assert!(git_line_before_sync(temp.display(), c1.clone(), "new.txt".into(), 1).is_err());

    // git_file_at: content plus the rename source in the parent.
    let at = git_file_at_sync(temp.display(), "new.txt".into(), c2.clone()).unwrap();
    assert_eq!(at.state, "ok");
    assert_eq!(at.rev, c2);
    assert_eq!(at.short_rev, c2[..7]);
    assert!(at.text.starts_with("alpha\nbeta\nGAMMA"));
    assert_eq!(at.parent_id.as_deref(), Some(c1.as_str()));
    assert_eq!(at.parent_path.as_deref(), Some("old.txt"));
    let old = git_file_at_sync(temp.display(), "old.txt".into(), c1.clone()).unwrap();
    assert_eq!((old.state.as_str(), old.parent_id.as_deref()), ("ok", None));
    assert_eq!(
        git_file_at_sync(temp.display(), "new.txt".into(), c1)
            .unwrap()
            .state,
        "missing"
    );
}

#[test]
fn line_before_reports_files_added_by_the_commit() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "a\n");
    commit_all(&repo, "first");
    write_file(&repo, "b.txt", "completely different content\n");
    let c2 = commit_all(&repo, "add b").to_string();
    let result = git_line_before_sync(temp.display(), c2, "b.txt".into(), 1).unwrap();
    assert_eq!(result.state, "not-in-parent");
    assert!(result.parent_id.is_some());
    assert_eq!(result.line, None);
}

#[test]
fn line_mapping_handles_insertions_and_deletions() {
    let regions = line_regions(b"a\nb\nc\nd\n", b"a\nx\ny\nb\nd\n").unwrap();
    assert_eq!(map_line(&regions, 1), (1, true));
    assert_eq!(map_line(&regions, 2), (1, false));
    assert_eq!(map_line(&regions, 4), (2, true));
    assert_eq!(map_line(&regions, 5), (4, true));
    assert_eq!(
        new_to_old(&regions, 5),
        vec![Some(1), None, None, Some(2), Some(4)]
    );
    let regions = line_regions(b"a\nb\n", b"z\na\nb\n").unwrap();
    assert_eq!(map_line(&regions, 1), (1, false));
    assert_eq!(map_line(&regions, 3), (2, true));
    assert_eq!(count_lines(b""), 0);
    assert_eq!(count_lines(b"a"), 1);
    assert_eq!(count_lines(b"a\nb\n"), 2);
}

#[test]
fn merge_commits_attribute_lines_to_each_side() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\nthree\n");
    let c1 = commit_all(&repo, "base");
    let main = side_commit(
        &repo,
        &[c1],
        "a.txt",
        "ONE\ntwo\nthree\n",
        "main change",
        1_800_000_000,
        true,
    );
    let side = side_commit(
        &repo,
        &[c1],
        "a.txt",
        "one\ntwo\nTHREE\n",
        "side change",
        1_800_000_100,
        false,
    );
    let merge = side_commit(
        &repo,
        &[main, side],
        "a.txt",
        "ONE\ntwo\nTHREE\n",
        "merge",
        1_800_000_200,
        true,
    );
    sync_worktree(&repo, "a.txt");

    let result = blame(&temp, "a.txt", None, None);
    assert_well_formed(&result);
    assert_eq!(
        per_line(&result),
        vec![main.to_string(), c1.to_string(), side.to_string()]
    );
    assert!(!result.commits.contains_key(&merge.to_string()));
    assert_eq!(result.commits[&side.to_string()].author, "Side Author");
    let before =
        git_line_before_sync(temp.display(), merge.to_string(), "a.txt".into(), 3).unwrap();
    assert_eq!(before.parent_id, Some(main.to_string()));
    assert_eq!((before.line, before.exact), (Some(3), false));
}

#[test]
fn empty_crlf_and_non_utf8_files() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "empty.txt", "");
    write_file(&repo, "crlf.txt", "one\r\ntwo\r\n");
    write_file(&repo, "lf.txt", "one\ntwo\n");
    write_bytes(&repo, "latin1.txt", b"caf\xe9\nna\xefve\n");
    let c1 = commit_all(&repo, "first").to_string();

    let empty = blame(&temp, "empty.txt", None, None);
    assert_eq!((empty.state.as_str(), empty.line_count), ("ok", 0));
    assert!(empty.hunks.is_empty());
    assert!(blame(&temp, "empty.txt", None, Some((1, 40)))
        .hunks
        .is_empty());

    let crlf = blame(&temp, "crlf.txt", None, None);
    assert_eq!(crlf.line_count, 2);
    assert_eq!(per_line(&crlf), vec![c1.clone(), c1.clone()]);
    // A CRLF checkout of an LF blob (core.autocrlf) is not an edit.
    write_file(&repo, "lf.txt", "one\r\ntwo\r\n");
    assert_eq!(
        per_line(&blame(&temp, "lf.txt", None, None)),
        vec![c1.clone(), c1.clone()]
    );
    write_file(&repo, "lf.txt", "one\r\nTWO\r\n");
    assert_eq!(
        per_line(&blame(&temp, "lf.txt", None, None)),
        vec![c1.clone(), "".into()]
    );

    let latin = blame(&temp, "latin1.txt", None, None);
    assert_eq!((latin.state.as_str(), latin.line_count), ("ok", 2));
    let at = git_file_at_sync(temp.display(), "latin1.txt".into(), c1.clone()).unwrap();
    assert_eq!(at.state, "ok");
    assert!(at.text.contains('\u{fffd}'));
    write_bytes(&repo, "blob.bin", &[1, 0, 2]);
    let c2 = commit_all(&repo, "binary").to_string();
    assert_eq!(
        git_file_at_sync(temp.display(), "blob.bin".into(), c2.clone())
            .unwrap()
            .state,
        "binary"
    );
    assert_eq!(blame(&temp, "blob.bin", Some(&c2), None).state, "binary");
}

fn from_cache() -> bool {
    LAST_FROM_CACHE.with(|cell| cell.get())
}

fn cached_overlay_for(file: &Path) -> bool {
    lock(cache())
        .entries
        .iter()
        .any(|entry| entry.key.worktree && entry.file.as_deref() == Some(file))
}

#[test]
fn tickets_cancel_only_on_a_new_target() {
    let dir = PathBuf::from("/tmp/blame-ticket-test");
    let a = (
        Oid::from_str("1111111111111111111111111111111111111111").unwrap(),
        Oid::zero(),
    );
    let b = (
        Oid::from_str("2222222222222222222222222222222222222222").unwrap(),
        Oid::zero(),
    );
    let first = claim(&dir, "x.txt", a);
    let same = claim(&dir, "x.txt", a);
    let other_file = claim(&dir, "y.txt", b);
    assert!(!first.cancelled() && !same.cancelled());
    let newer = claim(&dir, "x.txt", b);
    assert!(first.cancelled() && same.cancelled());
    assert!(!newer.cancelled() && !other_file.cancelled());
}

#[test]
fn a_newer_request_cancels_the_walk_at_the_next_commit() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    let mut lines: Vec<String> = (0..50).map(|n| format!("line {n}")).collect();
    write_file(&repo, "a.txt", &(lines.join("\n") + "\n"));
    commit_all(&repo, "first");
    for round in 0..5 {
        lines[round * 10] = format!("changed {round}");
        write_file(&repo, "a.txt", &(lines.join("\n") + "\n"));
        commit_all(&repo, &format!("change {round}"));
    }
    let head = repo.head().unwrap().peel_to_commit().unwrap().id();
    let blob = repo
        .head()
        .unwrap()
        .peel_to_tree()
        .unwrap()
        .get_path(Path::new("a.txt"))
        .unwrap()
        .id();
    let git_dir = dunce::canonicalize(repo.path()).unwrap();
    let key = CacheKey {
        git_dir: git_dir.clone(),
        path: "a.txt".into(),
        commit: head,
        blob,
        worktree: false,
    };
    let ticket = claim(&git_dir, "a.txt", (head, blob));
    let checks = std::cell::Cell::new(0);
    let cancelled = || {
        checks.set(checks.get() + 1);
        if checks.get() == 2 {
            // A request for another version of the file arrives mid-walk.
            claim(&git_dir, "a.txt", (head, Oid::zero()));
        }
        ticket.cancelled()
    };
    let result = compute(&repo, &key, (1, 50), 50, &cancelled).unwrap();
    assert!(result.is_none(), "the stale request stops");
    assert_eq!(checks.get(), 2, "it stopped at the second commit");

    // Without cancellation the walk checks once per visited commit.
    let checks = std::cell::Cell::new(0);
    let counted = || {
        checks.set(checks.get() + 1);
        false
    };
    assert!(compute(&repo, &key, (1, 50), 50, &counted)
        .unwrap()
        .is_some());
    assert!(checks.get() >= 6, "at least once per commit");

    // A cancelled full blame reports nothing and is not cached.
    let ticket = claim(&git_dir, "a.txt", (head, blob));
    claim(&git_dir, "a.txt", (head, Oid::zero()));
    assert!(full_blame(&repo, &key, 50, &ticket).unwrap().is_none());
    assert!(cache_get(&key).is_none());
    let full = blame(&temp, "a.txt", None, None);
    assert_eq!(full.commits.len(), 6);
}

#[test]
fn cache_hits_and_invalidation() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\n");
    let c1 = commit_all(&repo, "first").to_string();
    let file = dunce::canonicalize(temp.path().join("a.txt")).unwrap();
    let git_dir = dunce::canonicalize(repo.path()).unwrap();

    let first = blame(&temp, "a.txt", None, None);
    assert!(!from_cache());
    let second = blame(&temp, "a.txt", None, None);
    assert!(from_cache());
    assert_eq!(first.hunks, second.hunks);
    assert!(cached_overlay_for(&file));

    // The watcher reports the file: its working-tree result is dropped.
    invalidate_paths([file.as_path()]);
    assert!(!cached_overlay_for(&file));
    // An unsaved-to-git edit changes the content key even without the watcher.
    blame(&temp, "a.txt", None, None);
    write_file(&repo, "a.txt", "one\ntwo\nthree\n");
    let edited = blame(&temp, "a.txt", None, None);
    assert_eq!(per_line(&edited), vec![c1.clone(), c1.clone(), "".into()]);

    // A HEAD change in the git directory drops working-tree results too, and
    // the new HEAD is never answered from the old blame.
    assert!(cached_overlay_for(&file));
    invalidate_paths([git_dir.join("HEAD").as_path()]);
    assert!(!cached_overlay_for(&file));
    let c2 = commit_all(&repo, "second").to_string();
    let committed = blame(&temp, "a.txt", None, None);
    assert_eq!(
        per_line(&committed),
        vec![c1.clone(), c1.clone(), c2.clone()]
    );

    // History blames survive invalidation.
    blame(&temp, "a.txt", Some(&c1), None);
    invalidate_paths([file.as_path(), git_dir.join("HEAD").as_path()]);
    blame(&temp, "a.txt", Some(&c1), None);
    assert!(from_cache());
}

#[test]
fn concurrent_identical_requests_share_one_result() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    let lines: Vec<String> = (0..2_000).map(|n| format!("line {n}")).collect();
    write_file(&repo, "a.txt", &(lines.join("\n") + "\n"));
    commit_all(&repo, "first");
    let mut next = lines.clone();
    for round in 0..5 {
        next[round * 300] = format!("changed {round}");
        write_file(&repo, "a.txt", &(next.join("\n") + "\n"));
        commit_all(&repo, &format!("change {round}"));
    }
    let workspace = temp.display();
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let workspace = workspace.clone();
            std::thread::spawn(move || {
                git_blame_sync(workspace, "a.txt".into(), None, None).expect("blame")
            })
        })
        .collect();
    let results: Vec<GitBlame> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    for result in &results {
        assert_eq!(result.state, "ok");
        assert_eq!(result.hunks, results[0].hunks);
        assert_eq!(result.commits.len(), 6);
    }
}

#[test]
fn nested_workspace_paths_are_workspace_relative() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "app/src/a.txt", "one\n");
    let c1 = commit_all(&repo, "first").to_string();
    let workspace = temp.path().join("app");
    crate::files::scope::register(&workspace);
    let workspace = workspace.to_string_lossy().to_string();
    let result = git_blame_sync(workspace.clone(), "src/a.txt".into(), None, None).unwrap();
    assert_eq!(result.state, "ok");
    assert_eq!(result.hunks[0].orig_path, "src/a.txt");
    let at = git_file_at_sync(workspace.clone(), "src/a.txt".into(), c1.clone()).unwrap();
    assert_eq!(at.state, "ok");
    // Repository-relative paths are accepted as a fallback.
    let at = git_file_at_sync(workspace, "app/src/a.txt".into(), c1).unwrap();
    assert_eq!(at.state, "ok");
}

fn test_store_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("lume-blame-store-test-{}", std::process::id()));
    store::init(dir.clone());
    dir
}

fn forget_in_memory(key: &CacheKey) {
    lock(cache()).entries.retain(|entry| entry.key != *key);
}

#[test]
fn history_blames_persist_on_disk() {
    let _dir = test_store_dir();
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    write_file(&repo, "a.txt", "one\ntwo\n");
    commit_all(&repo, "first");
    write_file(&repo, "a.txt", "one\nTWO\nthree\n");
    let c2 = commit_all(&repo, "second");
    let first = blame(&temp, "a.txt", Some(&c2.to_string()), None);
    assert!(!from_cache());
    let blob = repo
        .find_commit(c2)
        .unwrap()
        .tree()
        .unwrap()
        .get_path(Path::new("a.txt"))
        .unwrap()
        .id();
    let key = CacheKey {
        git_dir: dunce::canonicalize(repo.path()).unwrap(),
        path: "a.txt".into(),
        commit: c2,
        blob,
        worktree: false,
    };
    // A restart: memory is empty, the disk answers.
    forget_in_memory(&key);
    let again = blame(&temp, "a.txt", Some(&c2.to_string()), None);
    assert!(from_cache() && LAST_FROM_DISK.with(|cell| cell.get()));
    assert_eq!(again.hunks, first.hunks);
    assert_eq!(again.commits.len(), first.commits.len());
    assert_eq!(again.commits[&c2.to_string()].summary, "second");
    // The working-tree view of HEAD reuses the stored HEAD blame.
    forget_in_memory(&key);
    let worktree = blame(&temp, "a.txt", None, None);
    assert!(LAST_FROM_DISK.with(|cell| cell.get()));
    assert_eq!(worktree.hunks, first.hunks);
    // Working-tree overlays are never written.
    let overlay = CacheKey {
        worktree: true,
        ..key.clone()
    };
    assert!(store::load(&overlay).is_none());
}

#[test]
fn disk_cache_evicts_least_recently_used_files() {
    let dir = std::env::temp_dir().join(format!("lume-blame-evict-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let computed = Computed {
        line_count: 1,
        hunks: vec![RawHunk {
            start: 1,
            end: 1,
            commit: None,
            orig_path: "x".repeat(2000),
            orig_start: 1,
            boundary: false,
        }],
        commits: HashMap::new(),
    };
    let key = |n: u8| CacheKey {
        git_dir: PathBuf::from("/tmp/repo/.git"),
        path: format!("file-{n}"),
        commit: Oid::from_bytes(&[n; 20]).unwrap(),
        blob: Oid::from_bytes(&[n; 20]).unwrap(),
        worktree: false,
    };
    for n in 1..=3 {
        store::save_to(&dir, &key(n), &computed, u64::MAX);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    // Reading file-1 makes it the most recently used one.
    assert!(store::load_from(&dir, &key(1)).is_some());
    std::thread::sleep(std::time::Duration::from_millis(20));
    // Each file is a little over 2 KB: room for two, file-2 (least recently
    // used) goes.
    let remaining = store::evict(&dir, 2 * 2_300);
    assert!(remaining <= 2 * 2_300);
    assert!(store::load_from(&dir, &key(2)).is_none());
    assert!(store::load_from(&dir, &key(1)).is_some());
    assert!(store::load_from(&dir, &key(3)).is_some());
    // A key mismatch (hash collision or another repository) is a miss.
    let other = CacheKey {
        git_dir: PathBuf::from("/tmp/other/.git"),
        ..key(1)
    };
    assert!(store::load_from(&dir, &other).is_none());
    let _ = fs::remove_dir_all(&dir);
}

/// Deterministic pseudo-random numbers for the history generator.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self, bound: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((self.0 >> 33) as usize) % bound.max(1)
    }
}

fn write_lines(repo: &Repository, lines: &[String]) {
    write_file(repo, "f.txt", &(lines.join("\n") + "\n"));
}

#[test]
fn walk_matches_libgit2_on_a_generated_history() {
    let temp = TempDir::new();
    let repo = init_repo(&temp);
    let mut rng = Lcg(42);
    let mut lines: Vec<String> = (0..120).map(|n| format!("base {n}")).collect();
    write_lines(&repo, &lines);
    commit_all(&repo, "base");
    let mut serial = 0;
    for round in 0..40 {
        serial += 1;
        if round % 8 == 7 {
            // Merge: both sides replace different lines of the same base.
            let base = repo.head().unwrap().peel_to_commit().unwrap().id();
            let mut main = lines.clone();
            let mut side = lines.clone();
            for _ in 0..3 {
                let at = rng.next(main.len() / 2);
                main[at] = format!("main {serial} {at}");
                let at = main.len() / 2 + rng.next(main.len() / 2);
                side[at] = format!("side {serial} {at}");
            }
            let main_id = side_commit(
                &repo,
                &[base],
                "f.txt",
                &(main.join("\n") + "\n"),
                "main",
                1_800_000_000 + round * 100,
                true,
            );
            let side_id = side_commit(
                &repo,
                &[base],
                "f.txt",
                &(side.join("\n") + "\n"),
                "side",
                1_800_000_010 + round * 100,
                false,
            );
            let merged: Vec<String> = (0..lines.len())
                .map(|i| {
                    if side[i] != lines[i] {
                        side[i].clone()
                    } else {
                        main[i].clone()
                    }
                })
                .collect();
            side_commit(
                &repo,
                &[main_id, side_id],
                "f.txt",
                &(merged.join("\n") + "\n"),
                "merge",
                1_800_000_020 + round * 100,
                true,
            );
            lines = merged;
            sync_worktree(&repo, "f.txt");
            continue;
        }
        for _ in 0..1 + rng.next(4) {
            let at = rng.next(lines.len());
            match rng.next(3) {
                0 => lines[at] = format!("edit {serial} {at}"),
                1 => lines.insert(at, format!("insert {serial} {at}")),
                _ if lines.len() > 20 => {
                    lines.remove(at);
                }
                _ => lines.push(format!("append {serial}")),
            }
        }
        write_lines(&repo, &lines);
        commit_all(&repo, &format!("change {round}"));
    }
    let head = repo.head().unwrap().peel_to_commit().unwrap();
    let blob = head
        .tree()
        .unwrap()
        .get_path(Path::new("f.txt"))
        .unwrap()
        .id();
    let count = lines.len();
    let ours = walk::walk(&repo, "f.txt", head.id(), blob, (1, count), &|| false)
        .unwrap()
        .unwrap();
    let theirs = libgit2_lines(&repo, "f.txt", head.id(), (1, count), false).unwrap();
    let expand = |hunks: &[RawHunk]| {
        let mut out = Vec::new();
        for hunk in hunks {
            for offset in 0..=(hunk.end - hunk.start) {
                out.push((
                    hunk.commit,
                    hunk.orig_path.clone(),
                    hunk.orig_start + offset,
                ));
            }
        }
        out
    };
    assert_eq!(expand(&ours), expand(&theirs));
    // Ranges give the same attribution as the full walk.
    let part = walk::walk(&repo, "f.txt", head.id(), blob, (30, 60), &|| false)
        .unwrap()
        .unwrap();
    assert_eq!(expand(&part)[..], expand(&ours)[29..60]);
}

/// Timing and libgit2 comparison on real repositories (release, read only):
/// LUME_BLAME_BENCH="/repo::path/in/repo;/repo2::other" cargo test --release --lib \
///   blame_bench -- --ignored --nocapture
#[test]
#[ignore]
fn blame_bench() {
    use std::time::Instant;
    let ms = |started: Instant| started.elapsed().as_secs_f64() * 1000.0;
    let store_dir = std::env::temp_dir().join(format!("lume-blame-bench-{}", std::process::id()));
    store::init(store_dir.clone());
    let spec = std::env::var("LUME_BLAME_BENCH").unwrap_or_default();
    let skip_libgit2 = std::env::var("LUME_BLAME_BENCH_NO_LIBGIT2").is_ok();
    for item in spec.split(';').filter(|item| !item.is_empty()) {
        let (root, rel) = item.split_once("::").expect("repo::path");
        crate::files::scope::register(Path::new(root));
        let repo = Repository::open(root).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let blob = head.tree().unwrap().get_path(Path::new(rel)).unwrap().id();
        let count = count_lines(repo.find_blob(blob).unwrap().content());
        let expand = |hunks: &[RawHunk]| {
            let mut out = Vec::new();
            for hunk in hunks {
                for offset in 0..=(hunk.end - hunk.start) {
                    out.push((
                        hunk.commit,
                        hunk.orig_path.clone(),
                        hunk.orig_start + offset,
                    ));
                }
            }
            out
        };
        let mut stats = walk::Stats::default();
        let started = Instant::now();
        let ours = walk::walk_with_stats(
            &repo,
            rel,
            head.id(),
            blob,
            (1, count),
            &|| false,
            &mut stats,
        )
        .unwrap()
        .unwrap();
        let walk_ms = ms(started);
        let mut range_stats = walk::Stats::default();
        let started = Instant::now();
        walk::walk_with_stats(
            &repo,
            rel,
            head.id(),
            blob,
            (1, 80.min(count)),
            &|| false,
            &mut range_stats,
        )
        .unwrap()
        .unwrap();
        println!(
            "WALK {rel}: full={walk_ms:.0}ms {stats:?}; lines 1-80={:.0}ms {range_stats:?}",
            ms(started)
        );
        if std::env::var("LUME_BLAME_PROFILE").is_ok() {
            // What libgit2's blame does per step (blame_git.c find_origin): a
            // pathspec tree diff against every parent, and for every commit
            // that changed the file a full tree diff with rename detection.
            let mut revwalk = repo.revwalk().unwrap();
            revwalk.push(head.id()).unwrap();
            let (mut pathspec_ms, mut full_ms, mut steps, mut changed) = (0.0, 0.0, 0, 0);
            for oid in revwalk.flatten() {
                let commit = repo.find_commit(oid).unwrap();
                let tree = commit.tree().unwrap();
                for parent in commit.parents() {
                    let parent_tree = parent.tree().unwrap();
                    steps += 1;
                    let started = Instant::now();
                    let mut options = DiffOptions::new();
                    options.pathspec(rel).context_lines(0);
                    let diff = repo
                        .diff_tree_to_tree(Some(&parent_tree), Some(&tree), Some(&mut options))
                        .unwrap();
                    pathspec_ms += ms(started);
                    if diff.deltas().len() > 0 {
                        changed += 1;
                        let started = Instant::now();
                        let mut diff = repo
                            .diff_tree_to_tree(Some(&parent_tree), Some(&tree), None)
                            .unwrap();
                        let mut find = DiffFindOptions::new();
                        find.renames(true);
                        diff.find_similar(Some(&mut find)).unwrap();
                        full_ms += ms(started);
                    }
                }
            }
            println!("PROFILE {rel}: {steps} commit-parent steps, pathspec tree diffs {pathspec_ms:.0}ms; {changed} changing steps, full tree diff + rename detection {full_ms:.0}ms");
        }
        if !skip_libgit2 {
            let started = Instant::now();
            let theirs = libgit2_lines(&repo, rel, head.id(), (1, count), false).unwrap();
            let libgit2_ms = ms(started);
            let started = Instant::now();
            let first_parent = libgit2_lines(&repo, rel, head.id(), (1, count), true).unwrap();
            let first_parent_ms = ms(started);
            let (a, b, c) = (expand(&ours), expand(&theirs), expand(&first_parent));
            let differ = |x: &Vec<(Option<Oid>, String, usize)>,
                          y: &Vec<(Option<Oid>, String, usize)>| {
                x.iter().zip(y).filter(|(p, q)| p.0 != q.0).count()
            };
            let differ_orig = a
                .iter()
                .zip(&b)
                .filter(|(p, q)| p.0 == q.0 && (p.1 != q.1 || p.2 != q.2))
                .count();
            println!(
                "LIBGIT2 {rel}: default={libgit2_ms:.0}ms first_parent={first_parent_ms:.0}ms (lines differing from default: {}) walk={walk_ms:.0}ms (commit differs on {} lines, orig line differs on {})",
                differ(&b, &c),
                differ(&a, &b),
                differ_orig
            );
            for (line, (p, q)) in a
                .iter()
                .zip(&b)
                .enumerate()
                .filter(|(_, (p, q))| p.0 != q.0)
                .take(3)
            {
                println!("  line {}: walk {:?} libgit2 {:?}", line + 1, p.0, q.0);
            }
        }
        let started = Instant::now();
        let visible = git_blame_sync(
            root.into(),
            rel.into(),
            None,
            Some(GitBlameRange {
                start_line: 1,
                end_line: 80,
            }),
        )
        .unwrap();
        let visible_ms = ms(started);
        let started = Instant::now();
        let full = git_blame_sync(root.into(), rel.into(), None, None).unwrap();
        let full_ms = ms(started);
        let started = Instant::now();
        let hit = git_blame_sync(root.into(), rel.into(), None, None).unwrap();
        let hit_ms = ms(started);
        assert!(from_cache());
        assert_eq!(hit.hunks, full.hunks);
        // Restart: memory empty, disk cache present.
        lock(cache()).entries.clear();
        let started = Instant::now();
        let disk = git_blame_sync(root.into(), rel.into(), None, None).unwrap();
        let disk_ms = ms(started);
        assert!(LAST_FROM_DISK.with(|cell| cell.get()));
        assert_eq!(disk.hunks, full.hunks);
        println!(
            "BENCH {root}::{rel} lines={} hunks={} commits={} visible={visible_ms:.1}ms ({}) full={full_ms:.1}ms memory-hit={hit_ms:.2}ms disk-hit={disk_ms:.2}ms",
            full.line_count,
            full.hunks.len(),
            full.commits.len(),
            visible.state
        );
    }
    let _ = fs::remove_dir_all(&store_dir);
}
