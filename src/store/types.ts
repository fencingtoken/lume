import type { AppState } from "@/store/appState";

export interface WorkspaceCreateFolder {
  path: string;
  name: string;
}

export interface WorkspaceCreateDraft {
  folders: WorkspaceCreateFolder[];
  name: string;
  savePath: string;
}

/** Programmatic search for the sidebar panel (Find All References). */
export interface SearchRequest {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  /** Include glob such as "*.go"; empty for no filter. */
  include: string;
  /** Tells repeated requests for the same text apart. */
  token: number;
}

export interface OpenFileOptions {
  line?: number;
  /**
   * 1-based character column on `line`. The viewer selects the identifier
   * there (definition jumps); ignored without a line.
   */
  column?: number;
  preview?: boolean;
  workspaceId?: string;
  /** Read-only source outside the workspace roots (dependency/stdlib). */
  external?: boolean;
  /** Finder drop outside every workspace: read-only, marked and persisted (implies external). */
  outside?: boolean;
}

/** Optional routing for an explorer file operation (multi-root needs the group id). */
export interface FileOpOptions {
  workspaceId?: string;
}

/** Optional routing for a git write action in a multi-root workspace. */
export interface GitWriteOptions {
  workspaceId?: string;
  /** Absolute folder root the paths are relative to (defaults to the first root). */
  rootPath?: string;
}

export type StoreSet = (
  partial: Partial<AppState> | ((state: AppState) => Partial<AppState>),
) => void;

export type StoreGet = () => AppState;
