/**
 * Pure helpers for notebook outputs (kept out of the viewer component so they
 * can be unit tested).
 */

const MATH_DELIMITERS: readonly (readonly [string, string])[] = [
  ["$$", "$$"],
  ["\\[", "\\]"],
  ["\\(", "\\)"],
  ["$", "$"],
];

/**
 * The TeX inside a `text/latex` output. Kernels wrap a formula in math
 * delimiters (SymPy emits "$\\displaystyle x^{2}$"), which KaTeX rejects. Only a
 * single wrapping pair is removed, so "$a$ and $b$" is left untouched.
 */
export function latexBody(value: string): string {
  const text = value.trim();
  for (const [open, close] of MATH_DELIMITERS) {
    if (text.length < open.length + close.length) continue;
    if (!text.startsWith(open) || !text.endsWith(close)) continue;
    const inner = text.slice(open.length, text.length - close.length);
    if (inner.includes(close)) continue;
    return inner.trim();
  }
  return text;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * An `image/svg+xml` output as an image URL. Inline SVG would add its <style>
 * to the whole app: matplotlib writes "*{stroke-linecap: butt}", which reshapes
 * every icon. As an image it is isolated and can run no script.
 */
export function svgDataUrl(svg: string): string {
  // A standalone SVG document needs the namespace that inline markup may omit.
  const root = /<svg\b[^>]*>/i.exec(svg);
  const source =
    root && !/\sxmlns\s*=/i.test(root[0]) ? svg.replace(/<svg\b/i, '<svg xmlns="' + SVG_NS + '"') : svg;
  try {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(source);
  } catch {
    // encodeURIComponent throws on lone surrogates, which JSON can carry.
    return "";
  }
}
