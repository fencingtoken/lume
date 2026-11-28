import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  FileCode2,
  FileWarning,
  Search,
} from "lucide-react";
import katex from "katex";
import type { FileContent, ViewerProps } from "@/types";
import { api } from "@/lib/ipc";
import { formatBytes, formatTime } from "@/lib/format";
import { baseName } from "@/lib/path";
import { useAppStore } from "@/store/appStore";
import { useLanguage, useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { useDomFind } from "@/features/viewer/shared/useDomFind";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import { EmptyState } from "@/ui/EmptyState";
import { Spinner } from "@/ui/Spinner";
import { highlightCode, languageLabelFor } from "@/features/viewer/markdown/highlight";
import { renderMarkdown, type Heading, type RenderResult } from "@/features/viewer/markdown/markdown";
import {
  registerHeadingScroll,
  resetOutline,
  useOutlineStore,
} from "@/features/viewer/markdown/outlineStore";
import { attachMermaid } from "@/features/viewer/markdown/mermaid";
import { sanitizeHtml } from "@/features/viewer/markdown/sanitize";
import { matchAnchor } from "@/features/viewer/markdown/slug";
import { useMarkdownDom } from "@/features/viewer/markdown/useMarkdownDom";
import { HtmlOutput } from "./HtmlOutput";
import { latexBody, svgDataUrl } from "./outputs";
import "@/features/viewer/markdown/markdown.css";
import "./notebook.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";
import { shortcut } from "@/lib/platform";

/**
 * Read-only .ipynb viewer: markdown cells reuse the document renderer, code
 * cells use the same highlight.js mapping, outputs are rendered defensively.
 */

interface NotebookOutput {
  output_type?: string;
  name?: string;
  text?: string | string[];
  data?: Record<string, string | string[] | undefined>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
  execution_count?: number | null;
}

interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
  execution_count?: number | null;
  outputs?: NotebookOutput[];
  metadata?: Record<string, unknown>;
}

interface NotebookDocument {
  cells?: NotebookCell[];
  metadata?: {
    kernelspec?: { display_name?: string; language?: string; name?: string };
    language_info?: { name?: string; version?: string };
  };
  nbformat?: number;
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "too-large"; size: number }
  | { status: "ready"; file: FileContent };

// Notebooks carry their plots as base64, so they outgrow the 2 MB text-read
// default. A read cut at the limit is not parseable JSON and is reported as too
// large instead of as a parse error.
const NOTEBOOK_READ_LIMIT = 32 * 1024 * 1024;

type ParsedNotebook =
  | { status: "empty" }
  | { status: "parse-error"; message: string }
  | { status: "ready"; cells: NotebookCell[]; title: string; language: string; kernel: string };

const ANSI_PATTERN = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "");
}

function joinText(value: string | string[] | undefined | null): string {
  if (Array.isArray(value)) return value.join("");
  return typeof value === "string" ? value : "";
}

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

/** An element with this id inside an HTML output; querySelector stops at shadow roots. */
function findInOutputs(root: HTMLElement, anchor: string): HTMLElement | undefined {
  const selector = '[id="' + cssEscape(anchor) + '"]';
  for (const host of Array.from(root.querySelectorAll<HTMLElement>(".nb-out__html"))) {
    const match = host.shadowRoot?.querySelector<HTMLElement>(selector);
    if (match) return match;
  }
  return undefined;
}

/** A heading whose slug, without the cell prefix, matches a GitHub-style fragment. */
function findHeadingBySlug(root: HTMLElement, anchor: string): HTMLElement | undefined {
  const headings = Array.from(root.querySelectorAll<HTMLElement>("[data-heading]"));
  const slugs = headings.map((heading) => (heading.dataset.heading ?? "").replace(/^nb\d+-/, ""));
  const match = matchAnchor(anchor, slugs);
  return match === null ? undefined : headings[slugs.indexOf(match)];
}

function renderLatex(value: string): string {
  try {
    return katex.renderToString(latexBody(value), {
      displayMode: true,
      throwOnError: false,
      strict: "ignore",
      output: "htmlAndMathml",
    });
  } catch {
    return "";
  }
}

function CollapsibleText({
  text,
  variant,
}: {
  text: string;
  variant: "text" | "stream" | "error";
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => stripAnsi(text).replace(/\n+$/, "").split("\n"), [text]);
  const limit = 12;
  const collapsible = lines.length > limit;
  const visible = collapsible && !expanded ? lines.slice(0, limit) : lines;
  return (
    <div className={clsx("nb-out__text", "nb-out__text--" + variant)}>
      <pre>
        <code>{visible.join("\n")}</code>
      </pre>
      {collapsible ? (
        <button
          type="button"
          className="nb-out__toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <LineIcon icon={ChevronUp} size={12} /> : <LineIcon icon={ChevronDown} size={12} />}
          <span>
            {expanded
              ? t("notebook.lessLines")
              : t("notebook.moreLines", { n: lines.length - limit })}
          </span>
        </button>
      ) : null}
    </div>
  );
}

// Memoized: outputs are parsed once per load, and a viewer re-render (any
// settings change) must not sanitize every HTML output again.
const NotebookOutputView = memo(function NotebookOutputView({ output }: { output: NotebookOutput }) {
  const t = useT();
  const type = output.output_type;

  if (type === "stream") {
    const text = joinText(output.text);
    if (!text.trim()) return null;
    return (
      <div className="nb-out">
        <div className="nb-out__type">
          <span>{output.name === "stderr" ? "stderr" : t("notebook.stream")}</span>
        </div>
        <CollapsibleText text={text} variant={output.name === "stderr" ? "error" : "stream"} />
      </div>
    );
  }

  if (type === "error") {
    const traceback = Array.isArray(output.traceback) ? output.traceback.join("\n") : "";
    const text = stripAnsi(traceback || (output.ename ?? "") + ": " + (output.evalue ?? ""));
    return (
      <div className="nb-out nb-out--error">
        <div className="nb-out__type nb-out__type--error">
          <LineIcon icon={AlertCircle} size={12} />
          <span>{output.ename ?? t("notebook.errorOutput")}</span>
          {output.evalue ? <code className="nb-out__evalue">{output.evalue}</code> : null}
        </div>
        <CollapsibleText text={text} variant="error" />
      </div>
    );
  }

  if (type === "execute_result" || type === "display_data" || type === "update_display_data") {
    const data = output.data ?? {};
    const html = joinText(data["text/html"]);
    if (html) {
      return (
        <div className="nb-out">
          <div className="nb-out__type">
            <span>{t("notebook.output")}</span>
          </div>
          <HtmlOutput html={html} />
        </div>
      );
    }
    const svg = joinText(data["image/svg+xml"]);
    const svgUrl = svg ? svgDataUrl(svg) : "";
    if (svgUrl) {
      return (
        <div className="nb-out">
          <div className="nb-out__svg">
            <img src={svgUrl} alt={t("notebook.imageOutput")} loading="lazy" />
          </div>
        </div>
      );
    }
    const png = joinText(data["image/png"]);
    if (png) {
      return (
        <div className="nb-out nb-out--image">
          <img
            src={"data:image/png;base64," + png.replace(/\s+/g, "")}
            alt={t("notebook.imageOutput")}
            loading="lazy"
          />
        </div>
      );
    }
    const jpeg = joinText(data["image/jpeg"]);
    if (jpeg) {
      return (
        <div className="nb-out nb-out--image">
          <img
            src={"data:image/jpeg;base64," + jpeg.replace(/\s+/g, "")}
            alt={t("notebook.imageOutput")}
            loading="lazy"
          />
        </div>
      );
    }
    const latex = joinText(data["text/latex"]);
    if (latex) {
      const markup = renderLatex(latex);
      if (markup) {
        return (
          <div className="nb-out">
            <div
              className="nb-out__html nb-out__html--math"
              dangerouslySetInnerHTML={{ __html: sanitizeHtml(markup) }}
            />
          </div>
        );
      }
    }
    const plain = joinText(data["text/plain"]);
    if (plain) {
      return (
        <div className="nb-out nb-out--result">
          <CollapsibleText text={plain} variant="text" />
        </div>
      );
    }
    const json = data["application/json"];
    if (json !== undefined) {
      const text = typeof json === "string" ? json : JSON.stringify(json, null, 2);
      return (
        <div className="nb-out nb-out--result">
          <CollapsibleText text={text} variant="text" />
        </div>
      );
    }
    return null;
  }

  return null;
});

function MarkdownCellView({
  html,
  source,
  index,
}: {
  html: string;
  source: string;
  index: number;
}) {
  const t = useT();
  const [raw, setRaw] = useState(false);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const docFontSize = useAppStore((state) => state.settings.docFontSize);
  // Each cell runs Mermaid on its own content: switching a cell back from its
  // source view mounts fresh placeholders that a notebook-wide pass, attached
  // once, would leave spinning.
  useEffect(() => {
    if (raw || !contentNode || !html.includes("data-mermaid")) return;
    return attachMermaid(contentNode);
    // The document size re-runs the pass: diagram labels follow it.
  }, [raw, contentNode, html, docFontSize]);
  return (
    <article className="nb-cell nb-cell--markdown">
      <div className="nb-gutter">
        <span className="nb-gutter__index">{index + 1}</span>
      </div>
      <div className="nb-cell__body">
        <button
          type="button"
          className="nb-cell__action"
          aria-label={raw ? t("notebook.showRendered") : t("notebook.showSource")}
          data-tip={raw ? t("notebook.showRendered") : t("notebook.showSource")}
          data-tip-pos="top"
          onClick={() => setRaw((value) => !value)}
        >
          <LineIcon icon={Code2} size={14} />
        </button>
        {raw ? (
          <pre className="nb-cell__raw">
            <code>{source}</code>
          </pre>
        ) : (
          <div
            ref={setContentNode}
            className="md-content nb-markdown"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
    </article>
  );
}

function CodeCellView({
  source,
  language,
  languageId,
  executionCount,
  outputs,
}: {
  source: string;
  language: string;
  languageId: string;
  executionCount: number | null;
  outputs: NotebookOutput[];
}) {
  const t = useT();
  const label = languageLabelFor(languageId);
  const highlighted = useMemo(() => highlightCode(source, languageId), [source, languageId]);
  const count = executionCount === null || executionCount === undefined ? "\u00a0" : String(executionCount);
  return (
    <article className="nb-cell nb-cell--code">
      <div className="nb-gutter">
        <span className="nb-gutter__exec">[{count}]</span>
      </div>
      <div className="nb-cell__body">
        <div className="nb-code" data-code-block="1">
          <div className="nb-code__head">
            <span className="nb-code__lang">{label}</span>
            <button
              type="button"
              className="nb-copy"
              data-copy-code="1"
              aria-label={t("markdown.copyCode")}
            >
              <LineIcon icon={Copy} size={14} className="nb-copy__icon" />
              <LineIcon icon={Check} size={14} className="nb-copy__icon nb-copy__icon--check" />
            </button>
          </div>
          <pre className="nb-code__pre">
            <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
          </pre>
        </div>
        {outputs.length > 0 ? (
          <div className="nb-outputs">
            {outputs.map((output, outputIndex) => (
              <NotebookOutputView key={outputIndex} output={output} />
            ))}
          </div>
        ) : null}
      </div>
    </article>
  );
}

export function NotebookViewer({ tab, workspace, active = true }: ViewerProps) {
  const t = useT();
  const lang = useLanguage();
  const settings = useAppStore((state) => state.settings);

  const filePath = tab.target.kind === "file" ? tab.target.path : "";
  const relPath = tab.target.kind === "file" ? tab.target.relPath : filePath;

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentDomRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const setContentNodeRef = useCallback((node: HTMLDivElement | null) => {
    contentDomRef.current = node;
    setContentNode(node);
  }, []);

  useEffect(() => {
    if (!filePath) {
      setLoad({ status: "error", message: "Missing file path" });
      return;
    }
    let cancelled = false;
    setLoad({ status: "loading" });
    api
      .readFile(filePath, NOTEBOOK_READ_LIMIT)
      .then((file) => {
        if (cancelled) return;
        if (file.truncated) {
          setLoad({ status: "too-large", size: file.size });
          return;
        }
        if (file.kind !== "text" || file.content === null) {
          setLoad({ status: "error", message: file.kind + " · " + file.name });
          return;
        }
        setLoad({ status: "ready", file });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoad({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, reloadToken]);

  const raw = load.status === "ready" ? load.file.content ?? "" : "";

  const parsed = useMemo<ParsedNotebook>(() => {
    if (!raw.trim()) return { status: "empty" };
    try {
      const document = JSON.parse(raw) as NotebookDocument;
      if (!document || !Array.isArray(document.cells)) {
        return { status: "parse-error", message: "cells[] missing" };
      }
      let cells = document.cells;
      let title = baseName(filePath).replace(/\.ipynb$/i, "");
      const first = cells[0];
      if (first && first.cell_type === "markdown") {
        const firstSource = joinText(first.source);
        const match = /^#\s+(.+?)\s*(?:\n|$)/.exec(firstSource);
        if (match) {
          title = match[1].trim();
          cells = [
            { ...first, source: firstSource.slice(match[0].length).replace(/^\n+/, "") },
            ...cells.slice(1),
          ];
        }
      }
      const kernelSpec = document.metadata?.kernelspec;
      const languageInfo = document.metadata?.language_info;
      const language = languageInfo?.name ?? kernelSpec?.language ?? "python";
      const kernelParts = [kernelSpec?.display_name, languageInfo?.version].filter(Boolean) as string[];
      const kernel = kernelParts.length > 0 ? kernelParts.join(" ") : language;
      return { status: "ready", cells, title, language, kernel };
    } catch (error) {
      return { status: "parse-error", message: error instanceof Error ? error.message : String(error) };
    }
  }, [raw, filePath]);

  const markdownCells = useMemo(() => {
    if (parsed.status !== "ready") return [];
    return parsed.cells.map((cell, index) =>
      cell.cell_type === "markdown"
        ? renderMarkdown(joinText(cell.source), {
            lang,
            basePath: filePath,
            workspacePath: workspace.path,
            idPrefix: "nb" + index + "-",
          })
        : null,
    );
  }, [parsed, lang, filePath, workspace.path]);

  const scrollToAnchor = useCallback((anchor: string) => {
    const container = scrollRef.current;
    const root = contentNode;
    if (!container || !root) return;
    // Notebook cells prefix heading ids ("nb3-result"), so fall back to a
    // suffix match for links written inside a cell as "#result".
    const target =
      root.querySelector<HTMLElement>('[id="' + cssEscape(anchor) + '"]') ??
      findInOutputs(root, anchor) ??
      Array.from(root.querySelectorAll<HTMLElement>("[id]")).find((element) =>
        element.id.endsWith("-" + anchor),
      ) ??
      findHeadingBySlug(root, anchor);
    if (!target) return;
    const top =
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      24;
    container.scrollTo({
      top: Math.max(0, top),
      behavior: settings.reduceMotion ? "auto" : "smooth",
    });
  }, [settings.reduceMotion, contentNode]);

  const notebookHeadings = useMemo<Heading[]>(() => {
    const out: Heading[] = [];
    if (parsed.status === "ready" && parsed.title) {
      out.push({ id: "__nb_top__", text: parsed.title, level: 1 });
    }
    for (const cell of markdownCells) {
      if (cell) out.push(...cell.headings);
    }
    return out;
  }, [parsed, markdownCells]);

  const scrollToHeadingOrTop = useCallback(
    (id: string) => {
      if (id === "__nb_top__") {
        scrollRef.current?.scrollTo({ top: 0, behavior: settings.reduceMotion ? "auto" : "smooth" });
        useOutlineStore.getState().setActiveId("__nb_top__");
        return;
      }
      scrollToAnchor(id);
      useOutlineStore.getState().setActiveId(id);
    },
    [scrollToAnchor, settings.reduceMotion],
  );

  useEffect(() => {
    if (!active) return;
    useOutlineStore.getState().setOutline(notebookHeadings);
    useOutlineStore.getState().setActiveId(notebookHeadings[0]?.id ?? null);
    return () => resetOutline();
  }, [active, notebookHeadings]);

  useEffect(() => {
    if (!active) return;
    return registerHeadingScroll(scrollToHeadingOrTop);
  }, [active, scrollToHeadingOrTop]);

  useEffect(() => {
    const container = scrollRef.current;
    const root = contentNode;
    if (!active || !container || !root || notebookHeadings.length === 0) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const headings = Array.from(root.querySelectorAll<HTMLElement>("[data-heading]"));
      const line = container.getBoundingClientRect().top + 120;
      let currentId = notebookHeadings[0]?.id ?? null;
      for (const h of headings) {
        if (h.getBoundingClientRect().top <= line) {
          currentId = h.dataset.heading ?? currentId;
        } else {
          break;
        }
      }
      if (currentId) useOutlineStore.getState().setActiveId(currentId);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    update();
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, contentNode, notebookHeadings]);

  const headingLink = useCallback((slug: string) => relPath + "#" + slug, [relPath]);

  useMarkdownDom(contentNode, parsed.status + ":" + lang + ":" + raw.length, {
    onAnchor: scrollToAnchor,
    headingLink,
  });

  const docStyle = useMemo<CSSProperties>(() => {
    const style: Record<string, string | number> = {
      maxWidth: settings.docWidth === "wide" ? 900 : 720,
      fontSize: settings.docFontSize,
      "--md-code-size": settings.codeFontSize + "px",
    };
    return style as unknown as CSSProperties;
  }, [settings.docWidth, settings.docFontSize, settings.codeFontSize]);

  const domFind = useDomFind({
    contentRef: contentDomRef,
    scrollerRef: scrollRef,
    revision: parsed.status + ":" + raw.length,
    enabled: parsed.status === "ready",
  });
  useViewerFindTrigger(rootRef, domFind.openFind, parsed.status === "ready");

  const toolbar = (
    <div className="nb-toolbar">
      <span className="nb-toolbar__kind">
        <LineIcon icon={FileCode2} size={14} />
        <span>{t("notebook.title")}</span>
      </span>
      <span className="nb-toolbar__title" title={filePath}>
        {parsed.status === "ready" ? parsed.title : baseName(filePath)}
      </span>
      <span className="nb-toolbar__spacer" />
      {parsed.status === "ready" ? (
        <span className="nb-toolbar__meta">
          <span className="nb-chip">{parsed.kernel}</span>
          <span className="md-meta__dot">·</span>
          <span>{t("notebook.cells", { n: parsed.cells.length })}</span>
          {load.status === "ready" ? (
            <>
              <span className="md-meta__dot">·</span>
              <span>{formatTime(load.file.mtime, lang)}</span>
            </>
          ) : null}
          <IconButton
            icon={Search}
            size="sm"
            label={t("code.find")}
            tip={t("code.find") + " · " + shortcut("mod+f")}
            active={domFind.open}
            onClick={domFind.openFind}
          />
        </span>
      ) : null}
    </div>
  );

  const shell = (body: ReactNode) => (
    <div ref={rootRef} className="nb-viewer" data-code-font={settings.codeFontFamily} style={{ position: "relative" }}>
      {toolbar}
      {domFind.open ? (
        <FloatingFindCard
          query={domFind.query}
          options={domFind.options}
          current={domFind.current}
          total={domFind.total}
          capped={domFind.capped}
          invalid={domFind.invalid}
          focusToken={domFind.focusToken}
          onQueryChange={domFind.setQuery}
          onOptionsChange={domFind.setOptions}
          onNext={domFind.nextMatch}
          onPrev={domFind.prevMatch}
          onClose={domFind.closeFind}
        />
      ) : null}
      {body}
    </div>
  );

  if (load.status === "loading") {
    return shell(
      <div className="md-state">
        <Spinner size={16} />
        <span className="md-state__label">{t("notebook.loading")}</span>
      </div>,
    );
  }

  if (load.status === "error") {
    return shell(
      <EmptyState
        icon={FileWarning}
        title={t("notebook.error")}
        description={load.message}
        action={
          <Button variant="soft" size="sm" onClick={() => setReloadToken((value) => value + 1)}>
            <LineIcon icon={ACTION_ICON.refresh} size={14} />
            {t("common.retry")}
          </Button>
        }
      />,
    );
  }

  if (load.status === "too-large") {
    return shell(
      <EmptyState
        icon={FileWarning}
        title={t("notebook.error")}
        description={t("notebook.tooLarge", {
          size: formatBytes(load.size),
          limit: formatBytes(NOTEBOOK_READ_LIMIT),
        })}
      />,
    );
  }

  if (parsed.status === "empty") {
    return shell(<EmptyState icon={FileCode2} title={t("notebook.empty")} description={relPath} />);
  }

  if (parsed.status === "parse-error") {
    return shell(
      <EmptyState
        icon={FileWarning}
        title={t("notebook.parseError")}
        description={parsed.message}
        action={
          <Button variant="soft" size="sm" onClick={() => setReloadToken((value) => value + 1)}>
            <LineIcon icon={ACTION_ICON.refresh} size={14} />
            {t("common.retry")}
          </Button>
        }
      />,
    );
  }

  return shell(
    <div ref={scrollRef} className="nb-scroll">
      <div className="nb-doc" style={docStyle}>
        <div className="nb-meta">
          <span className="nb-meta__path" title={filePath}>
            {relPath}
          </span>
          <span className="nb-meta__kind">{parsed.language.toUpperCase()}</span>
        </div>
        <div ref={setContentNodeRef} className="nb-cells">
          {parsed.cells.map((cell, index) => {
            if (cell.cell_type === "markdown") {
              const rendered = markdownCells[index] as RenderResult | null;
              return (
                <MarkdownCellView
                  key={index}
                  index={index}
                  html={rendered?.html ?? ""}
                  source={joinText(cell.source)}
                />
              );
            }
            if (cell.cell_type === "code") {
              const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
              return (
                <CodeCellView
                  key={index}
                  source={joinText(cell.source)}
                  language={parsed.language}
                  languageId={parsed.language}
                  executionCount={cell.execution_count ?? null}
                  outputs={outputs}
                />
              );
            }
            return (
              <article key={index} className="nb-cell nb-cell--raw">
                <div className="nb-gutter">
                  <span className="nb-gutter__index">{index + 1}</span>
                </div>
                <div className="nb-cell__body">
                  <pre className="nb-cell__raw">
                    <code>{joinText(cell.source)}</code>
                  </pre>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </div>,
  );
}
