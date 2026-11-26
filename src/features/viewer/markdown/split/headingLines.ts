import type { Heading } from "../markdown";

export interface HeadingLine {
  id: string;
  /** 1-based source line of the heading. */
  line: number;
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Source lines of the outline headings, read from the rendered HTML (every
 * heading carries data-heading and data-source-line). Sorted by line; headings
 * without a line are dropped.
 */
export function headingLinesFromHtml(html: string, headings: readonly Heading[]): HeadingLine[] {
  const known = new Set(headings.map((heading) => heading.id));
  const result: HeadingLine[] = [];
  const pattern = /<h[1-6]\b[^>]*?data-heading="([^"]*)"[^>]*?data-source-line="(\d+)"/g;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    const id = unescapeAttr(match[1]);
    const line = Number(match[2]);
    if (known.has(id) && Number.isFinite(line)) result.push({ id, line });
  }
  return result.sort((a, b) => a.line - b.line);
}

/** headingLinesFromHtml for a rendered tree (no serialization needed). */
export function headingLinesFromDom(root: ParentNode, headings: readonly Heading[]): HeadingLine[] {
  const known = new Set(headings.map((heading) => heading.id));
  const result: HeadingLine[] = [];
  for (const element of Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const id = element.getAttribute("data-heading");
    const raw = element.getAttribute("data-source-line");
    if (id === null || raw === null || !/^\d+$/.test(raw)) continue;
    const line = Number(raw);
    if (known.has(id)) result.push({ id, line });
  }
  return result.sort((a, b) => a.line - b.line);
}

/** The heading the given source line belongs to (the last one at or above it). */
export function headingAtLine(lines: readonly HeadingLine[], line: number): string | null {
  let current: string | null = null;
  for (const heading of lines) {
    if (heading.line <= line) current = heading.id;
    else break;
  }
  return current ?? lines[0]?.id ?? null;
}

/** Line of a heading id (for outline jumps in the editor). */
export function lineOfHeading(lines: readonly HeadingLine[], id: string): number | null {
  return lines.find((heading) => heading.id === id)?.line ?? null;
}
