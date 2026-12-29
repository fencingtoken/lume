export type { CodeSymbol, CodeSymbolKind } from "./types";
export { declarationInclude, declarationPattern, findLocalDeclaration, isCodeSymbolPath } from "./generic";

import type { CodeSymbol } from "./types";
import { extractGenericSymbols } from "./generic";

/**
 * Instant, line-based fallback outline. Go and Python native scanners replace
 * it in the app (go_outline / py_outline); the browser preview and non-Tauri
 * paths keep these generic rules.
 */
export function extractCodeSymbols(path: string, text: string): CodeSymbol[] {
  return extractGenericSymbols(path, text);
}
