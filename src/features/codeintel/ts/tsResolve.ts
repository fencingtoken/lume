import type { TsDefinition, TsHover, TsLocation, TsOutlineSymbol } from "@/types";
import type {
  DefinitionLocation,
  DefinitionProvider,
  DefinitionRequest,
  DefinitionResult,
  HoverInfo,
} from "../provider/definitionProvider";
import type { CodeSymbol, CodeSymbolKind } from "../symbols/types";

/**
 * TypeScript / JavaScript definition provider. All analysis happens in the
 * native scanner (src-tauri/src/lang/ts): module resolution, scopes,
 * re-export chains and member jumps on explicitly typed receivers. This
 * side only maps its answers onto the viewer's provider contract. The
 * native side never runs tsc or anything from node_modules/.bin.
 */

const TS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

/** Documents the TS provider handles (declaration files included). */
export function isTsPath(path: string): boolean {
  const lower = path.toLowerCase();
  return TS_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Native lookups the resolver needs; every one degrades to "no result". */
export interface TsNavDeps {
  definition(path: string, text: string, offset: number): Promise<TsDefinition>;
  hover(path: string, text: string, offset: number): Promise<TsHover | null>;
}

export function toDefinitionLocation(location: TsLocation): DefinitionLocation {
  return {
    path: location.path,
    line: location.line,
    // The editor counts UTF-16 code units.
    column: location.columnUtf16,
    external: location.external,
    kind: location.kind,
    name: location.name,
    signature: location.signature ?? undefined,
    doc: location.doc ?? undefined,
    detail: location.detail,
  };
}

export function createTsResolver(deps: TsNavDeps): DefinitionProvider {
  return {
    async definition(request: DefinitionRequest): Promise<DefinitionResult> {
      const result = await deps
        .definition(request.path, request.text, request.offset)
        .catch((): TsDefinition => ({ locations: [], approximate: false }));
      if (result.locations.length === 0) return { kind: "none" };
      return {
        kind: "locations",
        locations: result.locations.map(toDefinitionLocation),
        approximate: result.approximate,
      };
    },
    async hover(request: DefinitionRequest): Promise<HoverInfo | null> {
      const hover = await deps.hover(request.path, request.text, request.offset).catch(() => null);
      if (!hover || !hover.signature) return null;
      return {
        name: hover.name,
        kind: hover.kind,
        signature: hover.signature,
        doc: hover.doc ?? undefined,
        location: hover.location ? toDefinitionLocation(hover.location) : undefined,
        approximate: hover.approximate || undefined,
      };
    },
  };
}

const OUTLINE_KINDS: ReadonlySet<string> = new Set<CodeSymbolKind>([
  "function", "method", "class", "struct", "interface", "type", "enum", "variable", "constant", "field", "module",
]);

/** Outline entries from a native *_outline command as CodeSymbols. */
export function toCodeSymbols(symbols: TsOutlineSymbol[], prefix = "ts"): CodeSymbol[] {
  return symbols.map((symbol, index) => ({
    id: `${prefix}:${index}:${symbol.line}:${symbol.name}`,
    name: symbol.name,
    kind: (OUTLINE_KINDS.has(symbol.kind) ? symbol.kind : "variable") as CodeSymbolKind,
    line: symbol.line,
    column: symbol.columnUtf16,
    depth: symbol.depth,
    detail: symbol.detail ?? undefined,
  }));
}

/**
 * Warm-up for the native global index: calls prime once per workspace
 * root (again only after a failure), fire-and-forget, so the first jump in
 * a workspace does not pay for parsing lib.dom.d.ts and @types.
 */
export function createPrimer(prime: (root: string) => Promise<unknown>): (root: string) => void {
  const started = new Set<string>();
  return (root) => {
    if (!root || started.has(root)) return;
    started.add(root);
    prime(root).catch(() => started.delete(root));
  };
}
