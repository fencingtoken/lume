import {
  Box,
  Boxes,
  Braces,
  FileText,
  Hash,
  ListOrdered,
  Lock,
  Package,
  Plug,
  SquareFunction,
  Tag,
  Type,
  Variable,
  type LucideIcon,
} from "lucide-react";
import type { CodeSymbolKind } from "@/features/codeintel/symbols";

/**
 * The one kind -> icon map for code symbols: the Outline panel, definition
 * menu rows and the hover header all read it. codeintel stays UI-free, so the
 * icons live here and key off its CodeSymbolKind.
 */
export const SYMBOL_KIND_ICON: Record<CodeSymbolKind, LucideIcon> = {
  function: SquareFunction,
  method: Braces,
  class: Box,
  struct: Boxes,
  interface: Plug,
  type: Type,
  enum: ListOrdered,
  variable: Variable,
  constant: Lock,
  field: Tag,
  module: Package,
};

/**
 * Definition candidates come from several producers (Go resolver, native
 * Go/Python scanners, plain text search) that spell kinds differently; each
 * spelling maps onto a CodeSymbolKind.
 */
const KIND_ALIASES: Record<string, CodeSymbolKind> = {
  func: "function",
  interfaceMethod: "method",
  var: "variable",
  param: "variable",
  parameter: "variable",
  result: "variable",
  receiver: "variable",
  local: "variable",
  const: "constant",
  property: "field",
  // Python class and instance attributes (py_find_symbols kind "attribute").
  attribute: "field",
  package: "module",
  import: "module",
  // Native Go checker spellings (go_definition, go_references…).
  pkgname: "module",
  typeparam: "type",
  // Predeclared identifiers live in Go's builtin pseudo-package.
  builtin: "module",
};

/** Kinds with no symbol counterpart. */
const EXTRA_KIND_ICONS: Record<string, LucideIcon> = {
  label: Hash,
};

export function definitionKindIcon(kind: string | undefined): LucideIcon {
  if (!kind) return FileText;
  if (Object.hasOwn(SYMBOL_KIND_ICON, kind)) return SYMBOL_KIND_ICON[kind as CodeSymbolKind];
  const alias = KIND_ALIASES[kind];
  if (alias) return SYMBOL_KIND_ICON[alias];
  return EXTRA_KIND_ICONS[kind] ?? FileText;
}
