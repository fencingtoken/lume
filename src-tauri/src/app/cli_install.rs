#![cfg_attr(not(target_os = "macos"), allow(dead_code))]
//! "Install 'lume' Command": a `/usr/local/bin/lume` symlink to the script
//! shipped in this app bundle (`Contents/Resources/bin/lume`).
//!
//! The script finds its bundle from its own resolved location, so the link only
//! has to point at the right copy of Lume. Install writes the link directly when
//! `/usr/local/bin` is writable and otherwise asks for administrator rights
//! through `osascript … with administrator privileges`, running only
//! `mkdir -p` and `ln -sfn`. Uninstall removes the link only when it points at
//! this bundle's script; a link to anything else is reported and left alone.
//!
//! This file is macOS-only; Windows manages the `PATH` entry of the command
//! the installer ships (`cli_install_windows.rs`).

use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

/// Where the command is installed. Fixed: it is the path the menu promises.
pub(crate) const LINK_PATH: &str = "/usr/local/bin/lume";

/// The script inside the bundle's Resources directory (tauri.conf.json
/// bundle.resources maps `resources/bin/lume` here).
const SCRIPT_IN_RESOURCES: &str = "bin/lume";

/// What currently sits at the link path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LinkState {
    Missing,
    /// A symlink that resolves to this bundle's script.
    Ours,
    /// A symlink to anything else (another Lume copy, another tool, dangling).
    OtherLink(PathBuf),
    /// A regular file or directory; never created by Lume.
    NotLink,
}

/// Result reported to the renderer, which turns it into a toast.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum CliOutcome {
    #[serde(rename_all = "camelCase")]
    Installed { link: String, script: String },
    #[serde(rename_all = "camelCase")]
    Uninstalled { link: String },
    /// Uninstall found nothing at the link path.
    #[serde(rename_all = "camelCase")]
    NotInstalled { link: String },
    /// Uninstall found a link (or file) that is not ours and left it alone.
    #[serde(rename_all = "camelCase")]
    Foreign { link: String, target: Option<String> },
    /// Install found a regular file or directory at the link path.
    #[serde(rename_all = "camelCase")]
    Blocked { link: String },
    /// Running outside a .app bundle (`tauri dev`): there is nothing to link to.
    NotBundled,
    /// The user dismissed the administrator password dialog.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum InstallPlan {
    Link,
    Refuse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UninstallPlan {
    /// Remove the link; carries the raw target that was read, so the
    /// privileged removal can re-check it has not changed.
    Remove(PathBuf),
    Nothing,
    LeaveForeign(Option<PathBuf>),
}

fn plan_install(state: &LinkState) -> InstallPlan {
    match state {
        // Reinstalling over our own link, or taking over a link left by
        // another copy (QA vs release) are both expected.
        LinkState::Missing | LinkState::Ours | LinkState::OtherLink(_) => InstallPlan::Link,
        LinkState::NotLink => InstallPlan::Refuse,
    }
}

fn plan_uninstall(state: &LinkState, raw_target: Option<PathBuf>) -> UninstallPlan {
    match state {
        LinkState::Missing => UninstallPlan::Nothing,
        LinkState::Ours => match raw_target {
            Some(target) => UninstallPlan::Remove(target),
            None => UninstallPlan::Nothing,
        },
        LinkState::OtherLink(target) => UninstallPlan::LeaveForeign(Some(target.clone())),
        LinkState::NotLink => UninstallPlan::LeaveForeign(None),
    }
}

/// Lexical normalisation (no filesystem access) for dangling links.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Whether `target`, read from the symlink at `link`, resolves to `script`.
fn link_points_to(link: &Path, target: &Path, script: &Path) -> bool {
    let resolved = if target.is_absolute() {
        target.to_path_buf()
    } else {
        link.parent().unwrap_or(Path::new("/")).join(target)
    };
    match (dunce::canonicalize(&resolved), dunce::canonicalize(script)) {
        (Ok(a), Ok(b)) => a == b,
        _ => normalize(&resolved) == normalize(script),
    }
}

pub(crate) fn link_state(link: &Path, script: &Path) -> LinkState {
    let Ok(meta) = std::fs::symlink_metadata(link) else {
        return LinkState::Missing;
    };
    if !meta.file_type().is_symlink() {
        return LinkState::NotLink;
    }
    match std::fs::read_link(link) {
        Ok(target) if link_points_to(link, &target, script) => LinkState::Ours,
        Ok(target) => LinkState::OtherLink(target),
        Err(_) => LinkState::OtherLink(PathBuf::new()),
    }
}

/// The script inside this bundle, or None when not running from a .app
/// (`<Name>.app/Contents/Resources/bin/lume`).
pub(crate) fn bundled_script(resource_dir: &Path) -> Option<PathBuf> {
    let script = resource_dir.join(SCRIPT_IN_RESOURCES);
    let resources = script.parent()?.parent()?;
    let contents = resources.parent()?;
    let app = contents.parent()?;
    let in_bundle = resources.file_name()? == "Resources"
        && contents.file_name()? == "Contents"
        && app.extension()? == "app";
    (in_bundle && script.is_file()).then_some(script)
}

/// POSIX shell single-quoting.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Contents of an AppleScript string literal (the surrounding quotes excluded).
fn applescript_escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn install_shell_command(script: &Path, link: &Path) -> String {
    let dir = link.parent().unwrap_or(Path::new("/"));
    format!(
        "/bin/mkdir -p {} && /bin/ln -sfn {} {}",
        shell_quote(&dir.to_string_lossy()),
        shell_quote(&script.to_string_lossy()),
        shell_quote(&link.to_string_lossy()),
    )
}

/// Removes the link only if it still is a symlink with the target read before.
fn uninstall_shell_command(link: &Path, raw_target: &Path) -> String {
    let link = shell_quote(&link.to_string_lossy());
    format!(
        "if [ -L {link} ] && [ \"$(/usr/bin/readlink {link})\" = {} ]; then /bin/rm -f {link}; fi",
        shell_quote(&raw_target.to_string_lossy()),
    )
}

/// The single `-e` argument given to /usr/bin/osascript.
fn admin_applescript(shell: &str, prompt: &str) -> String {
    format!(
        "do shell script \"{}\" with prompt \"{}\" with administrator privileges",
        applescript_escape(shell),
        applescript_escape(prompt),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AdminResult {
    Done,
    Cancelled,
}

/// Runs one shell command with administrator rights; injected so tests never
/// open the password dialog.
type AdminRunner<'a> = &'a dyn Fn(&str) -> Result<AdminResult, String>;

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
fn symlink(original: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(original, link)
}

/// Never reached: run_command refuses before planning on non-macOS systems.
#[cfg(not(unix))]
fn symlink(_original: &Path, _link: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(ErrorKind::Unsupported, "symbolic links need a Unix system"))
}

/// Create the link without privileges: write a temporary symlink beside it and
/// rename it over the old one, so an existing link is replaced atomically.
fn link_directly(script: &Path, link: &Path) -> std::io::Result<()> {
    let dir = link.parent().unwrap_or(Path::new("/"));
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".lume-link-{}", std::process::id()));
    let _ = std::fs::remove_file(&temp);
    symlink(script, &temp)?;
    if let Err(error) = std::fs::rename(&temp, link) {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    Ok(())
}

fn install_at(script: &Path, link: &Path, admin: AdminRunner) -> Result<CliOutcome, String> {
    let state = link_state(link, script);
    if plan_install(&state) == InstallPlan::Refuse {
        return Ok(CliOutcome::Blocked { link: display(link) });
    }
    match link_directly(script, link) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            if admin(&install_shell_command(script, link))? == AdminResult::Cancelled {
                return Ok(CliOutcome::Cancelled);
            }
        }
        Err(error) => return Err(format!("{}: {error}", display(link))),
    }
    if link_state(link, script) != LinkState::Ours {
        return Err(format!("{} was not linked to {}", display(link), display(script)));
    }
    Ok(CliOutcome::Installed { link: display(link), script: display(script) })
}

fn uninstall_at(script: &Path, link: &Path, admin: AdminRunner) -> Result<CliOutcome, String> {
    let state = link_state(link, script);
    let raw_target = std::fs::read_link(link).ok();
    match plan_uninstall(&state, raw_target) {
        UninstallPlan::Nothing => Ok(CliOutcome::NotInstalled { link: display(link) }),
        UninstallPlan::LeaveForeign(target) => Ok(CliOutcome::Foreign {
            link: display(link),
            target: target.map(|target| display(&target)),
        }),
        UninstallPlan::Remove(target) => {
            match std::fs::remove_file(link) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                    if admin(&uninstall_shell_command(link, &target))? == AdminResult::Cancelled {
                        return Ok(CliOutcome::Cancelled);
                    }
                }
                Err(error) => return Err(format!("{}: {error}", display(link))),
            }
            if link_state(link, script) == LinkState::Ours {
                return Err(format!("{} could not be removed", display(link)));
            }
            Ok(CliOutcome::Uninstalled { link: display(link) })
        }
    }
}

fn admin_prompt(zh: bool, install: bool) -> &'static str {
    match (zh, install) {
        (true, true) => "Lume 需要管理员权限，才能在 /usr/local/bin 安装 'lume' 命令。",
        (true, false) => "Lume 需要管理员权限，才能从 /usr/local/bin 卸载 'lume' 命令。",
        (false, true) => "Lume needs administrator rights to install the 'lume' command in /usr/local/bin.",
        (false, false) => "Lume needs administrator rights to remove the 'lume' command from /usr/local/bin.",
    }
}

fn run_admin(shell: &str, prompt: &str) -> Result<AdminResult, String> {
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(admin_applescript(shell, prompt))
        .output()
        .map_err(|error| format!("osascript: {error}"))?;
    if output.status.success() {
        return Ok(AdminResult::Done);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    // errAEEventUserCanceled: the password dialog was dismissed.
    if stderr.contains("(-128)") {
        return Ok(AdminResult::Cancelled);
    }
    Err(stderr.trim().to_string())
}

fn script_for(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    let resource_dir = app.path().resource_dir().ok()?;
    bundled_script(&resource_dir)
}

/// Whether /usr/local/bin/lume points at this bundle; drives the menu label.
pub(crate) fn is_installed(app: &tauri::AppHandle) -> bool {
    script_for(app)
        .map(|script| link_state(Path::new(LINK_PATH), &script) == LinkState::Ours)
        .unwrap_or(false)
}

async fn run_command(app: tauri::AppHandle, install: bool) -> Result<CliOutcome, String> {
    let zh = super::menu::current_language() == "zh";
    // Windows: the NSIS installer puts `<install>\\bin\\lume.exe` on the user
    // PATH; these actions repair that entry or remove it on request.
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;
        let resource_dir = app.path().resource_dir().ok();
        let outcome = crate::blocking::run(move || {
            let Some(resource_dir) = resource_dir else {
                return Ok(CliOutcome::NotBundled);
            };
            super::cli_install_windows::run(&resource_dir, install, zh)
        })
        .await;
        super::menu::refresh(&app);
        return outcome;
    }
    // Other Unix systems have no /usr/local/bin/lume script in the bundle.
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (&app, install);
        return Err(if zh {
            "当前系统不支持安装 'lume' 命令。".into()
        } else {
            "The 'lume' command is not available on this system.".into()
        });
    }
    #[cfg(target_os = "macos")]
    {
        let script = script_for(&app);
        let outcome = crate::blocking::run(move || {
            let Some(script) = script else {
                return Ok(CliOutcome::NotBundled);
            };
            let link = Path::new(LINK_PATH);
            let admin = |shell: &str| run_admin(shell, admin_prompt(zh, install));
            if install {
                install_at(&script, link, &admin)
            } else {
                uninstall_at(&script, link, &admin)
            }
        })
        .await;
        // The menu label shows whether the command is installed.
        super::menu::refresh(&app);
        outcome
    }
}

#[tauri::command]
pub(crate) async fn cli_install(app: tauri::AppHandle) -> Result<CliOutcome, String> {
    run_command(app, true).await
}

#[tauri::command]
pub(crate) async fn cli_uninstall(app: tauri::AppHandle) -> Result<CliOutcome, String> {
    run_command(app, false).await
}

// The fixtures create symlinks and change directory permissions with Unix
// modes under /tmp; the feature itself is macOS-only.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::os::unix::fs::{symlink, PermissionsExt};

    /// A fresh directory under /tmp/lume-cli/ holding a fake bundle; the
    /// "install directory" lives beside it, never /usr/local/bin.
    struct Fixture {
        root: PathBuf,
        script: PathBuf,
        link: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let root = PathBuf::from(format!("/tmp/lume-cli/cargo-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let resources = root.join("Apps/Lume Test.app/Contents/Resources");
            std::fs::create_dir_all(resources.join("bin")).unwrap();
            let script = resources.join("bin/lume");
            std::fs::write(&script, "#!/bin/sh\n").unwrap();
            let link = root.join("usr local/bin/lume");
            Fixture { root, script, link }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let bin = self.root.join("usr local/bin");
            if bin.exists() {
                let _ = std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755));
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn no_admin(_: &str) -> Result<AdminResult, String> {
        panic!("administrator rights must not be requested here");
    }

    #[test]
    fn installs_to_usr_local_bin() {
        assert_eq!(LINK_PATH, "/usr/local/bin/lume");
    }

    #[test]
    fn bundled_script_requires_an_app_bundle() {
        let fx = Fixture::new("bundle");
        let resources = fx.script.parent().unwrap().parent().unwrap();
        assert_eq!(bundled_script(resources), Some(fx.script.clone()));
        // `tauri dev`: resources sit in target/debug, outside any .app.
        let loose = fx.root.join("target/debug");
        std::fs::create_dir_all(loose.join("bin")).unwrap();
        std::fs::write(loose.join("bin/lume"), "").unwrap();
        assert_eq!(bundled_script(&loose), None);
        // Inside a bundle but the script is missing.
        let empty = fx.root.join("Empty.app/Contents/Resources");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(bundled_script(&empty), None);
    }

    #[test]
    fn link_state_tells_ours_from_others() {
        let fx = Fixture::new("state");
        std::fs::create_dir_all(fx.link.parent().unwrap()).unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::Missing);

        symlink(&fx.script, &fx.link).unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::Ours);

        // A relative link and a link through another symlink are still ours.
        std::fs::remove_file(&fx.link).unwrap();
        symlink("../../Apps/Lume Test.app/Contents/Resources/bin/lume", &fx.link).unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::Ours);
        std::fs::remove_file(&fx.link).unwrap();
        let hop = fx.root.join("hop");
        symlink(&fx.script, &hop).unwrap();
        symlink(&hop, &fx.link).unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::Ours);

        // Another copy of Lume, another tool, a dangling link.
        std::fs::remove_file(&fx.link).unwrap();
        let other = fx.root.join("Other.app/Contents/Resources/bin/lume");
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        std::fs::write(&other, "").unwrap();
        symlink(&other, &fx.link).unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::OtherLink(other.clone()));
        std::fs::remove_file(&fx.link).unwrap();
        symlink("/nonexistent/lume", &fx.link).unwrap();
        assert_eq!(
            link_state(&fx.link, &fx.script),
            LinkState::OtherLink(PathBuf::from("/nonexistent/lume"))
        );

        // A plain file is never ours.
        std::fs::remove_file(&fx.link).unwrap();
        std::fs::write(&fx.link, "#!/bin/sh\n").unwrap();
        assert_eq!(link_state(&fx.link, &fx.script), LinkState::NotLink);
    }

    #[test]
    fn dangling_links_compare_lexically() {
        let script = Path::new("/gone/Lume.app/Contents/Resources/bin/lume");
        let link = Path::new("/gone/bin/lume");
        assert!(link_points_to(link, Path::new("../Lume.app/Contents/Resources/./bin/lume"), script));
        assert!(!link_points_to(link, Path::new("../Lume QA.app/Contents/Resources/bin/lume"), script));
    }

    #[test]
    fn plans() {
        assert_eq!(plan_install(&LinkState::Missing), InstallPlan::Link);
        assert_eq!(plan_install(&LinkState::Ours), InstallPlan::Link);
        assert_eq!(plan_install(&LinkState::OtherLink("/x".into())), InstallPlan::Link);
        assert_eq!(plan_install(&LinkState::NotLink), InstallPlan::Refuse);

        let target = PathBuf::from("/A.app/Contents/Resources/bin/lume");
        assert_eq!(
            plan_uninstall(&LinkState::Ours, Some(target.clone())),
            UninstallPlan::Remove(target)
        );
        assert_eq!(plan_uninstall(&LinkState::Missing, None), UninstallPlan::Nothing);
        assert_eq!(
            plan_uninstall(&LinkState::OtherLink("/x".into()), Some("/x".into())),
            UninstallPlan::LeaveForeign(Some("/x".into()))
        );
        assert_eq!(plan_uninstall(&LinkState::NotLink, None), UninstallPlan::LeaveForeign(None));
    }

    #[test]
    fn install_creates_and_replaces_links_without_privileges() {
        let fx = Fixture::new("install");
        let outcome = install_at(&fx.script, &fx.link, &no_admin).unwrap();
        assert!(matches!(outcome, CliOutcome::Installed { .. }));
        assert_eq!(std::fs::read_link(&fx.link).unwrap(), fx.script);
        // Reinstall over our own link.
        assert!(matches!(install_at(&fx.script, &fx.link, &no_admin).unwrap(), CliOutcome::Installed { .. }));
        // Take over another copy's link.
        std::fs::remove_file(&fx.link).unwrap();
        symlink("/elsewhere/lume", &fx.link).unwrap();
        assert!(matches!(install_at(&fx.script, &fx.link, &no_admin).unwrap(), CliOutcome::Installed { .. }));
        assert_eq!(std::fs::read_link(&fx.link).unwrap(), fx.script);
        // No temporary link is left behind.
        let leftovers: Vec<_> = std::fs::read_dir(fx.link.parent().unwrap()).unwrap().collect();
        assert_eq!(leftovers.len(), 1);
    }

    #[test]
    fn install_refuses_to_replace_a_regular_file() {
        let fx = Fixture::new("blocked");
        std::fs::create_dir_all(fx.link.parent().unwrap()).unwrap();
        std::fs::write(&fx.link, "user script").unwrap();
        let outcome = install_at(&fx.script, &fx.link, &no_admin).unwrap();
        assert_eq!(outcome, CliOutcome::Blocked { link: display(&fx.link) });
        assert_eq!(std::fs::read_to_string(&fx.link).unwrap(), "user script");
    }

    #[test]
    fn install_falls_back_to_administrator_rights_when_not_writable() {
        let fx = Fixture::new("admin");
        let bin = fx.link.parent().unwrap().to_path_buf();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o555)).unwrap();
        let seen = RefCell::new(Vec::<String>::new());
        let cancel = |shell: &str| {
            seen.borrow_mut().push(shell.to_string());
            Ok(AdminResult::Cancelled)
        };
        assert_eq!(install_at(&fx.script, &fx.link, &cancel).unwrap(), CliOutcome::Cancelled);
        assert_eq!(seen.borrow().as_slice(), [install_shell_command(&fx.script, &fx.link)]);
        // A runner that "succeeds" without creating the link is an error, not success.
        let fake_done = |_: &str| Ok(AdminResult::Done);
        assert!(install_at(&fx.script, &fx.link, &fake_done).is_err());
        let failed = |_: &str| Err("boom".to_string());
        assert_eq!(install_at(&fx.script, &fx.link, &failed), Err("boom".to_string()));
    }

    #[test]
    fn uninstall_removes_only_our_link() {
        let fx = Fixture::new("uninstall");
        assert_eq!(
            uninstall_at(&fx.script, &fx.link, &no_admin).unwrap(),
            CliOutcome::NotInstalled { link: display(&fx.link) }
        );
        install_at(&fx.script, &fx.link, &no_admin).unwrap();
        assert_eq!(
            uninstall_at(&fx.script, &fx.link, &no_admin).unwrap(),
            CliOutcome::Uninstalled { link: display(&fx.link) }
        );
        assert!(std::fs::symlink_metadata(&fx.link).is_err());
        // The bundle's script itself is untouched.
        assert!(fx.script.is_file());

        symlink("/opt/other/lume", &fx.link).unwrap();
        assert_eq!(
            uninstall_at(&fx.script, &fx.link, &no_admin).unwrap(),
            CliOutcome::Foreign { link: display(&fx.link), target: Some("/opt/other/lume".into()) }
        );
        assert_eq!(std::fs::read_link(&fx.link).unwrap(), PathBuf::from("/opt/other/lume"));

        std::fs::remove_file(&fx.link).unwrap();
        std::fs::write(&fx.link, "user script").unwrap();
        assert_eq!(
            uninstall_at(&fx.script, &fx.link, &no_admin).unwrap(),
            CliOutcome::Foreign { link: display(&fx.link), target: None }
        );
        assert!(fx.link.is_file());
    }

    #[test]
    fn uninstall_asks_for_administrator_rights_with_a_guarded_rm() {
        let fx = Fixture::new("admin-rm");
        install_at(&fx.script, &fx.link, &no_admin).unwrap();
        let bin = fx.link.parent().unwrap().to_path_buf();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o555)).unwrap();
        let seen = RefCell::new(Vec::<String>::new());
        let cancel = |shell: &str| {
            seen.borrow_mut().push(shell.to_string());
            Ok(AdminResult::Cancelled)
        };
        assert_eq!(uninstall_at(&fx.script, &fx.link, &cancel).unwrap(), CliOutcome::Cancelled);
        assert_eq!(seen.borrow().as_slice(), [uninstall_shell_command(&fx.link, &fx.script)]);
        assert!(std::fs::symlink_metadata(&fx.link).is_ok());
    }

    #[test]
    fn shell_commands_quote_every_path() {
        let script = Path::new("/Applications/Lume 'QA' 版.app/Contents/Resources/bin/lume");
        let link = Path::new("/usr/local/bin/lume");
        assert_eq!(
            install_shell_command(script, link),
            "/bin/mkdir -p '/usr/local/bin' && /bin/ln -sfn \
             '/Applications/Lume '\\''QA'\\'' 版.app/Contents/Resources/bin/lume' '/usr/local/bin/lume'"
        );
        assert_eq!(
            uninstall_shell_command(link, script),
            "if [ -L '/usr/local/bin/lume' ] && [ \"$(/usr/bin/readlink '/usr/local/bin/lume')\" = \
             '/Applications/Lume '\\''QA'\\'' 版.app/Contents/Resources/bin/lume' ]; \
             then /bin/rm -f '/usr/local/bin/lume'; fi"
        );
    }

    #[test]
    fn shell_quoting_survives_a_real_shell() {
        let tricky = "a b'c\"d$(echo x)\\e;`f` 中文 -n";
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("printf %s {}", shell_quote(tricky)))
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap(), tricky);
    }

    #[test]
    fn applescript_wraps_the_shell_command_as_one_string() {
        let script = admin_applescript("echo \"a\\b\" 'c'", "Lume \"x\"");
        assert_eq!(
            script,
            "do shell script \"echo \\\"a\\\\b\\\" 'c'\" with prompt \"Lume \\\"x\\\"\" \
             with administrator privileges"
        );
        // osacompile only parses; nothing runs and no dialog opens.
        let out_dir = PathBuf::from(format!("/tmp/lume-cli/cargo-{}-osa", std::process::id()));
        std::fs::create_dir_all(&out_dir).unwrap();
        let compiled = std::process::Command::new("/usr/bin/osacompile")
            .arg("-o")
            .arg(out_dir.join("check.scpt"))
            .arg("-e")
            .arg(&script)
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&out_dir);
        assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));
    }

    #[test]
    fn outcome_serializes_for_the_renderer() {
        let value = serde_json::to_value(CliOutcome::Foreign {
            link: "/usr/local/bin/lume".into(),
            target: Some("/x".into()),
        })
        .unwrap();
        assert_eq!(value, serde_json::json!({ "kind": "foreign", "link": "/usr/local/bin/lume", "target": "/x" }));
        let value = serde_json::to_value(CliOutcome::NotBundled).unwrap();
        assert_eq!(value, serde_json::json!({ "kind": "notBundled" }));
    }
}
