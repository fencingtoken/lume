import type { Language } from "@/types";
import type { TKey } from "./index";

/**
 * Windows wording for strings that name macOS places: Finder becomes File
 * Explorer (资源管理器) and the Trash the Recycle Bin (回收站). Shortcut
 * glyphs (⌘S, ⌘↵) are rewritten separately by platformShortcutText.
 */
export const WINDOWS_TEXT: Record<Language, Partial<Record<TKey, string>>> = {
  zh: {
    "explorer.reveal": "在资源管理器中显示",
    "workspace.reveal": "在资源管理器中显示",
    "workspace.revealSpec": "在资源管理器中显示工作区文件",
    "tabs.reveal": "在资源管理器中显示",
    "settings.theme.systemHint": "随 Windows 浅色 / 深色切换",
    "shortcut.revealActive": "在资源管理器中显示当前文件",
    "shortcut.treeDelete": "移到回收站",
    "shortcut.treeReveal": "在资源管理器中显示",
    "viewer.reveal": "在资源管理器中显示",
    "file.deleteToTrash": "移到回收站",
    "file.deleteTitle": "将「{name}」移到回收站？",
    "file.deleteBody": "项目会移到系统回收站，可从回收站还原；Lume 不会永久删除。",
    "file.trashed": "已将「{name}」移到回收站",
    "git.revealFile": "在资源管理器中显示",
    "git.deleteSuccessOne": "已把 1 个未跟踪文件移到回收站",
    "git.discardUntrackedBodyOne": "1 个未跟踪文件将移到回收站，需要时可以从回收站还原。",
    "git.deleteUntracked": "移到回收站",
    "git.deleteFolder": "把文件夹里的未跟踪文件移到回收站",
    "git.deleteSuccess": "已把 {n} 个未跟踪文件移到回收站",
    "git.deleteTitle": "把未跟踪文件移到回收站？",
    "git.discardUntrackedBody": "{n} 个未跟踪文件将移到回收站，需要时可以从回收站还原。",
    "git.confirmDelete": "移到回收站",
    "git.err.trash": "没能移到回收站，请检查文件权限后再试。",
  },
  en: {
    "explorer.reveal": "Reveal in File Explorer",
    "workspace.reveal": "Reveal in File Explorer",
    "tabs.reveal": "Reveal in File Explorer",
    "settings.theme.systemHint": "Follows Windows light / dark mode",
    "shortcut.revealActive": "Reveal current file in File Explorer",
    "shortcut.treeDelete": "Move to Recycle Bin",
    "shortcut.treeReveal": "Reveal in File Explorer",
    "viewer.reveal": "Reveal in File Explorer",
    "file.deleteToTrash": "Move to Recycle Bin",
    "file.deleteTitle": "Move “{name}” to the Recycle Bin?",
    "file.deleteBody":
      "The item goes to the Recycle Bin. You can restore it from there; Lume never deletes permanently.",
    "file.trashed": "Moved “{name}” to the Recycle Bin",
    "git.revealFile": "Reveal in File Explorer",
    "git.deleteSuccessOne": "1 untracked file moved to the Recycle Bin",
    "git.discardUntrackedBodyOne": "1 untracked file will be moved to the Recycle Bin. You can restore it from there.",
    "git.deleteUntracked": "Move to Recycle Bin",
    "git.deleteFolder": "Move untracked files in folder to Recycle Bin",
    "git.deleteSuccess": "{n} untracked files moved to the Recycle Bin",
    "git.deleteTitle": "Move untracked files to the Recycle Bin?",
    "git.discardUntrackedBody": "{n} untracked files will be moved to the Recycle Bin. You can restore them from there.",
    "git.confirmDelete": "Move to Recycle Bin",
    "git.err.trash": "Could not move to the Recycle Bin. Check the file permissions and try again.",
  },
};
