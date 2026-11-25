use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_SPEC_BYTES: u64 = 2 * 1024 * 1024;
const SPEC_EXTENSION: &str = ".code-workspace";

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub is_git: bool,
    pub git_branch: Option<String>,
    pub git_root: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFolder {
    pub path: String,
    /// Optional display name; the folder basename is used when omitted.
    #[serde(default)]
    pub name: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSpecInfo {
    pub folders: Vec<WorkspaceFolder>,
    /// Folders listed in the file that were missing, not directories, or malformed.
    pub skipped: usize,
    /// Canonical spec path; the renderer derives the multi-root group id from it.
    pub spec_path: String,
    /// Optional top-level display name from the .code-workspace file.
    pub name: Option<String>,
}

/// Runs off the main thread: resolving the folder and opening its repository
/// can stall on a slow or network volume, and launch reopens every workspace.
#[tauri::command]
pub async fn workspace_open(path: String) -> Result<WorkspaceInfo, String> {
    crate::blocking::run(move || workspace_open_sync(&path)).await
}

fn workspace_open_sync(path: &str) -> Result<WorkspaceInfo, String> {
    let canonical =
        std::fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    if !canonical.is_dir() {
        return Err("该路径不是文件夹".into());
    }
    crate::scope::register(&canonical);
    let canonical_str = canonical.to_string_lossy().to_string();
    let name = canonical
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| canonical_str.clone());

    let mut is_git = false;
    let mut branch = None;
    let mut git_root = None;
    if let Ok(repo) = git2::Repository::discover(&canonical) {
        is_git = true;
        git_root = repo.workdir().map(|p| p.to_string_lossy().to_string());
        branch = head_label(&repo);
    }

    Ok(WorkspaceInfo {
        id: canonical_str.clone(),
        name,
        path: canonical_str,
        is_git,
        git_branch: branch,
        git_root,
    })
}

/// HEAD as git_info labels it, so the branch shown right after opening does
/// not change on the first git refresh: the branch name, the short commit id
/// of a detached HEAD (whose shorthand is just "HEAD"), or the branch an
/// unborn HEAD points at in a repository without commits.
fn head_label(repo: &git2::Repository) -> Option<String> {
    let label = match repo.head() {
        Ok(head) if head.is_branch() => head.shorthand().map(str::to_string),
        Ok(head) => head
            .target()
            .map(|oid| oid.to_string().chars().take(7).collect()),
        Err(_) => repo.find_reference("HEAD").ok().and_then(|head| {
            head.symbolic_target().map(|target| {
                target
                    .strip_prefix("refs/heads/")
                    .unwrap_or(target)
                    .to_string()
            })
        }),
    };
    label.filter(|label| !label.is_empty())
}

/// Stays synchronous: the renderer fires close without awaiting it, and a
/// close that ran after a quick reopen of the same folder would drop the new
/// scope.
#[tauri::command]
pub fn workspace_close(path: String) -> Result<(), String> {
    // A folder that was deleted, renamed or unmounted no longer canonicalises,
    // but its root must still leave the scope; unregister falls back to the
    // path the renderer stored (the canonical path workspace_open returned).
    crate::scope::unregister(Path::new(path.trim()));
    Ok(())
}

/// Strip JSONC comments and trailing commas so VS Code workspace files load.
///
/// The scanner is string-aware: `//` inside a URL or a glob is preserved, and
/// escaped quotes do not end a string. Newlines are kept so serde error
/// positions still point near the right line.
fn strip_jsonc(input: &str) -> String {
    let chars: Vec<char> = input.trim_start_matches('\u{feff}').chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut in_string = false;
    let mut escaped = false;

    while i < chars.len() {
        let current = chars[i];
        if in_string {
            out.push(current);
            if escaped {
                escaped = false;
            } else if current == '\\' {
                escaped = true;
            } else if current == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if current == '"' {
            in_string = true;
            out.push(current);
            i += 1;
            continue;
        }
        if current == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            if i < chars.len() {
                out.push('\n');
                i += 1;
            }
            continue;
        }
        if current == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        out.push(current);
        i += 1;
    }

    // Second pass: drop a comma when the next non-space character closes the
    // current array/object. String contents are already opaque here because
    // commas inside strings were emitted by the first pass, so skip strings.
    let chars: Vec<char> = out.chars().collect();
    let mut cleaned = String::with_capacity(out.len());
    let mut i = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    while i < chars.len() {
        let current = chars[i];
        if in_string {
            cleaned.push(current);
            if escaped {
                escaped = false;
            } else if current == '\\' {
                escaped = true;
            } else if current == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if current == '"' {
            in_string = true;
            cleaned.push(current);
            i += 1;
            continue;
        }
        if current == ',' {
            let mut next = i + 1;
            while next < chars.len() && chars[next].is_whitespace() {
                next += 1;
            }
            if matches!(chars.get(next), Some('}') | Some(']')) {
                i += 1;
                continue;
            }
        }
        cleaned.push(current);
        i += 1;
    }
    cleaned
}

/// Parse a VS Code `.code-workspace` file without touching the filesystem scope.
///
/// Accepts both `{ "folders": [{ "path": "…", "name": "…" }] }` and the compact
/// `{ "folders": ["…"] }` form. Relative paths resolve against the spec file's
/// directory (not the process cwd). Every candidate is canonicalised and must be
/// an existing directory; missing entries are counted in `skipped` instead of
/// failing the whole open. Reading the spec grants no access by itself: the
/// renderer registers each returned folder through `workspace_open`.
#[tauri::command]
pub fn workspace_read_spec(path: String) -> Result<WorkspaceSpecInfo, String> {
    let canonical =
        std::fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    if !canonical.is_file() {
        return Err("该路径不是文件".into());
    }
    let metadata =
        std::fs::metadata(&canonical).map_err(|e| format!("无法读取工作区文件（{e}）"))?;
    if metadata.len() > MAX_SPEC_BYTES {
        return Err("工作区文件过大".into());
    }
    let text =
        std::fs::read_to_string(&canonical).map_err(|e| format!("无法读取工作区文件（{e}）"))?;
    let value: serde_json::Value = serde_json::from_str(&strip_jsonc(&text))
        .map_err(|e| format!("无法解析工作区文件（{e}）"))?;
    let entries = value
        .get("folders")
        .and_then(|folders| folders.as_array())
        .ok_or_else(|| "工作区文件缺少 folders 字段".to_string())?;

    let base = canonical
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/"));
    let mut folders = Vec::new();
    let mut skipped = 0usize;

    for entry in entries {
        let (raw_path, explicit_name) = match entry {
            serde_json::Value::String(path) => (Some(path.as_str()), None),
            serde_json::Value::Object(object) => (
                object.get("path").and_then(|value| value.as_str()),
                object.get("name").and_then(|value| value.as_str()),
            ),
            _ => (None, None),
        };
        let Some(raw_path) = raw_path.map(str::trim).filter(|value| !value.is_empty()) else {
            skipped += 1;
            continue;
        };
        let requested = PathBuf::from(raw_path);
        let candidate = if requested.is_absolute() {
            requested
        } else {
            base.join(requested)
        };
        match std::fs::canonicalize(&candidate) {
            Ok(directory) if directory.is_dir() => {
                let path = directory.to_string_lossy().to_string();
                let name = explicit_name
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        directory
                            .file_name()
                            .map(|value| value.to_string_lossy().to_string())
                    })
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| path.clone());
                folders.push(WorkspaceFolder { path, name });
            }
            _ => skipped += 1,
        }
    }

    if folders.is_empty() {
        return Err("工作区文件中没有可用的文件夹".into());
    }
    let name = value
        .get("name")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    Ok(WorkspaceSpecInfo {
        folders,
        skipped,
        spec_path: canonical.to_string_lossy().to_string(),
        name,
    })
}

/// Create a brand-new .code-workspace file from the folders selected in the
/// renderer.
///
/// Validation happens before anything touches the disk: the target must use the
/// .code-workspace extension, must not exist yet, and its parent must be an
/// existing directory. Existing folder paths are canonicalised (relative paths
/// resolve against the new spec's directory); a path that is currently missing
/// is written as provided and counted in the returned skipped count, matching
/// how VS Code keeps unavailable roots in a workspace file. The spec is written
/// as pretty UTF-8 JSON through a temp file + rename.
#[tauri::command]
pub fn workspace_create_spec(
    path: String,
    folders: Vec<WorkspaceFolder>,
    name: Option<String>,
) -> Result<WorkspaceSpecInfo, String> {
    let target = prepare_create_target(&path)?;
    let base = target
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法定位工作区文件所在目录".to_string())?;
    let (folders, skipped) = resolve_spec_folders(&base, folders)?;
    let name = normalize_spec_name(name)?;

    let spec = WorkspaceSpecFile {
        name: name.as_deref(),
        folders: &folders,
    };
    let text =
        serde_json::to_string_pretty(&spec).map_err(|e| format!("无法生成工作区文件（{e}）"))?;
    atomic_write_spec(&target, &format!("{text}\n"), None, true)?;

    Ok(WorkspaceSpecInfo {
        folders,
        skipped,
        spec_path: target.to_string_lossy().to_string(),
        name,
    })
}

/// Update an existing .code-workspace file in place.
///
/// Only the top-level folders value is rewritten (plus the optional top-level
/// name when the caller supplies one). Everything else - settings, launch,
/// tasks, extensions, unknown keys, comments and the original formatting
/// outside the folders array - is kept verbatim: a string-aware JSONC scanner
/// finds the folders value span and only that span is replaced. A missing
/// folders member is inserted before the final brace instead. The source must
/// parse before and after the edit, so a malformed or unreadable spec is
/// rejected without corrupting the file, and the write is atomic (temp + rename)
/// preserving the original permissions.
#[tauri::command]
pub fn workspace_update_spec(
    path: String,
    folders: Vec<WorkspaceFolder>,
    name: Option<String>,
) -> Result<WorkspaceSpecInfo, String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("工作区文件路径不能为空".into());
    }
    let requested = PathBuf::from(raw_path);
    if !has_spec_extension(&requested) {
        return Err("工作区文件必须以 .code-workspace 结尾".into());
    }
    let canonical = fs::canonicalize(&requested).map_err(|e| format!("无法访问该路径（{e}）"))?;
    if canonical.is_dir() {
        return Err("该路径是文件夹，无法作为工作区文件".into());
    }
    if !canonical.is_file() {
        return Err("该路径不是文件".into());
    }
    let metadata = fs::metadata(&canonical).map_err(|e| format!("无法读取工作区文件（{e}）"))?;
    if metadata.len() > MAX_SPEC_BYTES {
        return Err("工作区文件过大".into());
    }
    let source =
        fs::read_to_string(&canonical).map_err(|e| format!("无法读取工作区文件（{e}）"))?;
    let existing = parse_spec_value(&source)?;
    let existing_name = existing
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    let base = canonical
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/"));
    let (folders, skipped) = resolve_spec_folders(&base, folders)?;
    let name = normalize_spec_name(name)?.or(existing_name);

    let mut edited = source;
    if let Some(name) = name.as_deref() {
        edited = replace_or_insert_name(&edited, name)?;
    }
    edited = replace_or_insert_folders(&edited, &folders)?;

    // Belt and braces: the edited document must still be a JSONC object whose
    // folders array survived the surgical replacement before we touch the file.
    let value = parse_spec_value(&edited)?;
    if value
        .get("folders")
        .and_then(serde_json::Value::as_array)
        .map(|entries| entries.is_empty())
        .unwrap_or(true)
    {
        return Err("工作区文件缺少 folders 字段".into());
    }

    atomic_write_spec(&canonical, &edited, Some(metadata.permissions()), false)?;

    Ok(WorkspaceSpecInfo {
        folders,
        skipped,
        spec_path: canonical.to_string_lossy().to_string(),
        name,
    })
}

/// On-file shape of a freshly created spec: optional name first, then the
/// folders array with { "path": ..., "name": ... } entries.
#[derive(Serialize)]
struct WorkspaceSpecFile<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    folders: &'a [WorkspaceFolder],
}

fn has_spec_extension(path: &Path) -> bool {
    path.file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .map(|name| name.ends_with(SPEC_EXTENSION))
        .unwrap_or(false)
}

/// Validate the not-yet-existing target of workspace_create_spec and return
/// its canonical parent + file name (the parent exists and is a directory, the
/// file itself must not exist).
fn prepare_create_target(path: &str) -> Result<PathBuf, String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("工作区文件路径不能为空".into());
    }
    let requested = PathBuf::from(raw);
    if !has_spec_extension(&requested) {
        return Err("工作区文件必须以 .code-workspace 结尾".into());
    }
    let file_name = requested
        .file_name()
        .map(PathBuf::from)
        .ok_or_else(|| "工作区文件路径无效".to_string())?;
    let parent = match requested.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => std::env::current_dir().map_err(|e| format!("无法定位工作区文件所在目录（{e}）"))?,
    };
    let parent =
        fs::canonicalize(&parent).map_err(|e| format!("工作区文件所在目录不存在（{e}）"))?;
    if !parent.is_dir() {
        return Err("工作区文件所在目录不是文件夹".into());
    }
    let target = parent.join(file_name);
    match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_dir() => Err("该路径是文件夹，无法创建工作区文件".into()),
        Ok(_) => Err("工作区文件已存在，未覆盖".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(target),
        Err(error) => Err(format!("无法检查工作区文件路径（{error}）")),
    }
}

/// Normalise the folders the renderer asked to store in the spec.
///
/// Relative paths resolve against the spec's own directory (VS Code semantics)
/// and existing directories are canonicalised. A path that is missing or is not
/// a directory is still written verbatim (VS Code keeps unavailable roots in the
/// file) but reported through the returned skipped count, so workspace-file
/// management keeps working while a root is temporarily unavailable. Duplicate
/// paths are dropped so a spec cannot list the same root twice.
fn resolve_spec_folders(
    base: &Path,
    folders: Vec<WorkspaceFolder>,
) -> Result<(Vec<WorkspaceFolder>, usize), String> {
    if folders.is_empty() {
        return Err("工作区至少需要一个文件夹".into());
    }
    let mut resolved: Vec<WorkspaceFolder> = Vec::with_capacity(folders.len());
    let mut skipped = 0usize;
    for folder in folders {
        let raw = folder.path.trim();
        if raw.is_empty() {
            return Err("文件夹路径不能为空".into());
        }
        let requested = PathBuf::from(raw);
        let candidate = if requested.is_absolute() {
            requested
        } else {
            base.join(&requested)
        };
        let (path, available) = match fs::canonicalize(&candidate) {
            Ok(canonical) if canonical.is_dir() => (canonical.to_string_lossy().to_string(), true),
            _ => (raw.to_string(), false),
        };
        if resolved.iter().any(|entry| entry.path == path) {
            continue;
        }
        if !available {
            skipped += 1;
        }
        let explicit = folder.name.trim();
        let name = if explicit.is_empty() {
            Path::new(&path)
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| path.clone())
        } else {
            explicit.to_string()
        };
        resolved.push(WorkspaceFolder { path, name });
    }
    Ok((resolved, skipped))
}

fn normalize_spec_name(name: Option<String>) -> Result<Option<String>, String> {
    let trimmed = match name {
        None => return Ok(None),
        Some(value) => value.trim().to_string(),
    };
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed))
    }
}

/// Parse the JSONC source and require a top-level object. Used both to reject a
/// malformed spec before editing and to verify the edited document.
fn parse_spec_value(source: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value = serde_json::from_str(&strip_jsonc(source))
        .map_err(|e| format!("无法解析工作区文件（{e}）"))?;
    if !value.is_object() {
        return Err("工作区文件格式无效（顶层必须是 JSON 对象）".into());
    }
    Ok(value)
}

/// Serialise the folders array, either as one compact line (when the original
/// value was on one line) or as a pretty multi-line array indented relative to
/// the member that owns it.
fn folders_json(
    folders: &[WorkspaceFolder],
    multiline: bool,
    base_indent: &str,
) -> Result<String, String> {
    if !multiline {
        return serde_json::to_string(folders).map_err(|e| format!("无法生成工作区数据（{e}）"));
    }
    let pretty =
        serde_json::to_string_pretty(folders).map_err(|e| format!("无法生成工作区数据（{e}）"))?;
    let mut out = String::with_capacity(pretty.len() + base_indent.len() * 4);
    for (index, line) in pretty.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
            out.push_str(base_indent);
        }
        out.push_str(line);
    }
    Ok(out)
}

fn replace_or_insert_name(source: &str, name: &str) -> Result<String, String> {
    let replacement =
        serde_json::to_string(name).map_err(|e| format!("无法生成工作区文件（{e}）"))?;
    let scan = scan_top_level_object(source)?;
    match scan.member("name") {
        Some(member) => Ok(format!(
            "{}{}{}",
            &source[..member.value_start],
            replacement,
            &source[member.value_end..]
        )),
        None => insert_member(source, "name", &replacement),
    }
}

fn replace_or_insert_folders(source: &str, folders: &[WorkspaceFolder]) -> Result<String, String> {
    let scan = scan_top_level_object(source)?;
    match scan.member("folders") {
        Some(member) => {
            let multiline = source[member.value_start..member.value_end].contains('\n');
            let base_indent = line_indent(source, member.key_start);
            let value = folders_json(folders, multiline, &base_indent)?;
            Ok(format!(
                "{}{}{}",
                &source[..member.value_start],
                value,
                &source[member.value_end..]
            ))
        }
        None => {
            let base_indent = format!("{}{}", line_indent(source, scan.close_brace), "  ");
            let value = folders_json(folders, true, &base_indent)?;
            insert_member(source, "folders", &value)
        }
    }
}

/// Insert a top-level "key": value member into an existing object, before the
/// final brace (after the last member's comma when there is one), keeping the
/// surrounding trivia untouched.
fn insert_member(source: &str, key: &str, value: &str) -> Result<String, String> {
    let scan = scan_top_level_object(source)?;
    let close_indent = line_indent(source, scan.close_brace);
    let inner_indent = format!("{close_indent}  ");
    let member = format!(
        "{}: {}",
        serde_json::to_string(key).map_err(|e| format!("无法生成工作区文件（{e}）"))?,
        value
    );
    let starts_on_fresh_line = source[..scan.close_brace].ends_with('\n');
    match scan.members.last() {
        None => {
            let leading = if starts_on_fresh_line { "" } else { "\n" };
            let inserted = format!("{leading}{inner_indent}{member}\n{close_indent}");
            Ok(format!(
                "{}{}{}",
                &source[..scan.close_brace],
                inserted,
                &source[scan.close_brace..]
            ))
        }
        Some(last) => {
            if let Some(comma) = comma_after(source, last.value_end, scan.close_brace) {
                let inserted = format!("\n{inner_indent}{member}");
                Ok(format!(
                    "{}{}{}",
                    &source[..comma + 1],
                    inserted,
                    &source[comma + 1..]
                ))
            } else {
                let inserted = format!(",\n{inner_indent}{member}");
                Ok(format!(
                    "{}{}{}",
                    &source[..last.value_end],
                    inserted,
                    &source[last.value_end..]
                ))
            }
        }
    }
}

/// Position of the first comma after from that is not inside a string or a
/// comment, as long as it appears before limit.
fn comma_after(source: &str, from: usize, limit: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    let mut pos = from;
    while pos < limit {
        match bytes[pos] {
            byte if byte.is_ascii_whitespace() => pos += 1,
            b'/' if bytes.get(pos + 1) == Some(&b'/') => {
                pos += 2;
                while pos < limit && bytes[pos] != b'\n' {
                    pos += 1;
                }
            }
            b'/' if bytes.get(pos + 1) == Some(&b'*') => {
                pos += 2;
                while pos + 1 < limit && !(bytes[pos] == b'*' && bytes[pos + 1] == b'/') {
                    pos += 1;
                }
                pos = (pos + 2).min(limit);
            }
            b',' => return Some(pos),
            _ => return None,
        }
    }
    None
}

/// Leading whitespace of the line that contains pos.
fn line_indent(source: &str, pos: usize) -> String {
    let line_start = source[..pos]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    source[line_start..pos]
        .chars()
        .take_while(|character| *character == ' ' || *character == '\t')
        .collect()
}

#[derive(Debug)]
struct MemberSpan {
    key: String,
    key_start: usize,
    value_start: usize,
    value_end: usize,
}

#[derive(Debug)]
struct ObjectScan {
    members: Vec<MemberSpan>,
    close_brace: usize,
}

impl ObjectScan {
    /// Last occurrence wins, matching serde_json's duplicate-key behaviour.
    fn member(&self, key: &str) -> Option<&MemberSpan> {
        self.members.iter().rev().find(|member| member.key == key)
    }
}

/// String-aware JSONC scanner for the top-level object of a workspace file.
///
/// It walks only the outer object: member keys, their value byte spans and the
/// closing brace. Nested objects/arrays (settings, tasks, launch, ...) are
/// skipped by skip_value_at, comments are skipped outside strings, and // or
/// /* inside a string (URLs, globs) is not mistaken for a comment. The source
/// must already parse as JSONC; this scanner supplies positions for surgical
/// edits.
fn scan_top_level_object(source: &str) -> Result<ObjectScan, String> {
    let bytes = source.as_bytes();
    let mut pos = 0usize;
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        pos = 3;
    }
    skip_trivia_at(bytes, &mut pos)?;
    if bytes.get(pos) != Some(&b'{') {
        return Err("工作区文件格式无效（顶层必须是 JSON 对象）".into());
    }
    pos += 1;
    let mut members = Vec::new();
    loop {
        skip_trivia_at(bytes, &mut pos)?;
        match bytes.get(pos) {
            Some(b'}') => {
                let close_brace = pos;
                pos += 1;
                skip_trivia_at(bytes, &mut pos)?;
                if pos < bytes.len() {
                    return Err("工作区文件格式无效（对象结束后存在多余内容）".into());
                }
                return Ok(ObjectScan {
                    members,
                    close_brace,
                });
            }
            Some(b'"') => {}
            Some(_) => return Err("工作区文件格式无效（对象键必须是字符串）".into()),
            None => return Err("工作区文件格式无效（对象未结束）".into()),
        }
        let key_start = pos;
        skip_string_at(bytes, &mut pos)?;
        let key = serde_json::from_str::<String>(&source[key_start..pos])
            .map_err(|_| "工作区文件格式无效（对象键不是有效字符串）".to_string())?;
        skip_trivia_at(bytes, &mut pos)?;
        if bytes.get(pos) != Some(&b':') {
            return Err("工作区文件格式无效（对象键后缺少冒号）".into());
        }
        pos += 1;
        skip_trivia_at(bytes, &mut pos)?;
        let value_start = pos;
        skip_value_at(bytes, &mut pos)?;
        let value_end = pos;
        members.push(MemberSpan {
            key,
            key_start,
            value_start,
            value_end,
        });
        skip_trivia_at(bytes, &mut pos)?;
        match bytes.get(pos) {
            Some(b',') => pos += 1,
            Some(b'}') => {}
            Some(_) => return Err("工作区文件格式无效（对象成员之间缺少逗号）".into()),
            None => return Err("工作区文件格式无效（对象未结束）".into()),
        }
    }
}

fn skip_trivia_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    loop {
        while matches!(bytes.get(*pos), Some(byte) if byte.is_ascii_whitespace()) {
            *pos += 1;
        }
        match (bytes.get(*pos), bytes.get(*pos + 1)) {
            (Some(b'/'), Some(b'/')) => {
                *pos += 2;
                while *pos < bytes.len() && bytes[*pos] != b'\n' {
                    *pos += 1;
                }
            }
            (Some(b'/'), Some(b'*')) => skip_block_comment_at(bytes, pos)?,
            _ => return Ok(()),
        }
    }
}

fn skip_block_comment_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    *pos += 2;
    while *pos < bytes.len() {
        if bytes[*pos] == b'*' && bytes.get(*pos + 1) == Some(&b'/') {
            *pos += 2;
            return Ok(());
        }
        *pos += 1;
    }
    Err("工作区文件格式无效（块注释未结束）".into())
}

fn skip_string_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    *pos += 1;
    while *pos < bytes.len() {
        match bytes[*pos] {
            b'\\' => {
                if *pos + 1 >= bytes.len() {
                    break;
                }
                *pos += 2;
            }
            b'"' => {
                *pos += 1;
                return Ok(());
            }
            _ => *pos += 1,
        }
    }
    Err("工作区文件格式无效（字符串未结束）".into())
}

fn skip_container_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    let mut depth = 0usize;
    loop {
        match bytes.get(*pos) {
            Some(b'"') => skip_string_at(bytes, pos)?,
            Some(b'{') | Some(b'[') => {
                depth += 1;
                *pos += 1;
            }
            Some(b'}') | Some(b']') => {
                depth = depth.saturating_sub(1);
                *pos += 1;
                if depth == 0 {
                    return Ok(());
                }
            }
            Some(b'/') if matches!(bytes.get(*pos + 1), Some(b'/') | Some(b'*')) => {
                if bytes.get(*pos + 1) == Some(&b'*') {
                    skip_block_comment_at(bytes, pos)?;
                } else {
                    *pos += 2;
                    while *pos < bytes.len() && bytes[*pos] != b'\n' {
                        *pos += 1;
                    }
                }
            }
            Some(_) => *pos += 1,
            None => return Err("工作区文件格式无效（对象或数组未结束）".into()),
        }
    }
}

fn skip_scalar_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    let start = *pos;
    while *pos < bytes.len() {
        let byte = bytes[*pos];
        if byte.is_ascii_whitespace() || matches!(byte, b',' | b'}' | b']') {
            break;
        }
        if byte == b'/' && matches!(bytes.get(*pos + 1), Some(b'/') | Some(b'*')) {
            break;
        }
        *pos += 1;
    }
    if *pos == start {
        Err("工作区文件格式无效（缺少值）".into())
    } else {
        Ok(())
    }
}

fn skip_value_at(bytes: &[u8], pos: &mut usize) -> Result<(), String> {
    match bytes.get(*pos) {
        Some(b'"') => skip_string_at(bytes, pos),
        Some(b'{') | Some(b'[') => skip_container_at(bytes, pos),
        Some(_) => skip_scalar_at(bytes, pos),
        None => Err("工作区文件格式无效（缺少值）".into()),
    }
}

/// Write the spec through a hidden temp file in the same directory and rename it
/// into place. create_only re-checks the target just before the rename so a
/// spec that appeared meanwhile is never overwritten.
fn atomic_write_spec(
    path: &Path,
    content: &str,
    permissions: Option<fs::Permissions>,
    create_only: bool,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "无法定位工作区文件所在目录".to_string())?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "workspace".to_string());
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let temp = parent.join(format!(".{name}.lume-{}-{unique}.tmp", std::process::id()));

    let result = (|| -> Result<(), String> {
        {
            use std::io::Write;
            let mut handle =
                fs::File::create(&temp).map_err(|e| format!("无法创建临时文件（{e}）"))?;
            handle
                .write_all(content.as_bytes())
                .map_err(|e| format!("无法写入工作区文件（{e}）"))?;
            let _ = handle.sync_all();
        }
        if let Some(mode) = permissions {
            let _ = fs::set_permissions(&temp, mode);
        }
        if create_only {
            match fs::symlink_metadata(path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Ok(_) => return Err("工作区文件已存在，未覆盖".into()),
                Err(error) => return Err(format!("无法检查工作区文件路径（{error}）")),
            }
        }
        fs::rename(&temp, path).map_err(|e| format!("无法替换工作区文件（{e}）"))?;
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub fn canonical_dir(path: &str) -> Result<PathBuf, String> {
    let canonical =
        std::fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    if !canonical.is_dir() {
        return Err("该路径不是文件夹".into());
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-workspace-spec-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn commit_file(repo: &git2::Repository, name: &str) -> git2::Oid {
        let workdir = repo.workdir().unwrap().to_path_buf();
        std::fs::write(workdir.join(name), "lume\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new(name)).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let signature = git2::Signature::now("Lume", "lume@example.com").unwrap();
        let parents: Vec<git2::Commit> = repo
            .head()
            .ok()
            .and_then(|head| head.peel_to_commit().ok())
            .into_iter()
            .collect();
        let parents: Vec<&git2::Commit> = parents.iter().collect();
        repo.commit(Some("HEAD"), &signature, &signature, "add", &tree, &parents)
            .unwrap()
    }

    #[test]
    fn branch_label_matches_git_info_for_unborn_and_detached_heads() {
        let root = unique_dir("branch");
        let mut options = git2::RepositoryInitOptions::new();
        options.initial_head("main");
        let repo = git2::Repository::init_opts(&root, &options).unwrap();
        let path = root.to_string_lossy().to_string();

        let unborn = workspace_open_sync(&path).unwrap();
        assert!(unborn.is_git);
        assert_eq!(unborn.git_branch.as_deref(), Some("main"));

        let oid = commit_file(&repo, "a.md");
        assert_eq!(
            workspace_open_sync(&path).unwrap().git_branch.as_deref(),
            Some("main")
        );

        repo.set_head_detached(oid).unwrap();
        let detached = workspace_open_sync(&path).unwrap();
        let short: String = oid.to_string().chars().take(7).collect();
        assert_eq!(detached.git_branch, Some(short));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn closing_a_vanished_folder_still_removes_its_scope() {
        let root = unique_dir("vanished");
        let folder = root.join("docs");
        std::fs::create_dir_all(&folder).unwrap();
        let info = workspace_open_sync(&folder.to_string_lossy()).unwrap();
        std::fs::remove_dir_all(&folder).unwrap();

        workspace_close(info.path.clone()).unwrap();

        // Recreated at the same path, the folder must not be readable again.
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("note.md"), "secret").unwrap();
        assert!(!crate::scope::is_allowed(&folder.join("note.md")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_relative_and_absolute_folders_and_skips_missing() {
        let root = unique_dir("mixed");
        let alpha = root.join("alpha");
        let beta = root.join("beta");
        std::fs::create_dir_all(&alpha).unwrap();
        std::fs::create_dir_all(&beta).unwrap();
        let spec = root.join("lume.code-workspace");
        let absolute = serde_json::to_string(&beta.to_string_lossy().to_string()).unwrap();
        std::fs::write(
            &spec,
            format!(
                r#"{{"folders":[{{"path":"alpha"}},{{"path":{absolute},"name":"Beta"}},{{"path":"missing"}},{{"name":"no-path"}}]}}"#
            ),
        )
        .unwrap();

        let info = workspace_read_spec(spec.to_string_lossy().to_string()).unwrap();
        assert_eq!(info.folders.len(), 2);
        assert_eq!(info.skipped, 2);
        // The group identity in the renderer is the canonical spec path.
        assert_eq!(
            info.spec_path,
            std::fs::canonicalize(&spec)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert_eq!(
            info.folders[0].path,
            std::fs::canonicalize(&alpha)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert_eq!(info.folders[1].name, "Beta");
        assert_eq!(
            info.folders[1].path,
            std::fs::canonicalize(&beta)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn supports_compact_string_folder_entries() {
        let root = unique_dir("strings");
        let docs = root.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let spec = root.join("strings.code-workspace");
        std::fs::write(&spec, r#"{"folders":["docs"]}"#).unwrap();

        let info = workspace_read_spec(spec.to_string_lossy().to_string()).unwrap();
        assert_eq!(info.folders.len(), 1);
        assert_eq!(
            info.folders[0].path,
            docs.canonicalize().unwrap().to_string_lossy().to_string()
        );
        assert_eq!(info.folders[0].name, "docs");
        assert_eq!(info.skipped, 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn jsonc_comments_and_trailing_commas_are_accepted() {
        let root = unique_dir("jsonc");
        let docs = root.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let spec = root.join("jsonc.code-workspace");
        std::fs::write(
            &spec,
            r#"{
                // the team workspace
                "name": "Docs \"Team\"", /* block comment */
                "folders": [
                    { "path": "docs", "name": "https://example.com/a//b" },
                ],
            }"#,
        )
        .unwrap();

        let info = workspace_read_spec(spec.to_string_lossy().to_string()).unwrap();
        assert_eq!(info.name.as_deref(), Some("Docs \"Team\""));
        assert_eq!(info.folders.len(), 1);
        assert_eq!(info.folders[0].name, "https://example.com/a//b");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_specs_without_usable_folders() {
        let root = unique_dir("empty");
        let spec = root.join("empty.code-workspace");
        std::fs::write(&spec, r#"{"folders":[{"path":"nope"}]}"#).unwrap();
        let error = workspace_read_spec(spec.to_string_lossy().to_string()).unwrap_err();
        assert!(error.contains("没有可用的文件夹"));

        let malformed = root.join("malformed.code-workspace");
        std::fs::write(&malformed, "not json").unwrap();
        assert!(workspace_read_spec(malformed.to_string_lossy().to_string()).is_err());

        let no_folders = root.join("no-folders.code-workspace");
        std::fs::write(&no_folders, r#"{"settings":{}}"#).unwrap();
        assert!(workspace_read_spec(no_folders.to_string_lossy().to_string()).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    fn path_of(path: &Path) -> String {
        path.canonicalize().unwrap().to_string_lossy().to_string()
    }

    fn parse_spec_text(text: &str) -> serde_json::Value {
        serde_json::from_str(&strip_jsonc(text)).unwrap()
    }

    fn folder(path: &Path, name: &str) -> WorkspaceFolder {
        WorkspaceFolder {
            path: path.to_string_lossy().to_string(),
            name: name.to_string(),
        }
    }

    fn leftover_temp_files(dir: &Path) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".lume-"))
            .count()
    }

    #[test]
    fn create_spec_writes_pretty_json_with_folders_and_name() {
        let root = unique_dir("create");
        let alpha = root.join("alpha");
        let beta = root.join("beta");
        fs::create_dir_all(&alpha).unwrap();
        fs::create_dir_all(&beta).unwrap();
        let spec = root.join("team.code-workspace");

        let info = workspace_create_spec(
            spec.to_string_lossy().to_string(),
            vec![folder(&alpha, "Alpha"), folder(&beta, "  ")],
            Some("  Team Room  ".into()),
        )
        .unwrap();

        let text = fs::read_to_string(&spec).unwrap();
        assert!(text.ends_with('\n'));
        assert!(
            text.contains("\n  \"folders\": ["),
            "not pretty JSON: {text}"
        );
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["name"], "Team Room");
        let entries = value["folders"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["path"].as_str(), Some(path_of(&alpha).as_str()));
        assert_eq!(entries[0]["name"], "Alpha");
        // A blank per-folder name falls back to the folder basename.
        assert_eq!(entries[1]["name"], "beta");

        assert_eq!(info.name.as_deref(), Some("Team Room"));
        assert_eq!(info.folders.len(), 2);
        assert_eq!(info.folders[1].name, "beta");
        assert_eq!(info.skipped, 0);
        assert_eq!(info.spec_path, path_of(&spec));

        // Without a name the top-level member is omitted entirely.
        let unnamed = root.join("unnamed.code-workspace");
        let info = workspace_create_spec(
            unnamed.to_string_lossy().to_string(),
            vec![folder(&alpha, "")],
            None,
        )
        .unwrap();
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&unnamed).unwrap()).unwrap();
        assert!(value.get("name").is_none());
        assert_eq!(info.name, None);

        // A currently missing folder is kept verbatim (VS Code behaviour) and
        // reported as skipped instead of failing the whole create.
        let missing = root.join("later");
        let missed = workspace_create_spec(
            root.join("missing-root.code-workspace")
                .to_string_lossy()
                .to_string(),
            vec![folder(&alpha, "Alpha"), folder(&missing, "Later")],
            None,
        )
        .unwrap();
        assert_eq!(missed.folders.len(), 2);
        assert_eq!(missed.skipped, 1);
        assert_eq!(missed.folders[1].path, missing.to_string_lossy());

        // The atomic write leaves no temp file behind.
        assert_eq!(leftover_temp_files(&root), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn create_spec_refuses_existing_targets_and_invalid_paths() {
        let root = unique_dir("create-refuse");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let folders = vec![folder(&docs, "docs")];

        let existing = root.join("existing.code-workspace");
        let original = "{\n  \"folders\": [\"docs\"]\n}\n";
        fs::write(&existing, original).unwrap();
        let error = workspace_create_spec(
            existing.to_string_lossy().to_string(),
            folders.clone(),
            None,
        )
        .unwrap_err();
        assert!(error.contains("已存在"), "unexpected error: {error}");
        assert_eq!(fs::read_to_string(&existing).unwrap(), original);

        // A directory that happens to carry the spec extension is refused too.
        let directory = root.join("directory.code-workspace");
        fs::create_dir_all(&directory).unwrap();
        assert!(workspace_create_spec(
            directory.to_string_lossy().to_string(),
            folders.clone(),
            None
        )
        .is_err());

        // Wrong extension.
        let error = workspace_create_spec(
            root.join("spec.json").to_string_lossy().to_string(),
            folders.clone(),
            None,
        )
        .unwrap_err();
        assert!(
            error.contains(".code-workspace"),
            "unexpected error: {error}"
        );

        // Missing parent directory, empty folder list, and a non-directory.
        assert!(workspace_create_spec(
            root.join("missing")
                .join("team.code-workspace")
                .to_string_lossy()
                .to_string(),
            folders.clone(),
            None
        )
        .is_err());
        assert!(workspace_create_spec(
            root.join("empty.code-workspace")
                .to_string_lossy()
                .to_string(),
            Vec::new(),
            None
        )
        .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_spec_replaces_folders_and_preserves_settings_tasks_and_unknown_fields() {
        let root = unique_dir("update-preserve");
        let one = root.join("one");
        let two = root.join("two");
        let three = root.join("three");
        for dir in [&one, &two, &three] {
            fs::create_dir_all(dir).unwrap();
        }
        let spec = root.join("preserve.code-workspace");
        let original = r#"{
  // This comment and the settings below must survive the folders edit.
  "name": "Old Name",
  "folders": [
    { "path": "one", "name": "One" },
  ],
  "settings": {
    "editor.tabSize": 2, // keep me
    "files.exclude": { "**/.tmp": true }
  },
  "launch": { "configurations": [] },
  "tasks": { "version": "2.0.0", "tasks": [] },
  "extensions": { "recommendations": ["rust-lang.rust-analyzer"] },
  "x-lume-custom": { "flag": true }
}
"#;
        fs::write(&spec, original).unwrap();

        let info = workspace_update_spec(
            spec.to_string_lossy().to_string(),
            vec![folder(&two, "Two"), folder(&three, "Three")],
            None,
        )
        .unwrap();

        let text = fs::read_to_string(&spec).unwrap();
        assert!(
            text.contains("// This comment and the settings below must survive the folders edit.")
        );
        assert!(text.contains("// keep me"));
        assert!(text.contains("\"launch\""));
        assert!(text.contains("\"extensions\""));
        assert!(text.contains("\"x-lume-custom\""));
        assert!(text.ends_with("}\n"));

        let value = parse_spec_text(&text);
        assert_eq!(value["name"], "Old Name");
        assert_eq!(
            value["settings"],
            serde_json::json!({ "editor.tabSize": 2, "files.exclude": { "**/.tmp": true } })
        );
        assert_eq!(value["tasks"]["version"], "2.0.0");
        assert_eq!(
            value["extensions"]["recommendations"][0],
            "rust-lang.rust-analyzer"
        );
        assert_eq!(value["x-lume-custom"]["flag"], true);
        let entries = value["folders"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["path"].as_str(), Some(path_of(&two).as_str()));
        assert_eq!(entries[1]["path"].as_str(), Some(path_of(&three).as_str()));
        assert_eq!(entries[0]["name"], "Two");

        assert_eq!(info.name.as_deref(), Some("Old Name"));
        assert_eq!(info.folders.len(), 2);
        assert_eq!(info.skipped, 0);
        assert_eq!(info.spec_path, path_of(&spec));

        // A root that is currently unavailable is kept in the file (so a group
        // can still be managed) and surfaced through skipped instead of failing.
        let gone = root.join("gone");
        let info = workspace_update_spec(
            spec.to_string_lossy().to_string(),
            vec![folder(&two, "Two"), folder(&gone, "Gone")],
            None,
        )
        .unwrap();
        assert_eq!(info.skipped, 1);
        assert_eq!(info.folders.len(), 2);
        let value = parse_spec_text(&fs::read_to_string(&spec).unwrap());
        assert_eq!(
            value["folders"][1]["path"].as_str(),
            Some(gone.to_string_lossy().as_ref())
        );
        assert_eq!(leftover_temp_files(&root), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_spec_updates_inserts_and_keeps_the_name() {
        let root = unique_dir("update-name");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let folders = vec![folder(&docs, "docs")];

        let spec = root.join("named.code-workspace");
        fs::write(
            &spec,
            "{\n  \"name\": \"Old\",\n  \"folders\": [{ \"path\": \"docs\", \"name\": \"docs\" }]\n}\n",
        )
        .unwrap();
        workspace_update_spec(
            spec.to_string_lossy().to_string(),
            folders.clone(),
            Some("New".into()),
        )
        .unwrap();
        assert_eq!(
            parse_spec_text(&fs::read_to_string(&spec).unwrap())["name"],
            "New"
        );

        // name: None leaves an existing name untouched.
        workspace_update_spec(spec.to_string_lossy().to_string(), folders.clone(), None).unwrap();
        assert_eq!(
            parse_spec_text(&fs::read_to_string(&spec).unwrap())["name"],
            "New"
        );

        // No name member yet: inserting one keeps folders and settings.
        let unnamed = root.join("unnamed.code-workspace");
        fs::write(
            &unnamed,
            "{\n  \"folders\": [\"docs\"],\n  \"settings\": { \"a\": 1 }\n}\n",
        )
        .unwrap();
        workspace_update_spec(
            unnamed.to_string_lossy().to_string(),
            folders,
            Some("Added".into()),
        )
        .unwrap();
        let value = parse_spec_text(&fs::read_to_string(&unnamed).unwrap());
        assert_eq!(value["name"], "Added");
        assert_eq!(value["folders"].as_array().unwrap().len(), 1);
        assert_eq!(value["settings"]["a"], 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_spec_handles_jsonc_comments_and_trailing_commas() {
        let root = unique_dir("update-jsonc");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let spec = root.join("jsonc.code-workspace");
        fs::write(
            &spec,
            r#"{
  /* header comment */
  "folders": [
    { "path": "docs", "name": "docs" },
  ],
  // settings comment stays outside the folders array
  "settings": {
    "editor.tabSize": 4,
  },
}
"#,
        )
        .unwrap();
        workspace_update_spec(
            spec.to_string_lossy().to_string(),
            vec![folder(&docs, "Docs")],
            Some("JSONC".into()),
        )
        .unwrap();
        let text = fs::read_to_string(&spec).unwrap();
        assert!(text.contains("/* header comment */"));
        assert!(text.contains("// settings comment stays outside the folders array"));
        let value = parse_spec_text(&text);
        assert_eq!(value["name"], "JSONC");
        assert_eq!(value["folders"].as_array().unwrap().len(), 1);
        assert_eq!(value["folders"][0]["name"], "Docs");
        assert_eq!(value["settings"]["editor.tabSize"], 4);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_spec_inserts_folders_before_the_final_brace() {
        let root = unique_dir("update-insert");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let spec = root.join("insert.code-workspace");
        fs::write(
            &spec,
            "{\n  // settings only\n  \"settings\": { \"editor.wordWrap\": \"on\" }\n}\n",
        )
        .unwrap();
        workspace_update_spec(
            spec.to_string_lossy().to_string(),
            vec![folder(&docs, "docs")],
            None,
        )
        .unwrap();
        let text = fs::read_to_string(&spec).unwrap();
        assert!(text.contains("// settings only"));
        let value = parse_spec_text(&text);
        assert_eq!(value["folders"].as_array().unwrap().len(), 1);
        assert_eq!(value["settings"]["editor.wordWrap"], "on");

        // A single-line object without folders also gets one inserted.
        let single = root.join("single.code-workspace");
        fs::write(&single, "{\"settings\":{}}").unwrap();
        workspace_update_spec(
            single.to_string_lossy().to_string(),
            vec![folder(&docs, "docs")],
            None,
        )
        .unwrap();
        let value = parse_spec_text(&fs::read_to_string(&single).unwrap());
        assert_eq!(value["folders"].as_array().unwrap().len(), 1);
        assert_eq!(value["settings"], serde_json::json!({}));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_spec_rejects_malformed_source_without_touching_it() {
        let root = unique_dir("update-invalid");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let folders = vec![folder(&docs, "docs")];

        let malformed = root.join("malformed.code-workspace");
        fs::write(&malformed, "not json").unwrap();
        let before = fs::read_to_string(&malformed).unwrap();
        assert!(workspace_update_spec(
            malformed.to_string_lossy().to_string(),
            folders.clone(),
            Some("X".into())
        )
        .is_err());
        assert_eq!(fs::read_to_string(&malformed).unwrap(), before);

        let broken = root.join("broken.code-workspace");
        let broken_content = "{\n  \"folders\": [\n}\n";
        fs::write(&broken, broken_content).unwrap();
        assert!(
            workspace_update_spec(broken.to_string_lossy().to_string(), folders.clone(), None)
                .is_err()
        );
        assert_eq!(fs::read_to_string(&broken).unwrap(), broken_content);

        // Missing file, a directory and the wrong extension are refused.
        assert!(workspace_update_spec(
            root.join("missing.code-workspace")
                .to_string_lossy()
                .to_string(),
            folders.clone(),
            None
        )
        .is_err());
        let directory = root.join("directory.code-workspace");
        fs::create_dir_all(&directory).unwrap();
        assert!(workspace_update_spec(
            directory.to_string_lossy().to_string(),
            folders.clone(),
            None
        )
        .is_err());
        let wrong = root.join("wrong.json");
        let wrong_content = "{\n  \"folders\": []\n}\n";
        fs::write(&wrong, wrong_content).unwrap();
        let error =
            workspace_update_spec(wrong.to_string_lossy().to_string(), folders, None).unwrap_err();
        assert!(
            error.contains(".code-workspace"),
            "unexpected error: {error}"
        );
        assert_eq!(fs::read_to_string(&wrong).unwrap(), wrong_content);

        assert_eq!(leftover_temp_files(&root), 0);
        let _ = fs::remove_dir_all(&root);
    }
}
