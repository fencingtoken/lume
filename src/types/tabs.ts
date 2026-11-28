// Tabs, their targets and the props every viewer receives.
// Re-exported by src/types.ts; import from "@/types".

import type { GitFileStatus, GitRangeMode } from "./git";
import type { Workspace } from "./workspace";

/** Which split-view pane owns the focused context (outline, save commands). */
export type PaneFocus = "primary" | "secondary";

/** One side of a two-file comparison. */
export interface CompareFileRef {
  /** Absolute, canonical file path. */
  path: string;
  /** Path relative to the folder root that owns it. */
  relPath: string;
  /** Display name (basename). */
  name: string;
}

/**
 * The file chosen with "Select for Compare". Lume keeps at most one per
 * workspace and drops it when that workspace is switched or closed.
 */
export interface CompareFileSelection extends CompareFileRef {
  /** Workspace (folder, standalone file or multi-root group) that owns the file. */
  workspaceId: string;
  /** Absolute folder root the file lives under (multi-root groups have several). */
  rootPath: string;
}

export type TabTarget =
  // line/column are one-shot reveal targets (1-based; column counts characters
  // like the native scanners). The viewer consumes them after revealing.
  | { kind: "file"; path: string; relPath: string; line?: number; column?: number }
  | { kind: "git-diff"; path: string; relPath: string; status: GitFileStatus; commitId?: string }
  // A multi-root workspace can show commits from several repositories, so a
  // commit tab remembers which root it came from. Older sessions omit it.
  | { kind: "commit"; commitId: string; rootPath?: string }
  // VS Code-style "Compare with Selected": two arbitrary text files side by
  // side. Read-only: never dirty, never saved. Both sides belong to workspaceId.
  | {
      kind: "file-diff";
      left: CompareFileRef;
      right: CompareFileRef;
      workspaceId: string;
    }
  // Branch / commit range comparison ("feature ↔ main"). Read-only. base and
  // head are revisions of the git root rootPath; head may be GIT_WORKTREE_REV.
  // The labels are fixed at open time (short ids, localized "working tree").
  | {
      kind: "git-range";
      rootPath: string;
      base: string;
      head: string;
      mode: GitRangeMode;
      baseLabel: string;
      headLabel: string;
    }
  | {
      kind: "git-story";
      rootPath: string;
    }
  // A file as it was in one commit ("Show the version before this change").
  // Read-only, never dirty, never watched and not restored after a restart.
  | {
      kind: "file-rev";
      /** Absolute path of the file in the worktree (language, scopes, tooltip). */
      path: string;
      /** Path inside that revision, relative to rootPath (renames differ from path). */
      relPath: string;
      /** Git root the revision belongs to (the workspacePath of git commands). */
      rootPath: string;
      /** Full commit id and its short form. */
      rev: string;
      shortRev: string;
      /** Commit time (ms) for the tooltip, when known. */
      time?: number;
      /** One-shot reveal target (1-based). */
      line?: number;
    };

export interface Tab {
  id: string;
  workspaceId: string;
  target: TabTarget;
  title: string;
  subtitle: string;
  preview: boolean;
  revealToken: number;
  /** Bumped when the file changed on disk; remounts the viewer to re-read it. */
  reloadToken?: number;
  /** The editor has unsaved changes. */
  dirty?: boolean;
  /** mtime (ms) of the version the editor last read/saved, for conflict detection. */
  savedMtime?: number;
  /**
   * mtime and size of the version the viewer last read from disk. A watcher
   * batch whose disk stat still equals it (while savedMtime still names that
   * read) is not a change, so the tab is not reloaded under the reader.
   */
  readStat?: { mtime: number; size: number };
  /**
   * The reloadToken of a reload the capped-batch recheck caused. That reload
   * records the disk mtime up front, so without this mark the remounted viewer
   * would take the new text for the reader's own write and show no change.
   */
  externalReload?: number;
  /** Incremented by save commands (Cmd+S, palette, native menu) to ask the editor to save. */
  saveToken?: number;
  /** The file changed on disk while this tab had unsaved edits. */
  externalChange?: boolean;
  /** A dependency/stdlib file opened read-only in the current workspace. */
  external?: boolean;
  /**
   * A file dropped from Finder that lives outside every workspace: read-only
   * (`external` is set too), shown with a marker, persisted with the session
   * and never located in the tree.
   */
  outside?: boolean;
}

export type SidebarView = "files" | "git" | "search";

export interface ViewerProps {
  tab: Tab;
  workspace: Workspace;
  active: boolean;
}
