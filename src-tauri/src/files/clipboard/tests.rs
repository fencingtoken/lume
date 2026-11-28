//! Policy tests run everywhere; the NSPasteboard round trip only on macOS
//! and only against a private, uniquely named pasteboard.

use std::fs;
use std::path::PathBuf;

use super::*;
use crate::files::test_support::{path_str, temp_dir};

/// A folder that is deliberately not a registered workspace (a "Finder" place).
fn outside_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lume-clip-out-{}-{}-{}",
        name,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&dir).unwrap();
    dunce::canonicalize(dir).unwrap()
}

// Unix only: creating a symlink on Windows needs Developer Mode or admin
// rights, which CI runners and most users do not have.
#[cfg(unix)]
#[test]
fn resolve_source_keeps_the_final_symlink_and_rejects_relative_paths() {
    let outside = outside_dir("resolve");
    fs::write(outside.join("target.txt"), "x").unwrap();
    std::os::unix::fs::symlink(outside.join("target.txt"), outside.join("link.txt")).unwrap();
    let resolved = resolve_source(&outside.join("link.txt")).unwrap();
    assert_eq!(resolved, outside.join("link.txt"));
    assert!(resolve_source(Path::new("relative/file.txt")).is_err());
    assert!(resolve_source(&outside.join("missing.txt")).is_err());
}

#[test]
fn imports_only_granted_sources_and_never_overwrites() {
    let workspace = temp_dir("clip-import");
    let outside = outside_dir("import");
    fs::write(outside.join("notes 笔记.md"), "# hi").unwrap();
    fs::write(outside.join("secret.txt"), "nope").unwrap();
    let source = outside.join("notes 笔记.md");
    let allowed = vec![source.clone()];
    let dest = path_str(&workspace);

    let node = import_entry(&path_str(&source), &dest, None, &allowed).unwrap();
    assert_eq!(node.name, "notes 笔记.md");
    assert_eq!(fs::read_to_string(workspace.join("notes 笔记.md")).unwrap(), "# hi");
    // Source stays in place: copy, never move.
    assert!(source.exists());

    let again = import_entry(&path_str(&source), &dest, None, &allowed).unwrap_err();
    assert!(again.contains("已存在"), "unexpected error: {again}");
    let renamed = import_entry(&path_str(&source), &dest, Some("notes 笔记 copy.md".into()), &allowed).unwrap();
    assert_eq!(renamed.name, "notes 笔记 copy.md");

    let refused = import_entry(&path_str(&outside.join("secret.txt")), &dest, None, &allowed).unwrap_err();
    assert!(refused.contains("不在"), "unexpected error: {refused}");
    assert!(!workspace.join("secret.txt").exists());
}

// Unix only: the fixture creates symlinks (see above).
#[cfg(unix)]
#[test]
fn imports_folders_recursively_and_copies_links_as_links() {
    let workspace = temp_dir("clip-folder");
    let outside = outside_dir("folder");
    let folder = outside.join("assets");
    fs::create_dir_all(folder.join("nested/.git")).unwrap();
    fs::write(folder.join("nested/a.txt"), "a").unwrap();
    fs::write(folder.join("nested/.git/HEAD"), "ref").unwrap();
    fs::write(outside.join("private.txt"), "private").unwrap();
    std::os::unix::fs::symlink(outside.join("private.txt"), folder.join("link.txt")).unwrap();

    let node = import_entry(&path_str(&folder), &path_str(&workspace), None, &[folder.clone()]).unwrap();
    assert_eq!(node.kind, "dir");
    assert_eq!(fs::read_to_string(workspace.join("assets/nested/a.txt")).unwrap(), "a");
    assert!(!workspace.join("assets/nested/.git").exists());
    let link = workspace.join("assets/link.txt");
    assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());

    // A top-level symlink from Finder is copied as the link, not its target.
    let top = outside.join("top-link");
    std::os::unix::fs::symlink(outside.join("private.txt"), &top).unwrap();
    import_entry(&path_str(&top), &path_str(&workspace), None, &[top.clone()]).unwrap();
    assert!(fs::symlink_metadata(workspace.join("top-link")).unwrap().file_type().is_symlink());
}

#[test]
fn import_rejects_destinations_outside_scope_and_git_sources() {
    let outside = outside_dir("scope");
    fs::write(outside.join("a.txt"), "a").unwrap();
    let elsewhere = outside_dir("scope-dest");
    let source = outside.join("a.txt");
    let error = import_entry(&path_str(&source), &path_str(&elsewhere), None, &[source.clone()]).unwrap_err();
    assert!(error.contains("outside"), "unexpected error: {error}");
    assert!(!elsewhere.join("a.txt").exists());

    let workspace = temp_dir("clip-git");
    fs::create_dir_all(outside.join("repo/.git")).unwrap();
    fs::write(outside.join("repo/.git/config"), "x").unwrap();
    let git_file = outside.join("repo/.git/config");
    let error = import_entry(&path_str(&git_file), &path_str(&workspace), None, &[git_file.clone()]).unwrap_err();
    assert!(error.contains(".git"), "unexpected error: {error}");
}
#[test]
fn drop_grants_cover_the_last_drop_only() {
    let outside = outside_dir("drop");
    fs::write(outside.join("one.txt"), "1").unwrap();
    fs::write(outside.join("two.txt"), "2").unwrap();
    grant_dropped(&[outside.join("one.txt")]);
    assert!(is_drop_granted(&outside.join("one.txt")));
    assert!(!is_drop_granted(&outside.join("two.txt")));
    grant_dropped(&[outside.join("two.txt")]);
    assert!(!is_drop_granted(&outside.join("one.txt")));
    assert!(is_drop_granted(&outside.join("two.txt")));
    grant_dropped(&[]);
    assert!(!is_drop_granted(&outside.join("two.txt")));
}

#[test]
fn writes_png_images_without_overwriting() {
    let workspace = temp_dir("clip-png");
    let dest = path_str(&workspace);
    let node = write_png(&dest, "Pasted image.png", b"\x89PNG-data").unwrap();
    assert_eq!(node.name, "Pasted image.png");
    assert_eq!(fs::read(workspace.join("Pasted image.png")).unwrap(), b"\x89PNG-data");
    let conflict = write_png(&dest, "Pasted image.png", b"other").unwrap_err();
    assert!(conflict.contains("已存在"), "unexpected error: {conflict}");
    assert_eq!(fs::read(workspace.join("Pasted image.png")).unwrap(), b"\x89PNG-data");
    assert!(write_png(&dest, "image.txt", b"x").is_err());
    assert!(write_png(&dest, "../escape.png", b"x").is_err());
    let outside = outside_dir("png");
    let error = write_png(&path_str(&outside), "a.png", b"x").unwrap_err();
    assert!(error.contains("outside"), "unexpected error: {error}");
}

#[test]
fn only_workspace_entries_go_to_the_system_pasteboard() {
    let workspace = temp_dir("clip-write");
    fs::write(workspace.join("a.md"), "a").unwrap();
    let entries = workspace_entries(&[path_str(&workspace.join("a.md"))]).unwrap();
    assert_eq!(entries, vec![dunce::canonicalize(workspace.join("a.md")).unwrap()]);
    let outside = outside_dir("write");
    fs::write(outside.join("b.md"), "b").unwrap();
    assert!(workspace_entries(&[path_str(&outside.join("b.md"))]).is_err());
    assert!(workspace_entries(&[]).is_err());
}

#[test]
fn describe_all_resolves_dedupes_and_skips_missing_entries() {
    let outside = outside_dir("describe");
    fs::create_dir_all(outside.join("dir")).unwrap();
    fs::write(outside.join("f.txt"), "f").unwrap();
    let files = describe_all(&[
        outside.join("dir"),
        outside.join("f.txt"),
        outside.join("dir/../f.txt"),
        outside.join("missing"),
    ]);
    let kinds: Vec<_> = files.iter().map(|file| (file.name.as_str(), file.kind.as_str())).collect();
    assert_eq!(kinds, vec![("dir", "dir"), ("f.txt", "file")]);
}

#[test]
fn read_dir_grant_reads_files_below_the_folder_but_never_writes() {
    use crate::files::read::{fs_list_dir_sync, fs_read_binary_sync, fs_read_file_sync};
    use crate::files::write::fs_write_sync;
    let outside = outside_dir("readdir");
    fs::create_dir_all(outside.join("docs/images")).unwrap();
    fs::write(outside.join("docs/report.md"), "![a](images/a.png)").unwrap();
    fs::write(outside.join("docs/images/a.png"), b"png").unwrap();
    fs::write(outside.join("sibling.txt"), "no").unwrap();
    let report = outside.join("docs/report.md");

    assert!(fs_read_file_sync(path_str(&report), None).is_err());
    let mut grants = crate::files::outside::Grants::load(None, None);
    assert!(grants.grant(&report, true).unwrap());
    let (dirs, files) = grants.reads();
    crate::files::scope::set_outside_reads(dirs, files);
    assert_eq!(fs_read_file_sync(path_str(&report), None).unwrap().content.as_deref(), Some("![a](images/a.png)"));
    assert!(fs_read_binary_sync(path_str(&outside.join("docs/images/a.png")), None).is_ok());
    // Outside the granted folder: still refused.
    assert!(fs_read_file_sync(path_str(&outside.join("sibling.txt")), None).is_err());
    // Read-only: no saves, no file operations, no listing, not a workspace.
    assert!(fs_write_sync(path_str(&report), "x".into(), None).is_err());
    assert_eq!(fs::read_to_string(&report).unwrap(), "![a](images/a.png)");
    assert!(crate::files::ops::fs_create_sync(path_str(&outside.join("docs/new.md")), "file".into()).is_err());
    assert!(fs_list_dir_sync(path_str(&outside.join("docs")), String::new(), vec![], false).is_err());
    assert!(!crate::files::scope::is_in_workspace(&report));
    assert!(crate::files::scope::root_for(&report).is_none());
    // Closing the tab revokes the folder grant.
    grants.retain(&[]);
    let (dirs, files) = grants.reads();
    crate::files::scope::set_outside_reads(dirs, files);
    assert!(fs_read_file_sync(path_str(&report), None).is_err());
}

#[cfg(target_os = "macos")]
mod pasteboard {
    use super::*;
    use crate::files::clipboard::macos::Pasteboard;

    #[test]
    fn file_urls_round_trip_through_a_private_pasteboard() {
        let Some(board) = Pasteboard::unique() else { return };
        let outside = outside_dir("pb");
        fs::write(outside.join("a b 文件.txt"), "a").unwrap();
        fs::create_dir_all(outside.join("folder")).unwrap();
        let paths = vec![outside.join("a b 文件.txt"), outside.join("folder")];
        let before = board.change_count();
        let after = board.write_file_urls(&paths).unwrap();
        assert!(after > before);
        let read: Vec<PathBuf> = board.file_paths().iter().map(|path| dunce::canonicalize(path).unwrap()).collect();
        assert_eq!(read, paths);
        assert!(!board.has_image());
    }

    #[test]
    fn png_data_is_read_back_as_an_image() {
        let Some(board) = Pasteboard::unique() else { return };
        assert!(board.set_data("public.png", b"\x89PNG fake"));
        assert!(board.has_image());
        assert_eq!(board.image_png().unwrap(), b"\x89PNG fake");
        assert!(board.file_paths().is_empty());
    }

    #[test]
    fn peek_reads_declared_types_and_reuses_an_unchanged_count() {
        let Some(board) = Pasteboard::unique() else { return };
        let mut last = None;
        assert!(board.set_data("public.utf8-plain-text", b"words"));
        let text = peek_board(&board, &mut last);
        assert!(!text.files && !text.image);
        assert_eq!(text.change_count, Some(board.change_count()));

        let outside = outside_dir("peek");
        fs::write(outside.join("a.txt"), "a").unwrap();
        board.write_file_urls(&[outside.join("a.txt")]).unwrap();
        let files = peek_board(&board, &mut last);
        assert!(files.files && !files.image, "{files:?}");
        assert!(files.change_count > text.change_count);
        // Same changeCount: the cached answer, even if types were to differ.
        last = Some(OsClipboardPeek { image: true, ..files });
        assert!(peek_board(&board, &mut last).image);

        assert!(board.set_data("public.tiff", b"II*\0"));
        let image = peek_board(&board, &mut last);
        assert!(image.image && !image.files);
        let (_, paths, has_image) = snapshot(&board);
        assert!(paths.is_empty() && has_image);
    }

    /// Main-thread cost of one pasteboard read, old (file paths, image check,
    /// full text) against the new snapshot and peek. Prints numbers; run with
    /// `cargo test --lib clipboard_timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn clipboard_timing() {
        use std::time::Instant;
        let Some(board) = Pasteboard::unique() else { return };
        let text_1m = "a".repeat(1 << 20);
        let text_10m = "a".repeat(10 << 20);
        let image: Vec<u8> = (0..(48u32 << 20)).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        let cases: [(&str, &str, &[u8]); 3] = [
            ("text 1 MB", "public.utf8-plain-text", text_1m.as_bytes()),
            ("text 10 MB", "public.utf8-plain-text", text_10m.as_bytes()),
            ("image 48 MB (tiff)", "public.tiff", &image),
        ];
        // Every run starts from freshly written contents (as after another
        // app's Copy), so nothing is served from an earlier read.
        let median = |kind: &str, bytes: &[u8], work: &dyn Fn()| {
            let mut runs: Vec<f64> = (0..9)
                .map(|_| {
                    assert!(board.set_data(kind, bytes));
                    let start = Instant::now();
                    work();
                    start.elapsed().as_secs_f64() * 1000.0
                })
                .collect();
            runs.sort_by(|a, b| a.partial_cmp(b).unwrap());
            (runs[runs.len() / 2], runs[runs.len() - 1])
        };
        for (label, kind, bytes) in cases {
            let legacy = median(kind, bytes, &|| {
                let paths = board.file_paths();
                let image = paths.is_empty() && board.has_image();
                let text = if paths.is_empty() { board.text() } else { None };
                std::hint::black_box((board.change_count(), paths, image, text));
            });
            let read = median(kind, bytes, &|| {
                std::hint::black_box(snapshot(&board));
            });
            let peek_changed = median(kind, bytes, &|| {
                std::hint::black_box(peek_board(&board, &mut None));
            });
            println!(
                "CLIPBOARD_TIMING {label}: legacy read {:.3} ms (max {:.3}) | new read {:.3} (max {:.3}) | peek {:.3} (max {:.3})",
                legacy.0, legacy.1, read.0, read.1, peek_changed.0, peek_changed.1
            );
        }
    }
}
