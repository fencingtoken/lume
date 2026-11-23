import { useEffect, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { CaseSensitive, ChevronDown, ChevronUp, Regex, WholeWord, X } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Kbd } from "@/ui/Kbd";
import { TextField } from "@/ui/TextField";
import {
  buildSearchDecorations,
  clearSearchHighlights,
  findMatches,
  setSearchHighlights,
} from "./editor";

interface FindPanelProps {
  initialQuery: string;
  docVersion: number;
  getView: () => EditorView | null;
  onClose: () => void;
}

interface FindState {
  matches: { from: number; to: number }[];
  valid: boolean;
  capped: boolean;
}

function scrollToMatch(view: EditorView, from: number): void {
  view.dispatch({
    effects: EditorView.scrollIntoView(from, { y: "center", yMargin: 32 }),
  });
}

export function FindPanel({ initialQuery, docVersion, getView, onClose }: FindPanelProps) {
  const t = useT();
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regexp, setRegexp] = useState(false);
  const [result, setResult] = useState<FindState>({ matches: [], valid: true, capped: false });
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const currentFromRef = useRef<number | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useEffect(() => {
    const view = getView();
    if (!view) return;
    const found = findMatches(view.state, query, { caseSensitive, wholeWord, regexp });
    if (!query) {
      setResult(found);
      setCurrent(0);
      clearSearchHighlights(view);
      return;
    }
    // Keep the current match selected when toggling options; otherwise start
    // from the cursor so find feels like it belongs to the document.
    const previousFrom = currentFromRef.current;
    const head = view.state.selection.main.head;
    const previousIndex =
      previousFrom == null ? -1 : found.matches.findIndex((match) => match.from === previousFrom);
    const headIndex = found.matches.findIndex((match) => match.from >= head);
    const index = found.matches.length
      ? previousIndex >= 0
        ? previousIndex
        : headIndex >= 0
          ? headIndex
          : 0
      : 0;
    currentFromRef.current = found.matches[index]?.from ?? null;
    setResult(found);
    setCurrent(index);
    if (found.matches.length) {
      view.dispatch({ effects: setSearchHighlights.of(buildSearchDecorations(found.matches, index)) });
      scrollToMatch(view, found.matches[index].from);
    } else {
      clearSearchHighlights(view);
    }
  }, [query, caseSensitive, wholeWord, regexp, docVersion, getView]);

  function move(delta: number) {
    const view = getView();
    if (!view || result.matches.length === 0) return;
    const next = (current + delta + result.matches.length) % result.matches.length;
    currentFromRef.current = result.matches[next].from;
    setCurrent(next);
    view.dispatch({ effects: setSearchHighlights.of(buildSearchDecorations(result.matches, next)) });
    scrollToMatch(view, result.matches[next].from);
  }

  function close() {
    const view = getView();
    if (view) {
      clearSearchHighlights(view);
      view.focus();
    }
    onClose();
  }

  const total = result.capped ? String(result.matches.length) + "+" : String(result.matches.length);

  return (
    <div
      className="code-find"
      role="search"
      aria-label={t("code.find")}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        const mod = event.metaKey || event.ctrlKey;
        if (mod && event.key.toLowerCase() === "f") {
          event.preventDefault();
          return;
        }
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <div className="code-find__row">
        <TextField
          ref={inputRef}
          inputSize="sm"
          className="code-find__field"
          placeholder={t("code.findPlaceholder")}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setQuery(event.target.value)}
          aria-label={t("code.findPlaceholder")}
          trailing={
            query ? (
              !result.valid ? (
                <span className="code-find__count is-error">{t("code.invalidRegex")}</span>
              ) : result.matches.length ? (
                <span className="code-find__count">
                  {t("code.findCount", { current: current + 1, total })}
                </span>
              ) : (
                <span className="code-find__count is-empty">{t("code.noMatches")}</span>
              )
            ) : null
          }
        />
        <IconButton
          icon={ChevronUp}
          size="sm"
          label={t("code.findPrev")}
          tip={t("code.findPrev")}
          onClick={() => move(-1)}
          disabled={result.matches.length === 0}
        />
        <IconButton
          icon={ChevronDown}
          size="sm"
          label={t("code.findNext")}
          tip={t("code.findNext")}
          onClick={() => move(1)}
          disabled={result.matches.length === 0}
        />
        <IconButton
          icon={X}
          size="sm"
          label={t("code.closeFind")}
          tip={t("code.closeFind")}
          onClick={close}
        />
      </div>
      <div className="code-find__options">
        <IconButton
          icon={CaseSensitive}
          size="sm"
          label={t("code.matchCase")}
          tip={t("code.matchCase")}
          active={caseSensitive}
          aria-pressed={caseSensitive}
          onClick={() => setCaseSensitive((value) => !value)}
        />
        <IconButton
          icon={WholeWord}
          size="sm"
          label={t("code.wholeWord")}
          tip={t("code.wholeWord")}
          active={wholeWord}
          aria-pressed={wholeWord}
          onClick={() => setWholeWord((value) => !value)}
        />
        <IconButton
          icon={Regex}
          size="sm"
          label={t("code.regex")}
          tip={t("code.regex")}
          active={regexp}
          aria-pressed={regexp}
          onClick={() => setRegexp((value) => !value)}
        />
        <span className="code-find__hint" aria-hidden="true">
          <Kbd keys="enter" />
          <Kbd keys="escape" />
        </span>
      </div>
    </div>
  );
}
