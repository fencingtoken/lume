import type { GitBlameCommit, Language } from "@/types";
import { formatBlameTime } from "./model";
import type { BlameLabels } from "./state";

/** Lines of the commit message shown in the card. */
const MESSAGE_LINES = 6;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** First lines of a message without trailing blank lines. */
export function messagePreview(message: string, summary: string, lines = MESSAGE_LINES): string {
  const source = (message || summary || "").replace(/\r\n?/g, "\n").split("\n");
  while (source.length > 0 && source[source.length - 1].trim() === "") source.pop();
  const shown = source.slice(0, lines);
  return shown.join("\n") + (source.length > lines ? "\n…" : "");
}

export interface BlameCardActions {
  openCommit: () => void;
  showBefore: (() => void) | null;
}

/**
 * Commit card of a blame block, styled like the symbol hover card
 * (code-hover classes). Built with textContent only: commit messages and
 * author names are untrusted text.
 */
export function renderCommitCard(
  commit: GitBlameCommit,
  labels: BlameLabels,
  language: Language,
  actions: BlameCardActions,
): HTMLElement {
  const root = element("div", "code-hover blame-card");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", commit.shortOid + " " + commit.author);
  const head = element("div", "blame-card__head");
  head.append(
    element("span", "blame-card__hash", commit.shortOid),
    element("span", "blame-card__author", commit.author),
    element("span", "blame-card__time", formatBlameTime(commit.time * 1000, language)),
  );
  root.append(head);
  root.append(element("pre", "code-hover__signature blame-card__message", messagePreview(commit.message, commit.summary)));
  const footer = element("div", "code-hover__footer blame-card__actions");
  const button = (label: string, run: () => void, name: string) => {
    const node = element("button", "blame-card__action", label);
    node.type = "button";
    node.dataset.blameAction = name;
    node.addEventListener("mousedown", (event) => event.preventDefault());
    node.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    });
    return node;
  };
  footer.append(button(labels.openCommit, actions.openCommit, "open-commit"));
  if (actions.showBefore) footer.append(button(labels.showBefore, actions.showBefore, "show-before"));
  root.append(footer);
  return root;
}

/** Card of an uncommitted or unsaved block: one quiet line, no actions. */
export function renderStateCard(text: string): HTMLElement {
  const root = element("div", "code-hover blame-card blame-card--state");
  root.append(element("div", "blame-card__state", text));
  return root;
}
