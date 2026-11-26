import { Fragment, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Eye, Pilcrow, Plus, Type } from "lucide-react";
import type { EditorView } from "@codemirror/view";
import { useT } from "@/i18n";
import { shortcut } from "@/lib/platform";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { Segmented } from "@/ui/Segmented";
import { tableAt } from "../live/table";
import { insertCodeBlock, insertTable, setHeading } from "./commands";
import { onEditorUpdate } from "./editing";
import { formatState } from "./formatState";
import { HEADING_ICONS, levelForWidth, run, tipFor, toolbarActions, type ToolbarAction } from "./actions";
import { mathMenu, tableMenu } from "./menus";
import { ToolbarPopover } from "./ToolbarPopover";
import { TableGridPicker } from "./TableGridPicker";
import { CodeLanguagePicker } from "./CodeLanguagePicker";
import "./toolbar.css";

export type MarkdownEditStyle = "live" | "plain";

export interface MarkdownInsertToolbarProps {
  view: EditorView | null;
  /** Force the collapsed layout; otherwise the toolbar measures its own width. */
  narrow?: boolean;
  /** Image picker (md-images); the Image item is shown only when given. */
  onInsertImage?: () => void;
  editStyle?: MarkdownEditStyle;
  onEditStyleChange?: (style: MarkdownEditStyle) => void;
  className?: string;
}

type Open = { kind: "heading" | "math" | "table" | "insert" | "grid" | "lang"; anchor: HTMLElement; pointer: boolean } | null;

/** Formatting and insert toolbar above the Markdown editor (Edit and Split modes). */
export function MarkdownInsertToolbar({ view, narrow = false, onInsertImage, editStyle, onEditStyleChange, className }: MarkdownInsertToolbarProps) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [width, setWidth] = useState(800);
  const [open, setOpen] = useState<Open>(null);

  useEffect(() => (view ? onEditorUpdate(view, refresh) : undefined), [view]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Menus and pickers own the arrow keys, so focus leaves the editor while
  // one is open. Closing without a choice gives it back to the editor when a
  // pointer opened it; keyboard users stay on the button.
  const close = useCallback(() => {
    setOpen((current) => {
      if (current?.pointer && current.anchor === document.activeElement) requestAnimationFrame(() => view?.focus());
      return null;
    });
  }, [view]);
  const openAt = (kind: NonNullable<Open>["kind"], anchor: HTMLElement, pointer: boolean) => {
    anchor.focus({ preventScroll: true });
    setOpen({ kind, anchor, pointer });
  };
  const state = view?.state ?? null;
  const fmt = state ? formatState(state) : null;
  const table = state && fmt && fmt.codeBlock === null ? tableAt(state) : null;
  const disabled = !view || !fmt || fmt.readOnly;
  const level = levelForWidth(width, narrow);
  const actions = fmt ? toolbarActions(t, fmt, Boolean(table), Boolean(onInsertImage)) : [];
  const shown = actions.filter((a) => a.priority <= level);
  const hidden = actions.filter((a) => a.priority > level);

  const activate = (action: ToolbarAction, anchor: HTMLElement, pointer: boolean) => {
    if (action.kind === "command" && action.command) return run(view, action.command);
    if (action.kind === "image") return onInsertImage?.();
    if (action.kind === "codeBlock") return openAt("lang", anchor, pointer);
    if (action.kind === "table") return openAt(table ? "table" : "grid", anchor, pointer);
    openAt(action.kind as "heading" | "math", anchor, pointer);
  };

  const menuItems = (): MenuEntry[] => {
    if (!open || !fmt) return [];
    if (open.kind === "heading") {
      return [0, 1, 2, 3, 4, 5, 6].map((n) => ({
        id: "h" + n,
        label: n ? t("mdToolbar.headingN", { n }) : t("mdToolbar.paragraph"),
        icon: n ? HEADING_ICONS[n] : Pilcrow,
        shortcut: fmt.heading === n ? "✓" : n ? "#".repeat(n) : "",
        onSelect: () => run(view, setHeading(n)),
      }));
    }
    if (open.kind === "math") return mathMenu(t, view);
    if (open.kind === "table") return tableMenu(t, view, table);
    if (open.kind === "insert") {
      return hidden.map((a) => ({
        id: a.id,
        label: a.label,
        icon: a.icon,
        shortcut: a.keys ? shortcut(a.keys) : undefined,
        // Menu closes after onSelect; open the follow-up surface on the next frame.
        onSelect: () => {
          const { anchor, pointer } = open;
          requestAnimationFrame(() => activate(a, anchor, pointer));
        },
      }));
    }
    return [];
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>(".md-tb__item:not(:disabled)") ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (i + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  const button = (a: ToolbarAction) => (
    <Fragment key={a.id}>
      {a.group ? <span className="md-tb__sep" aria-hidden="true" /> : null}
      <IconButton
        icon={a.icon}
        size="sm"
        label={a.label}
        tip={tipFor(a)}
        className="md-tb__item"
        data-md-action={a.id}
        active={a.active}
        aria-pressed={a.kind === "command" ? Boolean(a.active) : undefined}
        aria-haspopup={a.kind === "heading" || a.kind === "math" || a.kind === "table" || a.kind === "codeBlock" ? true : undefined}
        aria-expanded={open?.anchor.dataset.mdAction === a.id ? true : undefined}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => activate(a, event.currentTarget, event.detail > 0)}
      />
    </Fragment>
  );

  const menu = menuItems();
  return (
    <div
      ref={rootRef}
      className={clsx("md-tb", "md-tb--level-" + level, className)}
      role="toolbar"
      aria-label={t("mdToolbar.label")}
      onKeyDown={onKeyDown}
    >
      <div className="md-tb__actions">
        {shown.map(button)}
        {hidden.length ? (
          <>
            <span className="md-tb__sep" aria-hidden="true" />
            <IconButton
              icon={Plus}
              size="sm"
              label={t("mdToolbar.insert")}
              className="md-tb__item"
              data-md-action="insert"
              aria-haspopup
              disabled={disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => openAt("insert", event.currentTarget, event.detail > 0)}
            />
          </>
        ) : null}
      </div>
      {editStyle && onEditStyleChange ? (
        <Segmented
          size="sm"
          className={clsx("md-tb__style", level < 3 && "is-compact")}
          value={editStyle}
          onChange={onEditStyleChange}
          options={[
            { value: "live", icon: Eye, label: <span className="md-tb__style-label">{t("settings.markdownEditStyle.live")}</span> },
            { value: "plain", icon: Type, label: <span className="md-tb__style-label">{t("settings.markdownEditStyle.plain")}</span> },
          ]}
        />
      ) : null}
      {open && menu.length ? (
        <Menu
          x={open.anchor.getBoundingClientRect().left}
          y={open.anchor.getBoundingClientRect().bottom + 4}
          items={menu}
          onClose={close}
          minWidth={188}
          className="md-tb-menu"
        />
      ) : null}
      {open?.kind === "grid" ? (
        <ToolbarPopover anchor={open.anchor} onClose={close} label={t("mdToolbar.tableGrid")}>
          <TableGridPicker onPick={(rows, cols) => (setOpen(null), run(view, insertTable(rows, cols)))} />
        </ToolbarPopover>
      ) : null}
      {open?.kind === "lang" ? (
        <ToolbarPopover anchor={open.anchor} onClose={close} label={t("mdToolbar.codeBlockLang")}>
          <CodeLanguagePicker current={fmt?.codeBlock ?? null} onPick={(tag) => (setOpen(null), run(view, insertCodeBlock(tag)))} />
        </ToolbarPopover>
      ) : null}
    </div>
  );
}
