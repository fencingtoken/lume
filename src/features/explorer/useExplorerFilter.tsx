import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Search, X } from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import { TextField } from "@/ui/TextField";
import { LineIcon } from "@/ui/icon";
import { ExplorerFilter, ExplorerFilterMeta } from "./ExplorerFilter";
import { fuzzyRank } from "./fuzzy";
import { resolveIndexPath, useFileIndex } from "./useFileIndex";

const RESULT_LIMIT = 300;

export interface ExplorerFilterState {
  open: boolean;
  toggle: () => void;
  /** The filter bar under the header, or null while closed. */
  bar: ReactNode;
  /** The flat result list replacing the tree, or null while no query is typed. */
  body: ReactNode;
}

/**
 * The explorer's fuzzy file filter, shared by the single-folder and the
 * multi-root sidebar. A group indexes every available root and shows hits as
 * "<root name>/path", the same way quick open does.
 */
export function useExplorerFilter(workspace: Workspace | null, usable: boolean): ExplorerFilterState {
  const t = useT();
  const openFile = useAppStore((state) => state.openFile);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);

  const index = useFileIndex(workspace, open && usable);
  const active = open && usable && query.trim().length > 0;
  const results = useMemo(
    () => (active && index.status === "ready" ? fuzzyRank(query, index.paths, RESULT_LIMIT) : []),
    [active, index.status, index.paths, query],
  );

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const workspaceId = workspace?.id ?? null;
  useEffect(() => {
    setQuery("");
    setOpen(false);
  }, [workspaceId]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setSelectedIndex(0);
  }, []);

  // Escape outside the field (focus in the result list) clears, then closes.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(".explorer-filterbar")) return;
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        setSelectedIndex(0);
      } else {
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, query, close]);

  const toggle = useCallback(() => {
    if (open) close();
    else setOpen(true);
  }, [open, close]);

  const targets = index.targets;
  const select = useCallback(
    (hit: string, preview: boolean) => {
      const path = resolveIndexPath(targets, hit);
      if (!path || !workspaceId) return;
      openFile(path, preview ? { preview: true, workspaceId } : { workspaceId });
    },
    [openFile, targets, workspaceId],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        setSelectedIndex(0);
      } else {
        close();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (!results.length) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setSelectedIndex((current) => {
        const base = current < 0 ? (delta === 1 ? -1 : 0) : current;
        return Math.max(0, Math.min(results.length - 1, base + delta));
      });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const result = results[Math.max(0, selectedIndex)] ?? results[0];
      if (result) select(result.path, false);
    }
  };

  const bar =
    open && usable ? (
      <div className="explorer-filterbar">
        <TextField
          inputSize="sm"
          icon={<LineIcon icon={Search} size={14} />}
          placeholder={t("explorer.filterPlaceholder")}
          value={query}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          aria-label={t("explorer.filter")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          trailing={
            query ? (
              <button
                type="button"
                className="explorer-filter-clear"
                aria-label={t("explorer.clearFilter")}
                onClick={() => setQuery("")}
              >
                <LineIcon icon={X} size={12} />
              </button>
            ) : (
              <Kbd keys="escape" />
            )
          }
        />
      </div>
    ) : null;

  const body = active ? (
    <>
      <ExplorerFilterMeta status={index.status} count={results.length} />
      <ExplorerFilter
        status={index.status}
        error={index.error}
        results={results}
        selectedIndex={selectedIndex}
        onSelect={select}
        onHover={setSelectedIndex}
        onRetry={index.reload}
      />
    </>
  ) : null;

  return { open, toggle, bar, body };
}
