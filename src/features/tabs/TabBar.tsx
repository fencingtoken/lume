import { useEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  Ellipsis,
  FileCode2,
  FileDiff,
  FileText,
  GitCommitHorizontal,
  GitCompareArrows,
  Image as ImageIcon,
  Pin,
  X,
} from "lucide-react";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { copyText, revealPath } from "@/lib/ipc";
import { extName } from "@/lib/path";
import type { Tab } from "@/types";
import { shortcut } from "@/lib/platform";

function iconForTab(tab: Tab): LucideIcon {
  if (tab.target.kind === "git-diff") return GitCompareArrows;
  if (tab.target.kind === "commit") return GitCommitHorizontal;
  const ext = extName(tab.target.path);
  if (ext === "md" || ext === "markdown" || ext === "mdx") return FileText;
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico"].includes(ext)) return ImageIcon;
  if (ext === "patch" || ext === "diff") return FileDiff;
  return FileCode2;
}

export function TabBar() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const activeWorkspaceId = useAppStore((state) => state.activeWorkspaceId);
  const activateTab = useAppStore((state) => state.activateTab);
  const closeTab = useAppStore((state) => state.closeTab);
  const pinTab = useAppStore((state) => state.pinTab);
  const reorderTab = useAppStore((state) => state.reorderTab);
  const closeAllTabs = useAppStore((state) => state.closeAllTabs);
  const closeOtherTabs = useAppStore((state) => state.closeOtherTabs);

  const [menu, setMenu] = useState<{ x: number; y: number; tab: Tab } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const visibleTabs = tabs.filter((tab) => tab.workspaceId === activeWorkspaceId);

  useEffect(() => {
    if (!activeTabId) return;
    const element = trackRef.current?.querySelector<HTMLElement>('[data-tab-id="' + activeTabId + '"]');
    element?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeTabId]);

  const tabMenuItems = (tab: Tab): MenuEntry[] => [
    {
      id: "close",
      label: t("tabs.close"),
      icon: X,
      shortcut: shortcut("mod+w"),
      onSelect: () => closeTab(tab.id),
    },
    {
      id: "close-others",
      label: t("tabs.closeOthers"),
      onSelect: () => closeOtherTabs(tab.id),
    },
    {
      id: "close-all",
      label: t("tabs.closeAll"),
      onSelect: () => closeAllTabs(),
    },
    { id: "sep-1", separator: true },
    {
      id: "pin",
      label: tab.pinned ? t("tabs.unpin") : t("tabs.pin"),
      icon: Pin,
      onSelect: () => pinTab(tab.id),
    },
    { id: "sep-2", separator: true },
    {
      id: "copy-path",
      label: t("tabs.copyPath"),
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void copyText(tab.target.path);
      },
    },
    {
      id: "copy-rel",
      label: t("tabs.copyRelativePath"),
      disabled: tab.target.kind === "commit",
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void copyText(tab.target.relPath);
      },
    },
    {
      id: "reveal",
      label: t("tabs.reveal"),
      disabled: tab.target.kind === "commit",
      onSelect: () => {
        if (tab.target.kind === "commit") return;
        void revealPath(tab.target.path);
      },
    },
  ];

  return (
    <div className="tabbar">
      <div className="tabbar__track" ref={trackRef} role="tablist">
        {visibleTabs.map((tab, index) => {
          const Icon = iconForTab(tab);
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              draggable
              className={
                "tabbar__tab" +
                (active ? " is-active" : "") +
                (tab.preview ? " is-preview" : "") +
                (tab.pinned ? " is-pinned" : "")
              }
              onMouseDown={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  closeTab(tab.id);
                  return;
                }
                if (event.button !== 0) return;
                activateTab(tab.id);
              }}
              onDoubleClick={() => pinTab(tab.id)}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY, tab });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  activateTab(tab.id);
                }
              }}
              onDragStart={(event) => {
                setDraggingId(tab.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", tab.id);
              }}
              onDragEnd={() => setDraggingId(null)}
              onDragOver={(event) => {
                if (draggingId && draggingId !== tab.id) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (draggingId && draggingId !== tab.id) reorderTab(draggingId, index);
                setDraggingId(null);
              }}
            >
              {tab.pinned ? <Pin size={11} className="tabbar__pin" /> : null}
              <Icon size={13.5} className="tabbar__icon" />
              <span className="tabbar__label">{tab.title}</span>
              {tab.target.kind === "git-diff" ? <span className="tabbar__diff-dot" /> : null}
              <button
                type="button"
                className="tabbar__close"
                aria-label={t("tabs.close")}
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(tab.id);
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        {visibleTabs.length === 0 ? <div className="tabbar__placeholder" /> : null}
      </div>
      <div className="tabbar__actions">
        <IconButton
          icon={Ellipsis}
          label={t("common.more")}
          size="sm"
          onClick={(event) => {
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            setMoreMenu({ x: rect.right - 190, y: rect.bottom + 4 });
          }}
          disabled={visibleTabs.length === 0}
        />
      </div>
      {menu ? (
        <Menu x={menu.x} y={menu.y} items={tabMenuItems(menu.tab)} onClose={() => setMenu(null)} />
      ) : null}
      {moreMenu ? (
        <Menu
          x={moreMenu.x}
          y={moreMenu.y}
          items={[
            { id: "close-all", label: t("tabs.closeAll"), icon: X, onSelect: () => closeAllTabs() },
            {
              id: "close-others",
              label: t("tabs.closeOthers"),
              disabled: !activeTabId,
              onSelect: () => activeTabId && closeOtherTabs(activeTabId),
            },
          ]}
          onClose={() => setMoreMenu(null)}
        />
      ) : null}
    </div>
  );
}
