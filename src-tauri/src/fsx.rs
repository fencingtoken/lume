use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

const FULL_READ_LIMIT: u64 = 2 * 1024 * 1024;
const PARTIAL_READ: usize = 512 * 1024;
/// Upper bound for one text save. Larger files stay read-only previews.
const WRITE_LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub rel_path: String,
    pub kind: String,
    pub size: u64,
    pub is_symlink: bool,
    pub hidden: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub data_base64: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub kind: String,
    pub content: Option<String>,
    pub encoding: String,
    pub size: u64,
    pub truncated: bool,
    pub eol: String,
    pub lines: u32,
    pub mtime: i64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub path: String,
    pub mtime: i64,
    pub size: u64,
}

fn modified_ms(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// True when the probe contains a NUL byte, the same heuristic classify uses.
fn probe_looks_binary(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8192);
    bytes[..probe_len].contains(&0u8)
}

/// Reads the first 8 KiB of an existing file so saves never clobber a binary or
/// UTF-16 file by accident.
fn read_head(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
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

fn atomic_write(path: &Path, content: &str, permissions: Option<fs::Permissions>) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "无法定位文件所在目录".to_string())?;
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
            let mut handle = fs::File::create(&temp).map_err(|e| format!("无法创建临时文件（{e}）"))?;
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
pub fn fs_write(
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

fn build_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        let p = pattern.trim();
        if p.is_empty() {
            continue;
        }
        let candidates: [String; 2] = if p.contains('*') || p.contains('?') {
            [p.to_string(), p.to_string()]
        } else {
            [format!("**/{p}"), format!("**/{p}/**")]
        };
        for candidate in candidates {
            if let Ok(glob) = Glob::new(&candidate) {
                builder.add(glob);
            }
        }
    }
    builder.build().unwrap_or_else(|_| GlobSetBuilder::new().build().unwrap())
}

fn build_gitignore(root: &Path) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(root);
    let candidate = root.join(".gitignore");
    if candidate.is_file() {
        builder.add(candidate);
    }
    builder.build().ok()
}

fn is_ignored(
    path: &Path,
    root: &Path,
    globs: &GlobSet,
    gitignore: &Option<Gitignore>,
    is_dir: bool,
) -> bool {
    if globs.is_match(path) {
        return true;
    }
    if let Some(ga) = gitignore {
        if let Ok(rel) = path.strip_prefix(root) {
            let matched = ga.matched_path_or_any_parents(rel, is_dir);
            if matched.is_ignore() {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
pub fn fs_list_dir(
    workspace_path: String,
    rel_path: String,
    ignore: Vec<String>,
    show_ignored: bool,
) -> Result<Vec<FileNode>, String> {
    let root = super::workspace::canonical_dir(&workspace_path)?;
    crate::scope::require(&root)?;
    let target = if rel_path.trim().is_empty() || rel_path == "." {
        root.clone()
    } else {
        let candidate = root.join(rel_path.trim_start_matches('/'));
        candidate
            .canonicalize()
            .map_err(|e| format!("无法访问该目录（{e}）"))?
    };
    if !target.starts_with(&root) {
        return Err("目录越界".into());
    }

    let globs = build_globs(&ignore);
    let gitignore = build_gitignore(&root);

    let mut nodes: Vec<FileNode> = Vec::new();
    let entries = fs::read_dir(&target).map_err(|e| format!("无法读取目录（{e}）"))?;

    for entry in entries.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        let is_dir = file_type.is_dir();
        let is_symlink = file_type.is_symlink();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".DS_Store" && !show_ignored {
            continue;
        }
        if !show_ignored && is_ignored(&path, &root, &globs, &gitignore, is_dir) {
            continue;
        }
        // Follow symlinked directories only for metadata, never recurse automatically.
        let metadata = entry.metadata().ok();
        let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
        let rel = path
            .strip_prefix(&root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        nodes.push(FileNode {
            name: name.clone(),
            path: path.to_string_lossy().to_string(),
            rel_path: rel,
            kind: if is_dir { "dir".into() } else { "file".into() },
            size,
            is_symlink,
            hidden: name.starts_with('.'),
        });
    }

    nodes.sort_by(|a, b| {
        let a_dir = a.kind == "dir";
        let b_dir = b.kind == "dir";
        b_dir
            .cmp(&a_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(nodes)
}

fn detect_eol(text: &str) -> String {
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

fn classify(name: &str, bytes: &[u8]) -> String {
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

#[tauri::command]
pub fn fs_read_binary(path: String, max_bytes: Option<u64>) -> Result<BinaryFile, String> {
    use base64::Engine as _;
    let canonical = fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    crate::scope::require(&canonical)?;
    if !canonical.is_file() {
        return Err("该路径不是文件".into());
    }
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    let size = metadata.len();
    let limit = max_bytes.unwrap_or(64 * 1024 * 1024);
    if size > limit {
        return Err(format!("文件过大（{size} bytes），无法在内存中预览"));
    }
    let bytes = fs::read(&canonical).map_err(|e| format!("无法读取文件（{e}）"))?;
    let name = canonical
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mime = mime_guess::from_path(&canonical)
        .first_or_octet_stream()
        .to_string();
    Ok(BinaryFile {
        path: canonical.to_string_lossy().to_string(),
        name,
        size,
        mime,
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

#[tauri::command]
pub fn fs_read_file(path: String, max_bytes: Option<u64>) -> Result<FileContent, String> {
    let canonical = fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    crate::scope::require(&canonical)?;
    if !canonical.is_file() {
        return Err("该路径不是文件".into());
    }
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    let size = metadata.len();
    let name = canonical
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let limit = max_bytes.unwrap_or(FULL_READ_LIMIT).max(64 * 1024);
    let truncated = size > limit;
    let bytes = if truncated {
        let handle = fs::File::open(&canonical).map_err(|e| format!("无法打开文件（{e}）"))?;
        use std::io::Read;
        let mut buf = vec![0u8; PARTIAL_READ.min(limit as usize)];
        let mut reader = std::io::BufReader::new(handle);
        reader
            .read_exact(&mut buf)
            .or_else(|e| {
                if e.kind() == std::io::ErrorKind::UnexpectedEof {
                    Ok(())
                } else {
                    Err(e)
                }
            })
            .map_err(|e| format!("无法读取文件（{e}）"))?;
        buf
    } else {
        fs::read(&canonical).map_err(|e| format!("无法读取文件（{e}）"))?
    };

    let kind = classify(&name, &bytes);
    let mut encoding = "UTF-8".to_string();
    let mut content: Option<String> = None;
    let mut eol = "lf".to_string();
    let mut lines = 0u32;

    if kind == "text" {
        let mut detector = chardetng::EncodingDetector::new();
        detector.feed(&bytes, !truncated);
        let enc = detector.guess(None, true);
        encoding = enc.name().to_string();
        let (decoded, _) = enc.decode_with_bom_removal(&bytes);
        let text = decoded.to_string();
        lines = text.lines().count() as u32;
        eol = detect_eol(&text);
        content = Some(text);
    }

    Ok(FileContent {
        path: canonical.to_string_lossy().to_string(),
        name,
        rel_path: String::new(),
        kind,
        content,
        encoding,
        size,
        truncated,
        eol,
        lines,
        mtime,
    })
}

#[tauri::command]
pub fn fs_file_index(
    workspace_path: String,
    ignore: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let root: PathBuf = super::workspace::canonical_dir(&workspace_path)?;
    crate::scope::require(&root)?;
    let globs = build_globs(&ignore);
    let max = limit.unwrap_or(80_000);

    let mut out: Vec<String> = Vec::new();
    let prune_globs = globs.clone();
    let walker = ignore::WalkBuilder::new(&root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .follow_links(false)
        .max_depth(Some(48))
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name == ".git" || name == ".hg" || name == ".svn" {
                return false;
            }
            !prune_globs.is_match(entry.path())
        })
        .build();

    for entry in walker.flatten() {
        if out.len() >= max {
            break;
        }
        let path = entry.path();
        if path == root {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            continue;
        }
        if globs.is_match(path) {
            continue;
        }
        let rel = match path.strip_prefix(&root) {
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if rel.is_empty() || rel.starts_with(".git/") {
            continue;
        }
        out.push(rel);
    }
    out.sort();
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-fsx-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        crate::scope::register(&dir);
        dir
    }

    #[test]
    fn lists_dirs_first_and_applies_ignore_patterns() {
        let root = temp_dir("list");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/a.md"), "# hello").unwrap();
        fs::write(root.join("b.txt"), "b").unwrap();
        fs::create_dir_all(root.join("ignored")).unwrap();
        fs::write(root.join("ignored/c.txt"), "c").unwrap();
        fs::write(root.join("keep.txt"), "keep").unwrap();

        let nodes = fs_list_dir(
            root.to_string_lossy().to_string(),
            String::new(),
            vec!["ignored".to_string()],
            false,
        )
        .unwrap();
        let names: Vec<&str> = nodes.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(names.first().copied(), Some("docs"));
        assert!(names.contains(&"keep.txt"));
        assert!(!names.contains(&"ignored"));

        let ignored_visible = fs_list_dir(
            root.to_string_lossy().to_string(),
            String::new(),
            vec!["ignored".to_string()],
            true,
        )
        .unwrap();
        assert!(ignored_visible.iter().any(|node| node.name == "ignored"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn decodes_gbk_text() {
        let root = temp_dir("gbk");
        let path = root.join("legacy.txt");
        let mut file = fs::File::create(&path).unwrap();
        // "你好，世界！这是一个用于测试编码探测的中文文本。" encoded as GBK.
        let bytes: [u8; 48] = [
            0xC4, 0xE3, 0xBA, 0xC3, 0xA3, 0xAC, 0xCA, 0xC0, 0xBD, 0xE7, 0xA3, 0xA1, 0xD5, 0xE2,
            0xCA, 0xC7, 0xD2, 0xBB, 0xB8, 0xF6, 0xD3, 0xC3, 0xD3, 0xDA, 0xB2, 0xE2, 0xCA, 0xD4,
            0xB1, 0xE0, 0xC2, 0xEB, 0xCC, 0xBD, 0xB2, 0xE2, 0xB5, 0xC4, 0xD6, 0xD0, 0xCE, 0xC4,
            0xCE, 0xC4, 0xB1, 0xBE, 0xA1, 0xA3,
        ];
        file.write_all(&bytes).unwrap();
        drop(file);

        let content = fs_read_file(path.to_string_lossy().to_string(), None).unwrap();
        assert_eq!(content.kind, "text");
        assert_eq!(content.content.as_deref(), Some("你好，世界！这是一个用于测试编码探测的中文文本。"));
        assert_ne!(content.encoding, "UTF-8");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn truncates_very_large_text_files() {
        let root = temp_dir("large");
        let path = root.join("big.txt");
        let mut file = fs::File::create(&path).unwrap();
        let line = "abcdefghijklmnopqrstuvwxyz0123456789\n";
        for _ in 0..120_000 {
            file.write_all(line.as_bytes()).unwrap();
        }
        drop(file);

        let content = fs_read_file(path.to_string_lossy().to_string(), None).unwrap();
        assert!(content.truncated);
        assert!(content.size > 2 * 1024 * 1024);
        assert!(content.content.as_ref().map(|text| text.len()).unwrap_or(0) <= 512 * 1024);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_binary_files() {
        let root = temp_dir("binary");
        let path = root.join("image.bin");
        fs::write(&path, [0u8, 1, 2, 3, 0, 255, 128]).unwrap();
        let content = fs_read_file(path.to_string_lossy().to_string(), None).unwrap();
        assert_eq!(content.kind, "binary");
        assert!(content.content.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_to_read_files_outside_opened_workspaces() {
        let root = temp_dir("scope-inside");
        // Deliberately NOT registered through temp_dir()/scope::register.
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-unregistered-{}-{}",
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

        let result = fs_read_file(outside_file.to_string_lossy().to_string(), None);
        assert!(result.is_err());

        let inside_file = root.join("ok.txt");
        fs::write(&inside_file, "fine").unwrap();
        assert!(fs_read_file(inside_file.to_string_lossy().to_string(), None).is_ok());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn file_index_prunes_ignored_directories() {
        let root = temp_dir("index");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::write(root.join(".git/objects/blob"), "x").unwrap();
        fs::write(root.join(".gitignore"), "node_modules\n").unwrap();

        let files = fs_file_index(
            root.to_string_lossy().to_string(),
            vec!["node_modules".to_string()],
            Some(1_000),
        )
        .unwrap();
        assert!(files.contains(&"src/main.rs".to_string()));
        assert!(!files.iter().any(|path| path.starts_with("node_modules/")));
        assert!(!files.iter().any(|path| path.starts_with(".git/")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn writes_utf8_text_inside_scope_and_reports_fresh_metadata() {
        let root = temp_dir("write");
        let path = root.join("note.md");
        fs::write(&path, "# old\n").unwrap();
        let before = fs_read_file(path.to_string_lossy().to_string(), None).unwrap();

        let result = fs_write(
            path.to_string_lossy().to_string(),
            "# new\n\n你好\n".to_string(),
            Some(before.mtime),
        )
        .unwrap();
        assert_eq!(result.path, path.canonicalize().unwrap().to_string_lossy().to_string());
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
        assert!(fs_write(inside_file.to_string_lossy().to_string(), "edited".to_string(), None).is_ok());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn refuses_to_save_over_binary_or_utf16_files() {
        let root = temp_dir("write-binary");
        let binary = root.join("image.bin");
        fs::write(&binary, [0u8, 1, 2, 3, 0, 255]).unwrap();
        let binary_result = fs_write(binary.to_string_lossy().to_string(), "text".to_string(), None);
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
        let current = fs_read_file(path.to_string_lossy().to_string(), None).unwrap();
        assert!(fs_write(path.to_string_lossy().to_string(), "four".to_string(), Some(current.mtime)).is_ok());
        let _ = fs::remove_dir_all(&root);
    }
}
