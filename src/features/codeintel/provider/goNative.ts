import type { GoHover, GoImplementation, GoLocation, GoReference } from "@/types";
import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import type { CodeSymbol } from "../symbols/types";
import { toCodeSymbols } from "../ts/tsResolve";
import type {
  DefinitionLocation,
  DefinitionProvider,
  DefinitionRequest,
  DefinitionResult,
  HoverInfo,
  ReferenceLocation,
} from "./definitionProvider";

export function isGoPath(path: string): boolean {
  return path.endsWith(".go");
}

/** The browser mock serves Go commands only when a test installs stubs. */
function goMockActive(): boolean {
  return typeof window !== "undefined" && "__lumeGoMock" in window;
}

/**
 * Outline symbols from the native scanner; null when unavailable (browser
 * preview, other languages, failed call) so the caller keeps its fallback.
 */
export function goOutlineSymbols(path: string, text: string): Promise<CodeSymbol[] | null> | null {
  if (!isGoPath(path) || !(isTauri || goMockActive())) return null;
  return api
    .goOutline(path, text)
    .then((symbols) => toCodeSymbols(symbols, "go"))
    .catch(() => null);
}

/**
 * Go provider on the native, type-checked commands (go_definition, go_hover,
 * go_implementations, go_references). Native answers are exact, so they are
 * never marked approximate. An empty or failed definition answer to the
 * latest request hands the click to the viewer's generic declaration search
 * ({ kind: "generic" }); an empty or failed hover shows no card.
 */

export interface GoNativeDeps {
  definition(request: DefinitionRequest): Promise<GoLocation[]>;
  hover(request: DefinitionRequest): Promise<GoHover | null>;
  implementations(request: DefinitionRequest): Promise<GoImplementation[]>;
  references(request: DefinitionRequest): Promise<GoReference[]>;
  /** Workspace roots, for the relative paths in menu details. */
  readonly workspaceRoots: string[];
}

/** Secondary text for a location: "pkg/file.go:12" or "net/http · client.go:590". */
export function goLocationDetail(path: string, line: number, roots: readonly string[]): string {
  const root = roots
    .filter((candidate) => path.startsWith(candidate.replace(/\/+$/, "") + "/"))
    .sort((a, b) => b.length - a.length)[0];
  if (root) return path.slice(root.replace(/\/+$/, "").length + 1) + ":" + line;
  const slash = path.lastIndexOf("/");
  const base = path.slice(slash + 1);
  const dir = path.slice(0, Math.max(0, slash));
  // Module cache: ".../pkg/mod/github.com/x/y@v1.2.3/sub"; GOROOT: ".../src/net/http".
  const mod = /\/pkg\/mod\/(.+)$/.exec(dir);
  const std = mod ? null : /\/src\/(.+)$/.exec(dir);
  const pkg = mod?.[1] ?? std?.[1] ?? dir.slice(dir.lastIndexOf("/") + 1);
  return pkg ? pkg + " · " + base + ":" + line : base + ":" + line;
}

export function goLocation(location: GoLocation, roots: readonly string[]): DefinitionLocation {
  const line = location.start.line + 1;
  return {
    path: location.path,
    line,
    column: location.start.column + 1,
    external: location.external,
    kind: location.kind,
    name: location.name,
    // The declaring line labels menu rows; the hover card has its own signature.
    signature: location.preview || undefined,
    detail: goLocationDetail(location.path, line, roots),
  };
}

export function goReference(reference: GoReference, roots: readonly string[]): ReferenceLocation {
  // Older binaries omit the field; null and absent both mean direct.
  const via = reference.via as string | null | undefined;
  return {
    ...goLocation(reference, roots),
    preview: reference.preview,
    isDefinition: reference.isDefinition,
    from: reference.start.offsetUtf16,
    to: reference.end.offsetUtf16,
    ...(via === "interface" || via === "implementation" ? { via } : {}),
    ...(via && reference.viaName ? { viaName: reference.viaName } : {}),
  };
}

export function goHoverInfo(hover: GoHover, roots: readonly string[]): HoverInfo | null {
  const signature = hover.signature || hover.typeString;
  if (!signature) return null;
  const definition = hover.definition;
  return {
    name: definition?.name ?? "",
    kind: definition?.kind ?? "",
    signature,
    doc: hover.doc || undefined,
    location: definition ? goLocation(definition, roots) : undefined,
    approximate: false,
  };
}

export function createGoNativeProvider(deps: GoNativeDeps): DefinitionProvider {
  // Latest request per command. The native side answers a superseded request
  // with []/null, which must not start the generic search, whose answer
  // could then arrive after (and win over) the newer request.
  let definitionSeq = 0;
  let hoverSeq = 0;

  return {
    async definition(request: DefinitionRequest): Promise<DefinitionResult> {
      const seq = ++definitionSeq;
      let locations: GoLocation[] = [];
      try {
        locations = await deps.definition(request);
      } catch {
        // Older binary or unusable request: same as an empty answer.
      }
      if (seq !== definitionSeq) return { kind: "none" };
      if (locations.length === 0) return { kind: "generic" };
      const roots = deps.workspaceRoots;
      return { kind: "locations", locations: locations.map((item) => goLocation(item, roots)), approximate: false };
    },

    async hover(request: DefinitionRequest): Promise<HoverInfo | null> {
      const seq = ++hoverSeq;
      let hover: GoHover | null = null;
      try {
        hover = await deps.hover(request);
      } catch {
        // No card, like an empty answer.
      }
      if (seq !== hoverSeq || !hover) return null;
      return goHoverInfo(hover, deps.workspaceRoots);
    },

    async implementations(request: DefinitionRequest): Promise<DefinitionLocation[]> {
      const roots = deps.workspaceRoots;
      const found = await deps.implementations(request);
      return found.map((item) => ({
        ...goLocation(item, roots),
        kind: item.isInterface ? "interface" : item.kind,
      }));
    },

    async references(request: DefinitionRequest): Promise<ReferenceLocation[]> {
      const roots = deps.workspaceRoots;
      return (await deps.references(request)).map((item) => goReference(item, roots));
    },
  };
}
