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

export type DiffLineKind = "hunk" | "add" | "del" | "context" | "meta";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface ParsedUnifiedDiff {
  lines: ParsedDiffLine[];
  additions: number;
  deletions: number;
}

const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function normalizeGitStatus(x: string, y: string): GitChangeStatus {
  const xy = `${x}${y}`;
  if (xy === "??") return "?";
  if (UNMERGED_CODES.has(xy) || x === "U" || y === "U") return "U";
  if (x === "R" || y === "R") return "R";
  if (x === "C" || y === "C") return "C";
  if (x === "D" || y === "D") return "D";
  if (x === "A" || y === "A") return "A";
  return "M";
}

function joinRepoPath(repoRoot: string, relPath: string): string {
  const cleanRoot = repoRoot === "/" ? "" : repoRoot.replace(/\/+$/, "");
  return `${cleanRoot}/${relPath.replace(/^\/+/, "")}`;
}

export interface ParsedBranchHeader {
  branch?: string;
  detached?: boolean;
  ahead?: number;
  behind?: number;
}

export function parseGitBranchHeader(header: string): ParsedBranchHeader {
  const body = header.startsWith("## ") ? header.slice(3).trim() : header.trim();
  if (!body) return {};

  if (body.startsWith("HEAD (no branch)")) {
    return { detached: true };
  }

  const unbornPrefix = "No commits yet on ";
  const initialPrefix = "Initial commit on ";
  if (body.startsWith(unbornPrefix)) {
    return { branch: body.slice(unbornPrefix.length).trim() };
  }
  if (body.startsWith(initialPrefix)) {
    return { branch: body.slice(initialPrefix.length).trim() };
  }

  let ahead: number | undefined;
  let behind: number | undefined;
  let headPart = body;

  const bracketMatch = /\s+\[([^\]]+)\]$/.exec(body);
  if (bracketMatch) {
    headPart = body.slice(0, bracketMatch.index);
    const tracking = bracketMatch[1]!;
    const aheadMatch = /\bahead\s+(\d+)\b/.exec(tracking);
    const behindMatch = /\bbehind\s+(\d+)\b/.exec(tracking);
    if (aheadMatch) ahead = Number(aheadMatch[1]);
    if (behindMatch) behind = Number(behindMatch[1]);
  }

  const dotsIdx = headPart.indexOf("...");
  const branch = (dotsIdx >= 0 ? headPart.slice(0, dotsIdx) : headPart).trim();
  return {
    ...(branch ? { branch } : {}),
    ...(ahead !== undefined && ahead > 0 ? { ahead } : {}),
    ...(behind !== undefined && behind > 0 ? { behind } : {}),
  };
}

export function parseGitPorcelain(
  raw: string,
  repoRoot: string,
  maxFiles = 500,
): {
  branch?: string;
  detached?: boolean;
  ahead?: number;
  behind?: number;
  files: GitChangedFile[];
  truncated: boolean;
  totalCount: number;
} {
  const records = raw.split("\0");
  let idx = 0;
  let branchInfo: ParsedBranchHeader = {};

  if (records.length > 0 && records[0]!.startsWith("## ")) {
    branchInfo = parseGitBranchHeader(records[0]!);
    idx = 1;
  }

  const files: GitChangedFile[] = [];
  let totalCount = 0;

  while (idx < records.length) {
    const rec = records[idx++]!;
    if (rec.length < 4 || rec[2] !== " ") continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const xy = `${x}${y}`;
    if (xy === "!!") continue;

    const relPath = rec.slice(3);
    let oldPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const nextRec = records[idx++];
      if (nextRec !== undefined && nextRec.length > 0) oldPath = nextRec;
    }

    if (!relPath) continue;
    totalCount++;
    if (files.length >= maxFiles) continue;

    const untracked = xy === "??";
    const staged = !untracked && x !== " " && x !== "?";
    const unstaged = !untracked && y !== " " && y !== "?";
    const status = normalizeGitStatus(x, y);

    files.push({
      path: relPath,
      absPath: joinRepoPath(repoRoot, relPath),
      status,
      xy,
      ...(oldPath ? { oldPath } : {}),
      staged,
      unstaged,
      untracked,
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    ...branchInfo,
    files,
    truncated: totalCount > files.length,
    totalCount,
  };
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
