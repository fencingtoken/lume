//! The Windows half of "Install 'lume' Command": the NSIS installer puts
//! `<install>\\bin\\lume.exe` on the user `PATH`; this action runs that command
//! with `--add-to-path` / `--remove-from-path`, the same commands the installer
//! and uninstaller run. Lume therefore has one tested implementation of PATH
//! editing (in the `lume-cli` crate) instead of a second one here.

use std::path::Path;
use std::process::{Command, Stdio};

use super::cli_install::CliOutcome;

/// Spawn the bundled command without flashing a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// `lume --remove-from-path` exit code when the entry was not there.
const EXIT_NOT_INSTALLED: i32 = 2;

/// Add `<install>\\bin` to (or remove it from) the user PATH through the
/// bundled command, and report the outcome for the toast.
pub(super) fn run(resource_dir: &Path, install: bool, zh: bool) -> Result<CliOutcome, String> {
    let dir = resource_dir.join("bin");
    let command = dir.join("lume.exe");
    if !command.is_file() {
        // `tauri dev` / a build without the bundled command: nothing to enable.
        return Ok(CliOutcome::NotBundled);
    }
    let link = dir.to_string_lossy().to_string();
    let script = command.to_string_lossy().to_string();
    let mut process = Command::new(&command);
    process.arg(if install { "--add-to-path" } else { "--remove-from-path" });
    process.env("LUME_LANG", if zh { "zh" } else { "en" });
    process.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(CREATE_NO_WINDOW);
    }
    let output = process.output().map_err(|error| format!("{script}: {error}"))?;
    let code = output.status.code().unwrap_or(-1);
    if code == 0 {
        return Ok(if install {
            CliOutcome::Installed { link, script }
        } else {
            CliOutcome::Uninstalled { link }
        });
    }
    if code == EXIT_NOT_INSTALLED {
        return Ok(CliOutcome::NotInstalled { link });
    }
    let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if message.is_empty() { format!("{script}: exit code {code}") } else { message })
}
