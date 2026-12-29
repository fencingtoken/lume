import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  ChevronDown,
  CircleAlert,
  FolderGit2,
  FolderTree,
  GitBranch,
  Search,
  Trash2,
} from "lucide-react";
import type { Workspace } from "@/types";
import { useT } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { compactHomePath, locationParts } from "@/lib/path";
import { rootsOf, useAppStore } from "@/store/appStore";
import { Kbd } from "@/ui/Kbd";
import "../explorer/explorer.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

interface WorkspaceSwitcherProps {
  compact?: boolean;
}

interface Placement {
  left: number;
  top: number;
  ready: boolean;
}

const INITIAL_PLACEMENT: Placement = { left: 0, top: 0, ready: false };
const POPOVER_GAP = 6;
const VIEWPORT_MARGIN = 10;

function initialOf(workspace: Workspace | null): string {
  const name = workspace?.name?.trim();
  if (!name) return "";
  // ".kube" reads as "K", not ".".
  const letter = name.match(/[\p{L}\p{N}]/u)?.[0] ?? name.slice(0, 1);
  return letter.toUpperCase();
}

export function WorkspaceSwitcher({ compact }: WorkspaceSwitcherProps) {
  const t = useT();
  const confirm = useConfirm();
  const workspaces = useAppStore((state) => state.workspaces);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const selectWorkspace = useAppStore((state) => state.selectWorkspace);
  const removeWorkspace = useAppStore((state) => state.removeWorkspace);
  const addWorkspaceInteractive = useAppStore((state) => state.addWorkspaceInteractive);
  const addRootToWorkspace = useAppStore((state) => state.addRootToWorkspace);
  const reloadWorkspaceSpec = useAppStore((state) => state.reloadWorkspaceSpec);
  const gitStatus = useAppStore((state) => state.gitStatus);
  const gitInfo = useAppStore((state) => state.gitInfo);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<Placement>(INITIAL_PLACEMENT);
  const chipRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const current = useMemo(
    () => workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId],
  );

  const recent = useMemo(
    () => [...workspaces].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt),
    [workspaces],
  );

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return recent;
    return recent.filter((workspace) => {
      const haystack = [
        workspace.name,
        workspace.path,
        workspace.specPath ?? "",
        workspace.gitBranch ?? "",
        ...rootsOf(workspace).map((root) => root.path),
      ]
        .join("\n")
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [recent, query]);

  const isDirty = useCallback(
    (workspace: Workspace) =>
      workspace.available !== false &&
      ((gitStatus[workspace.id]?.length ?? 0) > 0 || Boolean(gitInfo[workspace.id]?.dirty)),
    [gitStatus, gitInfo],
  );

  /** One measurement pass: place under the chip, then clamp into the viewport. */
  const measure = useCallback(() => {
    const chip = chipRef.current;
    const popover = popRef.current;
    if (!chip || !popover) return;
    const chipRect = chip.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(chipRect.left, window.innerWidth - popRect.width - VIEWPORT_MARGIN),
    );
    let top = chipRect.bottom + POPOVER_GAP;
    if (top + popRect.height > window.innerHeight - VIEWPORT_MARGIN) {
      top = Math.max(VIEWPORT_MARGIN, chipRect.top - popRect.height - POPOVER_GAP);
    }
    setPlacement({ left, top, ready: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(INITIAL_PLACEMENT);
      return;
    }
    measure();
  }, [open, measure, filtered.length]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, measure]);

  useEffect(() => {
    if (!open || !placement.ready) return;
    searchRef.current?.focus({ preventScroll: true });
  }, [open, placement.ready]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    chipRef.current?.focus();
  }, []);

  const choose = useCallback(
    (workspace: Workspace) => {
      if (workspace.id !== activeWorkspaceId) selectWorkspace(workspace.id);
      close();
    },
    [activeWorkspaceId, selectWorkspace, close],
  );

  const openFolder = useCallback(() => {
    close();
    void addWorkspaceInteractive();
  }, [addWorkspaceInteractive, close]);

  /** Current group only: append a folder root without leaving the group. */
  const addFolderToCurrent = useCallback(() => {
    const workspace = current;
    if (!workspace) return;
    close();
    void addRootToWorkspace(workspace.id);
  }, [addRootToWorkspace, close, current]);

  /** Current group only: re-read its .code-workspace file. */
  const reloadCurrentSpec = useCallback(() => {
    const workspace = current;
    if (!workspace) return;
    close();
    void reloadWorkspaceSpec(workspace.id);
  }, [close, current, reloadWorkspaceSpec]);

  const requestRemove = useCallback(
    (workspace: Workspace) => {
      void (async () => {
        if (!(await confirm(t("explorer.workspaceRemoveConfirm")))) return;
        close();
        await removeWorkspace(workspace.id);
      })();
    },
    [close, confirm, removeWorkspace, t],
  );

  const toggle = useCallback(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(
        Math.max(0, recent.findIndex((workspace) => workspace.id === activeWorkspaceId)),
      );
      setPlacement(INITIAL_PLACEMENT);
      setOpen(true);
    } else {
      setOpen(false);
    }
  }, [open, recent, activeWorkspaceId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (popRef.current?.contains(target) || chipRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onBlur = () => setOpen(false);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        if (!filtered.length) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((index) => {
          const next = Math.min(index, filtered.length - 1) + delta;
          if (next < 0) return filtered.length - 1;
          if (next >= filtered.length) return 0;
          return next;
        });
        return;
      }
      if (event.key === "Enter" && activeIndex >= 0) {
        // A focused action button (remove row, add/reload folder) owns Enter; the
        // list navigation must not swallow it and switch workspaces instead.
        if ((event.target as HTMLElement | null)?.closest("button")) return;
        const workspace = filtered[activeIndex];
        if (!workspace) return;
        event.preventDefault();
        event.stopPropagation();
        choose(workspace);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, filtered, activeIndex, choose, close]);

  const currentUnavailable = current?.available === false;
  const currentDirty = current ? isDirty(current) : false;

  return (
    <>
      <button
        ref={chipRef}
        type="button"
        className={clsx(
          "ws-switcher",
          compact && "ws-switcher--compact",
          open && "is-open",
          !current && "is-empty",
          currentUnavailable && "is-unavailable",
        )}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("workspace.switch")}
        title={current ? current.specPath ?? current.path : t("titlebar.noWorkspace")}
        onClick={toggle}
      >
        <span className="ws-switcher__avatar">
          {current ? initialOf(current) : <LineIcon icon={FolderGit2} size={14} />}
        </span>
        {compact ? null : (
          <span className="ws-switcher__text">
            <span className="ws-switcher__name">
              {current ? current.name : t("workspaceSwitcher.none")}
            </span>
            {currentUnavailable ? (
              <span className="ws-switcher__unavailable" title={t("explorer.unavailable")}>
                <LineIcon icon={CircleAlert} size={10} />
              </span>
            ) : null}
          </span>
        )}
        <LineIcon icon={ChevronDown} size={12} className="ws-switcher__chevron" />
      </button>

      {open
        ? createPortal(
            <div
              ref={popRef}
              className="ws-switcher-pop"
              role="menu"
              aria-label={t("workspaceSwitcher.title")}
              aria-activedescendant={
                activeIndex >= 0 && activeIndex < filtered.length
                  ? "ws-switcher-item-" + activeIndex
                  : undefined
              }
              tabIndex={-1}
              style={{
                left: placement.left,
                top: placement.top,
                visibility: placement.ready ? undefined : "hidden",
              }}
            >
              <div className="ws-switcher-pop__search">
                <LineIcon icon={Search} size={14} />
                <input
                  ref={searchRef}
                  className="ws-switcher-pop__input"
                  role="combobox"
                  aria-expanded={true}
                  aria-controls="ws-switcher-list"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    activeIndex >= 0 && activeIndex < filtered.length
                      ? "ws-switcher-item-" + activeIndex
                      : undefined
                  }
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                  placeholder={t("workspaceSwitcher.search")}
                  aria-label={t("workspaceSwitcher.search")}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
              <div className="ws-switcher-pop__head">
                <span className="ws-switcher-pop__title">{t("workspaceSwitcher.title")}</span>
                <span className="ws-switcher-pop__count">{filtered.length}</span>
              </div>
              <div
                id="ws-switcher-list"
                className="ws-switcher-pop__list"
                role="listbox"
                aria-label={t("workspaceSwitcher.title")}
              >
                {recent.length === 0 ? (
                  <div className="ws-switcher-pop__empty">{t("workspaceSwitcher.none")}</div>
                ) : filtered.length === 0 ? (
                  <div className="ws-switcher-pop__empty">
                    {t("workspaceSwitcher.noMatches")}
                  </div>
                ) : (
                  filtered.map((workspace, index) => {
                    const isCurrent = workspace.id === activeWorkspaceId;
                    const unavailable = workspace.available === false;
                    const dirty = isDirty(workspace);
                    const location = workspace.specPath ?? workspace.path;
                    const where = locationParts(location, workspace.name);
                    return (
                      <div
                        key={workspace.id}
                        id={"ws-switcher-item-" + index}
                        data-workspace-id={workspace.id}
                        role="menuitem"
                        tabIndex={-1}
                        aria-current={isCurrent ? "true" : undefined}
                        className={clsx(
                          "ws-switcher-item",
                          isCurrent && "is-current",
                          index === activeIndex && "is-active",
                          unavailable && "is-unavailable",
                        )}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => choose(workspace)}
                      >
                        <span className="ws-switcher-item__avatar">{initialOf(workspace)}</span>
                        <span className="ws-switcher-item__text">
                          <span className="ws-switcher-item__name" title={workspace.name}>
                            <span className="ws-switcher-item__name-text">{workspace.name}</span>
                            {dirty ? (
                              <span
                                className="ws-switcher-item__dirty"
                                title={t("workspaceSwitcher.dirty")}
                              />
                            ) : null}
                          </span>
                          <span
                            className="ws-switcher-item__path"
                            title={compactHomePath(location)}
                          >
                            {where.head ? (
                              <span className="ws-switcher-item__path-head">{where.head}</span>
                            ) : null}
                            <span className="ws-switcher-item__path-tail">{where.tail}</span>
                          </span>
                        </span>
                        <span className="ws-switcher-item__meta">
                          {unavailable ? (
                            <span
                              className="ws-switcher-item__unavailable"
                              title={t("explorer.unavailable")}
                            >
                              <LineIcon icon={CircleAlert} size={10} />
                              {t("explorer.unavailableShort")}
                            </span>
                          ) : workspace.kind === "workspace" ? (
                            <span
                              className="ws-switcher-item__folders"
                              data-root-count={rootsOf(workspace).length}
                            >
                              <LineIcon icon={FolderTree} size={10} />
                              {t("workspace.foldersCount", { count: rootsOf(workspace).length })}
                            </span>
                          ) : workspace.isGit && workspace.gitBranch ? (
                            <span className="ws-switcher-item__branch" title={t("explorer.branch")}>
                              <LineIcon icon={GitBranch} size={10} />
                              <span className="ws-switcher-item__branch-name">
                                {workspace.gitBranch}
                              </span>
                            </span>
                          ) : null}
                        </span>
                        <button
                          type="button"
                          className="ws-switcher-item__remove"
                          aria-label={t("workspaceSwitcher.remove")}
                          title={t("workspaceSwitcher.remove")}
                          onMouseDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            requestRemove(workspace);
                          }}
                        >
                          <LineIcon icon={Trash2} size={12} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
              {current?.kind === "workspace" ? (
                <>
                  <div className="ws-switcher-pop__sep" />
                  <div
                    className="ws-switcher-pop__actions"
                    role="group"
                    aria-label={t("workspace.manage")}
                  >
                    <button
                      type="button"
                      className="ws-switcher-action"
                      data-action="add-root"
                      title={t("workspace.addRootHint")}
                      onClick={addFolderToCurrent}
                    >
                      <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />
                      <span className="ws-switcher-action__label">
                        {t("workspace.addRoot")}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="ws-switcher-action"
                      data-action="reload-spec"
                      title={t("workspace.reloadSpecHint")}
                      disabled={!current.specPath}
                      onClick={reloadCurrentSpec}
                    >
                      <LineIcon icon={ACTION_ICON.refresh} size={14} />
                      <span className="ws-switcher-action__label">
                        {t("workspace.reloadSpec")}
                      </span>
                    </button>
                  </div>
                </>
              ) : null}
              <div className="ws-switcher-pop__sep" />
              <button
                type="button"
                role="menuitem"
                className="ws-switcher-add"
                onClick={openFolder}
              >
                <LineIcon icon={ACTION_ICON.chooseFolder} size={14} />
                <span className="ws-switcher-add__label">{t("workspaceSwitcher.add")}</span>
              </button>
              <div className="ws-switcher-pop__hint">
                <span className="ws-switcher-pop__hint-item">
                  <Kbd keys="up" />
                  <Kbd keys="down" />
                  {t("workspaceSwitcher.navHint")}
                </span>
                <span className="ws-switcher-pop__hint-item">
                  <Kbd keys="enter" />
                  {t("workspaceSwitcher.openHint")}
                </span>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
