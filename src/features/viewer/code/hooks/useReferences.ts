import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { EditorView, closeHoverTooltips } from "@codemirror/view";
import type { TFn } from "@/i18n";
import type { NavLocation } from "@/store/navigationHistory";
import type {
  DefinitionProvider,
  ReferenceLocation,
} from "@/features/codeintel/provider/definitionProvider";
import { symbolRangeAt } from "../editor";
import { locationCandidate, type DefinitionCandidate } from "../definitionCandidates";
import { currentReferenceIndex, groupReferences } from "../references";

export interface ReferencesState {
  x: number;
  y: number;
  name: string;
  status: "loading" | "ready";
  items: ReferenceLocation[];
  /** Index of the reference the lookup started from, or -1. */
  current: number;
  origin: NavLocation | null;
}

interface ReferencesOptions {
  path: string;
  viewRef: MutableRefObject<EditorView | null>;
  providerRef: MutableRefObject<DefinitionProvider | null>;
  tRef: MutableRefObject<TFn>;
  setToast: (message: string | null) => void;
  originAtRef: MutableRefObject<(pos?: number) => NavLocation | null>;
  navigateToCandidate: (candidate: DefinitionCandidate, origin: NavLocation | null) => void;
  /** Text search for a name, used when the semantic lookup fails. */
  textSearch: (name: string) => void;
}

/**
 * Semantic Find All References (Go): the provider lookup and the results
 * list state. Languages without provider references keep the text search.
 */
export function useReferences({
  path,
  viewRef,
  providerRef,
  tRef,
  setToast,
  originAtRef,
  navigateToCandidate,
  textSearch,
}: ReferencesOptions) {
  const [references, setReferences] = useState<ReferencesState | null>(null);
  const referencesOpenRef = useRef(false);
  referencesOpenRef.current = references !== null;
  const seqRef = useRef(0);
  useEffect(() => () => void (seqRef.current += 1), []);

  const closeReferences = useCallback(() => {
    seqRef.current += 1;
    setReferences(null);
  }, []);

  /**
   * Opens the list for the identifier at `pos`. False when this file has no
   * semantic references or nothing names a symbol there.
   */
  const referencesAt = useCallback(
    (pos: number, point?: { x: number; y: number }): boolean => {
      const view = viewRef.current;
      const provider = providerRef.current;
      if (!view || !provider?.references) return false;
      const word = symbolRangeAt(view.state, pos);
      if (!word || word.importPath) return false;
      view.dispatch({ effects: closeHoverTooltips });
      const name = view.state.sliceDoc(word.from, word.to);
      const coords = view.coordsAtPos(word.from);
      const at = point ?? { x: coords?.left ?? 0, y: (coords?.bottom ?? 0) + 4 };
      const origin = originAtRef.current(word.from);
      const seq = ++seqRef.current;
      const offset = Math.min(Math.max(pos, word.from), word.to - 1);
      setReferences({ ...at, name, status: "loading", items: [], current: -1, origin });
      void provider
        .references({ path, text: view.state.doc.toString(), offset })
        .then((found) => {
          if (seq !== seqRef.current) return;
          // Display (grouped) order, so list indices match keyboard order.
          const items = groupReferences(found).flatMap((group) => group.rows.map((row) => row.item));
          if (items.length === 0) {
            setReferences(null);
            setToast(tRef.current("code.references.none"));
            return;
          }
          const current = currentReferenceIndex(items, path, word.from, word.to);
          setReferences({ ...at, name, status: "ready", items, current, origin });
        })
        .catch(() => {
          if (seq !== seqRef.current) return;
          setReferences(null);
          textSearch(name);
        });
      return true;
    },
    [originAtRef, path, providerRef, setToast, tRef, textSearch, viewRef],
  );

  const openReference = useCallback(
    (item: ReferenceLocation) => {
      const origin = references?.origin ?? null;
      closeReferences();
      navigateToCandidate({ ...locationCandidate(item), label: item.preview || item.name }, origin);
    },
    [closeReferences, navigateToCandidate, references],
  );

  return { references, referencesOpenRef, referencesAt, openReference, closeReferences };
}
