import { useCallback, useMemo, useState } from "react";
import type { Workspace } from "@/types";
import { useT, type TFn } from "@/i18n";
import { baseName, dirName, relativePath } from "@/lib/path";
import { rootPathForFile, rootsOf, useAppStore } from "@/store/appStore";
import { ConfirmDialog } from "./ConfirmDialog";
import { PromptDialog } from "./PromptDialog";
import { requestExplorerFocus } from "../explorer/focus";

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

function localizedError(t: TFn, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "EMPTY_NAME") return t("file.invalidName");
  if (message.includes("已存在")) return t("file.exists");
  if (message.includes(".git")) return t("file.reserved");
  if (message.includes("根目录")) return t("file.rootProtected");
  if (message.includes("outside")) return t("file.outsideScope");
  if (message.includes("自身")) return t("file.moveIntoSelf");
  if (message.includes("目标文件夹不存在")) return t("file.notFolder");
  return message;
}

function validateName(t: TFn, value: string): string | null {
  const name = value.trim();
  if (!name || name === "." || name === ".." || /[\\/]/.test(name) || name.includes("\0")) {
    return t("file.invalidName");
  }
  if (name.length > 255) return t("file.invalidName");
  if (name === ".git") return t("file.reserved");
  return null;
}

function validateDestination(t: TFn, value: string): string | null {
  const raw = value.trim();
  if (raw === "" || raw === "." || raw === "./") return null;
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) return t("file.invalidDest");
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((part) => part === ".." || part === "." || part === ".git")) {
    return t("file.invalidDest");
  }
  return null;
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
    const raw = value.trim();
    const parts =
      raw === "" || raw === "." || raw === "./"
        ? []
        : raw.replace(/\\/g, "/").split("/").filter(Boolean);
    const destination = parts.length > 0 ? rootPath + "/" + parts.join("/") : rootPath;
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
