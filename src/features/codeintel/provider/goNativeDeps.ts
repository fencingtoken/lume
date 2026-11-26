import { api } from "@/lib/ipc";
import type { Workspace } from "@/types";
import type { WorkspaceRootAccess } from "./definitionProvider";
import type { GoNativeDeps } from "./goNative";

/** The native Go commands, bound to the workspace root of each file. */
export function goNativeDeps(getWorkspace: () => Workspace, roots: WorkspaceRootAccess): GoNativeDeps {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  return {
    definition: ({ path, text, offset }) => api.goDefinition(rootFor(path), path, text, offset),
    hover: ({ path, text, offset }) => api.goHover(rootFor(path), path, text, offset),
    implementations: ({ path, text, offset }) => api.goImplementations(rootFor(path), path, text, offset),
    references: ({ path, text, offset }) => api.goReferences(rootFor(path), path, text, offset),
    get workspaceRoots() {
      return roots.rootsOf(getWorkspace()).map((root) => root.path);
    },
  };
}
