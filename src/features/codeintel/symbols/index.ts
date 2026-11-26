export type { CodeSymbol, CodeSymbolKind } from "./types";
export { declarationInclude, declarationPattern, findLocalDeclaration, isCodeSymbolPath } from "./generic";

import type { CodeSymbol } from "./types";
import { extractGenericSymbols } from "./generic";
import { extractGoSymbols } from "./go";
import { extractPythonSymbols } from "./python";
import { extOf } from "./shared";

export function extractCodeSymbols(path: string, text: string): CodeSymbol[] {
  if (extOf(path) === "go") return extractGoSymbols(text);
  if (extOf(path) === "py" || extOf(path) === "pyi") return extractPythonSymbols(text);
  return extractGenericSymbols(path, text);
}
