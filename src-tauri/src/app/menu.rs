use tauri::menu::{
    AboutMetadata, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, Submenu,
    SubmenuBuilder,
};
use tauri::{AppHandle, Wry};

fn text(lang: &str, zh: &str, en: &str) -> String {
    if lang == "zh" {
        zh.to_string()
    } else {
        en.to_string()
    }
}

/// UI language of the menu last built; the 'lume' command items rebuild the
/// menu with it after an install or uninstall changes their label.
static MENU_LANGUAGE: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

/// Every custom (non-role) menu item id the builders below create. "quit" is
/// handled natively in lib.rs::on_menu_event; all the others must be forwarded
/// to the renderer, or clicking the item (or its accelerator) does nothing.
/// tests::every_custom_menu_item_is_handled checks this list against
/// crate::MENU_EMIT_IDS; add a new id here when adding a custom item.
#[cfg_attr(not(test), allow(dead_code))]
const CUSTOM_MENU_IDS: &[&str] = &[
    "open-file",
    "open-workspace-file",
    "open-folder",
    "open-folder-as-workspace",
    "refresh",
    "save",
    "save-all",
    "reopen-closed-tab",
    "toggle-sidebar",
    "toggle-outline",
    "toggle-terminal",
    "go-back",
    "go-forward",
    "shortcuts",
    "undo",
    "redo",
    "find",
    "zoom-in",
    "zoom-out",
    "zoom-reset",
    "cli-install",
    "cli-uninstall",
    "quit",
];

pub fn current_language() -> String {
    MENU_LANGUAGE
        .lock()
        .map(|lang| lang.clone())
        .unwrap_or_default()
}

/// Remember the UI language when there is no native menu to rebuild (Windows
/// draws its own title bar and keeps its commands in the palette).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn remember_language(lang: &str) {
    if let Ok(mut current) = MENU_LANGUAGE.lock() {
        *current = lang.to_string();
    }
}

/// Rebuild the menu in its current language (after 'lume' install/uninstall).
pub fn refresh(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        return;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let lang = current_language();
            let lang = if lang.is_empty() { "zh".to_string() } else { lang };
            if let Ok(menu) = build(&handle, &lang) {
                let _ = handle.set_menu(menu);
                #[cfg(target_os = "macos")]
                remove_system_edit_items();
            }
        });
    }
}

#[cfg(any(target_os = "macos", test))]
fn cli_install_label(lang: &str, installed: bool) -> String {
    if installed {
        text(lang, "已安装 'lume' 命令，重新安装…", "Reinstall 'lume' Command… (Installed)")
    } else {
        text(lang, "安装 'lume' 命令…", "Install 'lume' Command…")
    }
}

fn custom(
    app: &AppHandle,
    id: &str,
    label: String,
    accelerator: &str,
) -> tauri::Result<tauri::menu::MenuItem<Wry>> {
    MenuItemBuilder::with_id(id, label)
        .accelerator(accelerator)
        .build(app)
}

/// Build the native menu in the app's current UI language.
///
/// macOS uses it as the application menu bar. Windows never calls it: the
/// custom title bar replaced the menu bar, and the palette carries the same
/// commands. Linux (not a supported target) still gets the window menu bar.
///
/// Role-based items keep their native behaviour (copy/paste, hide, quit, …);
/// only their titles are localized.
pub fn build(app: &AppHandle, lang: &str) -> tauri::Result<Menu<Wry>> {
    let zh = lang == "zh";
    if let Ok(mut current) = MENU_LANGUAGE.lock() {
        *current = lang.to_string();
    }
    let app_menu = app_submenu(app, lang)?;
    let file_menu = file_submenu(app, lang)?;
    let edit_menu = edit_submenu(app, lang)?;
    let view_menu = view_submenu(app, lang)?;
    let window_menu = window_submenu(app, lang)?;

    let help_menu = SubmenuBuilder::new(app, if zh { "帮助" } else { "Help" })
        .item(&custom(
            app,
            "shortcuts",
            text(lang, "键盘快捷键", "Keyboard Shortcuts"),
            "CmdOrCtrl+/",
        )?)
        .build()?;

    MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()
}

/// The macOS application menu: About, the 'lume' command, Services, Hide, Quit.
#[cfg(target_os = "macos")]
fn app_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    let cli_installed = super::cli_install::is_installed(app);
    SubmenuBuilder::new(app, "Lume")
        .item(&PredefinedMenuItem::about(
            app,
            Some(if zh { "关于 Lume" } else { "About Lume" }),
            Some(AboutMetadata::default()),
        )?)
        .separator()
        .item(&MenuItemBuilder::with_id("cli-install", cli_install_label(lang, cli_installed)).build(app)?)
        .item(
            &MenuItemBuilder::with_id(
                "cli-uninstall",
                text(lang, "卸载 'lume' 命令…", "Uninstall 'lume' Command…"),
            )
            .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::services(
            app,
            Some(if zh { "服务" } else { "Services" }),
        )?)
        .separator()
        .item(&PredefinedMenuItem::hide(
            app,
            Some(if zh { "隐藏 Lume" } else { "Hide Lume" }),
        )?)
        .item(&PredefinedMenuItem::hide_others(
            app,
            Some(if zh { "隐藏其他" } else { "Hide Others" }),
        )?)
        .item(&PredefinedMenuItem::show_all(
            app,
            Some(if zh { "全部显示" } else { "Show All" }),
        )?)
        .separator()
        // Custom instead of PredefinedMenuItem::quit: AppKit's terminate: ends
        // the process without a window close request, which skipped the
        // unsaved-changes prompt and the final persist. Other terminate:
        // senders (Dock, AppleScript) go through install_terminate_hook; only
        // logout/restart/shutdown still terminate directly.
        .item(&custom(
            app,
            "quit",
            text(lang, "退出 Lume", "Quit Lume"),
            "CmdOrCtrl+Q",
        )?)
        .build()
}

/// Linux has no application menu and no Services/Hide items, so its menu bar
/// starts with a plain "Lume" menu holding About and Quit. (Windows does not
/// use this menu at all; see `build`.)
#[cfg(not(target_os = "macos"))]
fn app_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    SubmenuBuilder::new(app, "Lume")
        .item(&PredefinedMenuItem::about(
            app,
            Some(if zh { "关于 Lume" } else { "About Lume" }),
            Some(AboutMetadata::default()),
        )?)
        .separator()
        // Custom like on macOS: closing the windows runs the renderer's
        // unsaved-changes prompt and final persist.
        .item(&custom(
            app,
            "quit",
            text(lang, "退出 Lume", "Quit Lume"),
            "CmdOrCtrl+Q",
        )?)
        .build()
}

fn file_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    SubmenuBuilder::new(app, if zh { "文件" } else { "File" })
        .item(&custom(
            app,
            "open-file",
            text(lang, "打开文件…", "Open File…"),
            "CmdOrCtrl+Shift+O",
        )?)
        .item(&custom(
            app,
            "open-folder",
            text(lang, "打开文件夹…", "Open Folder…"),
            "CmdOrCtrl+O",
        )?)
        .separator()
        .item(&custom(
            app,
            "open-workspace-file",
            text(lang, "打开工作区文件…", "Open Workspace File…"),
            "CmdOrCtrl+Alt+O",
        )?)
        .item(&custom(
            app,
            "open-folder-as-workspace",
            text(lang, "打开文件夹并作为工作区…", "Open Folder as Workspace…"),
            "CmdOrCtrl+Alt+Shift+O",
        )?)
        .separator()
        .item(&custom(
            app,
            "save",
            text(lang, "保存", "Save"),
            "CmdOrCtrl+S",
        )?)
        .item(&custom(
            app,
            "save-all",
            text(lang, "全部保存", "Save All"),
            "CmdOrCtrl+Alt+S",
        )?)
        .separator()
        .item(&custom(
            app,
            "reopen-closed-tab",
            text(lang, "重新打开关闭的标签", "Reopen Closed Tab"),
            "CmdOrCtrl+Shift+T",
        )?)
        .separator()
        .item(&custom(
            app,
            "refresh",
            text(lang, "刷新工作区", "Refresh Workspace"),
            "CmdOrCtrl+R",
        )?)
        .build()
}

/// Title of the Edit menu.
///
/// AppKit appends AutoFill / Dictation / Emoji to a submenu whose title is
/// exactly "Edit" (or its localized equivalent). A zero-width space keeps the
/// visible label while avoiding that exact match. Other platforms add nothing.
fn edit_title(zh: bool) -> &'static str {
    match (cfg!(target_os = "macos"), zh) {
        (true, true) => "编辑\u{200b}",
        (true, false) => "Edit\u{200b}",
        (false, true) => "编辑",
        (false, false) => "Edit",
    }
}

fn edit_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    SubmenuBuilder::new(app, edit_title(zh))
        // Custom items: CodeMirror owns its own history, while the native
        // undo:/redo: roles only reach WebKit's text fields.
        .item(&custom(
            app,
            "undo",
            text(lang, "撤销", "Undo"),
            "CmdOrCtrl+Z",
        )?)
        .item(&custom(
            app,
            "redo",
            text(lang, "重做", "Redo"),
            "CmdOrCtrl+Shift+Z",
        )?)
        .separator()
        .item(&PredefinedMenuItem::cut(
            app,
            Some(if zh { "剪切" } else { "Cut" }),
        )?)
        .item(&PredefinedMenuItem::copy(
            app,
            Some(if zh { "拷贝" } else { "Copy" }),
        )?)
        .item(&PredefinedMenuItem::paste(
            app,
            Some(if zh { "粘贴" } else { "Paste" }),
        )?)
        .item(&PredefinedMenuItem::select_all(
            app,
            Some(if zh { "全选" } else { "Select All" }),
        )?)
        .separator()
        .item(&custom(
            app,
            "find",
            text(lang, "查找…", "Find…"),
            "CmdOrCtrl+F",
        )?)
        .build()
}

/// History navigation keys: the VS Code ones of each platform. On Windows and
/// Linux Ctrl+- is Zoom Out, so Back/Forward use Alt+Left/Right there, the
/// same keys the renderer handles (src/app/shortcuts.ts).
fn history_accelerators() -> (&'static str, &'static str) {
    if cfg!(target_os = "macos") {
        ("Ctrl+-", "Ctrl+Shift+-")
    } else {
        ("Alt+Left", "Alt+Right")
    }
}

fn view_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    let (back, forward) = history_accelerators();
    let menu = SubmenuBuilder::new(app, if zh { "显示" } else { "View" })
        .item(&custom(
            app,
            "toggle-sidebar",
            text(lang, "切换侧边栏", "Toggle Sidebar"),
            "CmdOrCtrl+B",
        )?)
        .item(&custom(
            app,
            "toggle-outline",
            text(lang, "切换文档大纲", "Toggle Outline"),
            // ⌘⇧O is now "Open File…" (VS Code muscle memory); outline moved.
            "CmdOrCtrl+Shift+U",
        )?)
        .item(&custom(
            app,
            "toggle-terminal",
            text(lang, "切换终端", "Toggle Terminal"),
            "Ctrl+`",
        )?)
        .separator()
        .item(&custom(
            app,
            "go-back",
            text(lang, "后退", "Go Back"),
            back,
        )?)
        .item(&custom(
            app,
            "go-forward",
            text(lang, "前进", "Go Forward"),
            forward,
        )?)
        .separator()
        // Interface zoom. ⌘⇧= also zooms in, handled by the renderer; a viewer
        // with its own zoom (image, PDF, Office) consumes these keys first.
        .item(&custom(
            app,
            "zoom-reset",
            text(lang, "实际大小", "Actual Size"),
            "CmdOrCtrl+0",
        )?)
        .item(&custom(
            app,
            "zoom-in",
            text(lang, "放大", "Zoom In"),
            "CmdOrCtrl+=",
        )?)
        .item(&custom(
            app,
            "zoom-out",
            text(lang, "缩小", "Zoom Out"),
            "CmdOrCtrl+-",
        )?);
    // The predefined full-screen item exists only on macOS.
    #[cfg(target_os = "macos")]
    let menu = menu.separator().item(&PredefinedMenuItem::fullscreen(
        app,
        Some(if zh {
            "进入全屏幕"
        } else {
            "Enter Full Screen"
        }),
    )?);
    menu.build()
}

fn window_submenu(app: &AppHandle, lang: &str) -> tauri::Result<Submenu<Wry>> {
    let zh = lang == "zh";
    let menu = SubmenuBuilder::new(app, if zh { "窗口" } else { "Window" })
        .item(&PredefinedMenuItem::minimize(
            app,
            Some(if zh { "最小化" } else { "Minimize" }),
        )?)
        .item(&PredefinedMenuItem::maximize(
            app,
            Some(if zh { "缩放" } else { "Zoom" }),
        )?);
    // "Bring All to Front" is an AppKit action; Windows and Linux have none.
    #[cfg(target_os = "macos")]
    let menu = menu.separator().item(&PredefinedMenuItem::bring_all_to_front(
        app,
        Some(if zh {
            "全部置于顶层"
        } else {
            "Bring All to Front"
        }),
    )?);
    menu.build()
}

/// Close every window like its close button does, so the renderer's close flow
/// (unsaved-changes prompt, final persist) runs; destroying the last window
/// then exits the app.
pub fn request_quit(app: &AppHandle) {
    use tauri::Manager;
    let windows = app.webview_windows();
    if windows.is_empty() {
        app.exit(0);
    }
    for window in windows.values() {
        let _ = window.close();
    }
}

/// Whether AppKit's terminate request is cancelled and replaced by
/// request_quit. Logout/restart/shutdown terminate directly: cancelling them
/// would abort the session end even with nothing to save. Without windows the
/// close flow has nothing to run, which also ends the loop once the renderer
/// has confirmed and destroyed the last window.
#[cfg(any(target_os = "macos", test))]
fn reroute_terminate(session_ending: bool, has_windows: bool) -> bool {
    !session_ending && has_windows
}

#[cfg(target_os = "macos")]
static TERMINATE_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// Add applicationShouldTerminate: to tao's app delegate (tao 0.37 does not
/// implement it, so every terminate: — Dock "Quit", AppleScript quit, logout —
/// ended the process straight away with only RunEvent::Exit). Call from setup,
/// after the event loop has installed its delegate.
#[cfg(target_os = "macos")]
pub fn install_terminate_hook(app: &AppHandle) {
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_app_kit::NSApplication;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if TERMINATE_APP.set(app.clone()).is_err() {
        return;
    }
    let application = NSApplication::sharedApplication(mtm);
    let delegate: *mut AnyObject = unsafe { msg_send![&*application, delegate] };
    if delegate.is_null() {
        return;
    }
    type ShouldTerminate = extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize;
    let imp = should_terminate as ShouldTerminate;
    unsafe {
        let class = objc2::ffi::object_getClass(delegate) as *mut objc2::runtime::AnyClass;
        // NSApplicationTerminateReply is an NSUInteger ("Q"); NO when the
        // class already implements the selector, which keeps tao's version.
        let _ = objc2::ffi::class_addMethod(
            class,
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<ShouldTerminate, Imp>(imp),
            c"Q@:@".as_ptr(),
        );
    }
}

#[cfg(target_os = "macos")]
extern "C-unwind" fn should_terminate(
    _this: *mut objc2::runtime::AnyObject,
    _cmd: objc2::runtime::Sel,
    _sender: *mut objc2::runtime::AnyObject,
) -> usize {
    use tauri::Manager;
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;
    let Some(app) = TERMINATE_APP.get() else {
        return TERMINATE_NOW;
    };
    if !reroute_terminate(session_ending(), !app.webview_windows().is_empty()) {
        return TERMINATE_NOW;
    }
    // Off the AppKit callback: the close requests reach the event loop
    // through its proxy instead of re-entering it from inside terminate:.
    let app = app.clone();
    std::thread::spawn(move || request_quit(&app));
    TERMINATE_CANCEL
}

/// A logout/restart/shutdown quit Apple event carries a keyAEQuitReason
/// ('why?') attribute; Dock and AppleScript quits do not.
#[cfg(target_os = "macos")]
fn session_ending() -> bool {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    const KEY_AE_QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");
    unsafe {
        let manager: *mut AnyObject = msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
        if manager.is_null() {
            return false;
        }
        let event: *mut AnyObject = msg_send![manager, currentAppleEvent];
        if event.is_null() {
            return false;
        }
        let reason: *mut AnyObject = msg_send![event, attributeDescriptorForKeyword: KEY_AE_QUIT_REASON];
        !reason.is_null()
    }
}

/// Remove macOS's automatically injected AutoFill/Dictation/Emoji items
/// from the standard Edit menu. AppKit adds them after the menu is created;
/// Tauri exposes no menu delegate hook, so prune the native NSMenu directly.
#[cfg(target_os = "macos")]
pub fn remove_system_edit_items() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    let Some(main_menu) = app.mainMenu() else {
        return;
    };
    let top_count = main_menu.numberOfItems();
    for top in 0..top_count {
        let Some(item) = main_menu.itemAtIndex(top) else {
            continue;
        };
        let Some(submenu) = item.submenu() else {
            continue;
        };
        let title = strip_invisible(submenu.title().to_string());
        if title != "Edit" && title != "编辑" {
            continue;
        }
        prune_edit_submenu(&submenu);
    }
}

#[cfg(target_os = "macos")]
fn strip_invisible(mut title: String) -> String {
    title.retain(|ch| ch != '\u{200b}');
    title.trim().to_string()
}

#[cfg(target_os = "macos")]
fn prune_edit_submenu(menu: &objc2_app_kit::NSMenu) {
    let count = menu.numberOfItems();
    for index in (0..count).rev() {
        let Some(item) = menu.itemAtIndex(index) else {
            continue;
        };
        let title = strip_invisible(item.title().to_string());
        let lower = title.to_lowercase();
        let injected = lower.contains("autofill")
            || title.contains("自动填充")
            || lower.contains("dictation")
            || title.contains("听写")
            || lower.contains("emoji")
            || title.contains("表情")
            || title.contains("符号");
        if injected {
            menu.removeItemAtIndex(index);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{cli_install_label, reroute_terminate, CUSTOM_MENU_IDS};

    /// A custom menu item that on_menu_event does not emit (or quit) is a dead
    /// item: its click and accelerator are silently dropped. This guards the
    /// allowlist against drifting away from the menu builders.
    #[test]
    fn every_custom_menu_item_is_handled() {
        for id in CUSTOM_MENU_IDS {
            if *id == "quit" {
                continue;
            }
            assert!(
                crate::MENU_EMIT_IDS.contains(id),
                "menu item {id:?} is built but not emitted by on_menu_event"
            );
        }
        // The allowlist must not carry ids the menu no longer builds either:
        // those would be stale entries nobody can trigger.
        for id in crate::MENU_EMIT_IDS {
            assert!(
                CUSTOM_MENU_IDS.contains(id),
                "MENU_EMIT_IDS lists {id:?}, which no custom menu item builds"
            );
        }
    }

    #[test]
    fn cli_install_label_says_when_the_command_is_installed() {
        assert_eq!(cli_install_label("zh", false), "安装 'lume' 命令…");
        assert_eq!(cli_install_label("zh", true), "已安装 'lume' 命令，重新安装…");
        assert_eq!(cli_install_label("en", false), "Install 'lume' Command…");
        assert_eq!(cli_install_label("en", true), "Reinstall 'lume' Command… (Installed)");
    }

    #[test]
    fn terminate_runs_the_close_flow_only_for_user_quits_with_windows() {
        assert!(reroute_terminate(false, true));
        // Logout/restart/shutdown must not be cancelled.
        assert!(!reroute_terminate(true, true));
        // After the renderer destroyed the last window: terminate, no loop.
        assert!(!reroute_terminate(false, false));
        assert!(!reroute_terminate(true, false));
    }
}
