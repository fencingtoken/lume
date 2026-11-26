import { Facet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { registerNativeDropTarget, type DropPoint } from "@/features/explorer/nativeDrop";
import { pastedImageFile } from "./convert";
import { api } from "@/lib/ipc";
import { canInsert, insertFilePaths, insertFromPasteboard, insertPastedImage, type ImageInputContext } from "./flows";
import { assetTracking } from "./tracking";
import "./images.css";

const contextFacet = Facet.define<ImageInputContext, ImageInputContext | null>({
  combine: (values) => values[0] ?? null,
});

function contextOf(view: EditorView): ImageInputContext | null {
  return view.state.facet(contextFacet);
}

class DropCaret extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const caret = document.createElement("span");
    caret.className = "md-asset-drop-caret";
    caret.setAttribute("aria-hidden", "true");
    return caret;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const setDropCaret = StateEffect.define<number | null>();

const dropCaretField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(setDropCaret)) continue;
      next =
        effect.value === null
          ? Decoration.none
          : Decoration.set([Decoration.widget({ widget: new DropCaret(), side: 1 }).range(effect.value)]);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

let hovered: EditorView | null = null;

function clearHover(): void {
  const view = hovered;
  hovered = null;
  if (!view) return;
  view.dom.classList.remove("md-asset-dropping");
  if (view.dom.isConnected) view.dispatch({ effects: setDropCaret.of(null) });
}

function viewAt(target: HTMLElement): EditorView | null {
  const view = EditorView.findFromDOM(target);
  const ctx = view ? contextOf(view) : null;
  return view && ctx && canInsert(view, ctx) ? view : null;
}

function positionAt(view: EditorView, point: DropPoint): number {
  return view.posAtCoords(point, false) ?? view.state.selection.main.head;
}

// Finder drops arrive through the app's single native drop router
// (useFolderDrop): it hit-tests [data-lume-drop] and hands "md-editor" drops
// here, so the explorer's workspace-open and tree-copy handlers stay out.
registerNativeDropTarget("md-editor", {
  over(point, target) {
    const view = viewAt(target);
    if (hovered && hovered !== view) clearHover();
    if (!view) return;
    hovered = view;
    view.dom.classList.add("md-asset-dropping");
    view.dispatch({ effects: setDropCaret.of(positionAt(view, point)) });
  },
  leave: clearHover,
  drop(paths, point, target) {
    const view = viewAt(target);
    if (!view) return;
    const ctx = contextOf(view);
    if (!ctx) return;
    const pos = positionAt(view, point);
    clearHover();
    void insertFilePaths(view, ctx, paths, pos);
  },
});

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Whether the system pasteboard declared file URLs when Lume last looked
 * (window focus, i.e. right after a Finder ⌘C). It only decides whether a
 * paste asks the pasteboard; that answer is re-read at paste time, so a stale
 * hint (or file URLs of folders) costs one IPC round trip and the text is
 * still pasted.
 *
 * The hint is a peek: changeCount and type list, never the pasteboard data.
 * Reading the data on focus stalled the main thread (and WKWebView painting)
 * when another app had just copied a lot of text or provides its data lazily.
 */
let pasteboardHasFiles = false;
let pasteboardChange: number | null = null;
let peeking = false;
let hintInstalled = false;

function refreshPasteboardHint(): void {
  if (peeking) return;
  peeking = true;
  void api
    .osClipboardPeek()
    .then((peek) => {
      if (peek.changeCount !== null && peek.changeCount === pasteboardChange) return;
      pasteboardChange = peek.changeCount;
      pasteboardHasFiles = peek.files;
    })
    .catch(() => {
      pasteboardChange = null;
      pasteboardHasFiles = false;
    })
    .finally(() => {
      peeking = false;
    });
}

function installPasteboardHint(): void {
  if (hintInstalled || typeof window === "undefined") return;
  hintInstalled = true;
  window.addEventListener("focus", refreshPasteboardHint);
  refreshPasteboardHint();
}

/** A paste that may be Finder files: WebKit lists them as Files / file:// URLs. */
function mayCarryFiles(data: DataTransfer): boolean {
  const types = Array.from(data.types ?? []);
  if (types.includes("Files")) return true;
  if (types.includes("text/uri-list") && /^file:/im.test(data.getData("text/uri-list"))) return true;
  return pasteboardHasFiles;
}

/**
 * Image and file input for the Markdown editor: Cmd+V of image data (TIFF and
 * other formats are saved as PNG), Finder drops (images copied into assets/
 * when outside the workspaces, other files linked, copied only after a
 * confirm), each with an Undo toast. Pass enabled: false while text editing is
 * off; the extension is then empty and the editor is not a drop target.
 */
export function imageInput(ctx: ImageInputContext): Extension {
  if (!ctx.enabled || !ctx.filePath) return [];
  installPasteboardHint();
  return [
    contextFacet.of(ctx),
    assetTracking,
    dropCaretField,
    EditorView.editorAttributes.of({ "data-lume-drop": "md-editor" }),
    EditorView.domEventHandlers({
      paste(event, view) {
        const data = event.clipboardData;
        if (!data || !canInsert(view, ctx)) return false;
        if (mayCarryFiles(data)) {
          // Finder ⌘C: the pasteboard has file URLs and the event only the
          // name as text. Ask the pasteboard; text-only pastes stay text.
          const captured = { text: data.getData("text/plain"), image: pastedImageFile(data, true) };
          event.preventDefault();
          void insertFromPasteboard(view, ctx, captured);
          return true;
        }
        const file = pastedImageFile(data);
        if (!file) return false;
        event.preventDefault();
        void insertPastedImage(view, ctx, file);
        return true;
      },
      // File drags belong to the native drop router (which also serves the
      // browser build); skipping CodeMirror's default keeps it from pasting
      // the file's text content. The event still bubbles to the router.
      dragover(event) {
        return hasFiles(event);
      },
      drop(event) {
        return hasFiles(event);
      },
    }),
  ];
}
