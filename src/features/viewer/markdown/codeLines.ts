/**
 * Splits highlighted code into one element per source line so code blocks can
 * show line numbers and wrap long lines with a hanging indent.
 * highlight.js output only contains <span …>, </span> and escaped text; spans
 * that cross a newline (block comments, multi-line strings) are closed at the
 * end of the line and reopened on the next one, so every line stays balanced.
 * Each line keeps its trailing newline, so textContent (used by Copy) is the
 * original source.
 *
 * A line is a row with two cells: an empty number cell whose digit comes from
 * data-n through CSS (so it is never part of textContent or a text selection)
 * and the source cell. Keeping both in one row lets a wrapped line push the
 * next number down instead of laying out numbers and code as two columns.
 */
export function splitHighlightedLines(html: string): { html: string; lines: number } {
  const source = html.endsWith("\n") ? html.slice(0, -1) : html;
  const open: string[] = [];
  const lines: string[] = [];
  let current = "";
  const pattern = /(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+|<)/g;
  for (const match of source.matchAll(pattern)) {
    if (match[1]) {
      open.push(match[1]);
      current += match[1];
    } else if (match[2]) {
      open.pop();
      current += match[2];
    } else if (match[3]) {
      lines.push(current + "</span>".repeat(open.length));
      current = open.join("");
    } else {
      current += match[0];
    }
  }
  lines.push(current + "</span>".repeat(open.length));
  return {
    html: lines
      .map(
        (line, index) =>
          '<span class="md-code__line"><span class="md-code__ln" data-n="' +
          (index + 1) +
          '" aria-hidden="true"></span><span class="md-code__src">' +
          line +
          "\n</span></span>",
      )
      .join(""),
    lines: lines.length,
  };
}
