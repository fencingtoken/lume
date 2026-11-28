//! Metadata-only probe used to tell Lume's own saves from external edits.
//!
//! The renderer compares a watcher batch with the writes it made itself. That
//! needs the current mtime and size of a few open files, never their content,
//! so this command only calls `metadata` and reads no bytes.

use serde::Serialize;
use std::fs;

/// Upper bound on paths per call; a watcher batch only asks about open tabs.
const STAT_CAP: usize = 256;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub path: String,
    /// Milliseconds since the epoch, truncated exactly like `fs_write` reports it.
    pub mtime: i64,
    pub size: u64,
}

#[tauri::command]
pub async fn fs_stat(paths: Vec<String>) -> Result<Vec<Option<FileStat>>, String> {
    crate::blocking::run(move || Ok(fs_stat_sync(paths))).await
}

/// One entry per requested path, in order. Missing, unreadable, out-of-scope
/// and non-file paths answer `None` instead of failing the whole batch.
pub(crate) fn fs_stat_sync(paths: Vec<String>) -> Vec<Option<FileStat>> {
    paths.into_iter().take(STAT_CAP).map(|path| stat_one(&path)).collect()
}

fn stat_one(path: &str) -> Option<FileStat> {
    let canonical = dunce::canonicalize(path.trim()).ok()?;
    if !crate::files::scope::is_readable_file(&canonical) {
        return None;
    }
    let metadata = fs::metadata(&canonical).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    Some(FileStat {
        path: canonical.to_string_lossy().to_string(),
        mtime,
        size: metadata.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::{path_str, temp_dir};
    use super::super::write::fs_write_sync;

    #[test]
    fn reports_the_same_mtime_and_size_as_a_save() {
        let dir = temp_dir("stat-save");
        let file = dir.join("a.txt");
        fs::write(&file, "old\n").unwrap();
        let saved = fs_write_sync(path_str(&file), "new text\n".into(), None).unwrap();
        let stats = fs_stat_sync(vec![path_str(&file)]);
        let stat = stats[0].as_ref().expect("file is in scope");
        assert_eq!(stat.mtime, saved.mtime);
        assert_eq!(stat.size, saved.size);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_out_of_scope_and_directories_answer_none_in_order() {
        let dir = temp_dir("stat-none");
        let file = dir.join("b.txt");
        fs::write(&file, "b").unwrap();
        let outside = std::env::temp_dir().join(format!("lume-stat-outside-{}.txt", std::process::id()));
        fs::write(&outside, "x").unwrap();
        let stats = fs_stat_sync(vec![
            path_str(&dir.join("missing.txt")),
            path_str(&outside),
            path_str(&dir),
            path_str(&file),
        ]);
        assert_eq!(stats.len(), 4);
        assert!(stats[0].is_none());
        assert!(stats[1].is_none());
        assert!(stats[2].is_none());
        assert_eq!(stats[3].as_ref().map(|stat| stat.size), Some(1));
        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&dir);
    }
}
