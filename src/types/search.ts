// Payloads of the search_text command.
// Re-exported by src/types.ts; import from "@/types".

export interface SearchOptions {
  workspacePath: string;
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include?: string | null;
  exclude?: string | null;
  ignore: string[];
  maxResults?: number;
  /**
   * Cancellation channel (see features/search/searchChannel): a search stops
   * every running search on the same channel with a smaller searchId. Without
   * both fields a search is never cancelled.
   */
  searchChannel?: string;
  searchId?: number;
}

export interface SearchHit {
  path: string;
  relPath: string;
  line: number;
  column: number;
  preview: string;
  matchStart: number;
  matchEnd: number;
}

export interface SearchResult {
  hits: SearchHit[];
  truncated: boolean;
  filesScanned: number;
  /** A newer search on the same channel stopped this one; hits are empty. */
  cancelled?: boolean;
}
