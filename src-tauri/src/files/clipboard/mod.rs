//! System file clipboard (NSPasteboard on macOS, CF_HDROP on Windows) and
//! native drag-and-drop import for the explorer tree.
//!
//! Finder's Copy puts one `public.file-url` item per entry on the general
//! pasteboard (plus the legacy NSFilenamesPboardType list, the file name as
//! text and the file icon as TIFF). Pasting into the tree copies those entries
//! into a workspace folder: always a copy, never a move, never an overwrite.
//!
//! The renderer never names an arbitrary source path: a copy is accepted only
//! for a path that is on the pasteboard right now or was part of the last
//! Finder drop (recorded from the native drag-drop event). Destinations must
//! be inside an opened workspace, like every other file operation.
//!
//! The platform calls live in `macos.rs` (AppKit, main thread) and
//! `windows.rs` (Win32 user32 clipboard); both only move data in and out. The
//! policy below (source resolution, grants, image writes) and the Windows
//! binary formats (`windows_formats.rs`) are plain Rust tested on every
//! platform.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;
/// Windows clipboard payload formats; compiled everywhere so their unit tests
/// run on macOS too (the CI Windows job runs them on Windows).
mod windows_formats;

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use super::ops::{copy_into_workspace, node_for, path_has_git_component, validate_entry_name};
use super::FileNode;

/// Pasteboard type identifiers the snapshot and the peek look for.
const FILE_URL: &str = "public.file-url";
const FILENAMES: &str = "NSFilenamesPboardType";
const PNG: &str = "public.png";
const TIFF: &str = "public.tiff";
/// Upper bound on remembered drop grants; a drop of more entries is truncated.
const DROP_GRANT_LIMIT: usize = 4096;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboardFile {
    pub path: String,
    pub name: String,
    /// "dir" for folders; "file" for files and symlinks (a link is copied as a link).
    pub kind: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboard {
    /// NSPasteboard changeCount; null where no system pasteboard is available.
    pub change_count: Option<i64>,
    pub files: Vec<OsClipboardFile>,
    /// Raw image data (public.png / public.tiff) that can be saved as PNG.
    pub image: bool,
    /// Never read (always null): reading the text materialises all of it on
    /// the main thread, and no caller needs it. Kept for the IPC shape.
    pub text: Option<String>,
}

/// What the general pasteboard declares, from its changeCount and type list
/// only (no item data is read). Cheap enough to ask on every window focus.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboardPeek {
    /// NSPasteboard changeCount; null where no system pasteboard is available.
    pub change_count: Option<i64>,
    /// File URLs (Finder Copy) are declared. Their paths are not resolved, so
    /// they may name folders or entries that no longer exist.
    pub files: bool,
    /// Raw image data (PNG / TIFF) is declared and there are no file URLs
    /// (Finder puts the icon next to them).
    pub image: bool,
}

/// Classify a pasteboard by its declared types.
pub(super) fn peek_types<S: AsRef<str>>(change_count: i64, types: &[S]) -> OsClipboardPeek {
    let has = |kind: &str| types.iter().any(|item| item.as_ref() == kind);
    let files = has(FILE_URL) || has(FILENAMES);
    OsClipboardPeek {
        change_count: Some(change_count),
        files,
        image: !files && (has(PNG) || has(TIFF)),
    }
}

/// Classify a clipboard by the formats it declares (Windows exposes no type
/// list, only a set of registered formats).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn classify_formats(change_count: i64, files: bool, image: bool) -> OsClipboardPeek {
    OsClipboardPeek { change_count: Some(change_count), files, image: !files && image }
}

/// The app's UI language, so clipboard errors reach the toast localized.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn ui_is_chinese() -> bool {
    crate::app::menu::current_language() == "zh"
}

fn drop_grants() -> &'static Mutex<HashSet<PathBuf>> {
    static GRANTS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    GRANTS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Remember the entries of a native drag-and-drop so the explorer may copy
/// them into a folder. Each drop replaces the previous one's grants.
pub(crate) fn grant_dropped(paths: &[PathBuf]) {
    let resolved: HashSet<PathBuf> = paths
        .iter()
        .take(DROP_GRANT_LIMIT)
        .filter_map(|path| resolve_source(path).ok())
        .collect();
    let mut grants = drop_grants().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *grants = resolved;
}

fn opened_grants() -> &'static Mutex<Vec<PathBuf>> {
    static OPENED: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    OPENED.get_or_init(|| Mutex::new(Vec::new()))
}

/// Remember entries the system asked Lume to open (Finder "Open With",
/// `open -a`, the `lume` command) as if they had been dropped: they pass
/// `is_drop_granted`, so describing them and the outside read grant follow
/// the drop rules. Unlike a drop, earlier requests stay granted (several can
/// queue before the renderer is ready); the oldest are forgotten past the
/// limit. Not import sources: copying into a workspace still needs the
/// pasteboard or a real drop. Returns the resolved, existing paths in order.
pub(crate) fn grant_opened(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let resolved: Vec<PathBuf> = paths
        .iter()
        .take(DROP_GRANT_LIMIT)
        .filter_map(|path| resolve_source(path).ok())
        .filter(|path| seen.insert(path.clone()))
        .collect();
    let mut grants = opened_grants().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    grants.retain(|path| !seen.contains(path));
    grants.extend(resolved.iter().cloned());
    let excess = grants.len().saturating_sub(DROP_GRANT_LIMIT);
    grants.drain(..excess);
    resolved
}

fn is_open_granted(resolved: &Path) -> bool {
    opened_grants()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .any(|path| path == resolved)
}

fn dragging_set() -> &'static Mutex<HashSet<PathBuf>> {
    static DRAGGING: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    DRAGGING.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Remember the entries of a native drag that just entered the window, so the
/// drop overlay can describe them ("drop to open report.pdf"). Describing
/// only: copying and read grants still require the actual drop.
pub(crate) fn note_dragging(paths: &[PathBuf]) {
    let resolved: HashSet<PathBuf> = paths
        .iter()
        .take(DROP_GRANT_LIMIT)
        .filter_map(|path| resolve_source(path).ok())
        .collect();
    *dragging_set().lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = resolved;
}

fn is_dragging(path: &Path) -> bool {
    resolve_source(path).is_ok_and(|resolved| {
        dragging_set()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains(&resolved)
    })
}

/// Native drag-drop hook (window and webview events): Enter notes the paths
/// for describing, Drop grants them.
pub(crate) fn track_native_drag(event: &tauri::DragDropEvent) {
    match event {
        tauri::DragDropEvent::Enter { paths, .. } => note_dragging(paths),
        tauri::DragDropEvent::Drop { paths, .. } => {
            grant_dropped(paths);
            note_dragging(&[]);
        }
        tauri::DragDropEvent::Leave => note_dragging(&[]),
        _ => {}
    }
}

fn dropped() -> Vec<PathBuf> {
    let grants = drop_grants().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    grants.iter().cloned().collect()
}

/// Absolute path with a canonical parent and the final component left
/// unresolved, so a symlink is addressed (and later copied) as the link.
pub(super) fn resolve_source(raw: &Path) -> Result<PathBuf, String> {
    let access = |e: std::io::Error| format!("无法访问该文件或文件夹（{e}）");
    if !raw.is_absolute() {
        return Err("源路径必须是绝对路径".into());
    }
    let resolved = match (raw.parent(), raw.file_name()) {
        (Some(parent), Some(name)) => dunce::canonicalize(parent).map_err(access)?.join(name),
        _ => dunce::canonicalize(raw).map_err(access)?,
    };
    fs::symlink_metadata(&resolved).map_err(access)?;
    Ok(resolved)
}

fn describe(path: &Path) -> Option<OsClipboardFile> {
    let resolved = resolve_source(path).ok()?;
    let metadata = fs::symlink_metadata(&resolved).ok()?;
    Some(OsClipboardFile {
        path: resolved.to_string_lossy().to_string(),
        name: resolved.file_name()?.to_string_lossy().to_string(),
        kind: if metadata.is_dir() { "dir" } else { "file" }.into(),
    })
}

/// Existing entries among `paths`, resolved and de-duplicated in order.
pub(super) fn describe_all(paths: &[PathBuf]) -> Vec<OsClipboardFile> {
    let mut seen = HashSet::new();
    paths
        .iter()
        .filter_map(|path| describe(path))
        .filter(|file| seen.insert(file.path.clone()))
        .collect()
}
/// True when `path` (resolved like the drop grants) was part of the last
/// native drag-and-drop or of a system open request (`grant_opened`).
/// Other importers (e.g. Markdown assets) reuse this.
pub(crate) fn is_drop_granted(path: &Path) -> bool {
    let Ok(resolved) = resolve_source(path) else {
        return false;
    };
    let dropped = drop_grants()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(&resolved);
    dropped || is_open_granted(&resolved)
}

/// Copy one external entry into a workspace folder when it is in `allowed`
/// (the pasteboard's files or the last drop). Same rules as `fs_copy`: no
/// overwrite, no `.git`, no folder into itself, links copied as links.
pub(super) fn import_entry(
    source: &str,
    destination: &str,
    name: Option<String>,
    allowed: &[PathBuf],
) -> Result<FileNode, String> {
    let source = resolve_source(Path::new(source.trim()))?;
    let granted = allowed
        .iter()
        .filter_map(|path| resolve_source(path).ok())
        .any(|path| path == source);
    if !granted {
        return Err("该文件已不在系统剪贴板或拖放内容中".into());
    }
    if path_has_git_component(&source) {
        return Err("不能复制 .git 中的内容".into());
    }
    copy_into_workspace(&source, destination, name)
}

/// Write PNG bytes as a new file in a workspace folder (create_new: an
/// existing name is the usual "已存在" conflict, never overwritten).
pub(super) fn write_png(destination: &str, name: &str, png: &[u8]) -> Result<FileNode, String> {
    let name = name.trim();
    validate_entry_name(name)?;
    if !name.to_ascii_lowercase().ends_with(".png") {
        return Err("图片文件名必须以 .png 结尾".into());
    }
    let dir = dunce::canonicalize(destination.trim()).map_err(|_| "目标文件夹不存在".to_string())?;
    if !dir.is_dir() {
        return Err("目标路径不是文件夹".into());
    }
    crate::files::scope::require_workspace(&dir)?;
    if path_has_git_component(&dir) {
        return Err("不能修改 .git 中的内容".into());
    }
    let target = dir.join(name);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => "目标位置已存在同名文件或文件夹".to_string(),
            _ => format!("无法创建文件（{e}）"),
        })?;
    if let Err(e) = file.write_all(png).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&target);
        return Err(format!("无法写入图片（{e}）"));
    }
    crate::git::worktree_cache_invalidate_paths([target.as_path()]);
    node_for(&target)
}

/// Entries Lume may put on the system pasteboard: existing paths whose
/// folder is inside an opened workspace.
pub(super) fn workspace_entries(paths: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    for raw in paths {
        let path = resolve_source(Path::new(raw.trim()))?;
        let parent = path.parent().unwrap_or(&path);
        crate::files::scope::require_workspace(parent)?;
        out.push(path);
    }
    if out.is_empty() {
        return Err("需要提供路径".into());
    }
    Ok(out)
}
/// Run AppKit pasteboard work on the main thread and wait for the result.
#[cfg(target_os = "macos")]
fn with_pasteboard<T, F>(app: &tauri::AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&macos::Pasteboard) -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let result = macos::Pasteboard::general().map(|board| work(&board));
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    rx.recv()
        .map_err(|_| "系统剪贴板不可用".to_string())?
        .ok_or_else(|| "系统剪贴板不可用".to_string())
}

/// The main-thread part of a snapshot: changeCount, file paths, image flag.
/// Types decide what is read, so a text-only pasteboard costs two calls and
/// no data is fetched (image data is only read when it is saved).
#[cfg(target_os = "macos")]
fn snapshot(board: &macos::Pasteboard) -> (i64, Vec<PathBuf>, bool) {
    let change_count = board.change_count();
    let types = board.types();
    let declared = peek_types(change_count, &types);
    let paths = if declared.files { board.file_paths() } else { Vec::new() };
    // Finder also puts the icon (TIFF) and the name (text) next to file
    // URLs; those are not separate content.
    let image = paths.is_empty() && types.iter().any(|kind| kind == PNG || kind == TIFF);
    (change_count, paths, image)
}

#[cfg(target_os = "macos")]
fn read_sync(app: &tauri::AppHandle) -> Result<OsClipboard, String> {
    let (change_count, paths, image) = with_pasteboard(app, snapshot)?;
    Ok(OsClipboard {
        change_count: Some(change_count),
        files: describe_all(&paths),
        image,
        text: None,
    })
}

/// Windows: the sequence number, the CF_HDROP paths and the image flag. The
/// peek also decides the image flag: Explorer puts a file icon next to files,
/// so a declared DIB there is not separate content.
#[cfg(target_os = "windows")]
fn read_sync(_app: &tauri::AppHandle) -> Result<OsClipboard, String> {
    let zh = ui_is_chinese();
    let change_count = windows::change_count();
    let paths = windows::file_paths().map_err(|error| error.text(zh))?;
    let (_, files, image) = windows::peek();
    Ok(OsClipboard {
        change_count: Some(change_count),
        files: describe_all(&paths),
        image: !files && image,
        text: None,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn read_sync(_app: &tauri::AppHandle) -> Result<OsClipboard, String> {
    Ok(OsClipboard::default())
}

/// Peek at one pasteboard, reusing `last` while its changeCount is unchanged
/// (then only the count is read).
#[cfg(target_os = "macos")]
fn peek_board(board: &macos::Pasteboard, last: &mut Option<OsClipboardPeek>) -> OsClipboardPeek {
    let change_count = board.change_count();
    if let Some(previous) = last.filter(|previous| previous.change_count == Some(change_count)) {
        return previous;
    }
    let peek = peek_types(change_count, &board.types());
    *last = Some(peek);
    peek
}

#[cfg(target_os = "macos")]
fn peek_sync(app: &tauri::AppHandle) -> Result<OsClipboardPeek, String> {
    static LAST: Mutex<Option<OsClipboardPeek>> = Mutex::new(None);
    with_pasteboard(app, |board| {
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        peek_board(board, &mut last)
    })
}

/// Windows: declared formats only; the peek never opens the clipboard, so it
/// cannot block on another app that holds it open.
#[cfg(target_os = "windows")]
fn peek_sync(_app: &tauri::AppHandle) -> Result<OsClipboardPeek, String> {
    let (change_count, files, image) = windows::peek();
    Ok(classify_formats(change_count, files, image))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn peek_sync(_app: &tauri::AppHandle) -> Result<OsClipboardPeek, String> {
    Ok(OsClipboardPeek::default())
}

fn allowed_sources(app: &tauri::AppHandle) -> Vec<PathBuf> {
    #[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(unused_mut))]
    let mut allowed = dropped();
    #[cfg(target_os = "macos")]
    if let Ok(paths) = with_pasteboard(app, |board| board.file_paths()) {
        allowed.extend(paths);
    }
    #[cfg(target_os = "windows")]
    if let Ok(paths) = windows::file_paths() {
        allowed.extend(paths);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = app;
    allowed
}

/// Describe dragged or dropped entries (file or folder) so the renderer can
/// route a drop and label the overlay. Only paths of the current native drag
/// or the last drop are answered.
#[tauri::command]
pub async fn os_drop_describe(paths: Vec<String>) -> Result<Vec<OsClipboardFile>, String> {
    crate::blocking::run(move || {
        let granted: Vec<PathBuf> = paths
            .iter()
            .map(PathBuf::from)
            .filter(|path| is_drop_granted(path) || is_dragging(path))
            .collect();
        Ok(describe_all(&granted))
    })
    .await
}

/// True when `path` (resolved like the grants) is on the system pasteboard
/// right now or was part of the last native drop. For importers outside the
/// explorer (Markdown asset import on ⌘V / drop).
pub(crate) fn is_import_granted(app: &tauri::AppHandle, path: &Path) -> bool {
    let Ok(source) = resolve_source(path) else {
        return false;
    };
    allowed_sources(app)
        .iter()
        .filter_map(|entry| resolve_source(entry).ok())
        .any(|entry| entry == source)
}

/// Snapshot of the general pasteboard: file entries and whether it holds a
/// raw image. For paste time; window focus uses `os_clipboard_peek`.
#[tauri::command]
pub async fn os_clipboard_read(app: tauri::AppHandle) -> Result<OsClipboard, String> {
    crate::blocking::run(move || read_sync(&app)).await
}

/// changeCount and declared types of the general pasteboard, without reading
/// any data: whether a paste may carry Finder files or an image.
#[tauri::command]
pub async fn os_clipboard_peek(app: tauri::AppHandle) -> Result<OsClipboardPeek, String> {
    crate::blocking::run(move || peek_sync(&app)).await
}

/// Copy a file or folder that is on the pasteboard (or was just dropped from
/// Finder) into a workspace folder. `name` overrides the target name for the
/// explorer's "name copy" conflict flow.
#[tauri::command]
pub async fn os_clipboard_copy_file(
    app: tauri::AppHandle,
    source: String,
    destination: String,
    name: Option<String>,
) -> Result<FileNode, String> {
    crate::blocking::run(move || {
        let allowed = allowed_sources(&app);
        import_entry(&source, &destination, name, &allowed)
    })
    .await
}

/// Save the pasteboard image as a new PNG file in a workspace folder.
#[tauri::command]
pub async fn os_clipboard_save_image(
    app: tauri::AppHandle,
    destination: String,
    name: String,
) -> Result<FileNode, String> {
    crate::blocking::run(move || {
        #[cfg(target_os = "macos")]
        let png = with_pasteboard(&app, |board| board.image_png())?;
        #[cfg(target_os = "windows")]
        let png = {
            let _ = &app;
            Some(windows::image_png().map_err(|error| error.text(ui_is_chinese()))?)
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let png: Option<Vec<u8>> = {
            let _ = &app;
            None
        };
        let png = png.ok_or_else(|| "系统剪贴板中没有图片".to_string())?;
        write_png(&destination, &name, &png)
    })
    .await
}

/// Put workspace entries on the system pasteboard as file URLs (Copy only)
/// and return the new changeCount; null where there is no system pasteboard.
#[tauri::command]
pub async fn os_clipboard_write_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<Option<i64>, String> {
    crate::blocking::run(move || {
        let entries = workspace_entries(&paths)?;
        #[cfg(target_os = "macos")]
        return with_pasteboard(&app, move |board| board.write_file_urls(&entries))?.map(Some);
        #[cfg(target_os = "windows")]
        {
            let _ = &app;
            return windows::write_file_urls(&entries).map(Some).map_err(|error| error.text(ui_is_chinese()));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (&app, entries);
            Ok(None)
        }
    })
    .await
}

/// Current pasteboard changeCount (recorded when Lume cuts, so a later
/// system copy wins over the in-app clipboard).
#[tauri::command]
pub async fn os_clipboard_change_count(app: tauri::AppHandle) -> Result<Option<i64>, String> {
    crate::blocking::run(move || {
        #[cfg(target_os = "macos")]
        return with_pasteboard(&app, |board| board.change_count()).map(Some);
        #[cfg(target_os = "windows")]
        {
            let _ = &app;
            return Ok(Some(windows::change_count()));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = &app;
            Ok(None)
        }
    })
    .await
}

#[cfg(test)]
mod tests;
