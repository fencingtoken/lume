import { useEffect, useMemo, useRef } from "react";
import { SearchX, TriangleAlert } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Kbd } from "@/ui/Kbd";
import { EmptyState } from "@/ui/EmptyState";
import { Spinner } from "@/ui/Spinner";
import { fileIconFor } from "@/ui/fileIcons";
import { highlightSegments, type FuzzyResult } from "./fuzzy";
import type { FileIndexStatus } from "./useFileIndex";

interface ExplorerFilterProps {
  status: FileIndexStatus;
  error: string | null;
  results: FuzzyResult[];
  selectedIndex: number;
  onSelect: (path: string, preview: boolean) => void;
  onHover: (index: number) => void;
  onRetry: () => void;
}

function Highlighted({ text, indices }: { text: string; indices: number[] }) {
  const segments = useMemo(() => highlightSegments(text, indices), [text, indices]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.hit ? (
          <mark key={index} className="explorer-hit">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

function splitPath(path: string, indices: number[]) {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dirIndices: number[] = [];
  const nameIndices: number[] = [];
  for (const index of indices) {
    if (index < dir.length) dirIndices.push(index);
    else nameIndices.push(index - dir.length);
  }
  return { dir, name, dirIndices, nameIndices };
}

const SKELETON_WIDTHS = [46, 62, 38, 54, 70, 42];

export function ExplorerFilter(props: ExplorerFilterProps) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (props.status !== "ready") return;
    const selected = listRef.current?.querySelector(".explorer-flat-row.is-selected");
    selected?.scrollIntoView({ block: "nearest" });
  }, [props.selectedIndex, props.status]);

  if (props.status === "idle" || props.status === "loading") {
    return (
      <div className="explorer-flat" aria-busy="true">
        {SKELETON_WIDTHS.map((width, index) => (
          <div key={index} className="explorer-skeleton-row explorer-skeleton-row--flat">
            <span className="explorer-skeleton-bar" style={{ width: width + "%" }} />
          </div>
        ))}
      </div>
    );
  }

  if (props.status === "error") {
    return (
      <div className="explorer-index-error" role="alert">
        <span className="explorer-index-error__icon">
          <TriangleAlert size={18} strokeWidth={1.6} />
        </span>
        <div className="explorer-index-error__title">{t("explorer.indexError")}</div>
        {props.error ? <div className="explorer-index-error__detail">{props.error}</div> : null}
        <Button variant="soft" size="sm" onClick={props.onRetry}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  if (!props.results.length) {
    return <EmptyState compact icon={SearchX} title={t("explorer.noResults")} />;
  }

  return (
    <div className="explorer-flat" role="listbox" aria-label={t("explorer.filter")} ref={listRef}>
      {props.results.map((result, index) => {
        const { dir, name, dirIndices, nameIndices } = splitPath(result.path, result.match.indices);
        const icon = fileIconFor(name, false, false);
        const Icon = icon.Icon;
        return (
          <div
            key={result.path}
            role="option"
            aria-selected={index === props.selectedIndex}
            className={"explorer-flat-row" + (index === props.selectedIndex ? " is-selected" : "")}
            title={result.path}
            onMouseEnter={() => props.onHover(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => props.onSelect(result.path, true)}
            onDoubleClick={() => props.onSelect(result.path, false)}
          >
            <span className={"explorer-ic explorer-ic--" + icon.tone + " explorer-flat-row__icon"}>
              <Icon size={13.5} strokeWidth={1.7} />
            </span>
            <span className="explorer-flat-row__path">
              {dir ? (
                <span className="explorer-flat-row__dir">
                  <Highlighted text={dir} indices={dirIndices} />
                </span>
              ) : null}
              <span className="explorer-flat-row__name">
                <Highlighted text={name} indices={nameIndices} />
              </span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ExplorerFilterMeta({
  status,
  count,
}: {
  status: FileIndexStatus;
  count: number;
}) {
  const t = useT();
  return (
    <div className="explorer-filter-meta">
      <span className="explorer-filter-meta__count">
        {status === "loading" || status === "idle" ? (
          <>
            <Spinner size={11} />
            {t("explorer.indexing")}
          </>
        ) : status === "error" ? null : (
          t("explorer.matchCount", { count })
        )}
      </span>
      {status === "ready" ? (
        <span className="explorer-filter-meta__hint">
          <Kbd keys="enter" />
          {t("explorer.open")}
        </span>
      ) : null}
    </div>
  );
}
