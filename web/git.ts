import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  parseGitPorcelain, parseUnifiedDiff,
  type GitChangeStatus, type GitDiffResponse, type GitStatusResponse,
} from "../shared/git";
import { FileRequestError, resolveUserFilePath } from "./files";

export const MAX_GIT_STATUS_FILES = 500;
export const MAX_GIT_DIFF_BYTES = 512 * 1024;
const MAX_GIT_STATUS_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

interface GitRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  let cont = 0;
  while (end > 0 && cont < 3 && (bytes[end - 1]! & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  if (end === 0) return bytes;
  const lead = bytes[end - 1]!;
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  return (bytes.length - (end - 1)) < expected ? bytes.subarray(0, end - 1) : bytes;
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onTruncate: () => void,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const remaining = maxBytes - total;
      if (value.length > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        onTruncate();
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch {
    /* Stream may error when process is killed on truncation/abort. */
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const safeBytes = truncated ? trimIncompleteTrailingUtf8(merged) : merged;
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(safeBytes), truncated };
}

async function runGit(
  args: readonly string[],
  cwd: string,
  options?: { signal?: AbortSignal; maxStdoutBytes?: number },
): Promise<GitRunResult> {
  if (options?.signal?.aborted) {
    throw new FileRequestError("Request aborted.", 499);
  }
  const maxStdoutBytes = options?.maxStdoutBytes ?? MAX_GIT_STATUS_BYTES;

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["git", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  } catch {
    throw new FileRequestError("git is not available.", 500);
  }

  let aborted = false;
  let timedOut = false;
  const killProc = () => {
    try { proc.kill(); } catch { /* ignore */ }
  };

  const onAbort = () => { aborted = true; killProc(); };
  options?.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; killProc(); }, GIT_TIMEOUT_MS);

  try {
    const [out, err, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout as ReadableStream<Uint8Array>, maxStdoutBytes, killProc),
      readBoundedStream(proc.stderr as ReadableStream<Uint8Array>, 16 * 1024, () => {}),
      proc.exited,
    ]);
    if (aborted) throw new FileRequestError("Request aborted.", 499);
    if (timedOut) throw new FileRequestError("git command timed out.", 504);
    return {
      exitCode,
      stdout: out.text,
      stderr: err.text.trim(),
      truncated: out.truncated,
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export interface ResolvedGitRepo {
  repoRoot: string;
  gitDir: string;
}

export async function resolveGitRepo(rawDir: string, signal?: AbortSignal): Promise<ResolvedGitRepo | undefined> {
  const resolvedDir = resolveUserFilePath(rawDir);
  let targetDir: string;
  try {
    const st = await stat(resolvedDir);
    if (!st.isDirectory()) return undefined;
    targetDir = await realpath(resolvedDir).catch(() => resolvedDir);
  } catch {
    return undefined;
  }

  const res = await runGit(["rev-parse", "--show-toplevel", "--git-dir"], targetDir, { signal, maxStdoutBytes: 16 * 1024 });
  if (res.exitCode !== 0) return undefined;

  const lines = res.stdout.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return undefined;

  const rawRoot = lines[0]!;
  const rawGitDir = lines[1]!;
  const absGitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(targetDir, rawGitDir);

  const [repoRoot, gitDir] = await Promise.all([
    realpath(rawRoot).catch(() => rawRoot),
    realpath(absGitDir).catch(() => absGitDir),
  ]);

  return { repoRoot, gitDir };
}

export async function getGitStatus(rawDir: string, signal?: AbortSignal): Promise<GitStatusResponse> {
  if (!rawDir || !rawDir.trim()) throw new FileRequestError("Path is required.", 400);
  const repo = await resolveGitRepo(rawDir, signal);
  if (!repo) return { isRepo: false, files: [], totalCount: 0 };

  const res = await runGit(["status", "--porcelain=v1", "-z", "-b", "-uall"], repo.repoRoot, {
    signal,
    maxStdoutBytes: MAX_GIT_STATUS_BYTES,
  });
  if (res.exitCode !== 0 && !res.truncated) {
    throw new FileRequestError(res.stderr || "Could not read git status.", 500);
  }

  const parsed = parseGitPorcelain(res.stdout, repo.repoRoot, MAX_GIT_STATUS_FILES);
  let branch = parsed.branch;
  if (parsed.detached) {
    const shaRes = await runGit(["rev-parse", "--short", "HEAD"], repo.repoRoot, { signal, maxStdoutBytes: 256 }).catch(() => undefined);
    const sha = shaRes?.exitCode === 0 ? shaRes.stdout.trim() : "";
    branch = sha || "HEAD";
  }

  return {
    isRepo: true,
    repoRoot: repo.repoRoot,
    gitDir: repo.gitDir,
    ...(branch ? { branch } : {}),
    ...(parsed.detached ? { detached: true } : {}),
    ...(parsed.ahead !== undefined ? { ahead: parsed.ahead } : {}),
    ...(parsed.behind !== undefined ? { behind: parsed.behind } : {}),
    files: parsed.files,
    ...(parsed.truncated || res.truncated ? { truncated: true } : {}),
    totalCount: parsed.totalCount,
  };
}

async function normalizeRepoRelativePath(repoRoot: string, rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) throw new FileRequestError("Path is required.", 400);

  let candidate: string;
  if (trimmed.startsWith("~") || isAbsolute(trimmed)) {
    candidate = resolveUserFilePath(trimmed);
  } else {
    candidate = resolve(repoRoot, trimmed);
  }

  let rel = relative(repoRoot, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    const realCandidate = await realpath(candidate).catch(async () => {
      const realParent = await realpath(dirname(candidate)).catch(() => undefined);
      return realParent ? join(realParent, relative(dirname(candidate), candidate)) : undefined;
    });
    if (realCandidate) rel = relative(repoRoot, realCandidate);
  }
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new FileRequestError("Path is outside the git repository.", 403);
  }
  return rel.split(sep).join("/");
}

function isBinaryDiff(raw: string): boolean {
  return /^Binary files .* differ$/m.test(raw) || /^GIT binary patch$/m.test(raw);
}

export async function getGitDiff(
  rawRoot: string,
  rawPath: string,
  options?: { oldPath?: string; signal?: AbortSignal },
): Promise<GitDiffResponse> {
  if (!rawRoot || !rawRoot.trim()) throw new FileRequestError("Repository root is required.", 400);
  if (!rawPath || !rawPath.trim()) throw new FileRequestError("File path is required.", 400);

  const repo = await resolveGitRepo(rawRoot, options?.signal);
  if (!repo) throw new FileRequestError("Directory is not a git repository.", 400);

  const relPath = await normalizeRepoRelativePath(repo.repoRoot, rawPath);
  const absPath = join(repo.repoRoot, relPath);
  let validOldPath: string | undefined;
  if (options?.oldPath?.trim()) {
    try {
      const normalizedOld = await normalizeRepoRelativePath(repo.repoRoot, options.oldPath);
      if (normalizedOld !== relPath) validOldPath = normalizedOld;
    } catch {
      /* Ignore invalid oldPath hint. */
    }
  }

  const [statusRes, headRes, diskStat] = await Promise.all([
    runGit(["status", "--porcelain=v1", "-z", "-uall", "--", ...(validOldPath ? [validOldPath, relPath] : [relPath])], repo.repoRoot, {
      signal: options?.signal,
      maxStdoutBytes: 32 * 1024,
    }),
    runGit(["rev-parse", "--verify", "-q", "HEAD"], repo.repoRoot, {
      signal: options?.signal,
      maxStdoutBytes: 256,
    }),
    lstat(absPath).catch(() => undefined),
  ]);

  const hasHead = headRes.exitCode === 0;
  const parsedStatus = parseGitPorcelain(statusRes.stdout, repo.repoRoot, 8);
  const matchedEntry = parsedStatus.files.find((f) => f.path === relPath);
  const status: GitChangeStatus = matchedEntry?.status ?? (diskStat ? "M" : "D");
  const effectiveOldPath = matchedEntry?.oldPath ?? validOldPath;

  let diffRes: GitRunResult;
  const isUntracked = status === "?";

  if (isUntracked || (!hasHead && diskStat)) {
    if (!diskStat) {
      return {
        path: relPath,
        absPath,
        repoRoot: repo.repoRoot,
        status,
        ...(effectiveOldPath ? { oldPath: effectiveOldPath } : {}),
        binary: false,
        empty: true,
        diff: "",
        truncated: false,
        maxBytes: MAX_GIT_DIFF_BYTES,
        additions: 0,
        deletions: 0,
      };
    }
    diffRes = await runGit(
      ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", "/dev/null", absPath],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES },
    );
    if (diffRes.exitCode > 1 && !diffRes.truncated) {
      throw new FileRequestError(diffRes.stderr || "Could not compute git diff.", 500);
    }
  } else if (!hasHead) {
    diffRes = await runGit(
      ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--", relPath],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES },
    );
    if (diffRes.exitCode !== 0 && !diffRes.truncated) {
      throw new FileRequestError(diffRes.stderr || "Could not compute git diff.", 500);
    }
  } else {
    const pathArgs = effectiveOldPath ? [effectiveOldPath, relPath] : [relPath];
    diffRes = await runGit(
      ["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--", ...pathArgs],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES },
    );
    if (diffRes.exitCode !== 0 && !diffRes.truncated) {
      throw new FileRequestError(diffRes.stderr || "Could not compute git diff.", 500);
    }
  }

  if (isBinaryDiff(diffRes.stdout)) {
    return {
      path: relPath,
      absPath,
      repoRoot: repo.repoRoot,
      status,
      ...(effectiveOldPath ? { oldPath: effectiveOldPath } : {}),
      binary: true,
      empty: false,
      diff: "",
      truncated: false,
      maxBytes: MAX_GIT_DIFF_BYTES,
      additions: 0,
      deletions: 0,
    };
  }

  const parsed = parseUnifiedDiff(diffRes.stdout);
  return {
    path: relPath,
    absPath,
    repoRoot: repo.repoRoot,
    status,
    ...(effectiveOldPath ? { oldPath: effectiveOldPath } : {}),
    binary: false,
    empty: parsed.lines.length === 0,
    diff: diffRes.stdout,
    truncated: diffRes.truncated,
    maxBytes: MAX_GIT_DIFF_BYTES,
    additions: parsed.additions,
    deletions: parsed.deletions,
  };
}
