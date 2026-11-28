import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import clsx from "clsx";
import { Check, Link2 } from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { copyText, openPath, revealPath } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { Menu } from "@/ui/Menu";
import { useDraftPersistence, useFileSave } from "./useFileSave";
import { viewerMenuItems } from "./contextMenu";
import { goBack, goForward } from "@/features/navigation/navigation";
import { JsonTree } from "./json/JsonTreeView";
import { DataTableView } from "./table/DataTableView";
import { parseTabularText, tabularFlavorForPath } from "./table/tableData";
import { JsonErrorChip } from "./json/JsonErrorChip";
import { clearLineAnchor, codeFontStack, lineFromHash, loadLanguageForPath } from "./editor";
import { fileEol, serializeEol } from "./editorHabits";
import { openFind as openFindPanel } from "./editorKeys";
import {
  codeEditorExtensions,
  codeSymbolCard,
  createCompartments,
  type EditorCompartments,
} from "./codeExtensions";
import { locationCandidate } from "./definitionCandidates";
import { CodeSkeleton } from "./CodeSkeleton";
import { GoToLine } from "./GoToLine";
import { CodeNotices } from "./CodeNotices";
import { CodeErrorState, CodeFileState } from "./CodeStates";
import { CodeToolbar } from "./CodeToolbar";
import { DefinitionMenu } from "./DefinitionMenu";
import { useDocumentMode } from "./hooks/useDocumentMode";
import { useDefinitionHintReset, useDefinitionJump } from "./hooks/useDefinitionJump";
import { useJsonEditorSync, useJsonTools } from "./hooks/useJsonTools";
import { useCodeFileLoad } from "./hooks/useCodeFileLoad";
import { useEditorUndoRedo } from "./hooks/useEditorUndoRedo";
import { useCodeSymbols } from "./hooks/useCodeSymbols";
import {
  lineTargetScroll,
  lineTargetSelection,
  useCodeNavigation,
  useLineTargetReveal,
  type OriginAt,
  type RevealAt,
} from "./hooks/useCodeNavigation";
import { useCodeContextMenu } from "./hooks/useCodeContextMenu";
import { useToolbarReveal } from "./hooks/useToolbarReveal";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import { useReferences } from "./hooks/useReferences";
import { ReferencesPanel } from "./ReferencesPanel";
import { restoreReading, useReadingPersistence } from "./hooks/useReadingPosition";
import {
  applyRestoredView,
  restoreSelection,
  useRestoredView,
  useSessionViewState,
} from "./hooks/useSessionViewState";
import { recordEditorConfig, useEditorCompartmentSync } from "./hooks/useEditorCompartmentSync";
import { isOwnWrite, takeReloadPlan, useReloadBase } from "./hooks/useChangeHighlight";
import { setChangeMarks } from "./changeMarks";
import { useCodeBlame } from "./blame/useCodeBlame";
import { gitGutterExtension } from "./gitGutter";
import { useGitGutter } from "./hooks/useGitGutter";
import { GitGutterPopover } from "./GitGutterPopover";
import { blameMenuActions } from "./blame/menu";
import { blameReasonKey } from "./blame/host";
import type { CodeRevision } from "./hooks/useCodeFileLoad";
import "./code.css";
import { LineIcon } from "@/ui/icon";

type LoadStatus = "loading" | "ready" | "error";

export function CodeViewer({ tab, workspace }: ViewerProps) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;

  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const setReading = useAppStore((state) => state.setReading);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const mode = useDocumentMode();
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // A revision tab (file-rev) shows the file as it was in one commit; it keeps
  // the worktree path for the language, symbols and copy actions.
  const path = tab.target.kind === "file" || tab.target.kind === "file-rev" ? tab.target.path : "";
  const targetLine = tab.target.kind === "file" || tab.target.kind === "file-rev" ? tab.target.line : undefined;
  const targetColumn = tab.target.kind === "file" ? tab.target.column : undefined;
  const revisionTarget = tab.target.kind === "file-rev" ? tab.target : null;
  const revision: CodeRevision | null = useMemo(
    () =>
      revisionTarget
        ? { rootPath: revisionTarget.rootPath, relPath: revisionTarget.relPath, rev: revisionTarget.rev }
        : null,
    [revisionTarget?.rootPath, revisionTarget?.relPath, revisionTarget?.rev],
  );
  // Path-keyed cursor/scroll/folds. A live line target (revealToken !== 0)
  // still wins; a tab restored from the session restores its saved view.
  const restoreView = useRestoredView(path, tab.revealToken, tab.target.kind === "file");
  // Captured for the one-time editor mount decision. Reading the live state
  // here would recreate the editor when a line target is consumed.
  const initialTargetLineRef = useRef(targetLine);
  const initialTargetColumnRef = useRef(targetColumn);
  // Fixed per instance (the viewer is keyed by reloadToken). The mtime the tab
  // recorded before this load tells a reader's own write from an external one.
  const reloadTokenRef = useRef(tab.reloadToken ?? 0);
  const mountSavedMtimeRef = useRef(tab.savedMtime);

  const [status, setStatus] = useState<LoadStatus>("loading");
  const [content, setContent] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [docVersion, setDocVersion] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [goLineOpen, setGoLineOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ line: number; nonce: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<EditorCompartments | null>(null);
  const anchorNonceRef = useRef(0);
  const suppressDirtyRef = useRef(false);
  const lastDocRef = useRef<string | null>(null);
  // CodeMirror stores LF internally; remember the file's EOL for saving.
  const eolRef = useRef<"\n" | "\r\n">("\n");
  // Filled by useCodeNavigation on every render; read by definition jumps.
  const revealAtRef = useRef<RevealAt>(() => {});
  const originAtRef = useRef<OriginAt>(() => null);

  const {
    definitionMenu,
    setDefinitionMenu,
    definitionMenuOpenRef,
    providerRef,
    definitionClickRef,
    navigateRef,
    navigateToCandidate,
    goToImplementationAt,
    implementationAtCursorRef,
  } = useDefinitionJump({ path, workspace, viewRef, tRef, setToast, revealAtRef, originAtRef });

  const editable =
    settings.editableText &&
    !tab.external &&
    revision === null &&
    content?.kind === "text" &&
    !content.truncated &&
    content.encoding === "UTF-8" &&
    typeof content.content === "string";
  const editableRef = useRef(editable);
  editableRef.current = editable;

  const draft = useDraftPersistence(tab.id);

  const handleReloaded = useCallback((file: FileContent) => {
    setContent(file);
    setStatus("ready");
    setError(null);
  }, []);

  const save = useFileSave({
    tab,
    path,
    initialMtime: tab.savedMtime ?? content?.mtime,
    getText: () => {
      const view = viewRef.current;
      if (!view || !editableRef.current) return null;
      // Keep the file's original line endings and trailing newline.
      return serializeEol(view.state.doc.toString(), eolRef.current);
    },
    onReload: handleReloaded,
  });
  const saveRef = useRef(save.save);
  saveRef.current = save.save;

  const json = useJsonTools({
    path,
    viewRef,
    editableRef,
    tRef,
    setToast,
    setFindOpen,
    setGoLineOpen,
    setAnchor,
    anchorNonceRef,
  });
  const { jsonFlavor, jsonMode, setJsonMode, jsonState, resetJson, scheduleJsonValidation, jumpToJsonError } =
    json;
  const tabularFlavor = tabularFlavorForPath(path);
  const [tableMode, setTableMode] = useState(false);
  const [liveTabularText, setLiveTabularText] = useState<string | null>(null);
  const tabularModel = useMemo(() => {
    if (!tabularFlavor || !tableMode) return null;
    const raw = liveTabularText ?? viewRef.current?.state.doc.toString() ?? content?.content ?? "";
    return parseTabularText(raw, tabularFlavor);
  }, [tabularFlavor, tableMode, liveTabularText, content?.content, docVersion]);

  useCodeFileLoad({
    path,
    revision,
    tabId: tab.id,
    retryToken,
    tRef,
    lastDocRef,
    setStatus,
    setContent,
    setError,
    onReset: () => {
      setFindOpen(false);
      setGoLineOpen(false);
      setAnchor(null);
      setToast(null);
      setTableMode(false);
      setLiveTabularText(null);
      resetJson();
    },
  });

  useEditorUndoRedo(tab.id, viewRef, hostRef);

  // Keep the path-keyed view (cursor, scroll, folds) current. Declared before
  // the mount effect so its cleanup writes the final position while the view
  // still exists.
  useSessionViewState({
    path,
    enabled: tab.target.kind === "file",
    viewRef,
    docVersion,
  });

  const blame = useCodeBlame(tab, workspace, setToast);
  const createBlameExtension = blame.createExtension;
  const gitGutter = useGitGutter(tab, workspace, status, docVersion, viewRef);
  const onClickGitHunkRef = useRef(gitGutter.onClickHunk);
  onClickGitHunkRef.current = gitGutter.onClickHunk;

  const scheduleSymbols = useCodeSymbols({ path, tabId: tab.id, status, content, docVersion, viewRef });

  const onDocChanged = useCallback(
    (text: string) => {
      lastDocRef.current = text;
      if (suppressDirtyRef.current) return;
      useAppStore.getState().setTabDirty(tab.id, true);
      draft.schedule(text);
      if (tabularFlavor) setLiveTabularText(text);
      scheduleJsonValidation(text);
      scheduleSymbols(text);
      gitGutter.scheduleUpdate();
    },
    [tab.id, draft, scheduleJsonValidation, scheduleSymbols, tabularFlavor, gitGutter],
  );
  const onDocChangedRef = useRef(onDocChanged);
  onDocChangedRef.current = onDocChanged;

  useDefinitionHintReset(viewRef);

  const { revealAt, jumpToLine, recordOrigin } = useCodeNavigation({
    path,
    tabId: tab.id,
    workspaceId: tab.workspaceId,
    external: tab.external,
    viewRef,
    setAnchor,
    anchorNonceRef,
    revealAtRef,
    originAtRef,
  });

  const openFind = useCallback(() => {
    if (tableMode) return;
    setJsonMode("editor");
    setGoLineOpen(false);
    const view = viewRef.current;
    if (view) openFindPanel(view);
    setFindOpen(true);
  }, [setJsonMode]);

  const openGoToLine = useCallback(() => {
    setTableMode(false);
    setJsonMode("editor");
    setGoLineOpen(true);
    setFindOpen(false);
  }, []);

  useViewerFindTrigger(rootRef, openFind, status === "ready" && !tableMode);

  const closePanels = useCallback(() => {
    setFindOpen(false);
    setGoLineOpen(false);
    gitGutter.closePopover();
    viewRef.current?.focus();
  }, []);

  const contextMenu = useCodeContextMenu({ path, workspace, viewRef, tRef, setToast });
  const {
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
  } = contextMenu;

  // Semantic Find All References (Go); other languages keep the text search.
  const { references, referencesOpenRef, referencesAt, openReference, closeReferences } = useReferences({
    path,
    viewRef,
    providerRef,
    tRef,
    setToast,
    originAtRef,
    navigateToCandidate,
    textSearch: findReferences,
  });
  semanticReferencesRef.current = referencesAt;
  const closeReferencesAndFocus = useCallback(() => {
    closeReferences();
    viewRef.current?.focus();
  }, [closeReferences]);

  // Create the read-only editor once the file content is available.
  useEffect(() => {
    if (status !== "ready" || !content || content.kind !== "text") return;
    if (typeof content.content !== "string") return;
    // Empty files mount only when editable (see showEditor below).
    if (content.content.length === 0 && !editableRef.current) return;
    const host = hostRef.current;
    if (!host) return;

    const compartments = createCompartments();
    compartmentsRef.current = compartments;

    // Cmd / Ctrl + hover card, for languages whose provider describes symbols.
    const symbolCard = providerRef.current?.hover
      ? codeSymbolCard({
            path,
          providerRef,
          open: (location, offset) =>
            navigateRef.current(locationCandidate(location), originAtRef.current(offset)),
          blocked: () =>
            definitionMenuOpenRef.current || contextMenuOpenRef.current || referencesOpenRef.current,
          labels: () => ({
            openDefinition: tRef.current("code.hover.openDefinition"),
            approximate: tRef.current("code.hover.approximate"),
          }),
        })
      : [];

    eolRef.current = fileEol(content.content);
    const initial = settingsRef.current;
    const storedDraft = useAppStore.getState().drafts[tab.id];
    const initialDoc = typeof storedDraft === "string" ? storedDraft : content.content;
    lastDocRef.current = initialDoc;
    const state = EditorState.create({
      doc: initialDoc,
      extensions: codeEditorExtensions({
          compartments,
          lineNumbers: initial.lineNumbers,
          wordWrap: initial.wordWrap,
          dark: modeRef.current === "dark",
          editable,
          ariaLabel: tab.title,
          path,
          text: content.content,
          t: (key, params) => tRef.current(key, params),
          onFindPanelChange: setFindOpen,
          symbolCard,
          blame: createBlameExtension(),
          gitGutter: gitGutterExtension((hunk, rect) => onClickGitHunkRef.current(hunk, rect)),
          onDefinitionClick: (event, view) => definitionClickRef.current(event, view),
          onDocChanged: (text) => onDocChangedRef.current(text),
          onSave: () => void saveRef.current(),
          onGoToLine: openGoToLine,
          onClosePanels: closePanels,
          onFindReferences: () => findReferencesRef.current(),
          onGoToImplementation: () => implementationAtCursorRef.current(),
        }),
    });

    // A tab opened at a line (definition jump, search hit, #L42 link) paints
    // its first frame there instead of at line 1. The line-target effect then
    // adds the anchor flash without moving the scroll position.
    //
    // A restored tab is the other case: its persisted target line is stale
    // (it was a jump from the previous session), so the saved cursor wins and
    // the line is consumed below. A live target (revealToken !== 0) always wins.
    const restore = restoreView;
    const staleLineTarget = tab.target.kind === "file" && tab.revealToken === 0;
    const requestedLine = staleLineTarget ? undefined : initialTargetLineRef.current;
    const mountLine = restore ? restore.line : (requestedLine ?? lineFromHash(window.location.hash));
    const hasLineTarget = mountLine != null && !restore;
    let mountState = state;
    let scrollTo: ReturnType<typeof lineTargetScroll> | undefined;
    if (restore) {
      mountState = state.update({ selection: EditorSelection.create([restoreSelection(state, restore)]) }).state;
    } else if (mountLine != null) {
      const column = requestedLine != null ? initialTargetColumnRef.current : undefined;
      const { range } = lineTargetSelection(state, mountLine, column);
      mountState = state.update({ selection: EditorSelection.create([range]) }).state;
      scrollTo = lineTargetScroll(range);
    }

    // External reload: keep the reader on the line they were reading and mark
    // what changed. A restored draft or a line target wins over both.
    const reloadPlan =
      typeof storedDraft !== "string" && !hasLineTarget
        ? takeReloadPlan(tab.id, reloadTokenRef.current, state.doc, isOwnWrite(content.mtime, mountSavedMtimeRef.current, tab))
        : null;
    if (reloadPlan?.scrollTo) scrollTo = reloadPlan.scrollTo;
    // The reader keeps their cursors and selections across the reload.
    if (reloadPlan?.selection) mountState = mountState.update({ selection: reloadPlan.selection }).state;

    const view = new EditorView({ state: mountState, parent: host, scrollTo });
    viewRef.current = view;
    recordEditorConfig(view, {
      lineNumbers: initial.lineNumbers,
      wordWrap: initial.wordWrap,
      mode: modeRef.current,
    });
    if (reloadPlan?.hunks && reloadPlan.hunks.length > 0) {
      view.dispatch({ effects: setChangeMarks.of(reloadPlan.hunks) });
    }

    if (restore) {
      // Drop the session's stale jump target so later mounts stay on the
      // saved position; the reading map is only a fallback for old sessions
      // that predate the path-keyed view state.
      if (initialTargetLineRef.current != null) useAppStore.getState().consumeLineTarget(tab.id);
      if (!reloadPlan?.scrollTo && !reloadPlan?.selection) applyRestoredView(view, restore);
    } else if (!hasLineTarget && !reloadPlan?.scrollTo) {
      window.requestAnimationFrame(() => {
        if (viewRef.current === view) restoreReading(view, "reading:" + tab.id);
      });
    }

    let cancelled = false;
    void loadLanguageForPath(path).then((language) => {
      if (cancelled || !language) return;
      const current = viewRef.current;
      if (!current) return;
      current.dispatch({ effects: compartments.language.reconfigure(language) });
    });

    setDocVersion((value) => value + 1);

    return () => {
      cancelled = true;
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
      compartmentsRef.current = null;
    };
  }, [status, content, path, tab.id, tab.title, editable, openFind, openGoToLine, closePanels, createBlameExtension]);

  const jsonTree = useJsonEditorSync({ json, status, content, docVersion, viewRef });

  useReadingPersistence(viewRef, docVersion, tab.id, setReading);
  useReloadBase(viewRef, docVersion, tab.id, reloadTokenRef.current);

  useLineTargetReveal({
    tabId: tab.id,
    docVersion,
    revealToken: tab.revealToken,
    // A restored tab reads its saved cursor instead of the session's old jump
    // target; the mount effect already consumed that target.
    targetLine: restoreView || (tab.target.kind === "file" && tab.revealToken === 0) ? undefined : targetLine,
    targetColumn,
    revealAt,
    jumpToLine,
  });

  // A session-restored tab (revealToken 0) keeps a stale jump target from the
  // last run; drop it so it cannot override the saved view on the next mount
  // or ship back to the state file.
  useEffect(() => {
    if (tab.target.kind !== "file" || tab.revealToken !== 0 || tab.target.line === undefined) return;
    useAppStore.getState().consumeLineTarget(tab.id);
  }, [tab.id, tab.revealToken, tab.target]);

  // Fade the anchor hint out after a few seconds.
  useEffect(() => {
    if (!anchor) return;
    const timer = window.setTimeout(() => {
      setAnchor(null);
      const view = viewRef.current;
      if (view) clearLineAnchor(view);
    }, 4200);
    return () => window.clearTimeout(timer);
  }, [anchor]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 1900);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEditorCompartmentSync({
    viewRef,
    compartmentsRef,
    docVersion,
    lineNumbers: settings.lineNumbers,
    wordWrap: settings.wordWrap,
    mode,
  });

  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path);
  }, [path]);

  const copyLinkForLine = useCallback(
    async (line: number) => {
      if (!path) return;
      const ok = await copyText(path + "#L" + line);
      setToast(tRef.current(ok ? "code.lineLinkCopied" : "common.copyFailed"));
    },
    [path],
  );

  const copyLineLink = useCallback(() => {
    const view = viewRef.current;
    const line = view ? view.state.doc.lineAt(view.state.selection.main.head).number : (targetLine ?? 1);
    void copyLinkForLine(line);
  }, [copyLinkForLine, targetLine]);

  const copyPath = useCallback(async () => {
    if (!path) return;
    const ok = await copyText(path);
    setToast(tRef.current(ok ? "code.copied" : "common.copyFailed"));
  }, [path]);

  const toggleWrap = useCallback(() => {
    updateSettings({ wordWrap: !settingsRef.current.wordWrap });
  }, [updateSettings]);

  // Mouse back / forward buttons (3 / 4) inside the viewer, as in VS Code.
  const handleNavigationButtons = useCallback((event: ReactMouseEvent) => {
    if (event.button === 3) {
      event.preventDefault();
      goBack();
    } else if (event.button === 4) {
      event.preventDefault();
      goForward();
    }
  }, []);

  const copyRelativePath = useCallback(() => {
    if (tab.target.kind === "file" || tab.target.kind === "file-rev") void copyText(tab.target.relPath);
  }, [tab.target]);

  const revealInFinder = useCallback(() => {
    if (path) void revealPath(path);
  }, [path]);

  const handleGoToLine = useCallback(
    (line: number) => {
      recordOrigin();
      jumpToLine(line);
      setGoLineOpen(false);
      viewRef.current?.focus();
    },
    [jumpToLine, recordOrigin],
  );

  const closeGoToLine = useCallback(() => {
    setGoLineOpen(false);
    viewRef.current?.focus();
  }, []);

  // An empty file still gets the editor when it can be edited (a file just
  // created from the tree must be fillable); read-only empty files keep the
  // "empty file" state.
  const showEditor =
    status === "ready" &&
    content?.kind === "text" &&
    typeof content.content === "string" &&
    (content.content.length > 0 || editable);
  // The floating toolbar sits at the top-right of the pane; a banner lives in
  // the same strip. Hide the toolbar while a banner is up so its actions are
  // always clickable (and the banner is not covered).
  const hasNotice =
    save.conflict ||
    save.phase === "error" ||
    (editable && Boolean(tab.externalChange) && Boolean(tab.dirty)) ||
    (status === "ready" && content?.kind === "text" && !editable && content.encoding !== "UTF-8");
  const totalLines = content?.lines && content.lines > 0 ? content.lines : 1;
  const toolbarReveal = useToolbarReveal();
  const fontStyle = {
    "--code-font-size": settings.codeFontSize + "px",
    "--code-font-family": codeFontStack(settings.codeFontFamily),
  } as React.CSSProperties;

  return (
    <div
      ref={rootRef}
      className="code-root"
      style={fontStyle}
      data-notice={hasNotice ? "true" : "false"}
      onMouseUp={handleNavigationButtons}
      onPointerMove={toolbarReveal.onPointerMove}
      onPointerLeave={toolbarReveal.onPointerLeave}
    >
      <CodeNotices
        tab={tab}
        status={status}
        content={content}
        editable={editable}
        save={save}
        onOpenExternal={openDefaultApp}
      />

      <div className="code-main">
        {status === "loading" ? <CodeSkeleton label={t("code.loading")} /> : null}

        {status === "error" ? (
          <CodeErrorState
            path={path}
            error={error}
            onRetry={() => setRetryToken((value) => value + 1)}
            onOpenExternal={openDefaultApp}
          />
        ) : null}

        {status === "ready" && content ? (
          showEditor ? (
            <>
              <div
                className={clsx("code-editor", (jsonMode === "tree" || tableMode) && "is-json-hidden")}
                ref={hostRef}
                inert={jsonMode === "tree" || tableMode}
                aria-hidden={jsonMode === "tree" || tableMode ? true : undefined}
                onContextMenu={handleContextMenu}
                onKeyDown={handleMenuKey}
              />
              {jsonMode === "tree" && jsonTree && jsonFlavor ? (
                <JsonTree model={jsonTree} flavor={jsonFlavor} onNotify={setToast} />
              ) : null}
              {tableMode && tabularModel ? (
                <DataTableView
                  model={tabularModel}
                  onJumpToLine={(line) => {
                    setTableMode(false);
                    window.requestAnimationFrame(() => {
                      jumpToLine(line);
                      viewRef.current?.focus();
                    });
                  }}
                />
              ) : null}
            </>
          ) : (
            <CodeFileState content={content} onOpenExternal={openDefaultApp} onCopyPath={copyPath} />
          )
        ) : null}
      </div>

      {showEditor ? (
        <>
          <CodeToolbar
            editable={editable}
            dirty={Boolean(tab.dirty)}
            savePhase={save.phase}
            findOpen={findOpen}
            goLineOpen={goLineOpen}
            wordWrap={settings.wordWrap}
            json={json}
            onSave={() => void save.save()}
            onFind={openFind}
            onOpenGoToLine={openGoToLine}
            onCloseGoToLine={closeGoToLine}
            onToggleWrap={toggleWrap}
            onCopyLineLink={copyLineLink}
            onOpenExternal={openDefaultApp}
            blame={{
              open: blame.open,
              disabledReason: blame.reason ? t(blameReasonKey(blame.reason)) : null,
              onToggle: blame.toggle,
            }}
            tabular={
              tabularFlavor
                ? {
                    active: tableMode,
                    onToggle: () => {
                      setFindOpen(false);
                      setGoLineOpen(false);
                      setTableMode((v) => !v);
                    },
                  }
                : undefined
            }
          />

          {jsonFlavor && jsonState.status === "invalid" && !findOpen && !goLineOpen ? (
            <JsonErrorChip error={jsonState.error} onJump={jumpToJsonError} />
          ) : null}

          {goLineOpen ? (
            <GoToLine totalLines={totalLines} onJump={handleGoToLine} onClose={closeGoToLine} />
          ) : null}

          {anchor ? (
            <button
              type="button"
              className="code-line-badge"
              onClick={() => void copyLinkForLine(anchor.line)}
              title={t("code.copyLineLink")}
            >
              <span>{t("code.line", { n: anchor.line })}</span>
              <LineIcon icon={Link2} size={12} />
            </button>
          ) : null}

          {toast ? (
            <div className="code-toast" role="status">
              <LineIcon icon={Check} size={14} />
              <span>{toast}</span>
            </div>
          ) : null}

          {definitionMenu ? (
            <DefinitionMenu
              menu={definitionMenu}
              onNavigate={navigateToCandidate}
              onClose={() => setDefinitionMenu(null)}
            />
          ) : null}
          {menu ? (
            <Menu
              x={menu.x}
              y={menu.y}
              onClose={() => setMenu(null)}
              items={viewerMenuItems(t, {
                canEdit: editable && viewRef.current !== null,
                selectionText: getSelectionText(),
                copy: copySelection,
                cut: cutSelection,
                paste: () => void pasteClipboard(),
                selectAll: selectAllText,
                copyPath: () => void copyPath(),
                copyRelativePath,
                reveal: revealInFinder,
                openExternal: openDefaultApp,
                find: openFind,
                goToLine: openGoToLine,
                findReferences:
                  menu.reference && canSearchWorkspace ? () => findReferencesFromMenu(menu) : undefined,
                goToImplementation:
                  menu.reference && menu.pos != null && providerRef.current?.implementations
                    ? () => goToImplementationAt(menu.pos as number, { x: menu.x, y: menu.y })
                    : undefined,
                blame: blameMenuActions(viewRef.current, menu.pos ?? null, blame.open, blame.reason === null, blame.toggle),
              })}
            />
          ) : null}
          {gitGutter.popover ? (
            <GitGutterPopover
              state={gitGutter.popover}
              workspaceId={workspace.id}
              onClose={gitGutter.closePopover}
            />
          ) : null}
          {references ? (
            <ReferencesPanel state={references} onOpen={openReference} onClose={closeReferencesAndFocus} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
