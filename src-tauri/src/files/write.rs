//! Atomic, scoped text saves with conflict detection.

use std::fs;
use std::path::Path;

use super::encoding::{probe_looks_binary, read_head};
use super::WriteResult;

const WRITE_LIMIT: u64 = 8 * 1024 * 1024;

fn modified_ms(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
fn validate_write(path: &Path, content: &str) -> Result<(), String> {
    if content.len() as u64 > WRITE_LIMIT {
        return Err(format!(
            "文件过大（{} bytes），文本编辑上限为 {} MiB",
            content.len(),
            WRITE_LIMIT / (1024 * 1024)
        ));
    }
    // A NUL byte cannot appear in valid UTF-8 text: treat it as binary input.
    if content.as_bytes().contains(&0u8) {
        return Err("只能保存 UTF-8 文本文件".into());
    }
    let metadata = fs::metadata(path).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    let head = read_head(path, metadata.len())?;
    if head.starts_with(&[0xFF, 0xFE]) || head.starts_with(&[0xFE, 0xFF]) {
        return Err("UTF-16 文件暂不支持编辑，请用外部编辑器修改".into());
    }
    if probe_looks_binary(&head) {
        return Err("该文件是二进制文件，无法以文本方式保存".into());
    }
    Ok(())
}

fn atomic_write(
    path: &Path,
    content: &str,
    permissions: Option<fs::Permissions>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "无法定位文件所在目录".to_string())?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let temp = parent.join(format!(".{name}.lume-{}-{unique}.tmp", std::process::id()));

    let write_result = (|| -> Result<(), String> {
        {
            use std::io::Write;
            let mut handle =
                fs::File::create(&temp).map_err(|e| format!("无法创建临时文件（{e}）"))?;
            handle
                .write_all(content.as_bytes())
                .map_err(|e| format!("无法写入文件（{e}）"))?;
            // Best effort: a crash after rename must not leave a half-written file.
            let _ = handle.sync_all();
        }
        if let Some(mode) = permissions {
            let _ = fs::set_permissions(&temp, mode);
        }
        fs::rename(&temp, path).map_err(|e| format!("无法替换文件（{e}）"))?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_result
}

#[tauri::command]
pub async fn fs_write(
    path: String,
    content: String,
    expected_mtime: Option<i64>,
) -> Result<WriteResult, String> {
    crate::blocking::run(move || fs_write_sync(path, content, expected_mtime)).await
}

pub(crate) fn fs_write_sync(
    path: String,
    content: String,
    expected_mtime: Option<i64>,
) -> Result<WriteResult, String> {
    let canonical = fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    crate::scope::require(&canonical)?;
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    if !metadata.is_file() {
        return Err("该路径不是文件".into());
    }
    validate_write(&canonical, &content)?;

    if let Some(expected) = expected_mtime {
        let current = modified_ms(&metadata);
        if (current - expected).abs() > 1 {
            return Err("CONFLICT: 文件已在磁盘上被修改，请重新加载后再保存".into());
        }
    }

    atomic_write(&canonical, &content, Some(metadata.permissions()))?;

    let updated = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    Ok(WriteResult {
        path: canonical.to_string_lossy().to_string(),
        mtime: modified_ms(&updated),
        size: content.len() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    // The command wrapper only forwards to the blocking pool; the tests call the
    // synchronous implementation directly.
    use super::fs_write_sync as fs_write;

    use super::super::read::fs_read_file_sync;
    use super::super::test_support::temp_dir;

    #[test]
    fn writes_utf8_text_inside_scope_and_reports_fresh_metadata() {
        let root = temp_dir("write");
        let path = root.join("note.md");
        fs::write(&path, "# old\n").unwrap();
        let before = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();

        let result = fs_write(
            path.to_string_lossy().to_string(),
            "# new\n\n你好\n".to_string(),
            Some(before.mtime),
        )
        .unwrap();
        assert_eq!(
            result.path,
            path.canonicalize().unwrap().to_string_lossy().to_string()
        );
        assert_eq!(result.size, "# new\n\n你好\n".len() as u64);
        assert_eq!(fs::read_to_string(&path).unwrap(), "# new\n\n你好\n");
        // No temp file is left behind by the atomic write.
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".lume-"))
            .collect();
        assert!(leftovers.is_empty(), "temp file survived the save");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_writes_outside_registered_workspaces() {
        let root = temp_dir("write-scope");
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-write-unregistered-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("secret.txt");
        fs::write(&outside_file, "top secret").unwrap();

        let result = fs_write(
            outside_file.to_string_lossy().to_string(),
            "overwritten".to_string(),
            None,
        );
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), "top secret");

        let inside_file = root.join("ok.txt");
        fs::write(&inside_file, "fine").unwrap();
        assert!(fs_write(
            inside_file.to_string_lossy().to_string(),
            "edited".to_string(),
            None
        )
        .is_ok());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn refuses_to_save_over_binary_or_utf16_files() {
        let root = temp_dir("write-binary");
        let binary = root.join("image.bin");
        fs::write(&binary, [0u8, 1, 2, 3, 0, 255]).unwrap();
        let binary_result = fs_write(
            binary.to_string_lossy().to_string(),
            "text".to_string(),
            None,
        );
        assert!(binary_result.is_err());

        let utf16 = root.join("utf16.txt");
        fs::write(&utf16, [0xFFu8, 0xFE, b'h', 0, b'i', 0]).unwrap();
        let utf16_result = fs_write(utf16.to_string_lossy().to_string(), "hi".to_string(), None);
        assert!(utf16_result.is_err());

        // NUL bytes in the submitted text are rejected even for a text file.
        let text = root.join("plain.txt");
        fs::write(&text, "hello").unwrap();
        assert!(fs_write(text.to_string_lossy().to_string(), "a\0b".to_string(), None).is_err());
        assert_eq!(fs::read_to_string(&text).unwrap(), "hello");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_expected_mtime_returns_a_typed_conflict() {
        let root = temp_dir("write-conflict");
        let path = root.join("draft.md");
        fs::write(&path, "one").unwrap();
        let first = fs_write(path.to_string_lossy().to_string(), "two".to_string(), None).unwrap();

        // The caller believes the file is still at its old mtime.
        let stale = fs_write(
            path.to_string_lossy().to_string(),
            "three".to_string(),
            Some(first.mtime - 5_000),
        );
        let error = stale.unwrap_err();
        assert!(error.starts_with("CONFLICT:"), "unexpected error: {error}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");

        // A matching mtime (read back from disk) is accepted.
        let current = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();
        assert!(fs_write(
            path.to_string_lossy().to_string(),
            "four".to_string(),
            Some(current.mtime)
        )
        .is_ok());
        let _ = fs::remove_dir_all(&root);
    }
}
