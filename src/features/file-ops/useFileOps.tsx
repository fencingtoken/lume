import { useCallback, useEffect, useMemo, useState } from "react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { baseName, dirName, relativePath } from "@/lib/path";
import { rootPathForFile, rootsOf, useAppStore } from "@/store/appStore";
import { ConfirmDialog } from "./ConfirmDialog";
import { PromptDialog } from "./PromptDialog";
import { destinationParts, localizedError, validateDestination, validateName } from "./validate";
import { requestExplorerFocus } from "@/lib/explorerFocus";

export interface FileOpTarget {
  path: string;
  relPath: string;
  name: string;
  kind: "file" | "dir";
}

export interface FileOpParent {
  path: string;
  relPath: string;
}

interface PromptState {
  mode: "create" | "rename" | "move";
  kind: "file" | "dir";
  /** Absolute folder the new entry (or a move destination) goes into. */
  parentPath: string;
  parentRel: string;
  target?: FileOpTarget;
}

function isSameOrInside(path: string, base: string): boolean {
  return path === base || path.startsWith(base + "/");
}

interface UseFileOpsOptions {
  /** Null while no workspace is open; every action becomes a no-op. */
  workspace: Workspace | null;
  /** Open a newly created file in a normal (not preview) tab. */
  openCreatedFile: (path: string) => void;
}

/**
 * Explorer file operations: dialogs plus the store calls they submit.
 *
 * Kept outside the tree so a multi-root workspace shares one dialog layer while
 * every tree only forwards the row it was invoked on.
 */
export function useFileOps({ workspace, openCreatedFile }: UseFileOpsOptions) {
  const t = useT();
  const { createFile, createFolder, renamePath, movePath, deletePath } = useAppStore.getState();
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [confirm, setConfirm] = useState<{ target: FileOpTarget } | null>(null);

  // A dialog holds paths of the workspace it was opened for. A switch while
  // it is up (a menu command, a dropped folder) must not submit those paths
  // against the next workspace or bring the dialog back on return.
  const workspaceId = workspace?.id ?? null;
  useEffect(() => {
    setPrompt(null);
    setConfirm(null);
  }, [workspaceId]);

  const rootFor = useCallback(
    (path: string) => (workspace ? rootPathForFile(workspace, path) : ""),
    [workspace],
  );

  const rootNameFor = useCallback(
    (rootPath: string) =>
      (workspace ? rootsOf(workspace).find((root) => root.path === rootPath)?.name : undefined) ??
      baseName(rootPath),
    [workspace],
  );

  const createAt = useCallback(
    (parent: FileOpParent | null, kind: "file" | "dir") => {
      if (!workspace) return;
      const firstAvailable = rootsOf(workspace).find((root) => root.available !== false);
      const basePath = firstAvailable?.path ?? workspace.path;
      const parentPath = parent?.path ?? basePath;
      setPrompt({
        mode: "create",
        kind,
        parentPath,
        parentRel: parent?.relPath ?? "",
      });
    },
    [workspace],
  );

  const rename = useCallback(
    (target: FileOpTarget) => {
      setPrompt({
        mode: "rename",
        kind: target.kind,
        parentPath: dirName(target.path),
        parentRel: target.relPath,
        target,
      });
    },
    [],
  );

  const move = useCallback((target: FileOpTarget) => {
    const parent = dirName(target.path);
    setPrompt({
      mode: "move",
      kind: target.kind,
      parentPath: parent,
      parentRel: "",
      target,
    });
  }, []);

  const remove = useCallback((target: FileOpTarget) => {
    setConfirm({ target });
  }, []);

  const closePrompt = useCallback(() => setPrompt(null), []);
  const closeConfirm = useCallback(() => setConfirm(null), []);

  const dirtyCount = useMemo(() => {
    if (!confirm) return 0;
    return useAppStore
      .getState()
      .tabs.filter(
        (tab) =>
          tab.target.kind === "file" &&
          isSameOrInside(tab.target.path, confirm.target.path) &&
          Boolean(tab.dirty),
      ).length;
  }, [confirm]);

  const submitCreate = async (value: string) => {
    if (!workspace || !prompt || prompt.mode !== "create") return;
    const name = value.trim();
    try {
      const node =
        prompt.kind === "file"
          ? await createFile(prompt.parentPath, name, { workspaceId: workspace.id })
          : await createFolder(prompt.parentPath, name, { workspaceId: workspace.id });
      requestExplorerFocus(node.path);
      if (prompt.kind === "file") openCreatedFile(node.path);
    } catch (error) {
      throw new Error(localizedError(t, error));
    }
  };

  const submitRename = async (value: string) => {
    if (!workspace || !prompt || prompt.mode !== "rename" || !prompt.target) return;
    const name = value.trim();
    if (name === prompt.target.name) return;
    const newPath = dirName(prompt.target.path) + "/" + name;
    try {
      const node = await renamePath(prompt.target.path, newPath, { workspaceId: workspace.id });
      requestExplorerFocus(node.path);
    } catch (error) {
      throw new Error(localizedError(t, error));
    }
  };

  const submitMove = async (value: string) => {
    if (!workspace || !prompt || prompt.mode !== "move" || !prompt.target) return;
    const rootPath = rootFor(prompt.target.path);
    const parts = destinationParts(value);
    const destination = parts.length > 0 ? rootPath + "/" + parts.join("/") : rootPath;
    // Like an unchanged rename: the entry already lives there, so there is
    // nothing to move (and no "renamed" notice for a no-op).
    if (destination === dirName(prompt.target.path)) return;
    if (
      prompt.target.kind === "dir" &&
      (destination === prompt.target.path || destination.startsWith(prompt.target.path + "/"))
    ) {
      throw new Error(t("file.moveIntoSelf"));
    }
    try {
      const node = await movePath(prompt.target.path, destination, { workspaceId: workspace.id });
      requestExplorerFocus(node.path);
    } catch (error) {
      throw new Error(localizedError(t, error));
    }
  };

  const submitDelete = async () => {
    if (!workspace || !confirm) return;
    try {
      await deletePath(confirm.target.path, { workspaceId: workspace.id });
    } catch (error) {
      throw new Error(localizedError(t, error));
    }
  };

  const dialogs = (
    <>
      <PromptDialog
        open={prompt?.mode === "create"}
        title={prompt?.kind === "dir" ? t("file.newFolder") : t("file.newFile")}
        description={
          prompt
            ? prompt.parentRel
              ? t("file.inFolder", { path: prompt.parentRel })
              : t("file.inRootFolder", { name: rootNameFor(rootFor(prompt.parentPath)) })
            : undefined
        }
        label={t("file.nameLabel")}
        placeholder={prompt?.kind === "dir" ? t("file.folderPlaceholder") : t("file.namePlaceholder")}
        initialValue=""
        confirmLabel={t("file.create")}
        validate={(value) => validateName(t, value)}
        onSubmit={submitCreate}
        onClose={closePrompt}
      />
      <PromptDialog
        open={prompt?.mode === "rename"}
        title={
          prompt?.target ? t("file.renameTitle", { name: prompt.target.name }) : t("file.rename")
        }
        label={t("file.nameLabel")}
        placeholder={t("file.namePlaceholder")}
        initialValue={prompt?.target?.name ?? ""}
        confirmLabel={t("file.renameAction")}
        validate={(value) => validateName(t, value)}
        onSubmit={submitRename}
        onClose={closePrompt}
      />
      <PromptDialog
        open={prompt?.mode === "move"}
        title={prompt?.target ? t("file.moveTitle", { name: prompt.target.name }) : t("file.move")}
        label={t("file.destLabel")}
        placeholder={t("file.destPlaceholder")}
        hint={t("file.destHint", {
          root: rootNameFor(rootFor(prompt?.target?.path ?? workspace?.path ?? "")),
        })}
        initialValue={
          prompt?.target
            ? relativePath(rootFor(prompt.target.path), dirName(prompt.target.path)) || "."
            : ""
        }
        confirmLabel={t("file.moveAction")}
        validate={(value) => validateDestination(t, value)}
        onSubmit={submitMove}
        onClose={closePrompt}
      />
      <ConfirmDialog
        open={confirm !== null}
        title={confirm ? t("file.deleteTitle", { name: confirm.target.name }) : t("file.delete")}
        description={t("file.deleteBody")}
        confirmLabel={t("file.deleteToTrash")}
        danger
        warning={
          dirtyCount > 0 ? t("file.deleteDirty", { count: dirtyCount }) : undefined
        }
        onConfirm={submitDelete}
        onClose={closeConfirm}
      />
    </>
  );

  return { createAt, rename, move, remove, dialogs };
}
