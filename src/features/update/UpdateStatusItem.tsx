import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { ArrowUp, Download, RotateCw } from "lucide-react";
import { useLanguage, useT } from "@/i18n";
import { APP_VERSION } from "@/lib/defaults";
import { formatBytes } from "@/lib/format";
import { openExternal } from "@/lib/ipc";
import { platform } from "@/lib/platform";
import { Button } from "@/ui/Button";
import { LineIcon } from "@/ui/icon";
import { buttonVisible, percentOf, releaseUrl, truncateNotes, type UpdatePhase } from "./policy";
import { useUpdateStore } from "./updateStore";
import "./update.css";

/**
 * The status bar's version item. Quiet grey "v0.1.0" until an update is
 * offered, then an accent "↑ Update to 0.2.0" button that opens the popover;
 * it shows the download percent while downloading and "Restart to finish
 * update" once installed (that click restarts).
 */
export function UpdateStatusItem() {
  const t = useT();
  const phase = useUpdateStore((state) => state.phase);
  const open = useUpdateStore((state) => state.popoverOpen);
  const setOpen = useUpdateStore((state) => state.setPopoverOpen);
  const restart = useUpdateStore((state) => state.restart);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const visible = buttonVisible(phase);

  // Hidden again ("Later", "Skip"): nothing to anchor the popover to.
  useEffect(() => {
    if (!visible && open) setOpen(false);
  }, [visible, open, setOpen]);

  if (!visible) return <span className="statusbar__item statusbar__muted">v{APP_VERSION}</span>;

  let icon = ArrowUp;
  let label = "";
  if (phase.kind === "downloading") {
    const percent = percentOf(phase.downloaded, phase.total);
    icon = Download;
    label = percent === null ? t("update.downloadingButtonUnknown") : t("update.downloadingButton", { percent });
  } else if (phase.kind === "installing") {
    icon = Download;
    label = t("update.downloadingButton", { percent: 100 });
  } else if (phase.kind === "ready") {
    icon = RotateCw;
    label = t("update.restartButton");
  } else if (phase.kind !== "idle") {
    label = t("update.button", { version: phase.info.version });
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx("statusbar__item statusbar__button statusbar__update", "is-" + phase.kind)}
        data-update-phase={phase.kind}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={phase.kind === "idle" ? undefined : t("update.buttonLabel", { version: phase.info.version })}
        onClick={() => {
          if (phase.kind === "ready") void restart();
          else setOpen(!open);
        }}
      >
        <LineIcon icon={icon} size={12} />
        <span className="statusbar__update-label">{label}</span>
      </button>
      {open ? <UpdatePopover anchor={anchorRef} phase={phase} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function formatDate(value: string | null | undefined, language: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", { dateStyle: "medium" }).format(date);
}

/** Release notes: the project's Markdown pipeline (DOMPurify-cleaned), loaded on demand. */
function UpdateNotes({ notes }: { notes: string }) {
  const language = useLanguage();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    void import("@/features/viewer/markdown/markdown").then(({ renderMarkdown }) => {
      const node = ref.current;
      if (cancelled || !node) return;
      const result = renderMarkdown(notes, { lang: language, basePath: "", workspacePath: "" });
      // Images would load from the network; the notes are text.
      const dom = result.dom.cloneNode(true) as DocumentFragment;
      dom.querySelectorAll("img, .md-h__anchor").forEach((node) => node.remove());
      node.replaceChildren(dom);
    });
    return () => {
      cancelled = true;
    };
  }, [notes, language]);
  return (
    <div
      ref={ref}
      className="update-pop__notes"
      onClick={(event) => {
        const link = (event.target as HTMLElement).closest("a");
        if (!link) return;
        event.preventDefault();
        const href = link.getAttribute("href") ?? "";
        if (/^https?:\/\//i.test(href)) void openExternal(href).catch(() => undefined);
      }}
    />
  );
}

function UpdatePopover({
  anchor,
  phase,
  onClose,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  phase: UpdatePhase;
  onClose: () => void;
}) {
  const t = useT();
  const language = useLanguage();
  const install = useUpdateStore((state) => state.install);
  const cancel = useUpdateStore((state) => state.cancel);
  const later = useUpdateStore((state) => state.later);
  const skip = useUpdateStore((state) => state.skip);
  const restart = useUpdateStore((state) => state.restart);
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ right: number; bottom: number } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      setPosition({
        right: Math.max(8, window.innerWidth - rect.right),
        bottom: Math.max(8, window.innerHeight - rect.top + 6),
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || anchor.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      onClose();
      anchor.current?.focus();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [anchor, onClose]);

  if (phase.kind === "idle") return null;
  const info = phase.info;
  const released = formatDate(info.date, language);
  const notes = info.notes ? truncateNotes(info.notes) : null;
  const percent = phase.kind === "downloading" ? percentOf(phase.downloaded, phase.total) : null;

  let status: React.ReactNode = null;
  if (phase.kind === "downloading") {
    status = (
      <div className="update-pop__progress" role="status">
        <div
          className="update-pop__bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
        >
          <span className="update-pop__bar-fill" style={{ transform: "scaleX(" + (percent ?? 0) / 100 + ")" }} />
        </div>
        <span>
          {percent === null
            ? t("update.downloadingUnknown", { size: formatBytes(phase.downloaded) })
            : t("update.downloading", { percent })}
        </span>
      </div>
    );
  } else if (phase.kind === "installing") {
    status = (
      <p className="update-pop__status" role="status">
        {t("update.installing")}
      </p>
    );
  } else if (phase.kind === "ready") {
    status = (
      <p className="update-pop__status" role="status">
        {phase.restartCancelled
          ? t("update.restartCancelled")
          : t(INSTALL_TEXT, { version: info.version })}
      </p>
    );
  } else if (phase.kind === "error") {
    const detail = phase.message.replace(/^[A-Z_]+:\s*/, "");
    status = (
      <p className="update-pop__status update-pop__error" role="alert" data-update-error={phase.error}>
        {phase.error === "other" ? t("update.error.other", { message: detail }) : t(("update.error." + phase.error) as "update.error.network")}
      </p>
    );
  }

  const retryable = phase.kind === "error" && (phase.error === "network" || phase.error === "other");
  const offerActions = phase.kind === "available" || phase.kind === "error";

  return createPortal(
    <div
      ref={ref}
      className="lm-menu update-pop"
      role="dialog"
      aria-label={t("update.buttonLabel", { version: info.version })}
      style={position ? { right: position.right, bottom: position.bottom } : { visibility: "hidden" }}
    >
      <div className="update-pop__head">
        <span className="update-pop__version">{t("update.version", { version: info.version })}</span>
        {released ? <span className="update-pop__date">{t("update.released", { date: released })}</span> : null}
      </div>
      <div className="update-pop__current">{t("update.current", { version: info.currentVersion })}</div>
      {notes ? <UpdateNotes notes={notes.text} /> : <p className="update-pop__empty">{t("update.notesEmpty")}</p>}
      <button
        type="button"
        className="update-pop__link"
        onClick={() => void openExternal(releaseUrl(info.version)).catch(() => undefined)}
      >
        {t("update.notesMore")}
      </button>
      {status}
      <div className="update-pop__actions">
        {phase.kind === "downloading" ? (
          <Button size="sm" variant="ghost" onClick={() => void cancel()}>
            {t("update.cancel")}
          </Button>
        ) : null}
        {phase.kind === "ready" ? (
          <Button size="sm" variant="primary" onClick={() => void restart()}>
            {t("update.restartButton")}
          </Button>
        ) : null}
        {offerActions ? (
          <>
            {phase.kind === "available" || retryable ? (
              <Button size="sm" variant="primary" onClick={() => void install()}>
                {phase.kind === "error" ? t("update.retry") : t("update.install")}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={later}>
              {t("update.later")}
            </Button>
            <Button size="sm" variant="ghost" className="update-pop__skip" onClick={skip}>
              {t("update.skip")}
            </Button>
          </>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

const INSTALL_TEXT = platform === "windows" ? "update.readyWindows" : "update.ready";
