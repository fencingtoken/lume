/**
 * Go doc comment text (comment markers removed) split into blocks for the
 * hover card, following https://go.dev/doc/comment: unindented lines form
 * paragraphs, "# " starts a heading, and indented spans are code blocks or,
 * when they start with a marker, lists. Pure: no DOM.
 */
export type DocBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; items: string[] };

const LIST_MARKER = /^(?:[-*+•]|\d+[.)])[ \t]+/;

const isBlank = (line: string) => line.trim() === "";
const isIndented = (line: string) => /^[ \t]/.test(line) && !isBlank(line);

/**
 * Comment text that still carries the space after "//" on every line is
 * shifted left by that one space, so its paragraphs do not turn into code.
 */
function normalizeLines(doc: string): string[] {
  const lines = doc.replace(/\r\n?/g, "\n").split("\n");
  const content = lines.filter((line) => !isBlank(line));
  if (content.length > 0 && content.every((line) => line.startsWith(" "))) {
    return lines.map((line) => (line.startsWith(" ") ? line.slice(1) : line));
  }
  return lines;
}

function indentedBlock(span: string[]): DocBlock {
  const content = span.filter((line) => !isBlank(line));
  if (LIST_MARKER.test(content[0]?.trim() ?? "")) {
    const items: string[] = [];
    for (const line of content) {
      const trimmed = line.trim();
      const marker = LIST_MARKER.exec(trimmed);
      if (marker) items.push(trimmed.slice(marker[0].length));
      else if (items.length > 0) items[items.length - 1] += " " + trimmed;
      else items.push(trimmed);
    }
    return { kind: "list", items };
  }
  const indent = Math.min(...content.map((line) => (/^[ \t]*/.exec(line)?.[0].length ?? 0)));
  const text = span
    .map((line) => (isBlank(line) ? "" : line.slice(indent)))
    .join("\n")
    .replace(/\s+$/, "");
  return { kind: "code", text };
}

export function parseDocBlocks(doc: string): DocBlock[] {
  const lines = normalizeLines(doc);
  const blocks: DocBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (isBlank(line)) {
      index += 1;
      continue;
    }
    if (isIndented(line)) {
      // Blank lines stay inside the span while more indented lines follow.
      const span: string[] = [];
      while (index < lines.length) {
        if (isIndented(lines[index])) {
          span.push(lines[index]);
          index += 1;
          continue;
        }
        let ahead = index;
        while (ahead < lines.length && isBlank(lines[ahead])) ahead += 1;
        if (ahead === index || ahead >= lines.length || !isIndented(lines[ahead])) break;
        for (; index < ahead; index += 1) span.push("");
      }
      blocks.push(indentedBlock(span));
      continue;
    }
    const heading = /^#[ \t]+(\S.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", text: heading[1].trim() });
      index += 1;
      continue;
    }
    const words: string[] = [];
    while (index < lines.length && !isBlank(lines[index]) && !isIndented(lines[index])) {
      words.push(lines[index].trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: words.join(" ") });
  }
  return blocks;
}
