import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import type { JavaDefinition, JavaHover, Workspace } from "@/types";
import type {
  DefinitionProvider,
  DefinitionRequest,
  DefinitionResult,
  HoverInfo,
  WorkspaceRootAccess,
} from "../provider/definitionProvider";
import type { CodeSymbol } from "../symbols/types";
import { createPrimer, toCodeSymbols, toDefinitionLocation } from "../ts/tsResolve";

/**
 * Java definition provider. The native scanner (src-tauri/src/lang/java)
 * does all of the work: scopes, imports, same-package and on-demand types,
 * static imports, receiver types and overloads. It never runs a JDK. An
 * empty answer hands the click back to the viewer's generic declaration
 * search.
 */

export function isJavaPath(path: string): boolean {
  return path.toLowerCase().endsWith(".java");
}

/** Native lookups the provider needs; every one degrades to "no result". */
export interface JavaNavDeps {
  definition(path: string, text: string, offset: number): Promise<JavaDefinition>;
  hover(path: string, text: string, offset: number): Promise<JavaHover | null>;
}

const EMPTY: JavaDefinition = { locations: [], approximate: false };

export function createJavaResolver(deps: JavaNavDeps): DefinitionProvider {
  // Only the newest request of each kind may answer: a slow lookup for an
  // earlier click or hover must not land after a later one.
  let definitionSeq = 0;
  let hoverSeq = 0;
  return {
    async definition(request: DefinitionRequest): Promise<DefinitionResult> {
      const seq = ++definitionSeq;
      const result = await deps.definition(request.path, request.text, request.offset).catch(() => EMPTY);
      if (seq !== definitionSeq) return { kind: "none" };
      if (result.locations.length === 0) return { kind: "generic" };
      return {
        kind: "locations",
        locations: result.locations.map(toDefinitionLocation),
        approximate: result.approximate,
      };
    },
    async hover(request: DefinitionRequest): Promise<HoverInfo | null> {
      const seq = ++hoverSeq;
      const hover = await deps.hover(request.path, request.text, request.offset).catch(() => null);
      if (seq !== hoverSeq || !hover || !hover.signature) return null;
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

/** Native lookups bound to one workspace; a failed call answers "no result". */
export function javaNavDeps(getWorkspace: () => Workspace, roots: WorkspaceRootAccess): JavaNavDeps {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  return {
    definition: (path, text, offset) => api.javaDefinition(rootFor(path), path, text, offset).catch(() => EMPTY),
    hover: (path, text, offset) => api.javaHover(rootFor(path), path, text, offset).catch(() => null),
  };
}

const primeWorkspace = createPrimer((root) => api.javaPrime(root));

/** The browser mock serves the Java commands only when a test installs stubs. */
function javaMockActive(): boolean {
  return typeof window !== "undefined" && "__lumeJavaMock" in window;
}

/**
 * The Java provider for a document, or null for other files and the plain
 * browser preview. The first provider of a workspace root starts indexing it.
 */
export function createJavaProvider(
  path: string,
  getWorkspace: () => Workspace,
  roots: WorkspaceRootAccess,
): DefinitionProvider | null {
  if (!isJavaPath(path) || !(isTauri || javaMockActive())) return null;
  primeWorkspace(roots.rootPathForFile(getWorkspace(), path));
  return createJavaResolver(javaNavDeps(getWorkspace, roots));
}

/** Outline from the native scanner; null keeps the generic outline. */
export async function javaOutlineSymbols(path: string, text: string): Promise<CodeSymbol[] | null> {
  if (!isJavaPath(path) || !(isTauri || javaMockActive())) return null;
  try {
    const symbols = await api.javaOutline(path, text);
    return symbols.length > 0 ? toCodeSymbols(symbols).map((s, i) => ({ ...s, id: `java:${i}:${s.line}:${s.name}` })) : null;
  } catch {
    return null;
  }
}
