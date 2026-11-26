import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Search } from "lucide-react";
import { useT } from "@/i18n";
import { LineIcon } from "@/ui/icon";
import { TextField } from "@/ui/TextField";
import { codeLanguages, filterLanguages, isCommon, languageForTag } from "./languages";

interface CodeLanguagePickerProps {
  /** Current block's language tag, when the cursor is in a fenced block. */
  current: string | null;
  onPick: (tag: string) => void;
}

interface Row {
  id: string;
  tag: string;
  name: string;
  group?: string;
}

/** Filterable language list for fenced code blocks; plain text first. */
export function CodeLanguagePicker({ current, onPick }: CodeLanguagePickerProps) {
  const t = useT();
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  const rows = useMemo<Row[]>(() => {
    const found = filterLanguages(query);
    const out: Row[] = [];
    if (!query.trim()) out.push({ id: "plain", tag: "", name: t("mdToolbar.langNone") });
    let lastGroup = "";
    for (const lang of found) {
      const group = query.trim() ? "" : isCommon(lang) ? t("mdToolbar.langCommon") : t("mdToolbar.langAll");
      out.push({ id: lang.name, tag: lang.tag, name: lang.name, group: group !== lastGroup ? group : undefined });
      lastGroup = group;
    }
    return out;
  }, [query, t]);

  const currentName = current === null ? null : current === "" ? "plain" : (languageForTag(current)?.name ?? null);
  const [active, setActive] = useState(() => Math.max(0, rows.findIndex((r) => r.id === currentName)));

  useEffect(() => {
    setActive(query ? 0 : Math.max(0, rows.findIndex((r) => r.id === currentName)));
    // Only a new query resets the highlight; rows follow from it.
  }, [query]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-index="' + active + '"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (rows.length ? (i + delta + rows.length) % rows.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[active];
      if (row) onPick(row.tag);
      else if (query.trim()) onPick(query.trim());
    }
  };

  const listId = "md-tb-lang-list";
  return (
    <div className="md-tb-lang">
      <TextField
        inputSize="sm"
        autoFocus
        icon={<LineIcon icon={Search} size={12} />}
        placeholder={t("mdToolbar.langFilter")}
        aria-label={t("mdToolbar.langFilter")}
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={rows[active] ? listId + "-" + active : undefined}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div ref={listRef} id={listId} className="md-tb-lang__list" role="listbox" aria-label={t("mdToolbar.codeBlockLang")}>
        {rows.length === 0 ? <div className="md-tb-lang__empty">{t("mdToolbar.langEmpty")}</div> : null}
        {rows.map((row, i) => (
          <div key={row.id} className="md-tb-lang__row-wrap">
            {row.group ? <div className="md-tb-lang__group">{row.group}</div> : null}
            <div
              id={listId + "-" + i}
              data-index={i}
              role="option"
              aria-selected={i === active}
              className={clsx("md-tb-lang__row", i === active && "is-active", row.id === currentName && "is-current")}
              onMouseMove={() => setActive(i)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(row.tag)}
            >
              <span className="md-tb-lang__name">{row.name}</span>
              {row.tag ? <span className="md-tb-lang__tag">{row.tag}</span> : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
