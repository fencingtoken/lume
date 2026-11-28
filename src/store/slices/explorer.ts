import type { StateCreator } from "zustand";
import type { ClipboardItem, FileClipboard, FileNode, FileOpNotice } from "@/types";
import { api } from "@/lib/ipc";
import { baseName } from "@/lib/path";
import { isMac } from "@/lib/platform";
import type { AppState } from "@/store/appState";
import {
  clipboardLabel,
  createEntry,
  deleteEntry,
  duplicateClipboardItem,
  importExternalEntries,
  pasteClipboardInto,
  renameEntry,
} from "@/store/fileOps";
import { openDroppedEntries } from "@/store/dropOpen";
import type { DroppedEntry } from "@/store/dropRouting";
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
   * Explorer copy/cut buffer. In-memory only and never persisted. Copy also
   * writes the entries' file URLs to the system pasteboard (so Finder can
   * paste them); cut stays in-app, like Finder's own ⌘X/⌥⌘V is unavailable
   * to other apps. `pasteboardChange` records the pasteboard's changeCount.
   */
  clipboard: FileClipboard | null;
  /** Put entries on the clipboard in copy mode; the sources stay in place. */
  copySelection: (items: ClipboardItem[]) => void;
  /** Put entries on the clipboard in cut mode; pasting moves them. */
  cutSelection: (items: ClipboardItem[]) => void;
  /**
   * Paste into `targetDir`: Lume's clipboard while it is newer than the
   * system pasteboard, otherwise the files/image another app copied (see
   * `choosePasteSource`). Copy mode never overwrites a file: a conflicting
   * name becomes "name copy", "name copy 2"…; cut mode moves through the
   * existing rename rules, so an existing target name is refused. Returns the
   * first new entry (or null when empty / failed) and never opens it.
   */
  pasteClipboard: (targetDir: string, options?: FileOpOptions) => Promise<FileNode | null>;
  /**
   * Open entries dropped from Finder on the preview area: add / switch to /
   * reveal folders, open files (outside files as read-only "outside" tabs).
   */
  openDroppedEntries: (entries: DroppedEntry[]) => Promise<void>;
  /** Copy entries dropped from Finder into `targetDir` (copy, never overwrite). */
  importDroppedPaths: (
    paths: string[],
    targetDir: string,
    options?: FileOpOptions,
  ) => Promise<FileNode | null>;
  /** Copy `item` next to itself under a generated "copy" name. */
  duplicateSelection: (item: ClipboardItem, options?: FileOpOptions) => Promise<FileNode | null>;
  clearClipboard: () => void;
}

export const createExplorerSlice: StateCreator<AppState, [], [], ExplorerSlice> = (set, get) => {
  /** Store the pasteboard changeCount if `clipboard` is still the current one. */
  const recordPasteboardChange = (clipboard: FileClipboard, pasteboardChange: number | null) => {
    if (get().clipboard !== clipboard) return;
    set({ clipboard: { ...clipboard, pasteboardChange } });
  };
  return {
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
    const clipboard: FileClipboard = { mode: "copy", items };
    set({
      clipboard,
      fileOpNotice: { kind: "copied", name: clipboardLabel(language, items), path: items[0].path },
    });
    // Finder can paste what Lume copied; the returned changeCount marks the
    // pasteboard as Lume's until another app copies.
    void api
      .osClipboardWriteFiles(items.map((item) => item.path))
      .then((pasteboardChange) => recordPasteboardChange(clipboard, pasteboardChange))
      .catch((error: unknown) => {
        // Lume's own clipboard already holds the copy, so the action itself
        // succeeded; only other apps cannot paste it. On Windows the system
        // clipboard can genuinely be unavailable (another app holds it open,
        // the desktop is locked), so say why instead of failing silently.
        // macOS keeps its old silent fallback: its write cannot fail there.
        recordPasteboardChange(clipboard, null);
        if (isMac) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message) set({ workspaceError: message });
      });
  },

  cutSelection(items) {
    if (items.length === 0) return;
    const language = get().settings.language;
    const clipboard: FileClipboard = { mode: "cut", items };
    set({
      clipboard,
      fileOpNotice: { kind: "cut", name: clipboardLabel(language, items), path: items[0].path },
    });
    void api
      .osClipboardChangeCount()
      .catch(() => null)
      .then((pasteboardChange) => recordPasteboardChange(clipboard, pasteboardChange));
  },

  pasteClipboard(targetDir, options) {
    return pasteClipboardInto(get, set, targetDir, options);
  },

  openDroppedEntries(entries) {
    return openDroppedEntries(get, set, entries);
  },

  importDroppedPaths(paths, targetDir, options) {
    const files = paths.map((path) => ({ path, name: baseName(path) }));
    if (files.length === 0) return Promise.resolve(null);
    return importExternalEntries(get, set, targetDir, { files }, options);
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
  };
};
