//! Encoding detection and binary probing for file reads and saves.

use std::fs;
use std::path::Path;

/// True when the probe contains a NUL byte, the same heuristic classify uses.
pub(super) fn probe_looks_binary(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8192);
    bytes[..probe_len].contains(&0u8)
}

/// Reads the first 8 KiB of an existing file so saves never clobber a binary or
/// UTF-16 file by accident.
pub(super) fn read_head(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    use std::io::Read;
    let mut handle = fs::File::open(path).map_err(|e| format!("无法打开文件（{e}）"))?;
    let mut head = vec![0u8; limit.min(8192) as usize];
    let mut read = 0usize;
    loop {
        match handle.read(&mut head[read..]) {
            Ok(0) => break,
            Ok(n) => {
                read += n;
                if read == head.len() {
                    break;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("无法读取文件（{e}）")),
        }
    }
    head.truncate(read);
    Ok(head)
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
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0u8) {
        return "binary".into();
    }
    "text".into()
}
