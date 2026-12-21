export type GitChangeStatus = "M" | "A" | "D" | "R" | "C" | "U" | "?";

export interface GitChangedFile {
  /** Repo-relative POSIX path (e.g. "web/server.ts") */
  path: string;
  /** Absolute path on disk */
  absPath: string;
  /** Primary display badge */
  status: GitChangeStatus;
  /** Raw 2-char XY status from `git status --porcelain=v1` */
  xy: string;
  /** Previous repo-relative path for renames/copies */
  oldPath?: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatusResponse {
  isRepo: boolean;
  repoRoot?: string;
  gitDir?: string;
  branch?: string;
  detached?: boolean;
  ahead?: number;
  behind?: number;
  files: GitChangedFile[];
  truncated?: boolean;
  totalCount: number;
}

export interface GitDiffResponse {
  path: string;
  absPath: string;
  repoRoot: string;
  status: GitChangeStatus;
  oldPath?: string;
  binary: boolean;
  empty: boolean;
  diff: string;
  truncated: boolean;
  maxBytes: number;
  additions: number;
  deletions: number;
}

type DiffLineKind = "hunk" | "add" | "del" | "context" | "meta";

interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

interface ParsedUnifiedDiff {
  lines: ParsedDiffLine[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(raw: string): ParsedUnifiedDiff {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized) return { lines: [], additions: 0, deletions: 0 };

  const rawLines = normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  const lines: ParsedDiffLine[] = [];
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (!inHunk) continue;

    if (line.startsWith("+")) {
      additions++;
      lines.push({ kind: "add", text: line.slice(1), newLine: newLine++ });
    } else if (line.startsWith("-")) {
      deletions++;
      lines.push({ kind: "del", text: line.slice(1), oldLine: oldLine++ });
    } else if (line.startsWith(" ")) {
      lines.push({ kind: "context", text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    } else if (line.startsWith("\\")) {
      lines.push({ kind: "meta", text: line });
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    }
  }

  return { lines, additions, deletions };
}
