import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "target", "__pycache__", ".venv"]);
const CACHE_TTL_MS = 5_000;
const MAX_WALK_FILES = 5_000;
const MAX_WALK_ENTRIES = 20_000;
const RESULT_LIMIT = 20;

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isWorkspacePath(file: string): boolean {
  return !/[\x00-\x1f\x7f]/.test(file) && file.split("/").every(
    (part) => part && part !== "." && part !== ".." && !IGNORED_DIRS.has(part),
  );
}

function matchRank(file: string, query: string): number {
  const name = file.slice(file.lastIndexOf("/") + 1);
  if (name.startsWith(query)) return 0;
  if (file.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (file.includes(query)) return 3;
  let index = 0;
  for (const char of query) {
    index = file.indexOf(char, index);
    if (index < 0) return Infinity;
    index++;
  }
  return 4;
}

export function rankWorkspaceFiles(files: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  return files
    .map((file) => ({ file, rank: matchRank(file.toLowerCase(), needle) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank || comparePaths(a.file, b.file))
    .slice(0, RESULT_LIMIT)
    .map(({ file }) => file);
}

async function walkFiles(cwd: string): Promise<string[]> {
  const files: string[] = [];
  const dirs = [""];
  let remaining = MAX_WALK_ENTRIES;
  for (const dir of dirs) {
    const entries = await readdir(join(cwd, dir), { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => comparePaths(a.name, b.name));
    for (const entry of entries) {
      if (remaining-- === 0 || files.length === MAX_WALK_FILES) return files;
      if (!isWorkspacePath(entry.name)) continue;
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) dirs.push(relative);
      else if (entry.isFile()) files.push(relative);
    }
  }
  return files;
}

async function listWorkspaceFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await git("git", [
      "ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-t", "-z",
      ...Array.from(IGNORED_DIRS, (name) => `--exclude=${name}/`), "--", ".",
    ], { cwd, timeout: 2_000, maxBuffer: 4 * 1024 * 1024 });
    const files = new Set<string>();
    const deleted = new Set<string>();
    for (const entry of stdout.split("\0")) {
      const file = entry.slice(2);
      if (entry.startsWith("R ")) deleted.add(file);
      else if (isWorkspacePath(file)) files.add(file);
    }
    for (const file of deleted) files.delete(file);
    return [...files];
  } catch {
    return walkFiles(cwd);
  }
}

const cache = new Map<string, { files: Promise<string[]>; expiresAt: number }>();

export async function searchWorkspaceFiles(cwd: string, query: string): Promise<string[]> {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  let entry = cache.get(cwd);
  if (!entry) {
    entry = { files: listWorkspaceFiles(cwd), expiresAt: Infinity };
    cache.set(cwd, entry);
    const pending = entry;
    void pending.files.then(
      () => { pending.expiresAt = Date.now() + CACHE_TTL_MS; },
      () => { cache.delete(cwd); },
    );
  }
  return rankWorkspaceFiles(await entry.files, query);
}
