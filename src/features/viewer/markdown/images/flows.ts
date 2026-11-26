import { EditorView } from "@codemirror/view";
import { translate, type TKey, type TParams } from "@/i18n";
import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";
import type { MdAssetResult } from "@/types";
import { encodePastedImage } from "./convert";
import { isImageName, joinAssetMarkdown, pastedImageName } from "./links";
import { showAssetToast } from "./toast";
import { fillRange, releaseRange, removeInserted, reserveRange, trackedRange } from "./tracking";

/** What the editor knows about the document it edits. */
export interface ImageInputContext {
  /** Absolute path of the Markdown file. */
  filePath: string;
  /** Text editing is on; false makes every entry point a no-op. */
  enabled: boolean;
}

const NEEDS_COPY = "LUME_ASSET_NEEDS_COPY";

function t(key: TKey, params?: TParams): string {
  return translate(useAppStore.getState().settings.language, key, params);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function canInsert(view: EditorView, ctx: ImageInputContext): boolean {
  return ctx.enabled && !!ctx.filePath && !view.state.readOnly;
}

function showError(view: EditorView, error: unknown): void {
  showAssetToast({
    message: t("markdown.images.failed", { message: errorText(error) }),
    closeLabel: t("common.close"),
    anchor: view.dom,
    error: true,
  });
}

async function confirmCopy(names: string[]): Promise<boolean> {
  const folder = "assets/";
  const message =
    names.length === 1
      ? t("markdown.images.copyConfirm", { name: names[0], folder })
      : t("markdown.images.copyConfirmMany", { count: names.length, folder });
  if (isTauri) {
    try {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      return await confirm(message, {
        title: "Lume",
        kind: "info",
        okLabel: t("common.confirm"),
        cancelLabel: t("common.cancel"),
      });
    } catch {
      // Fall through to the browser dialog.
    }
  }
  return typeof window.confirm === "function" ? window.confirm(message) : false;
}

function folderOf(relative: string): string {
  const slash = relative.lastIndexOf("/");
  return slash >= 0 ? relative.slice(0, slash + 1) : "./";
}

/** Viewport Y of the inserted text's end, for placing the toast clear of it. */
function insertedY(view: EditorView, id: number): number | undefined {
  const range = trackedRange(view, id);
  return range ? (view.coordsAtPos(range.to)?.bottom ?? undefined) : undefined;
}

/**
 * Put the links into the reserved range and offer Undo for created files.
 * If the editor went away (or became read-only) meanwhile, the files this
 * insert created are removed again, so nothing is left without a link.
 */
async function finish(view: EditorView, ctx: ImageInputContext, id: number, results: MdAssetResult[], userEvent: string) {
  const created = results.filter((result) => result.created);
  const text = joinAssetMarkdown(results.map((result) => result.relative));
  const alive = view.dom.isConnected && canInsert(view, ctx);
  if (!alive || !text || !fillRange(view, id, text, userEvent)) {
    if (alive) releaseRange(view, id);
    await Promise.allSettled(created.map((result) => api.mdAssetRemove(result.path)));
    return;
  }
  if (created.length === 0) {
    releaseRange(view, id);
    return;
  }
  const message =
    created.length === 1
      ? t("markdown.images.saved", { path: created[0].relative })
      : t("markdown.images.savedMany", { count: created.length, path: folderOf(created[0].relative) });
  showAssetToast({
    message,
    detail: created.map((result) => result.path).join("\n"),
    undoLabel: t("markdown.images.undo"),
    closeLabel: t("common.close"),
    anchor: view.dom,
    avoidY: insertedY(view, id),
    onUndo: () => {
      if (view.dom.isConnected) removeInserted(view, id, text);
      void Promise.allSettled(created.map((result) => api.mdAssetRemove(result.path))).then((outcomes) => {
        const failed = outcomes.find((outcome) => outcome.status === "rejected");
        if (failed && failed.status === "rejected") showError(view, failed.reason);
      });
    },
  });
  keepCursorVisible(view);
}

/** The notice strip shrinks the editor; keep the freshly inserted link in view. */
function keepCursorVisible(view: EditorView): void {
  requestAnimationFrame(() => {
    if (!view.dom.isConnected) return;
    view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: "nearest", yMargin: 24 }) });
  });
}

/** Pasted image data (Cmd+V of a screenshot): saved as assets/image-<time>.png. */
export async function insertPastedImage(view: EditorView, ctx: ImageInputContext, file: Blob): Promise<boolean> {
  if (!canInsert(view, ctx)) return false;
  const { from, to } = view.state.selection.main;
  const id = reserveRange(view, from, to);
  try {
    const encoded = await encodePastedImage(file);
    const name = pastedImageName().replace(/\.png$/, "." + encoded.extension);
    const result = await api.mdAssetWrite(ctx.filePath, name, encoded.bytes);
    await finish(view, ctx, id, [result], "input.paste");
    return true;
  } catch (error) {
    releaseRange(view, id);
    showError(view, error);
    return false;
  }
}

/**
 * Files dropped from Finder or picked in the dialog, inserted at [from, to).
 * Workspace files are linked in place; outside images are copied into
 * assets/, outside non-images only after the user confirms the copy.
 */
export async function insertFilePaths(
  view: EditorView,
  ctx: ImageInputContext,
  paths: readonly string[],
  from: number,
  to: number = from,
  userEvent = "input.drop",
): Promise<boolean> {
  if (!canInsert(view, ctx) || paths.length === 0) return false;
  const id = reserveRange(view, from, to);
  const results: (MdAssetResult | null)[] = paths.map(() => null);
  const pending: number[] = [];
  try {
    for (const [index, path] of paths.entries()) {
      try {
        results[index] = await api.mdAssetImport(ctx.filePath, path, isImageName(path));
      } catch (error) {
        if (errorText(error) !== NEEDS_COPY) throw error;
        pending.push(index);
      }
    }
    if (pending.length > 0) {
      const names = pending.map((index) => paths[index].split("/").pop() ?? paths[index]);
      if (await confirmCopy(names)) {
        for (const index of pending) results[index] = await api.mdAssetImport(ctx.filePath, paths[index], true);
      }
    }
  } catch (error) {
    releaseRange(view, id);
    const created = results.filter((result): result is MdAssetResult => !!result?.created);
    await Promise.allSettled(created.map((result) => api.mdAssetRemove(result.path)));
    showError(view, error);
    return false;
  }
  const done = results.filter((result): result is MdAssetResult => result !== null);
  await finish(view, ctx, id, done, userEvent);
  return done.length > 0;
}

/** What a paste event carried, captured synchronously (DataTransfer dies after the event). */
export interface CapturedPaste {
  text: string;
  /** Image data on the clipboard (a screenshot), if any. */
  image: File | null;
}

/**
 * A paste that may carry Finder files (⌘C on a file). Asks the system
 * pasteboard: its file entries are inserted like a drop (images copied into
 * assets/, other files after a confirm). Without files, the clipboard's image
 * data is pasted as an image, and otherwise the text is pasted unchanged.
 */
export async function insertFromPasteboard(view: EditorView, ctx: ImageInputContext, captured: CapturedPaste): Promise<boolean> {
  if (!canInsert(view, ctx)) return false;
  const { from, to } = view.state.selection.main;
  const id = reserveRange(view, from, to);
  let files: string[] = [];
  try {
    const board = await api.osClipboardRead();
    files = board.files.filter((file) => file.kind === "file").map((file) => file.path);
  } catch {
    // No system pasteboard: fall back to what the event carried.
  }
  const range = trackedRange(view, id);
  releaseRange(view, id);
  if (!range || !view.dom.isConnected) return false;
  if (files.length > 0) return insertFilePaths(view, ctx, files, range.from, range.to, "input.paste");
  // Text wins over image data, as in a plain paste (Word puts a picture of
  // the text next to it); a screenshot has no text.
  if (!captured.text.trim() && captured.image) {
    view.dispatch({ selection: { anchor: range.from, head: range.to } });
    return insertPastedImage(view, ctx, captured.image);
  }
  if (!captured.text) return false;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: captured.text },
    selection: { anchor: range.from + captured.text.length },
    userEvent: "input.paste",
    scrollIntoView: true,
  });
  return true;
}

/** Toolbar image button: native picker, then the same rules as a drop. */
export async function insertImageFromPicker(view: EditorView, ctx: ImageInputContext): Promise<boolean> {
  if (!canInsert(view, ctx)) return false;
  let path: string | null;
  try {
    path = await api.mdAssetPick(ctx.filePath, t("markdown.images.pickTitle"), true);
  } catch (error) {
    showError(view, error);
    return false;
  }
  if (!path) return false;
  const { from, to } = view.state.selection.main;
  return insertFilePaths(view, ctx, [path], from, to, "input");
}
