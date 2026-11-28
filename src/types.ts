// Shared renderer types, split by domain under src/types/. Every module keeps
// importing from "@/types" (this file); the domain files are an implementation
// detail. There is deliberately no src/types/index.ts: "@/types" resolves to
// this file in tsc, Vite and the unit-test loader alike.

export * from "./types/settings";
export * from "./types/workspace";
export * from "./types/files";
export * from "./types/terminal";
export * from "./types/git";
export * from "./types/search";
export * from "./types/codeintel";
export * from "./types/tabs";
export * from "./types/session";
