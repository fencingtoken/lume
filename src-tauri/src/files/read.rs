//! Scoped directory listings and file reads.

use globset::{Glob, GlobSet, GlobSetBuilder};
use std::fs;
use std::path::{Path, PathBuf};

use super::encoding::{classify, detect_eol, read_prefix};
use super::ignore_rules;
use super::{BinaryFile, DiffStats, FileContent, FileNode};

const FULL_READ_LIMIT: u64 = 2 * 1024 * 1024;
const PARTIAL_READ: usize = 512 * 1024;

/// Decodes file bytes without their BOM. A truncated read may end inside a
/// multi-byte character; decoding it as an unfinished stream drops that
/// fragment instead of ending the preview with U+FFFD.
fn decode_text(encoding: &'static encoding_rs::Encoding, bytes: &[u8], truncated: bool) -> String {
    if !truncated {
        return encoding.decode_with_bom_removal(bytes).0.into_owned();
    }
    let mut decoder = encoding.new_decoder_with_bom_removal();
    let capacity = decoder
        .max_utf8_buffer_length(bytes.len())
        .unwrap_or(bytes.len());
    let mut text = String::with_capacity(capacity);
    let _ = decoder.decode_to_string(bytes, &mut text, false);
    text
}

/// Shared with the file watcher, so a change is dropped exactly when the tree
/// would hide the path it touches.
pub(crate) fn build_globs(patterns: &[String]) -> GlobSet {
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
    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().unwrap())
}

/// `rel` is workspace-relative on purpose: matched against an absolute path,
/// the `**/build/**` glob of a "build" pattern also matches every ancestor, so
/// a workspace that lives in ~/build/app would list and index nothing.
/// The git rules come from the listed folder's chain (see `ignore_rules`); its
/// ancestors are listed, so only the entry itself needs to be tested.
fn is_ignored(
    rel: &str,
    globs: &GlobSet,
    rules: &(ignore_rules::Outer, ignore_rules::Chain),
    is_dir: bool,
) -> bool {
    globs.is_match(rel) || ignore_rules::hidden(&rules.0, &rules.1, rel, is_dir)
}
#[tauri::command]
pub async fn fs_list_dir(
    workspace_path: String,
    rel_path: String,
    ignore: Vec<String>,
    show_ignored: bool,
) -> Result<Vec<FileNode>, String> {
    crate::blocking::run(move || fs_list_dir_sync(workspace_path, rel_path, ignore, show_ignored))
        .await
}

pub(crate) fn fs_list_dir_sync(
    workspace_path: String,
    rel_path: String,
    ignore: Vec<String>,
    show_ignored: bool,
) -> Result<Vec<FileNode>, String> {
    let root = crate::workspace::canonical_dir(&workspace_path)?;
    crate::files::scope::require(&root)?;
    let target = if rel_path.trim().is_empty() || rel_path == "." {
        root.clone()
    } else {
        let candidate = root.join(rel_path.trim_start_matches('/'));
        dunce::canonicalize(&candidate).map_err(|e| format!("无法访问该目录（{e}）"))?
    };
    if !target.starts_with(&root) {
        return Err("目录越界".into());
    }

    let globs = build_globs(&ignore);
    let rules = if show_ignored {
        Default::default()
    } else {
        let folder = target.strip_prefix(&root).unwrap_or(Path::new(""));
        (
            ignore_rules::outer_rules(&root),
            ignore_rules::chain_for(&root, &folder.to_string_lossy().replace('\\', "/")),
        )
    };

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
        // `target` is canonical and inside `root`, so its entries always strip.
        let Ok(relative) = path.strip_prefix(&root) else {
            continue;
        };
        let rel = relative.to_string_lossy().replace('\\', "/");
        if !show_ignored && is_ignored(&rel, &globs, &rules, is_dir) {
            continue;
        }
        // DirEntry::metadata does not traverse symlinks, so a link reports its
        // own size and is never recursed into.
        let metadata = entry.metadata().ok();
        let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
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

    // Folders first, then case-insensitive names. The key is computed once per
    // entry instead of lowercasing both names in every comparison.
    nodes.sort_by_cached_key(|node| (node.kind != "dir", node.name.to_lowercase()));
    Ok(nodes)
}
#[tauri::command]
pub async fn fs_read_binary(path: String, max_bytes: Option<u64>) -> Result<BinaryFile, String> {
    crate::blocking::run(move || fs_read_binary_sync(path, max_bytes)).await
}

pub(crate) fn fs_read_binary_sync(
    path: String,
    max_bytes: Option<u64>,
) -> Result<BinaryFile, String> {
    use base64::Engine as _;
    let canonical = dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    crate::files::scope::require_readable_file(&canonical)?;
    if !canonical.is_file() {
        return Err("该路径不是文件".into());
    }
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    let size = metadata.len();
    let limit = max_bytes.unwrap_or(64 * 1024 * 1024);
    if size > limit {
        return Err(format!("文件过大（{size} bytes），无法在内存中预览"));
    }
    // One byte past the limit detects a file that grew after its size was read.
    let bytes = read_prefix(&canonical, limit.saturating_add(1))?;
    if bytes.len() as u64 > limit {
        return Err(format!(
            "文件过大（{} bytes），无法在内存中预览",
            bytes.len()
        ));
    }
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
pub async fn fs_read_file(path: String, max_bytes: Option<u64>) -> Result<FileContent, String> {
    crate::blocking::run(move || fs_read_file_sync(path, max_bytes)).await
}

pub(crate) fn fs_read_file_sync(
    path: String,
    max_bytes: Option<u64>,
) -> Result<FileContent, String> {
    let canonical = dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该文件（{e}）"))?;
    crate::files::scope::require_readable_file(&canonical)?;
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
    let partial = PARTIAL_READ.min(limit as usize);
    // Reads are bounded by the bytes actually read, not by the earlier size: a
    // file that shrank must not keep zero padding (read as binary), and one that
    // grew past the limit must be reported truncated, because the editor only
    // lets complete files be saved.
    let budget = if size > limit {
        partial as u64
    } else {
        limit.saturating_add(1)
    };
    let mut bytes = read_prefix(&canonical, budget)?;
    let truncated = size > limit || bytes.len() as u64 > limit;
    if truncated {
        bytes.truncate(partial);
    }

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
        let text = decode_text(enc, &bytes, truncated);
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

/// Line additions/deletions between two arbitrary files, read under the same
/// scope and size rules as fs_read_file. Used by the read-only file compare
/// view so the two texts never travel to the renderer just to be counted.
#[tauri::command]
pub async fn fs_diff_stats(left_path: String, right_path: String) -> Result<DiffStats, String> {
    crate::blocking::run(move || fs_diff_stats_sync(left_path, right_path)).await
}

pub(crate) fn fs_diff_stats_sync(
    left_path: String,
    right_path: String,
) -> Result<DiffStats, String> {
    let left = fs_read_file_sync(left_path, None)?;
    let right = fs_read_file_sync(right_path, None)?;
    let (Some(left_text), Some(right_text)) = (left.content.as_deref(), right.content.as_deref())
    else {
        return Ok(DiffStats::default());
    };
    if left.kind != "text" || right.kind != "text" || left.truncated || right.truncated {
        return Ok(DiffStats::default());
    }
    let stats = crate::text_stats::line_stats(left_text, right_text);
    Ok(DiffStats {
        additions: stats.additions,
        deletions: stats.deletions,
    })
}

#[tauri::command]
pub async fn fs_file_index(
    workspace_path: String,
    ignore: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    crate::blocking::run(move || fs_file_index_sync(workspace_path, ignore, limit)).await
}

pub(crate) fn fs_file_index_sync(
    workspace_path: String,
    ignore: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let root: PathBuf = crate::workspace::canonical_dir(&workspace_path)?;
    crate::files::scope::require(&root)?;
    let globs = build_globs(&ignore);
    let max = limit.unwrap_or(80_000);

    let mut out: Vec<String> = Vec::new();
    let prune_globs = globs.clone();
    let prune_root = root.clone();
    let outer = ignore_rules::OuterFilter::new(&root);
    let walker = ignore_rules::git_walk(&root)
        .follow_links(false)
        .max_depth(Some(48))
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if outer.hides(entry.path(), is_dir) {
                return false;
            }
            if !is_dir {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name == ".git" || name == ".hg" || name == ".svn" {
                return false;
            }
            // Workspace-relative, like the explorer (see is_ignored).
            let relative = entry
                .path()
                .strip_prefix(&prune_root)
                .unwrap_or(entry.path());
            !prune_globs.is_match(relative)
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
        let relative = match path.strip_prefix(&root) {
            Ok(relative) => relative,
            Err(_) => continue,
        };
        if globs.is_match(relative) {
            continue;
        }
        let rel = relative.to_string_lossy().replace('\\', "/");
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

    use super::super::test_support::{path_str, temp_dir};
    use std::io::Write;

    #[test]
    fn lists_dirs_first_and_applies_ignore_patterns() {
        let root = temp_dir("list");
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/a.md"), "# hello").unwrap();
        fs::write(root.join("b.txt"), "b").unwrap();
        fs::create_dir_all(root.join("ignored")).unwrap();
        fs::write(root.join("ignored/c.txt"), "c").unwrap();
        fs::write(root.join("keep.txt"), "keep").unwrap();

        let nodes = fs_list_dir_sync(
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

        let ignored_visible = fs_list_dir_sync(
            root.to_string_lossy().to_string(),
            String::new(),
            vec!["ignored".to_string()],
            true,
        )
        .unwrap();
        assert!(ignored_visible.iter().any(|node| node.name == "ignored"));
        let _ = fs::remove_dir_all(&root);
    }

    fn names(root: &Path, rel: &str) -> Vec<String> {
        fs_list_dir_sync(path_str(root), rel.to_string(), Vec::new(), false)
            .unwrap()
            .into_iter()
            .map(|node| node.name)
            .collect()
    }

    #[test]
    fn listing_honours_nested_gitignore_and_info_exclude() {
        let root = temp_dir("git-rules");
        fs::create_dir_all(root.join("pkg/gen")).unwrap();
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        fs::write(root.join("pkg/.gitignore"), "gen/\n!keep.log\n").unwrap();
        fs::write(root.join(".git/info/exclude"), "scratch.md\n").unwrap();
        for file in [
            "a.log",
            "scratch.md",
            "main.go",
            "pkg/b.log",
            "pkg/keep.log",
            "pkg/x.go",
        ] {
            fs::write(root.join(file), "x").unwrap();
        }
        let top = names(&root, "");
        assert!(top.contains(&"main.go".to_string()));
        assert!(!top.contains(&"a.log".to_string()), "{top:?}");
        assert!(
            !top.contains(&"scratch.md".to_string()),
            "exclude applies: {top:?}"
        );
        let pkg = names(&root, "pkg");
        // The nested file hides gen/, the root one *.log; the deeper negation wins.
        assert!(!pkg.contains(&"gen".to_string()), "{pkg:?}");
        assert!(!pkg.contains(&"b.log".to_string()), "{pkg:?}");
        assert!(pkg.contains(&"keep.log".to_string()), "{pkg:?}");
        assert!(pkg.contains(&"x.go".to_string()));
        // A nested rule does not apply above its folder.
        fs::write(root.join("gen"), "x").unwrap();
        assert!(names(&root, "").contains(&"gen".to_string()));
        let _ = fs::remove_dir_all(&root);
    }

    /// A linked worktree's .git is a gitdir: file; its exclude rules live in
    /// the shared common dir named by the per-worktree commondir file. The
    /// tree, index and search must all see them, like git itself does.
    #[test]
    fn linked_worktree_reads_the_shared_info_exclude() {
        let main = temp_dir("wt-exclude-main");
        let repo = git2::Repository::init(&main).unwrap();
        {
            let mut config = repo.config().unwrap();
            config.set_str("user.name", "Test Author").unwrap();
            config.set_str("user.email", "test@example.com").unwrap();
        }
        fs::create_dir_all(main.join(".git/info")).unwrap();
        fs::write(main.join(".git/info/exclude"), "scratch.md\n*.local\n").unwrap();
        fs::write(main.join("a.txt"), "one\n").unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.com").unwrap();
        let commit_id = {
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("a.txt")).unwrap();
            index.write().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "base", &tree, &[]).unwrap()
        };
        {
            let commit = repo.find_commit(commit_id).unwrap();
            repo.branch("wt-branch", &commit, false).unwrap();
        }
        let parent = temp_dir("wt-exclude-parent");
        let linked = parent.join("linked");
        {
            let head = repo.find_reference("refs/heads/wt-branch").unwrap();
            let mut options = git2::WorktreeAddOptions::new();
            options.reference(Some(&head));
            repo.worktree("linked", &linked, Some(&options)).unwrap();
        }
        crate::files::scope::register(&linked);
        fs::write(linked.join("scratch.md"), "x").unwrap();
        fs::write(linked.join("notes.local"), "x").unwrap();
        fs::write(linked.join("main.go"), "x").unwrap();
        fs::write(linked.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(linked.join("ignored.log"), "x").unwrap();
        fs::create_dir_all(linked.join("sub")).unwrap();
        fs::write(linked.join("sub/scratch.md"), "x").unwrap();
        fs::write(linked.join("sub/x.go"), "x").unwrap();

        let top = names(&linked, "");
        assert!(!top.contains(&"scratch.md".to_string()), "exclude hides scratch.md: {top:?}");
        assert!(!top.contains(&"notes.local".to_string()), "exclude glob hides: {top:?}");
        assert!(!top.contains(&"ignored.log".to_string()), "gitignore still applies: {top:?}");
        assert!(top.contains(&"main.go".to_string()));
        let sub = names(&linked, "sub");
        assert_eq!(sub, vec!["x.go".to_string()], "exclude applies below the root: {sub:?}");
        // The index and search walkers use the ignore crate; it resolves the
        // gitfile/commondir chain too, so the exclude must hide there as well.
        let indexed = fs_file_index_sync(path_str(&linked), Vec::new(), None).unwrap();
        assert!(
            !indexed.iter().any(|path| path == "scratch.md" || path.ends_with(".local")),
            "index skips exclude matches: {indexed:?}"
        );
        assert!(indexed.iter().any(|path| path == "main.go"), "index keeps ordinary files: {indexed:?}");

        // A workspace opened on a subfolder of the linked worktree gets the
        // same exclude through the outer rules.
        crate::files::scope::register(&linked.join("sub"));
        let nested = fs_list_dir_sync(
            path_str(&linked.join("sub")),
            String::new(),
            Vec::new(),
            false,
        )
        .unwrap();
        assert!(
            !nested.iter().any(|node| node.name == "scratch.md"),
            "outer exclude hides scratch.md: {:?}",
            nested.iter().map(|node| node.name.clone()).collect::<Vec<_>>()
        );

        // The main worktree keeps reading its own exclude file.
        let main_top = names(&main, "");
        assert!(main_top.contains(&"a.txt".to_string()));
        fs::write(main.join("scratch.md"), "x").unwrap();
        assert!(!names(&main, "").contains(&"scratch.md".to_string()));

        // An edit through the commondir path applies on the next listing after
        // the invalidation the watcher performs for that file.
        fs::write(main.join(".git/info/exclude"), "scratch.md\n*.local\nnotes-only.txt\n").unwrap();
        let real = ignore_rules::exclude_path(&linked).expect("linked exclude path");
        assert!(real.ends_with("info/exclude"), "real exclude path: {}", real.display());
        ignore_rules::invalidate(&real);
        fs::write(linked.join("notes-only.txt"), "x").unwrap();
        let top = names(&linked, "");
        assert!(!top.contains(&"notes-only.txt".to_string()), "edited exclude applies: {top:?}");
        assert!(ignore_rules::exclude_path(&main).is_some());

        let _ = fs::remove_dir_all(&parent);
        let _ = fs::remove_dir_all(&main);
    }

    #[test]
    fn edited_rules_apply_to_the_next_listing() {
        let root = temp_dir("git-rules-edit");
        fs::create_dir_all(root.join("pkg/build")).unwrap();
        fs::write(root.join("pkg/.gitignore"), "build/\n").unwrap();
        assert!(!names(&root, "pkg").contains(&"build".to_string()));
        // Same length, possibly the same mtime: the explicit invalidation that
        // the watcher performs makes the next listing parse the file again.
        fs::write(root.join("pkg/.gitignore"), "other/\n").unwrap();
        // Listings key the cache by canonical path; on Windows the temp dir
        // is an 8.3 short name (RUNNER~1) until canonicalized.
        ignore_rules::invalidate(&dunce::canonicalize(root.join("pkg/.gitignore")).unwrap());
        assert!(names(&root, "pkg").contains(&"build".to_string()));
        fs::remove_file(root.join("pkg/.gitignore")).unwrap();
        assert!(names(&root, "pkg").contains(&"build".to_string()));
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

        let content = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();
        assert_eq!(content.kind, "text");
        assert_eq!(
            content.content.as_deref(),
            Some("你好，世界！这是一个用于测试编码探测的中文文本。")
        );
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

        let content = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();
        assert!(content.truncated);
        assert!(content.size > 2 * 1024 * 1024);
        assert!(content.content.as_ref().map(|text| text.len()).unwrap_or(0) <= 512 * 1024);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn truncated_utf8_text_does_not_end_in_a_replacement_character() {
        let root = temp_dir("cut");
        let path = root.join("wide.txt");
        // 3-byte characters: 512 KiB is not a multiple of 3, so the cut lands
        // inside a character.
        fs::write(&path, "你".repeat(1_000_000)).unwrap();
        let content = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();
        assert!(content.truncated);
        assert_eq!(content.encoding, "UTF-8");
        let text = content.content.unwrap();
        assert!(!text.is_empty());
        assert!(text.chars().all(|character| character == '你'));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ignore_patterns_match_workspace_relative_paths_only() {
        // A workspace that lives below a folder named like an ignore pattern
        // (~/build/app) must still list and index its own files.
        let parent = temp_dir("ancestor");
        let root = parent.join("build/app");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        fs::create_dir_all(root.join("build")).unwrap();
        fs::write(root.join("build/out.o"), "x").unwrap();
        let workspace = root.to_string_lossy().to_string();
        let ignore = vec!["build".to_string(), "*.log".to_string()];
        fs::write(root.join("src/debug.log"), "x").unwrap();

        let nodes =
            fs_list_dir_sync(workspace.clone(), String::new(), ignore.clone(), false).unwrap();
        let names: Vec<&str> = nodes.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(names, vec!["src"]);
        let src = fs_list_dir_sync(workspace.clone(), "src".into(), ignore.clone(), false).unwrap();
        let names: Vec<&str> = src.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(names, vec!["main.rs"]);

        let files = fs_file_index_sync(workspace, ignore, None).unwrap();
        assert_eq!(files, vec!["src/main.rs".to_string()]);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn detects_binary_files() {
        let root = temp_dir("binary");
        let path = root.join("image.bin");
        fs::write(&path, [0u8, 1, 2, 3, 0, 255, 128]).unwrap();
        let content = fs_read_file_sync(path.to_string_lossy().to_string(), None).unwrap();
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

        let result = fs_read_file_sync(outside_file.to_string_lossy().to_string(), None);
        assert!(result.is_err());

        let inside_file = root.join("ok.txt");
        fs::write(&inside_file, "fine").unwrap();
        assert!(fs_read_file_sync(inside_file.to_string_lossy().to_string(), None).is_ok());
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

        let files = fs_file_index_sync(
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

    fn index(root: &Path) -> Vec<String> {
        fs_file_index_sync(path_str(root), Vec::new(), None).unwrap()
    }

    #[test]
    fn a_workspace_inside_a_repository_reads_the_rules_from_its_top() {
        let repo = temp_dir("outer-repo");
        git2::Repository::init(&repo).unwrap();
        fs::create_dir_all(repo.join(".git/info")).unwrap();
        fs::write(repo.join(".gitignore"), "app/secret.txt\n*.log\n").unwrap();
        fs::write(repo.join(".git/info/exclude"), "scratch.md\n").unwrap();
        let root = repo.join("app");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/.gitignore"), "!keep.log\n").unwrap();
        for file in [
            "secret.txt",
            "a.log",
            "scratch.md",
            "main.go",
            "src/b.log",
            "src/keep.log",
            "src/x.go",
        ] {
            fs::write(root.join(file), "x").unwrap();
        }
        crate::files::scope::register(&root);

        let top = names(&root, "");
        assert!(top.contains(&"main.go".to_string()) && top.contains(&"src".to_string()));
        for hidden in ["secret.txt", "a.log", "scratch.md"] {
            assert!(!top.contains(&hidden.to_string()), "{hidden}: {top:?}");
        }
        let src = names(&root, "src");
        assert!(!src.contains(&"b.log".to_string()), "{src:?}");
        assert!(
            src.contains(&"keep.log".to_string()),
            "nested negation wins: {src:?}"
        );

        let files = index(&root);
        for shown in ["main.go", "src/x.go", "src/keep.log"] {
            assert!(files.contains(&shown.to_string()), "{shown}: {files:?}");
        }
        for hidden in ["secret.txt", "a.log", "scratch.md", "src/b.log"] {
            assert!(!files.contains(&hidden.to_string()), "{hidden}: {files:?}");
        }
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_folder_outside_any_repository_applies_its_gitignore_files() {
        let root = temp_dir("plain-rules");
        fs::create_dir_all(root.join("sub/gen")).unwrap();
        fs::write(root.join(".gitignore"), "out.txt\n").unwrap();
        fs::write(root.join("sub/.gitignore"), "gen/\n").unwrap();
        for file in ["out.txt", "keep.txt", "sub/a.go", "sub/gen/b.go"] {
            fs::write(root.join(file), "x").unwrap();
        }
        assert!(!names(&root, "").contains(&"out.txt".to_string()));
        assert!(!names(&root, "sub").contains(&"gen".to_string()));
        let files = index(&root);
        assert!(files.contains(&"keep.txt".to_string()) && files.contains(&"sub/a.go".to_string()));
        assert!(!files.contains(&"out.txt".to_string()), "{files:?}");
        assert!(!files.contains(&"sub/gen/b.go".to_string()), "{files:?}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn diff_stats_counts_lines_under_the_read_scope() {
        let root = temp_dir("diff-stats");
        let left = root.join("left.txt");
        let right = root.join("right.txt");
        fs::write(&left, "a\nb\nc\n").unwrap();
        fs::write(&right, "a\nx\nc\n").unwrap();
        let stats = fs_diff_stats_sync(path_str(&left), path_str(&right)).unwrap();
        assert_eq!((stats.additions, stats.deletions), (1, 1));

        // Same content and CRLF-only differences report no changes.
        fs::write(&right, "a\r\nb\r\nc\r\n").unwrap();
        let same = fs_diff_stats_sync(path_str(&left), path_str(&right)).unwrap();
        assert_eq!((same.additions, same.deletions), (0, 0));

        // Binary files have no line stats.
        let binary = root.join("image.bin");
        fs::write(&binary, [0u8, 1, 2, 3, 0, 255]).unwrap();
        let none = fs_diff_stats_sync(path_str(&left), path_str(&binary)).unwrap();
        assert_eq!((none.additions, none.deletions), (0, 0));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn diff_stats_refuses_files_outside_the_scope() {
        let root = temp_dir("diff-stats-scope");
        let inside = root.join("inside.txt");
        fs::write(&inside, "a\n").unwrap();
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-diff-outside-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::write(&outside, "secret\n").unwrap();
        assert!(fs_diff_stats_sync(path_str(&inside), path_str(&outside)).is_err());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_file(&outside);
    }
}
