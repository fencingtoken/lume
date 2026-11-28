import type {
  ClipboardItem,
  CompareFileRef,
  FileNode,
  Language,
  OsClipboard,
  OsClipboardFile,
  Workspace,
} from "@/types";
import { api } from "@/lib/ipc";
import { translate } from "@/i18n";
import { baseName, dirName, relativePath } from "@/lib/path";
import { requestExplorerFocus } from "@/lib/explorerFocus";
import { isMac } from "@/lib/platform";
import type { AppState } from "@/store/appState";
import { DRAFT_FLUSH_DELAY, schedulePersist, withoutDrafts } from "@/store/persistence";
import {
  compareSubtitle,
  compareTitle,
  pruneCompareSelection,
  remapCompareSelection,
  tabIdFor,
  tabTouchesPath,
} from "@/store/tabHelpers";
import type { FileOpOptions, StoreGet, StoreSet } from "@/store/types";
import { choosePasteSource, pastedImageName } from "@/store/pasteSource";
import {
  bumpWorkspaceRevision,
  errorMessage,
  expandPathIn,
  isSameOrInside,
  joinChildPath,
  pruneExpandedPaths,
  remapExpandedPaths,
  resolvePathOwner,
  rootPathForFile,
} from "@/store/workspaceRoots";

/** One-entry clipboard payload for an explorer row. */
export function clipboardItemFor(
  node: Pick<FileNode, "path" | "relPath" | "name" | "kind">,
  workspaceId: string,
  rootPath: string,
): ClipboardItem {
  return {
    path: node.path,
    relPath: node.relPath,
    name: node.name,
    kind: node.kind === "dir" ? "dir" : "file",
    workspaceId,
    rootPath,
  };
}

/** Workspace + root that owns an existing path (file, folder or root itself). */
function fileOpTarget(
  state: AppState,
  path: string,
  preferredId?: string,
): { workspace: Workspace; rootPath: string } {
  const owner = resolvePathOwner(state.workspaces, path, preferredId ?? state.activeWorkspaceId);
  if (owner) return { workspace: owner.workspace, rootPath: owner.rootPath };
  const workspace =
    state.workspaces.find((item) => item.id === (preferredId ?? state.activeWorkspaceId)) ??
    state.workspaces.find((item) => isSameOrInside(path, item.path));
  if (!workspace) throw new Error("No workspace is open");
  return { workspace, rootPath: rootPathForFile(workspace, path) };
}

/** Create an empty file or folder, expand its parent and tell the UI. */
export async function createEntry(
  get: StoreGet,
  set: StoreSet,
  kind: "file" | "dir",
  parentPath: string,
  name: string,
  options?: FileOpOptions,
): Promise<FileNode> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("EMPTY_NAME");
  const before = get();
  const target = fileOpTarget(before, parentPath, options?.workspaceId);
  const path = joinChildPath(parentPath, trimmed);
  const node = await api.createPath(path, kind);
  set((state) => {
    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    return {
      expanded: expandPathIn(state.expanded, workspace, parentPath),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: { kind: "created", name: node.name, path: node.path },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
  return node;
}

/** Rename or move an entry, remapping open tabs, drafts, reading offsets and expansion. */
export async function renameEntry(
  get: StoreGet,
  set: StoreSet,
  path: string,
  newPath: string,
  options?: FileOpOptions,
): Promise<FileNode> {
  const before = get();
  const target = fileOpTarget(before, path, options?.workspaceId);
  const node = await api.renamePath(path, newPath);
  set((state) => {
    const mapping = new Map<string, string>();
    const remapCompareSide = (
      ref: CompareFileRef,
      workspaceId: string,
    ): CompareFileRef | null => {
      if (!isSameOrInside(ref.path, path)) return null;
      const nextPath = node.path + ref.path.slice(path.length);
      const owner = state.workspaces.find((item) => item.id === workspaceId);
      return {
        path: nextPath,
        relPath: owner ? relativePath(rootPathForFile(owner, nextPath), nextPath) : ref.relPath,
        name: baseName(nextPath),
      };
    };
    const tabs = state.tabs.map((tab) => {
      if (tab.target.kind === "file-diff") {
        const left = remapCompareSide(tab.target.left, tab.workspaceId);
        const right = remapCompareSide(tab.target.right, tab.workspaceId);
        if (!left && !right) return tab;
        const nextTarget = {
          ...tab.target,
          left: left ?? tab.target.left,
          right: right ?? tab.target.right,
        };
        const nextId = tabIdFor(nextTarget);
        mapping.set(tab.id, nextId);
        return {
          ...tab,
          id: nextId,
          target: nextTarget,
          title: compareTitle(nextTarget),
          subtitle: compareSubtitle(nextTarget),
        };
      }
      if (tab.target.kind !== "file" || !isSameOrInside(tab.target.path, path)) return tab;
      const nextPath = node.path + tab.target.path.slice(path.length);
      const workspace = state.workspaces.find((item) => item.id === tab.workspaceId);
      const relPath = workspace
        ? relativePath(rootPathForFile(workspace, nextPath), nextPath)
        : tab.target.relPath;
      const nextId = "file:" + nextPath;
      mapping.set(tab.id, nextId);
      return {
        ...tab,
        id: nextId,
        target: { ...tab.target, path: nextPath, relPath },
        title: baseName(nextPath),
        subtitle: dirName(relPath) === relPath ? "" : dirName(relPath),
      };
    });

    let activeTabId = state.activeTabId;
    if (activeTabId && mapping.has(activeTabId)) activeTabId = mapping.get(activeTabId) ?? activeTabId;
    // The split pane follows its renamed tab; a stale id would close the split.
    const secondaryTabId = (state.secondaryTabId && mapping.get(state.secondaryTabId)) || state.secondaryTabId;
    let activeTabByWorkspace = state.activeTabByWorkspace;
    for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
      const remapped = mapping.get(tabId);
      if (!remapped) continue;
      if (activeTabByWorkspace === state.activeTabByWorkspace) {
        activeTabByWorkspace = { ...state.activeTabByWorkspace };
      }
      activeTabByWorkspace[workspaceId] = remapped;
    }

    let drafts = state.drafts;
    for (const [tabId, text] of Object.entries(state.drafts)) {
      const remapped = mapping.get(tabId);
      if (!remapped) continue;
      if (drafts === state.drafts) drafts = { ...state.drafts };
      delete drafts[tabId];
      drafts[remapped] = text;
    }

    let reading = state.reading;
    for (const [key, offset] of Object.entries(state.reading)) {
      if (!key.startsWith("reading:")) continue;
      const remapped = mapping.get(key.slice("reading:".length));
      if (!remapped) continue;
      if (reading === state.reading) reading = { ...state.reading };
      delete reading[key];
      reading["reading:" + remapped] = offset;
    }

    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    const expanded = expandPathIn(
      remapExpandedPaths(state.expanded, state.workspaces, path, node.path),
      workspace,
      dirName(node.path),
    );
    return {
      tabs,
      activeTabId,
      secondaryTabId,
      activeTabByWorkspace,
      drafts,
      reading,
      expanded,
      compareSelection: remapCompareSelection(state.compareSelection, state.workspaces, path, node.path),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: {
        kind: dirName(path) === dirName(node.path) ? "renamed" : "moved",
        name: node.name,
        path: node.path,
      },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  // Rename/move remapped the draft to its new identity; persist it promptly.
  schedulePersist(DRAFT_FLUSH_DELAY);
  return node;
}

/** Move an entry to the system Trash and close every tab that lived below it. */
export async function deleteEntry(
  get: StoreGet,
  set: StoreSet,
  path: string,
  options?: FileOpOptions,
): Promise<void> {
  const before = get();
  const target = fileOpTarget(before, path, options?.workspaceId);
  await api.deleteToTrash(path);
  const name = baseName(path);
  set((state) => {
    const doomed = state.tabs.filter((tab) => tabTouchesPath(tab, path));
    const doomedIds = new Set(doomed.map((tab) => tab.id));
    const tabs = state.tabs.filter((tab) => !doomedIds.has(tab.id));

    let activeTabId = state.activeTabId;
    let activeTabByWorkspace = state.activeTabByWorkspace;
    if (activeTabId && doomedIds.has(activeTabId)) {
      const closing = state.tabs.find((tab) => tab.id === activeTabId);
      if (closing) {
        const workspaceTabs = state.tabs.filter((tab) => tab.workspaceId === closing.workspaceId);
        const index = workspaceTabs.findIndex((tab) => tab.id === closing.id);
        const candidates = workspaceTabs.filter((tab) => !doomedIds.has(tab.id));
        const next =
          candidates.find((tab) => workspaceTabs.indexOf(tab) > index) ??
          [...candidates].reverse().find((tab) => workspaceTabs.indexOf(tab) < index) ??
          null;
        activeTabId = next?.id ?? null;
      } else {
        activeTabId = null;
      }
    }
    const nextActive = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined;
    for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
      if (!doomedIds.has(tabId)) continue;
      if (activeTabByWorkspace === state.activeTabByWorkspace) {
        activeTabByWorkspace = { ...state.activeTabByWorkspace };
      }
      // The workspace on screen remembers the neighbour that just became active.
      const remaining =
        nextActive?.workspaceId === workspaceId
          ? nextActive
          : tabs.find((tab) => tab.workspaceId === workspaceId);
      if (remaining) activeTabByWorkspace[workspaceId] = remaining.id;
      else delete activeTabByWorkspace[workspaceId];
    }

    let reading = state.reading;
    for (const id of doomedIds) {
      const key = "reading:" + id;
      if (!(key in state.reading)) continue;
      if (reading === state.reading) reading = { ...state.reading };
      delete reading[key];
    }

    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    return {
      tabs,
      activeTabId,
      activeTabByWorkspace,
      drafts: withoutDrafts(state.drafts, doomedIds),
      reading,
      expanded: pruneExpandedPaths(state.expanded, state.workspaces, path),
      compareSelection: pruneCompareSelection(state.compareSelection, [path]),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: { kind: "trashed", name, path },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  // Deletion closed the tab, so its draft must leave the recovery payload now.
  schedulePersist(DRAFT_FLUSH_DELAY);
}

/** Suffix candidates tried for a conflicting copy name before giving up. */
const COPY_NAME_ATTEMPTS = 50;

/**
 * Name of the n-th copy of `name`: "README.md" → "README copy.md", then
 * "README copy 2.md"; "docs" → "docs copy", "docs copy 2". The extension stays
 * at the end so a copied file keeps its type icon and opens in the same viewer.
 * The suffix comes from i18n (en "copy", zh "副本").
 */
function copyNameFor(name: string, index: number, suffix: string): string {
  const dot = name.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < name.length - 1;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : "";
  const label = index === 0 ? stem + " " + suffix : stem + " " + suffix + " " + (index + 1);
  return label + extension;
}

/** Native file-op failure text in the UI language (mirrors the dialog mapping). */
function localizeFileOpError(language: Language, error: unknown): string {
  const message = errorMessage(error);
  if (message.includes("已存在")) return translate(language, "file.exists");
  if (message.includes(".git")) return translate(language, "file.reserved");
  if (message.includes("根目录")) return translate(language, "file.rootProtected");
  if (message.includes("outside")) return translate(language, "file.outsideScope");
  if (message.includes("自身")) return translate(language, "file.copyIntoSelf");
  if (message.includes("目标文件夹不存在")) return translate(language, "file.notFolder");
  return message;
}

/** Label for a copy/cut toast: the single entry's name, or a count. */
export function clipboardLabel(language: Language, items: ClipboardItem[]): string {
  if (items.length === 1) return items[0].name;
  return translate(language, "file.itemCount", { count: items.length });
}

/**
 * Copy one entry into `targetDir`, trying the original name first and then
 * "name copy", "name copy 2"… The backend stays the source of truth for name
 * conflicts (it also refuses roots, `.git` and self-descendants), so a "已存在"
 * error simply advances to the next candidate instead of guessing from a
 * possibly filtered directory listing.
 */
async function copyWithUniqueName(
  item: ClipboardItem,
  targetDir: string,
  suffix: string,
): Promise<FileNode> {
  return withUniqueName(item.name, suffix, (name) => api.copyPath(item.path, targetDir, name));
}

/**
 * Run `write` with the original name (null), then "name copy", "name copy 2"…
 * while the backend answers "已存在". Shared by in-app copies and imports from
 * the system pasteboard / Finder drops, so neither ever overwrites.
 */
async function withUniqueName(
  baseName: string,
  suffix: string,
  write: (name: string | null) => Promise<FileNode>,
): Promise<FileNode> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= COPY_NAME_ATTEMPTS; attempt += 1) {
    const name = attempt === 0 ? null : copyNameFor(baseName, attempt - 1, suffix);
    try {
      return await write(name);
    } catch (error) {
      lastError = error;
      if (!errorMessage(error).includes("已存在")) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("COPY_NAME_CONFLICT");
}

/** Refresh git + persistence after a clipboard write touched `workspaceId`. */
async function refreshAfterClipboardOp(get: StoreGet, workspaceId: string): Promise<void> {
  const workspace = get().workspaces.find((item) => item.id === workspaceId);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
}

/** Failure toast for a clipboard action; the UI never has to catch. */
function clipErrorNotice(language: Language, path: string, error: unknown): Partial<AppState> {
  return {
    fileOpNotice: {
      kind: "error",
      name: "",
      path,
      message: localizeFileOpError(language, error),
    },
  };
}

/**
 * System pasteboard snapshot, or the reason it could not be read. Windows can
 * genuinely refuse (another app holds the clipboard open, the desktop is
 * locked); callers fall back to Lume's own clipboard and may report the error.
 */
async function readSystemClipboard(): Promise<{ board: OsClipboard | null; error: string | null }> {
  try {
    return { board: await api.osClipboardRead(), error: null };
  } catch (error) {
    return { board: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Copy external entries (Finder Copy or a Finder drop) into `targetDir`.
 * Always a copy: the backend only accepts sources that are on the pasteboard
 * or in the last drop, never overwrites, and the conflict flow below names
 * clashes "name copy", "name copy 2"…. `image` saves the pasteboard image.
 */
export async function importExternalEntries(
  get: StoreGet,
  set: StoreSet,
  targetDir: string,
  sources: { files: Pick<OsClipboardFile, "path" | "name">[]; image?: boolean },
  options?: FileOpOptions,
): Promise<FileNode | null> {
  const before = get();
  const language = before.settings.language;
  let target: { workspace: Workspace; rootPath: string };
  try {
    target = fileOpTarget(before, targetDir, options?.workspaceId);
  } catch (error) {
    set(clipErrorNotice(language, targetDir, error));
    return null;
  }
  try {
    const suffix = translate(language, "file.copySuffix");
    const nodes: FileNode[] = [];
    for (const file of sources.files) {
      nodes.push(
        await withUniqueName(file.name, suffix, (name) =>
          api.osClipboardCopyFile(file.path, targetDir, name),
        ),
      );
    }
    if (sources.files.length === 0 && sources.image) {
      const imageName = pastedImageName(translate(language, "file.pastedImageName"), new Date());
      nodes.push(
        await withUniqueName(imageName, suffix, (name) =>
          api.osClipboardSaveImage(targetDir, name ?? imageName),
        ),
      );
    }
    const first = nodes[0] ?? null;
    const label =
      nodes.length > 1 ? translate(language, "file.itemCount", { count: nodes.length }) : first?.name ?? "";
    set((state) => {
      const workspace =
        state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
      return {
        expanded: expandPathIn(state.expanded, workspace, targetDir),
        ...bumpWorkspaceRevision(state, workspace.id),
        fileOpNotice: first ? { kind: "pasted", name: label, path: first.path } : null,
      };
    });
    if (first) requestExplorerFocus(first.path);
    await refreshAfterClipboardOp(get, target.workspace.id);
    return first;
  } catch (error) {
    set((state) => ({
      ...bumpWorkspaceRevision(state, target.workspace.id),
      ...clipErrorNotice(get().settings.language, targetDir, error),
    }));
    return null;
  }
}

/** Paste the clipboard into a folder; see `pasteClipboard` on the store. */
export async function pasteClipboardInto(
  get: StoreGet,
  set: StoreSet,
  targetDir: string,
  options?: FileOpOptions,
): Promise<FileNode | null> {
  const { board: system, error: systemError } = await readSystemClipboard();
  const before = get();
  const clipboard = before.clipboard;
  const source = choosePasteSource(clipboard, system);
  if (source === "system" && system) {
    return importExternalEntries(get, set, targetDir, system, options);
  }
  if (!clipboard || clipboard.items.length === 0) {
    // Nothing to paste. On Windows the reason may be a system clipboard that
    // could not be read; say so instead of doing nothing. macOS keeps its
    // silent no-op (its pasteboard read does not fail in practice).
    if (systemError && !isMac) set({ workspaceError: systemError });
    return null;
  }
  const language = before.settings.language;

  let target: { workspace: Workspace; rootPath: string };
  try {
    target = fileOpTarget(before, targetDir, options?.workspaceId);
  } catch (error) {
    set(clipErrorNotice(language, targetDir, error));
    return null;
  }

  try {
    if (clipboard.mode === "copy") {
      const suffix = translate(language, "file.copySuffix");
      const nodes: FileNode[] = [];
      for (const item of clipboard.items) {
        nodes.push(await copyWithUniqueName(item, targetDir, suffix));
      }
      const first = nodes[0] ?? null;
      set((state) => {
        const workspace =
          state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
        return {
          expanded: expandPathIn(state.expanded, workspace, targetDir),
          ...bumpWorkspaceRevision(state, workspace.id),
          fileOpNotice: first ? { kind: "pasted", name: first.name, path: first.path } : null,
        };
      });
      if (first) requestExplorerFocus(first.path);
      await refreshAfterClipboardOp(get, target.workspace.id);
      return first;
    }

    // Cut: move through the existing rename path so open tabs, drafts and
    // reading positions follow the entry. Cross-workspace cuts are refused:
    // the moved tab's relative path would no longer belong to its workspace.
    if (clipboard.items.some((item) => item.workspaceId !== target.workspace.id)) {
      throw new Error(translate(language, "file.cutCrossWorkspace"));
    }
    let created: FileNode | null = null;
    for (const item of clipboard.items) {
      const node = await get().renamePath(
        item.path,
        joinChildPath(targetDir, item.name),
        { workspaceId: target.workspace.id },
      );
      created ??= node;
    }
    set({ clipboard: null });
    if (created) requestExplorerFocus(created.path);
    return created;
  } catch (error) {
    set(clipErrorNotice(get().settings.language, targetDir, error));
    return null;
  }
}

/** Copy an entry beside itself under a generated "copy" name. */
export async function duplicateClipboardItem(
  get: StoreGet,
  set: StoreSet,
  item: ClipboardItem,
  options?: FileOpOptions,
): Promise<FileNode | null> {
  const before = get();
  const parent = dirName(item.path);
  try {
    const suffix = translate(before.settings.language, "file.copySuffix");
    const node = await copyWithUniqueName(item, parent, suffix);
    const target = fileOpTarget(before, parent, options?.workspaceId ?? item.workspaceId);
    set((state) => {
      const workspace =
        state.workspaces.find((entry) => entry.id === target.workspace.id) ?? target.workspace;
      return {
        expanded: expandPathIn(state.expanded, workspace, parent),
        ...bumpWorkspaceRevision(state, workspace.id),
        fileOpNotice: { kind: "duplicated", name: node.name, path: node.path },
      };
    });
    requestExplorerFocus(node.path);
    await refreshAfterClipboardOp(get, target.workspace.id);
    return node;
  } catch (error) {
    set(clipErrorNotice(get().settings.language, item.path, error));
    return null;
  }
}
