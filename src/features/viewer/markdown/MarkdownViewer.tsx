import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Check,
  Code,
  ExternalLink,
  FileText,
  FileWarning,
  Link2,
  ListTree,
  RotateCw,
} from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { api, copyText, openPath } from "@/lib/ipc";
import { formatTime } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { useLanguage, useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { highlightMarkdownSource } from "./highlight";
import { renderMarkdown } from "./markdown";
import { attachMermaid } from "./mermaid";
import {
  consumePendingAnchor,
  registerHeadingScroll,
  resetOutline,
  useOutlineStore,
} from "./outlineStore";
import { useMarkdownDom } from "./useMarkdownDom";
import "./markdown.css";

type Mode = "rendered" | "source";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; file: FileContent };

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

export function MarkdownViewer({ tab, workspace }: ViewerProps) {
  const t = useT();
  const lang = useLanguage();
  const settings = useAppStore((state) => state.settings);
  const toggleOutline = useAppStore((state) => state.toggleOutline);
  const reduceMotion = useAppStore((state) => state.settings.reduceMotion);

  const filePath = tab.target.kind === "file" ? tab.target.path : "";
  const relPath = tab.target.kind === "file" ? tab.target.relPath : filePath;

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [mode, setMode] = useState<Mode>("rendered");
  const modeRef = useRef<Mode>("rendered");
  const [linkCopied, setLinkCopied] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const setContentNodeRef = useCallback((node: HTMLDivElement | null) => {
    setContentNode(node);
  }, []);
  const progressRef = useRef<HTMLSpanElement | null>(null);
  const saveTimer = useRef<number | null>(null);
  const linkTimer = useRef<number | null>(null);
  const restoredRef = useRef<string | null>(null);

  // Load -------------------------------------------------------------------
  useEffect(() => {
    if (!filePath) {
      setLoad({ status: "error", message: "Missing file path" });
      return;
    }
    let cancelled = false;
    setLoad({ status: "loading" });
    api
      .readFile(filePath)
      .then((file) => {
        if (cancelled) return;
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

  const content = load.status === "ready" ? load.file.content ?? "" : null;
  const isEmpty = content !== null && content.trim().length === 0;
  const truncated = load.status === "ready" && load.file.truncated;

  const rendered = useMemo(() => {
    if (!content || isEmpty) return null;
    return renderMarkdown(content, {
      lang,
      basePath: filePath,
      workspacePath: workspace.path,
    });
  }, [content, isEmpty, lang, filePath, workspace.path]);

  const sourceHtml = useMemo(() => {
    if (!content || isEmpty) return "";
    return highlightMarkdownSource(content);
  }, [content, isEmpty]);

  // Outline ----------------------------------------------------------------
  useLayoutEffect(() => {
    resetOutline();
  }, [filePath]);

  useEffect(() => {
    if (!rendered) {
      resetOutline();
      return;
    }
    useOutlineStore.getState().setOutline(rendered.headings);
    useOutlineStore.getState().setActiveId(rendered.headings[0]?.id ?? null);
  }, [rendered]);

  useEffect(() => {
    return () => {
      useOutlineStore.getState().reset();
    };
  }, []);

  // Heading scrolling ------------------------------------------------------
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  const scrollToHeadingLocal = useCallback(
    (id: string) => {
      // Jumping from the outline while reading source should return to the
      // rendered document first.
      if (modeRef.current !== "rendered") {
        setMode("rendered");
        window.setTimeout(() => scrollToHeadingLocalRef.current(id), 120);
        return;
      }
      const container = scrollRef.current;
      if (!container) return;
      const target = container.querySelector<HTMLElement>('[data-heading="' + cssEscape(id) + '"]');
      const store = useOutlineStore.getState();
      store.setActiveId(id);
      if (!target) return;
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        24;
      container.scrollTo({
        top: Math.max(0, top),
        behavior: reduceMotion ? "auto" : "smooth",
      });
      target.classList.add("is-target");
      window.setTimeout(() => target.classList.remove("is-target"), 1200);
    },
    [reduceMotion],
  );

  const scrollToHeadingLocalRef = useRef(scrollToHeadingLocal);
  useEffect(() => {
    scrollToHeadingLocalRef.current = scrollToHeadingLocal;
  }, [scrollToHeadingLocal]);

  useEffect(() => registerHeadingScroll(scrollToHeadingLocal), [scrollToHeadingLocal]);

  const headingLink = useCallback((slug: string) => relPath + "#" + slug, [relPath]);

  // Scroll position, progress and restoration ------------------------------
  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const max = element.scrollHeight - element.clientHeight;
    const ratio = max > 8 ? Math.min(1, Math.max(0, element.scrollTop / max)) : 0;
    if (progressRef.current) progressRef.current.style.transform = "scaleX(" + ratio + ")";
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    const scrollTop = element.scrollTop;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      useAppStore.getState().setReading("reading:" + tab.id, scrollTop);
    }, 280);
  }, [tab.id]);

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      const element = scrollRef.current;
      if (element) useAppStore.getState().setReading("reading:" + tab.id, element.scrollTop);
    };
  }, [tab.id]);

  useEffect(() => {
    if (load.status !== "ready" || mode !== "rendered") return;
    if (restoredRef.current === tab.id) return;
    const element = scrollRef.current;
    if (!element) return;
    restoredRef.current = tab.id;
    const pending = consumePendingAnchor();
    const saved = useAppStore.getState().reading["reading:" + tab.id] ?? 0;
    const frame = requestAnimationFrame(() => {
      if (pending) {
        scrollToHeadingLocal(pending);
        return;
      }
      if (saved > 0) element.scrollTop = saved;
      onScroll();
    });
    return () => cancelAnimationFrame(frame);
  }, [load.status, mode, tab.id, scrollToHeadingLocal, onScroll]);

  // Active heading ---------------------------------------------------------
  useEffect(() => {
    if (!rendered || mode !== "rendered") return;
    const container = scrollRef.current;
    const contentElement = contentNode;
    if (!container || !contentElement) return;
    const headings = Array.from(contentElement.querySelectorAll<HTMLElement>("[data-heading]"));
    if (headings.length === 0) return;

    let frame = 0;
    const update = () => {
      frame = 0;
      const line =
        container.getBoundingClientRect().top +
        Math.min(180, Math.max(76, container.clientHeight * 0.22));
      const atBottom =
        container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
      let current = headings[0];
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= line) current = heading;
        else break;
      }
      if (atBottom) current = headings[headings.length - 1];
      const id = current?.dataset.heading ?? null;
      if (id && useOutlineStore.getState().activeId !== id) {
        useOutlineStore.getState().setActiveId(id);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new IntersectionObserver(schedule, {
      root: container,
      rootMargin: "-64px 0px -62% 0px",
      threshold: [0, 1],
    });
    headings.forEach((heading) => observer.observe(heading));
    container.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      observer.disconnect();
      container.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [rendered, mode, contentNode]);

  // Mermaid ---------------------------------------------------------------
  useEffect(() => {
    if (mode !== "rendered" || !rendered || !contentNode) return;
    return attachMermaid(contentNode);
  }, [mode, rendered, contentNode]);

  // DOM behaviour (links, copy, images) ------------------------------------
  useMarkdownDom(contentNode, rendered?.html ?? "", { headingLink, onAnchor: scrollToHeadingLocal });

  // Toolbar actions --------------------------------------------------------
  useEffect(() => {
    return () => {
      if (linkTimer.current !== null) window.clearTimeout(linkTimer.current);
    };
  }, []);

  const handleCopyLink = useCallback(async () => {
    const activeId = useOutlineStore.getState().activeId;
    const url = activeId ? headingLink(activeId) : relPath;
    await copyText(url);
    setLinkCopied(true);
    if (linkTimer.current !== null) window.clearTimeout(linkTimer.current);
    linkTimer.current = window.setTimeout(() => setLinkCopied(false), 1500);
  }, [headingLink, relPath]);

  const docStyle = useMemo<CSSProperties>(() => {
    const style: Record<string, string | number> = {
      maxWidth: settings.docWidth === "wide" ? 900 : 720,
      fontSize: settings.docFontSize,
      "--md-code-size": settings.codeFontSize + "px",
    };
    return style as unknown as CSSProperties;
  }, [settings.docWidth, settings.docFontSize, settings.codeFontSize]);

  const progressBar = <span ref={progressRef} className="md-progress__bar" />;

  const toolbar = (
    <div className="md-toolbar">
      <Segmented<Mode>
        size="sm"
        value={mode}
        onChange={setMode}
        options={[
          { value: "rendered", label: t("markdown.rendered"), icon: FileText },
          { value: "source", label: t("markdown.source"), icon: Code },
        ]}
      />
      <span className="md-toolbar__spacer" />
      <div className="md-toolbar__actions">
        <IconButton
          icon={linkCopied ? Check : Link2}
          label={t("markdown.copyLink")}
          tip={linkCopied ? t("markdown.linkCopied") : t("markdown.copyLink")}
          size="sm"
          onClick={() => void handleCopyLink()}
        />
        <IconButton
          icon={ExternalLink}
          label={t("markdown.openExternal")}
          tip={t("markdown.openExternal")}
          size="sm"
          onClick={() => void openPath(filePath)}
        />
        <span className="md-toolbar__divider" aria-hidden="true" />
        <IconButton
          icon={ListTree}
          label={t("markdown.toggleOutline")}
          tip={t("markdown.toggleOutline")}
          size="sm"
          onClick={toggleOutline}
        />
      </div>
    </div>
  );

  const shell = (body: ReactNode) => (
    <div
      className="md-viewer"
      data-code-font={settings.codeFontFamily}
      data-mode={mode}
      data-doc-width={settings.docWidth}
    >
      <div className="md-progress" aria-hidden="true">
        {progressBar}
      </div>
      {toolbar}
      {body}
    </div>
  );

  if (load.status === "loading") {
    return shell(
      <div className="md-state">
        <Spinner size={16} />
        <span className="md-state__label">{t("markdown.loading")}</span>
      </div>,
    );
  }

  if (load.status === "error") {
    return shell(
      <EmptyState
        icon={FileWarning}
        title={t("markdown.openError")}
        description={load.message}
        action={
          <Button variant="soft" size="sm" onClick={() => setReloadToken((value) => value + 1)}>
            <RotateCw size={13} />
            {t("common.retry")}
          </Button>
        }
      />,
    );
  }

  if (isEmpty) {
    return shell(
      <EmptyState icon={FileText} title={t("markdown.empty")} description={relPath} />,
    );
  }

  const meta = rendered?.stats;
  const docPage = (
    <div className="md-doc" style={docStyle}>
      <div className="md-meta">
        <span className="md-meta__path" title={filePath}>
          {relPath}
        </span>
        {meta ? (
          <span className="md-meta__stats">
            <span>{t("markdown.wordCount", { n: meta.words.toLocaleString(lang === "zh" ? "zh-CN" : "en-US") })}</span>
            <span className="md-meta__dot">·</span>
            <span>{t("markdown.readingTime", { n: meta.minutes })}</span>
            <span className="md-meta__dot">·</span>
            <span>{t("markdown.updated", { time: formatTime(load.file.mtime, lang) })}</span>
          </span>
        ) : null}
      </div>
      {truncated ? (
        <div className="md-notice">
          <AlertTriangle size={14} />
          <span>{t("markdown.truncated")}</span>
        </div>
      ) : null}
      {mode === "rendered" && rendered ? (
        <div
          ref={setContentNodeRef}
          className="md-content"
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
      ) : (
        <div className="md-source">
          <pre className="md-source__pre">
            <code className="hljs" dangerouslySetInnerHTML={{ __html: sourceHtml }} />
          </pre>
        </div>
      )}
    </div>
  );

  return shell(
    <div ref={scrollRef} className="md-scroll" onScroll={onScroll}>
      {docPage}
    </div>,
  );
}
