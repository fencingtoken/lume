export type PatchLineKind = "context" | "add" | "del" | "nonewline";

export interface PatchLine {
  kind: PatchLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface PatchHunk {
  header: string;
  section: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchLine[];
}

export type PatchFileStatus = "added" | "deleted" | "modified" | "renamed";

export interface PatchFile {
  oldPath: string | null;
  newPath: string | null;
  displayPath: string;
  status: PatchFileStatus;
  meta: string[];
  hunks: PatchHunk[];
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface ParsedPatch {
  files: PatchFile[];
  additions: number;
  deletions: number;
  hunks: number;
  looksValid: boolean;
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === "\\" && index + 1 < input.length) {
        index += 1;
        current += input[index];
      } else if (character === '"') {
        quoted = false;
      } else {
        current += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === " " || character === "\t") {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += character;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function cleanPath(raw: string | undefined): string | null {
  if (!raw) return null;
  let value = raw;
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  const tab = value.indexOf("\t");
  if (tab >= 0) value = value.slice(0, tab);
  value = value.trim();
  if (!value || value === "/dev/null") return null;
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  if (!value) return null;
  return value;
}

function parseGitHeader(rest: string): { oldPath: string | null; newPath: string | null } {
  const tokens = tokenize(rest.trim());
  if (tokens.length >= 2) {
    return { oldPath: cleanPath(tokens[0]), newPath: cleanPath(tokens[1]) };
  }
  if (tokens.length === 1) {
    const path = cleanPath(tokens[0]);
    return { oldPath: path, newPath: path };
  }
  return { oldPath: null, newPath: null };
}

const META_PREFIXES = [
  "index ",
  "new file mode",
  "deleted file mode",
  "old mode",
  "new mode",
  "similarity index",
  "dissimilarity index",
  "rename from",
  "rename to",
  "copy from",
  "copy to",
  "Binary files",
  "GIT binary patch",
  "literal ",
  "delta ",
];

export function parsePatch(input: string): ParsedPatch {
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  let hunk: PatchHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let sawHeader = false;

  const createFile = (oldPath: string | null, newPath: string | null): PatchFile => {
    const file: PatchFile = {
      oldPath,
      newPath,
      displayPath: newPath ?? oldPath ?? "(unknown)",
      status: "modified",
      meta: [],
      hunks: [],
      additions: 0,
      deletions: 0,
      binary: false,
    };
    files.push(file);
    return file;
  };

  const ensureFile = (): PatchFile => {
    if (!current) {
      current = createFile(null, null);
      sawHeader = true;
    }
    return current;
  };

  const closeHunk = () => {
    hunk = null;
    oldRemaining = 0;
    newRemaining = 0;
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];

    if (line.startsWith("diff --git ")) {
      closeHunk();
      const paths = parseGitHeader(line.slice("diff --git ".length));
      current = createFile(paths.oldPath, paths.newPath);
      sawHeader = true;
      index += 1;
      continue;
    }

    if (line.startsWith("--- ")) {
      closeHunk();
      const oldPath = cleanPath(line.slice(4));
      if (current && current.hunks.length === 0 && !current.binary) {
        current.oldPath = oldPath ?? current.oldPath;
        current.displayPath = current.newPath ?? oldPath ?? "(unknown)";
      } else {
        current = createFile(oldPath, null);
      }
      sawHeader = true;
      index += 1;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const newPath = cleanPath(line.slice(4));
      const file = ensureFile();
      file.newPath = newPath;
      file.displayPath = newPath ?? file.oldPath ?? "(unknown)";
      sawHeader = true;
      index += 1;
      continue;
    }

    if (line.startsWith("@@")) {
      const file = ensureFile();
      closeHunk();
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
      if (!match) {
        file.meta.push(line);
        index += 1;
        continue;
      }
      const oldStart = Number(match[1]);
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      hunk = {
        header: line,
        section: match[5] ?? "",
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      file.hunks.push(hunk);
      oldLine = oldStart;
      newLine = newStart;
      oldRemaining = oldCount;
      newRemaining = newCount;
      index += 1;
      continue;
    }

    if (hunk) {
      const first = line.charAt(0);
      if (first === "+" || first === "-" || first === " " || line === "") {
        if (oldRemaining <= 0 && newRemaining <= 0) {
          // Hunk claims to be finished; let the outer loop classify the line.
          closeHunk();
          continue;
        }
        if (first === "+") {
          hunk.lines.push({ kind: "add", text: line.slice(1), oldLine: null, newLine });
          newLine += 1;
          newRemaining -= 1;
          current!.additions += 1;
        } else if (first === "-") {
          hunk.lines.push({ kind: "del", text: line.slice(1), oldLine, newLine: null });
          oldLine += 1;
          oldRemaining -= 1;
          current!.deletions += 1;
        } else {
          hunk.lines.push({
            kind: "context",
            text: line === "" ? "" : line.slice(1),
            oldLine,
            newLine,
          });
          oldLine += 1;
          newLine += 1;
          oldRemaining -= 1;
          newRemaining -= 1;
        }
        index += 1;
        continue;
      }
      if (first === "\\") {
        hunk.lines.push({ kind: "nonewline", text: line.slice(1).trim(), oldLine: null, newLine: null });
        index += 1;
        continue;
      }
      closeHunk();
      continue;
    }

    if (line.startsWith("rename from ")) {
      const file = ensureFile();
      file.oldPath = cleanPath(line.slice("rename from ".length)) ?? file.oldPath;
      file.meta.push(line);
      index += 1;
      continue;
    }
    if (line.startsWith("rename to ")) {
      const file = ensureFile();
      file.newPath = cleanPath(line.slice("rename to ".length)) ?? file.newPath;
      file.displayPath = file.newPath ?? file.oldPath ?? "(unknown)";
      file.meta.push(line);
      index += 1;
      continue;
    }
    if (line.startsWith("new file mode")) {
      const file = ensureFile();
      file.status = "added";
      file.meta.push(line);
      index += 1;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      const file = ensureFile();
      file.status = "deleted";
      file.meta.push(line);
      index += 1;
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      const file = ensureFile();
      file.binary = true;
      file.meta.push(line);
      index += 1;
      continue;
    }
    if (META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      ensureFile().meta.push(line);
      index += 1;
      continue;
    }

    if (line === "") {
      index += 1;
      continue;
    }

    // Unknown line outside a hunk: keep it as metadata if a file is open,
    // otherwise ignore the patch preamble.
    if (current) {
      current.meta.push(line);
    }
    index += 1;
  }

  const finished: PatchFile[] = [];
  for (const file of files) {
    if (file.hunks.length === 0 && !file.binary && !file.oldPath && !file.newPath) continue;
    if (file.hunks.length === 0 && !file.binary && !file.meta.length) continue;
    if (file.status === "modified") {
      if (file.newPath && !file.oldPath) file.status = "added";
      else if (!file.newPath && file.oldPath) file.status = "deleted";
      else if (file.oldPath && file.newPath && file.oldPath !== file.newPath) {
        file.status = "renamed";
      }
    }
    if (file.displayPath === "(unknown)") file.displayPath = file.oldPath ?? file.newPath ?? "(unknown)";
    finished.push(file);
  }

  const totalAdditions = finished.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = finished.reduce((sum, file) => sum + file.deletions, 0);
  const totalHunks = finished.reduce((sum, file) => sum + file.hunks.length, 0);
  const looksValid = sawHeader && finished.length > 0;

  return {
    files: finished,
    additions: totalAdditions,
    deletions: totalDeletions,
    hunks: totalHunks,
    looksValid,
  };
}