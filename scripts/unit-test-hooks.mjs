// Module resolution for `pnpm test:unit`.
//
// Unit tests run TypeScript sources directly with Node's built-in type
// stripping (no bundler, no test framework dependency). Source files follow the
// Vite conventions (extensionless relative imports and the @/ alias), which
// Node's ESM resolver does not understand on its own. This hook retries a
// failed relative or @/ specifier with a .ts suffix (or /index.ts).
//
// Only erasable TypeScript is supported: modules under test must use
// `import type` for type-only imports and must not use enums or namespaces.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const srcRoot = pathToFileURL(path.resolve("src") + "/").href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const aliased = specifier.startsWith("@/") ? new URL(specifier.slice(2), srcRoot).href : null;
    const candidate = aliased ?? specifier;
    const isPathLike = aliased !== null || specifier.startsWith("./") || specifier.startsWith("../");
    if (!isPathLike) return nextResolve(specifier, context);
    try {
      return nextResolve(candidate, context);
    } catch (error) {
      for (const suffix of [".ts", "/index.ts"]) {
        try {
          return nextResolve(candidate + suffix, context);
        } catch {
          // try the next suffix
        }
      }
      throw error;
    }
  },
});
