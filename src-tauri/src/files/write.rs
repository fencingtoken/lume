//! Atomic, scoped text saves with conflict detection.

use std::borrow::Cow;
use std::fs;
use std::path::Path;

use super::encoding::{probe_looks_binary, read_prefix};
use super::WriteResult;

const WRITE_LIMIT: u64 = 8 * 1024 * 1024;
const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

fn modified_ms(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Layout of the bytes a save replaces that the editor cannot represent.
struct DiskFormat {
    bom: bool,
    crlf: bool,
}

/// True when the text has line breaks and every one of them is CRLF.
fn is_consistent_crlf(bytes: &[u8]) -> bool {
    let mut breaks = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            if index == 0 || bytes[index - 1] != b'\r' {
                return false;
            }
            breaks += 1;
        }
    }
    breaks > 0
}

fn validate_write(path: &Path, content: &str, size: u64) -> Result<DiskFormat, String> {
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
    // Any file the editor can open in full fits the limit; a larger one only
    // gets the BOM and binary probes below.
    let existing = read_prefix(path, size.min(WRITE_LIMIT))?;
    if existing.starts_with(&[0xFF, 0xFE]) || existing.starts_with(&[0xFE, 0xFF]) {
        return Err("UTF-16 文件暂不支持编辑，请用外部编辑器修改".into());
    }
    if probe_looks_binary(&existing) {
        return Err("该文件是二进制文件，无法以文本方式保存".into());
    }
    Ok(DiskFormat {
        bom: existing.starts_with(UTF8_BOM),
        // Only a complete read can prove that every line ends in CRLF.
        crlf: existing.len() as u64 >= size && is_consistent_crlf(&existing),
    })
}

/// Re-applies the existing file's BOM and CRLF line endings. The reader hides a
/// UTF-8 BOM and CodeMirror joins lines with "\n", so without this every save
/// would drop the BOM and turn a CRLF file into LF, rewriting each line for
/// git. Text that already carries "\r" (search and replace edits the raw
/// content) is trusted as is.
fn encode_for_disk<'a>(content: &'a str, format: &DiskFormat) -> Cow<'a, [u8]> {
    let restore_crlf = format.crlf && !content.contains('\r');
    let restore_bom = format.bom && !content.starts_with('\u{FEFF}');
    if !restore_crlf && !restore_bom {
        return Cow::Borrowed(content.as_bytes());
    }
    let text: Cow<'_, str> = if restore_crlf {
        Cow::Owned(content.replace('\n', "\r\n"))
    } else {
        Cow::Borrowed(content)
    };
    let mut bytes = Vec::with_capacity(text.len() + UTF8_BOM.len());
    if restore_bom {
        bytes.extend_from_slice(UTF8_BOM);
    }
    bytes.extend_from_slice(text.as_bytes());
    Cow::Owned(bytes)
}

fn atomic_write(
    path: &Path,
    bytes: &[u8],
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
            let mut options = fs::OpenOptions::new();
            // create_new (O_EXCL) never reuses or follows whatever already sits
            // at the temp name, such as a planted symlink.
            options.write(true).create_new(true);
            #[cfg(unix)]
            if let Some(mode) = permissions.as_ref() {
                use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
                // Start from the original mode so a private file never exists as
                // a world-readable temp copy, even briefly.
                options.mode(mode.mode() & 0o777);
            }
            let mut handle = options
                .open(&temp)
                .map_err(|e| format!("无法创建临时文件（{e}）"))?;
            handle
                .write_all(bytes)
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
    let canonical = dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    // Saves need a workspace: a read grant (dependency source) stays read-only.
    crate::files::scope::require_workspace(&canonical)?;
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    if !metadata.is_file() {
        return Err("该路径不是文件".into());
    }
    let format = validate_write(&canonical, &content, metadata.len())?;

    if let Some(expected) = expected_mtime {
        let current = modified_ms(&metadata);
        if (current - expected).abs() > 1 {
            return Err("CONFLICT: 文件已在磁盘上被修改，请重新加载后再保存".into());
        }
    }

    let bytes = encode_for_disk(&content, &format);
    atomic_write(&canonical, &bytes, Some(metadata.permissions()))?;
    // Our own save: drop a cached dirty flag for that checkout now instead of
    // waiting for the watcher round-trip, which can lag behind a quick reopen.
    crate::git::worktree_cache_invalidate_paths([canonical.as_path()]);

    let updated = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    Ok(WriteResult {
        path: canonical.to_string_lossy().to_string(),
        mtime: modified_ms(&updated),
        size: bytes.len() as u64,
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
            dunce::canonicalize(&path).unwrap().to_string_lossy().to_string()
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
    fn refuses_to_save_read_granted_files() {
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-write-granted-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        let granted = outside.join("print.go");
        let registered = outside.join("scan.go");
        fs::write(&granted, "package fmt").unwrap();
        fs::write(&registered, "package fmt").unwrap();
        crate::files::scope::grant_read(&granted);
        // fs_grant_read used to register the file like a workspace root.
        crate::files::scope::register(&registered);

        for path in [&granted, &registered] {
            assert!(fs_read_file_sync(path.to_string_lossy().to_string(), None).is_ok());
            let result = fs_write(path.to_string_lossy().to_string(), "x".into(), None);
            assert!(result.is_err(), "a read grant must not allow saves");
            assert_eq!(fs::read_to_string(path).unwrap(), "package fmt");
        }
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn keeps_utf8_bom_and_crlf_line_endings() {
        let root = temp_dir("write-format");
        let bom = root.join("bom.cs");
        fs::write(&bom, b"\xEF\xBB\xBFclass A {}\n").unwrap();
        let read = fs_read_file_sync(bom.to_string_lossy().to_string(), None).unwrap();
        // The reader hides the BOM, so the editor saves text without it.
        assert_eq!(read.content.as_deref(), Some("class A {}\n"));
        let saved = fs_write(
            bom.to_string_lossy().to_string(),
            "class B {}\n".into(),
            None,
        )
        .unwrap();
        assert_eq!(fs::read(&bom).unwrap(), b"\xEF\xBB\xBFclass B {}\n");
        assert_eq!(saved.size, 14);

        // CodeMirror hands back \n-joined text; a CRLF file must stay CRLF.
        let crlf = root.join("win.txt");
        fs::write(&crlf, "one\r\ntwo\r\n").unwrap();
        fs_write(
            crlf.to_string_lossy().to_string(),
            "one\ntwo\nthree\n".into(),
            None,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(&crlf).unwrap(),
            "one\r\ntwo\r\nthree\r\n"
        );
        // Text that already carries \r (search and replace) is written as is.
        fs_write(crlf.to_string_lossy().to_string(), "a\r\nb\n".into(), None).unwrap();
        assert_eq!(fs::read_to_string(&crlf).unwrap(), "a\r\nb\n");

        // LF and mixed files are left alone.
        let lf = root.join("unix.txt");
        fs::write(&lf, "one\ntwo\n").unwrap();
        fs_write(lf.to_string_lossy().to_string(), "x\ny\n".into(), None).unwrap();
        assert_eq!(fs::read_to_string(&lf).unwrap(), "x\ny\n");
        let mixed = root.join("mixed.txt");
        fs::write(&mixed, "one\r\ntwo\n").unwrap();
        fs_write(mixed.to_string_lossy().to_string(), "x\ny\n".into(), None).unwrap();
        assert_eq!(fs::read_to_string(&mixed).unwrap(), "x\ny\n");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(unix)]
    fn save_preserves_file_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("write-perms");
        let path = root.join("secret.env");
        fs::write(&path, "A=1\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs_write(path.to_string_lossy().to_string(), "A=2\n".into(), None).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(fs::read_to_string(&path).unwrap(), "A=2\n");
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
