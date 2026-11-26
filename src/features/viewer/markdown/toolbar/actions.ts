import {
  Bold, Code, Heading, Heading1, Heading2, Heading3, Heading4, Heading5, Heading6, ImagePlus, Italic,
  Link, List, ListOrdered, ListTodo, Minus, Sigma, SquareCode, Strikethrough, Table, TableProperties,
  TextQuote, Workflow, type LucideIcon,
} from "lucide-react";
import type { EditorView } from "@codemirror/view";
import type { TFn } from "@/i18n";
import { shortcut } from "@/lib/platform";
import {
  insertHorizontalRule, insertMermaid, toggleBold, toggleBulletList, toggleInlineCode, toggleItalic,
  toggleLink, toggleOrderedList, toggleQuote, toggleStrike, toggleTaskList, type MdCommand,
} from "./commands";
import type { FormatState } from "./formatState";

/** What a toolbar item does when pressed. */
export type ActionKind = "command" | "heading" | "codeBlock" | "table" | "math" | "image";

export interface ToolbarAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Shortcut spec for lib/platform shortcut(), shown in the tooltip and Insert menu. */
  keys?: string;
  kind: ActionKind;
  command?: MdCommand;
  active?: boolean;
  /** 1 always shown, 2 hidden in narrow panes, 3 shown only in wide ones; hidden items move to Insert. */
  priority: 1 | 2 | 3;
  /** Starts a new visual group (separator before it). */
  group?: boolean;
}

export const HEADING_ICONS: LucideIcon[] = [Heading, Heading1, Heading2, Heading3, Heading4, Heading5, Heading6];

export function toolbarActions(t: TFn, f: FormatState, inTable: boolean, hasImage: boolean): ToolbarAction[] {
  const list: ToolbarAction[] = [
    { id: "heading", label: t("mdToolbar.heading"), icon: HEADING_ICONS[f.heading] ?? Heading, kind: "heading", active: f.heading > 0, priority: 1 },
    { id: "bold", label: t("mdToolbar.bold"), icon: Bold, keys: "mod+b", kind: "command", command: toggleBold, active: f.bold, priority: 1, group: true },
    { id: "italic", label: t("mdToolbar.italic"), icon: Italic, keys: "mod+i", kind: "command", command: toggleItalic, active: f.italic, priority: 1 },
    { id: "strike", label: t("mdToolbar.strike"), icon: Strikethrough, keys: "mod+shift+x", kind: "command", command: toggleStrike, active: f.strike, priority: 3 },
    { id: "code", label: t("mdToolbar.code"), icon: Code, keys: "mod+e", kind: "command", command: toggleInlineCode, active: f.code, priority: 2 },
    { id: "link", label: t("mdToolbar.link"), icon: Link, keys: "mod+k", kind: "command", command: toggleLink, active: f.link, priority: 1 },
    { id: "bulletList", label: t("mdToolbar.bulletList"), icon: List, kind: "command", command: toggleBulletList, active: f.list === "bullet", priority: 2, group: true },
    { id: "orderedList", label: t("mdToolbar.orderedList"), icon: ListOrdered, kind: "command", command: toggleOrderedList, active: f.list === "ordered", priority: 2 },
    { id: "taskList", label: t("mdToolbar.taskList"), icon: ListTodo, kind: "command", command: toggleTaskList, active: f.list === "task", priority: 2 },
    { id: "quote", label: t("mdToolbar.quote"), icon: TextQuote, kind: "command", command: toggleQuote, active: f.quote, priority: 3 },
    { id: "codeBlock", label: t("mdToolbar.codeBlock"), icon: SquareCode, kind: "codeBlock", active: f.codeBlock !== null, priority: 2, group: true },
    { id: "table", label: inTable ? t("mdToolbar.tableActions") : t("mdToolbar.table"), icon: inTable ? TableProperties : Table, kind: "table", active: inTable, priority: 2 },
    { id: "hr", label: t("mdToolbar.hr"), icon: Minus, kind: "command", command: insertHorizontalRule, priority: 3 },
    { id: "mermaid", label: t("mdToolbar.mermaid"), icon: Workflow, kind: "command", command: insertMermaid, priority: 3 },
    { id: "math", label: t("mdToolbar.math"), icon: Sigma, kind: "math", priority: 3 },
  ];
  if (hasImage) list.push({ id: "image", label: t("mdToolbar.image"), icon: ImagePlus, kind: "image", priority: 3 });
  return list;
}

/** Tooltip text: label plus its shortcut, like "Bold (⌘B)". */
export function tipFor(action: ToolbarAction): string {
  return action.keys ? action.label + " (" + shortcut(action.keys) + ")" : action.label;
}

/** Collapse level for a toolbar width: 3 shows everything, 1 only the essentials. */
export function levelForWidth(width: number, narrow: boolean): 1 | 2 | 3 {
  if (narrow || width < 400) return 1;
  if (width < 620) return 2;
  return 3;
}

export function run(view: EditorView | null, command: MdCommand): void {
  if (!view) return;
  command(view);
  view.focus();
}
