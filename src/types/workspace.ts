// Workspaces: folders, standalone files and multi-root groups.
// Re-exported by src/types.ts; import from "@/types".

/**
 * A workspace is one of three things:
 *
 * - `"folder"` — one folder opened with "Open Folder…" (the original model);
 * - `"file"` — one standalone file opened with "Open File…"; its parent folder
 *   stays the read scope so relative images and assets resolve;
 * - `"workspace"` — a multi-root group parsed from a `.code-workspace` file.
 *   A group owns one unified tab set and one tree section per root.
 *
 * Persisted sessions written before these fields existed have no `kind` and are
 * treated as folders.
 */
export type WorkspaceKind = "folder" | "file" | "workspace";

/** One folder root inside a workspace. Groups own several; folders own one. */
export interface WorkspaceRoot {
  /** Stable identity: the canonical root path (unique within a group). */
  id: string;
  path: string;
  name: string;
  isGit: boolean;
  gitBranch?: string | null;
  gitRoot?: string | null;
  /** False when the folder could not be reopened on the last launch. */
  available?: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  /** First root (or the parent folder for standalone files); kept for compatibility. */
  path: string;
  isGit: boolean;
  gitBranch?: string | null;
  gitRoot?: string | null;
  addedAt: number;
  lastOpenedAt: number;
  ignore: string[];
  /** False when the folder could not be opened on the last launch (unmounted drive, moved folder…). */
  available?: boolean;
  /** Defaults to `"folder"` for sessions persisted before standalone files existed. */
  kind?: WorkspaceKind;
  /** Absolute path of the opened file; only set when `kind === "file"`. */
  entryFile?: string;
  /**
   * Folder roots. Folder workspaces have exactly one root (themselves),
   * multi-root groups have one per `.code-workspace` folder. Absent in sessions
   * persisted before multi-root workspaces existed.
   */
  roots?: WorkspaceRoot[];
  /** Canonical `.code-workspace` path; only set when `kind === "workspace"`. */
  specPath?: string;
}

/** Transient notice raised by a workspace-opening action, translated by the shell. */
export interface WorkspaceNotice {
  /** `folders-opened` kept for older entries; multi-root opens use `workspace-opened`. */
  kind: "folders-opened" | "workspace-opened";
  count: number;
  skipped: number;
}

/** Kind of a multi-root workspace layout action (add/remove root, spec reload). */
export type WorkspaceManageNoticeKind =
  | "root-added"
  | "root-removed"
  | "reloaded"
  | "error";

/**
 * Feedback for the root-management actions of a `.code-workspace` group.
 * Success notices render as a short sidebar toast; `error` renders inline above
 * the roots so a failed reload never looks like a successful one. Counts are the
 * numbers *after* the action.
 */
export interface WorkspaceManageNotice {
  kind: WorkspaceManageNoticeKind;
  /** Group the notice belongs to; a notice is never rendered on another group. */
  workspaceId?: string;
  count: number;
  /** Folders appended by the action (add / reload). */
  added?: number;
  /** Folders dropped by the action (remove / reload). */
  removed?: number;
  /** Reload only: folders that could not be opened and stay unavailable. */
  skipped?: number;
  /** Display name of the affected folder, when there is one. */
  name?: string;
  /** Native error text, kept as-is; only set for `kind === "error"`. */
  message?: string;
}
