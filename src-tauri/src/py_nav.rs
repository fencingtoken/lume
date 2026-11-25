//! Lightweight Python import resolution and declaration search.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PyImportResolution {
    pub path: Option<String>,
    pub dir: Option<String>,
    pub external: bool,
    pub module: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PySymbolHit {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub preview: String,
    pub kind: String,
}

fn candidate_paths(base: &Path, module: &str) -> Vec<PathBuf> {
    let mut result = Vec::new();
    if module.is_empty() {
        result.push(base.to_path_buf());
        return result;
    }
    let relative = PathBuf::from(module.replace('.', "/"));
    result.push(base.join(&relative).with_extension("py"));
    result.push(base.join(&relative));
    result.push(base.join(&relative).join("__init__.py"));
    result
}

fn resolve_from_base(base: &Path, module: &str) -> Option<PathBuf> {
    for candidate in candidate_paths(base, module) {
        if candidate.is_file() {
            return Some(candidate);
        }
        if candidate.is_dir() {
            let init = candidate.join("__init__.py");
            if init.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn package_roots(file_path: &Path, workspace: &Path) -> Vec<PathBuf> {
    let mut roots = vec![workspace.to_path_buf()];
    let mut current = file_path.parent();
    while let Some(dir) = current {
        if dir.starts_with(workspace) && !roots.iter().any(|root| root == dir) {
            roots.push(dir.to_path_buf());
        }
        if dir == workspace || !dir.starts_with(workspace) {
            break;
        }
        current = dir.parent();
    }
    roots
}

fn python_sys_path() -> Vec<PathBuf> {
    let script = "import sys, json; print(json.dumps([p for p in sys.path if p]))";
    for python in ["python3", "python"] {
        let Ok(output) = Command::new(python).args(["-c", script]).output() else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        if let Ok(entries) = serde_json::from_str::<Vec<String>>(text.trim()) {
            return entries.into_iter().map(PathBuf::from).collect();
        }
    }
    Vec::new()
}

#[tauri::command]
pub async fn py_resolve_import(
    workspace_path: String,
    file_path: String,
    module: String,
    level: u32,
) -> Result<PyImportResolution, String> {
    crate::blocking::run(move || {
        resolve_py_import_sync(&workspace_path, &file_path, &module, level)
    })
    .await
}

fn resolve_py_import_sync(
    workspace_path: &str,
    file_path: &str,
    module: &str,
    level: u32,
) -> Result<PyImportResolution, String> {
    let workspace = PathBuf::from(workspace_path);
    let file = PathBuf::from(file_path);
    if !module
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.')
    {
        return Err("导入路径无效".into());
    }
    if level > 0 {
        let mut base = file.parent().ok_or("无法定位当前文件目录")?.to_path_buf();
        for _ in 1..level {
            base = base.parent().ok_or("相对导入超出目录范围")?.to_path_buf();
        }
        let resolved = resolve_from_base(&base, module);
        let path = resolved
            .as_ref()
            .filter(|path| path.is_file())
            .map(|path| path.to_string_lossy().into_owned());
        let dir = resolved
            .as_ref()
            .filter(|path| path.is_dir())
            .map(|path| path.to_string_lossy().into_owned());
        return Ok(PyImportResolution {
            path,
            dir,
            external: false,
            module: module.to_string(),
        });
    }
    for root in package_roots(&file, &workspace) {
        if let Some(resolved) = resolve_from_base(&root, module) {
            let path = resolved
                .is_file()
                .then(|| resolved.to_string_lossy().into_owned());
            let dir = resolved
                .is_dir()
                .then(|| resolved.to_string_lossy().into_owned());
            return Ok(PyImportResolution {
                path,
                dir,
                external: false,
                module: module.to_string(),
            });
        }
    }
    for root in python_sys_path() {
        if let Some(resolved) = resolve_from_base(&root, module) {
            let path = resolved
                .is_file()
                .then(|| resolved.to_string_lossy().into_owned());
            let dir = resolved
                .is_dir()
                .then(|| resolved.to_string_lossy().into_owned());
            return Ok(PyImportResolution {
                path,
                dir,
                external: true,
                module: module.to_string(),
            });
        }
    }
    Ok(PyImportResolution {
        path: None,
        dir: None,
        external: true,
        module: module.to_string(),
    })
}

#[tauri::command]
pub async fn py_find_symbols(path: String, name: String) -> Result<Vec<PySymbolHit>, String> {
    crate::blocking::run(move || find_py_symbols_sync(&path, &name)).await
}

fn find_py_symbols_sync(path: &str, name: &str) -> Result<Vec<PySymbolHit>, String> {
    let root = PathBuf::from(path);
    if !root.exists() {
        return Err("Python 模块不存在".into());
    }
    let escaped = regex::escape(name);
    let func = regex::Regex::new(&format!(r"^\s*(?:async\s+)?def\s+({escaped})\b")).unwrap();
    let class = regex::Regex::new(&format!(r"^\s*class\s+({escaped})\b")).unwrap();
    let mut files = Vec::new();
    if root.is_file() {
        files.push(root);
    } else {
        let mut entries: Vec<PathBuf> = fs::read_dir(&root)
            .map_err(|error| error.to_string())?
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("py"))
            .collect();
        entries.sort();
        files.extend(entries);
    }
    let mut hits = Vec::new();
    for file in files {
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        for (index, line) in text.lines().enumerate() {
            let matched = if let Some(captures) = func.captures(line) {
                captures.get(1).map(|m| ("function", m.start()))
            } else if let Some(captures) = class.captures(line) {
                captures.get(1).map(|m| ("class", m.start()))
            } else {
                None
            };
            let Some((kind, start)) = matched else {
                continue;
            };
            hits.push(PySymbolHit {
                path: file.to_string_lossy().into_owned(),
                line: (index + 1) as u32,
                column: (line[..start].chars().count() + 1) as u32,
                preview: line.trim().chars().take(180).collect(),
                kind: kind.to_string(),
            });
            if hits.len() >= 40 {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lume-py-nav-{label}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_relative_module_file() {
        let root = temp_dir("relative");
        fs::create_dir_all(root.join("pkg")).unwrap();
        fs::write(root.join("pkg/__init__.py"), "").unwrap();
        fs::write(root.join("pkg/mod.py"), "def helper():\n    pass\n").unwrap();
        fs::write(root.join("pkg/main.py"), "from .mod import helper\n").unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("pkg/main.py").to_string_lossy(),
            "mod",
            1,
        )
        .unwrap();
        assert!(!result.external);
        assert_eq!(
            result.path.as_deref(),
            Some(root.join("pkg/mod.py").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn resolves_absolute_package_dir() {
        let root = temp_dir("absolute");
        fs::create_dir_all(root.join("app/models")).unwrap();
        fs::write(root.join("app/__init__.py"), "").unwrap();
        fs::write(
            root.join("app/models/__init__.py"),
            "class User:\n    pass\n",
        )
        .unwrap();
        let result = resolve_py_import_sync(
            &root.to_string_lossy(),
            &root.join("app/main.py").to_string_lossy(),
            "app.models",
            0,
        )
        .unwrap();
        assert_eq!(
            result.dir.as_deref(),
            Some(root.join("app/models").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn finds_python_symbols() {
        let root = temp_dir("symbols");
        let file = root.join("mod.py");
        fs::write(&file, "def helper():\n    pass\nclass Thing:\n    pass\n").unwrap();
        let hits = find_py_symbols_sync(&file.to_string_lossy(), "helper").unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].kind, "function");
        let classes = find_py_symbols_sync(&file.to_string_lossy(), "Thing").unwrap();
        assert_eq!(classes[0].kind, "class");
    }
}
