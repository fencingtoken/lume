import { api } from "@/lib/ipc";
import type { PyDefinition, PyHover, PyLocation, Workspace } from "@/types";
import type {
  DefinitionLocation,
  DefinitionProvider,
  DefinitionRequest,
  HoverInfo,
  WorkspaceRootAccess,
} from "../provider/definitionProvider";

function toLocation(location: PyLocation): DefinitionLocation {
  return {
    path: location.path,
    line: location.line,
    column: location.column,
    external: location.external,
    kind: location.kind,
    name: location.name,
    detail: location.detail,
    ...(location.signature ? { signature: location.signature } : {}),
    ...(location.doc ? { doc: location.doc } : {}),
  };
}

function toHover(hover: PyHover): HoverInfo {
  const location = hover.location ? toLocation(hover.location) : undefined;
  return {
    name: hover.name,
    kind: hover.kind,
    signature: hover.signature,
    ...(hover.doc ? { doc: hover.doc } : {}),
    ...(location ? { location } : {}),
    ...(hover.approximate ? { approximate: true } : {}),
  };
}

/**
 * Python definition and hover from the native analyzer (Rust). Only the
 * newest request of each kind may answer: an older lookup must not land after
 * a newer click.
 */
export function createPyProvider(
  getWorkspace: () => Workspace,
  roots: WorkspaceRootAccess,
): DefinitionProvider {
  const rootFor = (file: string) => roots.rootPathForFile(getWorkspace(), file);
  let definitionSeq = 0;
  let hoverSeq = 0;
  return {
    async definition(request: DefinitionRequest) {
      const seq = ++definitionSeq;
      let result: PyDefinition;
      try {
        result = await api.pyDefinition(
          rootFor(request.path),
          request.path,
          request.text,
          request.offset,
        );
      } catch {
        return { kind: "none" as const };
      }
      if (seq !== definitionSeq) return { kind: "none" as const };
      if (result.locations.length === 0) return { kind: "none" as const };
      return {
        kind: "locations" as const,
        locations: result.locations.map(toLocation),
        approximate: result.approximate,
      };
    },
    async hover(request: DefinitionRequest) {
      const seq = ++hoverSeq;
      let hover: PyHover | null = null;
      try {
        hover = await api.pyHover(
          rootFor(request.path),
          request.path,
          request.text,
          request.offset,
        );
      } catch {
        return null;
      }
      if (seq !== hoverSeq || !hover) return null;
      return toHover(hover);
    },
  };
}
