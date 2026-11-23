use serde::Serialize;
use std::path::PathBuf;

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

#[tauri::command]
pub fn workspace_open(path: String) -> Result<WorkspaceInfo, String> {
    let canonical = std::fs::canonicalize(path.trim())
        .map_err(|e| format!("无法访问该路径（{e}）"))?;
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
    let canonical = std::fs::canonicalize(path.trim()).map_err(|e| format!("无法访问该路径（{e}）"))?;
    crate::scope::unregister(&canonical);
    Ok(())
}

pub fn canonical_dir(path: &str) -> Result<PathBuf, String> {
    let canonical = std::fs::canonicalize(path.trim())
        .map_err(|e| format!("无法访问该路径（{e}）"))?;
    if !canonical.is_dir() {
        return Err("该路径不是文件夹".into());
    }
    Ok(canonical)
}
