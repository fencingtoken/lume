import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { EditorView, closeHoverTooltips } from "@codemirror/view";
import type { ViewerProps } from "@/types";
import type { TFn } from "@/i18n";
import { api } from "@/lib/ipc";
import { prefetchFile } from "@/lib/filePrefetch";
import { rootPathForFile, rootsOf, useAppStore } from "@/store/appStore";
import type { NavLocation } from "@/store/navigationHistory";
import { providerFor } from "@/features/codeintel/provider/definitionProvider";
import { recordJumpOrigin } from "@/features/navigation/navigation";
import {
  declarationPattern,
  extractCodeSymbols,
  findLocalDeclaration,
} from "@/features/codeintel/symbols";
import { clearDefinitionHint, symbolRangeAt } from "../editor";
import {
  locationCandidate,
  previewLabel,
  refineColumn,
  type DefinitionCandidate,
} from "../definitionCandidates";

export interface DefinitionMenuState {
  x: number;
  y: number;
  hits: DefinitionCandidate[];
  /** Where the jump starts; recorded for Go Back once a row is picked. */
  origin: NavLocation | null;
}

interface DefinitionJumpOptions {
  path: string;
  workspace: ViewerProps["workspace"];
  viewRef: MutableRefObject<EditorView | null>;
  tRef: MutableRefObject<TFn>;
  setToast: (message: string | null) => void;
  /** Reveals a line (and column or name) in this document. */
  revealAtRef: MutableRefObject<(line: number, column?: number, name?: string) => void>;
  /** History entry for a position in this document. */
  originAtRef: MutableRefObject<(pos?: number) => NavLocation | null>;
}

/**
 * Go to Definition: Cmd / Ctrl + Click, the language provider lookup, the
 * generic fallback search, and the candidate picker.
 */
export function useDefinitionJump({
  path,
  workspace,
  viewRef,
  tRef,
  setToast,
  revealAtRef,
  originAtRef,
}: DefinitionJumpOptions) {
  const [definitionMenu, setDefinitionMenu] = useState<DefinitionMenuState | null>(null);
  const definitionMenuOpenRef = useRef(false);
  definitionMenuOpenRef.current = definitionMenu !== null;

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // One provider per viewer keeps its caches across clicks and hovers; null
  // means the built-in generic lookup handles this file.
  const provider = useMemo(
    () => providerFor(path, () => workspaceRef.current, { rootsOf, rootPathForFile }),
    [path],
  );
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const definitionClickRef = useRef<(event: MouseEvent, view: EditorView) => boolean>(() => false);
  // Bumped by every definition click and on unmount: a slower earlier lookup
  // must not navigate (or open the picker) after a newer one.
  const definitionSeqRef = useRef(0);
  useEffect(() => () => void (definitionSeqRef.current += 1), []);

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
    [setToast, tRef, workspace.id],
  );

  /** Jump to one candidate and remember where the jump started for Go Back. */
  const navigateToCandidate = useCallback(
    (candidate: DefinitionCandidate, origin: NavLocation | null) => {
      if (origin) recordJumpOrigin(origin);
      if (candidate.path === path) {
        revealAtRef.current(candidate.line, candidate.column, candidate.name);
        viewRef.current?.focus();
        return;
      }
      openDefinitionCandidate(candidate);
    },
    [openDefinitionCandidate, path, revealAtRef, viewRef],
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
    [navigateToCandidate, setToast, tRef],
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
      const origin = originAtRef.current(word.from);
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
    [navigateToCandidate, originAtRef, path, presentCandidates, workspace],
  );
  definitionClickRef.current = handleDefinitionClick;

  return {
    definitionMenu,
    setDefinitionMenu,
    definitionMenuOpenRef,
    providerRef,
    definitionClickRef,
    navigateRef,
    navigateToCandidate,
  };
}

/** Clears the Cmd / Ctrl definition underline when the modifier is released. */
export function useDefinitionHintReset(viewRef: MutableRefObject<EditorView | null>): void {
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
}
