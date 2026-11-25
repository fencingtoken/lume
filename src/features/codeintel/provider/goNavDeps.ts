import { api } from "@/lib/ipc";
import type { Workspace } from "@/types";
import type { WorkspaceRootAccess } from "./definitionProvider";
import type { GoNavDeps } from "../go/goResolve";

/**
 * Native lookups for the Go resolver, bound to the roots of one workspace.
 * The Rust side may predate some commands, so every lookup degrades to "no
 * result" instead of rejecting: a failed call must never break the click.
 */
export function goNavDeps(getWorkspace: () => Workspace, roots: WorkspaceRootAccess): GoNavDeps {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  return {
    resolveImport: (importPath, fromFile) =>
      api
        .goResolveImport(rootFor(fromFile), fromFile, importPath)
        .catch(() => ({ dir: null, external: false, importPath, module: null })),
    resolveQualifier: (qualifier, fromFile) =>
      api.goResolveQualifier(rootFor(fromFile), fromFile, qualifier).catch(() => null),
    findSymbols: (dir, name, options) =>
      api
        .goFindSymbols(dir, name, options.includeMethods, {
          owner: options.owner,
          includeTests: options.includeTests,
        })
        .catch(() => []),
    packageEntry: (dir) => api.goPackageEntry(dir).catch(() => null),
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
              include: "*.go",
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
