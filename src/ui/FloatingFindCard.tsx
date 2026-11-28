import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import clsx from "clsx";
import { useT } from "@/i18n";
import { LineIcon } from "./icon";

export interface FindQueryOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

export interface FloatingFindCardProps {
  query: string;
  options: FindQueryOptions;
  /** 1-based current match index (0 when none). */
  current: number;
  total: number;
  capped?: boolean;
  invalid?: boolean;
  placeholder?: string;
  className?: string;
  /** Bumped each time Cmd+F is pressed while already open, to re-focus and select. */
  focusToken?: number;
  onQueryChange: (query: string) => void;
  onOptionsChange: (options: FindQueryOptions) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

/**
 * Read-only floating find card matching CodeMirror's .lm-find visual and
 * keyboard contract (Enter / Shift+Enter, Cmd+G / Shift+Cmd+G, F3, Escape).
 */
export function FloatingFindCard({
  query,
  options,
  current,
  total,
  capped = false,
  invalid = false,
  placeholder,
  className,
  focusToken = 0,
  onQueryChange,
  onOptionsChange,
  onNext,
  onPrev,
  onClose,
}: FloatingFindCardProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusToken]);

  const countText =
    !query || invalid
      ? ""
      : total > 0
        ? t("code.findCount", { current, total: total + (capped ? "+" : "") })
        : t("code.noMatches");

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter" || event.key === "F3") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onPrev();
      else onNext();
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onPrev();
      else onNext();
      return;
    }
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  };

  const preventBlur = (event: React.MouseEvent) => event.preventDefault();

  return (
    <div
      className={clsx("lm-find is-readonly lm-find--floating", className)}
      data-invalid={invalid ? "" : undefined}
      data-floating-find=""
      role="search"
      aria-label={t("viewer.find")}
      onKeyDown={handleKeyDown}
    >
      <div className="lm-find__row">
        <div className="lm-find__box">
          <input
            ref={inputRef}
            type="text"
            name="search"
            main-field="true"
            className="lm-find__input"
            value={query}
            placeholder={placeholder ?? t("viewer.find")}
            aria-label={t("viewer.find")}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => onQueryChange(event.currentTarget.value)}
          />
          <span className="cm-search-count" aria-live="polite">
            {countText}
          </span>
          <button
            type="button"
            name="case"
            className="lm-find__opt"
            title={t("viewer.matchCase")}
            aria-label={t("viewer.matchCase")}
            aria-pressed={options.caseSensitive}
            onMouseDown={preventBlur}
            onClick={() => onOptionsChange({ ...options, caseSensitive: !options.caseSensitive })}
          >
            <span aria-hidden="true">Aa</span>
          </button>
          <button
            type="button"
            name="word"
            className="lm-find__opt"
            title={t("viewer.byWord")}
            aria-label={t("viewer.byWord")}
            aria-pressed={options.wholeWord}
            onMouseDown={preventBlur}
            onClick={() => onOptionsChange({ ...options, wholeWord: !options.wholeWord })}
          >
            <span aria-hidden="true">ab</span>
          </button>
          <button
            type="button"
            name="re"
            className="lm-find__opt"
            title={t("viewer.regexp")}
            aria-label={t("viewer.regexp")}
            aria-pressed={options.regexp}
            onMouseDown={preventBlur}
            onClick={() => onOptionsChange({ ...options, regexp: !options.regexp })}
          >
            <span aria-hidden="true">.*</span>
          </button>
        </div>
        <button
          type="button"
          name="prev"
          className="lm-find__btn"
          title={t("viewer.previous")}
          aria-label={t("viewer.previous")}
          disabled={total === 0}
          onMouseDown={preventBlur}
          onClick={onPrev}
        >
          <LineIcon icon={ChevronUp} size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          name="next"
          className="lm-find__btn"
          title={t("viewer.next")}
          aria-label={t("viewer.next")}
          disabled={total === 0}
          onMouseDown={preventBlur}
          onClick={onNext}
        >
          <LineIcon icon={ChevronDown} size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          name="close"
          className="lm-find__btn"
          title={t("common.close")}
          aria-label={t("common.close")}
          onMouseDown={preventBlur}
          onClick={onClose}
        >
          <LineIcon icon={X} size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
