import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from "react";
import { EditorView, closeHoverTooltips } from "@codemirror/view";
import type { ViewerProps } from "@/types";
import type { TFn } from "@/i18n";
import { copyText } from "@/lib/ipc";
import { rootsOf, useAppStore } from "@/store/appStore";
import { readClipboard } from "../contextMenu";
import { symbolRangeAt } from "../editor";

interface CodeContextMenuOptions {
  path: string;
  workspace: ViewerProps["workspace"];
  viewRef: MutableRefObject<EditorView | null>;
  tRef: MutableRefObject<TFn>;
  setToast: (message: string | null) => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  /** Identifier under the pointer (or cursor), for Find All References. */
  reference: string | null;
  /** Document position the menu was opened for. */
  pos: number | null;
}

/**
 * The editor's context menu (it replaces the WebView's native menu), its
 * clipboard actions, and Find All References.
 */
export function useCodeContextMenu({ path, workspace, viewRef, tRef, setToast }: CodeContextMenuOptions) {
  /** Identifier for Find All References at `pos` (the cursor by default). */
  const referenceNameAt = useCallback((pos?: number): string | null => {
    const view = viewRef.current;
    if (!view) return null;
    const range = symbolRangeAt(view.state, pos ?? view.state.selection.main.head);
    if (!range || range.importPath) return null;
    return view.state.sliceDoc(range.from, range.to);
  }, [viewRef]);

  // VS Code's Find All References, approximated by a case-sensitive whole-word
  // search over files with the same extension.
  const findReferences = useCallback(
    (name: string) => {
      const extension = /\.([^./]+)$/.exec(path)?.[1] ?? "";
      useAppStore.getState().requestSearch({
        query: name,
        caseSensitive: true,
        wholeWord: true,
        regex: false,
        include: extension ? "*." + extension : "",
      });
    },
    [path],
  );
  const canSearchWorkspace = rootsOf(workspace).length > 0;
  /**
   * Semantic references (a language provider's list) for a position; false
   * hands the request to the text search. The viewer installs it.
   */
  const semanticReferencesRef = useRef<(pos: number, point?: { x: number; y: number }) => boolean>(
    () => false,
  );

  const findReferencesAtCursor = useCallback((): boolean => {
    if (!canSearchWorkspace) return false;
    const view = viewRef.current;
    if (view && semanticReferencesRef.current(view.state.selection.main.head)) return true;
    const name = referenceNameAt();
    if (!name) return false;
    findReferences(name);
    return true;
  }, [canSearchWorkspace, findReferences, referenceNameAt, viewRef]);
  const findReferencesRef = useRef(findReferencesAtCursor);
  findReferencesRef.current = findReferencesAtCursor;

  // Lume context menu: replaces the WebView's native menu inside the editor.
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const contextMenuOpenRef = useRef(false);
  contextMenuOpenRef.current = menu !== null;

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      viewRef.current?.dispatch({ effects: closeHoverTooltips });
      const pos = viewRef.current?.posAtCoords({ x: event.clientX, y: event.clientY }) ?? null;
      setMenu({
        x: event.clientX,
        y: event.clientY,
        reference: pos == null ? null : referenceNameAt(pos),
        pos,
      });
    },
    [referenceNameAt, viewRef],
  );

  const handleMenuKey = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const pos = viewRef.current?.state.selection.main.head ?? null;
      setMenu({ x: rect.left + 28, y: rect.top + 28, reference: referenceNameAt(), pos });
    },
    [referenceNameAt, viewRef],
  );

  /** Find All References from the context menu: semantic first, then text. */
  const findReferencesFromMenu = useCallback(
    (target: ContextMenuState) => {
      if (target.pos != null && semanticReferencesRef.current(target.pos, { x: target.x, y: target.y })) return;
      if (target.reference) findReferences(target.reference);
    },
    [findReferences],
  );

  const getSelectionText = useCallback(() => {
    const view = viewRef.current;
    if (!view) return "";
    const { from, to } = view.state.selection.main;
    return from === to ? "" : view.state.sliceDoc(from, to);
  }, [viewRef]);

  const copySelection = useCallback(() => {
    const text = getSelectionText();
    if (!text) return;
    void copyText(text).then((ok) => setToast(tRef.current(ok ? "common.copied" : "common.copyFailed")));
  }, [getSelectionText, setToast, tRef]);

  const cutSelection = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    const text = view.state.sliceDoc(from, to);
    // Cut only removes the text once it is safely on the clipboard.
    void copyText(text).then((ok) => {
      if (!ok) {
        setToast(tRef.current("common.copyFailed"));
        return;
      }
      view.dispatch({ changes: { from, to, insert: "" } });
      view.focus();
    });
  }, [setToast, tRef, viewRef]);

  const pasteClipboard = useCallback(async () => {
    const view = viewRef.current;
    if (!view) return;
    try {
      const text = await readClipboard();
      view.dispatch(view.state.replaceSelection(text));
      view.focus();
    } catch {
      setToast(tRef.current("viewer.clipboardDenied"));
    }
  }, [setToast, tRef, viewRef]);

  const selectAllText = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  }, [viewRef]);

  return {
    menu,
    setMenu,
    contextMenuOpenRef,
    canSearchWorkspace,
    findReferences,
    findReferencesRef,
    findReferencesFromMenu,
    semanticReferencesRef,
    handleContextMenu,
    handleMenuKey,
    getSelectionText,
    copySelection,
    cutSelection,
    pasteClipboard,
    selectAllText,
  };
}
