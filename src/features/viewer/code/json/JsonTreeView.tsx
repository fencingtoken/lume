import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Link2, Search } from "lucide-react";
import clsx from "clsx";
import { useT, type TKey } from "@/i18n";
import { copyText } from "@/lib/ipc";
import { IconButton } from "@/ui/IconButton";
import { TextField } from "@/ui/TextField";
import type { JsonFlavor } from "./jsonFlavor";
import { jsonTextForValue } from "./jsonUtils";
import { watchJsonHeadClearance } from "../toolbarClearance";
import {
  collectExpandableIds,
  defaultExpandedIds,
  flattenJsonTree,
  MAX_VISIBLE_ROWS,
  type JsonNodeType,
  type JsonTreeModel,
  type JsonTreeRow,
} from "./jsonTree";
import "./json.css";
import { LineIcon } from "@/ui/icon";

const TYPE_LABEL_KEYS: Record<JsonNodeType, TKey> = {
  object: "code.json.typeObject",
  array: "code.json.typeArray",
  string: "code.json.typeString",
  number: "code.json.typeNumber",
  boolean: "code.json.typeBoolean",
  null: "code.json.typeNull",
};

interface JsonTreeProps {
  model: JsonTreeModel;
  flavor: JsonFlavor;
  onNotify: (message: string) => void;
}

/**
 * Read-only, collapsible JSON tree. Search filters keys and primitive values
 * and force-expands the ancestor chain of every match. Rendering is capped at
 * MAX_VISIBLE_ROWS rows with an explicit notice; expanding is always bounded.
 */
export function JsonTree({ model, flavor, onNotify }: JsonTreeProps) {
  const t = useT();
  const [expanded, setExpanded] = useState<Set<string>>(() => defaultExpandedIds(model.root));
  const [query, setQuery] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);

  // Before paint, so the header never shows a frame under the code toolbar.
  useLayoutEffect(() => (headRef.current ? watchJsonHeadClearance(headRef.current) : undefined), []);

  useEffect(() => {
    setExpanded(defaultExpandedIds(model.root));
    setQuery("");
  }, [model]);

  const { rows, capped, matchCount, filtering } = useMemo(
    () => flattenJsonTree(model.root, { expanded, query, limit: MAX_VISIBLE_ROWS }),
    [model, expanded, query],
  );

  const toggle = useCallback((id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    setExpanded(collectExpandableIds(model.root));
  }, [model]);

  const collapseAll = useCallback(() => {
    setExpanded(new Set());
  }, []);

  const copy = useCallback(
    async (text: string, message: string) => {
      const ok = await copyText(text);
      onNotify(ok ? message : t("common.copyFailed"));
    },
    [onNotify, t],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (!target.classList.contains("code-json-node")) return;
      const body = bodyRef.current;
      if (!body) return;
      const elements = Array.from(body.querySelectorAll<HTMLElement>(".code-json-node"));
      const index = elements.indexOf(target);
      if (index < 0) return;
      const row = rows[index];
      if (!row) return;
      const focusAt = (nextIndex: number) => {
        const element = elements[nextIndex];
        if (element) element.focus();
      };
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusAt(Math.min(elements.length - 1, index + 1));
          break;
        case "ArrowUp":
          event.preventDefault();
          focusAt(Math.max(0, index - 1));
          break;
        case "Home":
          event.preventDefault();
          focusAt(0);
          break;
        case "End":
          event.preventDefault();
          focusAt(elements.length - 1);
          break;
        case "ArrowRight":
          event.preventDefault();
          if (row.expandable && !row.expanded) toggle(row.node.id);
          else if (row.expandable) focusAt(index + 1);
          break;
        case "ArrowLeft": {
          event.preventDefault();
          if (row.expandable && row.expanded) {
            toggle(row.node.id);
            break;
          }
          let parentIndex = index - 1;
          while (parentIndex >= 0 && rows[parentIndex].depth >= row.depth) parentIndex -= 1;
          if (parentIndex >= 0) focusAt(parentIndex);
          break;
        }
        case "Enter":
        case " ":
          if (row.expandable) {
            event.preventDefault();
            toggle(row.node.id);
          }
          break;
        default:
          break;
      }
    },
    [rows, toggle],
  );

  const renderRow = (row: JsonTreeRow, index: number) => {
    const node = row.node;
    const typeLabel = t(TYPE_LABEL_KEYS[node.type]);
    return (
      <div
        key={node.id}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={row.expandable ? row.expanded : undefined}
        data-path={node.path}
        data-type={node.type}
        tabIndex={index === 0 ? 0 : -1}
        className={clsx(
          "code-json-node",
          row.expandable && "is-branch",
          row.expanded && "is-expanded",
        )}
        style={{ paddingLeft: 10 + row.depth * 14 }}
        onClick={(event) => {
          if (!row.expandable) return;
          if ((event.target as HTMLElement).closest(".code-json-node__actions")) return;
          toggle(node.id);
        }}
      >
        <span
          className={clsx("code-json-node__twist", row.expanded && "is-open")}
          aria-hidden="true"
        >
          {row.expandable ? <LineIcon icon={ChevronRight} size={12} /> : null}
        </span>
        <span className="code-json-node__key">{node.keyLabel}</span>
        <span className={clsx("code-json-node__type", "is-" + node.type)}>{typeLabel}</span>
        {node.primitive !== null ? (
          <span className={clsx("code-json-node__value", "is-" + node.type)}>{node.primitive}</span>
        ) : null}
        {node.children.length > 0 ? (
          <span className="code-json-node__count">
            {t("code.json.childCount", { n: node.childCount })}
          </span>
        ) : null}
        <span className="code-json-node__actions">
          <IconButton
            icon={Link2}
            size="sm"
            iconSize={12}
            portalTip
            label={t("code.json.copyPath")}
            tip={t("code.json.copyPath")}
            onClick={() => void copy(node.path, t("code.json.pathCopied"))}
          />
          <IconButton
            icon={Copy}
            size="sm"
            iconSize={12}
            portalTip
            label={t("code.json.copyValue")}
            tip={t("code.json.copyValue")}
            onClick={() => void copy(jsonTextForValue(node.value), t("code.json.valueCopied"))}
          />
        </span>
      </div>
    );
  };

  return (
    <div className="code-json-tree" data-flavor={flavor}>
      <div className="code-json-tree__head" ref={headRef}>
        <TextField
          inputSize="sm"
          className="code-json-tree__search"
          value={query}
          placeholder={t("code.json.searchPlaceholder")}
          aria-label={t("code.json.searchLabel")}
          icon={<LineIcon icon={Search} size={12} />}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setQuery(event.target.value)}
          trailing={
            query ? (
              rows.length === 0 ? (
                <span className="code-json-tree__hits is-empty">{t("code.json.noMatches")}</span>
              ) : (
                <span className="code-json-tree__hits">
                  {t("code.json.matches", { n: matchCount })}
                </span>
              )
            ) : null
          }
        />
        <div className="code-json-tree__actions">
          <IconButton
            icon={ChevronsUpDown}
            size="sm"
            label={t("code.json.expandAll")}
            tip={t("code.json.expandAll")}
            disabled={!model.root.children.length}
            onClick={expandAll}
          />
          <IconButton
            icon={ChevronsDownUp}
            size="sm"
            label={t("code.json.collapseAll")}
            tip={t("code.json.collapseAll")}
            disabled={expanded.size === 0}
            onClick={collapseAll}
          />
        </div>
        <span className="code-json-tree__total">
          {t("code.json.nodes", { n: model.nodeCount })}
        </span>
      </div>
      <div
        className="code-json-tree__body"
        ref={bodyRef}
        role="tree"
        aria-label={t("code.json.treeAria")}
        aria-busy={false}
        onKeyDown={handleKeyDown}
      >
        {rows.length === 0 ? (
          <div className="code-json-tree__empty" role="status">
            {filtering ? t("code.json.noMatches") : t("code.json.noMatches")}
          </div>
        ) : (
          rows.map(renderRow)
        )}
      </div>
      {capped || model.truncated ? (
        <div className="code-json-tree__cap" role="status">
          {t("code.json.capped", { shown: rows.length, total: model.nodeCount })}
        </div>
      ) : null}
    </div>
  );
}
