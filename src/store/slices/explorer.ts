import type { StateCreator } from "zustand";
import type { ClipboardItem, FileClipboard, FileNode, FileOpNotice } from "@/types";
import { baseName } from "@/lib/path";
import type { AppState } from "@/store/appState";
import {
  clipboardLabel,
  createEntry,
  deleteEntry,
  duplicateClipboardItem,
  pasteClipboardInto,
  renameEntry,
} from "@/store/fileOps";
import { schedulePersist } from "@/store/persistence";
import type { FileOpOptions } from "@/store/types";
import { joinChildPath } from "@/store/workspaceRoots";

export interface ExplorerSlice {
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  refreshToken: number;
  /** Ask every mounted explorer tree to expand loaded directories recursively. */
  expandAllToken: number;
  requestExpandAll: () => void;
  refreshWorkspace: () => void;
  setExpanded: (workspaceId: string, paths: string[]) => void;
  setReading: (key: string, value: number) => void;
  /** Create an empty file at `parentPath/name` (scoped, no overwrite). */
  createFile: (parentPath: string, name: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Create a folder at `parentPath/name` (scoped, no overwrite). */
  createFolder: (parentPath: string, name: string, options?: FileOpOptions) => Promise<FileNode>;
  /**
   * Rename or move a file/folder. Open file tabs (and nested descendants) are
   * remapped to the new path, keeping id, active and preview state; reading
   * positions and drafts follow the tab id.
   */
  renamePath: (path: string, newPath: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Move an entry into `destinationDir`, keeping its name. */
  movePath: (path: string, destinationDir: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Move a file/folder to the system Trash and close the tabs it owned. */
  deletePath: (path: string, options?: FileOpOptions) => Promise<void>;
  /** Last create/rename/move/trash/clipboard notice, rendered by the explorer. */
  fileOpNotice: FileOpNotice | null;
  dismissFileOpNotice: () => void;
  /**
   * Explorer copy/cut buffer. In-memory only: it is never persisted and never
   * written to the system clipboard (it holds file paths, not text).
   */
  clipboard: FileClipboard | null;
  /** Put entries on the clipboard in copy mode; the sources stay in place. */
  copySelection: (items: ClipboardItem[]) => void;
  /** Put entries on the clipboard in cut mode; pasting moves them. */
  cutSelection: (items: ClipboardItem[]) => void;
  /**
   * Paste the clipboard into `targetDir`. Copy mode never overwrites a file:
   * a conflicting name becomes "name copy", "name copy 2"…; cut mode moves
   * through the existing rename rules, so an existing target name is refused.
   * Returns the first new entry (or null when empty / failed) and never opens it.
   */
  pasteClipboard: (targetDir: string, options?: FileOpOptions) => Promise<FileNode | null>;
  /** Copy `item` next to itself under a generated "copy" name. */
  duplicateSelection: (item: ClipboardItem, options?: FileOpOptions) => Promise<FileNode | null>;
  clearClipboard: () => void;
}

export const createExplorerSlice: StateCreator<AppState, [], [], ExplorerSlice> = (set, get) => ({
  expandAllToken: 0,
  expanded: {},
  reading: {},
  refreshToken: 0,
  fileOpNotice: null,
  clipboard: null,

  requestExpandAll() {
    set((state) => ({ ...state, expandAllToken: state.expandAllToken + 1 }));
  },

  createFile(parentPath, name, options) {
    return createEntry(get, set, "file", parentPath, name, options);
  },

  createFolder(parentPath, name, options) {
    return createEntry(get, set, "dir", parentPath, name, options);
  },

  renamePath(path, newPath, options) {
    return renameEntry(get, set, path, newPath, options);
  },

  movePath(path, destinationDir, options) {
    return renameEntry(get, set, path, joinChildPath(destinationDir, baseName(path)), options);
  },

  deletePath(path, options) {
    return deleteEntry(get, set, path, options);
  },

  dismissFileOpNotice() {
    if (get().fileOpNotice === null) return;
    set({ fileOpNotice: null });
  },

  copySelection(items) {
    if (items.length === 0) return;
    const language = get().settings.language;
    set({
      clipboard: { mode: "copy", items },
      fileOpNotice: { kind: "copied", name: clipboardLabel(language, items), path: items[0].path },
    });
  },

  cutSelection(items) {
    if (items.length === 0) return;
    const language = get().settings.language;
    set({
      clipboard: { mode: "cut", items },
      fileOpNotice: { kind: "cut", name: clipboardLabel(language, items), path: items[0].path },
    });
  },

  pasteClipboard(targetDir, options) {
    return pasteClipboardInto(get, set, targetDir, options);
  },

  duplicateSelection(item, options) {
    return duplicateClipboardItem(get, set, item, options);
  },

  clearClipboard() {
    if (get().clipboard === null) return;
    set({ clipboard: null });
  },

  refreshWorkspace() {
    set((state) => ({ refreshToken: state.refreshToken + 1 }));
    void get().refreshGit();
  },

  setExpanded(workspaceId, paths) {
    const current = get().expanded[workspaceId];
    if (current && current.length === paths.length && current.every((path, index) => path === paths[index])) return;
    set((state) => ({ expanded: { ...state.expanded, [workspaceId]: paths } }));
    schedulePersist();
  },

  setReading(key, value) {
    // Viewers report their position again on unmount; an unchanged value is
    // neither a state change nor a reason to rewrite the state file.
    if (get().reading[key] === value) return;
    set((state) => ({ reading: { ...state.reading, [key]: value } }));
    schedulePersist();
  },
});
