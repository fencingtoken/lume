import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Code2,
  ExternalLink,
  Eye,
  FileWarning,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import type { Tab, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api, fileUrl, openExternal, openPath } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { CodeViewer } from "../code/CodeViewer";
import "./html.css";
import { LineIcon } from "@/ui/icon";

const PREVIEW_TIMEOUT = 6000;
// The read only decides "blank or not"; the frame loads the page itself, so a
// large page is not copied over IPC just to be thrown away.
const BLANK_PROBE_BYTES = 64 * 1024;

type PreviewMode = "preview" | "source";
type FileStatus = "loading" | "ready" | "blank" | "error";

export function HtmlPreview(props: ViewerProps) {
  const { tab, workspace, active } = props;
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const src = path ? fileUrl(path) : "";

  const [mode, setMode] = useState<PreviewMode>("preview");
  const [fileStatus, setFileStatus] = useState<FileStatus>("loading");
  const [readError, setReadError] = useState<string | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const timeoutRef = useRef<number | null>(null);

  // A synthetic tab keeps the source view's reading position separate
  // from the preview and makes the path/extension handling identical.
  const sourceTab = useMemo<Tab>(() => ({ ...tab, id: tab.id + ":source" }), [tab]);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setFileStatus("loading");
    setReadError(null);
    setFrameLoaded(false);
    setTimedOut(false);
    if (!path) {
      setFileStatus("error");
      setReadError(tRef.current("code.html.error"));
      return;
    }
    api
      .readFile(path, BLANK_PROBE_BYTES)
      .then((content) => {
        if (cancelled) return;
        // A cut-off read means the file is longer than the probe, so not blank.
        const blank = !content.truncated && !content.content?.trim();
        if (content.kind !== "text" || blank) {
          setFileStatus("blank");
          return;
        }
        setFileStatus("ready");
      })
      .catch((reason) => {
        if (cancelled) return;
        setReadError(reason instanceof Error ? reason.message : String(reason));
        setFileStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [path, retryToken]);

  const reloadFrame = useCallback(() => {
    clearTimer();
    setFrameLoaded(false);
    setTimedOut(false);
    setFrameKey((value) => value + 1);
  }, [clearTimer]);

  // Start the "did the local page respond?" countdown for each preview load,
  // and cancel it as soon as the frame reports load (including slow-but-late loads).
  useEffect(() => {
    if (mode !== "preview" || fileStatus !== "ready" || frameLoaded) return;
    clearTimer();
    timeoutRef.current = window.setTimeout(() => {
      timeoutRef.current = null;
      setTimedOut(true);
    }, PREVIEW_TIMEOUT);
    return clearTimer;
  }, [mode, fileStatus, frameKey, frameLoaded, clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  const openInBrowser = useCallback(() => {
    // lume:// is an app-internal scheme; hand the real file to the OS instead.
    if (tab.target.kind === "file") {
      if (isTauri) void openPath(tab.target.path).catch(() => undefined);
      else if (src) void openExternal(src).catch(() => undefined);
    }
  }, [src, tab]);

  const switchMode = useCallback(
    (next: PreviewMode) => {
      setMode(next);
      if (next === "preview") {
        setFrameLoaded(false);
        setTimedOut(false);
        setFrameKey((value) => value + 1);
      }
    },
    [],
  );

  const retryRead = useCallback(() => setRetryToken((value) => value + 1), []);

  const openBrowserAction = (
    <Button size="sm" variant="soft" onClick={openInBrowser}>
      <LineIcon icon={ExternalLink} size={14} />
      {t("code.html.openExternal")}
    </Button>
  );

  return (
    <div className="html-root">
      <div className="html-bar">
        <Segmented<PreviewMode>
          size="sm"
          value={mode}
          onChange={switchMode}
          options={[
            { value: "preview", label: t("code.html.preview"), icon: Eye },
            { value: "source", label: t("code.html.source"), icon: Code2 },
          ]}
        />
        <div className="html-bar__right">
          <span className="html-bar__hint" title={t("code.html.localHint")}>
            <LineIcon icon={ShieldCheck} size={14} />
            {t("code.html.sandbox")}
          </span>
          {mode === "preview" ? (
            <IconButton
              icon={RefreshCw}
              size="sm"
              label={t("code.html.reload")}
              tip={t("code.html.reload")}
              onClick={reloadFrame}
            />
          ) : null}
          <IconButton
            icon={ExternalLink}
            size="sm"
            label={t("code.html.openExternal")}
            tip={t("code.html.openExternal")}
            onClick={openInBrowser}
          />
        </div>
      </div>

      {mode === "source" ? (
        <div className="html-source">
          <CodeViewer tab={sourceTab} workspace={workspace} active={active} />
        </div>
      ) : (
        <div className="html-stage">
          {fileStatus === "ready" ? (
            <iframe
              key={frameKey}
              className="html-frame"
              src={src}
              title={tab.title}
              sandbox="allow-scripts allow-forms allow-popups allow-modals"
              referrerPolicy="no-referrer"
              onLoad={() => {
                clearTimer();
                setFrameLoaded(true);
                setTimedOut(false);
              }}
            />
          ) : null}

          {fileStatus === "loading" ? (
            <div className="html-overlay" role="status">
              <Spinner size={16} />
              <span>{t("code.loading")}</span>
            </div>
          ) : null}

          {fileStatus === "ready" && !frameLoaded && !timedOut ? (
            <div className="html-overlay" role="status">
              <Spinner size={16} />
              <span>{t("code.loading")}</span>
            </div>
          ) : null}

          {fileStatus === "blank" ? (
            <div className="html-overlay html-overlay--solid">
              <EmptyState
                icon={FileWarning}
                title={t("code.html.blank")}
                description={t("code.html.blankDesc")}
                action={openBrowserAction}
              />
            </div>
          ) : null}

          {fileStatus === "error" ? (
            <div className="html-overlay html-overlay--solid">
              <EmptyState
                icon={FileWarning}
                title={t("code.html.error")}
                description={readError ?? undefined}
                action={
                  <div className="html-overlay__actions">
                    <Button size="sm" variant="soft" onClick={retryRead}>
                      <LineIcon icon={RefreshCw} size={14} />
                      {t("code.retry")}
                    </Button>
                    {openBrowserAction}
                  </div>
                }
              />
            </div>
          ) : null}

          {fileStatus === "ready" && timedOut ? (
            <div className="html-overlay html-overlay--solid">
              <EmptyState
                icon={FileWarning}
                title={t("code.html.timeout")}
                description={t("code.html.timeoutDesc")}
                action={
                  <div className="html-overlay__actions">
                    <Button size="sm" variant="soft" onClick={reloadFrame}>
                      <LineIcon icon={RefreshCw} size={14} />
                      {t("code.html.reload")}
                    </Button>
                    {openBrowserAction}
                  </div>
                }
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
