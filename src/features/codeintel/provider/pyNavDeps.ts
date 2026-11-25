import { api } from "@/lib/ipc";
import type { Workspace } from "@/types";
import type { WorkspaceRootAccess } from "./definitionProvider";
import type { PyNavDeps } from "../python/pyResolve";

/**
 * Native lookups for the Python resolver, bound to the roots of one
 * workspace. Every lookup degrades to "no result" instead of rejecting: a
 * failed call (or a command missing from an older build) must never break
 * the click.
 */
export function pyNavDeps(getWorkspace: () => Workspace, roots: WorkspaceRootAccess): PyNavDeps {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  return {
    resolveImport: (module, level, fromFile) =>
      api
        .pyResolveImport(rootFor(fromFile), fromFile, module, level)
        .catch(() => ({ path: null, dir: null, external: false, module })),
    findSymbols: (path, name, options) => api.pyFindSymbols(path, name, options).catch(() => []),
    resolveName: (name, fromFile) =>
      api.pyResolveName(rootFor(fromFile), fromFile, name).catch(() => ({ module: null, symbols: [] })),
    searchWorkspace: async (pattern) => {
      const workspace = getWorkspace();
      const settled = await Promise.allSettled(
        roots.rootsOf(workspace)
          .filter((root) => root.available !== false)
          .map((root) =>
            api.searchText({
              workspacePath: root.path,
              query: pattern,
              regex: true,
              caseSensitive: true,
              wholeWord: false,
              include: "*.py,*.pyi",
              exclude: null,
              ignore: workspace.ignore ?? [],
              maxResults: 20,
            }),
          ),
      );
      return settled.flatMap((result) => (result.status === "fulfilled" ? result.value.hits : []));
    },
    get workspaceRoots() {
      return roots.rootsOf(getWorkspace()).map((root) => root.path);
    },
  };
}
