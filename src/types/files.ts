// File payloads of the fs_*, md_asset_*, zip_* and os_clipboard_* commands, and explorer file state.
// Re-exported by src/types.ts; import from "@/types".

export interface FileNode {
  name: string;
  path: string;
  relPath: string;
  kind: "file" | "dir";
  size: number;
  isSymlink: boolean;
  hidden: boolean;
}

export interface FileContent {
  path: string;
  name: string;
  relPath: string;
  kind: "text" | "image" | "pdf" | "binary";
  content: string | null;
  encoding: string;
  size: number;
  truncated: boolean;
  eol: "lf" | "crlf" | "mixed";
  lines: number;
  mtime: number;
}

/** Result of fs_write: canonical path, new mtime (ms) and saved byte size. */
export interface WriteResult {
  path: string;
  mtime: number;
  size: number;
}

/** One entry of the native `fs_stat` probe (metadata only, no content). */
export interface FileStat {
  path: string;
  /** ms since the epoch, truncated exactly like WriteResult.mtime. */
  mtime: number;
  size: number;
}

/** Line counts between two files from fs_diff_stats. */
export interface DiffStats {
  additions: number;
  deletions: number;
}

/** Result of md_asset_write / md_asset_import (Markdown images and attachments). */
export interface MdAssetResult {
  /** Absolute path of the asset on disk. */
  path: string;
  /** Path relative to the Markdown document's folder, "/" separated. */
  relative: string;
  /** True when the call created the file (Undo may remove it with md_asset_remove). */
  created: boolean;
}

/**
 * Kind of a completed explorer file operation, for the sidebar toast.
 * `error` carries a localized failure message instead of a name.
 */
export type FileOpNoticeKind =
  | "created"
  | "renamed"
  | "moved"
  | "trashed"
  | "copied"
  | "cut"
  | "pasted"
  | "duplicated"
  | "error";

/** Transient notice raised after a create / rename / move / trash / clipboard action. */
export interface FileOpNotice {
  kind: FileOpNoticeKind;
  /** Display name of the affected entry (the new name after a rename). */
  name: string;
  /** Absolute path of the affected entry (the new path after a rename). */
  path: string;
  /** Localized failure text; only set when `kind === "error"`. */
  message?: string;
}

/** Explorer clipboard mode: copy leaves the source, cut moves it on paste. */
export type FileClipboardMode = "copy" | "cut";

/**
 * One entry held by the explorer file clipboard. The owning workspace and root
 * are captured so a multi-root group can paste into another root without
 * re-resolving the path, and so a rename of the source is not required.
 */
export interface ClipboardItem {
  /** Absolute, canonical path of the copied/cut entry. */
  path: string;
  /** Path relative to the folder root that owns it. */
  relPath: string;
  /** Display name (basename) at the time of the copy/cut. */
  name: string;
  kind: "file" | "dir";
  /** Workspace (folder, standalone file or multi-root group) that owns the entry. */
  workspaceId: string;
  /** Absolute folder root the entry lives under. */
  rootPath: string;
}

/**
 * In-memory copy/cut buffer for the explorer. Never persisted: a relaunch
 * starts with an empty clipboard. `items` is an array so a future multi-select
 * can paste several entries at once; the current UI puts one entry on it.
 */
export interface FileClipboard {
  mode: FileClipboardMode;
  items: ClipboardItem[];
  /**
   * System pasteboard changeCount right after Lume set this clipboard (Copy
   * also writes the file URLs there). A different current count means
   * another app copied since, so paste prefers the system pasteboard.
   * `undefined` while unknown (the native call is still pending).
   */
  pasteboardChange?: number | null;
}

/** One file or folder on the system pasteboard (Finder Copy) or in a drop. */
export interface OsClipboardFile {
  path: string;
  name: string;
  kind: "file" | "dir";
}

/** Snapshot of the system pasteboard (`os_clipboard_read`). */
export interface OsClipboard {
  /** NSPasteboard changeCount; null without a system pasteboard. */
  changeCount: number | null;
  files: OsClipboardFile[];
  /** Raw image data (PNG/TIFF) that paste saves as a PNG file. */
  image: boolean;
  text: string | null;
}

/**
 * What the system pasteboard declares (`os_clipboard_peek`): changeCount and
 * type list only, no data read. Cheap enough for every window focus.
 */
export interface OsClipboardPeek {
  /** NSPasteboard changeCount; null without a system pasteboard. */
  changeCount: number | null;
  /** File URLs are declared (not resolved: may be folders or missing entries). */
  files: boolean;
  /** PNG/TIFF data is declared and there are no file URLs. */
  image: boolean;
}

/**
 * Paths the system asked Lume to open: Finder "Open With", `open -a Lume`,
 * the `lume` command. Returned by `open_requests_ready` (the cold-launch
 * queue) and carried by the `lume://open-request` event afterwards. Paths
 * are absolute with a canonical parent folder, and already granted like a
 * Finder drop.
 */
export interface OpenRequest {
  paths: string[];
}

export interface BinaryFile {
  path: string;
  name: string;
  size: number;
  mime: string;
  dataBase64: string;
}

/** One ZIP entry from the central directory (zip_list). */
export interface ZipEntryInfo {
  /** Stored path as lossy UTF-8; may contain "../" and is never extracted. */
  name: string;
  /** Uncompressed size declared by the archive. */
  size: number;
  compressedSize: number;
  isDir: boolean;
  encrypted: boolean;
  /** Local DOS timestamp as "YYYY-MM-DDTHH:MM:SS", null when invalid. */
  modified: string | null;
}

/** Result of zip_list: the first maxEntries entries (default 5000). */
export interface ZipListing {
  entries: ZipEntryInfo[];
  totalEntries: number;
  /** True when totalEntries > entries.length. */
  truncated: boolean;
}

/**
 * Result of zip_read_entry. Output stops at maxBytes (hard ceiling 64 MiB).
 * Errors start with ENCRYPTED:, UNSUPPORTED:, NOT_FOUND: or TOO_LARGE: when
 * the reason is known.
 */
export interface ZipEntryData {
  name: string;
  /** Uncompressed size declared by the archive (not trusted for reading). */
  size: number;
  /** True when the entry is longer than maxBytes and was cut there. */
  truncated: boolean;
  mime: string;
  dataBase64: string;
}

/** Payload of the native `lume://fs-change` event and the browser mock event. */
export interface FsChangeEvent {
  /** Canonical workspace root. */
  workspace: string;
  /** Workspace-relative, forward-slash, deduped and capped paths. */
  paths: string[];
  /** Coarse batch hint: `modified` | `deleted` | `mixed`. */
  kind: string;
}
