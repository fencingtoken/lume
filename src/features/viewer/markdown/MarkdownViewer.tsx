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
import {
  AlertTriangle,
  Check,
  Code,
  ExternalLink,
  FileText,
  FileWarning,
  Link2,
  ListTree,
  MoveHorizontal,
  RefreshCw,
  Save,
  WrapText,
  X,
} from "lucide-react";
import type { DocWidth, FileContent, ViewerProps } from "@/types";
import { api, copyText, openPath, revealPath } from "@/lib/ipc";
import { takePrefetchedFile } from "@/lib/filePrefetch";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { bracketMatching, foldGutter } from "@codemirror/language";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from "@codemirror/commands";
import { openSearchPanel, search } from "@codemirror/search";
import {
  codeFontStack,
  codeHighlightExtension,
  codeTheme,
  multiCursorExtensions,
  loadLanguageForPath,
} from "@/features/viewer/code/editor";
import { useDraftPersistence, useFileSave } from "@/features/viewer/code/useFileSave";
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
import { highlightMarkdownSource } from "./highlight";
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
import "./markdown.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

type Mode = "rendered" | "source" | "edit";

interface SourceEditorProps {
  filePath: string;
  initialText: string;
  dark: boolean;
  lineNumbers: boolean;
  wordWrap: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onViewReady?: (view: EditorView | null) => void;
  /** Source line to reveal when the editor mounts (preview -> edit). */
  initialLine?: number;
}

/**
 * Editable CodeMirror source for Markdown. The viewer owns saving; this is only
 * the document surface, so it stays small and reuses the code viewer's theme,
 * highlight style and language loader.
 */
function MarkdownSourceEditor({
  filePath,
  initialText,
  dark,
  lineNumbers: showLineNumbers,
  wordWrap,
  onChange,
  onSave,
  onViewReady,
  initialLine,
}: SourceEditorProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<{
    theme: Compartment;
    wrap: Compartment;
    lineNumbers: Compartment;
    language: Compartment;
  } | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onViewReadyRef = useRef(onViewReady);
  onViewReadyRef.current = onViewReady;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const compartments = {
      theme: new Compartment(),
      wrap: new Compartment(),
      lineNumbers: new Compartment(),
      language: new Compartment(),
    };
    compartmentsRef.current = compartments;
    const state = EditorState.create({
      doc: initialText,
      extensions: [
        compartments.lineNumbers.of(showLineNumbers ? lineNumbers() : []),
        compartments.wrap.of(wordWrap ? EditorView.lineWrapping : []),
        compartments.theme.of(codeTheme(dark)),
        compartments.language.of([]),
        multiCursorExtensions,
        history(),
        search({ top: true }),
        EditorState.phrases.of({
          Find: t("viewer.find"),
          Replace: t("viewer.replace"),
          next: t("viewer.next"),
          previous: t("viewer.previous"),
          all: t("viewer.findAll"),
          "match case": t("viewer.matchCase"),
          regexp: t("viewer.regexp"),
          "by word": t("viewer.byWord"),
          replace: t("viewer.replace"),
          "replace all": t("viewer.replaceAll"),
          close: t("common.close"),
          "current match": t("viewer.currentMatch"),
        }),
        codeHighlightExtension,
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        bracketMatching(),
        foldGutter(),
        EditorView.contentAttributes.of({
          "aria-label": filePath.split("/").pop() ?? filePath,
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChangeRef.current(update.state.doc.toString());
        }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          {
            key: "Mod-f",
            run: (view) => {
              openSearchPanel(view);
              return true;
            },
          },
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    onViewReadyRef.current?.(view);
    if (initialLine && initialLine > 1) {
      const line = view.state.doc.line(
        Math.min(view.state.doc.lines, Math.max(1, Math.trunc(initialLine))),
      );
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: 28 }),
      });
    }
    view.focus();
    void loadLanguageForPath(filePath).then((language) => {
      if (language && viewRef.current === view) {
        view.dispatch({ effects: compartments.language.reconfigure(language) });
      }
    });
    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
      compartmentsRef.current = null;
      onViewReadyRef.current?.(null);
    };
    // The editor is created once per mount; theme/options reconfigure below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments) return;
    view.dispatch({ effects: compartments.theme.reconfigure(codeTheme(dark)) });
  }, [dark]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments) return;
    view.dispatch({
      effects: compartments.lineNumbers.reconfigure(showLineNumbers ? lineNumbers() : []),
    });
  }, [showLineNumbers]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments) return;
    view.dispatch({
      effects: compartments.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const handler = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command !== "undo" && command !== "redo") return;
      const view = viewRef.current;
      if (!view || !hostRef.current?.contains(document.activeElement)) return;
      (command === "undo" ? undo : redo)(view);
    };
    window.addEventListener("lume:editor-command", handler);
    return () => window.removeEventListener("lume:editor-command", handler);
  }, []);

  return <div className="md-source-editor" ref={hostRef} />;
}

/** Follows the resolved theme mode written by the shell's theme hook. */
function useDocumentDark(): boolean {
  const [dark, setDark] = useState<boolean>(
    () => typeof document === "undefined" || document.documentElement.dataset.mode !== "light",
  );
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setDark(root.dataset.mode !== "light");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-mode"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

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
  const initialMode: Mode = markdownDefaultMode === "edit" ? "edit" : "rendered";
  const [mode, setMode] = useState<Mode>(initialMode);
  const modeRef = useRef<Mode>(initialMode);
  const [linkCopied, setLinkCopied] = useState(false);
  const [editorText, setEditorText] = useState<string | null>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const latestTextRef = useRef<string | null>(null);
  const contentRef = useRef<string | null>(null);
  const draft = useDraftPersistence(tab.id);
  const sourceViewRef = useRef<EditorView | null>(null);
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

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const setContentNodeRef = useCallback((node: HTMLDivElement | null) => {
    setContentNode(node);
  }, []);
  const progressRef = useRef<HTMLSpanElement | null>(null);
  const saveTimer = useRef<number | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const linkTimer = useRef<number | null>(null);
  const restoredRef = useRef<string | null>(null);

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
  const editable =
    settings.editableText &&
    load.status === "ready" &&
    load.file.encoding === "UTF-8" &&
    !load.file.truncated;

  const rendered = useMemo(() => {
    if (!displayText || isEmpty) return null;
    return renderMarkdown(displayText, {
      lang,
      basePath: filePath,
      workspacePath: workspace.path,
    });
  }, [displayText, isEmpty, lang, filePath, workspace.path]);

  // Highlighting the whole file costs ~100 ms per 500 KB, so it waits until the
  // read-only source view is first shown; edit mode never shows it.
  const [sourceViewed, setSourceViewed] = useState(false);
  const sourceHtml = useMemo(() => {
    if (!sourceViewed || !displayText || isEmpty) return "";
    return highlightMarkdownSource(displayText);
  }, [sourceViewed, displayText, isEmpty]);

  const handleReloaded = useCallback(
    (file: FileContent) => {
      setLoad({ status: "ready", file });
      setEditorText(file.content ?? "");
      latestTextRef.current = file.content ?? "";
      contentRef.current = file.content ?? "";
      setEditorEpoch((value) => value + 1);
      draft.cancel();
    },
    [draft],
  );

  const save = useFileSave({
    tab,
    path: filePath,
    initialMtime: tab.savedMtime ?? (load.status === "ready" ? load.file.mtime : undefined),
    getText: () => latestTextRef.current ?? contentRef.current,
    onReload: handleReloaded,
  });

  const handleEditorChange = useCallback(
    (text: string) => {
      latestTextRef.current = text;
      useAppStore.getState().setTabDirty(tab.id, true);
      draft.schedule(text);
    },
    [tab.id, draft],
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

  const selectionText = mode === "edit" && sourceViewRef.current ? editorSelection() : domSelection();

  const copySelection = useCallback(() => {
    const text =
      mode === "edit" && sourceViewRef.current ? editorSelection() : domSelection();
    if (!text) return;
    void copyText(text).then(() => setMenuToast(t("common.copied")));
  }, [mode, editorSelection, domSelection, t]);

  const cutSelection = useCallback(() => {
    const view = sourceViewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    if (from === to) return;
    const text = view.state.sliceDoc(from, to);
    void copyText(text).then(() => {
      view.dispatch({ changes: { from, to, insert: "" } });
      view.focus();
    });
  }, []);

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
    const view = mode === "edit" ? sourceViewRef.current : null;
    if (view) {
      view.focus();
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      return;
    }
    const root =
      contentNode ??
      scrollRef.current?.querySelector<HTMLElement>(".md-source__pre") ??
      null;
    if (!root) return;
    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, [mode, contentNode]);

  const menuFind = useCallback(() => {
    const view = sourceViewRef.current;
    if (view) openSearchPanel(view);
  }, []);

  const contextMenu = menu ? (
    <Menu
      x={menu.x}
      y={menu.y}
      onClose={() => setMenu(null)}
      items={viewerMenuItems(t, {
        canEdit: mode === "edit" && editable,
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
        find: mode === "edit" && editable ? menuFind : undefined,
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
    const threshold =
      scroll.getBoundingClientRect().top + Math.min(120, Math.max(48, scroll.clientHeight * 0.18));
    let line = 1;
    for (const block of content.querySelectorAll<HTMLElement>("[data-source-line]")) {
      const value = Number(block.dataset.sourceLine);
      if (!Number.isFinite(value)) continue;
      if (block.getBoundingClientRect().top <= threshold) line = value;
      else break;
    }
    return line;
  }, [contentNode]);

  const switchMode = useCallback((next: Mode) => {
    const previous = modeRef.current;
    // Preview -> source/edit: keep the reader on the same paragraph instead of
    // dropping them at line 1.
    if (previous === "rendered" && next !== "rendered") {
      const line = renderedLineAtViewport();
      sourceStartLineRef.current = line;
      setSourceStartLine(line);
    }
    modeRef.current = next;
    // Leaving the editor commits the text for the preview/source view (and for
    // the outline) without re-rendering Markdown on every keystroke.
    if (previous === "edit" && latestTextRef.current !== null) setEditorText(latestTextRef.current);
    if (next === "source") setSourceViewed(true);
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

  // Turning the setting off while editing falls back to the read-only source.
  useEffect(() => {
    if (!settings.editableText && modeRef.current === "edit") switchMode("source");
  }, [settings.editableText, editable, switchMode]);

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
    useOutlineStore.getState().setActiveId(rendered.headings[0]?.id ?? null);
  }, [rendered, active]);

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

  const scrollToHeadingLocal = useCallback(
    (id: string) => {
      // Jumping from the outline while reading source should return to the
      // rendered document first. switchMode also commits unsaved edits, which
      // a bare setMode would leave out of the preview.
      if (modeRef.current !== "rendered") {
        switchModeRef.current("rendered");
        window.setTimeout(() => scrollToHeadingLocalRef.current(id), 120);
        return;
      }
      const container = scrollRef.current;
      if (!container) return;
      const target = findAnchorTarget(container, id);
      if (!target) return;
      const heading = target.dataset.heading;
      if (heading) useOutlineStore.getState().setActiveId(heading);
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        24;
      container.scrollTo({
        top: Math.max(0, top),
        behavior: reduceMotion ? "auto" : "smooth",
      });
      target.classList.add("is-target");
      window.setTimeout(() => target.classList.remove("is-target"), 1200);
    },
    [reduceMotion],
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
    }, 280);
  }, [tab.id]);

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
    const frame = requestAnimationFrame(() => {
      if (pending) {
        scrollToHeadingLocal(pending);
        return;
      }
      if (saved > 0) element.scrollTop = saved;
      onScroll();
    });
    return () => cancelAnimationFrame(frame);
  }, [load.status, mode, tab.id, filePath, scrollToHeadingLocal, onScroll]);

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
    if (!lineTargetKey || targetLine === null || !contentNode || load.status !== "ready" || mode !== "rendered") {
      return;
    }
    if (lineTargetRef.current === lineTargetKey) return;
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
  }, [contentNode, lineTargetKey, targetLine, load.status, mode]);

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
      if (id && useOutlineStore.getState().activeId !== id) {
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
    headings.forEach((heading) => observer.observe(heading));
    container.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, rendered, mode, contentNode]);

  // Mermaid ---------------------------------------------------------------
  useEffect(() => {
    if (mode !== "rendered" || !rendered || !contentNode) return;
    return attachMermaid(contentNode);
    // The document size re-runs the pass: diagram labels follow it.
  }, [mode, rendered, contentNode, settings.docFontSize]);

  // DOM behaviour (links, copy, images) ------------------------------------
  useMarkdownDom(contentNode, rendered?.html ?? "", { headingLink, onAnchor: scrollToHeadingLocal });

  // Toolbar actions --------------------------------------------------------
  useEffect(() => {
    return () => {
      if (linkTimer.current !== null) window.clearTimeout(linkTimer.current);
    };
  }, []);

  const handleCopyLink = useCallback(async () => {
    const activeId = useOutlineStore.getState().activeId;
    const url = activeId ? headingLink(activeId) : relPath;
    await copyText(url);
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
    };
    return style as unknown as CSSProperties;
  }, [measure, settings.docFontSize, settings.codeFontSize, settings.codeFontFamily]);

  const progressBar = <span ref={progressRef} className="md-progress__bar" />;

  const toolbar = (
    <div className="md-toolbar">
      <Segmented<Mode>
        className="md-toolbar__mode"
        size="sm"
        value={mode}
        onChange={switchMode}
        options={
          editable
            ? [
                { value: "rendered", label: t("edit.preview"), icon: FileText },
                { value: "edit", label: t("edit.edit"), icon: Code },
              ]
            : [
                { value: "rendered", label: t("markdown.rendered"), icon: FileText },
                { value: "source", label: t("markdown.source"), icon: Code },
              ]
        }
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
      className="md-viewer"
      data-code-font={settings.codeFontFamily}
      data-mode={mode}
      data-doc-width={settings.docWidth}
      data-table-wrap={settings.docTableWrap ? "true" : "false"}
      data-code-lines={settings.lineNumbers ? "true" : "false"}
    >
      <div className="md-progress" aria-hidden="true">
        {progressBar}
      </div>
      {toolbar}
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
  if (isEmpty && mode !== "edit") {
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
            <div
              ref={setContentNodeRef}
              className="md-content"
              dangerouslySetInnerHTML={{ __html: rendered.html }}
            />
          ) : null}
        </div>
        {contextMenu}
        {menuToastNode}
      </div>,
    );
  }

  // Source (read-only) and edit share a full-width pane: the old source view
  // was squeezed into the prose measure, which cut long lines on both sides.
  // The live text wins over the stored draft, which trails it by a 200 ms
  // debounce: a quick preview round trip must not drop the last keystrokes.
  const editorInitial =
    mode === "edit"
      ? latestTextRef.current ?? useAppStore.getState().drafts[tab.id] ?? displayText ?? ""
      : "";
  return shell(
    <div
      className="md-editor-pane"
      style={docStyle}
      onContextMenu={handleViewerContextMenu}
      onKeyDown={handleViewerMenuKey}
    >
      {saveNotice}
      <div className="md-editor-bar">
        <span className="md-editor-bar__path" title={filePath}>
          {relPath}
        </span>
        {tab.dirty ? <span className="md-editor-bar__dirty">{t("edit.unsaved")}</span> : null}
        <span className="md-toolbar__spacer" />
        {editable && mode === "edit" ? (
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
            <Button size="sm" variant="soft" disabled={!tab.dirty} onClick={() => void save.save()}>
              <LineIcon icon={Save} size={14} />
              {t("edit.save")}
            </Button>
          </>
        ) : null}
      </div>
      {mode === "edit" && editable ? (
        <MarkdownSourceEditor
          key={editorEpoch}
          filePath={filePath}
          initialText={editorInitial}
          initialLine={sourceStartLine}
          dark={dark}
          lineNumbers={settings.lineNumbers}
          wordWrap={settings.wordWrap}
          onChange={handleEditorChange}
          onSave={handleEditorSave}
          onViewReady={(view) => {
            sourceViewRef.current = view;
          }}
        />
      ) : (
        <div className="md-source md-source--full">
          <pre className="md-source__pre">
            <code className="hljs" dangerouslySetInnerHTML={{ __html: sourceHtml }} />
          </pre>
        </div>
      )}
      {contextMenu}
      {menuToastNode}
    </div>,
  );
}
