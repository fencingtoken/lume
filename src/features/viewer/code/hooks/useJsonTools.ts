import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { EditorView } from "@codemirror/view";
import type { FileContent } from "@/types";
import type { TFn } from "@/i18n";
import { buildLineAnchorDecorations, setLineAnchor } from "../editor";
import { jsonFlavorForPath, type JsonFlavor } from "../json/jsonFlavor";
import { buildJsonTree, type JsonTreeModel } from "../json/jsonTree";
import {
  formatJsonText,
  minifyJsonText,
  parseJsonText,
  type JsonValidation,
} from "../json/jsonUtils";

interface JsonToolsOptions {
  path: string;
  viewRef: MutableRefObject<EditorView | null>;
  editableRef: MutableRefObject<boolean>;
  tRef: MutableRefObject<TFn>;
  setToast: (message: string | null) => void;
  setFindOpen: (open: boolean) => void;
  setGoLineOpen: (open: boolean) => void;
  setAnchor: Dispatch<SetStateAction<{ line: number; nonce: number } | null>>;
  anchorNonceRef: MutableRefObject<number>;
}

/** JSON flavour, validation, format / minify and the tree mode of a document. */
export function useJsonTools({
  path,
  viewRef,
  editableRef,
  tRef,
  setToast,
  setFindOpen,
  setGoLineOpen,
  setAnchor,
  anchorNonceRef,
}: JsonToolsOptions) {
  const jsonFlavor = jsonFlavorForPath(path);
  const jsonFlavorRef = useRef<JsonFlavor | null>(jsonFlavor);
  jsonFlavorRef.current = jsonFlavor;
  const [jsonMode, setJsonMode] = useState<"editor" | "tree">("editor");
  const [jsonState, setJsonState] = useState<JsonValidation>({ status: "unknown", text: "" });
  const jsonTimerRef = useRef<number | null>(null);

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

  /** Back to the editor with an unknown status (a new file is loading). */
  const resetJson = useCallback(() => {
    setJsonMode("editor");
    setJsonState({ status: "unknown", text: "" });
    if (jsonTimerRef.current !== null) {
      window.clearTimeout(jsonTimerRef.current);
      jsonTimerRef.current = null;
    }
  }, []);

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

  return {
    jsonFlavor,
    jsonMode,
    setJsonMode,
    jsonState,
    jsonTimerRef,
    validateJsonText,
    scheduleJsonValidation,
    resetJson,
    validateJsonNow,
    applyJsonTransform,
    toggleJsonTree,
    jumpToJsonError,
  };
}

export type JsonTools = ReturnType<typeof useJsonTools>;

interface JsonEditorSyncOptions {
  json: JsonTools;
  status: "loading" | "ready" | "error";
  content: FileContent | null;
  docVersion: number;
  viewRef: MutableRefObject<EditorView | null>;
}

/** Keeps validation and the tree mode in step with the editor document. */
export function useJsonEditorSync({
  json,
  status,
  content,
  docVersion,
  viewRef,
}: JsonEditorSyncOptions): JsonTreeModel | null {
  const { jsonFlavor, jsonMode, setJsonMode, jsonState, jsonTimerRef, validateJsonText } = json;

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

  return useMemo<JsonTreeModel | null>(() => {
    if (jsonMode !== "tree" || jsonState.status !== "valid") return null;
    return buildJsonTree(jsonState.value);
  }, [jsonMode, jsonState]);
}
