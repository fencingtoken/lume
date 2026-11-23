import type { Env, MarkdownIt, Token } from "markdown-it";
import { translate, type TKey } from "@/i18n";
import type { Language } from "@/types";
import { svgIcon, type IconName } from "./icons";

/**
 * GitHub alerts: `> [!NOTE]` … `> [!CAUTION]`.
 *
 * Implemented as a core rule so it runs after block + inline parsing and can
 * wrap the blockquote content in our own chrome. Each kind gets its own icon
 * and token-driven colour.
 */

const ALERT_PATTERN = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;

const ICONS: Record<string, IconName> = {
  note: "info",
  tip: "bulb",
  important: "alertCircle",
  warning: "alertTriangle",
  caution: "alertOctagon",
};

function languageOf(env: Env | undefined): Language {
  return env && env.lang === "en" ? "en" : "zh";
}

function findBlockquoteClose(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].type === "blockquote_open") depth += 1;
    else if (tokens[index].type === "blockquote_close") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function stripMarkerFromInline(inline: Token): string {
  const children = inline.children;
  if (!children || children.length === 0) {
    inline.content = inline.content.replace(ALERT_PATTERN, "");
    return inline.content.trim();
  }
  const firstTextIndex = children.findIndex((child) => child.type === "text");
  if (firstTextIndex >= 0) {
    const child = children[firstTextIndex];
    child.content = child.content.replace(ALERT_PATTERN, "");
    if (!child.content.trim()) children.splice(firstTextIndex, 1);
  }
  return children.map((child) => child.content ?? "").join("").trim();
}

export function githubAlerts(md: MarkdownIt): void {
  md.core.ruler.after("block", "lume_github_alerts", (state) => {
    const tokens = state.tokens;
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index].type !== "blockquote_open") continue;
      let closeIndex = findBlockquoteClose(tokens, index);
      if (closeIndex < 0) continue;

      const paragraphOpen = tokens[index + 1];
      const inline = tokens[index + 2];
      if (!paragraphOpen || paragraphOpen.type !== "paragraph_open") continue;
      if (!inline || inline.type !== "inline") continue;

      const match = ALERT_PATTERN.exec(inline.content);
      if (!match) continue;

      const kind = match[1].toLowerCase();
      const language = languageOf(state.env);
      const label = translate(language, ("markdown.alerts." + kind) as TKey);
      const icon = ICONS[kind] ?? "info";

      const openToken = tokens[index];
      openToken.tag = "div";
      openToken.attrJoin("class", "md-alert md-alert--" + kind);
      openToken.attrSet("data-alert", kind);

      const remaining = stripMarkerFromInline(inline);
      if (!remaining) {
        tokens.splice(index + 1, 3);
        closeIndex -= 3;
      }

      const titleToken = new state.Token("html_block", "", 0);
      titleToken.block = true;
      titleToken.content =
        '<div class="md-alert__title">' +
        svgIcon(icon, 14, "md-alert__icon") +
        "<span>" +
        md.utils.escapeHtml(label) +
        "</span></div>" +
        '<div class="md-alert__body">';
      tokens.splice(index + 1, 0, titleToken);
      closeIndex += 1;

      const closeToken = new state.Token("html_block", "", 0);
      closeToken.block = true;
      closeToken.content = "</div>";
      tokens.splice(closeIndex, 0, closeToken);

      const blockquoteClose = tokens[closeIndex + 1];
      if (blockquoteClose && blockquoteClose.type === "blockquote_close") {
        blockquoteClose.tag = "div";
      }
    }
  });
}
