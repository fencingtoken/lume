import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FolderInput, TriangleAlert } from "lucide-react";
import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { translate, useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { LineIcon } from "@/ui/icon";

interface DropState {
  active: boolean;
  error: string | null;
}

type Subscriber = (state: DropState) => void;

let installed = false;
let state: DropState = { active: false, error: null };
let errorTimer: number | null = null;
const subscribers = new Set<Subscriber>();

function publish(patch: Partial<DropState>): void {
  state = { ...state, ...patch };
  for (const subscriber of subscribers) subscriber(state);
}

function dropErrorMessage(): string {
  const language = useAppStore.getState().settings.language;
  return translate(language, "explorer.dropError");
}

function showDropError(): void {
  publish({ active: false, error: dropErrorMessage() });
  if (errorTimer !== null) window.clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => {
    errorTimer = null;
    publish({ error: null });
  }, 4200);
}

/** Validate first, then hand the folder to the store (which owns selection + persistence). */
async function openDroppedPaths(paths: string[]): Promise<boolean> {
  if (!paths.length) return false;
  const store = useAppStore.getState();
  for (const path of paths) {
    try {
      await api.workspaceOpen(path);
    } catch {
      continue;
    }
    const workspace = await store.addWorkspace(path);
    if (workspace) return true;
  }
  return false;
}

function hasFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}

function demoPaths(event: DragEvent): string[] {
  const items = event.dataTransfer?.items;
  if (!items) return [];
  const paths: string[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry && entry.isDirectory) paths.push("/Users/demo/" + entry.name);
  }
  return paths;
}

function installBrowser(): void {
  let depth = 0;

  const onDragEnter = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    publish({ active: true, error: null });
  };
  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!state.active) publish({ active: true });
  };
  const onDragLeave = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) publish({ active: false });
  };
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth = 0;
    publish({ active: false });
    const paths = demoPaths(event);
    if (!paths.length) {
      showDropError();
      return;
    }
    void openDroppedPaths(paths).then((opened) => {
      if (!opened) showDropError();
    });
  };

  window.addEventListener("dragenter", onDragEnter);
  window.addEventListener("dragover", onDragOver);
  window.addEventListener("dragleave", onDragLeave);
  window.addEventListener("drop", onDrop);
}

async function installTauri(): Promise<void> {
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter" || payload.type === "over") {
        if (!state.active) publish({ active: true, error: null });
        return;
      }
      if (payload.type === "leave") {
        publish({ active: false });
        return;
      }
      publish({ active: false });
      void openDroppedPaths(payload.paths).then((opened) => {
        if (!opened) showDropError();
      });
    });
  } catch {
    // Drag and drop is an enhancement; a failure to subscribe must stay silent.
  }
}

function install(): void {
  if (installed) return;
  installed = true;
  if (isTauri) {
    void installTauri();
    return;
  }
  installBrowser();
}

export function useFolderDrop(): DropState {
  const [local, setLocal] = useState<DropState>(state);
  useEffect(() => {
    install();
    const subscriber: Subscriber = (next) => setLocal(next);
    subscribers.add(subscriber);
    setLocal(state);
    return () => {
      subscribers.delete(subscriber);
    };
  }, []);
  return local;
}

export function FolderDropOverlay() {
  const t = useT();
  const { active, error } = useFolderDrop();
  if (!active && !error) return null;
  return createPortal(
    active ? (
      <div className="explorer-drop" aria-hidden="true">
        <div className="explorer-drop__frame">
          <span className="explorer-drop__icon">
            <LineIcon icon={FolderInput} size={24} />
          </span>
          <div className="explorer-drop__title">{t("explorer.dropTitle")}</div>
          <div className="explorer-drop__hint">{t("explorer.dropHint")}</div>
        </div>
      </div>
    ) : (
      <div className="explorer-drop-toast" role="status">
        <LineIcon icon={TriangleAlert} size={14} />
        <span>{error}</span>
      </div>
    ),
    document.body,
  );
}
