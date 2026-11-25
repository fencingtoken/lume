export type CodeSymbolKind =
  | "function"
  | "method"
  | "class"
  | "struct"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "constant"
  | "field"
  | "module";

export interface CodeSymbol {
  id: string;
  name: string;
  kind: CodeSymbolKind;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  /** Indentation depth for methods/variables inside a container. */
  depth: number;
  /**
   * Muted context shown after the name: a method receiver ("(*Server)"), a
   * type head ("struct", "map[K]V", "= other.T") or a declared type ("string").
   */
  detail?: string;
}
