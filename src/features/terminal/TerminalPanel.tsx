import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, Eraser, Folder, FolderGit2, Plus, Search, X } from "lucide-react";
import { FloatingFindCard, type FindQueryOptions } from "@/ui/FloatingFindCard";
import { FIND_EVENT } from "@/features/viewer/shared/useViewerFindTrigger";
import type { TerminalMatch } from "./terminalSearch";
import { useT, type TFn } from "@/i18n";
import { isTauri, nativeDialogTitle, shortcut } from "@/lib/platform";
import { compactHomePath, dirName } from "@/lib/path";
import { useConfirm } from "@/ui/useConfirm";
import { pickFolder } from "@/lib/ipc";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { TerminalGlyph } from "./TerminalGlyph";
import "./terminal.css";
import { TerminalSessionView } from "./TerminalSessionView";
import type { TerminalSessionHandle, TerminalSessionMeta } from "./types";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

interface PanelState {
  sessions: TerminalSessionMeta[];
  activeKey: string | null;
}

function createSessionMeta(key: string, ordinal: number, cwd: string | null): TerminalSessionMeta {
  return {
    key,
    ordinal,
    status: "loading",
    shell: "",
    cwd: cwd ?? "",
    exitCode: null,
    error: null,
  };
}

function sessionLabel(meta: TerminalSessionMeta | null, t: TFn): string {
  if (!meta) return t("terminal.title");
  const shellName = meta.shell ? meta.shell.split("/").pop() ?? meta.shell : "";
  switch (meta.status) {
    case "running":
      return shellName || t("terminal.title");
    case "loading":
      return t("terminal.starting");
    case "exited":
      return t("terminal.exit");
    case "error":
      return t("terminal.error");
    default:
      return t("terminal.title");
  }
}

/**
 * The drawer body. Owns the session list (tabs) and keeps every terminal view
 * mounted; the App only hides this panel, it never unmounts it. Only a tab's
 * close button (or app quit) destroys a PTY.
 */
export const TerminalPanel = memo(function TerminalPanel({ visible = true }: { visible?: boolean }) {
  const t = useT();
  const confirm = useConfirm();
  const setTerminalOpen = useAppStore((state) => state.setTerminalOpen);
  const activeWorkspace = useAppStore(
    (state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const roots = useMemo(
    () => (activeWorkspace ? rootsOf(activeWorkspace).filter((root) => root.available !== false) : []),
    [activeWorkspace],
  );
  const defaultCwd = activeWorkspace
    ? activeWorkspace.kind === "file"
      ? dirName(activeWorkspace.entryFile ?? activeWorkspace.path)
      : roots[0]?.path ?? activeWorkspace.path
    : null;
  const cwd = defaultCwd;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const cwdRef = useRef<string | null>(cwd);
  const [cwdMenu, setCwdMenu] = useState<{ x: number; y: number } | null>(null);
  const nextOrdinalRef = useRef(isTauri ? 2 : 1);
  const viewHandles = useRef(new Map<string, TerminalSessionHandle>());

  const [panel, setPanel] = useState<PanelState>(() => {
    if (!isTauri) return { sessions: [], activeKey: null };
    const first = createSessionMeta("terminal-1", 1, cwd);
    return { sessions: [first], activeKey: first.key };
  });

  useEffect(() => {
    cwdRef.current = cwd;
  }, [cwd]);

  const registerHandle = useCallback((key: string, handle: TerminalSessionHandle | null) => {
    if (handle) viewHandles.current.set(key, handle);
    else viewHandles.current.delete(key);
  }, []);

  const updateMeta = useCallback((key: string, meta: TerminalSessionMeta) => {
    setPanel((prev) => {
      const index = prev.sessions.findIndex((session) => session.key === key);
      if (index < 0) return prev;
      const current = prev.sessions[index];
      if (
        current.status === meta.status &&
        current.shell === meta.shell &&
        current.cwd === meta.cwd &&
        current.exitCode === meta.exitCode &&
        current.error === meta.error &&
        current.ordinal === meta.ordinal
      ) {
        return prev;
      }
      const sessions = prev.sessions.slice();
      sessions[index] = meta;
      return { ...prev, sessions };
    });
  }, []);

  const selectSession = useCallback((key: string) => {
    setPanel((prev) => (prev.activeKey === key ? prev : { ...prev, activeKey: key }));
  }, []);

  const addSession = useCallback((nextCwd?: string) => {
    const ordinal = nextOrdinalRef.current;
    nextOrdinalRef.current += 1;
    const meta = createSessionMeta(
      "terminal-" + ordinal,
      ordinal,
      nextCwd ?? cwdRef.current,
    );
    setPanel((prev) => ({ sessions: [...prev.sessions, meta], activeKey: meta.key }));
  }, []);

  const chooseFolder = useCallback(async () => {
    const picked = await pickFolder(nativeDialogTitle("选择终端文件夹", "Choose terminal folder"));
    if (picked) addSession(picked);
  }, [addSession]);

  const cwdMenuItems: MenuEntry[] = [
    ...roots.map((root) => ({
      id: "terminal-cwd-" + root.id,
      label: root.name,
      icon: root.isGit ? FolderGit2 : Folder,
      onSelect: () => addSession(root.path),
    })),
    { id: "terminal-cwd-sep", separator: true as const },
    {
      id: "terminal-cwd-choose",
      label: t("terminal.chooseFolder"),
      icon: ACTION_ICON.chooseFolder,
      onSelect: () => void chooseFolder(),
    },
  ];

  const closeSession = useCallback((key: string) => {
    setPanel((prev) => {
      const index = prev.sessions.findIndex((session) => session.key === key);
      if (index < 0) return prev;
      const sessions = prev.sessions.filter((session) => session.key !== key);
      let activeKey = prev.activeKey;
      if (activeKey === key) {
        const neighbour = sessions[Math.min(index, sessions.length - 1)];
        activeKey = neighbour?.key ?? null;
      }
      return { sessions, activeKey };
    });
  }, []);

  /** Closes at once at an idle prompt; asks first while a program is running. */
  const requestCloseSession = useCallback(
    async (key: string) => {
      const foreground = await viewHandles.current.get(key)?.foreground();
      if (foreground?.busy) {
        const message = foreground.name
          ? t("terminal.closeBusy", { name: foreground.name })
          : t("terminal.closeBusyUnnamed");
        if (!(await confirm(message))) return;
      }
      closeSession(key);
    },
    [closeSession, confirm, t],
  );

  const onTabsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (panel.sessions.length < 2) return;
    const index = panel.sessions.findIndex((session) => session.key === panel.activeKey);
    if (index < 0) return;
    event.preventDefault();
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const next = panel.sessions[(index + offset + panel.sessions.length) % panel.sessions.length];
    selectSession(next.key);
  };

  const active = panel.sessions.find((session) => session.key === panel.activeKey) ?? null;
  const activeHandle = useCallback(
    () => (panel.activeKey ? viewHandles.current.get(panel.activeKey) : undefined),
    [panel.activeKey],
  );

  const [findOpen, setFindOpen] = useState(false);
  const [findFocusToken, setFindFocusToken] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindQueryOptions>({
    caseSensitive: false,
    wholeWord: false,
    regexp: false,
  });
  const [findMatches, setFindMatches] = useState<TerminalMatch[]>([]);
  const [findCapped, setFindCapped] = useState(false);
  const [findInvalid, setFindInvalid] = useState(false);
  const [findIndex, setFindIndex] = useState(0);

  const openTerminalFind = useCallback(() => {
    const sel = activeHandle()?.selection().trim() ?? "";
    if (sel && !sel.includes("\n") && sel.length <= 160) {
      setFindQuery(sel);
    }
    setFindOpen(true);
    setFindFocusToken((v) => v + 1);
  }, [activeHandle]);

  const closeTerminalFind = useCallback(() => {
    setFindOpen(false);
    activeHandle()?.clearSelection();
    activeHandle()?.focus();
  }, [activeHandle]);

  useEffect(() => {
    if (!visible) return;
    const handler = () => {
      const root = rootRef.current;
      const activeEl = document.activeElement;
      if (root && activeEl && root.contains(activeEl)) {
        openTerminalFind();
      }
    };
    window.addEventListener(FIND_EVENT, handler);
    return () => window.removeEventListener(FIND_EVENT, handler);
  }, [visible, openTerminalFind]);

  useEffect(() => {
    if (!findOpen || !panel.activeKey) {
      setFindMatches([]);
      setFindCapped(false);
      setFindInvalid(false);
      return;
    }
    const handle = activeHandle();
    if (!handle || !findQuery) {
      setFindMatches([]);
      setFindCapped(false);
      setFindInvalid(false);
      handle?.clearSelection();
      return;
    }
    const res = handle.search(findQuery, findOptions);
    setFindMatches(res.matches);
    setFindCapped(res.capped);
    setFindInvalid(res.invalid);
    setFindIndex(0);
    if (res.matches[0]) handle.revealMatch(res.matches[0]);
  }, [findOpen, findQuery, findOptions, panel.activeKey, activeHandle]);

  const stepTerminalFind = useCallback(
    (delta: 1 | -1) => {
      if (findMatches.length === 0) return;
      const next = (findIndex + delta + findMatches.length) % findMatches.length;
      setFindIndex(next);
      const target = findMatches[next];
      if (target) activeHandle()?.revealMatch(target);
    },
    [findMatches, findIndex, activeHandle],
  );

  if (!isTauri) {
    return (
      <div
        className="terminal-root"
        data-terminal-mode="desktop-only"
        data-panel-visible={visible ? "true" : "false"}
        data-session-count="0"
      >
        <header className="terminal-toolbar">
          <div className="terminal-toolbar__title">
            <LineIcon icon={TerminalGlyph} size={16} />
            <span>{t("terminal.title")}</span>
          </div>
          <div className="terminal-toolbar__actions">
          <IconButton
            size="sm"
            iconSize={14}
            icon={Search}
            label={t("code.find")}
            tip={t("code.find") + " · " + shortcut("mod+f")}
            active={findOpen}
            disabled={!active}
            onClick={openTerminalFind}
          />
            <IconButton
              size="sm"
              iconSize={14}
              icon={ChevronDown}
              label={t("terminal.hide")}
              tip={t("terminal.hide")}
              data-terminal-hide="true"
              onClick={() => setTerminalOpen(false)}
            />
          </div>
        </header>
        <div className="terminal-stage terminal-stage--centered">
          <div className="terminal-desktop-only">
            <span className="terminal-desktop-only__icon">
              <LineIcon icon={TerminalGlyph} size={24} />
            </span>
            <div className="terminal-desktop-only__title">{t("terminal.desktopOnly")}</div>
            <p className="terminal-desktop-only__hint">{t("terminal.desktopOnlyHint")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="terminal-root"
      style={{ position: "relative" }}
      data-terminal-mode="pty"
      data-panel-visible={visible ? "true" : "false"}
      data-session-count={panel.sessions.length}
    >
      <header className="terminal-toolbar terminal-toolbar--tabs">
        <div className="terminal-tabs" onKeyDown={onTabsKeyDown}>
          {panel.sessions.map((session) => {
            const selected = session.key === panel.activeKey;
            return (
              <div key={session.key} className={"terminal-tab" + (selected ? " is-active" : "")}>
                <button
                  type="button"
                  className="terminal-tab__select"
                  aria-current={selected ? "true" : undefined}
                  title={session.cwd || undefined}
                  onClick={() => selectSession(session.key)}
                >
                  <span className="terminal-status" data-status={session.status} aria-hidden="true" />
                  <span className="terminal-tab__label">{t("terminal.tab", { n: session.ordinal })}</span>
                </button>
                <button
                  type="button"
                  className="terminal-tab__close"
                  aria-label={t("terminal.kill")}
                  title={t("terminal.closeHint")}
                  onClick={() => void requestCloseSession(session.key)}
                >
                  <LineIcon icon={X} size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        <IconButton
          size="sm"
          iconSize={14}
          icon={Plus}
          label={t("terminal.newTab")}
          tip={t("terminal.newTab")}
          className="terminal-new-tab"
          onClick={(event) => {
            if (roots.length > 1) {
              // Anchor to the button, not the pointer: Enter/Space report 0,0.
              const rect = event.currentTarget.getBoundingClientRect();
              setCwdMenu({ x: rect.left, y: rect.bottom + 4 });
            } else addSession();
          }}
        />
        <IconButton
          size="sm"
          iconSize={14}
          icon={ACTION_ICON.chooseFolder}
          label={t("terminal.chooseFolder")}
          tip={t("terminal.chooseFolder")}
          className="terminal-new-tab"
          onClick={() => void chooseFolder()}
        />
        <div className="terminal-meta">
          <span className="terminal-meta__shell">{sessionLabel(active, t)}</span>
          {active && active.status === "running" && active.cwd ? (
            <span className="terminal-meta__cwd" title={active.cwd}>
              {compactHomePath(active.cwd)}
            </span>
          ) : null}
        </div>
        <div className="terminal-toolbar__actions">
          <IconButton
            size="sm"
            iconSize={14}
            icon={ACTION_ICON.restart}
            label={t("terminal.restart")}
            tip={t("terminal.restart")}
            disabled={!active || active.status === "loading"}
            onClick={() => activeHandle()?.restart()}
          />
          <IconButton
            size="sm"
            iconSize={14}
            icon={Eraser}
            label={t("terminal.clear")}
            tip={t("terminal.clear")}
            disabled={!active}
            onClick={() => activeHandle()?.clear()}
          />
          <span className="terminal-toolbar__divider" aria-hidden="true" />
          <IconButton
            size="sm"
            iconSize={14}
            icon={ChevronDown}
            label={t("terminal.hide")}
            tip={t("terminal.hide")}
            data-terminal-hide="true"
            onClick={() => setTerminalOpen(false)}
          />
        </div>
      </header>
      {findOpen ? (
        <FloatingFindCard
          query={findQuery}
          options={findOptions}
          current={findMatches.length > 0 ? findIndex + 1 : 0}
          total={findMatches.length}
          capped={findCapped}
          invalid={findInvalid}
          focusToken={findFocusToken}
          onQueryChange={setFindQuery}
          onOptionsChange={setFindOptions}
          onNext={() => stepTerminalFind(1)}
          onPrev={() => stepTerminalFind(-1)}
          onClose={closeTerminalFind}
        />
      ) : null}
      {panel.sessions.length === 0 ? (
        <div className="terminal-stage terminal-stage--centered">
          <div className="terminal-empty">
            <span className="terminal-empty__icon">
              <LineIcon icon={TerminalGlyph} size={24} />
            </span>
            <div className="terminal-empty__title">{t("terminal.empty")}</div>
            <p className="terminal-empty__hint">{t("terminal.emptyHint")}</p>
            <Button variant="soft" size="sm" onClick={() => addSession()}>
              <LineIcon icon={Plus} size={14} aria-hidden="true" />
              {t("terminal.newTab")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="terminal-stage terminal-stage--sessions">
          {panel.sessions.map((session) => (
            <TerminalSessionView
              key={session.key}
              sessionKey={session.key}
              ordinal={session.ordinal}
              cwd={session.cwd || cwd}
              active={session.key === panel.activeKey}
              visible={visible}
              onMetaChange={updateMeta}
              registerHandle={registerHandle}
            />
          ))}
        </div>
      )}
      {cwdMenu ? (
        <Menu
          x={cwdMenu.x}
          y={cwdMenu.y}
          items={cwdMenuItems}
          onClose={() => setCwdMenu(null)}
        />
      ) : null}
    </div>
  );
});
