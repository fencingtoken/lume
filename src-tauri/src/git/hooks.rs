//! Commit hooks.
//!
//! git runs hooks as subprocesses of the git binary; libgit2 runs none at all.
//! A repository that has commit hooks therefore commits through the same git
//! binary the terminal uses, so a commit made in Lume goes through the same
//! lint-staged / commitlint / prepare-commit-msg chain as one made there.
//! Repositories without hooks keep the in-process libgit2 commit, so Lume still
//! needs no git installed for them.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use git2::Repository;

/// git runs these while a commit is created, in this order.
const COMMIT_HOOKS: [&str; 5] = [
    "pre-commit",
    "pre-merge-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
];

const GIT_EXE: &str = if cfg!(windows) { "git.exe" } else { "git" };

/// A hook that never returns (a network check, a prompt on a terminal stdin)
/// must not leave the commit promised forever. Ten minutes is far beyond any
/// sane pre-commit script and still bounded.
const HOOK_TIMEOUT: Duration = Duration::from_secs(600);
/// The login shell of a heavily configured account can be slow; a bounded wait
/// keeps the first hook commit from stalling on a broken profile.
const PATH_TIMEOUT: Duration = Duration::from_secs(3);
/// Hook output kept for the error message: the tail is where the failure is.
const MAX_OUTPUT: usize = 8192;

/// True when a commit in this repository would run at least one hook.
///
/// Hooks live in `$GIT_DIR/hooks` unless `core.hooksPath` moves them, and a
/// file only counts when it is executable, exactly as git decides it.
pub(crate) fn commit_hooks_present(repo: &Repository) -> bool {
    let dir = hooks_dir(repo);
    COMMIT_HOOKS
        .iter()
        .any(|name| is_executable(&dir.join(name)))
}

fn hooks_dir(repo: &Repository) -> PathBuf {
    // get_path expands a leading `~` the way git does; a relative value is left
    // relative for the step below.
    let configured = repo
        .config()
        .ok()
        .and_then(|config| config.get_path("core.hooksPath").ok());
    match configured {
        Some(path) => {
            // git resolves a relative core.hooksPath against the directory the
            // hooks run in: the worktree root, or $GIT_DIR for a bare repo.
            if path.is_absolute() {
                path
            } else {
                let base = repo.workdir().unwrap_or_else(|| repo.path());
                base.join(path)
            }
        }
        // git reads hooks from $GIT_COMMON_DIR/hooks, not the per-worktree
        // gitdir: in a linked worktree repo.path() is <main>/.git/worktrees/<name>
        // and has no hooks. For a main repository (and a bare one) commondir()
        // is the same as path().
        None => repo.commondir().join("hooks"),
    }
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    // git for Windows ignores the mode bits and runs any existing hook file.
    #[cfg(not(unix))]
    {
        true
    }
}

/// The git binary hooks run through, or `None` when this machine has none.
///
/// A bundle opened from Finder or Explorer inherits a minimal PATH, so the
/// usual install locations are probed as well; the answer is cached because it
/// only changes when git is installed or removed.
pub(crate) fn git_binary() -> Option<&'static Path> {
    static CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
    CACHE.get_or_init(find_git).as_deref()
}

fn find_git() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dirs) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&dirs).map(|dir| dir.join(GIT_EXE)));
    }
    #[cfg(target_os = "macos")]
    {
        // Homebrew (both prefixes), MacPorts, the system stub and the Command
        // Line Tools copy.
        for dir in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/Library/Developer/CommandLineTools/usr/bin",
        ] {
            candidates.push(Path::new(dir).join(GIT_EXE));
        }
    }
    #[cfg(windows)]
    {
        // The installer's default locations, for a bundle started without a
        // usable PATH.
        for key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            let Some(base) = std::env::var_os(key).map(PathBuf::from) else {
                continue;
            };
            candidates.push(base.join("Programs/Git/cmd").join(GIT_EXE));
            candidates.push(base.join("Git/cmd").join(GIT_EXE));
        }
    }
    candidates.into_iter().find(|path| is_usable_git(path))
}

fn is_usable_git(path: &Path) -> bool {
    let mut command = Command::new(path);
    command.arg("--version");
    run_capture(command, PATH_TIMEOUT)
        .map(|captured| captured.status == 0)
        .unwrap_or(false)
}

/// Commit through the git binary so its hooks run.
///
/// Nothing of the message goes through a shell or through stdin: hooks inherit
/// stdin from the terminal git was started by, and a hook that reads it must
/// not swallow the message.
pub(crate) fn run_commit(
    git: &Path,
    workdir: &Path,
    message: &str,
    amend: bool,
) -> Result<(), String> {
    let file = temp_path("message");
    let written = (|| -> std::io::Result<()> {
        let mut handle = File::create(&file)?;
        handle.write_all(message.as_bytes())?;
        handle.write_all(b"\n")
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&file);
        return Err(format!("Cannot prepare the commit message ({error})"));
    }
    let mut command = Command::new(git);
    command.arg("-C").arg(workdir).arg("commit");
    if amend {
        command.arg("--amend");
    }
    command
        .arg("--file")
        .arg(&file)
        // A hook that calls git itself (husky and lefthook shims do) needs the
        // binary on PATH, and a GUI bundle has the launcher's PATH, not the
        // user's.
        .env("PATH", child_path(git))
        .env("GIT_TERMINAL_PROMPT", "0")
        // The repository to commit in is the one named by -C, never one
        // inherited from the environment Lume was started in.
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env_remove("GIT_COMMON_DIR");
    let captured = run_capture(command, HOOK_TIMEOUT);
    let _ = fs::remove_file(&file);
    let captured = captured?;
    if captured.status == 0 {
        return Ok(());
    }
    // A refusing hook explains itself on stderr; keep both streams because
    // scripts and managers split their output differently.
    let mut detail = String::new();
    for stream in [&captured.stderr, &captured.stdout] {
        let text = stream.trim();
        if text.is_empty() {
            continue;
        }
        if !detail.is_empty() {
            detail.push('\n');
        }
        detail.push_str(text);
    }
    if detail.is_empty() {
        return Err(format!("git commit exited with status {}", captured.status));
    }
    Err(detail)
}

/// The PATH a hook sees: the user's login PATH (the terminal's PATH), with the
/// resolved git directory in front so shims that call git keep working.
fn child_path(git: &Path) -> OsString {
    let base = login_path();
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = git.parent() {
        dirs.push(dir.to_path_buf());
    }
    dirs.extend(std::env::split_paths(&base));
    std::env::join_paths(dirs).unwrap_or(base)
}

fn login_path() -> OsString {
    static CACHE: OnceLock<Option<OsString>> = OnceLock::new();
    match CACHE.get_or_init(probe_login_path) {
        Some(path) => path.clone(),
        None => fallback_path(),
    }
}

/// The PATH the user's shell would have. Lume started from Finder gets
/// launchd's minimal PATH, and the login profile is where Homebrew, nvm and
/// pyenv put theirs; `-l` is what the terminal drawer does for the same reason.
#[cfg(unix)]
fn probe_login_path() -> Option<OsString> {
    let shell = std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from("/bin/sh"));
    let mut command = Command::new(shell);
    command.args(["-l", "-c", "printf %s \"$PATH\""]);
    let captured = run_capture(command, PATH_TIMEOUT).ok()?;
    if captured.status != 0 {
        return None;
    }
    // A login profile may print a banner; the PATH is the last line that looks
    // like one.
    let value = captured
        .stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.contains('/'))?;
    if value.is_empty() {
        return None;
    }
    Some(OsString::from(value))
}

/// A Windows GUI process already inherits the user PATH from the registry.
#[cfg(not(unix))]
fn probe_login_path() -> Option<OsString> {
    None
}

fn fallback_path() -> OsString {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|value| std::env::split_paths(&value).collect())
        .unwrap_or_default();
    #[cfg(unix)]
    {
        for dir in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] {
            dirs.push(PathBuf::from(dir));
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

struct Captured {
    status: i32,
    stdout: String,
    stderr: String,
}

/// Runs a command with its output captured to files and its run time bounded.
///
/// Output goes to files rather than pipes: a hook that prints more than a pipe
/// buffer would otherwise block until the timeout kills it.
fn run_capture(mut command: Command, timeout: Duration) -> Result<Captured, String> {
    let out = temp_path("out");
    let err = temp_path("err");
    let result = (|| -> Result<Captured, String> {
        let out_file = File::create(&out).map_err(|error| error.to_string())?;
        let err_file = File::create(&err).map_err(|error| error.to_string())?;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::from(out_file))
            .stderr(Stdio::from(err_file));
        let mut child = command
            .spawn()
            .map_err(|error| format!("Cannot start {} ({error})", program(&command)))?;
        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!(
                            "{} did not finish within {}s",
                            program(&command),
                            timeout.as_secs()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => return Err(error.to_string()),
            }
        };
        Ok(Captured {
            status: status.code().unwrap_or(-1),
            stdout: tail(&fs::read_to_string(&out).unwrap_or_default()),
            stderr: tail(&fs::read_to_string(&err).unwrap_or_default()),
        })
    })();
    let _ = fs::remove_file(&out);
    let _ = fs::remove_file(&err);
    result
}

fn program(command: &Command) -> String {
    command
        .get_program()
        .to_string_lossy()
        .into_owned()
}

fn tail(text: &str) -> String {
    if text.len() <= MAX_OUTPUT {
        return text.to_string();
    }
    let mut start = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

fn temp_path(kind: &str) -> PathBuf {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "lume-hook-{}-{unique}-{kind}.tmp",
        std::process::id()
    ))
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    #[test]
    fn a_fresh_repository_has_no_commit_hooks() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        assert!(!commit_hooks_present(&repo));
    }

    #[test]
    fn only_hooks_git_runs_during_a_commit_count() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        // A hook that has nothing to do with committing must not switch the
        // commit path over to the git binary.
        install_hook(&repo, "pre-push", "#!/bin/sh\nexit 0\n");
        assert!(!commit_hooks_present(&repo));
        install_hook(&repo, "commit-msg", "#!/bin/sh\nexit 0\n");
        assert!(commit_hooks_present(&repo));
    }

    #[test]
    fn core_hooks_path_moves_the_directory() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let elsewhere = temp.path().join("team-hooks");
        fs::create_dir_all(&elsewhere).expect("hooks dir");
        let hook = elsewhere.join("pre-commit");
        fs::write(&hook, "#!/bin/sh\nexit 0\n").expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod");
        }
        assert!(!commit_hooks_present(&repo));
        repo.config()
            .and_then(|mut config| config.set_str("core.hooksPath", &elsewhere.to_string_lossy()))
            .expect("core.hooksPath");
        assert!(commit_hooks_present(&repo));
    }

    #[test]
    fn a_relative_core_hooks_path_is_resolved_against_the_worktree() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let dir = temp.path().join(".githooks");
        fs::create_dir_all(&dir).expect("hooks dir");
        let hook = dir.join("commit-msg");
        fs::write(&hook, "#!/bin/sh\nexit 0\n").expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod");
        }
        repo.config()
            .and_then(|mut config| config.set_str("core.hooksPath", ".githooks"))
            .expect("core.hooksPath");
        assert!(commit_hooks_present(&repo));
    }

    /// A linked worktree's gitdir is <main>/.git/worktrees/<name>, which has no
    /// hooks directory; git runs the hooks of the shared common dir. Detection
    /// has to look there too, or a commit in a worktree silently skips hooks.
    #[test]
    fn a_linked_worktree_uses_the_main_repository_hooks() {
        let Some(git) = git_binary() else { return };
        let temp = TempDir::new();
        let main = temp.path().join("main");
        let linked = temp.path().join("linked");
        let repo = init_repo_at(&main);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");

        // Without hooks in the main repository, the worktree has none either.
        let output = Command::new(git)
            .arg("-C")
            .arg(&main)
            .args(["worktree", "add", "-b", "wt-branch"])
            .arg(&linked)
            .output()
            .expect("git worktree add");
        assert!(
            output.status.success(),
            "git worktree add failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let worktree = Repository::open(&linked).expect("open linked worktree");
        assert_ne!(worktree.path(), repo.commondir(), "fixture is not a linked worktree");
        assert!(!commit_hooks_present(&worktree));
        drop(worktree);

        // Install the hook where git reads it for both the main checkout and the
        // worktree: <main>/.git/hooks/pre-commit.
        let hooks = repo.commondir().join("hooks");
        fs::create_dir_all(&hooks).expect("hooks dir");
        let hook = hooks.join("pre-commit");
        fs::write(&hook, "#!/bin/sh\nexit 0\n").expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod");
        }

        let worktree = Repository::open(&linked).expect("reopen linked worktree");
        assert_eq!(hooks_dir(&worktree), hooks);
        assert!(
            commit_hooks_present(&worktree),
            "hooks in the shared common dir were not detected in the linked worktree"
        );
        // The main checkout keeps resolving to the same directory as before.
        let main_repo = Repository::open(&main).expect("reopen main");
        assert_eq!(hooks_dir(&main_repo), hooks);
        assert!(commit_hooks_present(&main_repo));
    }

    /// git skips a hook file it cannot execute; so must the detection, or every
    /// commit would take the slower path for nothing. Windows has no mode bits.
    #[cfg(unix)]
    #[test]
    fn a_non_executable_hook_does_not_count() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let dir = repo.path().join("hooks");
        fs::create_dir_all(&dir).expect("hooks dir");
        fs::write(dir.join("pre-commit"), "#!/bin/sh\nexit 0\n").expect("write hook");
        assert!(!commit_hooks_present(&repo));
    }
}

