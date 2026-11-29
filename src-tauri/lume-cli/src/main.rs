//! The `lume` command on Windows: `lume [options] [path...]` opens files and
//! folders in the installed app (`bin/lume.exe` ships beside `Lume.exe` and the
//! installer puts `bin` on PATH). The macOS equivalent is the shell script in
//! `src-tauri/resources/bin/lume`.
//!
//! This process only validates the command line and starts the app; opening
//! the paths (and handing them to an already running window) is the app's job
//! (single-instance plugin + `open_request`). The installer (and Lume's
//! "Install 'lume' Command" action) also uses this binary to maintain the PATH
//! entry, so that logic is tested Rust instead of NSIS string handling.

use std::path::PathBuf;
use std::process::Command as Process;

use lume_cli::{
    command_dir_string, find_app, is_chinese, messages, parse, resolve_paths, Command, Messages,
    ParseError, EXIT_ERROR, EXIT_NOT_INSTALLED, EXIT_OK,
};

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    let text = messages(is_chinese_ui());
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    match parse(&args) {
        Ok(Command::Help) => {
            println!("{}", text.usage);
            EXIT_OK
        }
        Ok(Command::Version) => {
            println!("lume {}", env!("CARGO_PKG_VERSION"));
            EXIT_OK
        }
        Ok(Command::AddToPath) => maintain(true, &text),
        Ok(Command::RemoveFromPath) => maintain(false, &text),
        Ok(Command::PathStatus) => path_status(&text),
        Ok(Command::Open { paths }) => open(&paths, &text),
        Err(ParseError::UnknownOption(option)) => {
            eprintln!("lume: {}", text.unknown_option.replace("{option}", &option));
            EXIT_ERROR
        }
        Err(ParseError::EmptyPath) => {
            eprintln!("lume: {}", text.empty_path);
            EXIT_ERROR
        }
    }
}

/// Validate every path, then start the app with them as arguments (no paths
/// just brings the app to the front, like `open -a` on macOS).
fn open(paths: &[String], text: &Messages) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let resolved = resolve_paths(paths, &cwd);
    for path in &resolved {
        if !path.exists() {
            eprintln!("lume: {}", text.missing.replace("{path}", &path.display().to_string()));
            return EXIT_ERROR;
        }
    }
    let current = std::env::current_exe().unwrap_or_default();
    let Some(app) = find_app(&current, |candidate| candidate.is_file()) else {
        let dir = current.parent().unwrap_or(&current).display().to_string();
        eprintln!("lume: {}", text.no_app.replace("{dir}", &dir));
        return EXIT_ERROR;
    };
    match Process::new(&app).args(&resolved).spawn() {
        Ok(_) => EXIT_OK,
        Err(error) => {
            let message = text.spawn_failed.replace("{error}", &error.to_string());
            eprintln!("lume: {message}");
            EXIT_ERROR
        }
    }
}

/// `--add-to-path` / `--remove-from-path`: the Windows installer maintenance.
fn maintain(install: bool, text: &Messages) -> i32 {
    #[cfg(not(windows))]
    {
        eprintln!("lume: {}", text.maintain_unavailable);
        EXIT_ERROR
    }
    #[cfg(windows)]
    {
        let _ = text;
        let dir = match command_dir_string() {
            Some(dir) => dir,
            None => {
                eprintln!("lume: {}", messages(is_chinese_ui()).no_app.replace("{dir}", "?"));
                return EXIT_ERROR;
            }
        };
        let zh = is_chinese_ui();
        match lume_cli::windows_path::run(install, &dir, zh) {
            Ok(lume_cli::windows_path::Outcome::Changed | lume_cli::windows_path::Outcome::Unchanged) => EXIT_OK,
            Ok(lume_cli::windows_path::Outcome::NotInstalled) => EXIT_NOT_INSTALLED,
            Err(error) => {
                eprintln!("lume: {error}");
                EXIT_ERROR
            }
        }
    }
}

/// `--path-status`: exit 0 when the command's folder is on the user PATH.
fn path_status(text: &Messages) -> i32 {
    #[cfg(not(windows))]
    {
        eprintln!("lume: {}", text.maintain_unavailable);
        EXIT_ERROR
    }
    #[cfg(windows)]
    {
        let _ = text;
        let Some(dir) = command_dir_string() else {
            return EXIT_NOT_INSTALLED;
        };
        match lume_cli::windows_path::status(&dir, is_chinese_ui()) {
            Ok(true) => EXIT_OK,
            Ok(false) => EXIT_NOT_INSTALLED,
            Err(error) => {
                eprintln!("lume: {error}");
                EXIT_ERROR
            }
        }
    }
}

/// The macOS script picks the language from LC_ALL/LC_MESSAGES/LANG; on
/// Windows those are usually unset, so the UI language decides. LUME_LANG is
/// set by the app when it runs a maintenance command.
fn is_chinese_ui() -> bool {
    for key in ["LUME_LANG", "LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(value) = std::env::var_os(key) {
            let value = value.to_string_lossy();
            if value.trim().is_empty() {
                continue;
            }
            return value.to_ascii_lowercase().starts_with("zh");
        }
    }
    #[cfg(windows)]
    {
        return is_chinese(unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() });
    }
    #[cfg(not(windows))]
    false
}
