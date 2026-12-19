import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  parseGitPorcelain, parseUnifiedDiff,
  type GitChangeStatus, type GitDiffResponse, type GitStatusResponse,
} from "../shared/git";
import { FileRequestError, resolveUserFilePath } from "./files";
import { trimIncompleteTrailingUtf8 } from "./fs-utils";

export const MAX_GIT_STATUS_FILES = 500;
export const MAX_GIT_DIFF_BYTES = 512 * 1024;
const MAX_GIT_STATUS_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

const BASE_GIT_ARGS = [
  "--no-optional-locks",
  "-c", "core.quotepath=false",
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "core.hooksPath=/dev/null",
  "-c", "diff.external=",
  "-c", "core.sshCommand=false",
] as const;

interface GitRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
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
  options?: { signal?: AbortSignal; maxStdoutBytes?: number; extraConfigArgs?: readonly string[] },
): Promise<GitRunResult> {
  if (options?.signal?.aborted) {
    throw new FileRequestError("Request aborted.", 499);
  }
  const maxStdoutBytes = options?.maxStdoutBytes ?? MAX_GIT_STATUS_BYTES;

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["git", ...BASE_GIT_ARGS, ...(options?.extraConfigArgs ?? []), ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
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

async function getDisabledFilterArgs(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
  const res = await runGit(["config", "--null", "--name-only", "--get-regexp", "^filter\\."], repoRoot, {
    signal,
    maxStdoutBytes: 64 * 1024,
  });
  if (res.exitCode === 1) return [];
  if (res.exitCode !== 0 && !res.truncated) {
    throw new FileRequestError(res.stderr || "Could not inspect git config.", 500);
  }
  const names = new Set<string>();
  for (const key of res.stdout.split("\0")) {
    if (!key) continue;
    const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (match?.[1]) names.add(match[1]);
  }
  const args: string[] = [];
  for (const name of names) {
    args.push(
      "-c", `filter.${name}.clean=`,
      "-c", `filter.${name}.smudge=`,
      "-c", `filter.${name}.process=`,
      "-c", `filter.${name}.required=false`,
    );
  }
  return args;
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

  const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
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

  const filterArgs = await getDisabledFilterArgs(repo.repoRoot, signal);
  const res = await runGit(["status", "--porcelain=v1", "-z", "-b", "-uall"], repo.repoRoot, {
    signal,
    maxStdoutBytes: MAX_GIT_STATUS_BYTES,
    extraConfigArgs: filterArgs,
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

function isOutsideRepo(rel: string): boolean {
  return !rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

async function normalizeRepoRelativePath(repoRoot: string, rawPath: string): Promise<string> {
  if (!rawPath || rawPath.trim().length === 0 || rawPath.includes("\0")) {
    throw new FileRequestError("Path is required.", 400);
  }

  let candidate: string;
  if (rawPath.startsWith("~") || isAbsolute(rawPath)) {
    candidate = resolveUserFilePath(rawPath);
  } else {
    candidate = resolve(repoRoot, rawPath);
  }

  let rel = relative(repoRoot, candidate);
  if (isOutsideRepo(rel)) {
    const realCandidate = await realpath(candidate).catch(async () => {
      const realParent = await realpath(dirname(candidate)).catch(() => undefined);
      return realParent ? join(realParent, relative(dirname(candidate), candidate)) : undefined;
    });
    if (realCandidate) rel = relative(repoRoot, realCandidate);
  }
  if (isOutsideRepo(rel)) {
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

  const filterArgs = await getDisabledFilterArgs(repo.repoRoot, options?.signal);
  const [statusRes, headRes, diskStat] = await Promise.all([
    runGit(["status", "--porcelain=v1", "-z", "-uall", "--", ...(validOldPath ? [validOldPath, relPath] : [relPath])], repo.repoRoot, {
      signal: options?.signal,
      maxStdoutBytes: 32 * 1024,
      extraConfigArgs: filterArgs,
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
  let status: GitChangeStatus = matchedEntry?.status ?? (diskStat ? "M" : "D");
  let effectiveOldPath = matchedEntry?.oldPath ?? validOldPath;

  if (hasHead && status === "A" && !effectiveOldPath) {
    const fullStatusRes = await runGit(["status", "--porcelain=v1", "-z"], repo.repoRoot, {
      signal: options?.signal,
      maxStdoutBytes: MAX_GIT_STATUS_BYTES,
      extraConfigArgs: filterArgs,
    });
    if (fullStatusRes.exitCode === 0 || fullStatusRes.truncated) {
      const fullParsed = parseGitPorcelain(fullStatusRes.stdout, repo.repoRoot, Number.MAX_SAFE_INTEGER);
      const fullEntry = fullParsed.files.find((f) => f.path === relPath);
      if (fullEntry?.oldPath) {
        status = fullEntry.status;
        effectiveOldPath = fullEntry.oldPath;
      }
    }
  }

  let diffRes: GitRunResult;
  const isUntracked = status === "?";

  if (diskStat?.isDirectory() && (isUntracked || !hasHead || !matchedEntry)) {
    throw new FileRequestError("Cannot diff a directory.", 400);
  }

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
    if (diskStat.isDirectory()) {
      throw new FileRequestError("Cannot diff a directory.", 400);
    }
    if (!diskStat.isFile() && !diskStat.isSymbolicLink()) {
      throw new FileRequestError("Cannot diff non-regular file.", 400);
    }
    diffRes = await runGit(
      ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", "/dev/null", absPath],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES, extraConfigArgs: filterArgs },
    );
    if (diffRes.exitCode > 1 && !diffRes.truncated) {
      throw new FileRequestError(diffRes.stderr || "Could not compute git diff.", 500);
    }
  } else if (!hasHead) {
    diffRes = await runGit(
      ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--", relPath],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES, extraConfigArgs: filterArgs },
    );
    if (diffRes.exitCode !== 0 && !diffRes.truncated) {
      throw new FileRequestError(diffRes.stderr || "Could not compute git diff.", 500);
    }
  } else {
    const pathArgs = effectiveOldPath ? [effectiveOldPath, relPath] : [relPath];
    diffRes = await runGit(
      ["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--", ...pathArgs],
      repo.repoRoot,
      { signal: options?.signal, maxStdoutBytes: MAX_GIT_DIFF_BYTES, extraConfigArgs: filterArgs },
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
