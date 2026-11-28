//! Registry side of the PATH maintenance commands: read `HKCU\\Environment\\Path`,
//! edit it with the pure helpers in `path_edit`, write it back keeping its type
//! (REG_SZ / REG_EXPAND_SZ) and tell running shells about the change.
//!
//! Errors are returned as localized text (the caller prints them); no call
//! here panics on a failure.

use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
};

use crate::path_edit;

const ENVIRONMENT_KEY: &str = "Environment";
const PATH_VALUE: &str = "Path";
/// The environment broadcast is a hint; a hung shell must not hang the install.
const BROADCAST_TIMEOUT_MS: u32 = 5000;

/// What a maintenance command did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// PATH was changed.
    Changed,
    /// PATH already had (or already lacked) the entry.
    Unchanged,
    /// `--remove-from-path` and the entry was not there.
    NotInstalled,
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn error_text(zh: bool, verb: &str, code: u32) -> String {
    if zh {
        format!("无法{verb}用户 PATH 环境变量（错误码 {code}）")
    } else {
        format!("Could not {verb} the user PATH environment variable (error code {code})")
    }
}

/// The user PATH value and its registry type; missing Path reads as empty.
pub fn read_user_path(zh: bool) -> Result<(String, u32), String> {
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        let status = RegOpenKeyExW(HKEY_CURRENT_USER, wide(ENVIRONMENT_KEY).as_ptr(), 0, KEY_READ, &mut key);
        if status != ERROR_SUCCESS {
            return Err(error_text(zh, if zh { "读取" } else { "read" }, status));
        }
        let name = wide(PATH_VALUE);
        let mut kind: u32 = REG_SZ;
        let mut size: u32 = 0;
        let status = RegQueryValueExW(key, name.as_ptr(), std::ptr::null(), &mut kind, std::ptr::null_mut(), &mut size);
        if status != ERROR_SUCCESS {
            let _ = RegCloseKey(key);
            return Ok((String::new(), REG_SZ));
        }
        let mut bytes = vec![0u8; size as usize];
        let status = RegQueryValueExW(key, name.as_ptr(), std::ptr::null(), &mut kind, bytes.as_mut_ptr(), &mut size);
        let _ = RegCloseKey(key);
        if status != ERROR_SUCCESS {
            return Err(error_text(zh, if zh { "读取" } else { "read" }, status));
        }
        bytes.truncate(size as usize);
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .take_while(|unit| *unit != 0)
            .collect();
        Ok((String::from_utf16_lossy(&units), kind))
    }
}

fn write_user_path(value: &str, kind: u32, zh: bool) -> Result<(), String> {
    let mut units: Vec<u16> = value.encode_utf16().collect();
    units.push(0);
    let mut bytes = Vec::with_capacity(units.len() * 2);
    for unit in units {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        let status = RegOpenKeyExW(HKEY_CURRENT_USER, wide(ENVIRONMENT_KEY).as_ptr(), 0, KEY_SET_VALUE, &mut key);
        if status != ERROR_SUCCESS {
            return Err(error_text(zh, if zh { "写入" } else { "write" }, status));
        }
        let name = wide(PATH_VALUE);
        let status = RegSetValueExW(
            key,
            name.as_ptr(),
            0,
            if kind == REG_EXPAND_SZ { REG_EXPAND_SZ } else { REG_SZ },
            bytes.as_ptr(),
            bytes.len() as u32,
        );
        let _ = RegCloseKey(key);
        if status != ERROR_SUCCESS {
            return Err(error_text(zh, if zh { "写入" } else { "write" }, status));
        }
    }
    broadcast_environment_change();
    Ok(())
}

/// Tell running windows' environment blocks about the change; new terminals
/// pick it up when they start.
fn broadcast_environment_change() {
    let change = wide("Environment");
    let mut result: usize = 0;
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            change.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            BROADCAST_TIMEOUT_MS,
            &mut result,
        );
    }
}

/// Add or remove `dir` and report what happened.
pub fn run(install: bool, dir: &str, zh: bool) -> Result<Outcome, String> {
    let (current, kind) = read_user_path(zh)?;
    if install {
        let (updated, changed) = path_edit::add_path(&current, dir);
        if !changed {
            return Ok(Outcome::Unchanged);
        }
        write_user_path(&updated, kind, zh)?;
        Ok(Outcome::Changed)
    } else {
        let (updated, changed) = path_edit::remove_path(&current, dir);
        if !changed {
            return Ok(Outcome::NotInstalled);
        }
        write_user_path(&updated, kind, zh)?;
        Ok(Outcome::Changed)
    }
}

/// Whether `dir` is on the user PATH.
pub fn status(dir: &str, zh: bool) -> Result<bool, String> {
    read_user_path(zh).map(|(value, _)| path_edit::contains_path(&value, dir))
}
