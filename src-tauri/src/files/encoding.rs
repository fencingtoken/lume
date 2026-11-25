//! Encoding detection and binary probing for file reads and saves.

use std::fs;
use std::path::Path;

/// True when the first 8 KiB contain a NUL byte. Shared by reads (classify)
/// and saves so both sides agree on what counts as binary.
pub(super) fn probe_looks_binary(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8192);
    bytes[..probe_len].contains(&0u8)
}

/// Reads at most `limit` bytes from the start of a file. Reads use it for
/// previews and saves to inspect the file they replace (binary or UTF-16
/// content, BOM, line endings); the bound holds even if the file grows after
/// its size was read.
pub(super) fn read_prefix(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    use std::io::Read;
    let handle = fs::File::open(path).map_err(|e| format!("无法打开文件（{e}）"))?;
    // Size the buffer from the open file so a large read is not regrown.
    let expected = handle.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut bytes = Vec::with_capacity(expected.min(limit) as usize);
    handle
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法读取文件（{e}）"))?;
    Ok(bytes)
}

pub(super) fn detect_eol(text: &str) -> String {
    let crlf = text.matches("\r\n").count();
    if crlf == 0 {
        "lf".into()
    } else {
        let lf = text.matches('\n').count();
        if lf == crlf {
            "crlf".into()
        } else {
            "mixed".into()
        }
    }
}

pub(super) fn classify(name: &str, bytes: &[u8]) -> String {
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "ico" | "tif" | "tiff"
    ) {
        return "image".into();
    }
    if ext == "svg" {
        return "image".into();
    }
    if ext == "pdf" {
        return "pdf".into();
    }
    // UTF-16 text contains NUL bytes; recognise the BOM before the binary probe.
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return "text".into();
    }
    if probe_looks_binary(bytes) {
        return "binary".into();
    }
    "text".into()
}
