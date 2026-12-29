// Payloads of the native code navigation commands (py_*, go_*, ts_*, java_*).
// Re-exported by src/types.ts; import from "@/types".

/** A Python declaration returned by the native resolver (py_definition, py_hover). */
export interface PyLocation {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  external: boolean;
  kind: string;
  name: string;
  signature?: string | null;
  doc?: string | null;
  detail: string;
}

export interface PyDefinition {
  locations: PyLocation[];
  approximate: boolean;
}

export interface PyHover {
  name: string;
  kind: string;
  signature: string;
  doc?: string | null;
  location: PyLocation | null;
  approximate: boolean;
}

/** Zero-based position in a file, as the native Go xref commands report it. */
export interface GoPosition {
  line: number;
  /** Column in code points. */
  column: number;
  /** Column in UTF-16 code units. */
  columnUtf16: number;
  /** Offset from the file start in UTF-16 code units. */
  offsetUtf16: number;
}

/** A declaration or occurrence found by the native Go type checker. */
export interface GoLocation {
  path: string;
  /** Outside the workspace (GOROOT, module cache, ...). */
  external: boolean;
  /** Range of the identifier. */
  start: GoPosition;
  end: GoPosition;
  /** Trimmed source line of start (capped). */
  preview: string;
  name: string;
  /** var const type func method field param pkgname label builtin typeparam. */
  kind: string;
}

export interface GoHover {
  /** Declaration line, e.g. "func (c *Client) Do(req *Request) (*Response, error)". */
  signature: string;
  typeString: string;
  doc: string;
  /** The hovered identifier. */
  start: GoPosition | null;
  end: GoPosition | null;
  definition: GoLocation | null;
}

export interface GoImplementation extends GoLocation {
  /** The result is an interface type or interface method. */
  isInterface: boolean;
}

export interface GoReference extends GoLocation {
  /** This occurrence declares the symbol. */
  isDefinition: boolean;
  /**
   * Set for occurrences of a partner method (gopls semantics): an interface
   * method the queried method implements, or a method implementing it.
   */
  via: "interface" | "implementation" | null;
  /** Qualified receiver type of that partner method, e.g. "io.Reader" or "bytes.Buffer". */
  viaName: string | null;
}

/** A TS/JS declaration found by the native scanner (ts_definition, ts_hover). */
export interface TsLocation {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based, in code points. */
  column: number;
  /** 1-based, in UTF-16 code units (the editor's unit). */
  columnUtf16: number;
  /** Outside the workspace or inside node_modules. */
  external: boolean;
  /** function | class | interface | type | enum | method | property | const | parameter | module | ... */
  kind: string;
  name: string;
  /** Declared signature, e.g. "function load(path: string): Promise<Config>". */
  signature?: string | null;
  /** JSDoc text without the comment markers. */
  doc?: string | null;
  /** e.g. "src/lib · ipc.ts:42" or "react · index.d.ts:1696". */
  detail: string;
}

export interface TsDefinition {
  locations: TsLocation[];
  /** A same-file member-name match: the receiver type was not explicit. */
  approximate: boolean;
}

export interface TsHover {
  name: string;
  kind: string;
  signature: string;
  doc?: string | null;
  location: TsLocation | null;
  approximate: boolean;
}

/** A Java declaration found by the native scanner (java_definition, java_hover). */
export interface JavaLocation {
  /** Absolute, canonical. */
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based, in code points. */
  column: number;
  /** 1-based, in UTF-16 code units (the editor's unit). */
  columnUtf16: number;
  /** Outside the workspace. */
  external: boolean;
  /** class | interface | enum | method | field | constant | parameter | local */
  kind: string;
  name: string;
  /** Declared signature, e.g. "public static Document parse(String html)". */
  signature?: string | null;
  /** First paragraph of the Javadoc, inline tags resolved. */
  doc?: string | null;
  /** e.g. "src/main/java/org/jsoup · Jsoup.java:29". */
  detail: string;
}

export interface JavaDefinition {
  /** Empty: unresolved (the viewer runs its generic declaration search). */
  locations: JavaLocation[];
  approximate: boolean;
}

export interface JavaHover {
  name: string;
  kind: string;
  signature: string;
  doc?: string | null;
  location: JavaLocation | null;
  approximate: boolean;
}

/** One outline entry from java_outline (same shape as ts_outline). */
export type JavaOutlineSymbol = TsOutlineSymbol;

/** One outline entry from go_outline (same shape as ts_outline). */
export type GoOutlineSymbol = TsOutlineSymbol;

/** One outline entry from py_outline (same shape as ts_outline). */
export type PyOutlineSymbol = TsOutlineSymbol;

/** One outline entry from ts_outline. */
export interface TsOutlineSymbol {
  name: string;
  /** A CodeSymbolKind. */
  kind: string;
  line: number;
  column: number;
  columnUtf16: number;
  depth: number;
  detail?: string | null;
}
