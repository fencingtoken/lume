//! In-app update: thin commands over tauri-plugin-updater.
//!
//! The renderer never gets the plugin's own commands (no updater:* permission
//! in capabilities/default.json). These commands split the flow the way the
//! status bar presents it: check only reads latest.json; nothing is downloaded
//! until the user asks; a download can be cancelled (the task is aborted, so
//! the transfer really stops); install and restart are separate steps.
//!
//! Errors are strings with a tag the renderer maps to a message:
//! NETWORK, SIGNATURE, NOT_WRITABLE, CANCELLED, STALE, UPDATE.

use serde::Serialize;
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

/// The update found by the last check, and its verified bytes once downloaded.
#[derive(Default)]
pub(crate) struct UpdateState {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
    download: Option<tauri::async_runtime::JoinHandle<()>>,
    /// Bumped by every check, download and cancel, so a superseded download
    /// cannot store its bytes over the current state.
    generation: u64,
}

/// What check reports when a newer version is published.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    /// pub_date from latest.json (RFC 3339), when present.
    pub date: Option<String>,
    /// notes from latest.json (Markdown), when present.
    pub notes: Option<String>,
}

/// Download progress, sent through the command's channel.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

/// Whether the running copy can replace itself.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateLocation {
    pub writable: bool,
    /// "dmg", "translocated" or "readOnly" when not writable.
    pub reason: Option<String>,
}

fn lock(state: &UpdateState) -> std::sync::MutexGuard<'_, Inner> {
    state.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Tag an updater error for the renderer (see the module docs).
pub(crate) fn error_tag(error: &UpdaterError) -> &'static str {
    match error {
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) | UpdaterError::ReleaseNotFound => "NETWORK",
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => "SIGNATURE",
        UpdaterError::TempDirNotOnSameMountPoint => "NOT_WRITABLE",
        UpdaterError::Io(io) if io_not_writable(io) => "NOT_WRITABLE",
        _ => "UPDATE",
    }
}

/// EACCES/EPERM, or EROFS (30 on macOS and Linux): the bundle cannot be replaced.
fn io_not_writable(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied || error.raw_os_error() == Some(30)
}

fn tagged(error: UpdaterError) -> String {
    format!("{}: {error}", error_tag(&error))
}

/// Why an app at this path cannot update itself, if it cannot.
/// Gatekeeper runs a quarantined app that was never moved from its download
/// folder from a read-only random path under AppTranslocation; a mounted DMG
/// is read-only under /Volumes.
pub(crate) fn location_problem(bundle: &str, read_only: bool) -> Option<&'static str> {
    if bundle.contains("/AppTranslocation/") {
        Some("translocated")
    } else if read_only && bundle.starts_with("/Volumes/") {
        Some("dmg")
    } else if read_only {
        Some("readOnly")
    } else {
        None
    }
}

/// Throttle for progress messages: one per whole percent, or per 256 KiB when
/// the size is unknown.
pub(crate) fn progress_step(previous: u64, downloaded: u64, total: Option<u64>) -> bool {
    match total {
        Some(total) if total > 0 => previous * 100 / total != downloaded * 100 / total || downloaded >= total,
        _ => previous / (256 * 1024) != downloaded / (256 * 1024),
    }
}

#[tauri::command]
pub(crate) async fn update_check(
    app: AppHandle,
    state: State<'_, UpdateState>,
) -> Result<Option<UpdateInfo>, String> {
    let updater = app.updater().map_err(tagged)?;
    let found = updater.check().await.map_err(tagged)?;
    let info = found.as_ref().map(|update| UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        date: update
            .raw_json
            .get("pub_date")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        notes: update.body.clone(),
    });
    let mut inner = lock(&state);
    // A check while a download runs keeps that download (the renderer does not
    // check then, but a stale timer must not orphan it).
    if inner.download.is_none() {
        inner.generation += 1;
        inner.bytes = None;
        inner.update = found;
    }
    Ok(info)
}

#[tauri::command]
pub(crate) async fn update_download(
    state: State<'_, UpdateState>,
    version: String,
    on_progress: Channel<DownloadProgress>,
) -> Result<(), String> {
    let (update, generation) = {
        let mut inner = lock(&state);
        let Some(update) = inner.update.clone().filter(|update| update.version == version) else {
            return Err(format!("STALE: no pending update {version}"));
        };
        if let Some(previous) = inner.download.take() {
            previous.abort();
        }
        inner.generation += 1;
        inner.bytes = None;
        (update, inner.generation)
    };
    let (done_tx, done_rx) = std::sync::mpsc::channel::<Result<Vec<u8>, UpdaterError>>();
    let task = tauri::async_runtime::spawn(async move {
        let mut downloaded = 0u64;
        let mut reported = 0u64;
        let result = update
            .download(
                |chunk, total| {
                    let next = downloaded + chunk as u64;
                    if progress_step(reported, next, total) {
                        reported = next;
                        let _ = on_progress.send(DownloadProgress { downloaded: next, total });
                    }
                    downloaded = next;
                },
                || {},
            )
            .await;
        let _ = done_tx.send(result);
    });
    lock(&state).download = Some(task);
    // Waiting on a std channel would block this async command's thread; poll
    // the task's completion from a blocking worker instead.
    let outcome = tauri::async_runtime::spawn_blocking(move || done_rx.recv())
        .await
        .map_err(|error| format!("UPDATE: {error}"))?;
    let mut inner = lock(&state);
    if inner.generation != generation {
        return Err("CANCELLED".into());
    }
    inner.download = None;
    match outcome {
        // The sender is dropped without a value when the task was aborted.
        Err(_) => Err("CANCELLED".into()),
        Ok(Err(error)) => Err(tagged(error)),
        Ok(Ok(bytes)) => {
            inner.bytes = Some(bytes);
            Ok(())
        }
    }
}

#[tauri::command]
pub(crate) fn update_cancel(state: State<'_, UpdateState>) {
    let mut inner = lock(&state);
    if let Some(task) = inner.download.take() {
        task.abort();
    }
    inner.generation += 1;
    inner.bytes = None;
}

/// Install the downloaded, verified package. macOS swaps the bundle in place
/// (a restart then runs the new version); Windows starts the NSIS installer
/// and exits, so the renderer calls this only after its unsaved-changes check.
#[tauri::command]
pub(crate) async fn update_install(state: State<'_, UpdateState>) -> Result<(), String> {
    let (update, bytes) = {
        let mut inner = lock(&state);
        match (inner.update.clone(), inner.bytes.take()) {
            (Some(update), Some(bytes)) => (update, bytes),
            _ => return Err("STALE: nothing downloaded".into()),
        }
    };
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|error| format!("UPDATE: {error}"))?
        .map_err(tagged)
}

/// Restart through the event loop, so RunEvent::Exit still flushes state.
#[tauri::command]
pub(crate) fn update_restart(app: AppHandle) {
    app.request_restart();
}

#[tauri::command]
pub(crate) fn update_location() -> UpdateLocation {
    let problem = current_bundle().and_then(|bundle| {
        let read_only = is_read_only(&bundle);
        location_problem(&bundle.to_string_lossy(), read_only)
    });
    UpdateLocation {
        writable: problem.is_none(),
        reason: problem.map(str::to_string),
    }
}

/// The .app bundle around the running executable (macOS only).
fn current_bundle() -> Option<std::path::PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    exe.ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"))
        .map(std::path::Path::to_path_buf)
}

#[cfg(unix)]
fn is_read_only(path: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
        return false;
    }
    stat.f_flag & libc::ST_RDONLY != 0
}

#[cfg(not(unix))]
fn is_read_only(_path: &std::path::Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_map_to_the_tags_the_renderer_explains() {
        assert_eq!(error_tag(&UpdaterError::Network("status 404".into())), "NETWORK");
        assert_eq!(error_tag(&UpdaterError::SignatureUtf8("x".into())), "SIGNATURE");
        assert_eq!(error_tag(&UpdaterError::MissingSignedVersion), "SIGNATURE");
        assert_eq!(error_tag(&UpdaterError::TempDirNotOnSameMountPoint), "NOT_WRITABLE");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert_eq!(error_tag(&UpdaterError::Io(denied)), "NOT_WRITABLE");
        let read_only = std::io::Error::from_raw_os_error(30);
        assert_eq!(error_tag(&UpdaterError::Io(read_only)), "NOT_WRITABLE");
        let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert_eq!(error_tag(&UpdaterError::Io(missing)), "UPDATE");
        assert!(tagged(UpdaterError::Network("down".into())).starts_with("NETWORK: "));
    }

    #[test]
    fn location_problems() {
        assert_eq!(location_problem("/Applications/Lume.app", false), None);
        assert_eq!(location_problem("/Volumes/Lume/Lume.app", true), Some("dmg"));
        assert_eq!(
            location_problem("/private/var/folders/x/T/AppTranslocation/ABC/d/Lume.app", true),
            Some("translocated")
        );
        assert_eq!(location_problem("/Users/me/Apps/Lume.app", true), Some("readOnly"));
        // A writable external disk is fine.
        assert_eq!(location_problem("/Volumes/Work/Lume.app", false), None);
    }

    #[test]
    fn progress_is_throttled_to_whole_percents() {
        assert!(!progress_step(0, 5, Some(1000)));
        assert!(progress_step(0, 10, Some(1000)));
        assert!(!progress_step(10, 19, Some(1000)));
        assert!(progress_step(990, 1000, Some(1000)));
        assert!(!progress_step(0, 1000, None));
        assert!(progress_step(0, 256 * 1024, None));
    }
}
