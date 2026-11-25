import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import {
  ChevronRight,
  ExternalLink,
  FileArchive,
  FileWarning,
  Lock,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { ViewerProps } from "@/types";
import { useLanguage, useT, type TFn } from "@/i18n";
import { openPath } from "@/lib/ipc";
import { languageLabelForPath } from "@/lib/language";
import { isTauri } from "@/lib/platform";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { TextField } from "@/ui/TextField";
import { useBinaryFile } from "../shared/useBinaryFile";
import { openJsZipArchive, openNativeArchive, type OpenedArchive } from "./archiveSource";
import { zipErrorKey, zipErrorKind } from "./nativeArchive";
import {
  formatBytes,
  humanizeError,
  isProbablyBinary,
  mimeForImage,
} from "./format";
import {
  MAX_VISIBLE_ROWS,
  filterTreeRows,
  firstFilePath,
  visibleTreeRows,
  type ArchiveNode,
  type ArchiveRow,
} from "./tree";
import "../shared/office.css";
import "./zip.css";
import { LineIcon } from "@/ui/icon";

const TEXT_PREVIEW_LIMIT = 512 * 1024;
const IMAGE_PREVIEW_LIMIT = 24 * 1024 * 1024;

type ArchiveStatus = "loading" | "ready" | "encrypted" | "error";

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "text"; entry: ArchiveNode; text: string }
  | { status: "image"; entry: ArchiveNode; url: string }
  | { status: "binary"; entry: ArchiveNode }
  | { status: "unsupported"; entry: ArchiveNode; reason: "size" | "type" }
  | { status: "error"; entry: ArchiveNode; message: string };

/** Native zip errors carry a reason prefix; known reasons get a translation. */
function zipErrorText(message: string, scope: "entry" | "archive", t: TFn): string {
  const key = zipErrorKey(message, scope);
  return key ? t(key) : message;
}

export function ZipViewer({ tab }: ViewerProps) {
  const t = useT();
  const language = useLanguage();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  // In the app the archive is listed and read natively, entry by entry; the
  // browser mock has no zip commands, so it parses the whole file with JSZip.
  const native = isTauri;
  const file = useBinaryFile(native ? null : path);
  const bytes = file.status === "ready" ? file.bytes : null;
  const fileLoading = !native && file.status === "loading";

  const [status, setStatus] = useState<ArchiveStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [archive, setArchive] = useState<OpenedArchive | null>(null);
  const tree = archive?.tree ?? null;
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const [retryToken, setRetryToken] = useState(0);

  const expansionByArchiveRef = useRef<Map<string, Set<string>>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);
  const rawId = useId();
  const rowIdPrefix = "zip-" + rawId.replace(/[^a-zA-Z0-9_-]/g, "");

  const dateFormatter = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch {
      return null;
    }
  }, [language]);

  const shortDateFormatter = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
        month: "short",
        day: "numeric",
      });
    } catch {
      return null;
    }
  }, [language]);

  const formatDate = useCallback(
    (date: Date | null) => {
      if (!date || !dateFormatter) return "";
      try {
        return dateFormatter.format(date);
      } catch {
        return "";
      }
    },
    [dateFormatter],
  );

  const formatShortDate = useCallback(
    (date: Date | null) => {
      if (!date || !shortDateFormatter) return "";
      try {
        return shortDateFormatter.format(date);
      } catch {
        return "";
      }
    },
    [shortDateFormatter],
  );

  // List the archive once per file (per payload in the mock). Nothing is written to disk.
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setLoadError(null);
    setArchive(null);
    setFilter("");
    setSelected(null);
    setFocusedPath(null);
    setPreview({ status: "idle" });
    setExpanded(new Set());

    if (!native && !bytes) return;

    const savedExpansion = expansionByArchiveRef.current.get(path) ?? new Set<string>();
    void (async () => {
      try {
        const opened = native ? await openNativeArchive(path) : await openJsZipArchive(bytes!);
        if (cancelled) return;
        if (opened.locked) {
          setStatus("encrypted");
          return;
        }
        const built = opened.tree;
        setArchive(opened);
        setExpanded(new Set(savedExpansion));
        const initial = firstFilePath(built.root);
        setSelected(initial);
        setFocusedPath(initial);
        setStatus("ready");
      } catch (error) {
        if (cancelled) return;
        const message = humanizeError(error);
        setLoadError(message);
        const locked = zipErrorKind(message) === "encrypted" || /encrypted|password/i.test(message);
        setStatus(locked ? "encrypted" : "error");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [native, bytes, retryToken, path]);

  const filterTerm = filter.trim();
  const treeRows = useMemo(() => {
    if (!tree) return { rows: [] as ArchiveRow[], hidden: 0 };
    return visibleTreeRows(tree, expanded);
  }, [tree, expanded]);
  const filteredRows = useMemo(() => {
    if (!tree || !filterTerm) return null;
    return filterTreeRows(tree, filterTerm);
  }, [tree, filterTerm]);

  const renderedRows = useMemo(() => {
    if (filteredRows) return filteredRows.slice(0, MAX_VISIBLE_ROWS);
    return treeRows.rows;
  }, [filteredRows, treeRows]);

  const hiddenRowCount = filteredRows
    ? Math.max(0, filteredRows.length - renderedRows.length)
    : treeRows.hidden;

  const activeIndex = useMemo(() => {
    if (!renderedRows.length) return -1;
    if (focusedPath) {
      const focused = renderedRows.findIndex((row) => row.node.path === focusedPath);
      if (focused >= 0) return focused;
    }
    if (selected) {
      const selectedIndex = renderedRows.findIndex((row) => row.node.path === selected);
      if (selectedIndex >= 0) return selectedIndex;
    }
    return 0;
  }, [renderedRows, focusedPath, selected]);

  // Only folders that are actually visible in the tree count towards the summary:
  // a nested folder stays remembered when its parent collapses, but it is not
  // "expanded" on screen until the parent opens again.
  const expandedFolderCount = useMemo(
    () => treeRows.rows.filter((row) => row.node.dir && expanded.has(row.node.path)).length,
    [treeRows, expanded],
  );

  // Prepare an in-memory preview for the selected entry; blob URLs are revoked on change and unmount.
  useEffect(() => {
    if (status !== "ready" || !archive || !selected) {
      setPreview({ status: "idle" });
      return;
    }
    const entry = archive.tree.nodesByPath.get(selected);
    const handle = archive.tree.handles.get(selected);
    if (!entry || entry.dir || !handle) {
      setPreview({ status: "idle" });
      return;
    }

    let cancelled = false;
    // Moving to another entry stops inflating this one.
    const reading = new AbortController();
    setPreview({ status: "loading" });

    void (async () => {
      try {
        if (entry.kind === "binary") {
          if (!cancelled) setPreview({ status: "binary", entry });
          return;
        }
        if (entry.kind === "image") {
          if (entry.size > IMAGE_PREVIEW_LIMIT) {
            if (!cancelled) setPreview({ status: "unsupported", entry, reason: "size" });
            return;
          }
          // The directory size above is only a claim; the read itself is capped too.
          const imageBytes = await archive.read(selected, IMAGE_PREVIEW_LIMIT, reading.signal);
          if (cancelled) return;
          if (!imageBytes) {
            setPreview({ status: "unsupported", entry, reason: "size" });
            return;
          }
          const url = URL.createObjectURL(
            new Blob([imageBytes as Uint8Array<ArrayBuffer>], { type: mimeForImage(entry.path) }),
          );
          // Decode before publishing the blob URL: revoking a URL while <img> still has an
          // in-flight request logs a network error, and a preloaded image never flashes blank.
          await new Promise<void>((resolve) => {
            const probe = new Image();
            probe.onload = () => resolve();
            probe.onerror = () => resolve();
            probe.src = url;
          });
          if (cancelled) {
            URL.revokeObjectURL(url);
            return;
          }
          setPreview({ status: "image", entry, url });
          return;
        }
        if (entry.size > TEXT_PREVIEW_LIMIT) {
          if (!cancelled) setPreview({ status: "unsupported", entry, reason: "size" });
          return;
        }
        const textBytes = await archive.read(selected, TEXT_PREVIEW_LIMIT, reading.signal);
        if (cancelled) return;
        if (!textBytes) {
          setPreview({ status: "unsupported", entry, reason: "size" });
          return;
        }
        if (isProbablyBinary(textBytes)) {
          setPreview({ status: "binary", entry });
          return;
        }
        const text = new TextDecoder("utf-8", { fatal: false }).decode(textBytes);
        setPreview({ status: "text", entry, text });
      } catch (error) {
        if (cancelled) return;
        setPreview({ status: "error", entry, message: humanizeError(error) });
      }
    })();

    return () => {
      cancelled = true;
      reading.abort();
    };
  }, [status, selected, archive]);

  useEffect(() => {
    if (preview.status !== "image") return;
    const { url } = preview;
    return () => URL.revokeObjectURL(url);
  }, [preview]);

  const selectedEntry = useMemo(() => {
    if (!tree || !selected) return null;
    const entry = tree.nodesByPath.get(selected);
    return entry && !entry.dir ? entry : null;
  }, [tree, selected]);

  const ready = status === "ready";
  const isEmpty = ready && !!tree && tree.counts.files === 0 && tree.counts.folders === 0;
  const fileError = file.status === "error" ? humanizeError(file.error) : null;
  const displayError = fileError ?? (loadError ? zipErrorText(loadError, "archive", t) : null);

  const openExternal = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);

  const retry = useCallback(() => {
    setLoadError(null);
    setRetryToken((value) => value + 1);
    file.reload();
  }, [file]);

  const rememberExpansion = useCallback(
    (next: Set<string>) => {
      expansionByArchiveRef.current.set(path, next);
      return next;
    },
    [path],
  );

  const setFolderExpanded = useCallback(
    (folderPath: string, open: boolean) => {
      setExpanded((previous) => {
        if (previous.has(folderPath) === open) return previous;
        const next = new Set(previous);
        if (open) next.add(folderPath);
        else next.delete(folderPath);
        return rememberExpansion(next);
      });
      if (!open) {
        setFocusedPath((current) =>
          current && current.startsWith(folderPath + "/") ? folderPath : current,
        );
      }
    },
    [rememberExpansion],
  );

  const toggleFolder = useCallback(
    (folderPath: string) => {
      setFolderExpanded(folderPath, !expanded.has(folderPath));
    },
    [expanded, setFolderExpanded],
  );

  const scrollPathIntoView = useCallback((nodePath: string) => {
    requestAnimationFrame(() => {
      const node = listRef.current?.querySelector<HTMLElement>(
        '[data-path="' + CSS.escape(nodePath) + '"]',
      );
      node?.scrollIntoView({ block: "nearest" });
    });
  }, []);

  const focusRowAt = useCallback(
    (index: number) => {
      const row = renderedRows[index];
      if (!row) return;
      setFocusedPath(row.node.path);
      if (!row.node.dir) setSelected(row.node.path);
      scrollPathIntoView(row.node.path);
    },
    [renderedRows, scrollPathIntoView],
  );

  const activateRow = useCallback(
    (row: ArchiveRow) => {
      if (!row.node.dir) {
        setSelected(row.node.path);
        return;
      }
      if (filterTerm) {
        setFilter(row.node.path + "/");
        return;
      }
      toggleFolder(row.node.path);
    },
    [filterTerm, toggleFolder],
  );

  const clearFilter = useCallback(() => {
    setFilter("");
    listRef.current?.focus();
  }, []);

  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    setKeyboardFocus(true);
    const row = activeIndex >= 0 ? renderedRows[activeIndex] : undefined;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusRowAt(Math.min(renderedRows.length - 1, activeIndex + 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        focusRowAt(Math.max(0, activeIndex - 1));
        return;
      case "Home":
        event.preventDefault();
        focusRowAt(0);
        return;
      case "End":
        event.preventDefault();
        focusRowAt(renderedRows.length - 1);
        return;
      case "ArrowRight": {
        if (!row) return;
        event.preventDefault();
        if (row.node.dir) {
          if (!expanded.has(row.node.path)) setFolderExpanded(row.node.path, true);
          else if (row.node.children.length > 0) focusRowAt(activeIndex + 1);
        }
        return;
      }
      case "ArrowLeft": {
        if (!row) return;
        event.preventDefault();
        if (row.node.dir && expanded.has(row.node.path)) {
          setFolderExpanded(row.node.path, false);
          return;
        }
        if (row.node.depth > 0) {
          const parentPath = row.node.path.slice(0, row.node.path.lastIndexOf("/"));
          const parentIndex = renderedRows.findIndex((item) => item.node.path === parentPath);
          if (parentIndex >= 0) focusRowAt(parentIndex);
        }
        return;
      }
      case "Enter":
      case " ":
        if (!row) return;
        event.preventDefault();
        setFocusedPath(row.node.path);
        activateRow(row);
        return;
      case "Escape":
        if (filterTerm) {
          event.preventDefault();
          clearFilter();
        }
        return;
      default:
        return;
    }
  };

  const selectedKindLabel =
    selectedEntry?.kind === "image"
      ? t("office.zip.image")
      : selectedEntry?.kind === "text"
        ? t("office.zip.text")
        : t("office.zip.binary");

  const parseTruncated = !!tree?.truncated;
  const visibleCapNotice =
    hiddenRowCount > 0
      ? t("office.zip.visibleCap", {
          n: renderedRows.length,
          m: renderedRows.length + hiddenRowCount,
        })
      : null;
  const truncationLabel = parseTruncated
    ? t("office.zip.truncated", { n: (tree?.counts.files ?? 0) + (tree?.counts.folders ?? 0) })
    : null;

  const renderPreview = () => {
    if (preview.status === "idle") {
      return (
        <div className="zip-preview__empty">
          <EmptyState icon={FileArchive} title={t("office.zip.select")} />
        </div>
      );
    }
    if (preview.status === "loading") {
      return (
        <div className="zip-preview__center" role="status">
          <Spinner size={15} />
          <span>{t("common.loading")}</span>
        </div>
      );
    }
    if (preview.status === "text") {
      return <pre className="zip-text">{preview.text}</pre>;
    }
    if (preview.status === "image") {
      return (
        <div className="zip-image-wrap">
          <img className="zip-image" src={preview.url} alt={preview.entry.name} draggable={false} />
        </div>
      );
    }
    if (preview.status === "error") {
      return (
        <div className="zip-preview__empty">
          <EmptyState
            icon={FileWarning}
            title={t("office.zip.error")}
            description={preview.message ? zipErrorText(preview.message, "entry", t) : undefined}
          />
        </div>
      );
    }
    return (
      <div className="zip-meta-card">
        <div className="zip-meta-card__title">{t("office.zip.previewUnavailable")}</div>
        <dl className="zip-meta-grid">
          <dt>{t("office.zip.name")}</dt>
          <dd>{preview.entry.path}</dd>
          <dt>{t("office.zip.size")}</dt>
          <dd>{formatBytes(preview.entry.size)}</dd>
          <dt>{t("office.zip.compressed")}</dt>
          <dd>{formatBytes(preview.entry.compressed)}</dd>
        </dl>
        <div className="zip-meta-card__note">{t("office.zip.unsupported")}</div>
      </div>
    );
  };

  return (
    <div className="office-root zip-root" data-archive={path}>
      <div className="office-toolbar">
        <div className="office-toolbar__title">
          <LineIcon icon={FileArchive} size={14} className="office-toolbar__icon" aria-hidden="true" />
          <span className="office-toolbar__name" title={tab.title}>
            {tab.title}
          </span>
          {ready && tree ? (
            <span className="office-toolbar__meta">
              {t("office.zip.entryCount", { n: tree.counts.files, m: tree.counts.folders })}
              <span className="zip-toolbar-size">{formatBytes(tree.counts.bytes)}</span>
            </span>
          ) : null}
        </div>
        <div className="office-toolbar__spacer" />
        <IconButton
          icon={ExternalLink}
          size="sm"
          label={t("office.zip.openExternal")}
          tip={t("office.zip.openExternal")}
          onClick={openExternal}
        />
      </div>

      {!ready ? (
        <div className="zip-state">
          {fileLoading || status === "loading" ? (
            <>
              <Spinner size={16} />
              <div className="office-state__detail">{t("office.zip.loading")}</div>
            </>
          ) : status === "encrypted" ? (
            <>
              <div className="office-state__icon">
                <LineIcon icon={Lock} size={20} />
              </div>
              <div className="office-state__title">{t("office.zip.encrypted")}</div>
              <div className="office-state__actions">
                <Button size="sm" variant="ghost" onClick={openExternal}>
                  <LineIcon icon={ExternalLink} size={14} />
                  {t("office.zip.openExternal")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="office-state__icon">
                <LineIcon icon={FileWarning} size={20} />
              </div>
              <div className="office-state__title">{t("office.zip.error")}</div>
              {displayError ? <div className="office-state__detail">{displayError}</div> : null}
              <div className="office-state__actions">
                <Button size="sm" variant="soft" onClick={retry}>
                  <LineIcon icon={RefreshCw} size={14} />
                  {t("common.retry")}
                </Button>
                <Button size="sm" variant="ghost" onClick={openExternal}>
                  <LineIcon icon={ExternalLink} size={14} />
                  {t("office.zip.openExternal")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : isEmpty ? (
        <div className="zip-state">
          <div className="office-state__icon">
            <LineIcon icon={FileArchive} size={20} />
          </div>
          <div className="office-state__title">{t("office.zip.empty")}</div>
          <div className="office-state__actions">
            <Button size="sm" variant="ghost" onClick={openExternal}>
              <LineIcon icon={ExternalLink} size={14} />
              {t("office.zip.openExternal")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="zip-body">
          <aside className="zip-list" aria-label={t("office.zip.title")}>
            <div className="zip-list__head">
              <TextField
                inputSize="sm"
                icon={<LineIcon icon={Search} size={14} />}
                value={filter}
                placeholder={t("office.zip.search")}
                aria-label={t("office.zip.search")}
                spellCheck={false}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    clearFilter();
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setKeyboardFocus(true);
                    listRef.current?.focus();
                    focusRowAt(0);
                  }
                }}
                trailing={
                  filter ? (
                    <button
                      type="button"
                      className="zip-filter-clear"
                      aria-label={t("common.close")}
                      onClick={clearFilter}
                    >
                      <LineIcon icon={X} size={12} />
                    </button>
                  ) : null
                }
              />
            </div>
            <div
              ref={listRef}
              className={clsx(
                "zip-list__scroll",
                filteredRows && "is-filtering",
                keyboardFocus && "is-keyboard",
              )}
              role="tree"
              aria-label={t("office.zip.title")}
              aria-activedescendant={
                activeIndex >= 0 ? rowIdPrefix + "-row-" + activeIndex : undefined
              }
              tabIndex={0}
              onKeyDown={onTreeKeyDown}
              onPointerDown={() => {
                setKeyboardFocus(false);
                listRef.current?.focus();
              }}
              onFocus={(event) => {
                setKeyboardFocus(event.currentTarget.matches(":focus-visible"));
              }}
            >
              {renderedRows.map((row, index) => {
                const node = row.node;
                const isDir = node.dir;
                const isOpen = isDir && !filteredRows && expanded.has(node.path);
                const isSelected = !isDir && node.path === selected;
                const label = filteredRows && (isDir || node.path.includes("/")) ? node.path : node.name;
                const rowLabel = isDir
                  ? label + ", " + t("office.zip.folderItems", { n: node.itemCount })
                  : label + ", " + formatBytes(node.size) + (node.date ? ", " + formatDate(node.date) : "");
                return (
                  <div
                    key={node.path}
                    id={rowIdPrefix + "-row-" + index}
                    role="treeitem"
                    aria-level={filteredRows ? 1 : row.depth + 1}
                    aria-expanded={isDir && !filteredRows ? isOpen : undefined}
                    aria-selected={!isDir ? isSelected : undefined}
                    aria-label={rowLabel}
                    data-path={node.path}
                    data-dir={isDir ? "true" : undefined}
                    data-depth={row.depth}
                    title={node.path}
                    className={clsx(
                      "zip-row",
                      isDir && "zip-row--dir",
                      !isDir && "zip-row--" + node.kind,
                      isOpen && "is-open",
                      isSelected && "is-selected",
                      index === activeIndex && "is-focused",
                      filteredRows && "zip-row--flat",
                    )}
                    style={{ "--zip-depth": row.depth } as CSSProperties}
                    onClick={() => {
                      setFocusedPath(node.path);
                      activateRow(row);
                    }}
                  >
                    <span className={clsx("zip-chevron", isOpen && "is-open")} aria-hidden="true">
                      {isDir ? <LineIcon icon={ChevronRight} size={12} /> : null}
                    </span>
                    <FileTypeIcon
                      name={node.name}
                      isDir={isDir}
                      expanded={isOpen}
                      size={18}
                      className="zip-row__icon"
                    />
                    <span className="zip-row__name">{label}</span>
                    {isDir ? (
                      <span
                        className="zip-row__count"
                        title={t("office.zip.folderItems", { n: node.itemCount })}
                      >
                        {node.itemCount}
                      </span>
                    ) : (
                      <span className="zip-row__meta">
                        {node.date ? (
                          <span
                            className="zip-row__date"
                            title={formatDate(node.date)}
                          >
                            {formatShortDate(node.date)}
                          </span>
                        ) : null}
                        <span className="zip-row__size">{formatBytes(node.size)}</span>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="zip-list__foot">
              <div className="zip-list__foot-line">
                <span>{t("office.zip.entryCount", { n: tree?.counts.files ?? 0, m: tree?.counts.folders ?? 0 })}</span>
                <span className="zip-list__foot-size">
                  {t("office.zip.totalSize", { size: formatBytes(tree?.counts.bytes ?? 0) })}
                </span>
              </div>
              <div className="zip-list__foot-line">
                <span>{t("office.zip.expanded", { n: expandedFolderCount })}</span>
                {truncationLabel ? <span>{truncationLabel}</span> : null}
              </div>
              {visibleCapNotice ? (
                <div className="zip-list__foot-notice">{visibleCapNotice}</div>
              ) : null}
            </div>
          </aside>

          <section className="zip-preview" aria-label={t("office.zip.preview")}>
            {selectedEntry ? (
              <div className="zip-preview__head">
                <div className="zip-preview__title" title={selectedEntry.path}>
                  {selectedEntry.path}
                </div>
                <div className="zip-preview__meta">
                  <span className="zip-chip zip-chip--kind">{selectedKindLabel}</span>
                  <span className="zip-chip">{formatBytes(selectedEntry.size)}</span>
                  {selectedEntry.compressed > 0 && selectedEntry.compressed !== selectedEntry.size ? (
                    <span className="zip-chip">
                      {t("office.zip.compressed")} {formatBytes(selectedEntry.compressed)}
                    </span>
                  ) : null}
                  {formatDate(selectedEntry.date) ? (
                    <span className="zip-chip">{formatDate(selectedEntry.date)}</span>
                  ) : null}
                  <span className="zip-chip">{languageLabelForPath(selectedEntry.path)}</span>
                </div>
              </div>
            ) : null}
            <div className="zip-preview__body">{renderPreview()}</div>
          </section>
        </div>
      )}
    </div>
  );
}
