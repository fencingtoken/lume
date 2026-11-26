import { fileURLToPath, URL } from "node:url";
import type { Plugin } from "vite";

const markdownPipeline = fileURLToPath(new URL("../src/features/viewer/markdown/markdown.ts", import.meta.url));

/**
 * markdown-it-texmath keeps a `require("katex")` fallback for callers that
 * pass no engine. Lume always passes the ESM KaTeX it imports itself, but the
 * bundler still followed that require to katex's CommonJS build, so the
 * Markdown chunk shipped two full copies of KaTeX. Resolve the fallback to
 * the same module the app imports; it is never called either way.
 */
export function texmathSharedKatex(): Plugin {
  return {
    name: "lume:texmath-shared-katex",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "katex" || !importer || !/[\\/]markdown-it-texmath[\\/]/.test(importer)) return null;
      return this.resolve("katex", markdownPipeline, { skipSelf: true });
    },
  };
}
