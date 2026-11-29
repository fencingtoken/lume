//! Editing the Windows user `PATH` value for the `lume` command.
//!
//! The installer runs `lume --add-to-path` (and the uninstaller
//! `lume --remove-from-path`), and the app's "Install 'lume' Command" action
//! runs the same command, so every path into this code is tested: plain string
//! work here, the registry read/write in `windows_path.rs`.

use std::path::{Path, PathBuf};

/// `<install>\\bin`: the folder holding the bundled `lume.exe`.
pub fn bin_dir(install: &Path) -> PathBuf {
    install.join("bin")
}

/// The command this install provides.
pub fn command_path(install: &Path) -> PathBuf {
    bin_dir(install).join("lume.exe")
}

/// The folder to put on PATH: where the running command lives.
pub fn command_dir(command: &Path) -> PathBuf {
    command.parent().map(|dir| dir.to_path_buf()).unwrap_or_default()
}

/// Normalise one PATH entry for comparison: surrounding quotes and trailing
/// separators removed, case folded (Windows paths are case-insensitive).
pub fn normalize(entry: &str) -> String {
    let mut text = entry.trim();
    // Strip separators outside quotes, then the quotes, then separators that
    // were inside them: `"C:\\Tools\\"` and `C:\\Tools` are one entry.
    for _ in 0..2 {
        text = text.trim_end_matches(['\\', '/']);
        if text.len() >= 2 && text.starts_with('"') && text.ends_with('"') {
            text = &text[1..text.len() - 1];
        }
    }
    text.to_lowercase()
}

/// Split a PATH value, keeping the original text of every entry.
pub fn entries(value: &str) -> impl Iterator<Item = &str> {
    value.split(';').filter(|entry| !entry.trim().is_empty())
}

/// True when `dir` is one of the PATH entries (any case, quoted, trailing
/// separator).
pub fn contains_path(value: &str, dir: &str) -> bool {
    let wanted = normalize(dir);
    entries(value).any(|entry| normalize(entry) == wanted)
}

/// PATH with `dir` appended when it is not already there. Returns the value
/// and whether it changed.
pub fn add_path(value: &str, dir: &str) -> (String, bool) {
    if contains_path(value, dir) {
        return (value.to_string(), false);
    }
    let trimmed = value.trim().trim_matches(';');
    if trimmed.is_empty() {
        return (dir.to_string(), true);
    }
    (format!("{trimmed};{dir}"), true)
}

/// PATH without `dir`; other entries keep their original text and order.
pub fn remove_path(value: &str, dir: &str) -> (String, bool) {
    let wanted = normalize(dir);
    let all: Vec<&str> = entries(value).collect();
    let kept: Vec<&str> = all.iter().copied().filter(|entry| normalize(entry) != wanted).collect();
    (kept.join(";"), kept.len() != all.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIR: &str = "C:\\Users\\demo\\AppData\\Local\\Lume\\bin";

    #[test]
    fn adds_entries_once_and_keeps_the_other_text() {
        let (value, changed) = add_path("C:\\Windows;C:\\Tools\\", DIR);
        assert!(changed);
        assert_eq!(value, format!("C:\\Windows;C:\\Tools\\;{DIR}"));
        // Adding again (any case, quoted, trailing separator) changes nothing.
        for existing in [value.clone(), value.to_uppercase(), format!("C:\\Windows;\"{DIR}\"\\")] {
            assert_eq!(add_path(&existing, DIR), (existing.clone(), false), "{existing}");
        }
        // An empty PATH becomes just the entry (no leading separator).
        assert_eq!(add_path("", DIR), (DIR.to_string(), true));
        assert_eq!(add_path(";;", DIR), (DIR.to_string(), true));
    }

    #[test]
    fn removes_entries_and_leaves_the_rest_in_order() {
        assert_eq!(remove_path("C:\\Windows;C:\\Tools", DIR), ("C:\\Windows;C:\\Tools".to_string(), false));
        assert_eq!(
            remove_path(&format!("C:\\Windows;{DIR};C:\\Tools"), DIR),
            ("C:\\Windows;C:\\Tools".to_string(), true)
        );
        // Quoted and trailing-separator spellings are the same entry.
        let quoted = format!("\"{DIR}\"\\");
        assert_eq!(remove_path(&format!("C:\\Tools;{quoted}"), DIR).0, "C:\\Tools");
        assert_eq!(remove_path(DIR, DIR), (String::new(), true));
        assert_eq!(remove_path("", DIR), (String::new(), false));
    }

    #[test]
    fn normalises_quotes_separators_and_case() {
        assert_eq!(normalize("  \"C:\\Tools\\\"  "), "c:\\tools");
        assert_eq!(normalize("C:/Tools"), "c:/tools");
        assert_eq!(normalize("/"), "");
    }

    #[test]
    fn command_lives_in_the_install_bin_folder() {
        let install = Path::new("C:\\Users\\demo\\AppData\\Local\\Lume");
        assert_eq!(bin_dir(install), install.join("bin"));
        assert_eq!(command_path(install), install.join("bin").join("lume.exe"));
        #[cfg(unix)]
        assert_eq!(command_dir(Path::new("/opt/lume/bin/lume.exe")), Path::new("/opt/lume/bin"));
        #[cfg(windows)]
        assert_eq!(command_dir(Path::new("C:\\Lume\\bin\\lume.exe")), Path::new("C:\\Lume\\bin"));
        assert!(contains_path(&format!("C:\\Windows;{DIR}"), DIR));
        assert!(!contains_path("C:\\Windows", DIR));
    }
}
