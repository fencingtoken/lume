import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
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
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from "@codemirror/commands";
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
  Save,
  Search,
  ShieldAlert,
  WrapText,
  X,
} from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { isMac, isTauri } from "@/lib/platform";
import { api, copyText, openPath, revealPath } from "@/lib/ipc";
import { rootsOf } from "@/store/appStore";
import type { SearchHit } from "@/types";
import { takePrefetchedFile } from "@/lib/filePrefetch";
import { formatBytes } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Menu } from "@/ui/Menu";
import { TextField } from "@/ui/TextField";
import { FindPanel } from "./FindPanel";
import { errorMessage, useDraftPersistence, useFileSave } from "./useFileSave";
import { readClipboard, viewerMenuItems } from "./contextMenu";
import { jsonFlavorForPath, type JsonFlavor } from "./json/jsonFlavor";
import { useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import {
  declarationPattern,
  extractCodeSymbols,
  findLocalDeclaration,
  parseGoImportEntries,
  parseGoImports,
  parsePythonImports,
} from "./symbols";
import { JsonToolbarGroup } from "./json/JsonToolbar";
import { JsonTree } from "./json/JsonTreeView";
import { buildJsonTree, type JsonTreeModel } from "./json/jsonTree";
import {
  formatJsonText,
  minifyJsonText,
  parseJsonText,
  type JsonValidation,
} from "./json/jsonUtils";
import {
  buildLineAnchorDecorations,
  clampLine,
  clearLineAnchor,
  codeDecorationFields,
  clearDefinitionHint,
  definitionHintExtension,
  codeFontStack,
  codeHighlightExtension,
  multiCursorExtensions,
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

interface DefinitionCandidate {
  path: string;
  line: number;
  label: string;
  external: boolean;
}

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

  const path = tab.target.kind === "file" ? tab.target.path : "";
  const targetLine = tab.target.kind === "file" ? tab.target.line : undefined;
  // Captured for the one-time editor mount decision. Reading the live state
  // here would recreate the editor when a line target is consumed.
  const initialTargetLineRef = useRef(targetLine);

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
  const [definitionMenu, setDefinitionMenu] = useState<{
    x: number;
    y: number;
    hits: DefinitionCandidate[];
  } | null>(null);
  const definitionClickRef = useRef<(event: MouseEvent, view: EditorView) => boolean>(() => false);

  const jsonFlavor = jsonFlavorForPath(path);
  const jsonFlavorRef = useRef<JsonFlavor | null>(jsonFlavor);
  jsonFlavorRef.current = jsonFlavor;
  const [jsonMode, setJsonMode] = useState<"editor" | "tree">("editor");
  const [jsonState, setJsonState] = useState<JsonValidation>({ status: "unknown", text: "" });
  const jsonTimerRef = useRef<number | null>(null);
  const symbolTimerRef = useRef<number | null>(null);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<EditorCompartments | null>(null);
  const anchorNonceRef = useRef(0);
  const suppressDirtyRef = useRef(false);
  const lastDocRef = useRef<string | null>(null);

  const editable =
    settings.editableText &&
    !tab.external &&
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

  const validateJsonText = useCallback((text: string) => {
    const flavor = jsonFlavorRef.current;
    if (!flavor) return;
    const parsed = parseJsonText(text, flavor);
    setJsonState(
      parsed.ok
        ? { status: "valid", text, value: parsed.value }
        : { status: "invalid", text, error: parsed.error },
    );
  }, []);

  // Validation runs on load and after a short quiet period while typing, so
  // the status chip never flickers on every keystroke.
  const scheduleJsonValidation = useCallback(
    (text: string) => {
      if (!jsonFlavorRef.current) return;
      if (jsonTimerRef.current !== null) window.clearTimeout(jsonTimerRef.current);
      jsonTimerRef.current = window.setTimeout(() => {
        jsonTimerRef.current = null;
        validateJsonText(text);
      }, 240);
    },
    [validateJsonText],
  );

  useEffect(() => {
    return () => {
      if (jsonTimerRef.current !== null) {
        window.clearTimeout(jsonTimerRef.current);
        jsonTimerRef.current = null;
      }
    };
  }, []);

  const publishSymbols = useCallback(
    (text: string) => {
      if (!path) {
        useOutlineStore.getState().clearCodeSymbols(tab.id);
        return;
      }
      useOutlineStore.getState().setCodeSymbols(tab.id, extractCodeSymbols(path, text));
    },
    [path, tab.id],
  );

  const scheduleSymbols = useCallback(
    (text: string) => {
      if (symbolTimerRef.current !== null) window.clearTimeout(symbolTimerRef.current);
      symbolTimerRef.current = window.setTimeout(() => {
        symbolTimerRef.current = null;
        publishSymbols(text);
      }, 250);
    },
    [publishSymbols],
  );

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

  // Flush the latest text when the viewer unmounts (tab switch); a real close
  // removes the tab first, so the store ignores the draft in that case.
  useEffect(() => {
    return () => {
      const state = useAppStore.getState();
      const live = state.tabs.find((item) => item.id === tab.id);
      if (live?.dirty && lastDocRef.current !== null) state.setTabDraft(tab.id, lastDocRef.current);
    };
  }, [tab.id]);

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
    setJsonMode("editor");
    setJsonState({ status: "unknown", text: "" });
    if (jsonTimerRef.current !== null) {
      window.clearTimeout(jsonTimerRef.current);
      jsonTimerRef.current = null;
    }
    const prefetched = takePrefetchedFile(path);
    if (prefetched) {
      useAppStore.getState().setTabMtime(tab.id, prefetched.mtime);
      setContent(prefetched);
      setStatus("ready");
      return () => {
        cancelled = true;
      };
    }
    api
      .readFile(path)
      .then((result) => {
        if (cancelled) return;
        // Baseline mtime for optimistic saves and crash-recovered drafts.
        useAppStore.getState().setTabMtime(tab.id, result.mtime);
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

  useEffect(() => {
    const handler = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command !== "undo" && command !== "redo") return;
      const view = viewRef.current;
      if (!view) return;
      // Cached viewers stay mounted; only the focused/active one may act.
      const focused = hostRef.current?.contains(document.activeElement) ?? false;
      const state = useAppStore.getState();
      const active = state.activeTabId === tab.id || state.secondaryTabId === tab.id;
      if (!focused && !active) return;
      (command === "undo" ? undo : redo)(view);
    };
    window.addEventListener("lume:editor-command", handler);
    return () => window.removeEventListener("lume:editor-command", handler);
  }, [tab.id]);

  useEffect(() => {
    if (status !== "ready") return;
    const text = viewRef.current?.state.doc.toString() ?? content?.content ?? "";
    publishSymbols(text);
  }, [status, content, docVersion, publishSymbols]);

  useEffect(() => {
    return () => {
      if (symbolTimerRef.current !== null) window.clearTimeout(symbolTimerRef.current);
      useOutlineStore.getState().clearCodeSymbols(tab.id);
    };
  }, [tab.id]);

  useEffect(() => {
    const clear = (event: KeyboardEvent) => {
      if (event.key !== "Meta" && event.key !== "Control") return;
      const view = viewRef.current;
      if (view) clearDefinitionHint(view);
    };
    const onBlur = () => {
      const view = viewRef.current;
      if (view) clearDefinitionHint(view);
    };
    window.addEventListener("keyup", clear, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", clear, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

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

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId: string; line: number }>).detail;
      if (!detail || detail.tabId !== tab.id) return;
      jumpToLine(detail.line);
      viewRef.current?.focus();
    };
    window.addEventListener("lume:code-symbol-jump", handler);
    return () => window.removeEventListener("lume:code-symbol-jump", handler);
  }, [jumpToLine, tab.id]);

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
    const storedDraft = useAppStore.getState().drafts[tab.id];
    const initialDoc = typeof storedDraft === "string" ? storedDraft : content.content;
    lastDocRef.current = initialDoc;
    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        compartments.lineNumbers.of(initial.lineNumbers ? lineNumbers() : []),
        compartments.wrap.of(initial.wordWrap ? EditorView.lineWrapping : []),
        compartments.theme.of(codeTheme(modeRef.current === "dark")),
        compartments.language.of([]),
        ...(editable ? [history()] : []),
        multiCursorExtensions,
        codeHighlightExtension,
        codeDecorationFields,
        definitionHintExtension,
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        // Highlight repeated text only for a real selection. Highlighting the word
        // under the cursor makes keywords look like they have a coloured shadow.
        highlightSelectionMatches({ highlightWordAroundCursor: false, wholeWords: true, maxMatches: 120 }),
        bracketMatching(),
        foldGutter(),
        EditorView.domEventHandlers({
          mousedown: (event, view) => {
            if (event.button !== 0 || !(isMac ? event.metaKey : event.ctrlKey)) return false;
            return definitionClickRef.current(event, view);
          },
        }),
        editable
          ? EditorView.updateListener.of((update) => {
              if (!update.docChanged) return;
              onDocChangedRef.current(update.state.doc.toString());
            })
          : [EditorState.readOnly.of(true), EditorView.editable.of(false)],
        EditorView.contentAttributes.of({
          "aria-label": tab.title,
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
        }),
        keymap.of([
          ...(editable
            ? [
                {
                  key: "Mod-s",
                  run: () => {
                    void saveRef.current();
                    return true;
                  },
                },
              ]
            : []),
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
          ...(editable ? [...historyKeymap, ...defaultKeymap, indentWithTab] : []),
        ]),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    const hasLineTarget =
      initialTargetLineRef.current != null || lineFromHash(window.location.hash) != null;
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
  }, [status, content, path, tab.id, tab.title, editable, openFind, openGoToLine, closePanels]);


  // Validate the JSON document on load (including a restored draft), and
  // whenever a reload or editor re-creation produces a new document.
  useEffect(() => {
    if (!jsonFlavor || status !== "ready") return;
    if (!content || content.kind !== "text" || typeof content.content !== "string") return;
    const view = viewRef.current;
    const text = view ? view.state.doc.toString() : content.content;
    if (jsonTimerRef.current !== null) {
      window.clearTimeout(jsonTimerRef.current);
      jsonTimerRef.current = null;
    }
    validateJsonText(text);
  }, [jsonFlavor, status, docVersion, content, validateJsonText]);

  // The tree only exists while the document is valid; a reload to invalid JSON
  // must not leave the hidden editor as an empty pane.
  useEffect(() => {
    if (jsonMode === "tree" && jsonState.status !== "valid") setJsonMode("editor");
  }, [jsonMode, jsonState.status]);

  const jsonTree = useMemo<JsonTreeModel | null>(() => {
    if (jsonMode !== "tree" || jsonState.status !== "valid") return null;
    return buildJsonTree(jsonState.value);
  }, [jsonMode, jsonState]);

  const validateJsonNow = useCallback(() => {
    const view = viewRef.current;
    if (view) validateJsonText(view.state.doc.toString());
  }, [validateJsonText]);

  const applyJsonTransform = useCallback(
    (kind: "format" | "minify") => {
      const view = viewRef.current;
      const flavor = jsonFlavorRef.current;
      if (!view || !flavor || !editableRef.current) return;
      const text = view.state.doc.toString();
      const result =
        kind === "format" ? formatJsonText(text, flavor) : minifyJsonText(text, flavor);
      if (!result.ok) {
        setJsonState({ status: "invalid", text, error: result.error });
        return;
      }
      if (jsonTimerRef.current !== null) {
        window.clearTimeout(jsonTimerRef.current);
        jsonTimerRef.current = null;
      }
      // One transaction keeps the whole transform in a single undo step, marks
      // the tab dirty through the update listener, and preserves scroll.
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: result.text } });
      validateJsonText(result.text);
      setToast(tRef.current(kind === "format" ? "code.json.formatted" : "code.json.minified"));
      view.focus();
    },
    [validateJsonText],
  );

  const toggleJsonTree = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    if (jsonMode === "tree") {
      setJsonMode("editor");
      window.requestAnimationFrame(() => viewRef.current?.focus());
      return;
    }
    const flavor = jsonFlavorRef.current;
    if (!flavor) return;
    const text = view.state.doc.toString();
    const parsed = parseJsonText(text, flavor);
    if (!parsed.ok) {
      setJsonState({ status: "invalid", text, error: parsed.error });
      return;
    }
    if (jsonTimerRef.current !== null) {
      window.clearTimeout(jsonTimerRef.current);
      jsonTimerRef.current = null;
    }
    setJsonState({ status: "valid", text, value: parsed.value });
    setFindOpen(false);
    setGoLineOpen(false);
    setJsonMode("tree");
  }, [jsonMode]);

  const jumpToJsonError = useCallback(() => {
    const view = viewRef.current;
    if (!view || jsonState.status !== "invalid") return;
    const { offset, line } = jsonState.error;
    const apply = () => {
      const current = viewRef.current;
      if (!current) return;
      const from = Math.min(Math.max(0, offset), current.state.doc.length);
      const to = Math.min(from + 1, current.state.doc.length);
      const lineStart = current.state.doc.lineAt(from).from;
      current.dispatch({
        selection: { anchor: from, head: to },
        effects: [
          EditorView.scrollIntoView(from, { y: "center", yMargin: 40 }),
          setLineAnchor.of(buildLineAnchorDecorations(lineStart)),
        ],
      });
      anchorNonceRef.current += 1;
      setAnchor({ line, nonce: anchorNonceRef.current });
      current.focus();
    };
    if (jsonMode === "tree") {
      setJsonMode("editor");
      window.requestAnimationFrame(apply);
    } else {
      apply();
    }
  }, [jsonMode, jsonState]);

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
    if (targetLine != null) useAppStore.getState().consumeLineTarget(tab.id);
  }, [docVersion, tab.revealToken, targetLine, jumpToLine, tab.id]);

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

  const openDefinitionCandidate = useCallback(
    (candidate: DefinitionCandidate) => {
      if (!candidate.external) {
        useAppStore.getState().openFile(candidate.path, {
          line: candidate.line,
          workspaceId: workspace.id,
        });
        return;
      }
      // Dependency / standard-library source lives outside the workspace roots.
      // Grant read access to that one file, then open it as a read-only tab in
      // the current workspace instead of switching to standalone-file mode.
      void (async () => {
        try {
          await api.grantRead(candidate.path);
          const state = useAppStore.getState();
          if (state.activeWorkspaceId) {
            state.openFile(candidate.path, {
              line: candidate.line,
              workspaceId: state.activeWorkspaceId,
              external: true,
            });
          }
        } catch {
          setToast(tRef.current("code.definitionNotFound"));
        }
      })();
    },
    [workspace.id],
  );

  const handleDefinitionClick = useCallback(
    (event: MouseEvent, view: EditorView): boolean => {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      const word = view.state.wordAt(pos);
      if (!word) return false;
      const name = view.state.sliceDoc(word.from, word.to);
      const localLine = view.state.doc.lineAt(pos).number;
      const text = view.state.doc.toString();

      // A Go qualified symbol (pkg.Symbol) must be resolved through its import
      // before falling back to a same-name search, otherwise local functions
      // can shadow the imported package.
      if (path.endsWith(".go") && isTauri) {
        const line = view.state.doc.lineAt(word.from);
        const prefix = view.state.sliceDoc(line.from, word.from);
        const qualifier = /([A-Za-z_]\w*)\s*\.\s*$/.exec(prefix)?.[1];
        // s.handle() / client.Do(): a local receiver or variable owns the
        // qualifier. Do not mistake it for an unaliased import package.
        const qualifierIsLocal = Boolean(
          qualifier && findLocalDeclaration(path, text, qualifier, localLine) !== null,
        );
        const entries = qualifier && !qualifierIsLocal ? parseGoImportEntries(text) : [];
        const importPath = qualifier && !qualifierIsLocal ? parseGoImports(text).get(qualifier) : undefined;
        if (qualifier && !importPath) {
          // Common Go packages do not match their import path basename
          // (github.com/redis/go-redis/v9 exposes package redis). Ask the
          // resolver for the real package clause and retry.
          const unaliased = entries.filter((entry) => !entry.alias);
          if (unaliased.length > 0) {
            event.preventDefault();
            const point = { x: event.clientX, y: event.clientY };
            void (async () => {
              try {
                const resolved = await Promise.all(
                  unaliased.map((entry) =>
                    api.goResolveImport(workspace.path, path, entry.path),
                  ),
                );
                const match = resolved.find((item) => item.packageName === qualifier);
                if (!match?.dir) {
                  setToast(tRef.current("code.definitionNotFound"));
                  return;
                }
                const goHits = await api.goFindSymbols(match.dir, name, false);
                if (goHits.length === 0) {
                  setToast(tRef.current("code.definitionNotFound"));
                  return;
                }
                const candidates: DefinitionCandidate[] = goHits.map((hit) => ({
                  path: hit.path,
                  line: hit.line,
                  label: hit.path.split("/").pop() + " : " + hit.line,
                  external: match.external,
                }));
                if (candidates.length === 1) openDefinitionCandidate(candidates[0]);
                else setDefinitionMenu({ ...point, hits: candidates.slice(0, 20) });
              } catch {
                setToast(tRef.current("code.definitionNotFound"));
              }
            })();
            return true;
          }
        }
        if (importPath) {
          event.preventDefault();
          const point = { x: event.clientX, y: event.clientY };
          void (async () => {
            try {
              const resolved = await api.goResolveImport(workspace.path, path, importPath);
              if (!resolved.dir) {
                setToast(tRef.current("code.definitionNotFound"));
                return;
              }
              const goHits = await api.goFindSymbols(resolved.dir, name, false);
              if (goHits.length === 0) {
                setToast(tRef.current("code.definitionNotFound"));
                return;
              }
              const candidates: DefinitionCandidate[] = goHits.map((hit) => ({
                path: hit.path,
                line: hit.line,
                label: hit.path.split("/").pop() + " : " + hit.line,
                external: resolved.external,
              }));
              if (candidates.length === 1) {
                openDefinitionCandidate(candidates[0]);
              } else {
                setDefinitionMenu({ ...point, hits: candidates.slice(0, 20) });
              }
            } catch {
              setToast(tRef.current("code.definitionNotFound"));
            }
          })();
          return true;
        }
      }

      // Python: resolve the imported module first, then search its def/class
      // declarations. Local modules stay in the workspace; site-packages
      // sources open in a read-only external tab.
      if (path.endsWith(".py") && isTauri) {
        const pythonImports = parsePythonImports(text);
        const prefix = view.state.sliceDoc(view.state.doc.lineAt(word.from).from, word.from);
        const qualifier = /([A-Za-z_]\w*)\s*\.\s*$/.exec(prefix)?.[1];
        const target = pythonImports.symbols.get(name) ??
          (qualifier ? pythonImports.qualifiers.get(qualifier) : undefined);
        if (target) {
          event.preventDefault();
          const point = { x: event.clientX, y: event.clientY };
          void (async () => {
            try {
              const resolved = await api.pyResolveImport(
                workspace.path,
                path,
                target.module,
                target.level,
              );
              const root = resolved.path ?? resolved.dir;
              if (!root) {
                setToast(tRef.current("code.definitionNotFound"));
                return;
              }
              const pyHits = await api.pyFindSymbols(
                root,
                target.importedName ?? name,
              );
              if (pyHits.length === 0) {
                setToast(tRef.current("code.definitionNotFound"));
                return;
              }
              const candidates: DefinitionCandidate[] = pyHits.map((hit) => ({
                path: hit.path,
                line: hit.line,
                label: hit.path.split("/").pop() + " : " + hit.line,
                external: resolved.external,
              }));
              if (candidates.length === 1) openDefinitionCandidate(candidates[0]);
              else setDefinitionMenu({ ...point, hits: candidates.slice(0, 20) });
            } catch {
              setToast(tRef.current("code.definitionNotFound"));
            }
          })();
          return true;
        }
      }
      // A local declaration shadows a top-level declaration with the same name.
      const localDeclaration = findLocalDeclaration(path, text, name, localLine);
      if (localDeclaration !== null && localDeclaration !== localLine) {
        event.preventDefault();
        jumpToLine(localDeclaration);
        return true;
      }
      const local = extractCodeSymbols(path, text).filter(
        (symbol) => symbol.name === name && symbol.line !== localLine,
      );
      if (local.length > 0) {
        event.preventDefault();
        jumpToLine(local[0].line);
        return true;
      }
      const roots = rootsOf(workspace);
      if (roots.length === 0) return false;
      event.preventDefault();
      const pattern = declarationPattern(path, name);
      void Promise.allSettled(
        roots.map((root) =>
          api.searchText({
            workspacePath: root.path,
            query: pattern,
            regex: true,
            caseSensitive: true,
            wholeWord: false,
            include: path.endsWith(".go") ? "*.go" : null,
            exclude: null,
            ignore: workspace.ignore ?? [],
            maxResults: 20,
          }),
        ),
      ).then((settled) => {
        const candidates: DefinitionCandidate[] = [];
        const seen = new Set<string>();
        for (const result of settled) {
          if (result.status !== "fulfilled") continue;
          for (const hit of result.value.hits) {
            const key = hit.path + ":" + hit.line;
            if (seen.has(key)) continue;
            seen.add(key);
            candidates.push({
              path: hit.path,
              line: hit.line,
              label: hit.relPath + " : " + hit.line,
              external: false,
            });
          }
        }
        if (candidates.length === 0) {
          setToast(tRef.current("code.definitionNotFound"));
          return;
        }
        if (candidates.length === 1) {
          openDefinitionCandidate(candidates[0]);
          return;
        }
        setDefinitionMenu({ x: event.clientX, y: event.clientY, hits: candidates.slice(0, 20) });
      });
      return true;
    },
    [jumpToLine, openDefinitionCandidate, path, workspace],
  );
  definitionClickRef.current = handleDefinitionClick;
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

  // Lume context menu: replaces the WebView's native menu inside the editor.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY });
    },
    [],
  );

  const handleMenuKey = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      setMenu({ x: rect.left + 28, y: rect.top + 28 });
    },
    [],
  );

  const getSelectionText = useCallback(() => {
    const view = viewRef.current;
    if (!view) return "";
    const { from, to } = view.state.selection.main;
    return from === to ? "" : view.state.sliceDoc(from, to);
  }, []);

  const copySelection = useCallback(() => {
    const text = getSelectionText();
    if (!text) return;
    void copyText(text).then(() => setToast(tRef.current("common.copied")));
  }, [getSelectionText]);

  const cutSelection = useCallback(() => {
    const view = viewRef.current;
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
    const view = viewRef.current;
    if (!view) return;
    try {
      const text = await readClipboard();
      view.dispatch(view.state.replaceSelection(text));
      view.focus();
    } catch {
      setToast(tRef.current("viewer.clipboardDenied"));
    }
  }, []);

  const selectAllText = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  }, []);

  const copyRelativePath = useCallback(() => {
    if (tab.target.kind === "file") void copyText(tab.target.relPath);
  }, [tab.target]);

  const revealInFinder = useCallback(() => {
    if (path) void revealPath(path);
  }, [path]);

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
    <div className="code-root" style={fontStyle} data-notice={hasNotice ? "true" : "false"}>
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

      {save.conflict ? (
        <div className="code-banner is-conflict" role="alert">
          <AlertTriangle size={15} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.saveConflict")}</span>
            <span className="code-banner__desc">{save.error ?? t("edit.conflictDesc")}</span>
          </div>
          <div className="code-banner__actions">
            <Button size="sm" variant="soft" onClick={() => void save.reload()}>
              <RefreshCw size={13} />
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
        </div>
      ) : save.phase === "error" ? (
        <div className="code-banner is-error" role="alert">
          <AlertTriangle size={15} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.saveFailed")}</span>
            <span className="code-banner__desc">{save.error}</span>
          </div>
          <div className="code-banner__actions">
            <Button size="sm" variant="ghost" onClick={() => void save.save()}>
              {t("common.retry")}
            </Button>
            <IconButton
              icon={X}
              size="sm"
              label={t("common.close")}
              tip={t("common.close")}
              onClick={save.dismiss}
            />
          </div>
        </div>
      ) : editable && tab.externalChange && tab.dirty ? (
        <div className="code-banner is-stale" role="status">
          <RefreshCw size={15} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.externalChanged")}</span>
            <span className="code-banner__desc">{t("edit.externalChangedDesc")}</span>
          </div>
          <div className="code-banner__actions">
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
        </div>
      ) : null}

      {status === "ready" && content?.kind === "text" && !editable && content.encoding !== "UTF-8" ? (
        <div className="code-banner is-info" role="note">
          <FileWarning size={15} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__desc">{t("edit.readOnlyEncoding")}</span>
          </div>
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
          <div
            className={clsx(
              "code-toolbar",
              (findOpen || goLineOpen || editable || Boolean(jsonFlavor)) && "is-visible",
            )}
          >
            {editable ? (
              <>
                <IconButton
                  icon={Save}
                  size="sm"
                  label={t("edit.save")}
                  tip={t("edit.saveHint")}
                  disabled={!tab.dirty}
                  onClick={() => void save.save()}
                />
                {save.phase === "saving" ? (
                  <span className="code-save-state" role="status">
                    {t("edit.saving")}
                  </span>
                ) : save.phase === "saved" ? (
                  <span className="code-save-state is-saved" role="status">
                    <Check size={11} />
                    {t("edit.saved")}
                  </span>
                ) : null}
                <span className="code-toolbar__separator" aria-hidden="true" />
              </>
            ) : null}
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
              aria-pressed={goLineOpen}
              onClick={() => {
                if (goLineOpen) closeGoToLine();
                else openGoToLine();
              }}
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
            {jsonFlavor ? (
              <JsonToolbarGroup
                flavor={jsonFlavor}
                validation={jsonState}
                editable={editable}
                treeMode={jsonMode === "tree"}
                onFormat={() => applyJsonTransform("format")}
                onMinify={() => applyJsonTransform("minify")}
                onValidate={validateJsonNow}
                onJumpToError={jumpToJsonError}
                onToggleTree={toggleJsonTree}
              />
            ) : null}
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

          {jsonFlavor && jsonState.status === "invalid" && !findOpen && !goLineOpen ? (
            <button
              type="button"
              className="code-json-error"
              title={jsonState.error.message}
              aria-label={t("code.json.invalidHint")}
              onClick={jumpToJsonError}
            >
              <ShieldAlert size={13} aria-hidden="true" />
              <span className="code-json-error__where">
                {t("code.json.lineColumn", {
                  line: jsonState.error.line,
                  column: jsonState.error.column,
                })}
              </span>
              <span className="code-json-error__msg">{jsonState.error.message}</span>
            </button>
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
              <Link2 size={11} />
            </button>
          ) : null}

          {toast ? (
            <div className="code-toast" role="status">
              <Check size={13} />
              <span>{toast}</span>
            </div>
          ) : null}

          {definitionMenu ? (
            <Menu
              x={definitionMenu.x}
              y={definitionMenu.y}
              minWidth={260}
              onClose={() => setDefinitionMenu(null)}
              items={definitionMenu.hits.map((hit) => ({
                id: hit.path + ":" + hit.line,
                label: hit.label,
                icon: FileText,
                onSelect: () => {
                  openDefinitionCandidate(hit);
                  setDefinitionMenu(null);
                },
              }))}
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
              })}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
