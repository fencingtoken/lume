/**
 * Single router for native (Finder) drags. The desktop build gets drops only
 * through Tauri's onDragDropEvent (WKWebView exposes no file paths through
 * HTML5 dataTransfer), so `useFolderDrop` owns the one listener and asks
 * this module which registered target is under the pointer:
 *
 *   element.closest("[data-lume-drop]") -> kind -> registered handler
 *
 * A drop on a registered target goes to its handler; anything else keeps the
 * legacy behaviour (open dropped folders as workspaces). Framework-free so a
 * CodeMirror extension can register a target at module level.
 */

export interface DropPoint {
  /** CSS pixels relative to the viewport (clientX / clientY). */
  x: number;
  y: number;
}

export type NativeDropKind = "md-editor" | "explorer-tree";

export interface NativeDropHandler {
  /** Pointer entered or moved above a target element of this kind. */
  over?(point: DropPoint, target: HTMLElement): void;
  /** Pointer left the target, or the drag ended / was cancelled / dropped. */
  leave?(): void;
  drop(paths: string[], point: DropPoint, target: HTMLElement): void;
}

const handlers = new Map<NativeDropKind, NativeDropHandler>();

/** Register the handler for one drop kind; returns the unregister function. */
export function registerNativeDropTarget(kind: NativeDropKind, handler: NativeDropHandler): () => void {
  handlers.set(kind, handler);
  return () => {
    if (handlers.get(kind) === handler) handlers.delete(kind);
  };
}

interface Hit {
  element: HTMLElement;
  handler: NativeDropHandler;
}

function hitAt(point: DropPoint): Hit | null {
  if (typeof document === "undefined") return null;
  const element = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>("[data-lume-drop]");
  const kind = element?.dataset.lumeDrop as NativeDropKind | undefined;
  const handler = kind ? handlers.get(kind) : undefined;
  return element && handler ? { element, handler } : null;
}

let current: Hit | null = null;

/** Enter / over: route to the hovered target. True when one is under the pointer. */
export function nativeDragOver(point: DropPoint): boolean {
  const hit = hitAt(point);
  if (current && (!hit || hit.element !== current.element || hit.handler !== current.handler)) {
    current.handler.leave?.();
  }
  current = hit;
  hit?.handler.over?.(point, hit.element);
  return hit !== null;
}

/** The drag left the window or was cancelled. */
export function nativeDragLeave(): void {
  const previous = current;
  current = null;
  previous?.handler.leave?.();
}

/** Drop: true when a registered target took the paths. */
export function nativeDrop(paths: string[], point: DropPoint): boolean {
  const hit = hitAt(point);
  if (current && current !== hit) nativeDragLeave();
  if (!hit) return false;
  try {
    hit.handler.drop(paths, point, hit.element);
  } finally {
    current = null;
    hit.handler.leave?.();
  }
  return true;
}

/**
 * Tauri reports drag positions in physical pixels of the webview. CSS pixels
 * divide by the window scale factor and by the interface zoom (native
 * webview zoom, mirrored on <html data-ui-zoom>).
 */
export function toCssPoint(position: { x: number; y: number }, scaleFactor: number): DropPoint {
  const zoomAttr = typeof document !== "undefined" ? document.documentElement.getAttribute("data-ui-zoom") : null;
  const zoom = zoomAttr ? Number(zoomAttr) / 100 : 1;
  const ratio = (scaleFactor > 0 ? scaleFactor : 1) * (zoom > 0 ? zoom : 1);
  return { x: position.x / ratio, y: position.y / ratio };
}
