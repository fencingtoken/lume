use serde::Serialize;
use std::path::{Path, PathBuf};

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

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFolder {
    pub path: String,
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

#[tauri::command]
pub fn workspace_open(path: String) -> Result<WorkspaceInfo, String> {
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
        branch = repo
            .head()
            .ok()
            .and_then(|head| head.shorthand().map(|s| s.to_string()))
            .filter(|s| !s.is_empty());
        if branch.is_none() {
            if let Ok(head) = repo.head() {
                branch = head.target().map(|oid| oid.to_string()[..8].to_string());
            }
        }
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

#[tauri::command]
pub fn workspace_close(path: String) -> Result<(), String> {
    let canonical =
        std::fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    crate::scope::unregister(&canonical);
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
    const MAX_SPEC_BYTES: u64 = 2 * 1024 * 1024;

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
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("无法解析工作区文件（{e}）"))?;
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
}
