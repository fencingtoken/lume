import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Binary,
  CircleAlert,
  FileDiff,
  FileText,
} from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { EmptyState } from "@/ui/EmptyState";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { fileBase, fileDir } from "./diffModel";
import { parsePatch, type PatchFile, type PatchHunk } from "./patchModel";
import "./git.css";
import { LineIcon } from "@/ui/icon";

const MAX_RENDERED_LINES = 3000;
const MAX_RAW_CHARS = 600_000;

type PatchMode = "parsed" | "raw";

interface RenderHunk {
  hunk: PatchHunk;
  lines: PatchHunk["lines"];
}

interface RenderFile {
  file: PatchFile;
  hunks: RenderHunk[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function statusLetter(file: PatchFile): string {
  if (file.binary) return "B";
  if (file.status === "added") return "A";
  if (file.status === "deleted") return "D";
  if (file.status === "renamed") return "R";
  return "M";
}

export function PatchViewer({ tab }: ViewerProps) {
  const t = useT();
  const relPath = tab.target.kind === "file" ? tab.target.relPath : "";
  const absolutePath = tab.target.kind === "file" ? tab.target.path : "";

  const [file, setFile] = useState<FileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [mode, setMode] = useState<PatchMode>("parsed");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .readFile(absolutePath)
      .then((next) => {
        if (!cancelled) setFile(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setFile(null);
        setError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [absolutePath, reload]);

  const text = file?.kind === "text" ? file.content ?? "" : "";
  const parsed = useMemo(() => parsePatch(text), [text]);

  const rendered = useMemo(() => {
    if (!parsed.looksValid) return { files: [] as RenderFile[], truncated: false };
    let budget = MAX_RENDERED_LINES;
    let truncated = false;
    const files: RenderFile[] = [];
    for (const patchFile of parsed.files) {
      const hunks: RenderHunk[] = [];
      for (const hunk of patchFile.hunks) {
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const lines = hunk.lines.slice(0, budget);
        if (lines.length < hunk.lines.length) truncated = true;
        budget -= lines.length;
        hunks.push({ hunk, lines });
      }
      files.push({ file: patchFile, hunks });
    }
    return { files, truncated };
  }, [parsed]);

  const rawText = text.length > MAX_RAW_CHARS ? text.slice(0, MAX_RAW_CHARS) : text;
  const rawTruncated = text.length > MAX_RAW_CHARS;

  const renderHeaderStats = (
    <div className="patch-head__stats">
      {parsed.looksValid ? (
        <>
          <span>{t("git.patch.files", { n: parsed.files.length })}</span>
          <span className="patch-head__dot" aria-hidden="true">
            ·
          </span>
          <span>{t("git.patch.hunks", { n: parsed.hunks })}</span>
          <span className="patch-stat patch-stat--add">{t("git.additions", { n: parsed.additions })}</span>
          <span className="patch-stat patch-stat--del">{t("git.deletions", { n: parsed.deletions })}</span>
        </>
      ) : null}
    </div>
  );

  return (
    <div className="patch-root">
      <header className="patch-head">
        <span className="patch-head__icon" aria-hidden="true">
          <LineIcon icon={FileDiff} size={16} />
        </span>
        <div className="patch-head__names">
          <span className="patch-head__name">{fileBase(relPath)}</span>
          {fileDir(relPath) ? <span className="patch-head__dir">{fileDir(relPath)}</span> : null}
        </div>
        {!loading && !error ? renderHeaderStats : null}
        <div className="patch-head__actions">
          <Segmented
            size="sm"
            value={mode}
            onChange={(value) => setMode(value as PatchMode)}
            options={[
              { value: "parsed", label: t("git.patch.parsed"), icon: FileText },
              { value: "raw", label: t("git.patch.raw"), icon: FileDiff },
            ]}
          />
        </div>
      </header>

      <div className="patch-body">
        {loading ? (
          <div className="diff-state">
            <Spinner size={16} />
            <span>{t("common.loading")}</span>
          </div>
        ) : error ? (
          <div className="diff-state diff-state--error">
            <LineIcon icon={CircleAlert} size={20} />
            <div className="diff-state__title">{t("common.error")}</div>
            <p className="diff-state__detail">{error}</p>
            <button
              type="button"
              className="lm-btn lm-btn--soft lm-btn--sm"
              onClick={() => setReload((value) => value + 1)}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : !text.trim() ? (
          <EmptyState icon={FileDiff} title={t("git.patch.noHunks")} description={relPath} />
        ) : mode === "raw" ? (
          <div className="patch-raw-wrap">
            {rawTruncated ? <div className="patch-note">{t("git.patch.fileTruncated")}</div> : null}
            <pre className="patch-raw">{rawText}</pre>
          </div>
        ) : !parsed.looksValid ? (
          <div className="patch-parse-error">
            <LineIcon icon={CircleAlert} size={20} />
            <div className="diff-state__title">{t("git.patch.parseError")}</div>
            <p className="diff-state__detail">{t("git.patch.parseErrorDesc")}</p>
            <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" onClick={() => setMode("raw")}>
              {t("git.patch.showRaw")}
            </button>
          </div>
        ) : (
          <div className="patch-scroll">
            {file?.truncated ? <div className="patch-note">{t("git.patch.fileTruncated")}</div> : null}
            {rendered.truncated ? (
              <div className="patch-note">{t("git.patch.truncated", { n: MAX_RENDERED_LINES })}</div>
            ) : null}
            {rendered.files.map(({ file: patchFile, hunks }, index) => (
              <section
                className="patch-file"
                key={patchFile.displayPath + ":" + index}
                data-status={patchFile.status}
              >
                <header className="patch-file__head">
                  <span className={"patch-badge patch-badge--" + patchFile.status} aria-hidden="true">
                    {statusLetter(patchFile)}
                  </span>
                  <span className="patch-file__paths">
                    {patchFile.status === "renamed" && patchFile.oldPath ? (
                      <>
                        <span className="patch-file__old">{patchFile.oldPath}</span>
                        <LineIcon icon={ArrowRight} size={12} aria-hidden="true" />
                        <span className="patch-file__path">{patchFile.displayPath}</span>
                      </>
                    ) : (
                      <span className="patch-file__path">{patchFile.displayPath}</span>
                    )}
                  </span>
                  <span className="patch-file__stats">
                    {patchFile.binary ? (
                      <span className="patch-file__binary">
                        <LineIcon icon={Binary} size={12} aria-hidden="true" />
                        {t("git.binary")}
                      </span>
                    ) : (
                      <>
                        <span className="patch-stat patch-stat--add">
                          {t("git.additions", { n: patchFile.additions })}
                        </span>
                        <span className="patch-stat patch-stat--del">
                          {t("git.deletions", { n: patchFile.deletions })}
                        </span>
                      </>
                    )}
                  </span>
                </header>
                {patchFile.meta.length ? (
                  <div className="patch-file__meta">
                    {patchFile.meta.map((line, lineIndex) => (
                      <div className="patch-meta-line" key={lineIndex}>
                        {line}
                      </div>
                    ))}
                  </div>
                ) : null}
                {patchFile.binary ? <div className="patch-file__empty">{t("git.diffBinary")}</div> : null}
                {!patchFile.binary && patchFile.hunks.length === 0 ? (
                  <div className="patch-file__empty">{t("git.patch.noHunks")}</div>
                ) : null}
                {hunks.map(({ hunk, lines }, hunkIndex) => (
                  <div className="patch-hunk" key={hunk.header + ":" + hunkIndex}>
                    <div className="patch-hunk__head">
                      <span className="patch-hunk__range">
                        @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                      </span>
                      {hunk.section ? <span className="patch-hunk__section">{hunk.section}</span> : null}
                    </div>
                    <div className="patch-lines">
                      {lines.map((line, lineIndex) =>
                        line.kind === "nonewline" ? (
                          <div className="patch-line patch-line--nonewline" key={lineIndex} data-kind="nonewline">
                            <span className="patch-line__num patch-line__num--old" />
                            <span className="patch-line__num patch-line__num--new" />
                            <span className="patch-line__sign" aria-hidden="true">
                              \
                            </span>
                            <span className="patch-line__text">{t("git.diffNoNewline")}</span>
                          </div>
                        ) : (
                          <div className="patch-line" key={lineIndex} data-kind={line.kind}>
                            <span className="patch-line__num patch-line__num--old">
                              {line.oldLine ?? ""}
                            </span>
                            <span className="patch-line__num patch-line__num--new">
                              {line.newLine ?? ""}
                            </span>
                            <span className="patch-line__sign" aria-hidden="true">
                              {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                            </span>
                            <span className="patch-line__text">{line.text || " "}</span>
                          </div>
                        ),
                      )}
                    </div>
                  </div>
                ))}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}