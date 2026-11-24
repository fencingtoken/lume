use tauri::menu::{
    AboutMetadata, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
};
use tauri::{AppHandle, Wry};

fn text(lang: &str, zh: &str, en: &str) -> String {
    if lang == "zh" {
        zh.to_string()
    } else {
        en.to_string()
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

/// Build the native macOS menu in the app's current UI language.
///
/// Role-based items keep their native behaviour (copy/paste, hide, quit, …);
/// only their titles are localized.
pub fn build(app: &AppHandle, lang: &str) -> tauri::Result<Menu<Wry>> {
    let zh = lang == "zh";

    let app_menu = SubmenuBuilder::new(app, "Lume")
        .item(&PredefinedMenuItem::about(
            app,
            Some(if zh { "关于 Lume" } else { "About Lume" }),
            Some(AboutMetadata::default()),
        )?)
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
        .item(&PredefinedMenuItem::quit(
            app,
            Some(if zh { "退出 Lume" } else { "Quit Lume" }),
        )?)
        .build()?;

    let file_menu = SubmenuBuilder::new(app, if zh { "文件" } else { "File" })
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
            "refresh",
            text(lang, "刷新工作区", "Refresh Workspace"),
            "CmdOrCtrl+R",
        )?)
        .build()?;

    // AppKit appends AutoFill / Dictation / Emoji to a submenu whose title is
    // exactly "Edit" (or its localized equivalent). A zero-width space keeps the
    // visible label while avoiding that exact match.
    let edit_menu = SubmenuBuilder::new(app, if zh { "编辑\u{200b}" } else { "Edit\u{200b}" })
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
        .build()?;

    let view_menu = SubmenuBuilder::new(app, if zh { "显示" } else { "View" })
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
        .separator()
        .item(&PredefinedMenuItem::fullscreen(
            app,
            Some(if zh {
                "进入全屏幕"
            } else {
                "Enter Full Screen"
            }),
        )?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, if zh { "窗口" } else { "Window" })
        .item(&PredefinedMenuItem::minimize(
            app,
            Some(if zh { "最小化" } else { "Minimize" }),
        )?)
        .item(&PredefinedMenuItem::maximize(
            app,
            Some(if zh { "缩放" } else { "Zoom" }),
        )?)
        .separator()
        .item(&PredefinedMenuItem::bring_all_to_front(
            app,
            Some(if zh {
                "全部置于顶层"
            } else {
                "Bring All to Front"
            }),
        )?)
        .build()?;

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
