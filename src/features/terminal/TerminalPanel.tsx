import { useCallback, useEffect, useRef, useState } from "react";
import type { ITheme, Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { Eraser, RotateCw, Terminal as TerminalIcon, TriangleAlert, X } from "lucide-react";
import type { TerminalInfo } from "@/types";
import { useT } from "@/i18n";
import { api, openExternal } from "@/lib/ipc";
import { isTauri, platform } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";

const OUTPUT_EVENT = "lume://terminal-output";
const EXIT_EVENT = "lume://terminal-exit";

const MONO_STACK =
  '"JetBrains Mono Variable", "SF Mono", ui-monospace, Menlo, Consolas, monospace';

type TerminalStatus = "idle" | "loading" | "running" | "exited" | "error";

interface TerminalOutputPayload {
  id: string;
  data: string;
}

interface TerminalExitPayload {
  id: string;
  code: number;
}

function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

/** xterm theme derived from the active CSS tokens at call time. */
function terminalTheme(): ITheme {
  const background = cssVar("--code-bg", "#101218");
  const foreground = cssVar("--text", "#e9e4db");
  const selection = cssVar("--selection", foreground);
  const accent = cssVar("--accent", foreground);
  return {
    background,
    foreground,
    cursor: cssVar("--cursor", accent),
    cursorAccent: background,
    selectionBackground: selection,
    selectionForeground: foreground,
    selectionInactiveBackground: selection,
    black: cssVar("--text-3", foreground),
    red: cssVar("--syn-tag", "#e08c82"),
    green: cssVar("--syn-string", "#a8c98a"),
    yellow: cssVar("--syn-number", "#e5b179"),
    blue: cssVar("--syn-function", "#8fc0d8"),
    magenta: cssVar("--syn-keyword", "#d99ac0"),
    cyan: cssVar("--syn-type", "#c2a8e0"),
    white: foreground,
    brightBlack: cssVar("--text-3", foreground),
    brightRed: cssVar("--syn-invalid", "#e08c82"),
    brightGreen: cssVar("--syn-string", "#a8c98a"),
    brightYellow: cssVar("--syn-attribute", "#e0b36a"),
    brightBlue: cssVar("--syn-function", "#8fc0d8"),
    brightMagenta: cssVar("--syn-keyword", "#d99ac0"),
    brightCyan: cssVar("--syn-type", "#c2a8e0"),
    brightWhite: foreground,
  };
}

function decodeBase64(data: string): Uint8Array | null {
  try {
    const binary = window.atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function TerminalPanel() {
  const t = useT();
  const setTerminalOpen = useAppStore((state) => state.setTerminalOpen);
  const activeWorkspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const cwd = activeWorkspace?.path ?? null;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionRef = useRef<string | null>(null);
  const pendingRef = useRef<{ id: string; data: string }[]>([]);
  const lastSizeRef = useRef({ cols: 0, rows: 0 });
  const cwdRef = useRef<string | null>(cwd);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);

  const [status, setStatus] = useState<TerminalStatus>("idle");
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    cwdRef.current = cwd;
  }, [cwd]);

  const startSession = useCallback(async (options?: { reset?: boolean }) => {
    if (!isTauri) return;
    const term = termRef.current;
    if (!term) return;

    const generation = generationRef.current + 1;
    generationRef.current = generation;

    const previous = sessionRef.current;
    sessionRef.current = null;
    if (previous) {
      void api.terminalClose(previous).catch(() => undefined);
    }
    pendingRef.current = [];

    setStatus("loading");
    setExitCode(null);
    setError(null);
    if (options?.reset) term.reset();

    try {
      // Make sure JetBrains Mono has loaded before measuring the cell grid.
      await document.fonts.ready.catch(() => undefined);
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });
      if (generationRef.current !== generation || !mountedRef.current || !termRef.current) return;

      const fit = fitRef.current;
      if (fit) {
        try {
          fit.fit();
        } catch {
          // Layout may still be settling; ResizeObserver will retry.
        }
      }
      const proposed = fit?.proposeDimensions();
      const cols = Math.max(2, Math.min(500, proposed?.cols ?? term.cols ?? 80));
      const rows = Math.max(2, Math.min(500, proposed?.rows ?? term.rows ?? 24));

      const created = await api.terminalCreate(cwdRef.current, cols, rows);
      if (generationRef.current !== generation || !mountedRef.current) {
        void api.terminalClose(created.id).catch(() => undefined);
        return;
      }

      sessionRef.current = created.id;
      lastSizeRef.current = { cols: created.cols, rows: created.rows };

      // Flush prompt bytes that arrived before terminal_create resolved.
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const chunk of pending) {
        if (chunk.id !== created.id) continue;
        const bytes = decodeBase64(chunk.data);
        if (bytes) term.write(bytes);
      }

      setInfo(created);
      setStatus("running");
      window.requestAnimationFrame(() => {
        if (mountedRef.current && sessionRef.current === created.id) term.focus();
      });
    } catch (startError) {
      if (generationRef.current !== generation || !mountedRef.current) return;
      pendingRef.current = [];
      setStatus("error");
      setError(errorMessage(startError));
    }
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    mountedRef.current = true;
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let term: XTerm | null = null;
    let fit: FitAddon | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    let resizeTimer: number | undefined;
    const disposables: { dispose(): void }[] = [];
    const unlisteners: UnlistenFn[] = [];

    const applyTheme = () => {
      if (term) term.options.theme = terminalTheme();
    };

    const scheduleFit = () => {
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed || !term || !fit) return;
        if (!host.isConnected || host.clientWidth < 40 || host.clientHeight < 24) return;
        try {
          fit.fit();
        } catch {
          return;
        }
        const cols = term.cols;
        const rows = term.rows;
        if (cols < 2 || rows < 2) return;
        const id = sessionRef.current;
        if (!id) return;
        const last = lastSizeRef.current;
        if (last.cols === cols && last.rows === rows) return;
        lastSizeRef.current = { cols, rows };
        void api.terminalResize(id, cols, rows).catch(() => undefined);
      }, 90);
    };

    const teardown = () => {
      disposed = true;
      mountedRef.current = false;
      generationRef.current += 1;
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      for (const disposable of disposables) disposable.dispose();
      for (const unlisten of unlisteners) unlisten();
      const active = sessionRef.current;
      sessionRef.current = null;
      pendingRef.current = [];
      if (active) void api.terminalClose(active).catch(() => undefined);
      term?.dispose();
      term = null;
      fit = null;
      termRef.current = null;
      fitRef.current = null;
    };

    void (async () => {
      try {
        const [xterm, fitModule, webLinksModule] = await Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit"),
          import("@xterm/addon-web-links"),
        ]);
        if (disposed || !host.isConnected) return;

        const terminal = new xterm.Terminal({
          allowProposedApi: false,
          cursorBlink: true,
          cursorStyle: "bar",
          fontFamily: MONO_STACK,
          fontSize: 12.5,
          fontWeight: "400",
          fontWeightBold: "600",
          lineHeight: 1.32,
          letterSpacing: 0,
          macOptionIsMeta: true,
          rightClickSelectsWord: true,
          scrollback: 5000,
          theme: terminalTheme(),
          convertEol: false,
        });
        const fitAddon = new fitModule.FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.loadAddon(
          new webLinksModule.WebLinksAddon((event, uri) => {
            event.preventDefault();
            void openExternal(uri);
          }),
        );
        terminal.open(host);

        // macOS: let Lume global shortcuts (and native copy/paste) win over
        // xterm; Cmd combinations are never legitimate shell input.
        if (platform === "macos") {
          terminal.attachCustomKeyEventHandler((event) => {
            if (event.metaKey && !event.altKey && !event.ctrlKey) return false;
            return true;
          });
        }

        term = terminal;
        fit = fitAddon;
        termRef.current = terminal;
        fitRef.current = fitAddon;

        disposables.push(
          terminal.onData((data) => {
            const id = sessionRef.current;
            if (id) void api.terminalWrite(id, data).catch(() => undefined);
          }),
        );

        resizeObserver = new ResizeObserver(() => scheduleFit());
        resizeObserver.observe(host);
        themeObserver = new MutationObserver(applyTheme);
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-mode"],
        });

        const { listen } = await import("@tauri-apps/api/event");
        const stopOutput = await listen<TerminalOutputPayload>(OUTPUT_EVENT, (event) => {
          const payload = event.payload;
          if (!payload || typeof payload.id !== "string") return;
          const bytes = decodeBase64(payload.data);
          if (!bytes) return;
          if (payload.id === sessionRef.current) {
            terminal.write(bytes);
            return;
          }
          if (sessionRef.current === null) {
            const pending = pendingRef.current;
            pending.push({ id: payload.id, data: payload.data });
            if (pending.length > 32) pending.shift();
          }
        });
        const stopExit = await listen<TerminalExitPayload>(EXIT_EVENT, (event) => {
          const payload = event.payload;
          if (!payload || payload.id !== sessionRef.current) return;
          sessionRef.current = null;
          setExitCode(typeof payload.code === "number" ? payload.code : null);
          setStatus("exited");
        });

        if (disposed) {
          stopOutput();
          stopExit();
          return;
        }
        unlisteners.push(stopOutput, stopExit);

        scheduleFit();
        await startSession();
        scheduleFit();
      } catch (mountError) {
        if (!disposed) {
          setStatus("error");
          setError(errorMessage(mountError));
        }
      }
    })();

    return teardown;
  }, [startSession]);

  useEffect(() => {
    if (!isTauri) return;
    const previous = cwdRef.current;
    cwdRef.current = cwd;
    if (previous === cwd) return;
    if (!termRef.current) return;
    void startSession({ reset: true });
  }, [cwd, startSession]);

  const displayCwd = info?.cwd ?? cwd ?? "~";
  const shellName = info?.shell ? info.shell.split("/").pop() ?? info.shell : "";
  const statusText =
    status === "running"
      ? shellName || t("terminal.title")
      : status === "loading"
        ? t("terminal.starting")
        : status === "exited"
          ? t("terminal.exit")
          : status === "error"
            ? t("terminal.error")
            : t("terminal.title");

  if (!isTauri) {
    return (
      <div className="terminal-root" data-terminal-mode="desktop-only">
        <header className="terminal-toolbar">
          <div className="terminal-toolbar__title">
            <TerminalIcon size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{t("terminal.title")}</span>
          </div>
          <div className="terminal-toolbar__actions">
            <IconButton
              size="sm"
              iconSize={14}
              icon={X}
              label={t("terminal.close")}
              tip={t("terminal.close")}
              onClick={() => setTerminalOpen(false)}
            />
          </div>
        </header>
        <div className="terminal-stage terminal-stage--desktop-only">
          <div className="terminal-desktop-only">
            <span className="terminal-desktop-only__icon">
              <TerminalIcon size={24} strokeWidth={1.5} aria-hidden="true" />
            </span>
            <div className="terminal-desktop-only__title">{t("terminal.desktopOnly")}</div>
            <p className="terminal-desktop-only__hint">{t("terminal.desktopOnlyHint")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="terminal-root" data-terminal-mode="pty">
      <header className="terminal-toolbar">
        <span className="terminal-status" data-status={status} aria-hidden="true" />
        <div className="terminal-meta">
          <span className="terminal-meta__shell">{statusText}</span>
          {status === "running" ? (
            <span className="terminal-meta__cwd" title={displayCwd}>
              {displayCwd}
            </span>
          ) : null}
        </div>
        <div className="terminal-toolbar__actions">
          <IconButton
            size="sm"
            iconSize={14}
            icon={RotateCw}
            label={t("terminal.restart")}
            tip={t("terminal.restart")}
            disabled={status === "loading"}
            onClick={() => void startSession({ reset: true })}
          />
          <IconButton
            size="sm"
            iconSize={14}
            icon={Eraser}
            label={t("terminal.clear")}
            tip={t("terminal.clear")}
            onClick={() => termRef.current?.clear()}
          />
          <span className="terminal-toolbar__divider" aria-hidden="true" />
          <IconButton
            size="sm"
            iconSize={14}
            icon={X}
            label={t("terminal.close")}
            tip={t("terminal.close")}
            onClick={() => setTerminalOpen(false)}
          />
        </div>
      </header>
      <div className="terminal-stage">
        <div
          className="terminal-host"
          ref={hostRef}
          onMouseDown={() => termRef.current?.focus()}
        />
        {status === "loading" ? (
          <div className="terminal-overlay" role="status">
            <Spinner size={16} />
            <span>{t("terminal.loading")}</span>
          </div>
        ) : null}
        {status === "error" ? (
          <div className="terminal-overlay terminal-overlay--error" role="alert">
            <TriangleAlert size={18} strokeWidth={1.7} aria-hidden="true" />
            <div className="terminal-overlay__title">{t("terminal.error")}</div>
            {error ? <div className="terminal-overlay__detail">{error}</div> : null}
            <Button variant="soft" size="sm" onClick={() => void startSession({ reset: true })}>
              {t("terminal.restart")}
            </Button>
          </div>
        ) : null}
        {status === "exited" ? (
          <div className="terminal-banner" role="status">
            <span className="terminal-status" data-status="exited" aria-hidden="true" />
            <span className="terminal-banner__text">
              {t("terminal.exit")}
              {exitCode !== null ? " · " + t("terminal.exitCode", { code: exitCode }) : ""}
            </span>
            <Button variant="soft" size="sm" onClick={() => void startSession({ reset: true })}>
              {t("terminal.restart")}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}