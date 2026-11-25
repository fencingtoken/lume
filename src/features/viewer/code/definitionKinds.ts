import {
  Box,
  Boxes,
  Braces,
  FileText,
  Hash,
  Lock,
  Package,
  Plug,
  SquareFunction,
  Tag,
  Type,
  Variable,
  type LucideIcon,
} from "lucide-react";

/**
 * Icons for definition candidates (menu rows, hover header). Kinds come from
 * several producers (Go resolver, native Go/Python scanners, plain text
 * search), so unknown values fall back to a file icon.
 */
const KIND_ICONS: Record<string, LucideIcon> = {
  func: SquareFunction,
  function: SquareFunction,
  method: Braces,
  interfaceMethod: Braces,
  type: Type,
  struct: Boxes,
  interface: Plug,
  class: Box,
  var: Variable,
  variable: Variable,
  param: Variable,
  parameter: Variable,
  result: Variable,
  receiver: Variable,
  local: Variable,
  const: Lock,
  constant: Lock,
  field: Tag,
  property: Tag,
  // Python class and instance attributes (py_find_symbols kind "attribute").
  attribute: Tag,
  package: Package,
  module: Package,
  import: Package,
  // Predeclared identifiers live in Go's builtin pseudo-package.
  builtin: Package,
  label: Hash,
};

export function definitionKindIcon(kind: string | undefined): LucideIcon {
  return (kind && KIND_ICONS[kind]) || FileText;
}
