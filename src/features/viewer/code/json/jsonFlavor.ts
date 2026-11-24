/** File extensions that get the JSON tool palette. */
export type JsonFlavor = "json" | "jsonc";

/**
 * JSON tooling is intentionally scoped to .json and .jsonc. YAML, JS object
 * literals and notebook JSON do not get these tools, even though they share
 * syntax; their parsers have different semantics.
 */
export function jsonFlavorForPath(path: string): JsonFlavor | null {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (extension === "json") return "json";
  if (extension === "jsonc") return "jsonc";
  return null;
}
