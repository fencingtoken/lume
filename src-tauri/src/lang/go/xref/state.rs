//! The long-lived checker service: one session per workspace (a small LRU),
//! each a Mutex around the engine, the workspace index and the overlay.
//!
//! Requests carry a per-window, per-command sequence: a newer request makes
//! older ones stale, and stale work stops at the next checkpoint (before
//! the session lock, between files of a scan, before returning) and
//! answers the empty value. Watcher events never wait for a running query:
//! they queue paths that the next request applies first.

use super::engine::Engine;
use super::index::WorkspaceIndex;
use super::locate::{byte_offset, Texts};
use super::queries::Query;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// Open workspaces kept warm.
const MAX_WORKSPACES: usize = 3;
/// Loaded packages per workspace before cold ones are dropped.
pub const MAX_PACKAGES: usize = 1200;
/// Recently touched package dirs that eviction keeps.
const RECENT_DIRS: usize = 300;
/// A watcher batch this long was capped: some paths are unknown.
const CAPPED_BATCH: usize = 199;

pub type EngineFactory = Arc<dyn Fn(&Path) -> Box<dyn Engine> + Send + Sync>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Cancellation token of one request.
pub struct Ticket {
    counter: Arc<AtomicU64>,
    mine: u64,
}

impl Ticket {
    pub fn detached() -> Ticket {
        Ticket {
            counter: Arc::new(AtomicU64::new(0)),
            mine: 0,
        }
    }
    pub fn stale(&self) -> bool {
        self.counter.load(Ordering::SeqCst) != self.mine
    }
}

/// One xref request as the commands receive it.
pub struct Request {
    pub workspace: String,
    pub path: String,
    /// Unsaved editor buffer of path; None reads the disk.
    pub text: Option<String>,
    /// UTF-16 offset into the text.
    pub offset: u32,
}

struct Work {
    engine: Box<dyn Engine>,
    index: WorkspaceIndex,
    overlay: Option<PathBuf>,
    recent: VecDeque<PathBuf>,
}

pub struct Session {
    root: PathBuf,
    canonical: PathBuf,
    pending: Mutex<Vec<PathBuf>>,
    work: Mutex<Work>,
}

struct Inner {
    factory: EngineFactory,
    sessions: Mutex<Vec<Arc<Session>>>,
    seqs: Mutex<HashMap<(String, &'static str), Arc<AtomicU64>>>,
}

#[derive(Clone)]
pub struct XrefState {
    inner: Arc<Inner>,
}

impl XrefState {
    pub fn new(factory: EngineFactory) -> XrefState {
        XrefState {
            inner: Arc::new(Inner {
                factory,
                sessions: Mutex::new(Vec::new()),
                seqs: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Start a request of kind for one client (window label).
    pub fn ticket(&self, client: &str, kind: &'static str) -> Ticket {
        let counter = lock(&self.inner.seqs)
            .entry((client.to_string(), kind))
            .or_default()
            .clone();
        let mine = counter.fetch_add(1, Ordering::SeqCst) + 1;
        Ticket { counter, mine }
    }

    fn session(&self, root: &Path) -> Arc<Session> {
        let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut sessions = lock(&self.inner.sessions);
        if let Some(i) = sessions.iter().position(|s| s.canonical == canonical) {
            let s = sessions.remove(i);
            sessions.insert(0, s.clone());
            return s;
        }
        let session = Arc::new(Session {
            root: root.to_path_buf(),
            canonical,
            pending: Mutex::new(Vec::new()),
            work: Mutex::new(Work {
                engine: (self.inner.factory)(root),
                index: WorkspaceIndex::new(root),
                overlay: None,
                recent: VecDeque::new(),
            }),
        });
        sessions.insert(0, session.clone());
        sessions.truncate(MAX_WORKSPACES);
        session
    }

    /// Drop a closed workspace's session (and its memory).
    pub fn close(&self, workspace: &str) {
        let root = Path::new(workspace.trim());
        let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        lock(&self.inner.sessions).retain(|s| s.canonical != canonical && s.root != root);
    }

    pub fn session_count(&self) -> usize {
        lock(&self.inner.sessions).len()
    }

    /// Watcher batch: workspace root plus workspace-relative paths.
    pub fn on_fs_change(&self, workspace: &str, paths: &[String]) {
        let root = Path::new(workspace);
        let sessions = lock(&self.inner.sessions).clone();
        for s in sessions {
            if s.canonical != root && s.root != root {
                continue;
            }
            let mut pending = lock(&s.pending);
            if paths.len() >= CAPPED_BATCH {
                pending.push(s.root.clone());
                continue;
            }
            for rel in paths {
                if rel == ".git" || rel.starts_with(".git/") {
                    continue;
                }
                pending.push(s.root.join(rel));
            }
        }
    }

    /// Run one query on the workspace's session. Stale requests and
    /// resolution misses answer empty.
    pub fn run<T>(
        &self,
        request: Request,
        ticket: &Ticket,
        empty: T,
        query: impl FnOnce(&mut Query, &Path, u32) -> T,
    ) -> Result<T, String> {
        let workspace = request.workspace.trim();
        if workspace.is_empty() || request.path.trim().is_empty() {
            return Err("A workspace and a file path are required".into());
        }
        let root = PathBuf::from(workspace);
        let mut file = PathBuf::from(request.path.trim());
        if file.is_relative() {
            file = root.join(file);
        }
        let disk = request.text.is_none();
        let text = match request.text {
            Some(text) => text,
            None => std::fs::read(&file)
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .map_err(|e| format!("Could not read {}: {e}", file.display()))?,
        };
        let offset = byte_offset(&text, request.offset);
        if ticket.stale() {
            return Ok(empty);
        }
        let session = self.session(&root);
        let mut work = lock(&session.work);
        if ticket.stale() {
            return Ok(empty);
        }
        let changed = std::mem::take(&mut *lock(&session.pending));
        work.apply_changes(&session.root, changed);
        work.set_overlay(&file, if disk { None } else { Some(text.clone()) });
        let mut texts = Texts::new(Some((file.clone(), text)));
        let mut touched = Vec::new();
        if let Some(dir) = file.parent() {
            touched.push(dir.to_path_buf());
        }
        let Work { engine, index, .. } = &mut *work;
        let mut q = Query {
            engine: engine.as_mut(),
            index,
            texts: &mut texts,
            ticket,
            touched: &mut touched,
        };
        let result = query(&mut q, &file, offset);
        work.remember(touched);
        if ticket.stale() {
            return Ok(empty);
        }
        Ok(result)
    }
}

impl Work {
    fn apply_changes(&mut self, root: &Path, changed: Vec<PathBuf>) {
        let mut seen = HashSet::new();
        for path in changed {
            if !seen.insert(path.clone()) {
                continue;
            }
            if path == root {
                self.engine.clear();
                self.index = WorkspaceIndex::new(root);
                self.overlay = None;
                return;
            }
            self.engine.invalidate(&path);
            self.index.touch(&path);
        }
    }

    fn set_overlay(&mut self, file: &Path, text: Option<String>) {
        if let Some(previous) = self.overlay.take() {
            if previous != file {
                self.engine.set_overlay(&previous, None);
            }
        }
        if text.is_some() {
            self.overlay = Some(file.to_path_buf());
        }
        self.engine.set_overlay(file, text);
    }

    /// Package LRU: keep recently touched dirs, drop the coldest loaded
    /// packages past the limit.
    fn remember(&mut self, touched: Vec<PathBuf>) {
        for dir in touched {
            self.recent.retain(|d| d != &dir);
            self.recent.push_front(dir);
        }
        self.recent.truncate(RECENT_DIRS);
        let loaded = self.engine.loaded_packages();
        if loaded.len() <= MAX_PACKAGES {
            return;
        }
        let keep: HashSet<&PathBuf> = self.recent.iter().collect();
        let mut excess = loaded.len() - MAX_PACKAGES;
        let cold: Vec<PathBuf> = loaded
            .iter()
            .filter(|d| !keep.contains(d))
            .cloned()
            .collect();
        for dir in cold {
            if excess == 0 {
                break;
            }
            self.engine.invalidate(&dir);
            excess -= 1;
        }
    }
}
