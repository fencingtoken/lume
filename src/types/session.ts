// The persisted session and state files (state_load / state_save).
// Re-exported by src/types.ts; import from "@/types".

import type { AppSettings } from "./settings";
import type { SidebarView, TabTarget } from "./tabs";
import type { Workspace } from "./workspace";

export interface PersistedSession {
  activeWorkspaceId: string | null;
  tabs: { workspaceId: string; target: TabTarget; outside?: boolean }[];
  activeTabByWorkspace: Record<string, string>;
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  terminalOpen: boolean;
  /** Git blame annotations in code and plain Markdown editors (global toggle). */
  blameOpen?: boolean;
  /**
   * Unsaved editor drafts that survived the last persist (task-43). They are
   * keyed by stable file identity, not by runtime tab id, and are re-attached to
   * the restored tabs on launch. Absent in sessions written by older builds.
   */
  drafts?: PersistedDraft[];
  /**
   * "Viewed" marks of the Changes review (task-8): per root path, per
   * root-relative file, a fingerprint of the file's diff when it was marked.
   * Only fingerprints are stored, never file content. Absent in older builds.
   */
  reviewed?: PersistedReview;
}

/** One file marked as viewed: fingerprint of its HEAD..worktree diff and when. */
export interface PersistedReviewMark {
  fp: string;
  at: number;
}

/** Version-tagged review marks: root path -> relative path -> mark. */
export interface PersistedReview {
  version: 1;
  roots: Record<string, Record<string, PersistedReviewMark>>;
}

/**
 * One unsaved editor draft as written to the persisted state file.
 *
 * The identity is `workspaceId` + `kind` + `path` (see `draftKeyFor`), so a
 * draft follows a file across a rename and can be re-attached after a restart
 * even when the runtime tab id changed. Only editable text files produce drafts:
 * diff, commit, image, PDF, Office, media, archive and notebook tabs never do.
 */
export interface PersistedDraft {
  /** Stable identity string: `workspaceId\0kind\0path`. */
  key: string;
  /** Workspace (folder, standalone file or multi-root group) that owns the file. */
  workspaceId: string;
  /** Tab target kind; only `"file"` is persistable. */
  kind: "file";
  /** Absolute, canonical file path of the tab the draft belongs to. */
  path: string;
  /** Runtime tab id at persist time; informational, recomputed on hydrate. */
  tabId: string;
  /** The unsaved editor text. */
  text: string;
  /** mtime (ms) of the disk version the editor loaded/saved last (conflict detection). */
  savedMtime?: number;
  /** Epoch ms of the last draft update; newest record wins when duplicates exist. */
  updatedAt: number;
}

/**
 * Transient toast for draft recovery: either "unsaved edits were restored" on
 * launch or "some drafts are too large to keep" when the size caps are hit.
 */
export type DraftNotice =
  | { kind: "restored"; count: number }
  | { kind: "size"; count: number; limit: number }
  | { kind: "total"; count: number; limit: number };

export interface PersistedState {
  settings: AppSettings;
  workspaces: Workspace[];
  session: PersistedSession;
}
