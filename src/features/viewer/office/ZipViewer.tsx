import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  ExternalLink,
  File,
  FileArchive,
  FileImage,
  FileText,
  FileWarning,
  Folder,
  Lock,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { ViewerProps } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { openPath } from "@/lib/ipc";
import { languageLabelForPath } from "@/lib/language";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { TextField } from "@/ui/TextField";
import { useBinaryFile } from "./useBinaryFile";
import {
  basenameOf,
  formatBytes,
  humanizeError,
  isProbablyBinary,
  kindForPath,
  mimeForImage,
  normalizeEntryPath,
  type ZipEntryKind,
} from "./zip/format";
import "./office.css";
import "./zip.css";

const MAX_ARCHIVE_ENTRIES = 5000;
const MAX_VISIBLE_ROWS = 3000;
const TEXT_PREVIEW_LIMIT = 512 * 1024;
const IMAGE_PREVIEW_LIMIT = 24 * 1024 * 1024;

type ArchiveStatus = "loading" | "ready" | "encrypted" | "error";

/** The smallest surface of a JSZip entry this viewer needs (JSZip keeps these private). */
interface ZipEntryHandle {
  name: string;
  dir: boolean;
  date: Date;
  async(type: "uint8array"): Promise<Uint8Array>;
  _data?: {
    compressedSize?: number;
    uncompressedSize?: number;
  };
}

interface ArchiveEntryView {
  path: string;
  name: string;
  dir: boolean;
  depth: number;
  size: number;
  compressed: number;
  date: Date | null;
  kind: ZipEntryKind;
}

interface ArchiveCounts {
  files: number;
  folders: number;
  bytes: number;
}

type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "text"; entry: ArchiveEntryView; text: string }
  | { status: "image"; entry: ArchiveEntryView; url: string }
  | { status: "binary"; entry: ArchiveEntryView }
  | { status: "unsupported"; entry: ArchiveEntryView; reason: "size" | "type" }
  | { status: "error"; entry: ArchiveEntryView; message: string };

interface ArchiveTree {
  entries: ArchiveEntryView[];
  handles: Map<string, ZipEntryHandle>;
  counts: ArchiveCounts;
  truncated: boolean;
}

function buildArchiveTree(files: Record<string, ZipEntryHandle>, limit: number): ArchiveTree {
  const folders = new Map<string, ArchiveEntryView>();
  const list: ArchiveEntryView[] = [];
  const handles = new Map<string, ZipEntryHandle>();
  let fileCount = 0;
  let totalBytes = 0;
  let truncated = false;

  const ensureFolder = (path: string) => {
    if (!path || folders.has(path)) return;
    folders.set(path, {
      path,
      name: basenameOf(path),
      dir: true,
      depth: path.split("/").length - 1,
      size: 0,
      compressed: 0,
      date: null,
      kind: "binary",
    });
    const slash = path.lastIndexOf("/");
    if (slash > 0) ensureFolder(path.slice(0, slash));
  };

  for (const entry of Object.values(files)) {
    if (folders.size + list.length >= limit) {
      truncated = true;
      break;
    }
    const normalized = normalizeEntryPath(entry.name);
    if (!normalized) continue;
    if (entry.dir || /[/]$/.test(entry.name.trim()) || normalized.endsWith("/")) {
      ensureFolder(normalized);
      continue;
    }
    if (fileCount >= limit) {
      truncated = true;
      break;
    }
    const uncompressed = entry._data?.uncompressedSize;
    const compressed = entry._data?.compressedSize;
    const size = typeof uncompressed === "number" && uncompressed >= 0 ? uncompressed : 0;
    const compressedSize = typeof compressed === "number" && compressed >= 0 ? compressed : 0;
    const date = entry.date instanceof Date && !Number.isNaN(entry.date.getTime()) ? entry.date : null;
    list.push({
      path: normalized,
      name: basenameOf(normalized),
      dir: false,
      depth: normalized.split("/").length - 1,
      size,
      compressed: compressedSize,
      date,
      kind: kindForPath(normalized),
    });
    handles.set(normalized, entry);
    fileCount += 1;
    totalBytes += size;
    const segments = normalized.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      ensureFolder(segments.slice(0, index).join("/"));
    }
  }

  const entries = [...folders.values(), ...list].sort((left, right) =>
    left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" }),
  );

  return {
    entries,
    handles,
    counts: { files: fileCount, folders: folders.size, bytes: totalBytes },
    truncated,
  };
}

export function ZipViewer({ tab }: ViewerProps) {
  const t = useT();
  const language = useLanguage();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const file = useBinaryFile(path);
  const bytes = file.status === "ready" ? file.bytes : null;

  const [status, setStatus] = useState<ArchiveStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [entries, setEntries] = useState<ArchiveEntryView[]>([]);
  const [counts, setCounts] = useState<ArchiveCounts>({ files: 0, folders: 0, bytes: 0 });
  const [archiveTruncated, setArchiveTruncated] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const [retryToken, setRetryToken] = useState(0);

  const handlesRef = useRef<Map<string, ZipEntryHandle>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);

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

  const formatDate = useCallback(
    (date: Date | null) => {
      if (!date || !dateFormatter) return "—";
      try {
        return dateFormatter.format(date);
      } catch {
        return "—";
      }
    },
    [dateFormatter],
  );

  // Parse the archive once per binary payload. Nothing is written to disk.
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setLoadError(null);
    setEntries([]);
    setCounts({ files: 0, folders: 0, bytes: 0 });
    setArchiveTruncated(false);
    setFilter("");
    setSelected(null);
    setPreview({ status: "idle" });
    handlesRef.current = new Map();

    if (!bytes) return;

    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    void (async () => {
      try {
        const { default: JSZip } = await import("jszip");
        if (cancelled) return;
        const zip = await JSZip.loadAsync(buffer);
        if (cancelled) return;
        const tree = buildArchiveTree(
          zip.files as unknown as Record<string, ZipEntryHandle>,
          MAX_ARCHIVE_ENTRIES,
        );
        handlesRef.current = tree.handles;
        setEntries(tree.entries);
        setCounts(tree.counts);
        setArchiveTruncated(tree.truncated);
        setStatus("ready");
        const first = tree.entries.find((entry) => !entry.dir);
        if (first) setSelected(first.path);
      } catch (error) {
        if (cancelled) return;
        const message = humanizeError(error);
        setLoadError(message);
        setStatus(/encrypted|password/i.test(message) ? "encrypted" : "error");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bytes, retryToken]);

  // Prepare an in-memory preview for the selected entry; blob URLs are revoked on change and unmount.
  useEffect(() => {
    if (status !== "ready" || !selected) {
      setPreview({ status: "idle" });
      return;
    }
    const entry = entries.find((item) => !item.dir && item.path === selected);
    const handle = handlesRef.current.get(selected);
    if (!entry || !handle) {
      setPreview({ status: "idle" });
      return;
    }

    let cancelled = false;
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
          const imageBytes = await handle.async("uint8array");
          if (cancelled) return;
          if (imageBytes.byteLength > IMAGE_PREVIEW_LIMIT) {
            setPreview({ status: "unsupported", entry, reason: "size" });
            return;
          }
          const copy = imageBytes.buffer.slice(
            imageBytes.byteOffset,
            imageBytes.byteOffset + imageBytes.byteLength,
          ) as ArrayBuffer;
          const url = URL.createObjectURL(new Blob([copy], { type: mimeForImage(entry.path) }));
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
        const textBytes = await handle.async("uint8array");
        if (cancelled) return;
        if (textBytes.byteLength > TEXT_PREVIEW_LIMIT) {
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
    };
  }, [status, selected, entries]);

  useEffect(() => {
    if (preview.status !== "image") return;
    const { url } = preview;
    return () => URL.revokeObjectURL(url);
  }, [preview]);

  const filterTerm = filter.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!filterTerm) return entries;
    return entries.filter((entry) => entry.path.toLowerCase().includes(filterTerm));
  }, [entries, filterTerm]);
  const visibleRows = filteredEntries.length > MAX_VISIBLE_ROWS
    ? filteredEntries.slice(0, MAX_VISIBLE_ROWS)
    : filteredEntries;
  const rowsHidden = filteredEntries.length - visibleRows.length;

  const selectedEntry = useMemo(
    () => (selected ? entries.find((entry) => !entry.dir && entry.path === selected) ?? null : null),
    [entries, selected],
  );

  const ready = status === "ready";
  const isEmpty = ready && counts.files === 0;
  const fileError = file.status === "error" ? humanizeError(file.error) : null;
  const displayError = fileError ?? loadError;

  const openExternal = useCallback(() => {
    if (path) void openPath(path);
  }, [path]);

  const retry = useCallback(() => {
    setLoadError(null);
    setRetryToken((value) => value + 1);
    file.reload();
  }, [file]);

  const moveSelection = useCallback(
    (direction: 1 | -1) => {
      const fileRows = visibleRows.filter((entry) => !entry.dir);
      if (!fileRows.length) return;
      const current = fileRows.findIndex((entry) => entry.path === selected);
      const nextIndex = Math.min(
        fileRows.length - 1,
        Math.max(0, current < 0 ? 0 : current + direction),
      );
      const next = fileRows[nextIndex];
      if (!next) return;
      setSelected(next.path);
      requestAnimationFrame(() => {
        const node = listRef.current?.querySelector<HTMLElement>(
          '[data-path="' + CSS.escape(next.path) + '"]',
        );
        node?.scrollIntoView({ block: "nearest" });
      });
    },
    [visibleRows, selected],
  );

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      const first = visibleRows.find((entry) => !entry.dir);
      if (first) setSelected(first.path);
    } else if (event.key === "End") {
      event.preventDefault();
      const files = visibleRows.filter((entry) => !entry.dir);
      const last = files[files.length - 1];
      if (last) setSelected(last.path);
    } else if (event.key === "Escape" && filterTerm) {
      event.preventDefault();
      setFilter("");
    }
  };

  const selectedKindLabel =
    selectedEntry?.kind === "image"
      ? t("office.zip.image")
      : selectedEntry?.kind === "text"
        ? t("office.zip.text")
        : t("office.zip.binary");

  const rowsTruncated = archiveTruncated || rowsHidden > 0;
  const truncationLabel = rowsHidden > 0
    ? t("office.zip.truncated", { n: visibleRows.length })
    : archiveTruncated
      ? t("office.zip.truncated", { n: entries.length })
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
            description={preview.message || undefined}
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
    <div className="office-root zip-root">
      <div className="office-toolbar">
        <div className="office-toolbar__title">
          <FileArchive size={14} className="office-toolbar__icon" aria-hidden="true" />
          <span className="office-toolbar__name" title={tab.title}>
            {tab.title}
          </span>
          {ready ? (
            <span className="office-toolbar__meta">
              {t("office.zip.entryCount", { n: counts.files, m: counts.folders })}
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
          {file.status === "loading" || status === "loading" ? (
            <>
              <Spinner size={16} />
              <div className="office-state__detail">{t("office.zip.loading")}</div>
            </>
          ) : status === "encrypted" ? (
            <>
              <div className="office-state__icon">
                <Lock size={20} strokeWidth={1.6} />
              </div>
              <div className="office-state__title">{t("office.zip.encrypted")}</div>
              <div className="office-state__actions">
                <Button size="sm" variant="ghost" onClick={openExternal}>
                  <ExternalLink size={13} />
                  {t("office.zip.openExternal")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="office-state__icon">
                <FileWarning size={20} strokeWidth={1.6} />
              </div>
              <div className="office-state__title">{t("office.zip.error")}</div>
              {displayError ? <div className="office-state__detail">{displayError}</div> : null}
              <div className="office-state__actions">
                <Button size="sm" variant="soft" onClick={retry}>
                  <RefreshCw size={13} />
                  {t("common.retry")}
                </Button>
                <Button size="sm" variant="ghost" onClick={openExternal}>
                  <ExternalLink size={13} />
                  {t("office.zip.openExternal")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : isEmpty ? (
        <div className="zip-state">
          <div className="office-state__icon">
            <FileArchive size={20} strokeWidth={1.6} />
          </div>
          <div className="office-state__title">{t("office.zip.empty")}</div>
          <div className="office-state__actions">
            <Button size="sm" variant="ghost" onClick={openExternal}>
              <ExternalLink size={13} />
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
                icon={<Search size={13} />}
                value={filter}
                placeholder={t("office.zip.search")}
                aria-label={t("office.zip.search")}
                spellCheck={false}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setFilter("");
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    listRef.current?.focus();
                    moveSelection(1);
                  }
                }}
                trailing={
                  filter ? (
                    <button
                      type="button"
                      className="zip-filter-clear"
                      aria-label={t("common.close")}
                      onClick={() => setFilter("")}
                    >
                      <X size={12} />
                    </button>
                  ) : null
                }
              />
            </div>
            <div
              ref={listRef}
              className="zip-list__scroll"
              role="listbox"
              aria-label={t("office.zip.title")}
              tabIndex={0}
              onKeyDown={onListKeyDown}
            >
              {visibleRows.map((entry) => {
                const isSelected = !entry.dir && entry.path === selected;
                const Icon = entry.dir
                  ? Folder
                  : entry.kind === "image"
                    ? FileImage
                    : entry.kind === "text"
                      ? FileText
                      : File;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-path={entry.path}
                    title={entry.path}
                    className={clsx(
                      "zip-row",
                      entry.dir && "zip-row--dir",
                      "zip-row--" + entry.kind,
                      isSelected && "is-selected",
                    )}
                    style={{ paddingLeft: 7 + entry.depth * 14 }}
                    onClick={() => {
                      if (entry.dir) {
                        setFilter(entry.path + "/");
                        return;
                      }
                      setSelected(entry.path);
                    }}
                  >
                    <Icon size={13} strokeWidth={1.7} className="zip-row__icon" aria-hidden="true" />
                    <span className="zip-row__name">{entry.name}</span>
                    {!entry.dir ? (
                      <span className="zip-row__size">{formatBytes(entry.size)}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            {truncationLabel || filterTerm ? (
              <div className="zip-list__foot">
                <span>{t("office.zip.entries", { n: filteredEntries.length })}</span>
                {truncationLabel ? <span>{truncationLabel}</span> : null}
              </div>
            ) : null}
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
                  {selectedEntry.date ? (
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
