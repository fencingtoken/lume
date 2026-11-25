import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import {
  EditorView,
  closeHoverTooltips,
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
import { isMac } from "@/lib/platform";
import { api, copyText, openPath, revealPath } from "@/lib/ipc";
import { rootsOf } from "@/store/appStore";
import type { NavLocation } from "@/store/navigationHistory";
import type { SearchHit } from "@/types";
import { prefetchFile, takePrefetchedFile } from "@/lib/filePrefetch";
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
import { definitionKindIcon } from "./definitionKinds";
import { providerFor, type DefinitionLocation } from "@/features/codeintel/provider/definitionProvider";
import { symbolCardExtension } from "@/features/codeintel/doc/hoverCard";
import {
  lineTextAt,
  offsetToCodePointColumn,
  resolveColumnOffset,
} from "@/features/codeintel/jumpTarget";
import { goBack, goForward, recordJumpOrigin, registerCodeNavigator } from "@/features/navigation/navigation";
import { jsonFlavorForPath, type JsonFlavor } from "./json/jsonFlavor";
import { useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import {
  declarationPattern,
  extractCodeSymbols,
  findLocalDeclaration,
} from "@/features/codeintel/symbols";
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
  symbolRangeAt,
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
  /** 1-based code point column of the declared name, when known. */
  column?: number;
  /** Declared identifier; keeps the cursor on it when the column is off. */
  name?: string;
  /** Primary menu text: the signature, or the declaring source line. */
  label: string;
  /** Secondary menu text: package or relative path, and line. */
  detail?: string;
  kind?: string;
  external: boolean;
}

/** Line and code point column of a document position. */
function placeOf(view: EditorView, pos: number): { line: number; column: number } {
  const line = view.state.doc.lineAt(pos);
  return { line: line.number, column: offsetToCodePointColumn(line.text, pos - line.from) };
}

/**
 * Column of the declared name in a file read for the jump. Text search hits
 * report where the declaration match starts ("func", "export"…), and a tab
 * target carries no name, so the column is settled before the tab opens.
 */
function refineColumn(file: FileContent | null, candidate: DefinitionCandidate): number | undefined {
  if (!candidate.name || file?.kind !== "text" || typeof file.content !== "string") return candidate.column;
  const text = lineTextAt(file.content, candidate.line);
  const offset = resolveColumnOffset(text, candidate.column, candidate.name);
  return offset === null ? candidate.column : offsetToCodePointColumn(text, offset);
}

/** Menu label from a declaring source line: trimmed and kept to one line. */
function previewLabel(preview: string, fallback: string): string {
  const text = preview.trim().replace(/\s+/g, " ");
  return text.length > 0 ? text : fallback;
}

/** Candidate from a language provider location (Go, Python resolvers). */
function locationCandidate(location: DefinitionLocation): DefinitionCandidate {
  return {
    path: location.path,
    line: location.line,
    column: location.column,
    name: location.name,
    label: location.signature?.trim() || location.name,
    detail: location.detail,
    kind: location.kind,
    external: location.external,
  };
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
  const targetColumn = tab.target.kind === "file" ? tab.target.column : undefined;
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
    /** Where the jump starts; recorded for Go Back once a row is picked. */
    origin: NavLocation | null;
  } | null>(null);
  const definitionMenuOpenRef = useRef(false);
  definitionMenuOpenRef.current = definitionMenu !== null;

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // One provider per viewer keeps its caches across clicks and hovers; null
  // means the built-in generic lookup handles this file.
  const provider = useMemo(() => providerFor(path, () => workspaceRef.current), [path]);
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const definitionClickRef = useRef<(event: MouseEvent, view: EditorView) => boolean>(() => false);
  // Bumped by every definition click and on unmount: a slower earlier lookup
  // must not navigate (or open the picker) after a newer one.
  const definitionSeqRef = useRef(0);
  useEffect(() => () => void (definitionSeqRef.current += 1), []);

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

  /**
   * Reveal a line with the line-anchor flash. With a column (code points or
   * UTF-16 units) or a name, the cursor lands on that identifier and selects
   * it when the column points at its start (definition targets).
   */
  const revealAt = useCallback((requested: number, column?: number, name?: string) => {
    const view = viewRef.current;
    if (!view) return;
    const lineNumber = clampLine(view.state, requested);
    const info = view.state.doc.line(lineNumber);
    const offset =
      column !== undefined || name ? resolveColumnOffset(info.text, column, name) : null;
    let range = EditorSelection.cursor(info.from);
    if (offset !== null) {
      const pos = info.from + offset;
      const word = view.state.wordAt(pos);
      range =
        word && word.from === pos
          ? EditorSelection.range(word.from, word.to)
          : EditorSelection.cursor(pos);
    }
    view.dispatch({
      selection: EditorSelection.create([range]),
      effects: [
        EditorView.scrollIntoView(range, { y: "center", yMargin: 40 }),
        setLineAnchor.of(buildLineAnchorDecorations(info.from)),
      ],
    });
    anchorNonceRef.current += 1;
    setAnchor({ line: lineNumber, nonce: anchorNonceRef.current });
  }, []);
  const revealAtRef = useRef(revealAt);
  revealAtRef.current = revealAt;

  const jumpToLine = useCallback((requested: number) => revealAt(requested), [revealAt]);

  /** History entry for a position in this document (the cursor by default). */
  const originAt = useCallback(
    (pos?: number): NavLocation | null => {
      const view = viewRef.current;
      if (!view || !path) return null;
      const place = placeOf(view, pos ?? view.state.selection.main.head);
      return { workspaceId: tab.workspaceId, path, ...place, external: tab.external || undefined };
    },
    [path, tab.workspaceId, tab.external],
  );
  const originAtRef = useRef(originAt);
  originAtRef.current = originAt;

  const recordOrigin = useCallback((pos?: number) => {
    const origin = originAtRef.current(pos);
    if (origin) recordJumpOrigin(origin);
  }, []);

  // Go Back / Go Forward read the cursor of the focused viewer and reveal
  // places inside it without reopening the tab.
  useEffect(
    () =>
      registerCodeNavigator(tab.id, {
        location: () => {
          const view = viewRef.current;
          return view ? placeOf(view, view.state.selection.main.head) : null;
        },
        reveal: (line, column) => revealAtRef.current(line, column),
      }),
    [tab.id],
  );

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId: string; line: number }>).detail;
      if (!detail || detail.tabId !== tab.id) return;
      recordOrigin();
      jumpToLine(detail.line);
      viewRef.current?.focus();
    };
    window.addEventListener("lume:code-symbol-jump", handler);
    return () => window.removeEventListener("lume:code-symbol-jump", handler);
  }, [jumpToLine, recordOrigin, tab.id]);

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

    // Cmd / Ctrl + hover card, for languages whose provider describes symbols.
    const symbolCard = providerRef.current?.hover
      ? symbolCardExtension({
          range: (current, pos) => {
            const range = symbolRangeAt(current.state, pos);
            return range ? { from: range.from, to: range.to } : null;
          },
          load: async (current, offset) => {
            const info = await providerRef.current?.hover?.({
              path,
              text: current.state.doc.toString(),
              offset,
            });
            if (!info) return null;
            const location = info.location;
            return {
              signature: info.signature,
              doc: info.doc,
              detail: location?.detail,
              approximate: info.approximate,
              onOpen: location
                ? () => navigateRef.current(locationCandidate(location), originAtRef.current(offset))
                : undefined,
            };
          },
          blocked: () => definitionMenuOpenRef.current || contextMenuOpenRef.current,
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
        symbolCard,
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
            run: (target) => {
              target.dispatch({ effects: closeHoverTooltips });
              closePanels();
              return true;
            },
          },
          // Go Back / Go Forward (VS Code defaults) are bound here as well as
          // globally so the editing keymap (Alt-Left moves by syntax node)
          // cannot swallow them.
          {
            key: isMac ? "Ctrl--" : "Alt-ArrowLeft",
            run: () => {
              goBack();
              return true;
            },
          },
          {
            key: isMac ? "Ctrl-Shift--" : "Alt-ArrowRight",
            run: () => {
              goForward();
              return true;
            },
          },
          { key: "Shift-F12", run: () => findReferencesRef.current() },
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

  // Jump to the requested line (and column) whenever a tab is revealed with one.
  useEffect(() => {
    if (docVersion === 0) return;
    const line = targetLine ?? lineFromHash(window.location.hash);
    if (line != null) revealAt(line, targetLine != null ? targetColumn : undefined);
    if (targetLine != null) useAppStore.getState().consumeLineTarget(tab.id);
  }, [docVersion, tab.revealToken, targetLine, targetColumn, revealAt, tab.id]);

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
      void (async () => {
        try {
          // Dependency / standard-library source lives outside the workspace
          // roots. Grant read access to that one file, then open it as a
          // read-only tab in the current workspace instead of switching to
          // standalone-file mode.
          if (candidate.external) await api.grantRead(candidate.path);
          // Reading first settles the column and lets the next viewer render
          // without a blank frame (the viewer consumes the prefetched file).
          const file = await prefetchFile(candidate.path).catch(() => null);
          const state = useAppStore.getState();
          const workspaceId = candidate.external ? state.activeWorkspaceId : workspace.id;
          if (!workspaceId) return;
          state.openFile(candidate.path, {
            line: candidate.line,
            column: refineColumn(file, candidate),
            workspaceId,
            external: candidate.external || undefined,
          });
        } catch {
          setToast(tRef.current("code.definitionNotFound"));
        }
      })();
    },
    [workspace.id],
  );

  /** Jump to one candidate and remember where the jump started for Go Back. */
  const navigateToCandidate = useCallback(
    (candidate: DefinitionCandidate, origin: NavLocation | null) => {
      if (origin) recordJumpOrigin(origin);
      if (candidate.path === path) {
        revealAt(candidate.line, candidate.column, candidate.name);
        viewRef.current?.focus();
        return;
      }
      openDefinitionCandidate(candidate);
    },
    [openDefinitionCandidate, path, revealAt],
  );

  const navigateRef = useRef(navigateToCandidate);
  navigateRef.current = navigateToCandidate;

  /** One candidate jumps, several open the picker, none shows the toast. */
  const presentCandidates = useCallback(
    (
      candidates: DefinitionCandidate[],
      point: { x: number; y: number },
      origin: NavLocation | null,
    ) => {
      if (candidates.length === 0) {
        setToast(tRef.current("code.definitionNotFound"));
        return;
      }
      if (candidates.length === 1) {
        navigateToCandidate(candidates[0], origin);
        return;
      }
      setDefinitionMenu({ ...point, hits: candidates.slice(0, 20), origin });
    },
    [navigateToCandidate],
  );

  const handleDefinitionClick = useCallback(
    (event: MouseEvent, view: EditorView): boolean => {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      // Keywords, comments, strings and numbers have nothing to visit.
      const word = symbolRangeAt(view.state, pos);
      if (!word) return false;
      view.dispatch({ effects: closeHoverTooltips });
      const name = view.state.sliceDoc(word.from, word.to);
      const localLine = view.state.doc.lineAt(pos).number;
      const text = view.state.doc.toString();
      const point = { x: event.clientX, y: event.clientY };
      const origin = originAt(word.from);
      const seq = ++definitionSeqRef.current;
      const current = () => seq === definitionSeqRef.current;

      // A language provider (Go, Python) owns the whole lookup: scopes,
      // imports, receivers and members. Without one (other languages, the
      // browser preview) the generic path below runs.
      const languageProvider = providerRef.current;
      if (languageProvider) {
        event.preventDefault();
        const offset = Math.min(Math.max(pos, word.from), word.to - 1);
        void languageProvider
          .definition({ path, text, offset })
          .then((result) => {
            if (!current()) return;
            if (result.kind === "none") {
              setToast(tRef.current("code.definitionNotFound"));
              return;
            }
            presentCandidates(result.locations.map(locationCandidate), point, origin);
          })
          .catch(() => {
            if (current()) setToast(tRef.current("code.definitionNotFound"));
          });
        return true;
      }

      // A local declaration shadows a top-level declaration with the same name.
      const localDeclaration = findLocalDeclaration(path, text, name, localLine);
      if (localDeclaration !== null && localDeclaration !== localLine) {
        event.preventDefault();
        navigateToCandidate(
          { path, line: localDeclaration, name, label: name, external: false },
          origin,
        );
        return true;
      }
      // Go and Python outlines list fields and methods as children; only
      // top-level declarations stand in for a same-name definition.
      const topLevelOnly = /\.(?:go|pyi?)$/.test(path);
      const local = extractCodeSymbols(path, text).filter(
        (symbol) =>
          symbol.name === name && symbol.line !== localLine && (!topLevelOnly || symbol.depth === 0),
      );
      if (local.length > 0) {
        event.preventDefault();
        navigateToCandidate({ path, line: local[0].line, name, label: name, external: false }, origin);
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
        if (!current()) return;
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
              column: hit.column,
              name,
              label: previewLabel(hit.preview, name),
              detail: hit.relPath + ":" + hit.line,
              external: false,
            });
          }
        }
        presentCandidates(candidates, point, origin);
      });
      return true;
    },
    [navigateToCandidate, originAt, path, presentCandidates, workspace],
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

  /** Identifier for Find All References at `pos` (the cursor by default). */
  const referenceNameAt = useCallback((pos?: number): string | null => {
    const view = viewRef.current;
    if (!view) return null;
    const range = symbolRangeAt(view.state, pos ?? view.state.selection.main.head);
    if (!range || range.importPath) return null;
    return view.state.sliceDoc(range.from, range.to);
  }, []);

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

  const findReferencesAtCursor = useCallback((): boolean => {
    if (!canSearchWorkspace) return false;
    const name = referenceNameAt();
    if (!name) return false;
    findReferences(name);
    return true;
  }, [canSearchWorkspace, findReferences, referenceNameAt]);
  const findReferencesRef = useRef(findReferencesAtCursor);
  findReferencesRef.current = findReferencesAtCursor;

  // Lume context menu: replaces the WebView's native menu inside the editor.
  const [menu, setMenu] = useState<{ x: number; y: number; reference: string | null } | null>(null);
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
      });
    },
    [referenceNameAt],
  );

  const handleMenuKey = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      setMenu({ x: rect.left + 28, y: rect.top + 28, reference: referenceNameAt() });
    },
    [referenceNameAt],
  );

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
              minWidth={300}
              className="code-definition-menu"
              onClose={() => setDefinitionMenu(null)}
              items={definitionMenu.hits.map((hit, index) => ({
                id: hit.path + ":" + hit.line + ":" + index,
                label: hit.label,
                detail: hit.detail,
                title: hit.detail ? hit.label + "\n" + hit.detail : hit.label,
                icon: definitionKindIcon(hit.kind),
                onSelect: () => {
                  navigateToCandidate(hit, definitionMenu.origin);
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
                findReferences:
                  menu.reference && canSearchWorkspace
                    ? () => findReferences(menu.reference as string)
                    : undefined,
              })}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
