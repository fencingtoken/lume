//! Win32 clipboard bridge (user32 clipboard API).
//!
//! Explorer's Copy puts `CF_HDROP` (a `DROPFILES` list of paths) plus a
//! `Preferred DropEffect` on the clipboard; Lume writes the same so Explorer
//! can paste what the file tree copied. Images arrive as `CF_DIB`/`CF_DIBV5`
//! or a registered PNG format and are saved through the same PNG path as macOS.
//!
//! Every call can fail (another app may hold the clipboard open, the desktop
//! session may be locked): the error is reported to the renderer as a toast
//! while Lume's own file clipboard keeps working.

use std::path::PathBuf;

use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::Ole::CF_HDROP;
use windows_sys::Win32::UI::Shell::DragQueryFileW;

use super::windows_formats as formats;

const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;
const CF_UNICODETEXT: u32 = 13;
/// "Preferred DropEffect": Explorer reads this to copy instead of move.
const PREFERRED_DROP_EFFECT: &str = "Preferred DropEffect";
/// Image formats written by Chromium/Firefox and most screenshot tools.
const PNG_FORMATS: [&str; 2] = ["PNG", "image/png"];
/// How often a busy clipboard is retried before reporting it as busy.
const OPEN_ATTEMPTS: usize = 6;

/// Why a clipboard operation failed, in a form the command layer localizes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ClipboardError {
    /// Another process kept the clipboard open across every retry.
    Busy,
    /// The Win32 call failed for another reason (no clipboard access at all).
    Unavailable,
    /// A write was refused.
    WriteFailed,
    /// The clipboard holds no raw image.
    NoImage,
    /// The image uses a layout this build cannot decode.
    UnsupportedImage,
    /// The `CF_HDROP` list cannot be read.
    BadFileList,
}

impl ClipboardError {
    /// The message shown in the toast, in the app's current UI language.
    pub(super) fn text(self, zh: bool) -> String {
        let text = match (self, zh) {
            (Self::Busy, true) => "系统剪贴板正被其他程序占用，请稍后再试",
            (Self::Busy, false) => "The system clipboard is in use by another app; try again shortly",
            (Self::Unavailable, true) => "系统剪贴板不可用",
            (Self::Unavailable, false) => "The system clipboard is unavailable",
            (Self::WriteFailed, true) => "无法写入系统剪贴板，已退回 Lume 内部剪贴板",
            (Self::WriteFailed, false) => "Could not write the system clipboard; Lume's own clipboard still works",
            (Self::NoImage, true) => "系统剪贴板中没有图片",
            (Self::NoImage, false) => "There is no image on the system clipboard",
            (Self::UnsupportedImage, true) => "剪贴板图片格式无法读取",
            (Self::UnsupportedImage, false) => "The clipboard image is in an unsupported format",
            (Self::BadFileList, true) => "剪贴板中的文件列表无法读取",
            (Self::BadFileList, false) => "The file list on the clipboard could not be read",
        };
        text.to_string()
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Owns the clipboard between `OpenClipboard` and `CloseClipboard`.
struct Open;

impl Drop for Open {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

/// Open the clipboard for one operation, retrying while another app holds it.
fn open() -> Result<Open, ClipboardError> {
    for attempt in 0..OPEN_ATTEMPTS {
        if unsafe { OpenClipboard(std::ptr::null_mut::<std::ffi::c_void>() as HWND) } != 0 {
            return Ok(Open);
        }
        if attempt + 1 < OPEN_ATTEMPTS {
            std::thread::sleep(std::time::Duration::from_millis(4 * (attempt as u64 + 1)));
        }
    }
    // Opening also fails with "access denied" when the desktop is locked; the
    // retry loop cannot tell the two apart, so report the transient cause.
    Err(ClipboardError::Busy)
}

/// Move bytes into a clipboard-owned `HGLOBAL`; on success the caller hands
/// ownership to `SetClipboardData`.
fn to_hglobal(bytes: &[u8]) -> Option<HGLOBAL> {
    if bytes.is_empty() {
        return None;
    }
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
        if handle.is_null() {
            return None;
        }
        let target = GlobalLock(handle);
        if target.is_null() {
            let _ = GlobalFree(handle);
            return None;
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), target.cast::<u8>(), bytes.len());
        let _ = GlobalUnlock(handle);
        Some(handle)
    }
}

/// Copy a clipboard buffer into a Rust vector.
fn from_hglobal(handle: HANDLE) -> Option<Vec<u8>> {
    if handle.is_null() {
        return None;
    }
    unsafe {
        let size = GlobalSize(handle);
        if size == 0 {
            return None;
        }
        let source = GlobalLock(handle);
        if source.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(source.cast::<u8>(), size).to_vec();
        let _ = GlobalUnlock(handle);
        Some(bytes)
    }
}

/// Set one clipboard format from bytes; ownership of the moved block is
/// transferred on success.
fn set_bytes(format: u32, bytes: &[u8]) -> Result<(), ClipboardError> {
    let Some(handle) = to_hglobal(bytes) else {
        return Err(ClipboardError::WriteFailed);
    };
    let stored: HANDLE = unsafe { SetClipboardData(format, handle as HANDLE) };
    if stored.is_null() {
        unsafe { GlobalFree(handle) };
        return Err(ClipboardError::WriteFailed);
    }
    Ok(())
}

fn registered(name: &str) -> u32 {
    unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) }
}

fn has(format: u32) -> bool {
    unsafe { IsClipboardFormatAvailable(format) != 0 }
}

/// Current clipboard sequence number; 0 when the clipboard cannot be read.
pub(super) fn change_count() -> i64 {
    unsafe { GetClipboardSequenceNumber() as i64 }
}

/// Declared formats only: whether Explorer files and/or a raw image are on the
/// clipboard. No buffer is read, so this cannot block on another app's data.
pub(super) fn peek() -> (i64, bool, bool) {
    let files = has(CF_HDROP as u32);
    let image = !files && (has(CF_DIB) || has(CF_DIBV5) || PNG_FORMATS.iter().any(|name| has(registered(name))));
    (change_count(), files, image)
}

/// Paths of the `CF_HDROP` entries on the clipboard, in order.
pub(super) fn file_paths() -> Result<Vec<PathBuf>, ClipboardError> {
    if !has(CF_HDROP as u32) {
        return Ok(Vec::new());
    }
    let _open = open()?;
    let handle: HANDLE = unsafe { GetClipboardData(CF_HDROP as u32) };
    if handle.is_null() {
        return Ok(Vec::new());
    }
    let hdrop = handle as windows_sys::Win32::UI::Shell::HDROP;
    let count = unsafe { DragQueryFileW(hdrop, u32::MAX, std::ptr::null_mut(), 0) };
    let mut paths = Vec::new();
    for index in 0..count {
        let len = unsafe { DragQueryFileW(hdrop, index, std::ptr::null_mut(), 0) } as usize;
        if len == 0 {
            continue;
        }
        let mut buffer = vec![0u16; len + 1];
        let written = unsafe { DragQueryFileW(hdrop, index, buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        if written == 0 || written > len {
            continue;
        }
        buffer.truncate(written);
        let path = String::from_utf16_lossy(&buffer);
        if !path.is_empty() {
            paths.push(PathBuf::from(path));
        }
    }
    Ok(paths)
}

/// Replace the clipboard with Explorer-compatible file entries: `CF_HDROP`,
/// a copy-only `Preferred DropEffect` and the paths as Unicode text.
pub(super) fn write_file_urls(paths: &[PathBuf]) -> Result<i64, ClipboardError> {
    let refs: Vec<&std::path::Path> = paths.iter().map(|path| path.as_path()).collect();
    let hdrop = formats::hdrop_blob(&refs);
    // CF_UNICODETEXT: one path per line, no trailing NUL (the buffer has one).
    let text = paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("\r\n");
    let mut text_bytes = Vec::with_capacity(text.len() * 2 + 2);
    for unit in text.encode_utf16() {
        text_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    text_bytes.extend_from_slice(&[0, 0]);

    let _open = open()?;
    unsafe { EmptyClipboard() };
    set_bytes(CF_HDROP as u32, &hdrop)?;
    // Explorer treats a missing effect as move on drag; the explicit value
    // keeps drag-and-drop (and paste) a copy.
    let effect = registered(PREFERRED_DROP_EFFECT);
    if effect != 0 {
        let _ = set_bytes(effect, &formats::drop_effect_blob(formats::DROP_EFFECT_COPY));
    }
    let _ = set_bytes(CF_UNICODETEXT, &text_bytes);
    Ok(change_count())
}

/// PNG bytes of the clipboard image (registered PNG format, else CF_DIBV5 /
/// CF_DIB decoded and re-encoded).
pub(super) fn image_png() -> Result<Vec<u8>, ClipboardError> {
    let _open = open()?;
    for name in PNG_FORMATS {
        let format = registered(name);
        if format != 0 && unsafe { IsClipboardFormatAvailable(format) } != 0 {
            if let Some(bytes) = from_hglobal(unsafe { GetClipboardData(format) }) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }
    }
    for format in [CF_DIBV5, CF_DIB] {
        if unsafe { IsClipboardFormatAvailable(format) } == 0 {
            continue;
        }
        if let Some(bytes) = from_hglobal(unsafe { GetClipboardData(format) }) {
            let bitmap = formats::decode_dib(&bytes).map_err(|_| ClipboardError::UnsupportedImage)?;
            return formats::encode_png(&bitmap).ok_or(ClipboardError::UnsupportedImage);
        }
    }
    Err(ClipboardError::NoImage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_are_bilingual() {
        for error in [
            ClipboardError::Busy,
            ClipboardError::Unavailable,
            ClipboardError::WriteFailed,
            ClipboardError::NoImage,
            ClipboardError::UnsupportedImage,
            ClipboardError::BadFileList,
        ] {
            let zh = error.text(true);
            let en = error.text(false);
            assert!(!zh.is_empty() && !en.is_empty());
            assert_ne!(zh, en, "{error:?}");
        }
    }

    /// Best effort: CI runners normally have a clipboard, but a locked or
    /// service session does not. Either outcome is reported, never panicked.
    #[test]
    fn clipboard_round_trip_or_report_unavailability() {
        let dir = std::env::temp_dir().join(format!("lume-clip-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let first = dir.join("a b.txt");
        let second = dir.join("中文 第二.md");
        std::fs::write(&first, "a").unwrap();
        std::fs::write(&second, "b").unwrap();
        let before = change_count();
        match write_file_urls(&[first.clone(), second.clone()]) {
            Ok(after) => {
                assert!(after >= before);
                let paths = file_paths().expect("the clipboard we just wrote must be readable");
                assert_eq!(paths, vec![first, second]);
                let (_, files, _) = peek();
                assert!(files);
            }
            Err(error) => {
                eprintln!("CLIPBOARD_TEST: unavailable in this session: {error:?} ({})", error.text(false));
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
