//! Read-only ZIP previews: list an archive and read single entries.
//!
//! Nothing is ever extracted to disk. Listings come from the central directory,
//! and every entry read stops at a caller-supplied output cap whatever sizes
//! the archive declares, so a crafted archive (a zip bomb, lying sizes, `../`
//! names) can neither exhaust memory nor touch the filesystem.

use std::fs;
use std::io::{BufReader, Read, Seek, SeekFrom};

use serde::Serialize;
use zip::result::ZipError;
use zip::ZipArchive;

/// Entries returned by a listing unless the caller asks for fewer or more.
const DEFAULT_MAX_ENTRIES: u32 = 5000;

/// Hard ceiling for one decompressed entry, whatever `max_bytes` asks for: the
/// same budget as a binary preview (`fs_read_binary`).
const MAX_ENTRY_BYTES: u64 = 64 * 1024 * 1024;

/// Largest central directory an archive may declare. The zip crate loads every
/// record up front (a few hundred bytes of memory each), so an archive that is
/// nothing but index could take gigabytes before anything is shown; real
/// archives with a few hundred thousand entries stay below this.
const MAX_CENTRAL_DIRECTORY: u64 = 32 * 1024 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntryInfo {
    /// Stored path, decoded as lossy UTF-8. It may contain `../` or start with
    /// `/`; it is only ever displayed and passed back to `zip_read_entry`.
    pub name: String,
    pub size: u64,
    pub compressed_size: u64,
    pub is_dir: bool,
    pub encrypted: bool,
    /// Local time from the DOS timestamp, `YYYY-MM-DDTHH:MM:SS`.
    pub modified: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZipListing {
    pub entries: Vec<ZipEntryInfo>,
    pub total_entries: u32,
    pub truncated: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntryData {
    pub name: String,
    /// Uncompressed size declared by the archive (not trusted for reading).
    pub size: u64,
    /// True when the output was cut at `max_bytes`.
    pub truncated: bool,
    pub mime: String,
    pub data_base64: String,
}

type Archive = ZipArchive<BufReader<fs::File>>;

fn read_error(error: impl std::fmt::Display) -> String {
    format!("Cannot read this archive ({error})")
}

/// The zip crate creates decompressors lazily, so a compression method that is
/// not compiled in (only deflate is) surfaces on the first read.
fn entry_read_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::Unsupported {
        format!("UNSUPPORTED: {error}")
    } else {
        read_error(error)
    }
}

fn le_u16(bytes: &[u8], at: usize) -> u64 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]]) as u64
}

fn le_u32(bytes: &[u8], at: usize) -> u64 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]) as u64
}

fn le_u64(bytes: &[u8], at: usize) -> u64 {
    let mut word = [0u8; 8];
    word.copy_from_slice(&bytes[at..at + 8]);
    u64::from_le_bytes(word)
}

/// Central-directory size declared by the end-of-central-directory record or
/// its ZIP64 variant, or `None` when none is found (the zip crate then
/// reports the archive as invalid).
fn declared_central_directory(file: &mut fs::File) -> Option<u64> {
    let size = file.metadata().ok()?.len();
    // The fixed record is 22 bytes, followed by a comment of up to 64 KiB.
    let tail_len = size.min(22 + u16::MAX as u64);
    file.seek(SeekFrom::Start(size - tail_len)).ok()?;
    let mut tail = vec![0u8; tail_len as usize];
    file.read_exact(&mut tail).ok()?;
    let at = (0..tail.len().saturating_sub(21)).rev().find(|&at| {
        &tail[at..at + 4] == b"PK\x05\x06"
            && at + 22 + le_u16(&tail, at + 20) as usize <= tail.len()
    })?;
    let directory = le_u32(&tail, at + 12);
    if directory != u64::from(u32::MAX) {
        return Some(directory);
    }
    // ZIP64: a 20-byte locator right before the record points at the real one.
    if at < 20 || &tail[at - 20..at - 16] != b"PK\x06\x07" {
        return None;
    }
    let mut record = [0u8; 56];
    file.seek(SeekFrom::Start(le_u64(&tail, at - 12))).ok()?;
    file.read_exact(&mut record).ok()?;
    if &record[..4] != b"PK\x06\x06" {
        return None;
    }
    Some(le_u64(&record, 40))
}

fn open_archive(path: &str) -> Result<Archive, String> {
    let canonical = dunce::canonicalize(path.trim()).map_err(read_error)?;
    crate::files::scope::require(&canonical)?;
    if !canonical.is_file() {
        return Err("This path is not a file".into());
    }
    let mut file = fs::File::open(&canonical).map_err(read_error)?;
    if declared_central_directory(&mut file).is_some_and(|size| size > MAX_CENTRAL_DIRECTORY) {
        return Err("TOO_LARGE: The archive index is too large to preview".into());
    }
    file.seek(SeekFrom::Start(0)).map_err(read_error)?;
    ZipArchive::new(BufReader::new(file)).map_err(read_error)
}

/// Stored names are shown as lossy UTF-8: macOS Archive Utility writes UTF-8
/// without the UTF-8 flag, which the zip crate would decode as CP437.
fn lossy_name(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw).into_owned()
}

fn format_dos_time(time: zip::DateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
        time.year(),
        time.month(),
        time.day(),
        time.hour(),
        time.minute(),
        time.second()
    )
}

#[tauri::command]
pub async fn zip_list(path: String, max_entries: Option<u32>) -> Result<ZipListing, String> {
    crate::blocking::run(move || zip_list_sync(path, max_entries)).await
}

pub(crate) fn zip_list_sync(path: String, max_entries: Option<u32>) -> Result<ZipListing, String> {
    let mut archive = open_archive(&path)?;
    let total = archive.len();
    let shown = total.min(max_entries.unwrap_or(DEFAULT_MAX_ENTRIES) as usize);
    let mut entries = Vec::with_capacity(shown);
    for index in 0..shown {
        // Raw access never decompresses; it only reads the entry's local header.
        let file = archive.by_index_raw(index).map_err(read_error)?;
        entries.push(ZipEntryInfo {
            name: lossy_name(file.name_raw()),
            size: file.size(),
            compressed_size: file.compressed_size(),
            is_dir: file.is_dir(),
            encrypted: file.encrypted(),
            modified: file.last_modified().map(format_dos_time),
        });
    }
    Ok(ZipListing {
        entries,
        total_entries: u32::try_from(total).unwrap_or(u32::MAX),
        truncated: total > shown,
    })
}

/// Index of the entry whose lossy name is `name`. UTF-8 names match the zip
/// crate's own index directly; the rest (unflagged UTF-8, legacy code pages)
/// need a scan of the raw names.
fn find_entry(archive: &mut Archive, name: &str) -> Result<usize, String> {
    if let Some(index) = archive.index_for_name(name) {
        let matches = archive
            .by_index_raw(index)
            .map(|file| lossy_name(file.name_raw()) == name)
            .unwrap_or(false);
        if matches {
            return Ok(index);
        }
    }
    for index in 0..archive.len() {
        let file = archive.by_index_raw(index).map_err(read_error)?;
        if lossy_name(file.name_raw()) == name {
            return Ok(index);
        }
    }
    Err(format!("NOT_FOUND: No entry named {name}"))
}

#[tauri::command]
pub async fn zip_read_entry(
    path: String,
    name: String,
    max_bytes: u64,
) -> Result<ZipEntryData, String> {
    crate::blocking::run(move || zip_read_entry_sync(path, name, max_bytes)).await
}

pub(crate) fn zip_read_entry_sync(
    path: String,
    name: String,
    max_bytes: u64,
) -> Result<ZipEntryData, String> {
    use base64::Engine as _;
    let mut archive = open_archive(&path)?;
    let index = find_entry(&mut archive, &name)?;
    let (size, encrypted) = {
        let raw = archive.by_index_raw(index).map_err(read_error)?;
        (raw.size(), raw.encrypted())
    };
    if encrypted {
        return Err("ENCRYPTED: This entry is password-protected".into());
    }
    let mut entry = archive.by_index(index).map_err(|error| match error {
        ZipError::UnsupportedArchive(detail) => format!("UNSUPPORTED: {detail}"),
        ZipError::CompressionMethodNotSupported(method) => {
            format!("UNSUPPORTED: Compression method {method} is not supported")
        }
        other => read_error(other),
    })?;
    // The declared size is only a hint: output stops at the cap whatever the
    // archive claims, so a zip bomb costs at most `cap` bytes of memory.
    let cap = max_bytes.min(MAX_ENTRY_BYTES);
    let mut data = Vec::with_capacity(size.min(cap).min(1024 * 1024) as usize);
    (&mut entry)
        .take(cap)
        .read_to_end(&mut data)
        .map_err(entry_read_error)?;
    let truncated = if data.len() as u64 == cap {
        let mut probe = [0u8; 1];
        entry.read(&mut probe).map_err(entry_read_error)? > 0
    } else {
        false
    };
    Ok(ZipEntryData {
        mime: mime_guess::from_path(&name)
            .first_or_octet_stream()
            .to_string(),
        name,
        size,
        truncated,
        data_base64: base64::engine::general_purpose::STANDARD.encode(&data),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use zip::write::SimpleFileOptions;

    fn temp_dir(name: &str, register: bool) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-archive-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        if register {
            crate::files::scope::register(&dir);
        }
        dir
    }

    const BOMB_BYTES: usize = 16 * 1024 * 1024;

    /// docs/, docs/readme.md (deflated), ../evil.txt (stored), bomb.bin
    /// (16 MiB of zeros that deflate to a few KiB) and a non-ASCII name.
    fn build_archive(path: &Path) {
        let mut writer = zip::ZipWriter::new(fs::File::create(path).unwrap());
        let when = zip::DateTime::from_date_and_time(2024, 5, 6, 7, 8, 10).unwrap();
        let deflated = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .last_modified_time(when);
        let stored = deflated.compression_method(zip::CompressionMethod::Stored);
        writer.add_directory("docs/", deflated).unwrap();
        writer.start_file("docs/readme.md", deflated).unwrap();
        writer.write_all(b"# Hello archive\n").unwrap();
        writer.start_file("../evil.txt", stored).unwrap();
        writer.write_all(b"not extracted").unwrap();
        writer.start_file("bomb.bin", deflated).unwrap();
        writer.write_all(&vec![0u8; BOMB_BYTES]).unwrap();
        writer.start_file("笔记.txt", stored).unwrap();
        writer.write_all("你好".as_bytes()).unwrap();
        writer.finish().unwrap();
    }

    /// Rewrites one u16 field in every local header (at `local`) and
    /// central-directory record (at `central`).
    fn patch_headers(bytes: &mut [u8], local: usize, central: usize, edit: impl Fn(u16) -> u16) {
        for at in 0..bytes.len().saturating_sub(12) {
            let offset = match &bytes[at..at + 4] {
                b"PK\x03\x04" => local,
                b"PK\x01\x02" => central,
                _ => continue,
            };
            let value = u16::from_le_bytes([bytes[at + offset], bytes[at + offset + 1]]);
            bytes[at + offset..at + offset + 2].copy_from_slice(&edit(value).to_le_bytes());
        }
    }

    /// Sets and clears general-purpose flag bits (local +6, central +8).
    fn patch_flags(bytes: &mut [u8], set: u16, clear: u16) {
        patch_headers(bytes, 6, 8, |flags| (flags | set) & !clear);
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    fn decoded(data: &ZipEntryData) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(&data.data_base64)
            .unwrap()
    }

    #[test]
    fn lists_the_central_directory_with_a_cap() {
        let root = temp_dir("list", true);
        let archive = root.join("bundle.zip");
        build_archive(&archive);

        let listing = zip_list_sync(text(&archive), None).unwrap();
        assert_eq!(listing.total_entries, 5);
        assert!(!listing.truncated);
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "docs/",
                "docs/readme.md",
                "../evil.txt",
                "bomb.bin",
                "笔记.txt"
            ]
        );
        assert!(listing.entries[0].is_dir);
        let bomb = &listing.entries[3];
        assert_eq!(bomb.size, BOMB_BYTES as u64);
        assert!(bomb.compressed_size < 1024 * 1024);
        assert!(!bomb.encrypted);
        assert_eq!(bomb.modified.as_deref(), Some("2024-05-06T07:08:10"));

        let capped = zip_list_sync(text(&archive), Some(2)).unwrap();
        assert_eq!(capped.entries.len(), 2);
        assert_eq!(capped.total_entries, 5);
        assert!(capped.truncated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_entries_with_a_hard_output_cap() {
        let root = temp_dir("read", true);
        let archive = root.join("bundle.zip");
        build_archive(&archive);
        let path = text(&archive);

        let readme = zip_read_entry_sync(path.clone(), "docs/readme.md".into(), 1024).unwrap();
        assert_eq!(decoded(&readme), b"# Hello archive\n");
        assert!(!readme.truncated);
        assert_eq!(readme.mime, "text/markdown");

        // A traversal name is only data: reading it never writes to disk.
        let evil = zip_read_entry_sync(path.clone(), "../evil.txt".into(), 1024).unwrap();
        assert_eq!(decoded(&evil), b"not extracted");
        assert!(!root.parent().unwrap().join("evil.txt").exists());

        // The bomb stops at max_bytes whatever it inflates to.
        let bomb = zip_read_entry_sync(path.clone(), "bomb.bin".into(), 1024 * 1024).unwrap();
        assert_eq!(decoded(&bomb).len(), 1024 * 1024);
        assert!(bomb.truncated);
        assert_eq!(bomb.size, BOMB_BYTES as u64);
        // An exact fit is complete, and huge requests are clamped, not trusted.
        let exact = zip_read_entry_sync(path.clone(), "bomb.bin".into(), BOMB_BYTES as u64);
        assert!(!exact.unwrap().truncated);
        let whole = zip_read_entry_sync(path.clone(), "bomb.bin".into(), u64::MAX).unwrap();
        assert_eq!(decoded(&whole).len(), BOMB_BYTES);

        let missing = zip_read_entry_sync(path, "nope.txt".into(), 10).unwrap_err();
        assert!(missing.starts_with("NOT_FOUND:"), "{missing}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_encrypted_entries_and_reads_unflagged_utf8_names() {
        let root = temp_dir("flags", true);
        let source = root.join("source.zip");
        build_archive(&source);
        let original = fs::read(&source).unwrap();

        let mut locked = original.clone();
        patch_flags(&mut locked, 0x0001, 0);
        let encrypted = root.join("locked.zip");
        fs::write(&encrypted, &locked).unwrap();
        let listing = zip_list_sync(text(&encrypted), None).unwrap();
        assert!(listing.entries.iter().all(|entry| entry.encrypted));
        let error = zip_read_entry_sync(text(&encrypted), "../evil.txt".into(), 64).unwrap_err();
        assert!(error.starts_with("ENCRYPTED:"), "{error}");

        // Methods that are not compiled in (bzip2 = 12) fail with a typed error.
        let mut bzip = original.clone();
        patch_headers(&mut bzip, 8, 10, |_| 12);
        let unsupported = root.join("bzip.zip");
        fs::write(&unsupported, &bzip).unwrap();
        let error = zip_read_entry_sync(text(&unsupported), "../evil.txt".into(), 64).unwrap_err();
        assert!(error.starts_with("UNSUPPORTED:"), "{error}");

        // macOS Archive Utility stores UTF-8 names without the UTF-8 flag.
        let mut unflagged = original;
        patch_flags(&mut unflagged, 0, 0x0800);
        let mac = root.join("mac.zip");
        fs::write(&mac, &unflagged).unwrap();
        let names = zip_list_sync(text(&mac), None).unwrap();
        assert_eq!(names.entries[4].name, "笔记.txt");
        let note = zip_read_entry_sync(text(&mac), "笔记.txt".into(), 64).unwrap();
        assert_eq!(decoded(&note), "你好".as_bytes());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_oversized_indexes_and_paths_outside_the_workspaces() {
        let root = temp_dir("guard", true);
        let source = root.join("source.zip");
        build_archive(&source);
        let mut bytes = fs::read(&source).unwrap();
        let eocd = bytes.len() - 22;
        assert_eq!(&bytes[eocd..eocd + 4], b"PK\x05\x06");
        bytes[eocd + 12..eocd + 16].copy_from_slice(&0x7FFF_FFFFu32.to_le_bytes());
        let inflated = root.join("index-bomb.zip");
        fs::write(&inflated, &bytes).unwrap();
        let error = zip_list_sync(text(&inflated), None).unwrap_err();
        assert!(error.starts_with("TOO_LARGE:"), "{error}");

        let outside = temp_dir("guard-outside", false);
        let foreign = outside.join("foreign.zip");
        build_archive(&foreign);
        assert!(zip_list_sync(text(&foreign), None).is_err());
        assert!(zip_read_entry_sync(text(&foreign), "../evil.txt".into(), 64).is_err());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
