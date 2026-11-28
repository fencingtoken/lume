//! Files and folders the system asks Lume to open: Finder's "Open With",
//! `open -a Lume <path>` and the `lume` command (which calls `open`). macOS
//! delivers them through `application:openURLs:`, surfaced by Tauri as
//! `RunEvent::Opened`.
//!
//! Each path counts as a deliberate user choice, like a Finder drop on the
//! window: it is granted through `clipboard::grant_opened` (so
//! `os_drop_describe` and `fs_grant_read_dir` accept it) and the renderer
//! routes it with the same rules as a drop on the preview area.
//!
//! A cold launch delivers the request before the renderer has restored its
//! session, so requests queue until the renderer calls `open_requests_ready`,
//! which returns the queue. After that each request is emitted as
//! `lume://open-request` and the window is brought to the front. A page load
//! (reload) makes the renderer "not ready" again, so nothing is emitted into a
//! page that is not listening yet.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::Serialize;
use tauri::{Emitter, Manager};

/// Event carrying an `OpenRequest` to a ready renderer.
pub(crate) const EVENT: &str = "lume://open-request";
/// Upper bound on queued paths (a Finder selection of thousands of files is
/// truncated rather than held in memory unbounded).
const QUEUE_LIMIT: usize = 512;

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    /// Absolute, resolved paths (canonical parent folder), in request order.
    pub paths: Vec<String>,
}

/// Requests waiting for the renderer.
#[derive(Default)]
pub(crate) struct OpenQueue {
    ready: bool,
    pending: Vec<PathBuf>,
}

impl OpenQueue {
    /// Deliver `paths` now (Some) when the renderer is ready, else queue them
    /// (None). Queued paths keep their first position; repeats are skipped.
    pub(crate) fn push(&mut self, paths: Vec<PathBuf>) -> Option<Vec<PathBuf>> {
        if self.ready {
            return Some(paths);
        }
        for path in paths {
            if self.pending.len() >= QUEUE_LIMIT {
                break;
            }
            if !self.pending.contains(&path) {
                self.pending.push(path);
            }
        }
        None
    }

    /// The renderer is listening: hand over the queue and deliver directly from now on.
    pub(crate) fn take_ready(&mut self) -> Vec<PathBuf> {
        self.ready = true;
        std::mem::take(&mut self.pending)
    }

    /// The page is (re)loading: queue again until it reports ready.
    pub(crate) fn reset(&mut self) {
        self.ready = false;
    }
}

fn queue() -> MutexGuard<'static, OpenQueue> {
    // A static, not managed state: on a cold launch the Opened event can
    // arrive before `setup` has run.
    static QUEUE: OnceLock<Mutex<OpenQueue>> = OnceLock::new();
    QUEUE
        .get_or_init(|| Mutex::new(OpenQueue::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn to_request(paths: &[PathBuf]) -> OpenRequest {
    OpenRequest { paths: paths.iter().map(|path| path.to_string_lossy().to_string()).collect() }
}

/// Local paths of `file://` URLs; other schemes are ignored.
pub(crate) fn file_paths(urls: &[tauri::Url]) -> Vec<PathBuf> {
    urls.iter()
        .filter(|url| url.scheme() == "file")
        .filter_map(|url| url.to_file_path().ok())
        .collect()
}

/// Grant the paths and queue or deliver them. Returns the paths to emit now.
pub(crate) fn accept(paths: &[PathBuf]) -> Option<Vec<PathBuf>> {
    let granted = crate::files::clipboard::grant_opened(paths);
    if granted.is_empty() {
        return None;
    }
    queue().push(granted)
}

fn bring_to_front(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// `RunEvent::Opened`: cold launch (queued) or running app (emitted now).
pub(crate) fn handle_opened(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    let paths = file_paths(urls);
    if paths.is_empty() {
        return;
    }
    if let Some(now) = accept(&paths) {
        let _ = app.emit(EVENT, to_request(&now));
    }
    bring_to_front(app);
}

/// Page load started: the new page must report ready before it gets events.
pub(crate) fn page_loading() {
    queue().reset();
}

/// The renderer has restored its session and listens for `lume://open-request`;
/// returns the requests that arrived before (usually the cold-launch ones).
#[tauri::command]
pub fn open_requests_ready() -> OpenRequest {
    to_request(&queue().take_ready())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-open-request-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        dunce::canonicalize(&dir).unwrap()
    }

    #[test]
    fn queues_until_ready_then_delivers_directly() {
        let mut queue = OpenQueue::default();
        let a = PathBuf::from("/a.md");
        let b = PathBuf::from("/b");
        assert_eq!(queue.push(vec![a.clone()]), None);
        assert_eq!(queue.push(vec![b.clone(), a.clone()]), None);
        assert_eq!(queue.take_ready(), vec![a.clone(), b.clone()]);
        assert_eq!(queue.push(vec![b.clone()]), Some(vec![b.clone()]));
        assert!(queue.take_ready().is_empty());
        // A reload queues again until the new page is ready.
        queue.reset();
        assert_eq!(queue.push(vec![a.clone()]), None);
        assert_eq!(queue.take_ready(), vec![a]);
    }

    #[test]
    fn queue_is_bounded() {
        let mut queue = OpenQueue::default();
        let many: Vec<PathBuf> = (0..QUEUE_LIMIT + 10).map(|i| PathBuf::from(format!("/f{i}"))).collect();
        assert_eq!(queue.push(many), None);
        assert_eq!(queue.take_ready().len(), QUEUE_LIMIT);
    }

    #[test]
    fn only_file_urls_become_paths() {
        // A file URL names a drive on Windows.
        let (url, path) = if cfg!(windows) {
            ("file:///C:/open%20with/a.md", "C:\\open with\\a.md")
        } else {
            ("file:///tmp/open%20with/a.md", "/tmp/open with/a.md")
        };
        let urls = [
            tauri::Url::parse(url).unwrap(),
            tauri::Url::parse("https://example.com/a.md").unwrap(),
            tauri::Url::parse("lume://localhost/x").unwrap(),
        ];
        assert_eq!(file_paths(&urls), vec![PathBuf::from(path)]);
    }

    #[test]
    fn opened_paths_are_granted_like_a_drop() {
        let dir = temp("grant");
        fs::write(dir.join("note.md"), "n").unwrap();
        fs::create_dir_all(dir.join("folder")).unwrap();
        fs::write(dir.join("other.md"), "o").unwrap();
        let missing = dir.join("missing.md");
        let granted = crate::files::clipboard::grant_opened(&[
            dir.join("note.md"),
            dir.join("folder"),
            missing.clone(),
            dir.join("note.md"),
        ]);
        assert_eq!(granted, vec![dir.join("note.md"), dir.join("folder")]);
        assert!(crate::files::clipboard::is_drop_granted(&dir.join("note.md")));
        assert!(crate::files::clipboard::is_drop_granted(&dir.join("folder")));
        assert!(!crate::files::clipboard::is_drop_granted(&dir.join("other.md")));
        assert!(!crate::files::clipboard::is_drop_granted(&missing));
    }

    #[test]
    fn relative_and_missing_paths_are_not_queued() {
        assert_eq!(accept(&[PathBuf::from("relative.md")]), None);
        assert_eq!(accept(&[Path::new("/nonexistent-lume-open/x.md").to_path_buf()]), None);
    }
}
