import { useCallback, useEffect, useRef, useState } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { RotateCw, TriangleAlert } from "lucide-react";
import type { TerminalInfo } from "@/types";
import { useT } from "@/i18n";
import { rootsOf, useAppStore } from "@/store/appStore";
import { extractTerminalFileLinks, isPathInsideRoots, resolveTerminalPath, stringIndexToCellColumn } from "./terminalLinks";
import { revealTerminalMatch, searchTerminalBuffer, selectTerminalMatch } from "./terminalSearch";
import { installTerminalClickGuard } from "./terminalClickGuard";
import { api, openExternal } from "@/lib/ipc";
import { isTauri, platform } from "@/lib/platform";
import { Button } from "@/ui/Button";
import { Spinner } from "@/ui/Spinner";
import {
  EXIT_EVENT,
  MONO_STACK,
  OUTPUT_EVENT,
  decodeBase64,
  errorMessage,
  terminalTheme,
} from "./theme";
import type { TerminalExitPayload, TerminalOutputPayload } from "./theme";
import type { TerminalSessionHandle, TerminalSessionMeta } from "./types";
import "@xterm/xterm/css/xterm.css";
import { LineIcon } from "@/ui/icon";

type TerminalStatus = "loading" | "running" | "exited" | "error";

interface TerminalSessionViewProps {
  sessionKey: string;
  ordinal: number;
  cwd: string | null;
  active: boolean;
  visible: boolean;
  onMetaChange: (key: string, meta: TerminalSessionMeta) => void;
  registerHandle: (key: string, handle: TerminalSessionHandle | null) => void;
}

/**
 * One xterm instance + one PTY session. The component stays mounted while the
 * drawer is hidden or another tab is active: its root is display:none, so the
 * shell keeps running and scrollback survives tab switches.
 */
export function TerminalSessionView({
  sessionKey,
  ordinal,
  cwd,
  active,
  visible,
  onMetaChange,
  registerHandle,
}: TerminalSessionViewProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionRef = useRef<string | null>(null);
  const pendingRef = useRef<{ id: string; data: string }[]>([]);
  // Exit codes that arrived while no session was current, by PTY id.
  const earlyExitsRef = useRef(new Map<string, number | null>());
  const lastSizeRef = useRef({ cols: 0, rows: 0 });
  const cwdRef = useRef<string | null>(cwd);
  const infoRef = useRef<TerminalInfo | null>(null);
  const activeRef = useRef(active);
  const visibleRef = useRef(visible);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  // Listeners that care when the xterm buffer changes (terminal find).
  const bufferListenersRef = useRef(new Set<() => void>());

  const notifyBufferChange = useCallback(() => {
    for (const listener of bufferListenersRef.current) listener();
  }, []);

  const subscribeBufferChange = useCallback((listener: () => void) => {
    bufferListenersRef.current.add(listener);
    return () => {
      bufferListenersRef.current.delete(listener);
    };
  }, []);

  const fontSize = useAppStore((state) => state.settings.terminalFontSize);
  const [status, setStatus] = useState<TerminalStatus>("loading");
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    cwdRef.current = cwd;
  }, [cwd]);

  useEffect(() => {
    activeRef.current = active;
    visibleRef.current = visible;
  }, [active, visible]);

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
    earlyExitsRef.current.clear();

    setStatus("loading");
    setExitCode(null);
    setError(null);
    if (options?.reset) {
      term.reset();
      notifyBufferChange();
    }

    try {
      // JetBrains Mono must be measured before the first fit.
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
          // The panel may still be animating in; the ResizeObserver retries.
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

      // Prompt bytes can beat the terminal_create response; flush them now.
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const chunk of pending) {
        if (chunk.id !== created.id) continue;
        const bytes = decodeBase64(chunk.data);
        if (bytes) term.write(bytes);
      }

      infoRef.current = created;
      setInfo(created);
      // A shell that dies at once can report its exit before terminal_create
      // resolves; without this the tab would claim a running shell forever.
      const earlyExits = earlyExitsRef.current;
      if (earlyExits.has(created.id)) {
        const code = earlyExits.get(created.id) ?? null;
        earlyExits.clear();
        sessionRef.current = null;
        setExitCode(code);
        setStatus("exited");
        return;
      }
      earlyExits.clear();
      setStatus("running");
      if (activeRef.current && visibleRef.current) {
        window.requestAnimationFrame(() => {
          if (mountedRef.current && sessionRef.current === created.id) term.focus();
        });
      }
    } catch (startError) {
      if (generationRef.current !== generation || !mountedRef.current) return;
      pendingRef.current = [];
      setStatus("error");
      setError(errorMessage(startError));
    }
  }, []);

  // Mount once: xterm, input wiring, PTY events, theme + resize observers.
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
        // The drawer is closing/hidden: never resize the PTY during the exit
        // animation or while display:none would report a collapsing grid.
        if (!visibleRef.current) return;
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
      const activeSession = sessionRef.current;
      sessionRef.current = null;
      pendingRef.current = [];
      earlyExitsRef.current.clear();
      if (activeSession) void api.terminalClose(activeSession).catch(() => undefined);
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
          fontSize: useAppStore.getState().settings.terminalFontSize,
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
        disposables.push(
          terminal.registerLinkProvider({
            provideLinks(bufferLineNumber, callback) {
              const line = terminal.buffer.active.getLine(bufferLineNumber - 1);
              if (!line) {
                callback(undefined);
                return;
              }
              const text = line.translateToString(true);
              const parsed = extractTerminalFileLinks(text);
              if (parsed.length === 0) {
                callback(undefined);
                return;
              }
              const state = useAppStore.getState();
              const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId) ?? null;
              const roots = ws
                ? ws.kind === "file"
                  ? [ws.path]
                  : rootsOf(ws).map((r) => r.path)
                : [];
              const liveCwd = infoRef.current?.cwd || cwdRef.current || ws?.path || "";
              const links = parsed
                .map((item) => {
                  const targetPath = resolveTerminalPath(item.rawPath, liveCwd);
                  if (!targetPath || (roots.length > 0 && !isPathInsideRoots(targetPath, roots))) {
                    return null;
                  }
                  const startX = stringIndexToCellColumn(line, item.start);
                  const endX = Math.max(startX, stringIndexToCellColumn(line, item.end) - 1);
                  return {
                    range: {
                      start: { x: startX, y: bufferLineNumber },
                      end: { x: endX, y: bufferLineNumber },
                    },
                    text: item.text,
                    activate(event: MouseEvent) {
                      event.preventDefault();
                      void api
                        .statPaths([targetPath])
                        .then((stats) => {
                          const stat = stats[0];
                          if (stat) {
                            useAppStore.getState().openFile(targetPath, {
                              workspaceId: ws?.id,
                              line: item.line,
                              column: item.column,
                            });
                          }
                        })
                        .catch(() => undefined);
                    },
                  };
                })
                .filter((item): item is NonNullable<typeof item> => item !== null);
              callback(links.length > 0 ? links : undefined);
            },
          }),
        );
        terminal.open(host);
        // A click whose pointer twitches a pixel or two while output is
        // scrolling must stay a click; see terminalClickGuard.ts.
        disposables.push({ dispose: installTerminalClickGuard(window, host) });

        // macOS: Lume global shortcuts and native copy/paste win over xterm.
        // ⌘A is the exception: xterm's select-all is the only meta shortcut
        // it implements, and handing every meta chord to the browser made
        // ⌘A do nothing in the terminal.
        if (platform === "macos") {
          terminal.attachCustomKeyEventHandler((event) => {
            if (!event.metaKey || event.altKey || event.ctrlKey) return true;
            if (
              event.type === "keydown" &&
              !event.shiftKey &&
              (event.code === "KeyA" || event.key.toLowerCase() === "a")
            ) {
              event.preventDefault();
              terminal.selectAll();
            }
            return false;
          });
        }

        term = terminal;
        fit = fitAddon;
        termRef.current = terminal;
        fitRef.current = fitAddon;
        // Output, reflow, a clear or a reset can replace or move the rows a
        // find match points at; let the panel recompute its matches.
        disposables.push(terminal.onWriteParsed(notifyBufferChange));
        disposables.push(terminal.onResize(notifyBufferChange));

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
          // Filter by id before decoding so other sessions cost one comparison.
          if (payload.id === sessionRef.current) {
            const bytes = decodeBase64(payload.data);
            if (bytes) terminal.write(bytes);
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
          if (!payload || typeof payload.id !== "string") return;
          if (payload.id !== sessionRef.current) {
            if (sessionRef.current === null) {
              const earlyExits = earlyExitsRef.current;
              earlyExits.set(payload.id, typeof payload.code === "number" ? payload.code : null);
              // Other tabs' shells report here too; keep only a few recent ids.
              if (earlyExits.size > 16) {
                const oldest = earlyExits.keys().next().value;
                if (oldest !== undefined) earlyExits.delete(oldest);
              }
            }
            return;
          }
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
  }, []);

  useEffect(() => {
    onMetaChange(sessionKey, {
      key: sessionKey,
      ordinal,
      status,
      shell: info?.shell ?? "",
      cwd: info?.cwd ?? cwdRef.current ?? "",
      exitCode,
      error,
    });
  }, [sessionKey, ordinal, status, info, exitCode, error, onMetaChange]);

  useEffect(() => {
    registerHandle(sessionKey, {
      restart: () => {
        void startSession({ reset: true });
      },
      clear: () => {
        const term = termRef.current;
        if (!term) return;
        // clear() empties the buffer but leaves xterm's selection model
        // pointing at the old text; getSelection() would still return it and
        // seed the find card with text that is no longer on screen.
        term.clear();
        term.clearSelection();
        notifyBufferChange();
        // Clearing is a toolbar action; return the keyboard to the shell so
        // the next keystrokes are input instead of a second Clear click
        // (WebKit leaves focus on <body> when a button is clicked).
        term.focus();
      },
      focus: () => termRef.current?.focus(),
      selection: () => termRef.current?.getSelection() ?? "",
      search: (query, options) =>
        termRef.current
          ? searchTerminalBuffer(termRef.current, query, options)
          : { matches: [], capped: false, invalid: false },
      revealMatch: (match) => {
        if (termRef.current) revealTerminalMatch(termRef.current, match);
      },
      selectMatch: (match) => {
        if (termRef.current) selectTerminalMatch(termRef.current, match);
      },
      clearSelection: () => termRef.current?.clearSelection(),
      onBufferChange: subscribeBufferChange,
      foreground: async () => {
        const id = sessionRef.current;
        if (!id) return { busy: false, name: null };
        // Unknown counts as idle: a failed probe must not trap the user in a dialog.
        return api.terminalForeground(id).catch(() => ({ busy: false, name: null }));
      },
    });
    return () => registerHandle(sessionKey, null);
  }, [sessionKey, registerHandle, startSession, subscribeBufferChange]);

  // Terminal font size setting: re-measure the cell grid and tell the PTY.
  // Hidden sessions refit when they become visible (effect below).
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    if (!visibleRef.current) return;
    try {
      fitRef.current?.fit();
    } catch {
      return;
    }
    const id = sessionRef.current;
    if (!id || term.cols < 2 || term.rows < 2) return;
    const last = lastSizeRef.current;
    if (last.cols === term.cols && last.rows === term.rows) return;
    lastSizeRef.current = { cols: term.cols, rows: term.rows };
    void api.terminalResize(id, term.cols, term.rows).catch(() => undefined);
  }, [fontSize]);

  // A tab becoming active (or the drawer reopening) needs a fresh fit + focus
  // because xterm measured zero while it was display:none.
  useEffect(() => {
    if (!active || !visible) return;
    const timer = window.setTimeout(() => {
      if (!mountedRef.current) return;
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term) return;
      if (fit) {
        try {
          fit.fit();
        } catch {
          // Keep the previous grid; the ResizeObserver will retry.
        }
      }
      const id = sessionRef.current;
      if (id && term.cols >= 2 && term.rows >= 2) {
        const last = lastSizeRef.current;
        if (last.cols !== term.cols || last.rows !== term.rows) {
          lastSizeRef.current = { cols: term.cols, rows: term.rows };
          void api.terminalResize(id, term.cols, term.rows).catch(() => undefined);
        }
      }
      term.focus();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [active, visible]);

  return (
    <div
      className={"terminal-session" + (active ? " is-active" : "")}
      data-session={sessionKey}
      style={active ? undefined : { display: "none" }}
    >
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
            <LineIcon icon={TriangleAlert} size={20} aria-hidden="true" />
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
