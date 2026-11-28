import MarkdownIt, {
  type Env,
  type MarkdownIt as MarkdownItInstance,
  type MarkdownItOptions,
  type Renderer,
  type Token,
} from "markdown-it";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import texmath from "markdown-it-texmath";
import katex from "katex";
import "katex/dist/katex.min.css";
import { translate, type TKey } from "@/i18n";
import type { Language } from "@/types";
import { countWords } from "@/lib/format";
import { fileUrl } from "@/lib/ipc";
import { githubAlerts } from "./alerts";
import { splitHighlightedLines } from "./codeLines";
import { highlightCode, languageLabelFor } from "./highlight";
import { svgIcon } from "./icons";
import { classifyHref, resolveImageSource } from "./paths";
import { fragmentHtml, sanitizeHtmlFragment } from "./sanitize";
import { createSlugger, type Slugger } from "./slug";

/**
 * The markdown pipeline used by the document viewer and by notebook markdown
 * cells: GFM + footnotes + task lists + KaTeX + GitHub alerts + lazy Mermaid.
 */

export interface Heading {
  id: string;
  text: string;
  level: number;
}

export interface RenderStats {
  words: number;
  minutes: number;
}

export interface RenderContext {
  lang: Language;
  /** Absolute path of the markdown file being rendered. */
  basePath: string;
  /** Absolute workspace root, used for repo-root-absolute links. */
  workspacePath: string;
  /** Optional prefix so headings from multiple notebook cells stay unique. */
  idPrefix?: string;
}

export interface RenderResult {
  /**
   * The sanitized document as a template: insert a clone
   * (`dom.cloneNode(true)`), never the fragment itself, since a result can be
   * shown by several viewers and reused from cache.
   */
  readonly dom: DocumentFragment;
  /** Sanitized markup, serialized from `dom` on first read. */
  readonly html: string;
  headings: Heading[];
  stats: RenderStats;
}

interface RenderEnv extends Env {
  lang: Language;
  basePath: string;
  workspacePath: string;
  idPrefix: string;
  headings: Heading[];
  slugger: Slugger;
  docId?: string;
}

const renderers = new Map<Language, MarkdownItInstance>();

function t(lang: Language, key: TKey): string {
  return translate(lang, key);
}

function envOf(env: Env | undefined): RenderEnv {
  return env as RenderEnv;
}

function attrValue(token: Token, name: string): string {
  const value = token.attrGet(name);
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

function attr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sourceLine(token: Token): string {
  const map = token.map;
  return map && map.length > 0 ? String(map[0] + 1) : "";
}

function codeBlockMarkup(
  content: string,
  lang: string,
  language: Language,
  line?: string,
): string {
  const label = languageLabelFor(lang);
  const { html: highlighted, lines } = splitHighlightedLines(highlightCode(content, lang));
  const copyLabel = t(language, "markdown.copyCode");
  const copiedLabel = t(language, "markdown.copied");
  return (
    '<div class="md-code' +
    // Single-line snippets read better without a lone "1".
    (lines > 1 ? " md-code--multiline" : "") +
    '" data-code-block="1" style="--md-code-digits:' +
    String(lines).length +
    '"' +
    (line ? ' data-source-line="' + line + '"' : "") +
    ">" +
    '<div class="md-code__head">' +
    '<span class="md-code__lang">' +
    escapeHtml(label) +
    "</span>" +
    '<button type="button" class="md-copy" data-copy-code aria-label="' +
    attr(copyLabel) +
    '" data-copy-label="' +
    attr(copyLabel) +
    '" data-copied-label="' +
    attr(copiedLabel) +
    '">' +
    svgIcon("copy", 13, "md-copy__icon") +
    svgIcon("check", 13, "md-copy__icon md-copy__icon--check") +
    "</button>" +
    "</div>" +
    '<pre class="md-code__pre"><code class="hljs">' +
    highlighted +
    "</code></pre>" +
    "</div>"
  );
}

function mermaidMarkup(source: string, language: Language, line?: string): string {
  const label = t(language, "markdown.mermaidLoading");
  const alt = t(language, "markdown.diagram");
  const expandLabel = t(language, "markdown.mermaid.expand");
  const copySvgLabel = t(language, "markdown.mermaid.copySvg");
  const sourceLabel = t(language, "markdown.mermaid.source");
  return (
    '<div class="md-mermaid" data-mermaid="1" data-state="pending"' +
    (line ? ' data-source-line="' + line + '"' : "") +
    ">" +
    '<pre class="md-mermaid__src" hidden aria-hidden="true">' +
    escapeHtml(source) +
    "</pre>" +
    '<div class="md-mermaid__body" role="group" aria-label="' +
    attr(alt) +
    '">' +
    '<span class="md-mermaid__pending">' +
    '<span class="md-mermaid__spinner" aria-hidden="true"></span>' +
    "<span>" +
    escapeHtml(label) +
    "</span></span>" +
    "</div>" +
    '<div class="md-mermaid__tools">' +
    '<button type="button" class="md-mermaid__btn" data-mermaid-source aria-label="' +
    attr(sourceLabel) +
    '" title="' +
    attr(sourceLabel) +
    '">' +
    svgIcon("code", 13, "md-mermaid__btn-icon") +
    "</button>" +
    '<button type="button" class="md-mermaid__btn" data-mermaid-copy aria-label="' +
    attr(copySvgLabel) +
    '" title="' +
    attr(copySvgLabel) +
    '">' +
    svgIcon("copy", 13, "md-mermaid__btn-icon") +
    svgIcon("check", 13, "md-mermaid__btn-icon md-mermaid__btn-icon--check") +
    "</button>" +
    '<button type="button" class="md-mermaid__btn" data-mermaid-expand aria-label="' +
    attr(expandLabel) +
    '" title="' +
    attr(expandLabel) +
    '">' +
    svgIcon("maximize", 13, "md-mermaid__btn-icon") +
    "</button>" +
    "</div></div>"
  );
}

function plainHeadingText(token: Token): string {
  const children = token.children ?? [];
  let text = "";
  for (const child of children) {
    switch (child.type) {
      case "text":
      case "code_inline":
        text += child.content;
        break;
      case "softbreak":
      case "hardbreak":
        text += " ";
        break;
      case "image":
        text += child.content || (child.children ?? []).map((item) => item.content).join("");
        break;
      default:
        break;
    }
  }
  return text.replace(/\s+/g, " ").trim();
}

function alignCell(
  tokens: Token[],
  idx: number,
  self: Renderer,
  options: Required<MarkdownItOptions>,
): string {
  const token = tokens[idx];
  const style = attrValue(token, "style");
  const match = /text-align:\s*(left|right|center)/i.exec(style);
  if (match) token.attrSet("class", "md-align-" + match[1].toLowerCase());
  if (token.attrs) token.attrs = token.attrs.filter((attribute) => attribute[0] !== "style");
  return self.renderToken(tokens, idx, options);
}

function createMarkdownIt(language: Language): MarkdownItInstance {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: true,
    breaks: false,
  });

  md.use(footnote);
  md.use(taskLists, { enabled: false, label: true });
  md.use(texmath, {
    engine: katex,
    delimiters: "dollars",
    katexOptions: { throwOnError: false, strict: "ignore", output: "htmlAndMathml" },
  });
  md.use(githubAlerts);

  // -------------------------------------------------------------------------
  // Heading ids + outline data
  // -------------------------------------------------------------------------
  md.core.ruler.after("inline", "lume_headings", (state) => {
    const env = envOf(state.env);
    const tokens = state.tokens;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.type !== "heading_open") continue;
      const inline = tokens[index + 1];
      if (!inline || inline.type !== "inline") continue;
      const level = Number(token.tag.slice(1)) || 1;
      const text = plainHeadingText(inline);
      const slug = env.slugger(text);
      token.attrSet("id", slug);
      token.meta = { slug, level, text };
      env.headings.push({ id: slug, text, level });

      for (let cursor = index + 2; cursor < tokens.length; cursor += 1) {
        const candidate = tokens[cursor];
        if (candidate.type === "heading_close") {
          candidate.meta = { slug, level, text };
          break;
        }
        if (candidate.type === "heading_open") break;
      }
    }
  });

  // Every block carries the 1-based source line where it starts, so search
  // hits can be routed to the rendered block that contains them.
  md.core.ruler.after("lume_headings", "lume_source_lines", (state) => {
    for (const token of state.tokens) {
      if (!token.map) continue;
      if (token.type.endsWith("_open")) {
        token.attrSet("data-source-line", sourceLine(token));
      }
    }
  });

  md.renderer.rules.heading_open = (tokens, idx) => {
    const token = tokens[idx];
    const meta = (token.meta ?? {}) as { slug?: string; level?: number };
    const level = meta.level ?? (Number(token.tag.slice(1)) || 1);
    const slug = meta.slug ?? "";
    const line = sourceLine(token);
    return (
      "<h" +
      level +
      ' id="' +
      attr(slug) +
      '" class="md-h md-h' +
      level +
      '" data-heading="' +
      attr(slug) +
      '"' +
      (line ? ' data-source-line="' + line + '"' : "") +
      ">"
    );
  };

  md.renderer.rules.heading_close = (tokens, idx, _options, env) => {
    const token = tokens[idx];
    const meta = (token.meta ?? {}) as { slug?: string };
    const level = Number(token.tag.slice(1)) || 1;
    const language2 = envOf(env).lang ?? language;
    const label = t(language2, "markdown.copyLink");
    const slug = meta.slug ?? "";
    return (
      '<a class="md-h__anchor" href="#' +
      attr(encodeURIComponent(slug)) +
      '" data-heading-anchor="' +
      attr(slug) +
      '" aria-label="' +
      attr(label) +
      '" data-tip="' +
      attr(label) +
      '">' +
      svgIcon("link", 14, "md-h__anchor-icon") +
      svgIcon("check", 14, "md-h__anchor-icon md-h__anchor-icon--check") +
      "</a></h" +
      level +
      ">\n"
    );
  };

  // -------------------------------------------------------------------------
  // Fenced code + mermaid
  // -------------------------------------------------------------------------
  md.renderer.rules.fence = (tokens, idx, _options, env) => {
    const token = tokens[idx];
    const info = token.info ? md.utils.unescapeAll(token.info).trim() : "";
    const language2 = envOf(env).lang ?? language;
    const fence = info.split(/\s+/g)[0] ?? "";
    if (/^mermaid$/i.test(fence)) return mermaidMarkup(token.content, language2, sourceLine(token));
    return codeBlockMarkup(token.content, fence, language2, sourceLine(token));
  };

  md.renderer.rules.code_block = (tokens, idx, _options, env) => {
    const language2 = envOf(env).lang ?? language;
    return codeBlockMarkup(tokens[idx].content, "", language2, sourceLine(tokens[idx]));
  };

  // -------------------------------------------------------------------------
  // Images
  // -------------------------------------------------------------------------
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const context = envOf(env);
    const src = attrValue(token, "src");
    const title = attrValue(token, "title");
    const alt = self.renderInlineAsText(token.children ?? [], options, env).trim();
    const image = resolveImageSource(src, context.basePath, context.workspacePath, fileUrl);
    const caption = alt || title;
    const fallbackLabel = alt || image.relative || src;

    const imgAttributes =
      ' class="md-figure__img" src="' +
      attr(image.src) +
      '" alt="' +
      attr(alt) +
      '" loading="lazy" decoding="async" draggable="false"' +
      (image.absolute ? ' data-md-image="' + attr(image.absolute) + '"' : "");

    return (
      '<figure class="md-figure md-figure--tappable' +
      '"' +
      (image.absolute ? ' data-md-figure="' + attr(image.absolute) + '"' : "") +
      ">" +
      "<img" +
      imgAttributes +
      ">" +
      '<div class="md-figure__fallback" aria-hidden="true">' +
      svgIcon("imageOff", 18, "md-figure__fallback-icon") +
      '<span class="md-figure__fallback-alt">' +
      escapeHtml(fallbackLabel) +
      "</span>" +
      '<span class="md-figure__fallback-path">' +
      escapeHtml(src) +
      "</span></div>" +
      (caption ? "<figcaption>" + escapeHtml(caption) + "</figcaption>" : "") +
      "</figure>"
    );
  };

  // -------------------------------------------------------------------------
  // Links
  // -------------------------------------------------------------------------
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const context = envOf(env);
    const href = attrValue(token, "href");
    const resolved = classifyHref(href, context.basePath, context.workspacePath);
    token.meta = { ...((token.meta as Record<string, unknown> | null) ?? {}), linkKind: resolved.kind };
    token.attrSet("data-md-link", resolved.kind);
    if (resolved.path) token.attrSet("data-md-path", resolved.path);
    if (resolved.anchor) token.attrSet("data-md-anchor", resolved.anchor);
    if (resolved.kind === "external") {
      token.attrSet("target", "_blank");
      token.attrSet("rel", "noreferrer noopener");
      token.attrSet("title", resolved.href);
    }
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.link_close = (tokens, idx) => {
    let depth = 0;
    let external = false;
    for (let cursor = idx - 1; cursor >= 0; cursor -= 1) {
      const token = tokens[cursor];
      if (token.type === "link_close") {
        depth += 1;
      } else if (token.type === "link_open") {
        if (depth === 0) {
          external = ((token.meta as { linkKind?: string } | null) ?? {}).linkKind === "external";
          break;
        }
        depth -= 1;
      }
    }
    return external
      ? '</a><span class="md-link-ext" aria-hidden="true">' + svgIcon("external", 11, "md-link-ext__icon") + "</span>"
      : "</a>";
  };

  // -------------------------------------------------------------------------
  // Tables
  // -------------------------------------------------------------------------
  md.renderer.rules.table_open = (tokens, idx) => {
    const line = sourceLine(tokens[idx]);
    return (
      '<div class="md-table-wrap"' +
      (line ? ' data-source-line="' + line + '"' : "") +
      '><table class="md-table">\n'
    );
  };
  md.renderer.rules.table_close = () => "</table></div>\n";
  md.renderer.rules.th_open = (tokens, idx, options, _env, self) => alignCell(tokens, idx, self, options);
  md.renderer.rules.td_open = (tokens, idx, options, _env, self) => alignCell(tokens, idx, self, options);

  // -------------------------------------------------------------------------
  // Footnotes
  // -------------------------------------------------------------------------
  md.renderer.rules.footnote_block_open = (tokens, idx, options, env) => {
    const language2 = envOf(env).lang ?? language;
    const label = t(language2, "markdown.footnotes");
    return (
      '<hr class="footnotes-sep">' +
      '<section class="footnotes">' +
      '<div class="footnotes__title">' +
      escapeHtml(label) +
      "</div>" +
      '<ol class="footnotes-list">'
    );
  };

  return md;
}

function getRenderer(language: Language): MarkdownItInstance {
  const existing = renderers.get(language);
  if (existing) return existing;
  const created = createMarkdownIt(language);
  renderers.set(language, created);
  return created;
}

function computeStats(source: string, language: Language): RenderStats {
  const prose = source
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\[\^[^\]]+\]:.*$/gm, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/^\s{0,3}[#>\-=*|]+\s*/gm, " ");
  const words = countWords(prose);
  const perMinute = language === "zh" ? 380 : 210;
  return { words, minutes: Math.max(1, Math.round(words / perMinute)) };
}

export function renderMarkdown(source: string, context: RenderContext): RenderResult {
  const md = getRenderer(context.lang);
  const env: RenderEnv = {
    lang: context.lang,
    basePath: context.basePath,
    workspacePath: context.workspacePath,
    idPrefix: context.idPrefix ?? "",
    headings: [],
    slugger: createSlugger(context.idPrefix ?? ""),
    ...(context.idPrefix ? { docId: context.idPrefix } : {}),
  };
  const dom = sanitizeHtmlFragment(md.render(source, env));
  let html: string | null = null;
  return {
    dom,
    get html() {
      html ??= fragmentHtml(dom);
      return html;
    },
    headings: env.headings,
    stats: computeStats(source, context.lang),
  };
}
