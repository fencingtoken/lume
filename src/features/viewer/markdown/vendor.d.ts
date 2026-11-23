// Type declarations for markdown-it plugins that ship without types.
declare module "markdown-it-footnote" {
  const plugin: (md: unknown) => void;
  export default plugin;
}

declare module "markdown-it-task-lists" {
  export interface TaskListOptions {
    enabled?: boolean;
    label?: boolean;
    labelAfter?: boolean;
  }
  const plugin: (md: unknown, options?: TaskListOptions) => void;
  export default plugin;
}

declare module "markdown-it-texmath" {
  export interface TexmathOptions {
    engine?: unknown;
    delimiters?: string;
    katexOptions?: Record<string, unknown>;
    macros?: Record<string, string>;
    outerSpace?: boolean;
  }
  const plugin: (md: unknown, options?: TexmathOptions) => void;
  export default plugin;
}
