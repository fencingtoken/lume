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
import { FindPanel } from "./FindPanel";
import { useDraftPersistence, useFileSave } from "./useFileSave";
import { viewerMenuItems } from "./contextMenu";
import { goBack, goForward } from "@/features/navigation/navigation";
import { JsonTree } from "./json/JsonTreeView";
import { JsonErrorChip } from "./json/JsonErrorChip";
import { clearLineAnchor, codeFontStack, lineFromHash, loadLanguageForPath } from "./editor";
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
import { useReferences } from "./hooks/useReferences";
import { ReferencesPanel } from "./ReferencesPanel";
import { restoreReading, useReadingPersistence } from "./hooks/useReadingPosition";
import { recordEditorConfig, useEditorCompartmentSync } from "./hooks/useEditorCompartmentSync";
import { isOwnWrite, takeReloadPlan, useReloadBase } from "./hooks/useChangeHighlight";
import { setChangeMarks } from "./changeMarks";
import { useCodeBlame } from "./blame/useCodeBlame";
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
  const [findSeed, setFindSeed] = useState("");
  const [goLineOpen, setGoLineOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ line: number; nonce: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<EditorCompartments | null>(null);
  const anchorNonceRef = useRef(0);
  const suppressDirtyRef = useRef(false);
  const lastDocRef = useRef<string | null>(null);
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
    typeof content.content === "string" &&
    content.content.length > 0;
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
      return view.state.doc.toString();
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
      resetJson();
    },
  });

  useEditorUndoRedo(tab.id, viewRef, hostRef);

  const blame = useCodeBlame(tab, workspace, setToast);
  const createBlameExtension = blame.createExtension;

  const scheduleSymbols = useCodeSymbols({ path, tabId: tab.id, status, content, docVersion, viewRef });

  const onDocChanged = useCallback(
    (text: string) => {
      lastDocRef.current = text;
      if (suppressDirtyRef.current) return;
      useAppStore.getState().setTabDirty(tab.id, true);
      draft.schedule(text);
      scheduleJsonValidation(text);
      scheduleSymbols(text);
    },
    [tab.id, draft, scheduleJsonValidation, scheduleSymbols],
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
    const view = viewRef.current;
    let seed = "";
    if (view) {
      const selection = view.state.selection.main;
      if (!selection.empty) {
        const text = view.state.sliceDoc(selection.from, selection.to);
        if (text.length > 0 && text.length <= 160 && !text.includes("\n")) seed = text;
      }
    }
    setJsonMode("editor");
    setFindSeed(seed);
    setFindOpen(true);
    setGoLineOpen(false);
  }, []);

  const openGoToLine = useCallback(() => {
    setJsonMode("editor");
    setGoLineOpen(true);
    setFindOpen(false);
  }, []);

  const closePanels = useCallback(() => {
    setFindOpen(false);
    setGoLineOpen(false);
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
    if (typeof content.content !== "string" || content.content.length === 0) return;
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
        symbolCard,
        blame: createBlameExtension(),
        onDefinitionClick: (event, view) => definitionClickRef.current(event, view),
        onDocChanged: (text) => onDocChangedRef.current(text),
        onSave: () => void saveRef.current(),
        onFind: openFind,
        onGoToLine: openGoToLine,
        onClosePanels: closePanels,
        onFindReferences: () => findReferencesRef.current(),
        onGoToImplementation: () => implementationAtCursorRef.current(),
      }),
    });

    // A tab opened at a line (definition jump, search hit, #L42 link) paints
    // its first frame there instead of at line 1. The line-target effect then
    // adds the anchor flash without moving the scroll position.
    const mountLine = initialTargetLineRef.current ?? lineFromHash(window.location.hash);
    const hasLineTarget = mountLine != null;
    let mountState = state;
    let scrollTo: ReturnType<typeof lineTargetScroll> | undefined;
    if (mountLine != null) {
      const column = initialTargetLineRef.current != null ? initialTargetColumnRef.current : undefined;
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

    if (!hasLineTarget && !reloadPlan?.scrollTo) {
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
    targetLine,
    targetColumn,
    revealAt,
    jumpToLine,
  });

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

  const getView = useCallback(() => viewRef.current, []);

  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path);
  }, [path]);

  const copyLinkForLine = useCallback(
    async (line: number) => {
      if (!path) return;
      await copyText(path + "#L" + line);
      setToast(tRef.current("code.lineLinkCopied"));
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
    await copyText(path);
    setToast(tRef.current("code.copied"));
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

  const showEditor =
    status === "ready" &&
    content?.kind === "text" &&
    typeof content.content === "string" &&
    content.content.length > 0;
  // The floating toolbar sits at the top-right of the pane; a banner lives in
  // the same strip. Hide the toolbar while a banner is up so its actions are
  // always clickable (and the banner is not covered).
  const hasNotice =
    save.conflict ||
    save.phase === "error" ||
    (editable && Boolean(tab.externalChange) && Boolean(tab.dirty)) ||
    (status === "ready" && content?.kind === "text" && !editable && content.encoding !== "UTF-8");
  const totalLines = content?.lines && content.lines > 0 ? content.lines : 1;
  const fontStyle = {
    "--code-font-size": settings.codeFontSize + "px",
    "--code-font-family": codeFontStack(settings.codeFontFamily),
  } as React.CSSProperties;

  return (
    <div
      className="code-root"
      style={fontStyle}
      data-notice={hasNotice ? "true" : "false"}
      onMouseUp={handleNavigationButtons}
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
                className={clsx("code-editor", jsonMode === "tree" && "is-json-hidden")}
                ref={hostRef}
                inert={jsonMode === "tree"}
                aria-hidden={jsonMode === "tree" ? true : undefined}
                onContextMenu={handleContextMenu}
                onKeyDown={handleMenuKey}
              />
              {jsonMode === "tree" && jsonTree && jsonFlavor ? (
                <JsonTree model={jsonTree} flavor={jsonFlavor} onNotify={setToast} />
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
          />

          {jsonFlavor && jsonState.status === "invalid" && !findOpen && !goLineOpen ? (
            <JsonErrorChip error={jsonState.error} onJump={jumpToJsonError} />
          ) : null}

          {findOpen ? (
            <FindPanel
              initialQuery={findSeed}
              docVersion={docVersion}
              getView={getView}
              onClose={() => setFindOpen(false)}
            />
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
          {references ? (
            <ReferencesPanel state={references} onOpen={openReference} onClose={closeReferencesAndFocus} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
