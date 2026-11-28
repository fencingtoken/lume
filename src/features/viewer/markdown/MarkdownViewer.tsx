import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { MOTION, waitForAnimations } from "@/lib/motion";
import {
  AlertTriangle,
  Check,
  Code,
  Columns2,
  ExternalLink,
  FileText,
  FileWarning,
  Link2,
  ListTree,
  MoveHorizontal,
  RefreshCw,
  Save,
  Search,
  WrapText,
  X,
} from "lucide-react";
import type { DocWidth, FileContent, ViewerProps } from "@/types";
import { api, copyText, openPath, revealPath } from "@/lib/ipc";
import { takePrefetchedFile } from "@/lib/filePrefetch";
import type { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { openFind as openEditorFind } from "@/features/viewer/code/editorKeys";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { useDomFind } from "@/features/viewer/shared/useDomFind";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import { codeFontStack } from "@/features/viewer/code/editor";
import { useDraftPersistence, useFileSave } from "@/features/viewer/code/useFileSave";
import { fileEol, serializeEol } from "@/features/viewer/code/editorHabits";
import { readClipboard, viewerMenuItems } from "@/features/viewer/code/contextMenu";
import { formatTime } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { useLanguage, useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Menu } from "@/ui/Menu";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { renderMarkdown } from "./markdown";
import { attachMermaid } from "./mermaid";
import {
  consumePendingAnchor,
  registerHeadingScroll,
  resetOutline,
  subscribePendingAnchor,
  useOutlineStore,
} from "./outlineStore";
import { matchAnchor } from "./slug";
import { useMarkdownDom } from "./useMarkdownDom";
import { reloadedMode, rememberMarkdown, takeMarkdownPlan, type MarkdownReloadPlan } from "./reloadMemory";
import { isOwnWrite } from "@/features/viewer/code/hooks/useChangeHighlight";
import { markChangedBlocks, whenVisible } from "./changeBlocks";
import "./markdown.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";
import { MarkdownEditor } from "./split/MarkdownEditor";
import { normalizeMode, showsEditor, showsPreview, type MarkdownViewMode } from "./split/modes";
import { headingAtLine, headingLinesFromDom, lineOfHeading } from "./split/headingLines";
import { MarkdownContent } from "./MarkdownContent";
import { cacheEvictions } from "./renderCacheBudget";
import {
  editorTopLine,
  lineForTop,
  previewAnchors,
  revealEditorLine,
  scrollEditorToLine,
  topForLine,
  withBounds,
} from "./split/scrollSync";
import { useScrollSync } from "./split/useScrollSync";
import { useMarkdownSplit } from "./split/useMarkdownSplit";
import { useEditorFeatures } from "./split/useEditorFeatures";
import { useDocumentDark } from "./split/useDocumentDark";
import { MarkdownInsertToolbar } from "./toolbar";
import { insertImageFromPicker } from "./images";

type Mode = MarkdownViewMode;

/** Preview text follows the editor after this pause in typing (ms). */
const PREVIEW_COMMIT_SPLIT = 160;
const PREVIEW_COMMIT_EDIT = 600;

/** Interactive preview elements keep their own click behaviour in Split. */
const LOCATE_SKIP = "a, button, input, select, textarea, summary, label, img, video, audio, [role='button'], [data-copy-code], .md-mermaid__tools";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; file: FileContent };

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

/**
 * The element a fragment points at: a heading (tolerating GitHub-style slugs)
 * or, failing that, any element id such as a footnote.
 */
function findAnchorTarget(container: HTMLElement, anchor: string): HTMLElement | null {
  const headings = Array.from(container.querySelectorAll<HTMLElement>("[data-heading]"));
  const id = matchAnchor(anchor, headings.map((heading) => heading.dataset.heading ?? ""));
  if (id !== null) return headings.find((heading) => heading.dataset.heading === id) ?? null;
  return container.querySelector<HTMLElement>('[id="' + cssEscape(anchor) + '"]');
}

/**
 * Recently rendered documents, one entry per file. Reopening a file whose
 * viewer was unmounted (a replaced preview tab, an evicted cache layer) used
 * to parse and sanitise it again before its first frame, which for a long
 * document is most of the switch. renderMarkdown is a pure function of the
 * text and the context, so an identical text reuses the previous result.
 * Entries hold DOM fragments, so the cache is bounded by element count
 * (renderCacheBudget.ts); the Map's order is least to most recently used.
 */
const renderCache = new Map<string, { source: string; result: ReturnType<typeof renderMarkdown>; size: number }>();

function renderMarkdownCached(source: string, context: Parameters<typeof renderMarkdown>[1]) {
  const key = [context.lang, context.basePath, context.workspacePath, context.idPrefix ?? ""].join("\u0000");
  const hit = renderCache.get(key);
  renderCache.delete(key);
  const fresh = !(hit && hit.source === source);
  const result = fresh ? renderMarkdown(source, context) : hit.result;
  const size = fresh ? result.dom.querySelectorAll("*").length : hit.size;
  renderCache.set(key, { source, result, size });
  const sized = Array.from(renderCache, ([entryKey, entry]) => ({ key: entryKey, size: entry.size }));
  for (const evicted of cacheEvictions(sized)) renderCache.delete(evicted);
  return result;
}

export function MarkdownViewer({ tab, workspace, active = true }: ViewerProps) {
  const t = useT();
  const lang = useLanguage();
  const settings = useAppStore((state) => state.settings);
  const toggleOutline = useAppStore((state) => state.toggleOutline);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const reduceMotion = useAppStore((state) => state.settings.reduceMotion);
  const dark = useDocumentDark();

  const filePath = tab.target.kind === "file" ? tab.target.path : "";
  const relPath = tab.target.kind === "file" ? tab.target.relPath : filePath;

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const markdownDefaultMode = useAppStore((state) => state.settings.markdownDefaultMode);
  // External reload (the viewer is keyed by reloadToken): come back in the
  // mode the reader was in, keep their place and mark what changed.
  const reloadTokenRef = useRef(tab.reloadToken ?? 0);
  const mountSavedMtimeRef = useRef(tab.savedMtime);
  const [reloadPlan, setReloadPlan] = useState<MarkdownReloadPlan | null>(null);
  const editScrollRef = useRef<StateEffect<unknown> | null>(null);
  const previewAnchorRef = useRef<{ line: number; offset: number } | null>(null);
  // Change marks shown once per surface: the preview blocks and the editor.
  const marksShownRef = useRef<Set<"rendered" | "edit">>(new Set());
  const [initialMode] = useState<Mode>(
    () => normalizeMode(reloadedMode(tab.id, reloadTokenRef.current)) ?? normalizeMode(markdownDefaultMode) ?? "rendered",
  );
  const [mode, setMode] = useState<Mode>(initialMode);
  const modeRef = useRef<Mode>(initialMode);
  const [linkCopied, setLinkCopied] = useState(false);
  const [editorText, setEditorText] = useState<string | null>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const latestTextRef = useRef<string | null>(null);
  const contentRef = useRef<string | null>(null);
  const draft = useDraftPersistence(tab.id);
  const sourceViewRef = useRef<EditorView | null>(null);
  // The same view as state, for the hooks that attach to it (scroll sync).
  const [editorView, setEditorView] = useState<EditorView | null>(null);
  const editStyle = useAppStore((state) => state.settings.markdownEditStyle);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // Compact toolbar: the document-width group collapses into this menu.
  const [widthMenu, setWidthMenu] = useState<{ x: number; y: number } | null>(null);
  const [menuToast, setMenuToast] = useState<string | null>(null);
  const menuToastTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!menuToast) return;
    if (menuToastTimer.current !== null) window.clearTimeout(menuToastTimer.current);
    menuToastTimer.current = window.setTimeout(() => {
      menuToastTimer.current = null;
      setMenuToast(null);
    }, 1800);
    return () => {
      if (menuToastTimer.current !== null) {
        window.clearTimeout(menuToastTimer.current);
        menuToastTimer.current = null;
      }
    };
  }, [menuToast]);

  const viewerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentDomRef = useRef<HTMLDivElement | null>(null);
  // Split's preview scroller (Preview mode uses scrollRef).
  const [splitScroll, setSplitScroll] = useState<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const setContentNodeRef = useCallback((node: HTMLDivElement | null) => {
    contentDomRef.current = node;
    setContentNode(node);
  }, []);
  const progressRef = useRef<HTMLSpanElement | null>(null);
  const saveTimer = useRef<number | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const linkTimer = useRef<number | null>(null);
  const restoredRef = useRef<string | null>(null);
  // An outline click or in-document heading link makes its heading active; the
  // scroll tracker would otherwise flash the headings a long jump passes and
  // leave the outline highlight behind while the document animates. The hold
  // ends when the tracker reaches the target, on user scroll input, or after a
  // safety delay.
  const jumpHeadingRef = useRef<string | null>(null);
  const jumpTopRef = useRef<number | null>(null);
  const jumpLandedRef = useRef(false);
  const jumpHoldTimerRef = useRef<number | null>(null);
  // The editor stores LF internally; remember the file's EOL so saves keep it.
  const eolRef = useRef<"\n" | "\r\n">("\n");

  // Load -------------------------------------------------------------------
  useEffect(() => {
    if (!filePath) {
      setLoad({ status: "error", message: "Missing file path" });
      return;
    }
    let cancelled = false;
    setLoad({ status: "loading" });
    const prefetched = takePrefetchedFile(filePath);
    if (prefetched) {
      useAppStore.getState().setTabMtime(tab.id, prefetched.mtime);
      const storedDraft = useAppStore.getState().drafts[tab.id];
      const initialText = typeof storedDraft === "string" ? storedDraft : prefetched.content;
      latestTextRef.current = initialText;
      contentRef.current = prefetched.content;
      eolRef.current = fileEol(prefetched.content ?? "");
      if (typeof storedDraft !== "string" && typeof prefetched.content === "string") {
        setReloadPlan(
          takeMarkdownPlan(tab.id, reloadTokenRef.current, prefetched.content, isOwnWrite(prefetched.mtime, mountSavedMtimeRef.current, tab)),
        );
      }
      setEditorText(initialText);
      setLoad({ status: "ready", file: prefetched });
      return () => {
        cancelled = true;
      };
    }
    api
      .readFile(filePath)
      .then((file) => {
        if (cancelled) return;
        if (file.kind !== "text" || file.content === null) {
          setLoad({ status: "error", message: file.kind + " · " + file.name });
          return;
        }
        // Baseline mtime for optimistic saves and crash-recovered drafts; a
        // dirty tab (restored draft) keeps the mtime recorded with the draft.
        useAppStore.getState().setTabMtime(tab.id, file.mtime);
        const storedDraft = useAppStore.getState().drafts[tab.id];
        const initialText = typeof storedDraft === "string" ? storedDraft : file.content;
        latestTextRef.current = initialText;
        contentRef.current = file.content;
        eolRef.current = fileEol(file.content);
        if (typeof storedDraft !== "string") {
          setReloadPlan(takeMarkdownPlan(tab.id, reloadTokenRef.current, file.content, isOwnWrite(file.mtime, mountSavedMtimeRef.current, tab)));
        }
        setEditorText(initialText);
        setLoad({ status: "ready", file });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoad({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, reloadToken]);

  const content = load.status === "ready" ? load.file.content ?? "" : null;
  const displayText = editorText ?? content;
  const isEmpty = displayText !== null && displayText.trim().length === 0;
  const truncated = load.status === "ready" && load.file.truncated;
  // External/outside-workspace tabs and disabled text editing are read-only:
  // Edit and Split still show the editor, without the insert toolbar.
  const editable =
    !tab.external &&
    settings.editableText &&
    load.status === "ready" &&
    load.file.encoding === "UTF-8" &&
    !load.file.truncated;

  const rendered = useMemo(() => {
    if (!displayText || isEmpty) return null;
    return renderMarkdownCached(displayText, {
      lang,
      basePath: filePath,
      workspacePath: workspace.path,
    });
  }, [displayText, isEmpty, lang, filePath, workspace.path]);

  const headingLines = useMemo(
    () => (rendered ? headingLinesFromDom(rendered.dom, rendered.headings) : []),
    [rendered],
  );
  const headingLinesRef = useRef(headingLines);
  headingLinesRef.current = headingLines;

  const handleReloaded = useCallback(
    (file: FileContent) => {
      setLoad({ status: "ready", file });
      setEditorText(file.content ?? "");
      latestTextRef.current = file.content ?? "";
      contentRef.current = file.content ?? "";
      eolRef.current = fileEol(file.content ?? "");
      setEditorEpoch((value) => value + 1);
      draft.cancel();
    },
    [draft],
  );

  const save = useFileSave({
    tab,
    path: filePath,
    initialMtime: tab.savedMtime ?? (load.status === "ready" ? load.file.mtime : undefined),
    getText: () => {
      const text = latestTextRef.current ?? contentRef.current;
      return text === null ? null : serializeEol(text, eolRef.current);
    },
    onReload: handleReloaded,
  });

  // The preview (Split) and the outline follow the editor after a short pause,
  // so Markdown is not re-rendered on every keystroke.
  const commitTimer = useRef<number | null>(null);
  const handleEditorChange = useCallback(
    (text: string) => {
      latestTextRef.current = text;
      useAppStore.getState().setTabDirty(tab.id, true);
      draft.schedule(text);
      if (commitTimer.current !== null) window.clearTimeout(commitTimer.current);
      commitTimer.current = window.setTimeout(
        () => {
          commitTimer.current = null;
          if (latestTextRef.current !== null) setEditorText(latestTextRef.current);
        },
        modeRef.current === "split" ? PREVIEW_COMMIT_SPLIT : PREVIEW_COMMIT_EDIT,
      );
    },
    [tab.id, draft],
  );
  useEffect(
    () => () => {
      if (commitTimer.current !== null) window.clearTimeout(commitTimer.current);
    },
    [],
  );

  const handleEditorSave = useCallback(() => {
    void save.save();
  }, [save.save]);

  // Lume context menu: replaces the WebView's native menu over Markdown content.
  const handleViewerContextMenu = useCallback((event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY });
  }, []);

  const handleViewerMenuKey = useCallback((event: ReactKeyboardEvent) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ x: rect.left + 28, y: rect.top + 28 });
  }, []);

  const domSelection = useCallback(
    () => (typeof window === "undefined" ? "" : window.getSelection()?.toString() ?? ""),
    [],
  );

  const editorSelection = useCallback(() => {
    const view = sourceViewRef.current;
    if (!view) return "";
    const { from, to } = view.state.selection.main;
    return from === to ? "" : view.state.sliceDoc(from, to);
  }, []);

  // In Split the preview's DOM selection wins unless the editor has focus.
  const currentSelection = useCallback(() => {
    const view = sourceViewRef.current;
    if (showsEditor(modeRef.current) && view && (modeRef.current === "edit" || view.hasFocus || !domSelection())) {
      return editorSelection();
    }
    return domSelection();
  }, [editorSelection, domSelection]);

  // Only the open context menu needs the selected text. Reading it on every
  // render serialised the DOM selection, which forces a synchronous layout of
  // the whole document on each tab switch; read it once per menu opening.
  const selectionText = useMemo(() => (menu ? currentSelection() : ""), [menu, currentSelection]);

  const copySelection = useCallback(() => {
    const text = currentSelection();
    if (!text) return;
    void copyText(text).then((ok) => setMenuToast(t(ok ? "common.copied" : "common.copyFailed")));
  }, [currentSelection, t]);

  const cutSelection = useCallback(() => {
    const view = sourceViewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    const text = view.state.sliceDoc(from, to);
    // Cut only removes the text once it is safely on the clipboard.
    void copyText(text).then((ok) => {
      if (!ok) {
        setMenuToast(t("common.copyFailed"));
        return;
      }
      view.dispatch({ changes: { from, to, insert: "" } });
      view.focus();
    });
  }, [t]);

  const pasteClipboard = useCallback(async () => {
    const view = sourceViewRef.current;
    if (!view) return;
    try {
      const text = await readClipboard();
      view.dispatch(view.state.replaceSelection(text));
      view.focus();
    } catch {
      setMenuToast(t("viewer.clipboardDenied"));
    }
  }, [t]);

  const selectAllText = useCallback(() => {
    const view = showsEditor(mode) ? sourceViewRef.current : null;
    if (view) {
      view.focus();
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      return;
    }
    const root = contentNode;
    if (!root) return;
    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, [mode, contentNode]);

  const previewFind = useDomFind({
    contentRef: contentDomRef,
    scrollerRef: scrollRef,
    revision: rendered,
    enabled: mode === "rendered" && load.status === "ready" && !isEmpty,
  });

  const triggerFind = useCallback(() => {
    if (showsEditor(modeRef.current)) {
      const view = sourceViewRef.current;
      if (view) openEditorFind(view, false);
      return;
    }
    previewFind.openFind();
  }, [previewFind]);

  useViewerFindTrigger(viewerRef, triggerFind, load.status === "ready");

  const menuFind = triggerFind;

  const contextMenu = menu ? (
    <Menu
      x={menu.x}
      y={menu.y}
      onClose={() => setMenu(null)}
      items={viewerMenuItems(t, {
        canEdit: showsEditor(mode) && editable,
        selectionText,
        copy: copySelection,
        cut: cutSelection,
        paste: () => void pasteClipboard(),
        selectAll: selectAllText,
        copyPath: () => {
          if (filePath) void copyText(filePath);
        },
        copyRelativePath: () => {
          if (relPath) void copyText(relPath);
        },
        reveal: () => {
          if (filePath) void revealPath(filePath).catch(() => undefined);
        },
        openExternal: () => {
          if (filePath) void openPath(filePath).catch(() => undefined);
        },
        find: menuFind,
      })}
    />
  ) : null;

  const menuToastNode = menuToast ? (
    <div className="md-toast" role="status">
      {menuToast}
    </div>
  ) : null;

  const sourceStartLineRef = useRef(1);
  const [sourceStartLine, setSourceStartLine] = useState(1);

  /** Source line of the rendered block currently at the reading position. */
  const renderedLineAtViewport = useCallback(() => {
    const scroll = scrollRef.current;
    const content = contentNode;
    if (!scroll || !content) return 1;
    const total = (latestTextRef.current ?? contentRef.current ?? "").split("\n").length;
    const anchors = withBounds(previewAnchors(scroll, content), total, scroll.scrollHeight);
    return lineForTop(anchors, scroll.scrollTop);
  }, [contentNode]);

  // Editor -> preview: the source line the preview should open at.
  const previewLineRef = useRef<number | null>(null);

  const switchMode = useCallback((next: Mode) => {
    const previous = modeRef.current;
    if (previous === next) return;
    // Every switch keeps the reader on the same source line instead of
    // dropping them at line 1. Edit <-> Split keeps the mounted editor.
    if (previous === "rendered") {
      const line = renderedLineAtViewport();
      sourceStartLineRef.current = line;
      setSourceStartLine(line);
    } else if (next === "rendered") {
      const view = sourceViewRef.current;
      previewLineRef.current = view && view.scrollDOM.clientHeight > 0 ? editorTopLine(view) : null;
    }
    modeRef.current = next;
    // Leaving the editor commits the text for the preview (and the outline).
    if (showsEditor(previous) && latestTextRef.current !== null) {
      if (commitTimer.current !== null) window.clearTimeout(commitTimer.current);
      commitTimer.current = null;
      setEditorText(latestTextRef.current);
    }
    setMode(next);
  }, [renderedLineAtViewport]);
  const switchModeRef = useRef(switchMode);
  switchModeRef.current = switchMode;

  // Coming back to a tab with unsaved Markdown edits re-opens the editor.
  const restoredDirtyRef = useRef(false);
  useEffect(() => {
    if (restoredDirtyRef.current) return;
    if (load.status !== "ready" || !editable) return;
    restoredDirtyRef.current = true;
    if (tab.dirty && tab.target.kind === "file") switchMode("edit");
  }, [load.status, editable, tab.dirty, tab.target.kind, switchMode]);


  // Flush unflushed text when the viewer unmounts (tab switch); closing the tab
  // removes it first, so the store ignores the draft in that case.
  useEffect(() => {
    return () => {
      const state = useAppStore.getState();
      const live = state.tabs.find((item) => item.id === tab.id);
      if (live?.dirty && latestTextRef.current !== null) state.setTabDraft(tab.id, latestTextRef.current);
    };
  }, [tab.id]);

  // Outline ----------------------------------------------------------------
  // The outline store is a singleton. With a split view there can be two
  // Markdown viewers mounted, so only the focused pane's viewer may publish
  // headings or track the active heading; the other one stays silent until it
  // receives focus.
  const activeRef = useRef(active);
  activeRef.current = active;

  useLayoutEffect(() => {
    if (!active) return;
    resetOutline();
  }, [filePath, active]);

  useEffect(() => {
    if (!active) return;
    if (!rendered) {
      resetOutline();
      return;
    }
    useOutlineStore.getState().setOutline(rendered.headings);
    // Edit/Split: the outline follows the cursor's heading; Preview starts at
    // the top and the scroll tracker below takes over.
    if (showsEditor(modeRef.current) && cursorLineRef.current !== null) {
      useOutlineStore.getState().setActiveId(headingAtLine(headingLinesRef.current, cursorLineRef.current));
    } else {
      useOutlineStore.getState().setActiveId(rendered.headings[0]?.id ?? null);
    }
  }, [rendered, active]);

  const cursorLineRef = useRef<number | null>(null);
  const followCursor = useCallback((line: number) => {
    cursorLineRef.current = line;
    if (!activeRef.current || !showsEditor(modeRef.current)) return;
    const id = headingAtLine(headingLinesRef.current, line);
    if (id && useOutlineStore.getState().activeId !== id) useOutlineStore.getState().setActiveId(id);
  }, []);

  useEffect(() => {
    return () => {
      // An unfocused duplicate unmounting (closing the split) must not wipe the
      // focused document's outline.
      if (activeRef.current) resetOutline();
    };
  }, []);

  // Heading scrolling ------------------------------------------------------
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  const clearJumpHold = useCallback(() => {
    jumpHeadingRef.current = null;
    jumpTopRef.current = null;
    jumpLandedRef.current = false;
    if (jumpHoldTimerRef.current !== null) {
      window.clearTimeout(jumpHoldTimerRef.current);
      jumpHoldTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearJumpHold, [clearJumpHold]);

  const scrollToHeadingLocal = useCallback(
    (id: string) => {
      // Edit/Split: jump in the editor (Split's preview follows by sync).
      const view = sourceViewRef.current;
      if (showsEditor(modeRef.current) && view) {
        const line = lineOfHeading(headingLinesRef.current, id);
        if (line === null) return;
        syncRef.current.claim("editor");
        revealEditorLine(view, line);
        useOutlineStore.getState().setActiveId(id);
        return;
      }
      const container = scrollRef.current;
      if (!container) return;
      const target = findAnchorTarget(container, id);
      if (!target) return;
      const heading = target.dataset.heading;
      if (heading) {
        jumpHeadingRef.current = heading;
        useOutlineStore.getState().setActiveId(heading);
        if (jumpHoldTimerRef.current !== null) window.clearTimeout(jumpHoldTimerRef.current);
        // Safety net for a jump whose landing scroll event never arrives.
        jumpHoldTimerRef.current = window.setTimeout(clearJumpHold, 3000);
      }
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        24;
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const destination = Math.min(Math.max(0, top), maxTop);
      // A far jump (an outline row, a deep heading link) is thousands of pixels:
      // animating it reads as a long blank scroll and walks the highlight
      // through every heading on the way. Jump directly, like a search hit;
      // short hops keep the smooth motion.
      const far = Math.abs(destination - container.scrollTop) > container.clientHeight * 1.5;
      jumpTopRef.current = destination;
      jumpLandedRef.current = false;
      container.scrollTo({
        top: destination,
        behavior: reduceMotion || far ? "auto" : "smooth",
      });
      target.classList.add("is-target");
      // The flash (--motion-heading-target) owns its length; drop the class
      // when it ends. Reduced motion: "none"/instant, so it goes at once.
      void waitForAnimations(target, { timeoutMs: MOTION.fast }).then(() => target.classList.remove("is-target"));
    },
    [reduceMotion, clearJumpHold],
  );

  const scrollToHeadingLocalRef = useRef(scrollToHeadingLocal);
  useEffect(() => {
    scrollToHeadingLocalRef.current = scrollToHeadingLocal;
  }, [scrollToHeadingLocal]);

  // Only the focused viewer answers outline clicks; an unfocused split pane
  // must not steal the shared scroll bridge.
  useEffect(() => {
    if (!active) return;
    return registerHeadingScroll(scrollToHeadingLocal);
  }, [active, scrollToHeadingLocal]);

  const headingLink = useCallback((slug: string) => relPath + "#" + slug, [relPath]);

  // Scroll position, progress and restoration ------------------------------
  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const max = element.scrollHeight - element.clientHeight;
    const ratio = max > 8 ? Math.min(1, Math.max(0, element.scrollTop / max)) : 0;
    if (progressRef.current) progressRef.current.style.transform = "scaleX(" + ratio + ")";
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    const scrollTop = element.scrollTop;
    pendingScrollTopRef.current = scrollTop;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      pendingScrollTopRef.current = null;
      useAppStore.getState().setReading("reading:" + tab.id, scrollTop);
      // The block at the top of the view, for an external reload's anchor.
      const top = element.getBoundingClientRect().top;
      const block = Array.from(element.querySelectorAll<HTMLElement>("[data-source-line]")).find(
        (item) => item.getBoundingClientRect().bottom > top + 1,
      );
      const line = block ? Number(block.dataset.sourceLine) : NaN;
      previewAnchorRef.current = Number.isFinite(line)
        ? { line, offset: block!.getBoundingClientRect().top - top }
        : null;
      rememberNowRef.current();
    }, 280);
  }, [tab.id]);

  // Remember this instance for the next external reload of the tab. Kept
  // current (not only on unmount): the next instance reads the mode while it
  // renders, before this one's cleanup runs.
  const rememberNow = useCallback(() => {
    const text = latestTextRef.current ?? contentRef.current;
    if (text === null) return;
    rememberMarkdown(tab.id, {
      text,
      token: reloadTokenRef.current,
      mode: modeRef.current,
      editScroll: showsEditor(modeRef.current) ? editScrollRef.current : null,
      previewLine: previewAnchorRef.current?.line ?? null,
      previewOffset: previewAnchorRef.current?.offset ?? 0,
    });
  }, [tab.id]);
  const rememberNowRef = useRef(rememberNow);
  rememberNowRef.current = rememberNow;
  useEffect(() => {
    if (load.status === "ready") rememberNow();
  }, [load.status, mode, rememberNow]);
  useEffect(() => () => rememberNowRef.current(), []);

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
      // React detaches scrollRef before this cleanup runs, so the position the
      // debounce had not written yet comes from the last scroll event.
      const scrollTop = scrollRef.current?.scrollTop ?? pendingScrollTopRef.current;
      pendingScrollTopRef.current = null;
      if (scrollTop !== null) useAppStore.getState().setReading("reading:" + tab.id, scrollTop);
    };
  }, [tab.id]);

  useEffect(() => {
    if (load.status !== "ready" || mode !== "rendered") return;
    if (restoredRef.current === tab.id) return;
    const element = scrollRef.current;
    if (!element) return;
    restoredRef.current = tab.id;
    const pending = consumePendingAnchor(filePath);
    const saved = useAppStore.getState().reading["reading:" + tab.id] ?? 0;
    const anchorLine = reloadPlan?.previewLine ?? null;
    const anchorOffset = reloadPlan?.previewOffset ?? 0;
    const frame = requestAnimationFrame(() => {
      if (pending) {
        scrollToHeadingLocal(pending);
        return;
      }
      if (saved > 0) element.scrollTop = saved;
      if (anchorLine !== null) {
        // External reload: put the block the reader was on back where it was.
        let target: HTMLElement | null = null;
        for (const block of element.querySelectorAll<HTMLElement>("[data-source-line]")) {
          const line = Number(block.dataset.sourceLine);
          if (line > anchorLine) break;
          target = block;
        }
        if (target) {
          element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top - anchorOffset;
        }
      }
      onScroll();
    });
    return () => cancelAnimationFrame(frame);
  }, [load.status, mode, tab.id, filePath, scrollToHeadingLocal, onScroll, reloadPlan]);

  // Editor -> Preview: open the preview at the editor's top source line.
  useEffect(() => {
    if (mode !== "rendered" || !contentNode || !rendered || previewLineRef.current === null) return;
    const line = previewLineRef.current;
    const scroll = scrollRef.current;
    previewLineRef.current = null;
    if (!scroll) return;
    const total = (latestTextRef.current ?? contentRef.current ?? "").split("\n").length;
    const align = () => {
      const anchors = withBounds(previewAnchors(scroll, contentNode), total, scroll.scrollHeight);
      scroll.scrollTop = Math.round(topForLine(anchors, line));
      onScroll();
    };
    let frame = requestAnimationFrame(align);
    // Diagrams, math and images settle after the first layout: keep the line
    // in place while they do, until the reader scrolls (or 2.5 s pass).
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(align);
    });
    resize.observe(contentNode);
    const stop = () => {
      resize.disconnect();
      for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) scroll.removeEventListener(type, stop);
    };
    for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) scroll.addEventListener(type, stop, { passive: true });
    const timer = window.setTimeout(stop, 2500);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      stop();
    };
  }, [mode, contentNode, rendered, onScroll]);

  // External reload: briefly mark the changed blocks in the preview once
  // (Preview or Split), starting when it is on screen; the editor marks its
  // gutter itself (reload prop).
  const reloadHunks = reloadPlan?.hunks ?? null;
  useEffect(() => {
    if (!reloadHunks || reloadHunks.length === 0 || marksShownRef.current.has("rendered")) return;
    if (showsPreview(mode) && contentNode && rendered) {
      marksShownRef.current.add("rendered");
      const scroller = mode === "rendered" ? scrollRef.current : splitScroll;
      return whenVisible(contentNode, () => markChangedBlocks(contentNode, scroller, reloadHunks));
    }
    return undefined;
  }, [reloadHunks, mode, contentNode, rendered, splitScroll]);

  // A link can also target this document while it is already mounted (a
  // cached tab, or a link to itself), which the one-time restore above misses.
  const [anchorSignal, setAnchorSignal] = useState(0);
  useEffect(
    () =>
      subscribePendingAnchor((path) => {
        if (path === filePath) setAnchorSignal((value) => value + 1);
      }),
    [filePath],
  );
  useEffect(() => {
    if (anchorSignal === 0 || !active || load.status !== "ready") return;
    if (restoredRef.current !== tab.id) return;
    // Taken inside the frame so a cancelled frame leaves the anchor pending.
    const frame = requestAnimationFrame(() => {
      const anchor = consumePendingAnchor(filePath);
      if (anchor) scrollToHeadingLocal(anchor);
    });
    return () => cancelAnimationFrame(frame);
  }, [anchorSignal, active, load.status, tab.id, filePath, scrollToHeadingLocal]);

  // Search results carry a source line. Rendered Markdown blocks are tagged
  // with their starting line, so scroll to the block that contains the hit
  // (headings, paragraphs, lists, tables and code blocks all work).
  const lineTargetRef = useRef<string | null>(null);
  const targetLine =
    tab.target.kind === "file" && typeof tab.target.line === "number" ? tab.target.line : null;
  const lineTargetKey =
    targetLine !== null ? tab.id + ":" + targetLine + ":" + (tab.revealToken ?? 0) : null;
  useEffect(() => {
    if (!lineTargetKey || targetLine === null || load.status !== "ready") return;
    if (lineTargetRef.current === lineTargetKey) return;
    // Edit/Split: put the editor's cursor on the hit.
    if (showsEditor(mode)) {
      if (!editorView) return;
      lineTargetRef.current = lineTargetKey;
      syncRef.current.claim("editor");
      revealEditorLine(editorView, targetLine);
      useAppStore.getState().consumeLineTarget(tab.id);
      return;
    }
    if (!contentNode) return;
    const frame = requestAnimationFrame(() => {
      const blocks = Array.from(
        contentNode.querySelectorAll<HTMLElement>("[data-source-line]"),
      );
      if (blocks.length === 0) return;
      let target: HTMLElement | null = null;
      for (const block of blocks) {
        const start = Number(block.dataset.sourceLine);
        if (!Number.isFinite(start)) continue;
        if (start <= targetLine) target = block;
        else break;
      }
      target ??= blocks[0] ?? null;
      if (!target) return;
      // A search hit can be thousands of pixels down. Smooth scrolling from
      // the top reads as a long blank flash, so jump directly and let the
      // highlight provide the spatial cue.
      target.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "auto",
      });
      target.classList.remove("is-search-target");
      // Force a fresh flash when the same block is targeted again.
      void target.offsetWidth;
      target.classList.add("is-search-target");
      window.setTimeout(() => target?.classList.remove("is-search-target"), 1600);
      lineTargetRef.current = lineTargetKey;
      // A search target is one-shot: manual tab switches afterwards should be
      // ordinary page switches, not replay the scroll/highlight.
      useAppStore.getState().consumeLineTarget(tab.id);
    });
    return () => cancelAnimationFrame(frame);
  }, [contentNode, lineTargetKey, targetLine, load.status, mode, editorView, tab.id]);

  // Active heading ---------------------------------------------------------
  useEffect(() => {
    if (!active || !rendered || mode !== "rendered") return;
    const container = scrollRef.current;
    const contentElement = contentNode;
    if (!container || !contentElement) return;
    const headings = Array.from(contentElement.querySelectorAll<HTMLElement>("[data-heading]"));
    if (headings.length === 0) return;

    let frame = 0;
    const update = () => {
      frame = 0;
      const line =
        container.getBoundingClientRect().top +
        Math.min(180, Math.max(76, container.clientHeight * 0.22));
      const atBottom =
        container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
      let current = headings[0];
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= line) current = heading;
        else break;
      }
      if (atBottom) current = headings[headings.length - 1];
      const id = current?.dataset.heading ?? null;
      if (!id) return;
      // An outline click or heading link owns the highlight until the document
      // lands on that heading; otherwise a long jump flashes every heading it
      // passes and leaves the outline highlight behind.
      const jumpTo = jumpHeadingRef.current;
      const jumpLanding = jumpTopRef.current;
      if (jumpTo !== null && jumpLanding !== null) {
        if (!jumpLandedRef.current && Math.abs(container.scrollTop - jumpLanding) <= 2) {
          jumpLandedRef.current = true;
        }
        if (jumpLandedRef.current && Math.abs(container.scrollTop - jumpLanding) > 2) {
          // Moved away after landing (a reader scroll or another jump): the
          // document position owns the highlight again.
          clearJumpHold();
        } else if (!jumpLandedRef.current || id !== jumpTo) {
          // Still travelling, or landed beside the row (rounding): the clicked
          // row keeps the highlight instead of a heading near the viewport top.
          return;
        }
      }
      if (useOutlineStore.getState().activeId !== id) {
        useOutlineStore.getState().setActiveId(id);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new IntersectionObserver(schedule, {
      root: container,
      rootMargin: "-64px 0px -62% 0px",
      threshold: [0, 1],
    });
    // A reader scrolling inside the document takes the highlight back at once.
    const releaseJump = () => clearJumpHold();
    headings.forEach((heading) => observer.observe(heading));
    container.addEventListener("scroll", schedule, { passive: true });
    container.addEventListener("wheel", releaseJump, { passive: true });
    container.addEventListener("touchstart", releaseJump, { passive: true });
    container.addEventListener("pointerdown", releaseJump);
    container.addEventListener("keydown", releaseJump);
    schedule();
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", schedule);
      container.removeEventListener("wheel", releaseJump);
      container.removeEventListener("touchstart", releaseJump);
      container.removeEventListener("pointerdown", releaseJump);
      container.removeEventListener("keydown", releaseJump);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, rendered, mode, contentNode, clearJumpHold]);

  // Mermaid ---------------------------------------------------------------
  useEffect(() => {
    if (!showsPreview(mode) || !rendered || !contentNode) return;
    return attachMermaid(contentNode);
    // The document size re-runs the pass: diagram labels follow it.
  }, [mode, rendered, contentNode, settings.docFontSize]);

  // DOM behaviour (links, copy, images) ------------------------------------
  useMarkdownDom(contentNode, rendered, { headingLink, onAnchor: scrollToHeadingLocal });

  // Split layout, editor features and scroll sync ----------------------------
  const split = useMarkdownSplit();
  const previewVisible = mode === "split" && !split.narrow;
  const features = useEditorFeatures({
    filePath,
    workspacePath: workspace.path,
    editable,
    style: editStyle,
    onCursorLine: followCursor,
  });
  const syncRef = useScrollSync(previewVisible, editorView, splitScroll, contentNode, rendered);

  // Clicking a preview block moves the editor there, keeping the block's
  // height on screen; links, buttons and selections keep their behaviour.
  const locateFromPreview = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const view = sourceViewRef.current;
    const scroller = event.currentTarget;
    if (!view || event.button !== 0 || event.defaultPrevented) return;
    const target = event.target as Element | null;
    if (!target || target.closest(LOCATE_SKIP)) return;
    if ((window.getSelection()?.toString() ?? "") !== "") return;
    const block = target.closest<HTMLElement>("[data-source-line]");
    const line = block ? Number(block.dataset.sourceLine) : NaN;
    if (!block || !Number.isFinite(line)) return;
    const inset = block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    syncRef.current.claim("preview");
    const doc = view.state.doc;
    view.dispatch({ selection: { anchor: doc.line(Math.min(doc.lines, Math.max(1, line))).from } });
    // Focus after the selection: WebKit puts the DOM caret into the editor on
    // focus, and when the target line is outside the rendered viewport the
    // selectionchange that follows resets the cursor to line 1.
    view.focus();
    scrollEditorToLine(view, line, inset);
  }, [syncRef]);

  // Toolbar actions --------------------------------------------------------
  useEffect(() => {
    return () => {
      if (linkTimer.current !== null) window.clearTimeout(linkTimer.current);
    };
  }, []);

  const handleCopyLink = useCallback(async () => {
    const activeId = useOutlineStore.getState().activeId;
    const url = activeId ? headingLink(activeId) : relPath;
    if (!(await copyText(url))) return;
    setLinkCopied(true);
    if (linkTimer.current !== null) window.clearTimeout(linkTimer.current);
    linkTimer.current = window.setTimeout(() => setLinkCopied(false), 1500);
  }, [headingLink, relPath]);

  const measure =
    settings.docWidth === "full" ? "100%" : settings.docWidth === "wide" ? "900px" : "720px";
  const docStyle = useMemo<CSSProperties>(() => {
    const style: Record<string, string | number> = {
      "--md-measure": measure,
      fontSize: settings.docFontSize,
      "--md-code-size": settings.codeFontSize + "px",
      "--code-font-size": settings.codeFontSize + "px",
      "--code-font-family": codeFontStack(settings.codeFontFamily),
      // Live preview matches the Preview's type size and measure.
      "--md-live-font-size": settings.docFontSize + "px",
      "--md-live-measure": settings.docWidth === "full" ? "none" : measure,
    };
    return style as unknown as CSSProperties;
  }, [measure, settings.docFontSize, settings.codeFontSize, settings.codeFontFamily]);

  const progressBar = <span ref={progressRef} className="md-progress__bar" />;

  // Markdown insert toolbar (Edit and Split, text editing enabled).
  const insertImage = useCallback(() => {
    const view = sourceViewRef.current;
    if (view) void insertImageFromPicker(view, { filePath, enabled: editable });
  }, [filePath, editable]);
  const insertToolbar: ReactNode = editable ? (
    <MarkdownInsertToolbar
      view={editorView}
      onInsertImage={insertImage}
      editStyle={editStyle}
      onEditStyleChange={(markdownEditStyle) => updateSettings({ markdownEditStyle })}
    />
  ) : null;

  const toolbar = (
    <div className="md-toolbar">
      <Segmented<Mode>
        className="md-toolbar__mode"
        size="sm"
        value={mode}
        onChange={switchMode}
        options={[
          { value: "rendered", label: t("edit.preview"), icon: FileText },
          { value: "split", label: t("markdown.mode.split"), icon: Columns2 },
          { value: "edit", label: t("edit.edit"), icon: Code },
        ]}
      />
      {mode === "rendered" ? (
        <Segmented<DocWidth>
          className="md-toolbar__width"
          size="sm"
          value={settings.docWidth}
          onChange={(docWidth) => updateSettings({ docWidth })}
          options={[
            { value: "narrow", label: t("markdown.width.narrow") },
            { value: "wide", label: t("markdown.width.wide") },
            { value: "full", label: t("markdown.width.full") },
          ]}
        />
      ) : null}
      <span className="md-toolbar__spacer" />
      {showsEditor(mode) ? (
        <span className="md-toolbar__file" title={filePath}>
          <span className="md-toolbar__path">{relPath}</span>
          {!editable ? <span className="md-toolbar__readonly">{t("markdown.readOnly")}</span> : null}
        </span>
      ) : null}
      {showsEditor(mode) && !editable ? (
        // Without the insert toolbar the display style still has a switch.
        <Segmented<"live" | "plain">
          className="md-toolbar__style"
          size="sm"
          value={editStyle}
          onChange={(markdownEditStyle) => updateSettings({ markdownEditStyle })}
          options={[
            { value: "live", label: t("settings.markdownEditStyle.live") },
            { value: "plain", label: t("settings.markdownEditStyle.plain") },
          ]}
        />
      ) : null}
      <div className="md-toolbar__actions">
        {mode === "rendered" ? (
          <IconButton
            className="md-toolbar__width-menu"
            icon={MoveHorizontal}
            label={t("settings.docWidth")}
            tip={t("settings.docWidth")}
            portalTip
            size="sm"
            aria-haspopup="menu"
            aria-expanded={widthMenu !== null}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setWidthMenu(widthMenu ? null : { x: rect.left, y: rect.bottom + 4 });
            }}
          />
        ) : null}
        {widthMenu && mode === "rendered" ? (
          <Menu
            x={widthMenu.x}
            y={widthMenu.y}
            minWidth={140}
            onClose={() => setWidthMenu(null)}
            items={(
              [
                ["narrow", t("markdown.width.narrow")],
                ["wide", t("markdown.width.wide")],
                ["full", t("markdown.width.full")],
              ] as const
            ).map(([docWidth, label]) => ({
              id: "width-" + docWidth,
              label,
              shortcut: settings.docWidth === docWidth ? "✓" : undefined,
              onSelect: () => updateSettings({ docWidth }),
            }))}
          />
        ) : null}
        {editable ? (
          <>
            {save.phase === "saving" ? (
              <span className="code-save-state" role="status">
                {t("edit.saving")}
              </span>
            ) : save.phase === "saved" ? (
              <span className="code-save-state is-saved" role="status">
                <LineIcon icon={Check} size={12} />
                {t("edit.saved")}
              </span>
            ) : null}
            <IconButton
              icon={Save}
              label={t("edit.save")}
              tip={t("edit.saveHint")}
              portalTip
              size="sm"
              disabled={!tab.dirty}
              onClick={() => void save.save()}
            />
          </>
        ) : null}
        <IconButton
          className="md-toolbar__find"
          icon={Search}
          label={t("code.find")}
          tip={t("code.find") + " · ⌘F"}
          portalTip
          size="sm"
          active={mode === "rendered" && previewFind.open}
          onClick={triggerFind}
        />
        <IconButton
          icon={WrapText}
          label={t("markdown.tableWrap")}
          tip={t("markdown.tableWrap")}
          portalTip
          size="sm"
          active={settings.docTableWrap}
          onClick={() => updateSettings({ docTableWrap: !settings.docTableWrap })}
        />
        <IconButton
          icon={linkCopied ? Check : Link2}
          label={linkCopied ? t("markdown.linkCopied") : t("markdown.copyLink")}
          tip={linkCopied ? t("markdown.linkCopied") : t("markdown.copyLink")}
          portalTip
          size="sm"
          onClick={() => void handleCopyLink()}
        />
        <IconButton
          icon={ExternalLink}
          label={t("markdown.openExternal")}
          tip={t("markdown.openExternal")}
          portalTip
          size="sm"
          onClick={() => void openPath(filePath).catch(() => undefined)}
        />
        <span className="md-toolbar__divider" aria-hidden="true" />
        <IconButton
          icon={ListTree}
          label={t("markdown.toggleOutline")}
          tip={t("markdown.toggleOutline")}
          portalTip
          size="sm"
          onClick={toggleOutline}
        />
      </div>
    </div>
  );

  const shell = (body: ReactNode) => (
    <div
      ref={viewerRef}
      className="md-viewer"
      data-code-font={settings.codeFontFamily}
      data-mode={mode}
      data-doc-width={settings.docWidth}
      data-table-wrap={settings.docTableWrap ? "true" : "false"}
      data-code-lines={settings.lineNumbers ? "true" : "false"}
    >
      {toolbar}
      <div className="md-progress" aria-hidden="true">
        {progressBar}
      </div>
      {mode === "rendered" && previewFind.open ? (
        <FloatingFindCard
          query={previewFind.query}
          options={previewFind.options}
          current={previewFind.current}
          total={previewFind.total}
          capped={previewFind.capped}
          invalid={previewFind.invalid}
          focusToken={previewFind.focusToken}
          onQueryChange={previewFind.setQuery}
          onOptionsChange={previewFind.setOptions}
          onNext={previewFind.nextMatch}
          onPrev={previewFind.prevMatch}
          onClose={previewFind.closeFind}
        />
      ) : null}
      {body}
    </div>
  );

  if (load.status === "loading") {
    return shell(
      <div className="md-state">
        <Spinner size={16} />
        <span className="md-state__label">{t("markdown.loading")}</span>
      </div>,
    );
  }

  if (load.status === "error") {
    return shell(
      <EmptyState
        icon={FileWarning}
        title={t("markdown.openError")}
        description={load.message}
        action={
          <Button variant="soft" size="sm" onClick={() => setReloadToken((value) => value + 1)}>
            <LineIcon icon={ACTION_ICON.refresh} size={14} />
            {t("common.retry")}
          </Button>
        }
      />,
    );
  }

  // The empty state must not replace the whole body while the user is in edit
  // mode: otherwise an empty Markdown file can never be filled in.
  if (isEmpty && mode === "rendered") {
    return shell(
      <EmptyState icon={FileText} title={t("markdown.empty")} description={relPath} />,
    );
  }

  const meta = rendered?.stats;
  const metaRow = (
    <div className="md-meta">
      <span className="md-meta__path" title={filePath}>
        {relPath}
      </span>
      {meta ? (
        <span className="md-meta__stats">
          <span>{t("markdown.wordCount", { n: meta.words.toLocaleString(lang === "zh" ? "zh-CN" : "en-US") })}</span>
          <span className="md-meta__dot">·</span>
          <span>{t("markdown.readingTime", { n: meta.minutes })}</span>
          <span className="md-meta__dot">·</span>
          <span>{t("markdown.updated", { time: formatTime(load.file.mtime, lang) })}</span>
        </span>
      ) : null}
    </div>
  );

  const saveNotice = (
    <>
      {save.conflict ? (
        <div className="md-banner is-conflict" role="alert">
          <LineIcon icon={AlertTriangle} size={14} />
          <div className="md-banner__text">
            <strong>{t("edit.saveConflict")}</strong>
            <span>{save.error ?? t("edit.conflictDesc")}</span>
          </div>
          <Button size="sm" variant="soft" onClick={() => void save.reload()}>
            <LineIcon icon={RefreshCw} size={14} />
            {t("edit.reload")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void save.save(true)}>
            {t("edit.overwrite")}
          </Button>
          <IconButton
            icon={X}
            size="sm"
            label={t("edit.keepEditing")}
            tip={t("edit.keepEditing")}
            onClick={save.dismiss}
          />
        </div>
      ) : save.phase === "error" ? (
        <div className="md-banner is-error" role="alert">
          <LineIcon icon={AlertTriangle} size={14} />
          <div className="md-banner__text">
            <strong>{t("edit.saveFailed")}</strong>
            <span>{save.error}</span>
          </div>
          <Button size="sm" variant="ghost" onClick={() => void save.save()}>
            {t("common.retry")}
          </Button>
          <IconButton icon={X} size="sm" label={t("common.close")} tip={t("common.close")} onClick={save.dismiss} />
        </div>
      ) : editable && tab.externalChange && tab.dirty ? (
        <div className="md-banner is-stale" role="status">
          <LineIcon icon={RefreshCw} size={14} />
          <div className="md-banner__text">
            <strong>{t("edit.externalChanged")}</strong>
            <span>{t("edit.externalChangedDesc")}</span>
          </div>
          <Button size="sm" variant="soft" onClick={() => void save.reload()}>
            {t("edit.reload")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => useAppStore.getState().setTabExternalChange(tab.id, false)}
          >
            {t("edit.keepEditing")}
          </Button>
        </div>
      ) : null}
    </>
  );

  if (mode === "rendered") {
    return shell(
      <div
        ref={scrollRef}
        className="md-scroll"
        onScroll={onScroll}
        onContextMenu={handleViewerContextMenu}
        onKeyDown={handleViewerMenuKey}
      >
        <div className="md-doc" style={docStyle} data-width={settings.docWidth}>
          {metaRow}
          {saveNotice}
          {truncated ? (
            <div className="md-notice">
              <LineIcon icon={AlertTriangle} size={14} />
              <span>{t("markdown.truncated")}</span>
            </div>
          ) : null}
          {rendered ? (
            <MarkdownContent dom={rendered.dom} nodeRef={setContentNodeRef} />
          ) : null}
        </div>
        {contextMenu}
        {menuToastNode}
      </div>,
    );
  }

  // Edit and Split share one tree, so switching between them keeps the
  // mounted editor (cursor, undo history, scroll). The live text wins over the
  // stored draft, which trails it by a 200 ms debounce: a quick preview round
  // trip must not drop the last keystrokes.
  const editorInitial =
    latestTextRef.current ?? useAppStore.getState().drafts[tab.id] ?? displayText ?? "";
  return shell(
    <div
      className="md-editor-pane"
      style={docStyle}
      onContextMenu={handleViewerContextMenu}
      onKeyDown={handleViewerMenuKey}
    >
      {saveNotice}
      <div
        ref={split.containerRef}
        className="md-split"
        style={split.style as CSSProperties}
        data-layout={previewVisible ? "split" : "single"}
        data-dragging={split.dragging ? "true" : undefined}
      >
        <div className="md-split__editor">
          {insertToolbar}
          {/* In-flow strip for editor notices (image Undo toast), so they never cover text. */}
          <div className="md-editor-notice" data-md-notice-slot="" />
          <MarkdownEditor
            key={editorEpoch}
            filePath={filePath}
            initialText={editorInitial}
            initialLine={sourceStartLine}
            dark={dark}
            // Live preview reads as prose: it always wraps and drops line numbers.
            lineNumbers={settings.lineNumbers && editStyle === "plain"}
            wordWrap={editStyle === "live" || settings.wordWrap}
            editable={editable}
            language={features.language}
            extensions={features.extensions}
            onChange={handleEditorChange}
            onSave={handleEditorSave}
            onViewReady={(view) => {
              sourceViewRef.current = view;
              setEditorView(view);
              if (view) marksShownRef.current.add("edit");
            }}
            reload={
              reloadPlan && !marksShownRef.current.has("edit")
                ? { hunks: reloadPlan.hunks, scroll: reloadPlan.editScroll }
                : null
            }
            onScrollSnapshot={(snapshot) => {
              editScrollRef.current = snapshot;
              rememberNow();
            }}
          />
        </div>
        {previewVisible ? (
          <>
            <div className="md-split__divider" aria-label={t("markdown.splitDivider")} {...split.dividerProps} />
            <div ref={setSplitScroll} className="md-scroll md-split__preview" onClick={locateFromPreview}>
              <div className="md-doc" style={docStyle} data-width={settings.docWidth}>
                {rendered ? (
                  <MarkdownContent dom={rendered.dom} nodeRef={setContentNodeRef} />
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </div>
      {contextMenu}
      {menuToastNode}
    </div>,
  );
}
