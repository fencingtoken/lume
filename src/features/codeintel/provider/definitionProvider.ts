import { isTauri } from "@/lib/platform";
import type { Workspace, WorkspaceRoot } from "@/types";
import { goNativeDeps } from "./goNativeDeps";
import { createGoNativeProvider } from "./goNative";
import { pyNavDeps } from "./pyNavDeps";
import { createPyResolver } from "../python/pyResolve";
import { createTsProvider } from "../ts/tsProvider";
import { createJavaProvider } from "../java/javaProvider";

/**
 * Language-neutral seam between the code viewer and a static definition
 * resolver. The viewer owns the presentation (definition menu, column jump,
 * Go Back history, Cmd-hover card); a provider only answers requests for one
 * document. Go, Python, TS/JS and Java have providers; other languages keep the viewer's
 * generic declaration search. The Go provider also answers implementations
 * and semantic references.
 */

export interface DefinitionRequest {
  /** Absolute path of the document. */
  path: string;
  /** Current editor text, which may be unsaved. */
  text: string;
  /** UTF-16 offset inside the identifier. */
  offset: number;
}

export interface DefinitionLocation {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based; the viewer re-checks it against `name`. */
  column: number;
  /** Outside the workspace roots: opened read-only after a read grant. */
  external: boolean;
  kind: string;
  name: string;
  signature?: string;
  doc?: string;
  /** Secondary text, e.g. "net/http · client.go:590". */
  detail: string;
}

export type DefinitionResult =
  | { kind: "none" }
  // The provider has no answer; the viewer runs its generic declaration
  // search (name-based, like languages without a provider).
  | { kind: "generic" }
  // approximate: a name-only fallback; the target type was unknown.
  | { kind: "locations"; locations: DefinitionLocation[]; approximate: boolean };

export interface HoverInfo {
  name: string;
  kind: string;
  signature: string;
  doc?: string;
  /** Target of the card's footer link. */
  location?: DefinitionLocation;
  approximate?: boolean;
}

/**
 * Workspace root lookups the resolvers need. The caller supplies them (from
 * the app store) so codeintel never imports UI state.
 */
export interface WorkspaceRootAccess {
  rootsOf(workspace: Workspace): WorkspaceRoot[];
  rootPathForFile(workspace: Workspace, path: string): string;
}

/** One semantic reference (Go): a location plus its source line. */
export interface ReferenceLocation extends DefinitionLocation {
  /** Trimmed source line of the reference. */
  preview: string;
  /** The declaration of the symbol itself. */
  isDefinition: boolean;
  /** UTF-16 offsets of the name in its file, end exclusive. */
  from: number;
  to: number;
  /**
   * A method reference found through its interface or concrete partner
   * (gopls semantics); absent for direct references.
   */
  via?: "interface" | "implementation";
  /** Partner's qualified receiver type, e.g. "io.Reader". */
  viaName?: string;
}

export interface DefinitionProvider {
  definition(request: DefinitionRequest): Promise<DefinitionResult>;
  hover?(request: DefinitionRequest): Promise<HoverInfo | null>;
  /** Implementations of an interface, or interfaces a concrete type satisfies. */
  implementations?(request: DefinitionRequest): Promise<DefinitionLocation[]>;
  /** Semantic references; rejects when the viewer should fall back to text search. */
  references?(request: DefinitionRequest): Promise<ReferenceLocation[]>;
}

/**
 * The provider for a document, or null when the viewer keeps its built-in
 * lookup. Providers rely on native commands, so the browser preview has none.
 * Each call creates a fresh provider with empty caches: create one per viewer.
 */
export function providerFor(
  path: string,
  getWorkspace: () => Workspace,
  roots: WorkspaceRootAccess,
): DefinitionProvider | null {
  if (path.endsWith(".go") && (isTauri || goMockActive())) {
    // Native type-checked answers; an empty definition falls back to the
    // viewer's generic declaration search.
    return createGoNativeProvider(goNativeDeps(getWorkspace, roots));
  }
  // Native scanner; an empty answer falls back to the generic search.
  const java = createJavaProvider(path, getWorkspace, roots);
  if (java) return java;
  if (!isTauri) return null;
  if (path.endsWith(".py") || path.endsWith(".pyi")) return createPyResolver(pyNavDeps(getWorkspace, roots));
  // .ts .tsx .js .jsx .mjs .cjs .mts .cts (and .d.ts); null outside Tauri.
  const ts = createTsProvider(path, getWorkspace, roots);
  if (ts) return ts;
  return null;
}

/** The browser mock serves the Go commands only when a test installs stubs. */
function goMockActive(): boolean {
  return typeof window !== "undefined" && "__lumeGoMock" in window;
}
