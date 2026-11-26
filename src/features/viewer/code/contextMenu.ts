import {
  GitCommitHorizontal,
  Hash,
  History,
  UserRoundPen,
  Plug,
  Search,
  TextSearch,
  TextSelect,
} from "lucide-react";
import type { MenuEntry } from "@/ui/Menu";
import type { TKey } from "@/i18n";
import { shortcut } from "@/lib/platform";
import { ACTION_ICON } from "@/ui/actionIcons";
import type { BlameMenuActions } from "./blame/menu";

type TFn = (key: TKey, params?: Record<string, string | number>) => string;

export interface ViewerMenuActions {
  /** True when the current surface accepts text input (code editor / Markdown edit). */
  canEdit: boolean;
  selectionText: string;
  copy: () => void;
  cut?: () => void;
  paste?: () => void;
  selectAll: () => void;
  copyPath: () => void;
  copyRelativePath: () => void;
  reveal: () => void;
  openExternal: () => void;
  /** Code viewer find panel / Markdown CodeMirror search panel. */
  find?: () => void;
  /** Code viewer go-to-line (not offered for Markdown). */
  goToLine?: () => void;
  /**
   * Workspace search for the identifier under the pointer. Offered only when
   * there is one and the workspace has folders to search.
   */
  findReferences?: () => void;
  /** Go to Implementation (Go); offered when the provider supports it. */
  goToImplementation?: () => void;
  /** Git blame toggle and line actions (code viewer, plain Markdown editor). */
  blame?: BlameMenuActions;
}

/**
 * Lume's replacement for the macOS WebView context menu inside code and
 * Markdown surfaces. Everything is localized and routed through real actions;
 * the native menu (Look Up / Translate / spelling…) never appears.
 */
export function viewerMenuItems(t: TFn, actions: ViewerMenuActions): MenuEntry[] {
  const hasSelection = actions.selectionText.trim().length > 0;
  const items: MenuEntry[] = [
    {
      id: "copy",
      label: t("viewer.copy"),
      icon: ACTION_ICON.copy,
      shortcut: shortcut("mod+c"),
      disabled: !hasSelection,
      onSelect: actions.copy,
    },
  ];
  if (actions.canEdit) {
    items.push({
      id: "cut",
      label: t("viewer.cut"),
      icon: ACTION_ICON.cut,
      shortcut: shortcut("mod+x"),
      disabled: !hasSelection,
      onSelect: () => actions.cut?.(),
    });
    items.push({
      id: "paste",
      label: t("viewer.paste"),
      icon: ACTION_ICON.paste,
      shortcut: shortcut("mod+v"),
      onSelect: () => actions.paste?.(),
    });
  }
  items.push({
    id: "select-all",
    label: t("viewer.selectAll"),
    icon: TextSelect,
    shortcut: shortcut("mod+a"),
    onSelect: actions.selectAll,
  });
  if (actions.find || actions.goToLine || actions.findReferences || actions.goToImplementation) {
    items.push({ id: "sep-search", separator: true });
    if (actions.goToImplementation) {
      items.push({
        id: "go-to-implementation",
        label: t("code.goToImplementation"),
        icon: Plug,
        shortcut: shortcut("mod+alt+b"),
        onSelect: () => actions.goToImplementation?.(),
      });
    }
    if (actions.findReferences) {
      items.push({
        id: "find-references",
        label: t("viewer.findReferences"),
        icon: TextSearch,
        shortcut: shortcut("shift+f12"),
        onSelect: () => actions.findReferences?.(),
      });
    }
    if (actions.find) {
      items.push({
        id: "find",
        label: t("viewer.find"),
        icon: Search,
        shortcut: shortcut("mod+f"),
        onSelect: () => actions.find?.(),
      });
    }
    if (actions.goToLine) {
      items.push({
        id: "go-to-line",
        label: t("viewer.goToLine"),
        icon: Hash,
        shortcut: shortcut("mod+g"),
        onSelect: () => actions.goToLine?.(),
      });
    }
  }
  const blame = actions.blame;
  if (blame && (blame.toggle || blame.openCommit || blame.showBefore)) {
    items.push({ id: "sep-blame", separator: true });
    if (blame.toggle) {
      items.push({
        id: "toggle-blame",
        label: t(blame.open ? "blame.hide" : "blame.show"),
        icon: UserRoundPen,
        shortcut: shortcut("mod+alt+a"),
        onSelect: () => blame.toggle?.(),
      });
    }
    if (blame.openCommit) {
      items.push({
        id: "blame-open-commit",
        label: t("blame.openLineCommit"),
        icon: GitCommitHorizontal,
        onSelect: () => blame.openCommit?.(),
      });
    }
    if (blame.showBefore) {
      items.push({
        id: "blame-show-before",
        label: t("blame.lineBefore"),
        icon: History,
        onSelect: () => blame.showBefore?.(),
      });
    }
  }
  items.push(
    { id: "sep-path", separator: true },
    {
      id: "copy-path",
      label: t("viewer.copyPath"),
      icon: ACTION_ICON.copyPath,
      onSelect: actions.copyPath,
    },
    {
      id: "copy-relative",
      label: t("viewer.copyRelativePath"),
      icon: ACTION_ICON.copyRelativePath,
      onSelect: actions.copyRelativePath,
    },
    { id: "sep-file", separator: true },
    {
      id: "reveal",
      label: t("viewer.reveal"),
      icon: ACTION_ICON.reveal,
      onSelect: actions.reveal,
    },
    {
      id: "open-external",
      label: t("viewer.openExternal"),
      icon: ACTION_ICON.openExternal,
      onSelect: actions.openExternal,
    },
  );
  return items;
}

/** Reads the system clipboard for Paste; rejects when the WebView blocks it. */
export async function readClipboard(): Promise<string> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    return navigator.clipboard.readText();
  }
  throw new Error("clipboard unavailable");
}
