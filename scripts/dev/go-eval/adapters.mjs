// Implementations under test. An adapter opens a session per corpus; the
// session answers requests of the form
//   { path, text, offset (UTF-16), byteOffset, line, col (UTF-16, 1-based), workspaceRoot }
// with { locations: [{ path, line, column }], approximate } (definition,
// implementation, references) or { signature } (hover). A missing method
// means "not supported" and is scored as such.
//
// Plugging in a new native API: register the command in
// src-tauri/examples/go_nav_cli/main.rs COMMANDS, then run
//   node ... run.mjs --adapter native --native definition=go_definition,hover=go_hover
// The native adapter sends { workspacePath, filePath, offsetUtf16 (also as
// utf16Offset), line, column } and accepts either a location array or
// { locations, approximate } (see normalizeLocation) / a hover object with a
// signature field. tests/go-eval/adapters.test.mjs pins this mapping.

const QUERIES = ["definition", "hover", "implementation", "references"];

/**
 * One native location -> { path, line, column }, 1-based line and 1-based
 * UTF-16 column like the truth files. Accepts the harness shape
 * { path, line, column } (already 1-based) and go-xref's raw GoLocation
 * { path, start: { line, column, columnUtf16 } } (0-based; column counts
 * code points, so columnUtf16 wins when present).
 */
export function normalizeLocation(loc) {
  const path = loc.path ?? loc.file;
  if (loc.start && typeof loc.start === "object") {
    const col = loc.start.columnUtf16 ?? loc.start.column_utf16 ?? loc.start.column ?? 0;
    return { path, line: loc.start.line + 1, column: col + 1 };
  }
  return { path, line: loc.line, column: loc.column ?? loc.col };
}

export function normalizeLocations(value) {
  const list = Array.isArray(value) ? value : value?.locations ?? [];
  return { approximate: !!value?.approximate, locations: list.map(normalizeLocation) };
}

/** Arguments of every native query: UTF-16 offsets only (the IPC convention). */
export function nativeArgs(root, req) {
  return {
    workspacePath: root, filePath: req.path, offsetUtf16: req.offset, utf16Offset: req.offset,
    line: req.line, column: req.col,
  };
}

export function nativeAdapter(spec) {
  const mapping = Object.fromEntries(
    String(spec || "definition=go_definition,hover=go_hover,implementation=go_implementations,references=go_references").split(",").map((pair) => pair.split("=")),
  );
  return {
    name: `native(${Object.values(mapping).join(",")})`,
    async open({ cli, root }) {
      const available = new Set(await cli.call("commands", {}));
      const session = {};
      for (const query of QUERIES) {
        const cmd = mapping[query];
        if (!cmd || !available.has(cmd)) continue;
        session[query] = async (req) => {
          const value = await cli.call(cmd, nativeArgs(root, req));
          if (query === "hover") return value ? { signature: value.signature ?? String(value), approximate: !!value.approximate } : null;
          return normalizeLocations(value);
        };
      }
      return session;
    },
  };
}

export function createAdapter(name, options) {
  if (name === "native") return nativeAdapter(options.native);
  throw new Error(`unknown adapter ${name} (native)`);
}
