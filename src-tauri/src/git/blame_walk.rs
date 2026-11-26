//! Own blame walk: git's algorithm on top of git2 primitives.
//!
//! Suspects are (commit, path) pairs that still own unattributed line runs.
//! They are processed newest first from a priority queue, and a suspect
//! reached from several children (merges) is processed once. For each suspect
//! the parents are checked by comparing the path's blob id in their trees (a
//! subtree memo keeps unchanged folders from being read again): an identical
//! blob passes every line to that parent; otherwise a zero-context blob diff
//! passes the unchanged lines and the rest is blamed on the suspect. A path
//! missing in a parent is looked up with rename detection. The walk ends as
//! soon as every line is attributed, and checks for cancellation once per
//! commit.
//!
//! Commits are processed in waves of up to WAVE: the parent lookups run on
//! the walk thread, then the wave's blob diffs run on a small worker pool
//! (each worker opens its own Repository), then lines are passed on in order.
//! Diffs always cover the whole file, as git's blame does, so ambiguous
//! alignments come out the same as `git blame`; a diff is skipped only when
//! every pending line is far inside the common leading or trailing lines.

use git2::{DiffFindOptions, DiffOptions, ObjectType, Oid, Repository};
use std::collections::{BinaryHeap, HashMap};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use super::{count_lines, line_regions, path_string, push_merged, RawHunk, Region};

/// Line run owned by a suspect: `len` lines starting at `final_start` in the
/// blamed file and at `s_start` in the suspect's blob.
#[derive(Clone, Copy, Debug)]
struct Piece {
    final_start: usize,
    s_start: usize,
    len: usize,
}

struct Suspect {
    commit: Oid,
    path: String,
    blob: Oid,
    pending: Vec<Piece>,
    queued: bool,
}

/// Unchanged run between two versions: `len` lines at `new_start` in the
/// newer blob and `old_start` in the older one.
#[derive(Clone, Copy, Debug)]
struct Same {
    new_start: usize,
    old_start: usize,
    len: usize,
}

fn unchanged_runs(regions: &[Region], new_count: usize) -> Vec<Same> {
    let mut runs = Vec::with_capacity(regions.len() + 1);
    let (mut new, mut old) = (1usize, 1usize);
    for region in regions {
        let first = region.first_new();
        if first > new {
            runs.push(Same {
                new_start: new,
                old_start: old,
                len: first - new,
            });
        }
        new = first + region.new_lines;
        old = region.old_after();
    }
    if new <= new_count {
        runs.push(Same {
            new_start: new,
            old_start: old,
            len: new_count - new + 1,
        });
    }
    runs
}

/// Split pieces into the parts that survive unchanged into the parent (with
/// parent line numbers) and the parts the newer version changed.
fn split(pieces: Vec<Piece>, runs: &[Same]) -> (Vec<Piece>, Vec<Piece>) {
    let mut passed = Vec::new();
    let mut kept = Vec::new();
    for piece in pieces {
        let mut cursor = piece.s_start;
        let end = piece.s_start + piece.len; // exclusive
        let mut index = runs.partition_point(|run| run.new_start + run.len <= cursor);
        while cursor < end {
            let Some(run) = runs.get(index) else {
                break;
            };
            if run.new_start >= end {
                break;
            }
            if run.new_start > cursor {
                kept.push(Piece {
                    final_start: piece.final_start + (cursor - piece.s_start),
                    s_start: cursor,
                    len: run.new_start - cursor,
                });
                cursor = run.new_start;
            }
            let stop = (run.new_start + run.len).min(end);
            passed.push(Piece {
                final_start: piece.final_start + (cursor - piece.s_start),
                s_start: run.old_start + (cursor - run.new_start),
                len: stop - cursor,
            });
            cursor = stop;
            index += 1;
        }
        if cursor < end {
            kept.push(Piece {
                final_start: piece.final_start + (cursor - piece.s_start),
                s_start: cursor,
                len: end - cursor,
            });
        }
    }
    (passed, kept)
}

/// Bytes of the longest common run of whole lines at the start, and its line count.
fn common_prefix(old: &[u8], new: &[u8]) -> (usize, usize) {
    let same = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let bytes = old[..same]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let lines = old[..bytes].iter().filter(|byte| **byte == b'\n').count();
    (bytes, lines)
}

/// Bytes of the longest common run of whole lines at the end.
fn common_suffix(old: &[u8], new: &[u8]) -> usize {
    let same = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let starts_line = |side: &[u8]| same == side.len() || side[side.len() - same - 1] == b'\n';
    if starts_line(old) && starts_line(new) {
        return same;
    }
    // Start after the first line break inside the common tail instead.
    let tail = &old[old.len() - same..];
    match tail.iter().position(|byte| *byte == b'\n') {
        Some(index) => same - index - 1,
        None => 0,
    }
}

/// Lines between a piece and a change for the diff to be skipped. The diff
/// can slide an ambiguous change (a repeated "}" or blank line) along equal
/// neighbours, so only lines this far from the changed middle are certain to
/// map one to one without running it.
const DIFF_MARGIN_LINES: usize = 64;

/// git's (and libgit2's) blame cuts the identical tail in 1 KiB blocks before
/// diffing, keeping the partial line at the cut. Doing the same keeps
/// ambiguous changes near the end attributed exactly as `git blame` does.
fn trim_common_tail<'a>(old: &'a [u8], new: &'a [u8]) -> (&'a [u8], &'a [u8]) {
    const BLOCK: usize = 1024;
    let smaller = old.len().min(new.len());
    let mut trimmed = 0;
    while trimmed + BLOCK <= smaller
        && old[old.len() - trimmed - BLOCK..old.len() - trimmed]
            == new[new.len() - trimmed - BLOCK..new.len() - trimmed]
    {
        trimmed += BLOCK;
    }
    let tail = &old[old.len() - trimmed..];
    let recovered = tail
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(trimmed);
    let cut = trimmed - recovered;
    (&old[..old.len() - cut], &new[..new.len() - cut])
}

/// Line regions between two versions, and whether they come from a real
/// diff. The diff always runs on the whole file (its line statistics decide
/// ambiguous alignments, so a cut file can align differently from
/// `git blame`). When every `wanted` piece lies at least DIFF_MARGIN_LINES
/// inside the common leading or trailing lines, the diff is skipped and the
/// changed middle comes back as one region.
fn regions_for(old: &[u8], new: &[u8], wanted: &[Piece]) -> Result<(Vec<Region>, bool), String> {
    let (prefix, prefix_lines) = common_prefix(old, new);
    let suffix = common_suffix(&old[prefix..], &new[prefix..]);
    let old_mid = &old[prefix..old.len() - suffix];
    let new_mid = &new[prefix..new.len() - suffix];
    if old_mid.is_empty() && new_mid.is_empty() {
        return Ok((Vec::new(), true));
    }
    let new_mid_lines = count_lines(new_mid);
    let first_suffix_line = prefix_lines + new_mid_lines + 1;
    let far = wanted.iter().all(|piece| {
        piece.s_start + piece.len - 1 + DIFF_MARGIN_LINES <= prefix_lines
            || piece.s_start >= first_suffix_line + DIFF_MARGIN_LINES
    });
    if far {
        let old_mid_lines = count_lines(old_mid);
        let start = |lines: usize| {
            if lines == 0 {
                prefix_lines
            } else {
                prefix_lines + 1
            }
        };
        return Ok((
            vec![Region {
                old_start: start(old_mid_lines),
                old_lines: old_mid_lines,
                new_start: start(new_mid_lines),
                new_lines: new_mid_lines,
            }],
            false,
        ));
    }
    let (old, new) = trim_common_tail(old, new);
    Ok((line_regions(old, new)?, true))
}

/// Counters of one walk, printed by the benchmark.
#[derive(Default, Debug)]
pub(super) struct Stats {
    pub commits: u64,
    pub tree_reads: u64,
    pub diffs: u64,
    pub skipped_diffs: u64,
    pub renames: u64,
    pub workers: u64,
}

/// One diff for the worker pool: the regions between two blobs and the line
/// count of the newer one.
struct Job {
    old: Oid,
    new: Oid,
    wanted: Vec<Piece>,
}

type JobResult = (Oid, Oid, Result<(Vec<Region>, bool, usize), String>);

fn run_job(repo: &Repository, job: &Job) -> Result<(Vec<Region>, bool, usize), String> {
    let read = |oid: Oid| {
        repo.find_blob(oid)
            .map_err(|e| format!("Cannot read a file version ({})", e.message()))
    };
    let (old, new) = (read(job.old)?, read(job.new)?);
    let (regions, full) = regions_for(old.content(), new.content(), &job.wanted)?;
    Ok((regions, full, count_lines(new.content())))
}

/// Id and kind of one tree entry.
type TreeEntry = (Oid, Option<ObjectType>);
/// Diff regions and the newer side's line count, by (old blob, new blob).
type DiffMap = HashMap<(Oid, Oid), (Arc<Vec<Region>>, usize)>;

/// Tree entries by (tree, name). Most commits change a few folders, so the
/// subtrees on the way to the file are read once for the whole walk.
#[derive(Default)]
struct Trees {
    memo: HashMap<(Oid, String), Option<TreeEntry>>,
}

impl Trees {
    fn entry(
        &mut self,
        repo: &Repository,
        tree: Oid,
        path: &str,
        stats: &mut Stats,
    ) -> Option<(Oid, ObjectType)> {
        let parts: Vec<&str> = path.split('/').collect();
        let mut current = tree;
        for (index, part) in parts.iter().enumerate() {
            let key = (current, (*part).to_string());
            let found = match self.memo.get(&key) {
                Some(found) => *found,
                None => {
                    stats.tree_reads += 1;
                    let found = repo.find_tree(current).ok().and_then(|tree| {
                        tree.get_name(part).map(|entry| (entry.id(), entry.kind()))
                    });
                    self.memo.insert(key, found);
                    found
                }
            };
            let (oid, kind) = found?;
            if index + 1 == parts.len() {
                return kind.map(|kind| (oid, kind));
            }
            if kind != Some(ObjectType::Tree) {
                return None;
            }
            current = oid;
        }
        None
    }
}

/// Source of `path` in `parent` when the commit renamed it there.
fn renamed_from(
    repo: &Repository,
    parent: &git2::Commit<'_>,
    commit: &git2::Commit<'_>,
    path: &str,
) -> Result<Option<(String, Oid)>, String> {
    let (Ok(old_tree), Ok(new_tree)) = (parent.tree(), commit.tree()) else {
        return Ok(None);
    };
    let mut options = DiffOptions::new();
    options.ignore_submodules(true);
    let mut diff = repo
        .diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute a commit diff ({})", e.message()))?;
    let mut find = DiffFindOptions::new();
    find.renames(true);
    diff.find_similar(Some(&mut find))
        .map_err(|e| format!("Cannot detect renames ({})", e.message()))?;
    for delta in diff.deltas() {
        if delta.status() != git2::Delta::Renamed {
            continue;
        }
        if delta.new_file().path().map(path_string).as_deref() != Some(path) {
            continue;
        }
        if let Some(old) = delta.old_file().path() {
            return Ok(Some((path_string(old), delta.old_file().id())));
        }
    }
    Ok(None)
}

#[derive(Default)]
struct Walk {
    suspects: Vec<Suspect>,
    index: HashMap<(Oid, String), usize>,
    /// (commit time, sequence, suspect): newest commit first.
    queue: BinaryHeap<(i64, u64, usize)>,
    sequence: u64,
    guilty: Vec<RawHunk>,
}

impl Walk {
    fn pass(&mut self, commit: &git2::Commit<'_>, path: &str, blob: Oid, pieces: Vec<Piece>) {
        let key = (commit.id(), path.to_string());
        let index = match self.index.get(&key) {
            Some(index) => *index,
            None => {
                self.suspects.push(Suspect {
                    commit: commit.id(),
                    path: path.to_string(),
                    blob,
                    pending: Vec::new(),
                    queued: false,
                });
                self.index.insert(key, self.suspects.len() - 1);
                self.suspects.len() - 1
            }
        };
        let suspect = &mut self.suspects[index];
        suspect.pending.extend(pieces);
        if !suspect.queued {
            suspect.queued = true;
            self.sequence += 1;
            self.queue
                .push((commit.time().seconds(), self.sequence, index));
        }
    }

    fn blame(&mut self, index: usize, pieces: Vec<Piece>, boundary: bool) {
        let suspect = &self.suspects[index];
        for piece in pieces {
            self.guilty.push(RawHunk {
                start: piece.final_start,
                end: piece.final_start + piece.len - 1,
                commit: Some(suspect.commit),
                orig_path: suspect.path.clone(),
                orig_start: piece.s_start,
                boundary,
            });
        }
    }
}

/// Blame `path` (blob `blob`) as of `commit` over `lines` (1-based,
/// inclusive). None when `cancelled` fired; it is checked once per commit.
pub(super) fn walk(
    repo: &Repository,
    path: &str,
    commit: Oid,
    blob: Oid,
    lines: (usize, usize),
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<Vec<RawHunk>>, String> {
    walk_with_stats(
        repo,
        path,
        commit,
        blob,
        lines,
        cancelled,
        &mut Stats::default(),
    )
}

pub(super) fn walk_with_stats(
    repo: &Repository,
    path: &str,
    commit: Oid,
    blob: Oid,
    lines: (usize, usize),
    cancelled: &dyn Fn() -> bool,
    stats: &mut Stats,
) -> Result<Option<Vec<RawHunk>>, String> {
    if lines.0 > lines.1 {
        return Ok(Some(Vec::new()));
    }
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .clamp(1, MAX_WORKERS);
    let (job_tx, job_rx) = mpsc::channel::<Job>();
    let (result_tx, result_rx) = mpsc::channel::<JobResult>();
    let job_rx = Arc::new(Mutex::new(job_rx));
    let git_dir = repo.path().to_path_buf();
    std::thread::scope(|scope| {
        let mut started = 0;
        let mut pool = Pool {
            jobs: Some(job_tx),
            results: result_rx,
            start: &mut |count: usize| {
                // Workers start on demand: small histories never spawn one.
                while started < count.min(workers) {
                    started += 1;
                    let jobs = job_rx.clone();
                    let results = result_tx.clone();
                    let git_dir = git_dir.clone();
                    scope.spawn(move || {
                        let Ok(repo) = Repository::open(&git_dir) else {
                            return;
                        };
                        loop {
                            let job = match jobs.lock() {
                                Ok(receiver) => receiver.recv(),
                                Err(_) => return,
                            };
                            let Ok(job) = job else {
                                return;
                            };
                            let result = run_job(&repo, &job);
                            if results.send((job.old, job.new, result)).is_err() {
                                return;
                            }
                        }
                    });
                }
                started
            },
        };
        let result = walk_waves(repo, path, commit, blob, lines, cancelled, stats, &mut pool);
        // Closing the job channel ends the workers before the scope joins them.
        pool.jobs = None;
        stats.workers = started as u64;
        result
    })
}

/// Commits processed together; their diffs run on the worker pool at once.
const WAVE: usize = 16;
/// Upper bound for diff worker threads.
const MAX_WORKERS: usize = 4;

struct Pool<'a> {
    jobs: Option<mpsc::Sender<Job>>,
    results: mpsc::Receiver<JobResult>,
    /// Make sure at least n workers run; returns how many do.
    start: &'a mut dyn FnMut(usize) -> usize,
}

/// What a popped suspect needs after its parents were looked up.
struct Step<'r> {
    index: usize,
    pending: Vec<Piece>,
    parents: Vec<git2::Commit<'r>>,
    origins: Vec<Option<(String, Oid)>>,
}

#[allow(clippy::too_many_arguments)]
fn walk_waves(
    repo: &Repository,
    path: &str,
    commit: Oid,
    blob: Oid,
    lines: (usize, usize),
    cancelled: &dyn Fn() -> bool,
    stats: &mut Stats,
    pool: &mut Pool<'_>,
) -> Result<Option<Vec<RawHunk>>, String> {
    let read_error = |e: git2::Error| format!("Cannot walk the file history ({})", e.message());
    let mut walk = Walk::default();
    let mut trees = Trees::default();
    // Full diffs by (old blob, new blob); skipped diffs depend on the pieces
    // and are not kept.
    let mut diffs: DiffMap = HashMap::new();
    let start = repo.find_commit(commit).map_err(read_error)?;
    walk.pass(
        &start,
        path,
        blob,
        vec![Piece {
            final_start: lines.0,
            s_start: lines.0,
            len: lines.1 - lines.0 + 1,
        }],
    );
    loop {
        // 1. Pop a wave and look up every parent's version of the file.
        let mut steps: Vec<Step<'_>> = Vec::new();
        while steps.len() < WAVE {
            let Some((_, _, index)) = walk.queue.pop() else {
                break;
            };
            if cancelled() {
                return Ok(None);
            }
            walk.suspects[index].queued = false;
            let pending = std::mem::take(&mut walk.suspects[index].pending);
            if pending.is_empty() {
                continue;
            }
            stats.commits += 1;
            let (s_commit, s_blob) = (walk.suspects[index].commit, walk.suspects[index].blob);
            let s_path = walk.suspects[index].path.clone();
            let commit = repo.find_commit(s_commit).map_err(read_error)?;
            let parents: Vec<git2::Commit<'_>> = commit.parents().collect();
            if parents.is_empty() {
                walk.blame(index, pending, true);
                continue;
            }
            let mut origins: Vec<Option<(String, Oid)>> = Vec::with_capacity(parents.len());
            for parent in &parents {
                origins.push(match trees.entry(repo, parent.tree_id(), &s_path, stats) {
                    Some((oid, ObjectType::Blob)) => Some((s_path.clone(), oid)),
                    Some(_) => None,
                    None => {
                        stats.renames += 1;
                        renamed_from(repo, parent, &commit, &s_path)?
                    }
                });
            }
            // Same blob in a parent: that parent takes every line.
            let same = origins
                .iter()
                .enumerate()
                .find_map(|(index, origin)| match origin {
                    Some((path, oid)) if *oid == s_blob => Some((index, path.clone())),
                    _ => None,
                });
            if let Some((same, path)) = same {
                walk.pass(&parents[same], &path, s_blob, pending);
                continue;
            }
            steps.push(Step {
                index,
                pending,
                parents,
                origins,
            });
        }
        if steps.is_empty() {
            break;
        }

        // 2. Run the missing diffs, in parallel when there are several.
        let mut jobs: Vec<Job> = Vec::new();
        for step in &steps {
            let new = walk.suspects[step.index].blob;
            for (old, _) in step
                .origins
                .iter()
                .flatten()
                .map(|(path, oid)| (*oid, path))
            {
                let key = (old, new);
                if diffs.contains_key(&key) {
                    continue;
                }
                // Two suspects with the same blob pair share one diff, which
                // may only be skipped if neither needs the changed middle.
                if let Some(job) = jobs.iter_mut().find(|job| (job.old, job.new) == key) {
                    job.wanted.extend_from_slice(&step.pending);
                    continue;
                }
                jobs.push(Job {
                    old,
                    new,
                    wanted: step.pending.clone(),
                });
            }
        }
        let mut wave_diffs: DiffMap = HashMap::new();
        let mut record = |old: Oid,
                          new: Oid,
                          result: Result<(Vec<Region>, bool, usize), String>,
                          stats: &mut Stats|
         -> Result<(), String> {
            let (regions, full, new_count) = result?;
            let value = (Arc::new(regions), new_count);
            if full {
                stats.diffs += 1;
                diffs.insert((old, new), value.clone());
            } else {
                stats.skipped_diffs += 1;
            }
            wave_diffs.insert((old, new), value);
            Ok(())
        };
        if jobs.len() <= 1 || (pool.start)(jobs.len()) == 0 {
            for job in &jobs {
                record(job.old, job.new, run_job(repo, job), stats)?;
            }
        } else {
            let count = jobs.len();
            let sender = pool.jobs.as_ref().ok_or("The diff pool is closed")?;
            for job in jobs {
                sender
                    .send(job)
                    .map_err(|_| "The diff pool stopped".to_string())?;
            }
            for _ in 0..count {
                let (old, new, result) = pool
                    .results
                    .recv()
                    .map_err(|_| "The diff pool stopped".to_string())?;
                record(old, new, result, stats)?;
            }
        }
        if cancelled() {
            return Ok(None);
        }

        // 3. Pass unchanged lines to the parents, in wave order.
        for step in steps {
            let new = walk.suspects[step.index].blob;
            let mut remaining = step.pending;
            let mut diffed: Vec<Oid> = Vec::new();
            for (parent, origin) in step.parents.iter().zip(&step.origins) {
                if remaining.is_empty() {
                    break;
                }
                let Some((path, oid)) = origin else {
                    continue;
                };
                if diffed.contains(oid) {
                    continue;
                }
                diffed.push(*oid);
                let Some((regions, new_count)) = wave_diffs
                    .get(&(*oid, new))
                    .or_else(|| diffs.get(&(*oid, new)))
                    .cloned()
                else {
                    continue;
                };
                let (passed, kept) = split(remaining, &unchanged_runs(&regions, new_count));
                if !passed.is_empty() {
                    walk.pass(parent, path, *oid, passed);
                }
                remaining = kept;
            }
            walk.blame(step.index, remaining, false);
        }
    }
    let mut guilty = std::mem::take(&mut walk.guilty);
    guilty.sort_by_key(|hunk| hunk.start);
    let mut hunks = Vec::with_capacity(guilty.len());
    for hunk in guilty {
        push_merged(&mut hunks, hunk);
    }
    Ok(Some(hunks))
}
