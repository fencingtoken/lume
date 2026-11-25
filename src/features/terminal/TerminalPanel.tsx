import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, Eraser, Folder, FolderGit2, Plus, X } from "lucide-react";
import { useT, type TFn } from "@/i18n";
import { isTauri, nativeDialogTitle } from "@/lib/platform";
import { dirName } from "@/lib/path";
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
  const activeHandle = () => (panel.activeKey ? viewHandles.current.get(panel.activeKey) : undefined);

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
      className="terminal-root"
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
                  onClick={() => closeSession(session.key)}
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
            if (roots.length > 1) setCwdMenu({ x: event.clientX, y: event.clientY });
            else addSession();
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
              {active.cwd}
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
