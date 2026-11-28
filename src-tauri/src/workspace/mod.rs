use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

mod spec;

use spec::{
    atomic_write_spec, has_spec_extension, normalize_spec_name, parse_spec_value,
    prepare_create_target, replace_or_insert_folders, replace_or_insert_name, resolve_spec_folders,
    strip_jsonc, WorkspaceFolder, WorkspaceSpecFile, WorkspaceSpecInfo, MAX_SPEC_BYTES,
};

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

/// Runs off the main thread: resolving the folder and opening its repository
/// can stall on a slow or network volume, and launch reopens every workspace.
#[tauri::command]
pub async fn workspace_open(path: String) -> Result<WorkspaceInfo, String> {
    crate::blocking::run(move || workspace_open_sync(&path)).await
}

fn workspace_open_sync(path: &str) -> Result<WorkspaceInfo, String> {
    let canonical =
        dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    if !canonical.is_dir() {
        return Err("该路径不是文件夹".into());
    }
    crate::files::scope::register(&canonical);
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
    crate::files::scope::unregister(Path::new(path.trim()));
    Ok(())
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
        dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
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
        match dunce::canonicalize(&candidate) {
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
    let canonical = dunce::canonicalize(&requested).map_err(|e| format!("无法访问该路径（{e}）"))?;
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

pub fn canonical_dir(path: &str) -> Result<PathBuf, String> {
    let canonical =
        dunce::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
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
        assert!(!crate::files::scope::is_allowed(&folder.join("note.md")));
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
            dunce::canonicalize(&spec)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert_eq!(
            info.folders[0].path,
            dunce::canonicalize(&alpha)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert_eq!(info.folders[1].name, "Beta");
        assert_eq!(
            info.folders[1].path,
            dunce::canonicalize(&beta)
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
            dunce::canonicalize(&docs).unwrap().to_string_lossy().to_string()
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
        dunce::canonicalize(&path).unwrap().to_string_lossy().to_string()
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
