//! Thin NSPasteboard bridge. Every Objective-C call lives here; the parent
//! module keeps the policy (priority, scope, naming) testable without AppKit.
//!
//! `objc2::msg_send!` on `AnyObject` is used instead of the typed
//! objc2-app-kit bindings: those take objc2-foundation types (NSString,
//! NSArray, NSURL), which are not a direct dependency of this crate. Classes
//! are looked up at runtime; a missing class reads as an empty pasteboard.

use std::ffi::{c_char, c_void, CStr, CString};
use std::path::PathBuf;

use objc2::msg_send;
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};

use super::{FILENAMES, FILE_URL, PNG, TIFF};

#[cfg(test)]
const TEXT: &str = "public.utf8-plain-text";
/// NSBitmapImageFileTypePNG.
const BITMAP_PNG: usize = 4;

type Object = Option<Retained<AnyObject>>;

fn class(name: &CStr) -> Option<&'static AnyClass> {
    AnyClass::get(name)
}

fn ns_string(value: &str) -> Object {
    let text = CString::new(value).ok()?;
    let cls = class(c"NSString")?;
    unsafe { msg_send![cls, stringWithUTF8String: text.as_ptr()] }
}

fn rust_string(value: &AnyObject) -> Option<String> {
    let raw: *const c_char = unsafe { msg_send![value, UTF8String] };
    if raw.is_null() {
        return None;
    }
    Some(unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned())
}

fn array_items(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    let count: usize = unsafe { msg_send![array, count] };
    (0..count)
        .filter_map(|index| -> Object { unsafe { msg_send![array, objectAtIndex: index] } })
        .collect()
}

fn data_bytes(data: &AnyObject) -> Vec<u8> {
    let length: usize = unsafe { msg_send![data, length] };
    let bytes: *const c_void = unsafe { msg_send![data, bytes] };
    if length == 0 || bytes.is_null() {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(bytes.cast::<u8>(), length) }.to_vec()
}

fn ns_data(bytes: &[u8]) -> Object {
    let cls = class(c"NSData")?;
    unsafe { msg_send![cls, dataWithBytes: bytes.as_ptr().cast::<c_void>(), length: bytes.len()] }
}

fn string_for(target: &AnyObject, kind: &str) -> Option<String> {
    let kind = ns_string(kind)?;
    let value: Object = unsafe { msg_send![target, stringForType: &*kind] };
    value.and_then(|value| rust_string(&value))
}

/// File-system path of a `file://` URL string. NSURL resolves file reference
/// URLs (`file:///.file/id=…`) and percent escapes.
fn path_of_url(url: &str) -> Option<PathBuf> {
    let cls = class(c"NSURL")?;
    let text = ns_string(url)?;
    let url: Object = unsafe { msg_send![cls, URLWithString: &*text] };
    let file_url: Object = unsafe { msg_send![&*url?, filePathURL] };
    let path: Object = unsafe { msg_send![&*file_url?, path] };
    rust_string(&*path?).map(PathBuf::from)
}

/// One NSPasteboard: the general one, or a private uniquely named one in tests.
pub(super) struct Pasteboard {
    board: Retained<AnyObject>,
    private: bool,
}

impl Pasteboard {
    pub(super) fn general() -> Option<Self> {
        let cls = class(c"NSPasteboard")?;
        let board: Object = unsafe { msg_send![cls, generalPasteboard] };
        board.map(|board| Self { board, private: false })
    }

    /// A throwaway pasteboard so tests never clobber the user's clipboard.
    #[cfg(test)]
    pub(super) fn unique() -> Option<Self> {
        let cls = class(c"NSPasteboard")?;
        let board: Object = unsafe { msg_send![cls, pasteboardWithUniqueName] };
        board.map(|board| Self { board, private: true })
    }

    pub(super) fn change_count(&self) -> i64 {
        let count: isize = unsafe { msg_send![&*self.board, changeCount] };
        count as i64
    }

    /// Type identifiers currently on the pasteboard. Declared types only: no
    /// item data is read, so a lazily provided (promised) pasteboard does not
    /// make its owner produce the data.
    pub(super) fn types(&self) -> Vec<String> {
        autoreleasepool(|_| {
            let types: Object = unsafe { msg_send![&*self.board, types] };
            types
                .map(|types| array_items(&types).iter().filter_map(|item| rust_string(item)).collect())
                .unwrap_or_default()
        })
    }

    fn data_for(&self, kind: &str) -> Option<Vec<u8>> {
        let kind = ns_string(kind)?;
        let data: Object = unsafe { msg_send![&*self.board, dataForType: &*kind] };
        data.map(|data| data_bytes(&data)).filter(|bytes| !bytes.is_empty())
    }
    /// Every file URL on the pasteboard (Finder writes one item per entry),
    /// falling back to the legacy NSFilenamesPboardType property list.
    pub(super) fn file_paths(&self) -> Vec<PathBuf> {
        autoreleasepool(|_| {
            let mut paths = Vec::new();
            let items: Object = unsafe { msg_send![&*self.board, pasteboardItems] };
            for item in items.as_deref().map(array_items).unwrap_or_default() {
                if let Some(path) = string_for(&item, FILE_URL).and_then(|url| path_of_url(&url)) {
                    paths.push(path);
                }
            }
            if paths.is_empty() {
                if let (Some(kind), Some(array_cls)) = (ns_string(FILENAMES), class(c"NSArray")) {
                    let list: Object = unsafe { msg_send![&*self.board, propertyListForType: &*kind] };
                    if let Some(list) = list {
                        let is_array: Bool = unsafe { msg_send![&*list, isKindOfClass: array_cls] };
                        if is_array.as_bool() {
                            paths.extend(array_items(&list).iter().filter_map(|entry| rust_string(entry)).map(PathBuf::from));
                        }
                    }
                }
            }
            paths
        })
    }

    #[cfg(test)]
    pub(super) fn has_image(&self) -> bool {
        self.types().iter().any(|kind| kind == PNG || kind == TIFF)
    }

    /// PNG bytes for raw image data: `public.png` as is, `public.tiff`
    /// re-encoded through NSBitmapImageRep.
    pub(super) fn image_png(&self) -> Option<Vec<u8>> {
        autoreleasepool(|_| {
            if let Some(png) = self.data_for(PNG) {
                return Some(png);
            }
            let tiff = ns_data(&self.data_for(TIFF)?)?;
            let rep: Object = unsafe { msg_send![class(c"NSBitmapImageRep")?, imageRepWithData: &*tiff] };
            let props: Object = unsafe { msg_send![class(c"NSDictionary")?, dictionary] };
            let png: Object = unsafe {
                msg_send![&*rep?, representationUsingType: BITMAP_PNG, properties: &*props?]
            };
            png.map(|png| data_bytes(&png)).filter(|bytes| !bytes.is_empty())
        })
    }

    /// The whole plain text (materialises it, however large). Only the
    /// timing test uses it: Lume never needs the pasteboard text itself.
    #[cfg(test)]
    pub(super) fn text(&self) -> Option<String> {
        autoreleasepool(|_| string_for(&self.board, TEXT))
    }

    /// Replace the pasteboard contents with file URLs, as Finder's Copy does.
    /// Returns the new change count.
    pub(super) fn write_file_urls(&self, paths: &[PathBuf]) -> Result<i64, String> {
        autoreleasepool(|_| {
            let unavailable = || "系统剪贴板不可用".to_string();
            let url_cls = class(c"NSURL").ok_or_else(unavailable)?;
            let array_cls = class(c"NSMutableArray").ok_or_else(unavailable)?;
            let array: Object = unsafe { msg_send![array_cls, array] };
            let array = array.ok_or_else(unavailable)?;
            for path in paths {
                let text = ns_string(&path.to_string_lossy()).ok_or_else(unavailable)?;
                let url: Object = unsafe { msg_send![url_cls, fileURLWithPath: &*text] };
                let url = url.ok_or_else(unavailable)?;
                let _: () = unsafe { msg_send![&*array, addObject: &*url] };
            }
            let _: isize = unsafe { msg_send![&*self.board, clearContents] };
            let ok: Bool = unsafe { msg_send![&*self.board, writeObjects: &*array] };
            if !ok.as_bool() {
                return Err("无法写入系统剪贴板".to_string());
            }
            Ok(self.change_count())
        })
    }

    /// Test helper: replace the contents with raw data of one type.
    #[cfg(test)]
    pub(super) fn set_data(&self, kind: &str, bytes: &[u8]) -> bool {
        autoreleasepool(|_| {
            let (Some(kind), Some(data)) = (ns_string(kind), ns_data(bytes)) else {
                return false;
            };
            let _: isize = unsafe { msg_send![&*self.board, clearContents] };
            let ok: Bool = unsafe { msg_send![&*self.board, setData: &*data, forType: &*kind] };
            ok.as_bool()
        })
    }
}

impl Drop for Pasteboard {
    fn drop(&mut self) {
        if self.private {
            let _: () = unsafe { msg_send![&*self.board, releaseGlobally] };
        }
    }
}
