//! Files and folders the system asks Lume to open: Finder's "Open With",
//! `open -a Lume <path>` and the `lume` command (which calls `open`). macOS
//! delivers them through `application:openURLs:`, surfaced by Tauri as
//! `RunEvent::Opened`; Windows delivers them as command-line paths (Explorer
//! association, `lume <path>`) and, for a running app, through the
//! single-instance plugin which hands the second process's arguments over.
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

use std::path::{Path, PathBuf};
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

/// Paths in a launch command line: relative arguments resolve against `cwd`,
/// `--` ends options, unknown `-…` options are skipped (the `lume` CLI already
/// validated them; Explorer passes bare paths) and `-` alone is a path.
///
/// Nothing is read from disk here: existence and canonicalization happen in
/// `accept` (`grant_opened`), so a missing path is simply not granted.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn paths_from_args(args: &[String], cwd: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut after_separator = false;
    for arg in args {
        if !after_separator && arg == "--" {
            after_separator = true;
            continue;
        }
        if arg.is_empty() {
            continue;
        }
        if !after_separator && arg.len() > 1 && arg.starts_with('-') {
            continue;
        }
        let path = Path::new(arg);
        out.push(if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) });
    }
    out
}

/// Deliver one request: queued before the renderer is listening, emitted after.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn deliver(app: &tauri::AppHandle, paths: &[PathBuf]) {
    if paths.is_empty() {
        return;
    }
    if let Some(now) = accept(paths) {
        let _ = app.emit(EVENT, to_request(&now));
    }
    bring_to_front(app);
}

/// Windows cold launch (`lume <path>`, Explorer double-click): the paths are
/// command-line arguments. No-op on macOS, which keeps using `RunEvent::Opened`.
pub(crate) fn handle_launch_args(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let cwd = std::env::current_dir().unwrap_or_default();
        let args: Vec<String> = std::env::args_os()
            .skip(1)
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        deliver(app, &paths_from_args(&args, &cwd));
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

/// Windows second launch: the running instance receives the other process's
/// arguments (executable first) and its working directory to resolve them.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn handle_second_instance(app: &tauri::AppHandle, argv: &[String], cwd: &str) {
    let args: Vec<String> = argv.iter().skip(1).cloned().collect();
    deliver(app, &paths_from_args(&args, Path::new(cwd)));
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
    fn launch_arguments_resolve_relative_and_absolute_paths() {
        let cwd = Path::new("/Users/demo/project");
        assert_eq!(
            paths_from_args(&["notes.md".into(), "docs/a b.md".into()], cwd),
            vec![cwd.join("notes.md"), cwd.join("docs/a b.md")]
        );
        // Absolute arguments are kept as they are, spaces and all.
        #[cfg(unix)]
        assert_eq!(
            paths_from_args(&["/Users/demo/My Notes/x.md".into()], cwd),
            vec![PathBuf::from("/Users/demo/My Notes/x.md")]
        );
        #[cfg(windows)]
        assert_eq!(
            paths_from_args(&["C:\\Users\\demo\\a.md".into(), "D:\\b.md".into()], cwd),
            vec![PathBuf::from("C:\\Users\\demo\\a.md"), PathBuf::from("D:\\b.md")]
        );
    }

    #[test]
    fn launch_arguments_honor_the_separator_and_skip_options() {
        let cwd = Path::new("/w");
        assert_eq!(
            paths_from_args(&["--flag".into(), "a.md".into(), "--".into(), "-b.md".into(), "-".into()], cwd),
            vec![cwd.join("a.md"), cwd.join("-b.md"), cwd.join("-")]
        );
        // Nothing after the separator is read as an option.
        assert_eq!(paths_from_args(&["--".into(), "--weird".into()], cwd), vec![cwd.join("--weird")]);
        assert!(paths_from_args(&["--only-options".into()], cwd).is_empty());
    }

    #[test]
    fn launch_arguments_keep_several_files_and_quotes_in_names() {
        let cwd = Path::new("/w");
        // A shell strips the quotes before the process starts; the argument
        // still contains the spaces, and quotes inside a name on macOS survive.
        let parsed = paths_from_args(
            &["a b.md".into(), "it's \"quoted\".txt".into(), "two/three.md".into()],
            cwd,
        );
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0], cwd.join("a b.md"));
        assert_eq!(parsed[1], cwd.join("it's \"quoted\".txt"));
        assert_eq!(parsed[2], cwd.join("two/three.md"));
    }

    #[cfg(windows)]
    #[test]
    fn launch_arguments_keep_windows_drive_paths() {
        let parsed = paths_from_args(&["C:\\Users\\demo\\a.md".into()], Path::new("C:\\Users\\demo"));
        assert_eq!(parsed, vec![PathBuf::from("C:\\Users\\demo\\a.md")]);
    }

    #[test]
    fn relative_and_missing_paths_are_not_queued() {
        assert_eq!(accept(&[PathBuf::from("relative.md")]), None);
        assert_eq!(accept(&[Path::new("/nonexistent-lume-open/x.md").to_path_buf()]), None);
    }
}
