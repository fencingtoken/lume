import { useCallback, useEffect, useRef, useState } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { bracketMatching, foldGutter } from "@codemirror/language";
import { highlightSelectionMatches } from "@codemirror/search";
import clsx from "clsx";
import {
  AlertTriangle,
  Binary,
  Check,
  CornerDownLeft,
  ExternalLink,
  FileText,
  FileWarning,
  Hash,
  Link2,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api, copyText, openPath } from "@/lib/ipc";
import { formatBytes } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { TextField } from "@/ui/TextField";
import { FindPanel } from "./FindPanel";
import {
  buildLineAnchorDecorations,
  clampLine,
  clearLineAnchor,
  codeDecorationFields,
  codeFontStack,
  codeHighlightExtension,
  codeTheme,
  lineFromHash,
  loadLanguageForPath,
  setLineAnchor,
} from "./editor";
import "./code.css";

type LoadStatus = "loading" | "ready" | "error";

interface EditorCompartments {
  language: Compartment;
  theme: Compartment;
  lineNumbers: Compartment;
  wrap: Compartment;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

/** Follows the resolved theme mode written by the shell's theme hook. */
function useDocumentMode(): "light" | "dark" {
  const [mode, setMode] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.dataset.mode === "light" ? "light" : "dark",
  );
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setMode(root.dataset.mode === "light" ? "light" : "dark");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-mode"] });
    return () => observer.disconnect();
  }, []);
  return mode;
}

const SKELETON_WIDTHS = [36, 58, 44, 72, 26, 64, 49, 82, 33, 56, 70, 24, 61, 46, 76, 40, 53, 30, 67, 42, 57, 35];

function CodeSkeleton({ label }: { label: string }) {
  return (
    <div className="code-skeleton" aria-busy="true" aria-label={label} role="status">
      {SKELETON_WIDTHS.map((width, index) => (
        <div className="code-skeleton__row" key={index}>
          <span className="code-skeleton__gutter">{index + 1}</span>
          <span className="code-skeleton__line" style={{ width: width + "%" }} />
        </div>
      ))}
    </div>
  );
}

interface GoToLineProps {
  totalLines: number;
  onJump: (line: number) => void;
  onClose: () => void;
}

function GoToLine({ totalLines, onJump, onClose }: GoToLineProps) {
  const t = useT();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  function submit() {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setInvalid(true);
      return;
    }
    onJump(parsed);
  }

  return (
    <div className="code-goto" role="dialog" aria-label={t("code.goToLine")}>
      <TextField
        ref={inputRef}
        inputSize="sm"
        className={clsx("code-goto__field", invalid && "is-invalid")}
        placeholder={t("code.goToLinePlaceholder")}
        aria-label={t("code.goToLine")}
        value={value}
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        icon={<Hash size={13} />}
        trailing={<span className="code-goto__hint">{t("code.lineHint", { max: totalLines })}</span>}
        onChange={(event) => {
          setValue(event.target.value);
          setInvalid(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      />
      <IconButton
        icon={CornerDownLeft}
        size="sm"
        label={t("code.goToLine")}
        tip={t("code.goToLine")}
        onClick={submit}
      />
    </div>
  );
}

function restoreReading(view: EditorView, key: string): void {
  const saved = useAppStore.getState().reading[key];
  if (typeof saved !== "number" || saved <= 0) return;
  const scroller = view.scrollDOM;
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.min(saved, max);
}

export function CodeViewer({ tab }: ViewerProps) {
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

  const path = tab.target.kind === "file" ? tab.target.path : "";
  const targetLine = tab.target.kind === "file" ? tab.target.line : undefined;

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

  // Load the file whenever the path (or an explicit retry) changes.
  useEffect(() => {
    let cancelled = false;
    if (!path) {
      setContent(null);
      setError(tRef.current("code.unsupportedDesc"));
      setStatus("error");
      return;
    }
    setStatus("loading");
    setError(null);
    setContent(null);
    setFindOpen(false);
    setGoLineOpen(false);
    setAnchor(null);
    setToast(null);
    api
      .readFile(path)
      .then((result) => {
        if (cancelled) return;
        setContent(result);
        setStatus("ready");
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(errorMessage(reason));
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [path, retryToken]);

  const jumpToLine = useCallback((requested: number) => {
    const view = viewRef.current;
    if (!view) return;
    const lineNumber = clampLine(view.state, requested);
    const info = view.state.doc.line(lineNumber);
    view.dispatch({
      selection: { anchor: info.from },
      effects: [
        EditorView.scrollIntoView(info.from, { y: "center", yMargin: 40 }),
        setLineAnchor.of(buildLineAnchorDecorations(info.from)),
      ],
    });
    anchorNonceRef.current += 1;
    setAnchor({ line: lineNumber, nonce: anchorNonceRef.current });
  }, []);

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
    setFindSeed(seed);
    setFindOpen(true);
    setGoLineOpen(false);
  }, []);

  const openGoToLine = useCallback(() => {
    setGoLineOpen(true);
    setFindOpen(false);
  }, []);

  const closePanels = useCallback(() => {
    setFindOpen(false);
    setGoLineOpen(false);
    viewRef.current?.focus();
  }, []);

  // Create the read-only editor once the file content is available.
  useEffect(() => {
    if (status !== "ready" || !content || content.kind !== "text") return;
    if (typeof content.content !== "string" || content.content.length === 0) return;
    const host = hostRef.current;
    if (!host) return;

    const compartments: EditorCompartments = {
      language: new Compartment(),
      theme: new Compartment(),
      lineNumbers: new Compartment(),
      wrap: new Compartment(),
    };
    compartmentsRef.current = compartments;

    const initial = settingsRef.current;
    const state = EditorState.create({
      doc: content.content,
      extensions: [
        compartments.lineNumbers.of(initial.lineNumbers ? lineNumbers() : []),
        compartments.wrap.of(initial.wordWrap ? EditorView.lineWrapping : []),
        compartments.theme.of(codeTheme(modeRef.current === "dark")),
        compartments.language.of([]),
        codeHighlightExtension,
        codeDecorationFields,
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        // Highlight repeated text only for a real selection. Highlighting the word
        // under the cursor makes keywords look like they have a coloured shadow.
        highlightSelectionMatches({ highlightWordAroundCursor: false, wholeWords: true, maxMatches: 120 }),
        bracketMatching(),
        foldGutter(),
        EditorState.readOnly.of(true),
        EditorView.contentAttributes.of({
          "aria-label": tab.title,
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
        }),
        keymap.of([
          {
            key: "Mod-f",
            run: () => {
              openFind();
              return true;
            },
          },
          {
            key: "Mod-g",
            run: () => {
              openGoToLine();
              return true;
            },
          },
          {
            key: "Escape",
            run: () => {
              closePanels();
              return true;
            },
          },
        ]),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    const hasLineTarget = targetLine != null || lineFromHash(window.location.hash) != null;
    if (!hasLineTarget) {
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
  }, [status, content, path, tab.id, tab.title, targetLine, openFind, openGoToLine, closePanels]);

  // Persist the reading position, debounced, on every editor instance.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || docVersion === 0) return;
    const key = "reading:" + tab.id;
    let timer: number | null = null;
    const onScroll = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setReading(key, Math.round(view.scrollDOM.scrollTop));
      }, 200);
    };
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      if (timer !== null) {
        window.clearTimeout(timer);
        setReading(key, Math.round(view.scrollDOM.scrollTop));
      }
    };
  }, [docVersion, tab.id, setReading]);

  // Jump to the requested line whenever a tab is revealed with a line.
  useEffect(() => {
    if (docVersion === 0) return;
    const line = targetLine ?? lineFromHash(window.location.hash);
    if (line != null) jumpToLine(line);
  }, [docVersion, tab.revealToken, targetLine, jumpToLine]);

  // Support links like file://...#L42 while the viewer is already open.
  useEffect(() => {
    const onHashChange = () => {
      const line = lineFromHash(window.location.hash);
      if (line != null) jumpToLine(line);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [jumpToLine]);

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

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({
      effects: compartments.lineNumbers.reconfigure(settings.lineNumbers ? lineNumbers() : []),
    });
  }, [settings.lineNumbers, docVersion]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({
      effects: compartments.wrap.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
    });
  }, [settings.wordWrap, docVersion]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({ effects: compartments.theme.reconfigure(codeTheme(mode === "dark")) });
  }, [mode, docVersion]);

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

  const handleGoToLine = useCallback(
    (line: number) => {
      jumpToLine(line);
      setGoLineOpen(false);
      viewRef.current?.focus();
    },
    [jumpToLine],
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
  const totalLines = content?.lines && content.lines > 0 ? content.lines : 1;
  const fontStyle = {
    "--code-font-size": settings.codeFontSize + "px",
    "--code-font-family": codeFontStack(settings.codeFontFamily),
  } as React.CSSProperties;

  return (
    <div className="code-root" style={fontStyle}>
      {status === "ready" && content?.truncated ? (
        <div className="code-notice">
          <FileWarning size={15} className="code-notice__icon" />
          <div className="code-notice__text">
            <span className="code-notice__title">{t("code.largeFile")}</span>
            <span className="code-notice__desc">
              {t("code.largeFileDesc", {
                size: formatBytes(content.size),
                shown: formatBytes(content.content?.length ?? 0),
              })}
            </span>
          </div>
          <Button size="sm" variant="ghost" onClick={openDefaultApp}>
            <ExternalLink size={13} />
            {t("code.openExternal")}
          </Button>
        </div>
      ) : null}

      <div className="code-main">
        {status === "loading" ? <CodeSkeleton label={t("code.loading")} /> : null}

        {status === "error" ? (
          <div className="code-state">
            <EmptyState
              icon={AlertTriangle}
              title={t("code.error")}
              description={error ?? undefined}
              action={
                <div className="code-state__actions">
                  <Button size="sm" variant="soft" onClick={() => setRetryToken((value) => value + 1)}>
                    <RefreshCw size={13} />
                    {t("code.retry")}
                  </Button>
                  {path ? (
                    <Button size="sm" variant="ghost" onClick={openDefaultApp}>
                      <ExternalLink size={13} />
                      {t("code.openExternal")}
                    </Button>
                  ) : null}
                </div>
              }
            />
          </div>
        ) : null}

        {status === "ready" && content ? (
          showEditor ? (
            <div className="code-editor" ref={hostRef} />
          ) : content.kind === "binary" ? (
            <div className="code-state">
              <EmptyState
                icon={Binary}
                title={t("code.binaryFile")}
                description={t("code.binaryFileDesc", { size: formatBytes(content.size) })}
                action={
                  <div className="code-state__actions">
                    <Button size="sm" variant="soft" onClick={openDefaultApp}>
                      <ExternalLink size={13} />
                      {t("code.openExternal")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={copyPath}>
                      <Link2 size={13} />
                      {t("code.copyPath")}
                    </Button>
                  </div>
                }
              />
            </div>
          ) : content.kind === "text" ? (
            <div className="code-state">
              <EmptyState
                icon={FileText}
                title={t("code.emptyFile")}
                description={t("code.emptyFileDesc")}
                action={
                  <Button size="sm" variant="ghost" onClick={copyPath}>
                    <Link2 size={13} />
                    {t("code.copyPath")}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="code-state">
              <EmptyState
                icon={FileWarning}
                title={t("code.unsupported")}
                description={t("code.unsupportedDesc")}
                action={
                  <Button size="sm" variant="soft" onClick={openDefaultApp}>
                    <ExternalLink size={13} />
                    {t("code.openExternal")}
                  </Button>
                }
              />
            </div>
          )
        ) : null}
      </div>

      {showEditor ? (
        <>
          <div className={clsx("code-toolbar", (findOpen || goLineOpen) && "is-visible")}>
            <IconButton
              icon={Search}
              size="sm"
              label={t("code.find")}
              tip={t("code.find")}
              active={findOpen}
              onClick={openFind}
            />
            <IconButton
              icon={Hash}
              size="sm"
              label={t("code.goToLine")}
              tip={t("code.goToLine")}
              active={goLineOpen}
              onClick={openGoToLine}
            />
            <IconButton
              icon={WrapText}
              size="sm"
              label={t("code.wrap")}
              tip={t("code.wrap")}
              active={settings.wordWrap}
              aria-pressed={settings.wordWrap}
              onClick={toggleWrap}
            />
            <span className="code-toolbar__separator" aria-hidden="true" />
            <IconButton
              icon={Link2}
              size="sm"
              label={t("code.copyLineLink")}
              tip={t("code.copyLineLink")}
              onClick={copyLineLink}
            />
            <IconButton
              icon={ExternalLink}
              size="sm"
              label={t("code.openExternal")}
              tip={t("code.openExternal")}
              onClick={openDefaultApp}
            />
          </div>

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
              <Link2 size={11} />
            </button>
          ) : null}

          {toast ? (
            <div className="code-toast" role="status">
              <Check size={13} />
              <span>{toast}</span>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
