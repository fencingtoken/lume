import { useEffect, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { FolderInput, TriangleAlert } from "lucide-react";
import { api } from "@/lib/ipc";
import { baseName } from "@/lib/path";
import { isTauri } from "@/lib/platform";
import { translate, useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { dropOverlayTitle, planDrop, type DroppedEntry } from "@/store/dropRouting";
import { LineIcon } from "@/ui/icon";
import { nativeDragLeave, nativeDragOver, nativeDrop, toCssPoint, type DropPoint } from "./nativeDrop";
import { installTreeDrop } from "./treeDrop";

/**
 * Finder drags: one native listener for the whole window. A drop on a
 * registered target (explorer tree, Markdown editor; see nativeDrop.ts) goes
 * to that target, which draws its own highlight. Anywhere else is the preview
 * area: its overlay (covering only the preview pane) names what will happen,
 * and the drop follows `planDrop` (add / switch to / reveal folders, open
 * files, outside files as read-only tabs).
 */

interface DropRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface DropState {
  active: boolean;
  /** Overlay title for the current drag, computed on enter. */
  title: string | null;
  error: string | null;
  /** Preview pane bounds; null covers the window (no pane, e.g. first launch). */
  rect: DropRect | null;
}

type Subscriber = (state: DropState) => void;

let installed = false;
let state: DropState = { active: false, title: null, error: null, rect: null };
let errorTimer: number | null = null;
/** Bumped per drag so a late description cannot retitle a newer drag. */
let dragSerial = 0;
const subscribers = new Set<Subscriber>();

function publish(patch: Partial<DropState>): void {
  state = { ...state, ...patch };
  for (const subscriber of subscribers) subscriber(state);
}

function language() {
  return useAppStore.getState().settings.language;
}

function previewRect(): DropRect | null {
  const pane = typeof document !== "undefined" ? document.querySelector<HTMLElement>(".app-main") : null;
  const box = pane?.getBoundingClientRect();
  return box && box.width > 0 && box.height > 0
    ? { top: box.top, left: box.left, width: box.width, height: box.height }
    : null;
}

function showDropError(message: string): void {
  publish({ active: false, error: message });
  if (errorTimer !== null) window.clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => {
    errorTimer = null;
    publish({ error: null });
  }, 4200);
}

async function describe(paths: string[]): Promise<DroppedEntry[]> {
  if (!paths.length) return [];
  try {
    return await api.dropDescribe(paths);
  } catch {
    return [];
  }
}

/** Compute the overlay title from the dragged paths as soon as the drag enters. */
function beginDrag(paths: string[]): void {
  const serial = ++dragSerial;
  publish({ title: null, error: null });
  void describe(paths).then((entries) => {
    if (serial !== dragSerial || entries.length === 0) return;
    const store = useAppStore.getState();
    const active = store.welcomeOpen ? null : store.activeWorkspaceId;
    const plans = entries.map((entry) => planDrop(entry, store.workspaces, active));
    const { key, params } = dropOverlayTitle(plans);
    publish({ title: translate(language(), key, params) });
  });
}

/** Pointer moved: a registered target draws its own highlight, else the preview overlay shows. */
function hover(point: DropPoint): void {
  const onTarget = nativeDragOver(point);
  if (onTarget) {
    if (state.active) publish({ active: false });
  } else if (!state.active) {
    publish({ active: true, rect: previewRect() });
  }
}

function endDrag(): void {
  publish({ active: false });
  nativeDragLeave();
}

/** Drop on the preview area: open every entry; report only paths that cannot be opened. */
async function openDropped(paths: string[]): Promise<void> {
  const entries = await describe(paths);
  const known = new Set(entries.map((entry) => entry.path));
  const missing = paths.filter((path) => !known.has(path));
  if (entries.length) await useAppStore.getState().openDroppedEntries(entries);
  if (missing.length === 1) {
    showDropError(translate(language(), "explorer.drop.failed", { name: baseName(missing[0]) }));
  } else if (missing.length > 1) {
    showDropError(translate(language(), "explorer.drop.failedMany", { count: missing.length }));
  }
}

function handleDrop(paths: string[], point: DropPoint): void {
  dragSerial += 1;
  publish({ active: false });
  // A registered target (explorer tree, Markdown editor) takes the drop.
  if (nativeDrop(paths, point)) return;
  void openDropped(paths);
}
function hasFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return types ? Array.from(types).includes("Files") : false;
}

declare global {
  interface Window {
    /** e2e: Finder paths the next browser-mock drag carries (instead of names). */
    __lumeMockDropPaths?: string[];
  }
}

/**
 * Browser-mock stand-in for Finder paths: e2e can set __lumeMockDropPaths;
 * otherwise folders become /Users/demo/<name>, files /Users/demo/Desktop/<name>.
 */
function demoPaths(event: DragEvent): string[] {
  if (window.__lumeMockDropPaths) return window.__lumeMockDropPaths;
  const items = event.dataTransfer?.items;
  if (!items) return [];
  const paths: string[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    const name = entry?.name ?? item.getAsFile()?.name;
    if (!name) continue;
    paths.push(entry?.isDirectory ? "/Users/demo/" + name : "/Users/demo/Desktop/" + name);
  }
  return paths;
}

function installBrowser(): void {
  let depth = 0;
  const pointOf = (event: DragEvent) => ({ x: event.clientX, y: event.clientY });

  window.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (depth === 0) beginDrag(demoPaths(event));
    depth += 1;
    hover(pointOf(event));
  });
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    hover(pointOf(event));
  });
  window.addEventListener("dragleave", (event) => {
    if (!hasFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) endDrag();
  });
  window.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth = 0;
    handleDrop(demoPaths(event), pointOf(event));
  });
}

async function installTauri(): Promise<void> {
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    let scaleFactor = window.devicePixelRatio || 1;
    const refreshScale = () =>
      void getCurrentWindow()
        .scaleFactor()
        .then((value) => {
          scaleFactor = value;
        })
        .catch(() => undefined);
    refreshScale();
    // A drag without file paths (text or a link dragged inside the window)
    // is not a Finder drop: no overlay, no error.
    let carriesPaths = false;
    await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter") {
        carriesPaths = payload.paths.length > 0;
        refreshScale();
        if (carriesPaths) beginDrag(payload.paths);
      }
      if (payload.type === "leave") {
        carriesPaths = false;
        endDrag();
        return;
      }
      if (payload.type === "drop") {
        const wasCarrying = carriesPaths || payload.paths.length > 0;
        carriesPaths = false;
        if (!wasCarrying) return;
        handleDrop(payload.paths, toCssPoint(payload.position, scaleFactor));
        return;
      }
      if (carriesPaths) hover(toCssPoint(payload.position, scaleFactor));
    });
  } catch {
    // Drag and drop is an enhancement; a failure to subscribe must stay silent.
  }
}

function install(): void {
  if (installed) return;
  installed = true;
  installTreeDrop();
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
  const { active, title, error, rect } = useFolderDrop();
  if (!active && !error) return null;
  const place: CSSProperties | undefined = rect
    ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height, right: "auto", bottom: "auto" }
    : undefined;
  return createPortal(
    active ? (
      <div className="explorer-drop" style={place} aria-hidden="true" data-drop-scope={rect ? "preview" : "window"}>
        <div className="explorer-drop__frame">
          <span className="explorer-drop__icon">
            <LineIcon icon={FolderInput} size={24} />
          </span>
          <div className="explorer-drop__title">{title ?? t("explorer.drop.open")}</div>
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
