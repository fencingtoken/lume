//! The VS Code .code-workspace file format: folder entries, JSONC tolerance,
//! folder normalisation and the surgical, atomic rewrite of an existing spec.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub(super) const MAX_SPEC_BYTES: u64 = 2 * 1024 * 1024;
const SPEC_EXTENSION: &str = ".code-workspace";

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

/// Strip JSONC comments and trailing commas so VS Code workspace files load.
///
/// The scanner is string-aware: `//` inside a URL or a glob is preserved, and
/// escaped quotes do not end a string. Newlines are kept so serde error
/// positions still point near the right line.
pub(super) fn strip_jsonc(input: &str) -> String {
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

/// On-file shape of a freshly created spec: optional name first, then the
/// folders array with { "path": ..., "name": ... } entries.
#[derive(Serialize)]
pub(super) struct WorkspaceSpecFile<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) name: Option<&'a str>,
    pub(super) folders: &'a [WorkspaceFolder],
}

pub(super) fn has_spec_extension(path: &Path) -> bool {
    path.file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .map(|name| name.ends_with(SPEC_EXTENSION))
        .unwrap_or(false)
}

/// Validate the not-yet-existing target of workspace_create_spec and return
/// its canonical parent + file name (the parent exists and is a directory, the
/// file itself must not exist).
pub(super) fn prepare_create_target(path: &str) -> Result<PathBuf, String> {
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
        dunce::canonicalize(&parent).map_err(|e| format!("工作区文件所在目录不存在（{e}）"))?;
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
pub(super) fn resolve_spec_folders(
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
        let (path, available) = match dunce::canonicalize(&candidate) {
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

pub(super) fn normalize_spec_name(name: Option<String>) -> Result<Option<String>, String> {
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
pub(super) fn parse_spec_value(source: &str) -> Result<serde_json::Value, String> {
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

pub(super) fn replace_or_insert_name(source: &str, name: &str) -> Result<String, String> {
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

pub(super) fn replace_or_insert_folders(
    source: &str,
    folders: &[WorkspaceFolder],
) -> Result<String, String> {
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
pub(super) fn atomic_write_spec(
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
