use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

/// Reader-thread output event. The payload is base64 so partially decoded
/// UTF-8 sequences (and other non-UTF8 bytes) reach xterm.js byte-for-byte.
pub const OUTPUT_EVENT: &str = "lume://terminal-output";
/// Reader-thread exit event, emitted when the shell process goes away.
pub const EXIT_EVENT: &str = "lume://terminal-exit";

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// Managed state: one live PTY session per terminal created by the renderer.
/// Sessions remove themselves when their reader thread sees EOF, and are
/// killed on drop (explicit close or app shutdown).
#[derive(Default)]
pub struct TerminalState(Mutex<HashMap<String, Session>>);

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for Session {
    fn drop(&mut self) {
        // Best effort: the shell may already be gone.
        let _ = self.killer.kill();
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TerminalOutput {
    id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TerminalExit {
    id: String,
    code: i32,
}

/// Everything needed to own a live PTY. Kept separate from the managed
/// Session so the reader thread can take the read half while the command
/// keeps the master for resizing and the writer for input.
struct PtyProcess {
    master: Box<dyn MasterPty + Send>,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

fn clamp_dimension(value: u16, fallback: u16) -> u16 {
    if value < 2 {
        fallback
    } else {
        value.min(500)
    }
}

/// $SHELL, then the usual macOS shells, then /bin/sh. On Windows the system
/// command processor is the only sensible default.
fn resolve_shell() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(comspec) = std::env::var_os("COMSPEC") {
            let path = PathBuf::from(comspec);
            if path.is_file() {
                return path;
            }
        }
        return PathBuf::from("cmd.exe");
    }
    #[cfg(not(windows))]
    {
        let candidates = [
            std::env::var_os("SHELL").map(PathBuf::from),
            Some(PathBuf::from("/bin/zsh")),
            Some(PathBuf::from("/bin/bash")),
            Some(PathBuf::from("/bin/sh")),
        ];
        for candidate in candidates.into_iter().flatten() {
            if candidate.is_file() {
                return candidate;
            }
        }
        PathBuf::from("/bin/sh")
    }
}

/// Never spawn in a path that does not exist: fall back to the user's home,
/// then to the process working directory.
fn resolve_cwd(requested: Option<&str>) -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);

    if let Some(raw) = requested {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_dir() {
                return std::fs::canonicalize(&path).unwrap_or(path);
            }
        }
    }

    if let Some(home) = home {
        if home.is_dir() {
            return home;
        }
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
}

fn next_session_id() -> String {
    let sequence = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
    format!("terminal-{}-{sequence}", std::process::id())
}

fn spawn_pty(
    shell: &Path,
    args: &[&str],
    cwd: &Path,
    cols: u16,
    rows: u16,
) -> Result<PtyProcess, String> {
    let size = PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = native_pty_system()
        .openpty(size)
        .map_err(|error| format!("Could not open a pseudo terminal: {error}"))?;

    let mut command = CommandBuilder::new(shell);
    for arg in args {
        command.arg(*arg);
    }
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    // Finder launches the app without a locale; without UTF-8 LC_CTYPE the
    // shell escapes Chinese input bytes as \u00XX in the terminal.
    #[cfg(not(windows))]
    {
        command.env("LC_CTYPE", "UTF-8");
        if std::env::var_os("LANG").is_none() {
            command.env("LANG", "en_US.UTF-8");
        }
    }

    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("Could not start {}: {error}", shell.display()))?;
    // Dropping the slave ensures EOF is delivered when the shell exits.
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| format!("Could not read from the terminal: {error}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| format!("Could not write to the terminal: {error}"))?;

    Ok(PtyProcess {
        master: pair.master,
        reader,
        writer,
        child,
    })
}

fn spawn_reader(
    app: AppHandle,
    id: String,
    mut reader: Box<dyn Read + Send>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
) -> Result<(), String> {
    std::thread::Builder::new()
        .name(format!("lume-terminal-{id}"))
        .spawn(move || {
            // Fixed, bounded read buffer: output is forwarded as soon as it
            // arrives, never accumulated on the Rust side.
            let mut buffer = [0u8; 8 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        let payload = TerminalOutput {
                            id: id.clone(),
                            data: BASE64.encode(&buffer[..count]),
                        };
                        // A closing window is not an error: keep draining so the
                        // shell can still exit cleanly.
                        let _ = app.emit(OUTPUT_EVENT, payload);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    // EIO/other read errors are the normal EOF signal on some
                    // platforms once the slave side is closed.
                    Err(_) => break,
                }
            }

            let code = child
                .lock()
                .ok()
                .and_then(|mut child| child.wait().ok())
                .map(|status| status.exit_code().min(i32::MAX as u32) as i32)
                .unwrap_or(-1);

            let _ = app.emit(
                EXIT_EVENT,
                TerminalExit {
                    id: id.clone(),
                    code,
                },
            );

            if let Some(state) = app.try_state::<TerminalState>() {
                if let Ok(mut sessions) = state.0.lock() {
                    sessions.remove(&id);
                }
            }
        })
        .map_err(|error| format!("Could not start the terminal reader: {error}"))?;
    Ok(())
}

#[tauri::command]
pub fn terminal_create(
    app: AppHandle,
    state: State<'_, TerminalState>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let cols = clamp_dimension(cols, 80);
    let rows = clamp_dimension(rows, 24);
    let shell = resolve_shell();
    let working_dir = resolve_cwd(cwd.as_deref());

    let process = spawn_pty(&shell, &[], &working_dir, cols, rows)?;
    let PtyProcess {
        master,
        reader,
        writer,
        child,
    } = process;

    let id = next_session_id();
    let info = TerminalInfo {
        id: id.clone(),
        shell: shell.to_string_lossy().into_owned(),
        cwd: working_dir.to_string_lossy().into_owned(),
        cols,
        rows,
    };

    let killer = child.clone_killer();
    {
        let mut sessions = state
            .0
            .lock()
            .map_err(|_| "Terminal state is unavailable".to_string())?;
        sessions.insert(
            id.clone(),
            Session {
                master,
                writer,
                killer,
            },
        );
    }

    let shared_child = Arc::new(Mutex::new(child));
    if let Err(error) = spawn_reader(app, id.clone(), reader, shared_child) {
        if let Ok(mut sessions) = state.0.lock() {
            sessions.remove(&id);
        }
        return Err(error);
    }

    Ok(info)
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, TerminalState>,
    id: String,
    data: String,
) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }

    let mut sessions = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?;
    let session = sessions
        .get_mut(&id)
        .ok_or_else(|| "The terminal session has ended".to_string())?;

    session
        .writer
        .write_all(data.as_bytes())
        .and_then(|_| session.writer.flush())
        .map_err(|error| format!("Could not write to the terminal: {error}"))
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, TerminalState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let size = PtySize {
        rows: clamp_dimension(rows, 24),
        cols: clamp_dimension(cols, 80),
        pixel_width: 0,
        pixel_height: 0,
    };

    let mut sessions = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?;
    let session = sessions
        .get_mut(&id)
        .ok_or_else(|| "The terminal session has ended".to_string())?;
    session
        .master
        .resize(size)
        .map_err(|error| format!("Could not resize the terminal: {error}"))
}

#[tauri::command]
pub fn terminal_close(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let session = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?
        .remove(&id);
    // Dropping the session kills the shell and closes the PTY master.
    drop(session);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn pty_streams_output_and_reports_exit() {
        let cwd = std::env::temp_dir();
        let started = Instant::now();
        let mut process = spawn_pty(Path::new("/bin/sh"), &["-c", "printf lume"], &cwd, 80, 24)
            .expect("spawn a shell through the PTY helper");

        let mut output = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            match process.reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => output.extend_from_slice(&buffer[..count]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "the PTY reader did not reach EOF"
            );
        }

        let text = String::from_utf8_lossy(&output);
        assert!(
            text.contains("lume"),
            "expected PTY output to contain lume, got {text:?}"
        );

        let status = process.child.wait().expect("wait for the shell");
        assert_eq!(status.exit_code(), 0, "shell exited with {status}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    fn drain_output(reader: &mut dyn Read) -> Vec<u8> {
        let started = Instant::now();
        let mut output = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => output.extend_from_slice(&buffer[..count]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "a PTY session did not reach EOF"
            );
        }
        output
    }

    fn send(process: &mut PtyProcess, text: &str) {
        process
            .writer
            .write_all(text.as_bytes())
            .and_then(|_| process.writer.flush())
            .expect("write to the PTY");
    }

    #[test]
    fn pty_sessions_run_independently() {
        let cwd = std::env::temp_dir();
        let mut first =
            spawn_pty(Path::new("/bin/sh"), &[], &cwd, 80, 24).expect("first interactive shell");
        let mut second =
            spawn_pty(Path::new("/bin/sh"), &[], &cwd, 80, 24).expect("second interactive shell");

        send(&mut first, "echo first-ok\n");
        send(&mut second, "echo second-ok\n");
        send(&mut first, "exit\n");
        send(&mut second, "exit\n");

        let first_text = String::from_utf8_lossy(&drain_output(&mut first.reader)).to_string();
        let second_text = String::from_utf8_lossy(&drain_output(&mut second.reader)).to_string();

        assert!(
            first_text.contains("first-ok"),
            "first session produced {first_text:?}"
        );
        assert!(
            second_text.contains("second-ok"),
            "second session produced {second_text:?}"
        );
        assert!(
            !first_text.contains("second-ok"),
            "output from the second session leaked into the first"
        );
        assert!(
            !second_text.contains("first-ok"),
            "output from the first session leaked into the second"
        );

        let first_status = first.child.wait().expect("wait for first shell");
        let second_status = second.child.wait().expect("wait for second shell");
        assert_eq!(
            first_status.exit_code(),
            0,
            "first shell exited with {first_status}"
        );
        assert_eq!(
            second_status.exit_code(),
            0,
            "second shell exited with {second_status}"
        );
    }

    #[test]
    fn pty_accepts_input_and_resize() {
        let cwd = std::env::temp_dir();
        let mut process = spawn_pty(Path::new("/bin/sh"), &[], &cwd, 80, 24)
            .expect("spawn an interactive shell through the PTY helper");

        process
            .master
            .resize(PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("resize the PTY");

        process
            .writer
            .write_all(b"printf 'lume-out-ok\\n'\n")
            .and_then(|_| process.writer.write_all(b"exit\n"))
            .and_then(|_| process.writer.flush())
            .expect("write to the PTY");

        let started = Instant::now();
        let mut output = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            match process.reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => output.extend_from_slice(&buffer[..count]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "the interactive shell did not reach EOF"
            );
        }

        let text = String::from_utf8_lossy(&output);
        // The echoed command line contains the format string; only real
        // execution produces the substituted output.
        assert!(
            text.contains("lume-out-ok"),
            "expected executed output, got {text:?}"
        );
        let status = process.child.wait().expect("wait for the shell");
        assert_eq!(status.exit_code(), 0, "shell exited with {status}");
    }
}
