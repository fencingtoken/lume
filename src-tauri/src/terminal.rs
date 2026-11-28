use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
#[cfg(not(unix))]
use portable_pty::ChildKiller;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

/// Reader-thread output event. The payload is base64 so partially decoded
/// UTF-8 sequences (and other non-UTF8 bytes) reach xterm.js byte-for-byte.
pub const OUTPUT_EVENT: &str = "lume://terminal-output";
/// Reader-thread exit event, emitted when the shell process goes away.
pub const EXIT_EVENT: &str = "lume://terminal-exit";

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// While a shell keeps printing, its output is merged into one event per
/// window. A flood (cat of a large log) arrives in reads of a few bytes each,
/// and every event costs an IPC message plus a script evaluation on the main
/// thread.
const OUTPUT_COALESCE_WINDOW: Duration = Duration::from_millis(5);
/// Upper bound of one merged output event, before base64.
const OUTPUT_MAX_BATCH: usize = 64 * 1024;
/// Pending terminal_write calls per session; a program that never reads its
/// input then gets an error instead of an ever-growing queue.
const INPUT_QUEUE_LIMIT: usize = 256;
/// After terminal_close the shell's group gets SIGHUP, then SIGKILL once this
/// grace period passes without the shell exiting.
#[cfg(unix)]
const CLOSE_GRACE: Duration = Duration::from_millis(500);
/// How often a waiting PTY read or write checks whether its session closed.
#[cfg(unix)]
const IO_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Shared by a session and its threads. terminal_close sets it, so the reader
/// and writer stop waiting on a PTY that an orphaned job (one that ignores
/// SIGHUP) keeps open, and the output thread escalates to SIGKILL.
#[derive(Default)]
struct CloseSignal {
    closed: AtomicBool,
    /// The PTY's foreground process group at close; 0 when unknown.
    foreground: AtomicI32,
}

impl CloseSignal {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

/// Managed state: one live PTY session per terminal created by the renderer.
/// Sessions remove themselves when their reader thread sees EOF, and are
/// killed on drop (explicit close or app shutdown).
#[derive(Default)]
pub struct TerminalState(Mutex<HashMap<String, Session>>);

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Queue of the session's input thread; dropping it ends that thread.
    input: SyncSender<Vec<u8>>,
    close: Arc<CloseSignal>,
    #[cfg(unix)]
    pid: Option<u32>,
    #[cfg(not(unix))]
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.close.closed.store(true, Ordering::Release);
        // Best effort: the shell may already be gone. The master is dropped
        // right after this, and the reader/writer duplicates within
        // IO_POLL_INTERVAL, which hangs up the slave side.
        #[cfg(unix)]
        {
            if let Some(group) = self.master.process_group_leader() {
                self.close.foreground.store(group, Ordering::Relaxed);
            }
            signal_groups(&self.close, self.pid, libc::SIGHUP);
        }
        #[cfg(not(unix))]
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
/// Session so the reader, output and input threads can take their halves
/// while the session keeps the master for resizing.
struct PtyProcess {
    master: Box<dyn MasterPty + Send>,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    close: Arc<CloseSignal>,
}

fn clamp_dimension(value: u16, fallback: u16) -> u16 {
    if value < 2 {
        fallback
    } else {
        value.min(500)
    }
}

/// The interactive shell and its display name. On macOS it starts as a login
/// shell, the way Terminal.app and iTerm2 start it: an app opened from Finder
/// only inherits launchd's minimal PATH, and the user's PATH setup (Homebrew in
/// ~/.zprofile, /etc/paths.d through path_helper) lives in the login profile.
fn shell_command() -> (CommandBuilder, String) {
    #[cfg(target_os = "macos")]
    {
        // portable-pty runs a default-program builder as "-<basename>" with
        // $SHELL (or the account's shell), the login convention of every shell.
        let command = CommandBuilder::new_default_prog();
        let shell = command.get_shell();
        (command, shell)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let shell = resolve_shell();
        (
            CommandBuilder::new(&shell),
            shell.to_string_lossy().into_owned(),
        )
    }
}

/// $SHELL, then the usual shells, then /bin/sh. On Windows the system
/// command processor is the only sensible default.
#[cfg(not(target_os = "macos"))]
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

/// Tests drive the PTY helpers with an explicit program and arguments.
#[cfg(test)]
fn spawn_pty(
    shell: &Path,
    args: &[&str],
    cwd: &Path,
    cols: u16,
    rows: u16,
) -> Result<PtyProcess, String> {
    let mut command = CommandBuilder::new(shell);
    for arg in args {
        command.arg(*arg);
    }
    spawn_command(command, &shell.display().to_string(), cwd, cols, rows)
}

fn spawn_command(
    mut command: CommandBuilder,
    program: &str,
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
        .map_err(|error| format!("Could not start {program}: {error}"))?;
    // Dropping the slave ensures EOF is delivered when the shell exits.
    drop(pair.slave);

    let close = Arc::new(CloseSignal::default());
    let (reader, writer) = pty_io(pair.master.as_ref(), &close)?;

    Ok(PtyProcess {
        master: pair.master,
        reader,
        writer,
        child,
        close,
    })
}

type PtyIo = (Box<dyn Read + Send>, Box<dyn Write + Send>);

#[cfg(unix)]
mod pty_fd {
    use super::{CloseSignal, IO_POLL_INTERVAL};
    use std::io::{self, ErrorKind, Read, Write};
    use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd, RawFd};
    use std::sync::Arc;

    /// One duplicate of the PTY master. Reads and writes wait in select()
    /// (poll() does not support devices on macOS) so a closed session is
    /// noticed within IO_POLL_INTERVAL even when the other side never
    /// answers; dropping it closes the duplicate.
    pub struct PtyFd {
        fd: OwnedFd,
        close: Arc<CloseSignal>,
    }

    impl PtyFd {
        pub fn duplicate(master: RawFd, close: &Arc<CloseSignal>) -> io::Result<Self> {
            // SAFETY: `master` is open and owned by the MasterPty for the
            // whole call; the duplicate is a new descriptor (F_DUPFD_CLOEXEC).
            let fd = unsafe { BorrowedFd::borrow_raw(master) }.try_clone_to_owned()?;
            Ok(Self {
                fd,
                close: Arc::clone(close),
            })
        }

        /// Ok(true) once the descriptor is ready (or reports an error or
        /// hangup, which the following read/write returns), Ok(false) once
        /// the session is closed.
        fn wait(&self, write: bool) -> io::Result<bool> {
            let fd = self.fd.as_raw_fd();
            if fd as usize >= libc::FD_SETSIZE {
                // Out of select()'s range: retry the non-blocking call on a
                // short timer instead.
                std::thread::sleep(IO_POLL_INTERVAL / 10);
                return Ok(!self.close.is_closed());
            }
            loop {
                if self.close.is_closed() {
                    return Ok(false);
                }
                let mut timeout = libc::timeval {
                    tv_sec: 0,
                    tv_usec: IO_POLL_INTERVAL.as_micros() as libc::suseconds_t,
                };
                // SAFETY: `set` is a zero-initialized fd_set holding one fd
                // below FD_SETSIZE; select only reads and writes it and
                // `timeout` for the duration of the call.
                let ready = unsafe {
                    let mut set: libc::fd_set = std::mem::zeroed();
                    libc::FD_SET(fd, &mut set);
                    let (read_set, write_set) = if write {
                        (std::ptr::null_mut(), &mut set as *mut libc::fd_set)
                    } else {
                        (&mut set as *mut libc::fd_set, std::ptr::null_mut())
                    };
                    libc::select(fd + 1, read_set, write_set, std::ptr::null_mut(), &mut timeout)
                };
                if ready > 0 {
                    return Ok(true);
                }
                if ready < 0 {
                    let error = io::Error::last_os_error();
                    if error.kind() != ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
            }
        }
    }

    /// O_NONBLOCK on the master's open file (shared by every duplicate): a
    /// write the slave does not drain then returns WouldBlock and waits in
    /// select(), instead of blocking in write() past a close.
    pub fn set_nonblocking(fd: &PtyFd) -> io::Result<()> {
        let fd = fd.fd.as_raw_fd();
        // SAFETY: fcntl F_GETFL/F_SETFL on an open descriptor we own.
        let ok = unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) >= 0
        };
        if ok {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn retry(error: &io::Error) -> bool {
        matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
    }

    impl Read for PtyFd {
        /// Ok(0) at EOF or once the session is closed.
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            loop {
                if !self.wait(false)? {
                    return Ok(0);
                }
                // SAFETY: `buf` is valid for writes of buf.len() bytes.
                let count = unsafe { libc::read(self.fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
                if count >= 0 {
                    return Ok(count as usize);
                }
                let error = io::Error::last_os_error();
                if !retry(&error) {
                    return Err(error);
                }
            }
        }
    }

    impl Write for PtyFd {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            loop {
                if !self.wait(true)? {
                    return Err(io::Error::new(ErrorKind::BrokenPipe, "the terminal was closed"));
                }
                // SAFETY: `buf` is valid for reads of buf.len() bytes.
                let count = unsafe { libc::write(self.fd.as_raw_fd(), buf.as_ptr().cast(), buf.len()) };
                if count >= 0 {
                    return Ok(count as usize);
                }
                let error = io::Error::last_os_error();
                if !retry(&error) {
                    return Err(error);
                }
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
}

/// Reader and writer over their own duplicates of the master, waiting in
/// select() so both notice a close.
#[cfg(unix)]
fn pty_io(master: &dyn MasterPty, close: &Arc<CloseSignal>) -> Result<PtyIo, String> {
    let fd = master
        .as_raw_fd()
        .ok_or_else(|| "Could not read from the terminal".to_string())?;
    let open = |what: &str| {
        pty_fd::PtyFd::duplicate(fd, close)
            .map_err(|error| format!("Could not {what} the terminal: {error}"))
    };
    let reader = open("read from")?;
    let writer = open("write to")?;
    pty_fd::set_nonblocking(&reader)
        .map_err(|error| format!("Could not write to the terminal: {error}"))?;
    Ok((Box::new(reader), Box::new(writer)))
}

#[cfg(not(unix))]
fn pty_io(master: &dyn MasterPty, _close: &Arc<CloseSignal>) -> Result<PtyIo, String> {
    let reader = master
        .try_clone_reader()
        .map_err(|error| format!("Could not read from the terminal: {error}"))?;
    let writer = master
        .take_writer()
        .map_err(|error| format!("Could not write to the terminal: {error}"))?;
    Ok((reader, writer))
}

/// The shell's process group (its PID; the shell leads the PTY session) and
/// the PTY's foreground group seen at close.
#[cfg(unix)]
fn close_groups(close: &CloseSignal, shell: Option<u32>) -> Vec<libc::pid_t> {
    let shell = shell.and_then(|pid| libc::pid_t::try_from(pid).ok()).unwrap_or(0);
    let foreground = close.foreground.load(Ordering::Relaxed);
    let mut groups = vec![shell];
    if foreground != shell {
        groups.push(foreground);
    }
    groups.retain(|group| *group > 1);
    groups
}

/// killpg; signal 0 only checks that the group still has a process. A group
/// id is not reused while the group exists, and the shell's group exists at
/// least until the output thread reaps the shell.
#[cfg(unix)]
fn signal_group(group: libc::pid_t, signal: libc::c_int) -> bool {
    // SAFETY: killpg takes plain integers and touches no memory.
    unsafe { libc::killpg(group, signal) == 0 }
}

#[cfg(unix)]
fn signal_groups(close: &CloseSignal, shell: Option<u32>, signal: libc::c_int) {
    for group in close_groups(close, shell) {
        signal_group(group, signal);
    }
}

/// After a close: give both groups `grace` to exit on SIGHUP, then SIGKILL
/// what is left. try_wait reaps the shell as soon as it exits (the status is
/// kept for the caller's wait), so its zombie does not keep its group alive.
#[cfg(unix)]
fn escalate_after_close(child: &mut (dyn Child + Send + Sync), close: &CloseSignal, grace: Duration) {
    let groups = close_groups(close, child.process_id());
    let deadline = Instant::now() + grace;
    loop {
        let _ = child.try_wait();
        let alive: Vec<_> = groups
            .iter()
            .copied()
            .filter(|group| signal_group(*group, 0))
            .collect();
        if alive.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            for group in alive {
                signal_group(group, libc::SIGKILL);
            }
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Reads PTY output on its own thread and hands every chunk to the output
/// thread at once, so the PTY keeps draining while events are being sent.
fn spawn_reader(
    id: &str,
    mut reader: Box<dyn Read + Send>,
    output: Sender<Vec<u8>>,
) -> Result<JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name(format!("lume-terminal-{id}"))
        .spawn(move || {
            let mut buffer = [0u8; 8 * 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        if output.send(buffer[..count].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    // EIO/other read errors are the normal EOF signal on some
                    // platforms once the slave side is closed.
                    Err(_) => break,
                }
            }
        })
        .map_err(|error| format!("Could not start the terminal reader: {error}"))
}

/// Forwards output until the reader is gone. The first chunk after a quiet
/// period goes out at once, so typing echo gets no added latency; while output
/// keeps arriving, chunks are merged into at most one event per window, each
/// capped at about max_batch bytes.
fn pump_output(
    output: &Receiver<Vec<u8>>,
    window: Duration,
    max_batch: usize,
    mut emit: impl FnMut(&[u8]),
) {
    let mut last_emit: Option<Instant> = None;
    while let Ok(mut batch) = output.recv() {
        if let Some(deadline) = last_emit.map(|at| at + window) {
            while batch.len() < max_batch {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                match output.recv_timeout(deadline - now) {
                    Ok(chunk) => batch.extend_from_slice(&chunk),
                    Err(_) => break,
                }
            }
        }
        while batch.len() < max_batch {
            match output.try_recv() {
                Ok(chunk) => batch.extend_from_slice(&chunk),
                Err(_) => break,
            }
        }
        emit(&batch);
        last_emit = Some(Instant::now());
    }
}

/// Emits a session's output and retires the session once the reader hit EOF:
/// remove it from the map (its killer then signals a child that is not reaped
/// yet), reap the shell, and send the exit event after the last output.
fn spawn_output_pump(
    app: AppHandle,
    id: String,
    output: Receiver<Vec<u8>>,
    mut child: Box<dyn Child + Send + Sync>,
    close: Arc<CloseSignal>,
) -> Result<JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name(format!("lume-terminal-{id}-output"))
        .spawn(move || {
            pump_output(&output, OUTPUT_COALESCE_WINDOW, OUTPUT_MAX_BATCH, |bytes| {
                let payload = TerminalOutput {
                    id: id.clone(),
                    data: BASE64.encode(bytes),
                };
                // A closing window is not an error: keep draining so the
                // shell can still exit cleanly.
                let _ = app.emit(OUTPUT_EVENT, payload);
            });

            // Read before the removal below, which sets it for a shell that
            // exited on its own too.
            let closed = close.is_closed();
            if let Some(state) = app.try_state::<TerminalState>() {
                if let Ok(mut sessions) = state.0.lock() {
                    sessions.remove(&id);
                }
            }
            #[cfg(unix)]
            if closed {
                escalate_after_close(child.as_mut(), &close, CLOSE_GRACE);
            }
            #[cfg(not(unix))]
            let _ = closed;
            let code = child
                .wait()
                .map(|status| status.exit_code().min(i32::MAX as u32) as i32)
                .unwrap_or(-1);
            let _ = app.emit(EXIT_EVENT, TerminalExit { id, code });
        })
        .map_err(|error| format!("Could not start the terminal output thread: {error}"))
}

/// Writes renderer input to the PTY, in order, on a dedicated thread. It ends
/// when the session drops its queue, the session closes (a write waiting on a
/// program that never reads gives up) or the PTY stops accepting input; the
/// writer's drop happens here too, never on the main thread.
fn spawn_input_writer(
    id: &str,
    mut writer: Box<dyn Write + Send>,
    input: Receiver<Vec<u8>>,
) -> Result<JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name(format!("lume-terminal-{id}-input"))
        .spawn(move || {
            for data in input {
                if writer
                    .write_all(&data)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })
        .map_err(|error| format!("Could not start the terminal writer: {error}"))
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
    let (command, shell) = shell_command();
    let working_dir = resolve_cwd(cwd.as_deref());

    let process = spawn_command(command, &shell, &working_dir, cols, rows)?;
    let PtyProcess {
        master,
        reader,
        writer,
        child,
        close,
    } = process;

    let id = next_session_id();
    let info = TerminalInfo {
        id: id.clone(),
        shell,
        cwd: working_dir.to_string_lossy().into_owned(),
        cols,
        rows,
    };

    let (input, input_queue) = mpsc::sync_channel(INPUT_QUEUE_LIMIT);
    #[cfg(unix)]
    let pid = child.process_id();
    #[cfg(not(unix))]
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
                input,
                close: Arc::clone(&close),
                #[cfg(unix)]
                pid,
                #[cfg(not(unix))]
                killer,
            },
        );
    }

    // The session is in the map before any of its threads runs, so a shell
    // that exits at once still finds and removes its own entry.
    let (output, output_queue) = mpsc::channel();
    let started = spawn_input_writer(&id, writer, input_queue)
        .and_then(|_| spawn_output_pump(app, id.clone(), output_queue, child, close))
        .and_then(|_| spawn_reader(&id, reader, output));
    if let Err(error) = started {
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

    let sessions = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?;
    let session = sessions
        .get(&id)
        .ok_or_else(|| "The terminal session has ended".to_string())?;
    // This command runs on the main thread. A PTY whose foreground program is
    // not reading (a paste during a build) takes about 1 KB and then blocks
    // the writer until that program reads or exits, so the bytes are queued
    // for the session's input thread instead of being written here.
    session.input.try_send(data.into_bytes()).map_err(|error| match error {
        TrySendError::Full(_) => "The terminal is not accepting input".to_string(),
        TrySendError::Disconnected(_) => "The terminal session has ended".to_string(),
    })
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
    let mut sessions = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?;
    // Dropping the session hangs up the shell's process group, closes the PTY
    // master and stops the session's threads; the output thread escalates to
    // SIGKILL after CLOSE_GRACE. It is dropped while the lock is held: the
    // output thread reaps the shell only after taking this lock to remove the
    // session, so the signal never reaches a reaped (and possibly reused) PID.
    sessions.remove(&id);
    Ok(())
}

/// Whether a program other than the shell owns the terminal right now, so the
/// renderer can confirm before closing a session that is running something
/// (a dev server, a build). An idle prompt closes without asking.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalForeground {
    pub busy: bool,
    /// The foreground program's name when it can be read.
    pub name: Option<String>,
}

impl TerminalForeground {
    const IDLE: TerminalForeground = TerminalForeground {
        busy: false,
        name: None,
    };
}

/// The PTY's foreground process group (tcgetpgrp) against the shell's own
/// group: the shell leads its session, so any other foreground group is a job
/// the shell started. Shells without job control keep jobs in their own group
/// and always read as idle.
#[cfg(unix)]
fn foreground_of(master: &dyn MasterPty, shell: Option<u32>) -> TerminalForeground {
    let Some(group) = master.process_group_leader() else {
        return TerminalForeground::IDLE;
    };
    let shell = shell.and_then(|pid| libc::pid_t::try_from(pid).ok()).unwrap_or(0);
    if group <= 1 || group == shell {
        return TerminalForeground::IDLE;
    }
    TerminalForeground {
        busy: true,
        name: process_name(group),
    }
}

#[cfg(target_os = "macos")]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: proc_name writes at most buffer.len() bytes into the buffer.
    let written = unsafe {
        libc::proc_name(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32)
    };
    if written <= 0 {
        return None;
    }
    let name = String::from_utf8_lossy(&buffer[..written as usize]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn process_name(pid: libc::pid_t) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let name = name.trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[tauri::command]
pub fn terminal_foreground(
    state: State<'_, TerminalState>,
    id: String,
) -> Result<TerminalForeground, String> {
    let sessions = state
        .0
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())?;
    // A session that already ended has nothing left to interrupt.
    let Some(session) = sessions.get(&id) else {
        return Ok(TerminalForeground::IDLE);
    };
    #[cfg(unix)]
    {
        Ok(foreground_of(session.master.as_ref(), session.pid))
    }
    #[cfg(not(unix))]
    {
        let _ = session;
        Ok(TerminalForeground::IDLE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    // Unix only: drives a POSIX /bin/sh through the PTY. Windows has no
    // /bin/sh; its ConPTY path with cmd.exe is not covered by these tests.
    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
    fn send(process: &mut PtyProcess, text: &str) {
        process
            .writer
            .write_all(text.as_bytes())
            .and_then(|_| process.writer.flush())
            .expect("write to the PTY");
    }

    // Unix only: /bin/sh, see pty_streams_output_and_reports_exit.
    #[cfg(unix)]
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

    #[cfg(unix)]
    #[test]
    fn foreground_reports_a_running_job_and_an_idle_prompt() {
        let cwd = std::env::temp_dir();
        let mut process = spawn_pty(Path::new("/bin/sh"), &["-i"], &cwd, 80, 24)
            .expect("spawn an interactive shell");
        let shell = process.child.process_id();
        // The job's group appears at fork, before it execs: on macOS also wait
        // for the name to become the program's.
        let wait_for = |want_busy: bool, process: &PtyProcess| {
            let started = Instant::now();
            loop {
                let state = foreground_of(process.master.as_ref(), shell);
                let named = !want_busy || !cfg!(target_os = "macos") || state.name.as_deref() == Some("sleep");
                if state.busy == want_busy && named {
                    return state;
                }
                assert!(
                    started.elapsed() < Duration::from_secs(10),
                    "foreground never became busy={want_busy}, last {state:?}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };

        assert_eq!(wait_for(false, &process), TerminalForeground::IDLE);
        send(&mut process, "sleep 30\n");
        let busy = wait_for(true, &process);
        #[cfg(target_os = "macos")]
        assert_eq!(busy.name.as_deref(), Some("sleep"), "got {busy:?}");
        #[cfg(not(target_os = "macos"))]
        let _ = busy;

        // Ctrl-C ends the job; the prompt is idle again.
        send(&mut process, "\u{3}");
        wait_for(false, &process);
        send(&mut process, "exit\n");
        let _ = drain_output(&mut process.reader);
        let _ = process.child.wait();
    }

    // Unix only: /bin/sh, see pty_streams_output_and_reports_exit.
    #[cfg(unix)]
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

    #[test]
    fn output_pump_merges_queued_chunks_in_order() {
        let (sender, receiver) = mpsc::channel();
        let mut expected = Vec::new();
        for index in 0..2000 {
            let chunk = format!("line {index}\r\n").into_bytes();
            expected.extend_from_slice(&chunk);
            sender.send(chunk).unwrap();
        }
        drop(sender);

        let mut batches: Vec<Vec<u8>> = Vec::new();
        pump_output(&receiver, Duration::from_millis(5), 64 * 1024, |bytes| {
            batches.push(bytes.to_vec())
        });
        assert_eq!(batches.concat(), expected);
        // Everything was queued before the pump ran, so it is one event.
        assert_eq!(batches.len(), 1);
    }

    #[test]
    fn output_pump_caps_each_event() {
        let (sender, receiver) = mpsc::channel();
        for _ in 0..10 {
            sender.send(vec![b'x'; 8 * 1024]).unwrap();
        }
        drop(sender);

        let mut sizes = Vec::new();
        pump_output(&receiver, Duration::from_millis(5), 16 * 1024, |bytes| {
            sizes.push(bytes.len())
        });
        assert_eq!(sizes.iter().sum::<usize>(), 80 * 1024);
        assert!(sizes.iter().all(|size| *size <= 16 * 1024), "{sizes:?}");
    }

    #[test]
    fn output_pump_sends_a_lone_chunk_without_waiting_for_more() {
        let (sender, receiver) = mpsc::channel::<Vec<u8>>();
        let (seen_sender, seen) = mpsc::channel::<Vec<u8>>();
        let pump = std::thread::spawn(move || {
            pump_output(&receiver, Duration::from_millis(5), 64 * 1024, |bytes| {
                let _ = seen_sender.send(bytes.to_vec());
            });
        });

        sender.send(b"$ ".to_vec()).unwrap();
        // The prompt arrives while the reader neither sent more nor finished.
        let prompt = seen.recv_timeout(Duration::from_secs(5)).expect("prompt");
        assert_eq!(prompt, b"$ ".to_vec());
        std::thread::sleep(Duration::from_millis(30));
        sender.send(b"ls\r\n".to_vec()).unwrap();
        let echo = seen.recv_timeout(Duration::from_secs(5)).expect("echo");
        assert_eq!(echo, b"ls\r\n".to_vec());

        drop(sender);
        pump.join().unwrap();
    }

    #[test]
    fn output_pump_coalesces_a_steady_stream() {
        let (sender, receiver) = mpsc::channel();
        let producer = std::thread::spawn(move || {
            for _ in 0..20 {
                for _ in 0..20 {
                    sender.send(b"y\r\n".to_vec()).unwrap();
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        });

        let mut events = 0usize;
        let mut total = 0usize;
        pump_output(&receiver, Duration::from_millis(50), 64 * 1024, |bytes| {
            events += 1;
            total += bytes.len();
        });
        producer.join().unwrap();
        assert_eq!(total, 400 * 3);
        // One event per chunk would be 400; a burst splits into two at most.
        assert!(events <= 40, "{events} events for 400 chunks");
    }

    // Unix only: /bin/sh, see pty_streams_output_and_reports_exit.
    #[cfg(unix)]
    #[test]
    fn input_writer_delivers_a_paste_in_order_without_blocking_the_caller() {
        let cwd = std::env::temp_dir();
        // While sleep runs nothing reads the terminal, so the PTY takes about
        // 1 KB of this paste and the rest waits for cat.
        let process = spawn_pty(Path::new("/bin/sh"), &["-c", "sleep 1; cat"], &cwd, 80, 24)
            .expect("spawn a shell through the PTY helper");
        let PtyProcess {
            master: _master,
            mut reader,
            writer,
            mut child,
            close: _close,
        } = process;
        let (input, queue) = mpsc::sync_channel(INPUT_QUEUE_LIMIT);
        let writer_thread = spawn_input_writer("test", writer, queue).expect("input thread");

        let mut paste = Vec::new();
        for index in 0..300 {
            paste.extend_from_slice(format!("pasted line {index}\n").as_bytes());
        }
        let started = Instant::now();
        input.send(paste).unwrap();
        // Ctrl-D at the start of a line ends cat once the paste is through.
        input.send(b"\x04".to_vec()).unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));

        let text = String::from_utf8_lossy(&drain_output(&mut reader)).to_string();
        let first = text.find("pasted line 0\r\n").expect("first pasted line");
        let last = text.find("pasted line 299\r\n").expect("last pasted line");
        assert!(first < last, "pasted lines arrived out of order");

        drop(input);
        writer_thread
            .join()
            .expect("the input thread ends with its queue");
        let status = child.wait().expect("wait for the shell");
        assert_eq!(status.exit_code(), 0, "shell exited with {status}");
    }

    #[cfg(unix)]
    #[test]
    fn close_ends_the_session_threads_and_kills_a_hangup_ignoring_shell() {
        let cwd = std::env::temp_dir();
        // Both the shell and its child ignore SIGHUP and never read input.
        let process = spawn_pty(Path::new("/bin/sh"), &["-c", "trap '' HUP; sleep 30"], &cwd, 80, 24)
            .expect("spawn a shell through the PTY helper");
        let PtyProcess {
            master,
            mut reader,
            writer,
            mut child,
            close,
        } = process;
        let (input, queue) = mpsc::sync_channel(INPUT_QUEUE_LIMIT);
        let writer_thread = spawn_input_writer("test", writer, queue).expect("input thread");
        // Far more than the PTY buffers: the input thread waits for room.
        input.send(vec![b'x'; 256 * 1024]).unwrap();
        let reader_thread = std::thread::spawn(move || drain_output(&mut reader));
        std::thread::sleep(Duration::from_millis(200));

        let started = Instant::now();
        let pid = child.process_id();
        // What terminal_close does: drop the session.
        drop(Session {
            master,
            input,
            close: Arc::clone(&close),
            pid,
        });
        reader_thread.join().expect("the reader ends on close");
        writer_thread.join().expect("the input thread ends on close");
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());

        escalate_after_close(child.as_mut(), &close, Duration::from_millis(300));
        let status = child.wait().expect("reap the shell");
        assert!(!status.success(), "the shell was killed: {status}");
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        let group = pid.unwrap() as libc::pid_t;
        assert!(!signal_group(group, 0), "the shell's group is gone");
    }

    #[cfg(unix)]
    #[test]
    fn escalation_skips_sigkill_when_the_shell_exits_on_hangup() {
        let cwd = std::env::temp_dir();
        let process = spawn_pty(Path::new("/bin/sh"), &["-c", "sleep 30"], &cwd, 80, 24)
            .expect("spawn a shell through the PTY helper");
        let PtyProcess { master, mut child, close, .. } = process;
        let started = Instant::now();
        let pid = child.process_id();
        let (input, _queue) = mpsc::sync_channel(1);
        drop(Session {
            master,
            input,
            close: Arc::clone(&close),
            pid,
        });
        escalate_after_close(child.as_mut(), &close, Duration::from_secs(5));
        child.wait().expect("reap the shell");
        // Returned well before the grace period: SIGHUP was enough.
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn interactive_shell_starts_as_a_login_shell() {
        let (mut command, _) = shell_command();
        // A known shell keeps the test independent of the developer's profile.
        command.env("SHELL", "/bin/sh");
        let cwd = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let mut process =
            spawn_command(command, "/bin/sh", &cwd, 80, 24).expect("spawn the login shell");
        send(&mut process, "echo \"[$0]\"; echo \"[$(pwd -P)]\"; exit\n");
        let text = String::from_utf8_lossy(&drain_output(&mut process.reader)).to_string();
        assert!(
            text.contains("[-sh]"),
            "expected a login shell, got {text:?}"
        );
        // A login shell still starts in the requested folder.
        let folder = format!("[{}]", cwd.display());
        assert!(text.contains(&folder), "expected {folder}, got {text:?}");
        let status = process.child.wait().expect("wait for the shell");
        assert_eq!(status.exit_code(), 0, "shell exited with {status}");
    }
}
