import { useEffect, useState } from "react";
import { Folder, X } from "lucide-react";
import { useT } from "@/i18n";
import { pickFolder, pickSaveFile } from "@/lib/ipc";
import { baseName, compactHomePath, dirName, normalizeSlashes } from "@/lib/path";
import { nativeDialogTitle } from "@/lib/platform";
import { defaultWorkspaceSavePath, useAppStore, type WorkspaceCreateFolder } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Modal } from "@/ui/Modal";
import { TextField } from "@/ui/TextField";
import "./workspace-create.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

/** The explicit folder → workspace creation flow. */
export function WorkspaceCreateDialog() {
  const t = useT();
  const draft = useAppStore((state) => state.workspaceCreate);
  const close = useAppStore((state) => state.closeWorkspaceCreate);
  const finish = useAppStore((state) => state.finishWorkspaceCreate);
  const [folders, setFolders] = useState<WorkspaceCreateFolder[]>([]);
  const [name, setName] = useState("");
  const [savePath, setSavePath] = useState("");
  const [customPath, setCustomPath] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!draft) return;
    setFolders(draft.folders);
    setName(draft.name);
    setSavePath(draft.savePath);
    setCustomPath(false);
    setBusy(false);
    setError(null);
  }, [draft]);

  const pickFailed = (failure: unknown) =>
    setError(failure instanceof Error ? failure.message : String(failure));

  const addFolder = async () => {
    let picked: string | null;
    try {
      picked = await pickFolder(nativeDialogTitle("添加文件夹到工作区", "Add Folder to Workspace"));
    } catch (failure) {
      pickFailed(failure);
      return;
    }
    if (!picked) return;
    const path = normalizeSlashes(picked);
    if (folders.some((folder) => folder.path === path)) return;
    const folder = { path, name: baseName(path) };
    const next = [...folders, folder];
    setFolders(next);
    if (!customPath) setSavePath(defaultWorkspaceSavePath(next, name));
    setError(null);
  };

  const removeFolder = (path: string) => {
    const next = folders.filter((folder) => folder.path !== path);
    setFolders(next);
    if (!customPath) setSavePath(defaultWorkspaceSavePath(next, name));
  };

  const choosePath = async () => {
    let picked: string | null;
    try {
      picked = await pickSaveFile(nativeDialogTitle("保存工作区文件", "Save Workspace File"), savePath);
    } catch (failure) {
      pickFailed(failure);
      return;
    }
    if (!picked) return;
    setSavePath(picked);
    setCustomPath(true);
    setError(null);
  };

  const create = async () => {
    if (folders.length === 0) {
      setError(t("workspace.createNoFolders"));
      return;
    }
    if (!name.trim()) {
      setError(t("workspace.createInvalidName"));
      return;
    }
    if (!savePath.toLowerCase().endsWith(".code-workspace")) {
      setError(t("workspace.createInvalidPath"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await finish(folders, name, savePath);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={draft !== null}
      onClose={busy ? () => undefined : close}
      title={t("workspace.createTitle")}
      subtitle={t("workspace.createSubtitle")}
      size="md"
      className="workspace-create"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" size="sm" disabled={busy || folders.length === 0} onClick={() => void create()}>
            {busy ? t("workspace.createBusy") : t("workspace.createAction")}
          </Button>
        </>
      }
    >
      <div className="workspace-create__label">{t("workspace.createFolders")}</div>
      <div className="workspace-create__folders">
        {folders.map((folder) => (
          <div className="workspace-create__folder" key={folder.path}>
            <LineIcon icon={Folder} size={14} aria-hidden="true" />
            <span className="workspace-create__folder-name">{folder.name}</span>
            <span className="workspace-create__folder-path" title={folder.path}>
              {compactHomePath(folder.path)}
            </span>
            <IconButton
              size="sm"
              icon={X}
              label={t("workspace.createRemoveFolder")}
              onClick={() => removeFolder(folder.path)}
            />
          </div>
        ))}
        <button type="button" className="workspace-create__add" onClick={() => void addFolder()}>
          <LineIcon icon={ACTION_ICON.chooseFolder} size={14} aria-hidden="true" />
          {t("workspace.createAddFolder")}
        </button>
      </div>
      <label className="workspace-create__field">
        <span className="workspace-create__label">{t("workspace.createName")}</span>
        <TextField
          inputSize="md"
          value={name}
          onChange={(event) => {
            const next = event.target.value;
            setName(next);
            if (!customPath) setSavePath(defaultWorkspaceSavePath(folders, next));
          }}
          placeholder={t("workspace.createNamePlaceholder")}
        />
      </label>
      <div className="workspace-create__field">
        <span className="workspace-create__label">{t("workspace.createSaveTo")}</span>
        <div className="workspace-create__path">
          <span className="workspace-create__path-value" title={savePath}>
            {compactHomePath(savePath || dirName(folders[0]?.path ?? ""))}
          </span>
          <Button variant="soft" size="sm" disabled={busy} onClick={() => void choosePath()}>
            {t("workspace.createChoosePath")}
          </Button>
        </div>
      </div>
      <p className="workspace-create__hint">{t("workspace.createHint")}</p>
      {error ? <p className="workspace-create__error" role="alert">{error}</p> : null}
    </Modal>
  );
}
