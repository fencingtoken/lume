//! Read-only grants for files opened from outside every workspace (a Finder
//! drop on the preview area; see `openDroppedEntries` in the renderer).
//!
//! The renderer cannot choose what becomes readable: a grant starts only from
//! a path of the current native drop or of a system open request (Finder
//! "Open With", `open -a`; see `app::open_request`), both checked by
//! `clipboard::is_drop_granted`. Granted
//! files are persisted in `outside-grants.json` in the app data folder, so a
//! tab restored after a relaunch can be granted again, and only those files.
//! The renderer reports the outside tabs it still has (`fs_outside_retain`);
//! anything else is revoked and forgotten.
//!
//! A grant covers the file's folder, so relative Markdown images load, except
//! for sensitive folders (~/.ssh, ~/.gnupg, ~/.aws, ~/Library/Keychains and
//! below) and folders too broad to share (/, /Users, home): there only the
//! file itself is readable. Never writable, listed, searched or watched.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};

const STORE_FILE: &str = "outside-grants.json";
/// Upper bound on remembered files; the oldest are not tracked by age, so the
/// list simply stops growing (tabs are retained/revoked on every persist).
const GRANT_LIMIT: usize = 512;
/// Home-relative folders whose siblings must never become readable.
const SENSITIVE: &[&str] = &[".ssh", ".gnupg", ".aws", "Library/Keychains"];

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    #[serde(default)]
    files: Vec<PathBuf>,
}

/// True for a folder inside (or equal to) one of the sensitive home folders.
pub(super) fn is_sensitive(dir: &Path, home: Option<&Path>) -> bool {
    let Some(home) = home else { return false };
    SENSITIVE.iter().any(|rel| dir.starts_with(home.join(rel)))
}

/// The file system root, top-level folders (/Users, /Volumes) and the home
/// folder or any of its ancestors are too broad to share as a whole.
pub(super) fn too_broad(dir: &Path, home: Option<&Path>) -> bool {
    dir.components().count() <= 2 || home.is_some_and(|home| home.starts_with(dir))
}

pub(super) struct Grants {
    /// Files that may be granted (persisted).
    allowed: BTreeSet<PathBuf>,
    /// Files granted in this run (drive the scope).
    active: BTreeSet<PathBuf>,
    store: Option<PathBuf>,
    home: Option<PathBuf>,
}

impl Grants {
    pub(super) fn load(store: Option<PathBuf>, home: Option<PathBuf>) -> Self {
        let allowed = store
            .as_ref()
            .and_then(|path| fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .map(|stored| stored.files.into_iter().filter(|path| path.is_absolute()).take(GRANT_LIMIT).collect())
            .unwrap_or_default();
        Self { allowed, active: BTreeSet::new(), store, home }
    }

    fn save(&self) -> Result<(), String> {
        let Some(path) = &self.store else { return Ok(()) };
        let body = serde_json::to_vec_pretty(&Stored { files: self.allowed.iter().cloned().collect() })
            .map_err(|e| e.to_string())?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, body).map_err(|e| e.to_string())?;
        fs::rename(&tmp, path).map_err(|e| e.to_string())
    }

    /// Grant read access for `file`. `dropped` says the path is part of the
    /// current native drop; otherwise it must be in the persisted list.
    /// Returns true when the folder (not only the file) became readable.
    pub(super) fn grant(&mut self, file: &Path, dropped: bool) -> Result<bool, String> {
        let canonical = dunce::canonicalize(&file).map_err(|e| format!("无法访问该文件（{e}）"))?;
        if !canonical.is_file() {
            return Err("Not a file".into());
        }
        if !dropped && !self.allowed.contains(&canonical) {
            return Err("该文件没有经过拖入授权".into());
        }
        if !self.allowed.contains(&canonical) {
            if self.allowed.len() >= GRANT_LIMIT {
                return Err("外部文件授权过多，请先关闭一些外部文件标签".into());
            }
            self.allowed.insert(canonical.clone());
            self.save()?;
        }
        self.active.insert(canonical.clone());
        Ok(self.folder_of(&canonical).is_some())
    }

    /// Keep only the files the renderer still shows; returns true if any was revoked.
    pub(super) fn retain(&mut self, keep: &[PathBuf]) -> bool {
        let keep: BTreeSet<PathBuf> = keep
            .iter()
            .flat_map(|path| [Some(path.clone()), dunce::canonicalize(&path).ok()])
            .flatten()
            .collect();
        let before = (self.allowed.len(), self.active.len());
        self.allowed.retain(|path| keep.contains(path));
        self.active.retain(|path| keep.contains(path));
        let changed = before != (self.allowed.len(), self.active.len());
        if changed {
            let _ = self.save();
        }
        changed
    }

    fn folder_of(&self, file: &Path) -> Option<PathBuf> {
        let dir = file.parent()?;
        let home = self.home.as_deref();
        (!is_sensitive(dir, home) && !too_broad(dir, home)).then(|| dir.to_path_buf())
    }

    /// (folders, single files) readable for the active grants.
    pub(super) fn reads(&self) -> (Vec<PathBuf>, Vec<PathBuf>) {
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        for file in &self.active {
            match self.folder_of(file) {
                Some(dir) if !dirs.contains(&dir) => dirs.push(dir),
                Some(_) => {}
                None => files.push(file.clone()),
            }
        }
        (dirs, files)
    }
}
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| dunce::canonicalize(&home).unwrap_or(home))
}

fn grants() -> MutexGuard<'static, Grants> {
    static GRANTS: OnceLock<Mutex<Grants>> = OnceLock::new();
    GRANTS
        .get_or_init(|| Mutex::new(Grants::load(None, home_dir())))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn apply(grants: &Grants) {
    let (dirs, files) = grants.reads();
    crate::files::scope::set_outside_reads(dirs, files);
}

/// Load the persisted list from the app data folder (called once in setup).
pub(crate) fn init(app: &tauri::App) {
    use tauri::Manager;
    let store = app.path().app_data_dir().ok().map(|dir| dir.join(STORE_FILE));
    *grants() = Grants::load(store, home_dir());
}

/// Read-only access for a file outside every workspace: dropped from Finder
/// now, or remembered from an earlier drop (restored tab). Returns true when
/// its folder is readable too (relative Markdown images).
#[tauri::command]
pub async fn fs_grant_read_dir(path: String) -> Result<bool, String> {
    crate::blocking::run(move || {
        let file = Path::new(path.trim());
        let dropped = crate::files::clipboard::is_drop_granted(file);
        let mut grants = grants();
        let folder = grants.grant(file, dropped)?;
        apply(&grants);
        Ok(folder)
    })
    .await
}

/// The outside tabs the renderer still has; every other grant is revoked
/// and removed from the persisted list.
#[tauri::command]
pub async fn fs_outside_retain(paths: Vec<String>) -> Result<(), String> {
    crate::blocking::run(move || {
        let keep: Vec<PathBuf> = paths.iter().map(|path| PathBuf::from(path.trim())).collect();
        let mut grants = grants();
        if grants.retain(&keep) {
            apply(&grants);
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-outside-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        dunce::canonicalize(&dir).unwrap()
    }

    #[test]
    fn only_dropped_or_remembered_files_are_granted() {
        let dir = temp("auth");
        fs::write(dir.join("a.md"), "a").unwrap();
        fs::write(dir.join("b.md"), "b").unwrap();
        let mut grants = Grants::load(None, Some(PathBuf::from("/nonexistent-home")));
        let error = grants.grant(&dir.join("a.md"), false).unwrap_err();
        assert!(error.contains("授权"), "unexpected error: {error}");
        assert!(grants.reads().0.is_empty() && grants.reads().1.is_empty());
        assert!(grants.grant(&dir.join("a.md"), true).unwrap());
        assert_eq!(grants.reads().0, vec![dir.clone()]);
        // Remembered now: a second grant (restored tab) needs no drop.
        assert!(grants.grant(&dir.join("a.md"), false).is_ok());
        assert!(grants.grant(&dir.join("b.md"), false).is_err());
        assert!(grants.grant(&dir, true).is_err());
    }

    #[test]
    fn sensitive_and_broad_folders_grant_only_the_file() {
        let home = temp("home");
        let ssh = home.join(".ssh");
        let keychains = home.join("Library/Keychains/sub");
        fs::create_dir_all(&ssh).unwrap();
        fs::create_dir_all(&keychains).unwrap();
        fs::write(ssh.join("id_rsa"), "key").unwrap();
        fs::write(keychains.join("x.db"), "k").unwrap();
        fs::write(home.join("notes.md"), "n").unwrap();
        let mut grants = Grants::load(None, Some(home.clone()));
        assert!(!grants.grant(&ssh.join("id_rsa"), true).unwrap());
        assert!(!grants.grant(&keychains.join("x.db"), true).unwrap());
        assert!(!grants.grant(&home.join("notes.md"), true).unwrap());
        let (dirs, files) = grants.reads();
        assert!(dirs.is_empty(), "no folder may be granted: {dirs:?}");
        assert_eq!(files.len(), 3);
        assert!(is_sensitive(&home.join(".aws/sso"), Some(&home)));
        assert!(is_sensitive(&home.join(".gnupg"), Some(&home)));
        assert!(!is_sensitive(&home.join("Desktop"), Some(&home)));
        assert!(too_broad(Path::new("/"), Some(&home)));
        assert!(too_broad(Path::new("/Users"), Some(&home)));
    }

    #[test]
    fn grants_persist_across_restarts_and_closing_revokes_them() {
        let dir = temp("persist");
        let store = dir.join("data/outside-grants.json");
        fs::create_dir_all(dir.join("docs")).unwrap();
        let file = dir.join("docs/report.md");
        fs::write(&file, "r").unwrap();
        let mut first = Grants::load(Some(store.clone()), None);
        first.grant(&file, true).unwrap();
        assert!(store.exists());

        // Relaunch: remembered, but inactive until the tab asks again.
        let mut second = Grants::load(Some(store.clone()), None);
        assert!(second.reads().0.is_empty());
        assert!(second.grant(&file, false).unwrap());
        assert_eq!(second.reads().0, vec![dir.join("docs")]);

        // Tab closed: revoked now and forgotten for the next launch.
        assert!(second.retain(&[]));
        assert!(second.reads().0.is_empty());
        let mut third = Grants::load(Some(store), None);
        assert!(third.grant(&file, false).is_err());
    }

    #[test]
    fn system_open_requests_authorize_outside_reads() {
        let dir = temp("opened");
        fs::write(dir.join("opened.md"), "o").unwrap();
        fs::write(dir.join("sibling.md"), "s").unwrap();
        let mut grants = Grants::load(None, Some(PathBuf::from("/nonexistent-home")));
        let file = dir.join("opened.md");
        assert!(!crate::files::clipboard::is_drop_granted(&file));
        crate::files::clipboard::grant_opened(&[file.clone()]);
        let dropped = crate::files::clipboard::is_drop_granted(&file);
        assert!(dropped);
        assert!(grants.grant(&file, dropped).unwrap());
        let sibling = dir.join("sibling.md");
        let sibling_dropped = crate::files::clipboard::is_drop_granted(&sibling);
        assert!(grants.grant(&sibling, sibling_dropped).is_err());
    }

    #[test]
    fn retain_matches_raw_and_canonical_paths() {
        let dir = temp("retain");
        fs::write(dir.join("a.md"), "a").unwrap();
        let mut grants = Grants::load(None, None);
        grants.grant(&dir.join("a.md"), true).unwrap();
        let raw = dir.join("./a.md");
        assert!(!grants.retain(&[raw]));
        assert_eq!(grants.reads().0.len(), 1);
    }
}
