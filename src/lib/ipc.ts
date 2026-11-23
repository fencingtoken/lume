import type {
  AppSettings,
  BinaryFile,
  Language,
  FileContent,
  FileNode,
  GitCommit,
  GitCommitDetail,
  GitDiff,
  GitInfo,
  GitStatusEntry,
  PersistedState,
  SearchOptions,
  SearchResult,
  TerminalInfo,
  Workspace,
} from "@/types";
import { isTauri, platform } from "./platform";
import { mockInvoke } from "@/mock";
import { mockPickFolder } from "@/mock";

async function invoke<T>(command: string, args?: object): Promise<T> {
  if (!isTauri) {
    return mockInvoke<T>(command, args as Record<string, unknown> | undefined);
  }
  const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
  return tauriInvoke<T>(command, args as Record<string, unknown> | undefined);
}

export const api = {
  stateLoad: () => invoke<PersistedState>("state_load"),
  stateSave: (state: PersistedState) => invoke<void>("state_save", { state }),
  workspaceOpen: (path: string) => invoke<Workspace>("workspace_open", { path }),
  workspaceClose: (path: string) => invoke<void>("workspace_close", { path }),
  // Watching is native-only: the browser mock has no filesystem to observe.
  fsWatchStart: (path: string) => (isTauri ? invoke<void>("fs_watch_start", { path }) : Promise.resolve()),
  fsWatchStop: (path: string) => (isTauri ? invoke<void>("fs_watch_stop", { path }) : Promise.resolve()),
  setAppLanguage: (language: Language) => invoke<void>("set_app_language", { language }),
  terminalCreate: (cwd: string | null, cols: number, rows: number) =>
    invoke<TerminalInfo>("terminal_create", { cwd, cols, rows }),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("terminal_write", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { id, cols, rows }),
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  listDir: (workspacePath: string, relPath: string, ignore: string[], showIgnored: boolean) =>
    invoke<FileNode[]>("fs_list_dir", { workspacePath, relPath, ignore, showIgnored }),
  readFile: (path: string, maxBytes?: number) =>
    invoke<FileContent>("fs_read_file", { path, maxBytes: maxBytes ?? null }),
  readBinary: (path: string, maxBytes?: number) =>
    invoke<BinaryFile>("fs_read_binary", { path, maxBytes: maxBytes ?? null }),
  fileIndex: (workspacePath: string, ignore: string[], limit?: number) =>
    invoke<string[]>("fs_file_index", { workspacePath, ignore, limit: limit ?? null }),
  searchText: (options: SearchOptions) => invoke<SearchResult>("search_text", options),
  gitInfo: (workspacePath: string) => invoke<GitInfo | null>("git_info", { workspacePath }),
  gitStatus: (workspacePath: string, ignore: string[]) =>
    invoke<GitStatusEntry[]>("git_status", { workspacePath, ignore }),
  gitLog: (workspacePath: string, relPath: string | null, limit?: number) =>
    invoke<GitCommit[]>("git_log", { workspacePath, relPath, limit: limit ?? 100 }),
  gitCommitDetail: (workspacePath: string, commitId: string) =>
    invoke<GitCommitDetail>("git_commit_detail", { workspacePath, commitId }),
  gitWorktreeDiff: (workspacePath: string, relPath: string) =>
    invoke<GitDiff>("git_worktree_diff", { workspacePath, relPath }),
  gitCommitDiff: (workspacePath: string, commitId: string, relPath: string) =>
    invoke<GitDiff>("git_commit_diff", { workspacePath, commitId, relPath }),
  gitFileHistory: (workspacePath: string, relPath: string, limit?: number) =>
    invoke<GitCommit[]>("git_file_history", { workspacePath, relPath, limit: limit ?? 50 }),
};

export async function pickFolder(): Promise<string | null> {
  if (!isTauri) return mockPickFolder();
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    directory: true,
    multiple: false,
    title: "Open folder",
  });
  return typeof result === "string" ? result : null;
}

export async function revealPath(path: string): Promise<void> {
  if (!isTauri) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

export async function openPath(path: string): Promise<void> {
  if (!isTauri) return;
  const { openPath: openWithDefault } = await import("@tauri-apps/plugin-opener");
  await openWithDefault(path);
}

export async function openExternal(url: string): Promise<void> {
  if (!isTauri) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

export function fileUrl(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, "/");
  if (!isTauri) {
    const name = normalized.slice(normalized.lastIndexOf("/") + 1);
    if (name) return "/demo/" + name;
    return "";
  }
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  // Windows WebView2 maps custom schemes to http://<scheme>.localhost.
  const host = platform === "windows" ? "http://lume.localhost" : "lume://localhost";
  return host + encoded;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }
}

export function settingsTauriVersion(): string {
  return isTauri ? "tauri" : "browser";
}
