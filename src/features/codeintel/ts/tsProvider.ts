import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import type { Workspace } from "@/types";
import type { CodeSymbol } from "../symbols/types";
import type { DefinitionProvider, WorkspaceRootAccess } from "../provider/definitionProvider";
import { createPrimer, createTsResolver, isTsPath, toCodeSymbols } from "./tsResolve";
import type { TsNavDeps } from "./tsResolve";

/**
 * Native lookups for the TS/JS resolver, bound to one workspace. A failed
 * call (or a command missing from an older build) answers "no result".
 */
export function tsNavDeps(getWorkspace: () => Workspace, roots: WorkspaceRootAccess): TsNavDeps {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  return {
    definition: (path, text, offset) =>
      api.tsDefinition(rootFor(path), path, text, offset).catch(() => ({ locations: [], approximate: false })),
    hover: (path, text, offset) => api.tsHover(rootFor(path), path, text, offset).catch(() => null),
  };
}

const primeWorkspace = createPrimer((root) => api.tsPrime(root));

/**
 * The TS/JS provider for a document, or null for other files / the browser
 * preview. Creating the first provider of a workspace root starts the
 * background warm-up of its global index.
 */
export function createTsProvider(
  path: string,
  getWorkspace: () => Workspace,
  roots: WorkspaceRootAccess,
): DefinitionProvider | null {
  if (!isTauri || !isTsPath(path)) return null;
  primeWorkspace(roots.rootPathForFile(getWorkspace(), path));
  return createTsResolver(tsNavDeps(getWorkspace, roots));
}

/**
 * Outline symbols from the native scanner; null when unavailable (browser
 * preview, other languages, failed call) so the caller keeps its generic
 * outline.
 */
export async function tsOutlineSymbols(path: string, text: string): Promise<CodeSymbol[] | null> {
  if (!isTauri || !isTsPath(path)) return null;
  try {
    return toCodeSymbols(await api.tsOutline(path, text));
  } catch {
    return null;
  }
}
