use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    #[serde(default)]
    pub settings: serde_json::Value,
    #[serde(default)]
    pub workspaces: serde_json::Value,
    #[serde(default)]
    pub session: serde_json::Value,
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
pub async fn state_load(app: tauri::AppHandle) -> Result<PersistedState, String> {
    let path = state_path(&app)?;
    crate::blocking::run(move || {
        remove_stale_temp_files(&path);
        load_state(&path)
    })
    .await
}

/// Full flush of the committed state file, once, when the app exits. Every
/// save only fsyncs (see sync_contents); F_FULLFSYNC also empties the drive's
/// write cache, which takes long enough to stall saves while typing.
pub fn flush_on_exit(app: &tauri::AppHandle) {
    if let Ok(path) = state_path(app) {
        if let Ok(file) = fs::File::open(&path) {
            // sync_all is F_FULLFSYNC on macOS and also covers the rename.
            let _ = file.sync_all();
        }
    }
}

/// Plain fsync. std's sync_all and sync_data are both F_FULLFSYNC on Apple
/// platforms, reserved here for flush_on_exit.
fn sync_contents(file: &fs::File) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: fsync on a descriptor the borrowed File keeps open.
        if unsafe { libc::fsync(file.as_raw_fd()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    file.sync_all()
}

/// The pid in a save's temp file name (state.json.<pid>.tmp).
fn temp_file_pid(name: &str) -> Option<u32> {
    name.strip_prefix("state.json.")?.strip_suffix(".tmp")?.parse().ok()
}

fn process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: kill with signal 0 only checks that the process exists.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        // EPERM: it exists but belongs to someone else.
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // SAFETY: the handle is checked and closed; only its exit code is read.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                // Access denied: it exists but belongs to someone else.
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code = 0u32;
            let queried = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            queried == 0 || code == STILL_ACTIVE as u32
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        true
    }
}

/// A save interrupted by a crash leaves its temp file behind. Files of a
/// running instance (this one or another) are in use and stay.
fn remove_stale_temp_files(path: &Path) {
    let Some(dir) = path.parent() else {
        return;
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(temp_file_pid) else {
            continue;
        };
        if pid != std::process::id() && !process_alive(pid) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Runs off the main thread: with unsaved drafts the file reaches a few MB and
/// is rewritten after typing pauses. The renderer chains its saves, so they
/// still land in order.
#[tauri::command]
pub async fn state_save(app: tauri::AppHandle, state: PersistedState) -> Result<(), String> {
    let path = state_path(&app)?;
    crate::blocking::run(move || save_state(&path, &state)).await
}

/// A file that does not decode or parse (a write cut short by a crash) is moved
/// aside as state.json.bak and the defaults load. Invalid UTF-8 takes the same
/// path: an error here would boot the renderer with empty state, and its next
/// save would overwrite the only copy.
fn load_state(path: &Path) -> Result<PersistedState, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(PersistedState::default()),
        Err(e) => return Err(format!("cannot read state: {e}")),
    };
    match serde_json::from_slice::<PersistedState>(&bytes) {
        Ok(state) => Ok(state),
        Err(_) => {
            let backup = path.with_extension("json.bak");
            let _ = fs::rename(path, backup);
            Ok(PersistedState::default())
        }
    }
}

/// The temp file is fsynced before the rename, so a crash leaves the old or the
/// new state, never a truncated file; flush_on_exit adds the full flush that a
/// power loss needs, once. Its name carries the process id: two running
/// instances must not write the same temp file.
fn save_state(path: &Path, state: &PersistedState) -> Result<(), String> {
    let text =
        serde_json::to_string_pretty(state).map_err(|e| format!("cannot serialize state: {e}"))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let written = fs::File::create(&tmp).and_then(|mut file| {
        file.write_all(text.as_bytes())?;
        sync_contents(&file)
    });
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(format!("cannot write state: {e}"));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("cannot commit state: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_state(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-state-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.join("state.json")
    }

    #[test]
    fn saves_and_loads_state_without_leaving_temp_files() {
        let path = temp_state("roundtrip");
        let state = PersistedState {
            settings: serde_json::json!({ "theme": "dusk" }),
            workspaces: serde_json::json!([{ "path": "/tmp/工作区" }]),
            session: serde_json::json!({ "drafts": [] }),
        };
        save_state(&path, &state).unwrap();
        let loaded = load_state(&path).unwrap();
        assert_eq!(loaded.settings["theme"], "dusk");
        assert_eq!(loaded.workspaces[0]["path"], "/tmp/工作区");
        let dir = path.parent().unwrap();
        let names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["state.json".to_string()]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn startup_removes_temp_files_of_dead_processes_only() {
        let path = temp_state("stale");
        let dir = path.parent().unwrap();
        let own = format!("state.json.{}.tmp", std::process::id());
        // Above macOS's and Linux's default pid limits, so never running; on
        // Windows no such process exists either (pids are small multiples of 4).
        let dead = "state.json.999999999.tmp";
        for name in [own.as_str(), dead, "state.json.bak", "state.json.x.tmp"] {
            fs::write(dir.join(name), "{}").unwrap();
        }
        remove_stale_temp_files(&path);
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut expected = vec![own, "state.json.bak".to_string(), "state.json.x.tmp".to_string()];
        expected.sort();
        assert_eq!(names, expected);
        assert_eq!(temp_file_pid("state.json.42.tmp"), Some(42));
        assert_eq!(temp_file_pid("state.json.tmp"), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_state_loads_defaults() {
        let path = temp_state("missing");
        let loaded = load_state(&path).unwrap();
        assert!(loaded.workspaces.is_null());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn truncated_state_is_backed_up_instead_of_failing_the_boot() {
        // A write cut off inside a multi-byte character is invalid UTF-8.
        let path = temp_state("truncated");
        let full = r#"{"workspaces":[{"name":"工作区"}]}"#.as_bytes();
        let cut = &full[..full.len() - 5];
        assert!(std::str::from_utf8(cut).is_err());
        fs::write(&path, cut).unwrap();

        let loaded = load_state(&path).unwrap();
        assert!(loaded.workspaces.is_null());
        assert!(!path.exists());
        assert_eq!(fs::read(path.with_extension("json.bak")).unwrap(), cut);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
