use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    #[serde(default)]
    pub settings: serde_json::Value,
    #[serde(default)]
    pub workspaces: serde_json::Value,
    #[serde(default)]
    pub session: serde_json::Value,
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
pub fn state_load(app: tauri::AppHandle) -> Result<PersistedState, String> {
    let path = state_path(&app)?;
    if !path.exists() {
        return Ok(PersistedState::default());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("cannot read state: {e}"))?;
    match serde_json::from_str::<PersistedState>(&text) {
        Ok(state) => Ok(state),
        Err(_) => {
            let backup = path.with_extension("json.bak");
            let _ = fs::rename(&path, backup);
            Ok(PersistedState::default())
        }
    }
}

#[tauri::command]
pub fn state_save(app: tauri::AppHandle, state: PersistedState) -> Result<(), String> {
    let path = state_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    let text =
        serde_json::to_string_pretty(&state).map_err(|e| format!("cannot serialize state: {e}"))?;
    fs::write(&tmp, text).map_err(|e| format!("cannot write state: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("cannot commit state: {e}"))?;
    Ok(())
}
