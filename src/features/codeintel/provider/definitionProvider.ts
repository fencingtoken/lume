import { isTauri } from "@/lib/platform";
import type { Workspace, WorkspaceRoot } from "@/types";
import { goNavDeps } from "./goNavDeps";
import { createGoResolver } from "../go/goResolve";
import { pyNavDeps } from "./pyNavDeps";
import { createPyResolver } from "../python/pyResolve";

/**
 * Language-neutral seam between the code viewer and a static definition
 * resolver. The viewer owns the presentation (definition menu, column jump,
 * Go Back history, Cmd-hover card); a provider only answers requests for one
 * document. Go and Python have providers; other languages keep the viewer's
 * generic declaration search.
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

export interface DefinitionProvider {
  definition(request: DefinitionRequest): Promise<DefinitionResult>;
  hover?(request: DefinitionRequest): Promise<HoverInfo | null>;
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
  if (!isTauri) return null;
  if (path.endsWith(".go")) return createGoResolver(goNavDeps(getWorkspace, roots));
  if (path.endsWith(".py") || path.endsWith(".pyi")) return createPyResolver(pyNavDeps(getWorkspace, roots));
  return null;
}
