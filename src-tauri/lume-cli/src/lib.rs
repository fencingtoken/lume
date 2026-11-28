//! Pure logic of the `lume` command: command-line parsing, path resolution
//! and finding the Lume executable next to the command. The Win32, filesystem
//! and process calls live in `main.rs`; everything here is unit tested on
//! every platform, including the Windows CI job.
//!
//! The macOS command is a shell script inside the app bundle; this is its
//! Windows equivalent, bundled as `bin/lume.exe` and put on `PATH` by the
//! installer.

use std::path::{Path, PathBuf};

pub mod path_edit;
#[cfg(windows)]
pub mod windows_path;

/// Exit codes the installer and the app check.
pub const EXIT_OK: i32 = 0;
pub const EXIT_ERROR: i32 = 1;
/// `--remove-from-path`/`--path-status`: the entry is not on PATH (not an error).
pub const EXIT_NOT_INSTALLED: i32 = 2;

/// What the command line asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Help,
    Version,
    /// Installer maintenance: add this command's folder to the user PATH.
    AddToPath,
    /// Installer maintenance: remove this command's folder from the user PATH.
    RemoveFromPath,
    /// Installer maintenance: report whether the folder is on PATH.
    PathStatus,
    /// Files or folders to open, in command-line order.
    Open { paths: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    /// An argument that was read as a path is empty.
    EmptyPath,
    UnknownOption(String),
}

/// Parse arguments (executable excluded). Options end at the first path or at
/// `--`, like the macOS script: `lume a.md -h` opens `-h` as a path.
pub fn parse(args: &[String]) -> Result<Command, ParseError> {
    let mut paths = Vec::new();
    let mut options_done = false;
    for arg in args {
        if !options_done {
            match arg.as_str() {
                "--" => {
                    options_done = true;
                    continue;
                }
                "-h" | "--help" => return Ok(Command::Help),
                "-v" | "--version" => return Ok(Command::Version),
                // Installer maintenance (the app's install/uninstall action
                // runs the same commands); kept out of normal `lume <path>` use.
                "--add-to-path" => return Ok(Command::AddToPath),
                "--remove-from-path" => return Ok(Command::RemoveFromPath),
                "--path-status" => return Ok(Command::PathStatus),
                _ => {}
            }
            if arg.len() > 1 && arg.starts_with('-') {
                return Err(ParseError::UnknownOption(arg.clone()));
            }
        }
        if arg.is_empty() {
            return Err(ParseError::EmptyPath);
        }
        options_done = true;
        paths.push(arg.clone());
    }
    Ok(Command::Open { paths })
}

/// Absolute forms of `paths`: relative arguments resolve against `cwd`. The
/// app canonicalizes and grants the paths itself, so `..` is left in place.
pub fn resolve_paths(paths: &[String], cwd: &Path) -> Vec<PathBuf> {
    paths
        .iter()
        .map(|path| {
            let raw = Path::new(path);
            if raw.is_absolute() {
                raw.to_path_buf()
            } else {
                cwd.join(raw)
            }
        })
        .collect()
}

/// Places the app may live, in order: beside the command (installed layout is
/// `<install>\bin\lume.exe` next to `<install>\Lume.exe`), then one directory
/// up, each with the release and development executable names.
pub fn app_candidates(cli_exe: &Path) -> Vec<PathBuf> {
    let dir = cli_exe.parent().unwrap_or_else(|| Path::new("."));
    let parent = dir.join("..");
    vec![
        dir.join("Lume.exe"),
        dir.join("lume.exe"),
        parent.join("Lume.exe"),
        parent.join("lume.exe"),
    ]
}

/// True when both paths name the same file. Windows paths are
/// case-insensitive, so a plain path comparison is not enough (the command is
/// `bin\lume.exe`, and the app may be `bin\Lume.exe` for the existence check
/// even though that is the running command itself).
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(left), Ok(right)) => left == right,
        _ => a == b,
    }
}

/// First existing candidate that is not the running command itself. `exists`
/// is injected so the lookup is testable without a real installation.
pub fn find_app(cli_exe: &Path, exists: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    app_candidates(cli_exe)
        .into_iter()
        .filter(|path| !same_file(path, cli_exe))
        .find(|path| exists(path))
}

/// Folder of the running executable, for the PATH maintenance commands.
pub fn command_dir_string() -> Option<String> {
    let current = std::env::current_exe().ok()?;
    Some(path_edit::command_dir(&current).to_string_lossy().to_string())
}

/// Windows UI language identifier's primary language is Chinese (zh-CN,
/// zh-TW, zh-HK all share 0x04).
pub fn is_chinese(langid: u16) -> bool {
    langid & 0x03ff == 0x04
}

/// Messages in the app UI language; `{path}`, `{option}` and `{dir}` are
/// replaced by the caller.
pub struct Messages {
    pub usage: &'static str,
    pub unknown_option: &'static str,
    pub empty_path: &'static str,
    pub missing: &'static str,
    pub no_app: &'static str,
    pub spawn_failed: &'static str,
    /// PATH maintenance is a Windows installer feature.
    pub maintain_unavailable: &'static str,
}

pub fn messages(zh: bool) -> Messages {
    if zh {
        Messages {
            usage: "用法：lume [选项] [路径...]

在 Lume 中打开文件或文件夹。相对路径按当前目录解析。

  lume              把 Lume 带到前台
  lume .            打开当前目录
  lume a.md docs/   打开多个路径
  lume -- -a.md     打开以 - 开头的文件

选项：
  -h, --help        显示本帮助
  -v, --version     显示 Lume 版本

安装维护（由安装程序和 Lume 的“安装 'lume' 命令”使用）：
  --add-to-path     把本命令所在目录加入用户 PATH
  --remove-from-path  从用户 PATH 移除本命令所在目录
  --path-status     检查本命令所在目录是否在用户 PATH 中",
            unknown_option: "未知选项：{option}（lume --help 查看用法）",
            empty_path: "路径为空",
            missing: "路径不存在：{path}",
            no_app: "找不到 Lume 程序（{dir}），请重新安装 Lume",
            spawn_failed: "无法启动 Lume：{error}",
            maintain_unavailable: "当前系统不支持 PATH 安装维护",
        }
    } else {
        Messages {
            usage: "Usage: lume [options] [path...]

Open files or folders in Lume. Relative paths resolve against the current
directory.

  lume              bring Lume to the front
  lume .            open the current directory
  lume a.md docs/   open several paths
  lume -- -a.md     open a file whose name starts with -

Options:
  -h, --help        show this help
  -v, --version     print the Lume version

Installer maintenance (used by the installer and Lume's Install 'lume'
Command action):
  --add-to-path     add this command's folder to the user PATH
  --remove-from-path  remove this command's folder from the user PATH
  --path-status     report whether the folder is on the user PATH",
            unknown_option: "unknown option: {option} (see lume --help)",
            empty_path: "empty path",
            missing: "no such file or directory: {path}",
            no_app: "cannot find Lume next to this command ({dir}); reinstall Lume",
            spawn_failed: "could not start Lume: {error}",
            maintain_unavailable: "PATH maintenance is not supported on this system",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|item| item.to_string()).collect()
    }

    fn open_paths(list: &[&str]) -> Vec<String> {
        match parse(&args(list)).unwrap() {
            Command::Open { paths } => paths,
            other => panic!("expected Open, got {other:?}"),
        }
    }

    #[test]
    fn opens_several_paths_and_keeps_spaces_and_quotes() {
        assert_eq!(
            open_paths(&["a.md", "My Notes/b c.md", "it's \"quoted\".txt"]),
            vec!["a.md", "My Notes/b c.md", "it's \"quoted\".txt"],
        );
        assert_eq!(open_paths(&["."]), vec!["."]);
    }

    #[test]
    fn separator_ends_options_and_dash_alone_is_a_path() {
        assert_eq!(open_paths(&["--", "-a.md", "--help"]), vec!["-a.md", "--help"]);
        assert_eq!(open_paths(&["-"]), vec!["-"]);
        // The first path ends option parsing, matching the macOS script.
        assert_eq!(open_paths(&["a.md", "-h"]), vec!["a.md", "-h"]);
    }

    #[test]
    fn installer_maintenance_flags() {
        assert_eq!(parse(&args(&["--add-to-path"])).unwrap(), Command::AddToPath);
        assert_eq!(parse(&args(&["--remove-from-path"])).unwrap(), Command::RemoveFromPath);
        assert_eq!(parse(&args(&["--path-status"])).unwrap(), Command::PathStatus);
        // After a path they are ordinary arguments again.
        assert_eq!(open_paths(&["a.md", "--add-to-path"]), vec!["a.md", "--add-to-path"]);
    }

    #[test]
    fn help_and_version_come_first() {
        assert_eq!(parse(&args(&["-h"])).unwrap(), Command::Help);
        assert_eq!(parse(&args(&["--help"])).unwrap(), Command::Help);
        assert_eq!(parse(&args(&["-v"])).unwrap(), Command::Version);
        assert_eq!(parse(&args(&["--version"])).unwrap(), Command::Version);
        assert_eq!(parse(&args(&[])).unwrap(), Command::Open { paths: vec![] });
    }

    #[test]
    fn rejects_unknown_options_and_empty_paths() {
        assert_eq!(parse(&args(&["-x"])), Err(ParseError::UnknownOption("-x".into())));
        assert_eq!(parse(&args(&["--nope"])), Err(ParseError::UnknownOption("--nope".into())));
        assert_eq!(parse(&args(&[""])), Err(ParseError::EmptyPath));
        assert_eq!(parse(&args(&["--", ""])), Err(ParseError::EmptyPath));
    }

    #[test]
    fn relative_paths_resolve_against_the_working_directory() {
        let cwd = Path::new("/Users/demo/Project/lume");
        assert_eq!(
            resolve_paths(&args(&["a.md", "../b/ c.md"]), cwd),
            vec![cwd.join("a.md"), cwd.join("../b/ c.md")]
        );
        #[cfg(unix)]
        assert_eq!(resolve_paths(&args(&["/tmp/x"]), cwd), vec![PathBuf::from("/tmp/x")]);
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_stay_absolute() {
        let cwd = Path::new("C:\\Users\\demo");
        assert_eq!(
            resolve_paths(&args(&["C:\\Users\\demo\\a b.md", "D:\\x.md"]), cwd),
            vec![
                PathBuf::from("C:\\Users\\demo\\a b.md"),
                PathBuf::from("D:\\x.md")
            ]
        );
    }

    /// Never treat the command itself as the app: the installed layout has
    /// `bin\lume.exe` (the command) and `<install>\Lume.exe` (the app), and on
    /// Windows `bin\Lume.exe` resolves to the command too.
    #[test]
    fn never_returns_the_running_command_as_the_app() {
        let dir = std::env::temp_dir().join(format!("lume-cli-find-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let command = dir.join("lume.exe");
        std::fs::write(&command, "").unwrap();
        let found = find_app(&command, |path| path.is_file());
        assert_eq!(found, None, "the command must not launch itself");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finds_the_app_beside_the_command_or_one_level_up() {
        // Installed layout: <install>/bin/lume.exe next to <install>/Lume.exe.
        #[cfg(unix)]
        let installed = Path::new("/opt/lume/bin/lume");
        #[cfg(windows)]
        let installed = Path::new("C:\\Program Files\\Lume\\bin\\lume.exe");
        let candidates = app_candidates(installed);
        assert_eq!(candidates.len(), 4);
        assert_eq!(candidates[0].file_name().unwrap(), "Lume.exe");
        assert_eq!(candidates[2], installed.parent().unwrap().join("..").join("Lume.exe"));
        // The first existing candidate wins: the app one level up.
        let expected = candidates[2].clone();
        assert_eq!(find_app(installed, |path| path == expected), Some(expected));
        // Development layout: target/release/lume-cli next to target/release/lume.
        let dev = Path::new("/w/target/release/lume-cli");
        let dev_app = find_app(dev, |path| path.file_name().is_some_and(|name| name == "lume.exe"));
        assert_eq!(dev_app, Some(PathBuf::from("/w/target/release/lume.exe")));
        assert_eq!(find_app(dev, |_| false), None);
    }

    #[test]
    fn running_command_lives_in_some_folder() {
        let dir = command_dir_string().expect("the test binary has a path");
        assert!(!dir.is_empty());
    }

    #[test]
    fn chinese_ui_language_ids() {
        assert!(is_chinese(0x0804)); // zh-CN
        assert!(is_chinese(0x0404)); // zh-TW
        assert!(!is_chinese(0x0409)); // en-US
        assert!(!is_chinese(0x0411)); // ja-JP
    }

    #[test]
    fn messages_are_bilingual_and_name_their_placeholders() {
        let zh = messages(true);
        let en = messages(false);
        for (zh_text, en_text) in [
            (zh.usage, en.usage),
            (zh.unknown_option, en.unknown_option),
            (zh.empty_path, en.empty_path),
            (zh.missing, en.missing),
            (zh.no_app, en.no_app),
            (zh.spawn_failed, en.spawn_failed),
            (zh.maintain_unavailable, en.maintain_unavailable),
        ] {
            assert!(!zh_text.is_empty() && !en_text.is_empty());
            assert_ne!(zh_text, en_text);
        }
        assert!(zh.usage.contains("lume"));
        assert!(en.missing.contains("{path}"));
        assert!(zh.no_app.contains("{dir}"));
    }
}
