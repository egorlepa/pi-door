import { realpathSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { open as fsOpen, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FileContentResponse, FileSearchResponse, FileSearchResult, FileTreeEntry, FileTreeResponse, FileWatchEvent,
} from "../shared/files";
import { expandHome, getAgentDir, mapWithConcurrency, trimIncompleteTrailingUtf8 } from "./fs-utils";

export class FileRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export const MAX_FILE_PREVIEW_BYTES = 512 * 1024;
export const MAX_TREE_ENTRIES = 1000;
const TREE_IO_CONCURRENCY = 12;
const MAX_SEARCH_QUERY_LENGTH = 200;
const MAX_SEARCH_RESULTS = 80;
const MAX_SEARCH_VISITED = 8000;
const MAX_SEARCH_DEPTH = 10;
const SEARCH_TIMEOUT_MS = 1500;
const BINARY_PROBE_BYTES = 8192;

const SKIP_SEARCH_DIRS = new Set([
  ".git", "node_modules", ".hg", ".svn", "dist", "build", ".next", ".nuxt",
  "target", "__pycache__", ".venv", "venv", ".cache", ".turbo", ".parcel-cache",
]);

const RASTER_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
};

const EXTRA_MIME: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const CREDENTIAL_FILES = new Set(["auth.json", "mcp-auth.json", "models-store.json"]);

async function assertNotCredentialFile(resolvedPath: string): Promise<void> {
  const agentDir = getAgentDir();
  const realAgentDir = await realpath(agentDir).catch(() => resolve(agentDir));
  const realTarget = await realpath(resolvedPath).catch(() => resolvedPath);
  if (dirname(realTarget) === realAgentDir && CREDENTIAL_FILES.has(basename(realTarget))) {
    throw new FileRequestError("Access to credential file is denied.", 403);
  }
}

function mapFsError(error: unknown, fallbackMessage: string): FileRequestError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new FileRequestError("File or directory not found.", 404);
  if (code === "EACCES" || code === "EPERM") return new FileRequestError("Permission denied.", 403);
  if (code === "ENAMETOOLONG") return new FileRequestError("Path is too long.", 400);
  return new FileRequestError(fallbackMessage, 400);
}

export function resolveUserFilePath(rawPath: string, baseDir?: string): string {
  if (!rawPath || !rawPath.trim() || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new FileRequestError("Invalid file path.");
  }

  let candidate = rawPath;
  const fileUrlCandidate = rawPath.trimStart();
  if (/^file:/i.test(fileUrlCandidate)) {
    try {
      const parsed = new URL(fileUrlCandidate.trim());
      if (parsed.protocol !== "file:") throw new FileRequestError("Unsupported URL scheme.");
      if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
        throw new FileRequestError("Remote file URLs are not supported.");
      }
      candidate = fileURLToPath(parsed);
    } catch (error) {
      if (error instanceof FileRequestError) throw error;
      throw new FileRequestError("Invalid file URL.");
    }
  } else {
    candidate = expandHome(candidate);
  }

  if (isAbsolute(candidate)) return resolve(candidate);

  if (!baseDir?.trim()) throw new FileRequestError("Relative path requires a base directory.");
  const expandedBase = expandHome(baseDir);
  if (!isAbsolute(expandedBase)) throw new FileRequestError("Base directory must be absolute.");
  return resolve(expandedBase, candidate);
}

function isProbablyBinary(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, BINARY_PROBE_BYTES);
  if (len === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < len; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13 && b !== 8 && b !== 27) controlCount++;
  }
  return controlCount / len > 0.1;
}

function detectMime(filePath: string, isBinary: boolean): string {
  const ext = extname(filePath).toLowerCase();
  if (Object.hasOwn(RASTER_IMAGE_MIME, ext)) return RASTER_IMAGE_MIME[ext]!;
  if (Object.hasOwn(EXTRA_MIME, ext)) return EXTRA_MIME[ext]!;
  return isBinary ? "application/octet-stream" : "text/plain; charset=utf-8";
}

function sanitizeDownloadName(name: string): string {
  return name.replace(/[^\x20-\x7e]|["\\;\r\n/]/g, "_") || "file";
}

export async function listFileTree(rawDir: string, includeHidden: boolean): Promise<FileTreeResponse> {
  const target = resolveUserFilePath(rawDir);
  let targetStat;
  try { targetStat = await stat(target); }
  catch (error) { throw mapFsError(error, "Could not inspect directory."); }
  if (!targetStat.isDirectory()) throw new FileRequestError("Path is not a directory.", 400);

  let dirents;
  try { dirents = await readdir(target, { withFileTypes: true }); }
  catch (error) { throw mapFsError(error, "Could not list directory."); }

  const visible = dirents.filter((d) => includeHidden || !d.name.startsWith("."));
  const resolvedItems = await mapWithConcurrency(visible, TREE_IO_CONCURRENCY, async (d): Promise<FileTreeEntry | undefined> => {
    const entryPath = join(target, d.name);
    if (d.isSymbolicLink()) {
      const linkStat = await stat(entryPath).catch(() => undefined);
      if (!linkStat) return { name: d.name, path: entryPath, kind: "file", isSymlink: true, broken: true };
      if (linkStat.isDirectory()) return { name: d.name, path: entryPath, kind: "dir", isSymlink: true };
      if (linkStat.isFile()) return { name: d.name, path: entryPath, kind: "file", isSymlink: true };
      return undefined;
    }
    if (d.isDirectory()) return { name: d.name, path: entryPath, kind: "dir" };
    if (d.isFile()) return { name: d.name, path: entryPath, kind: "file" };
    return undefined;
  });

  const entries = resolvedItems.filter((item): item is FileTreeEntry => item !== undefined);
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  const totalCount = entries.length;
  const truncated = totalCount > MAX_TREE_ENTRIES;
  return {
    path: target,
    entries: truncated ? entries.slice(0, MAX_TREE_ENTRIES) : entries,
    truncated,
    totalCount,
  };
}

function scoreSearchCandidate(tokens: readonly string[], nameLower: string, relLower: string, kind: "dir" | "file"): number | null {
  for (const token of tokens) {
    if (!relLower.includes(token)) return null;
  }
  const full = tokens.join(" ");
  let score = kind === "file" ? 10 : 0;
  if (nameLower === full) score += 1000;
  else if (nameLower.startsWith(full)) score += 700;
  else if (tokens.every((t) => nameLower.includes(t))) score += 500;
  else if (tokens.some((t) => nameLower.includes(t))) score += 300;
  else score += 150;
  const depth = relLower.split("/").length;
  score -= Math.min(depth * 8 + relLower.length * 0.2, 120);
  return score;
}

export async function searchWorkspaceFiles(
  rawRoot: string,
  rawQuery: string,
  includeHidden: boolean,
  signal?: AbortSignal,
): Promise<FileSearchResponse> {
  if (rawQuery.length > MAX_SEARCH_QUERY_LENGTH) throw new FileRequestError("Search query is too long.");
  const root = resolveUserFilePath(rawRoot);
  let realRoot: string;
  try {
    realRoot = await realpath(root);
    const st = await stat(realRoot);
    if (!st.isDirectory()) throw new FileRequestError("Search root is not a directory.", 400);
  } catch (error) {
    if (error instanceof FileRequestError) throw error;
    throw mapFsError(error, "Search root is inaccessible.");
  }

  const query = rawQuery.trim();
  if (!query) return { root, query: "", results: [], truncated: false };
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const queryWantsHidden = includeHidden || tokens.some((t) => t.startsWith(".") || t.includes("/."));
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;

  const visitedDirs = new Set<string>([realRoot]);
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: root, rel: "", depth: 0 }];
  let queueIdx = 0;
  const matches: Array<{ score: number; result: FileSearchResult }> = [];
  let visited = 0;
  let truncated = false;

  while (queueIdx < queue.length) {
    if (signal?.aborted) break;
    if (Date.now() > deadline || visited >= MAX_SEARCH_VISITED) {
      truncated = true;
      break;
    }
    const current = queue[queueIdx++]!;
    if (current.depth > 0) {
      const realDir = await realpath(current.abs).catch(() => undefined);
      if (!realDir || visitedDirs.has(realDir)) continue;
      visitedDirs.add(realDir);
    }
    let dirents;
    try { dirents = await readdir(current.abs, { withFileTypes: true }); }
    catch { continue; }

    for (const d of dirents) {
      if (signal?.aborted) break;
      visited++;
      if (visited >= MAX_SEARCH_VISITED) { truncated = true; break; }

      const name = d.name;
      if (!queryWantsHidden && name.startsWith(".")) continue;
      if (d.isSymbolicLink()) continue;

      const isDir = d.isDirectory();
      const isFile = d.isFile();
      if (!isDir && !isFile) continue;

      const rel = current.rel ? `${current.rel}/${name}` : name;
      const abs = join(current.abs, name);
      const kind: "dir" | "file" = isDir ? "dir" : "file";

      const score = scoreSearchCandidate(tokens, name.toLowerCase(), rel.toLowerCase(), kind);
      if (score !== null) {
        matches.push({ score, result: { name, path: abs, relativePath: rel, kind } });
      }

      if (isDir && current.depth < MAX_SEARCH_DEPTH) {
        const skipHeavy = SKIP_SEARCH_DIRS.has(name) && !tokens.some((t) => t.includes(name.toLowerCase()));
        if (!skipHeavy) queue.push({ abs, rel, depth: current.depth + 1 });
      }
    }
  }

  matches.sort((a, b) => (b.score - a.score) || a.result.relativePath.localeCompare(b.result.relativePath, undefined, { numeric: true, sensitivity: "base" }));
  if (matches.length > MAX_SEARCH_RESULTS) truncated = true;

  return {
    root,
    query,
    results: matches.slice(0, MAX_SEARCH_RESULTS).map((m) => m.result),
    truncated,
  };
}

export async function readFilePreview(rawPath: string, baseDir?: string): Promise<FileContentResponse> {
  const resolved = resolveUserFilePath(rawPath, baseDir);
  await assertNotCredentialFile(resolved);
  let st;
  try { st = await stat(resolved); }
  catch (error) { throw mapFsError(error, "Could not open file."); }

  const name = basename(resolved) || resolved;
  if (st.isDirectory()) return { kind: "dir", path: resolved, name };
  if (!st.isFile()) throw new FileRequestError("Only regular files and directories can be opened.", 400);

  const ext = extname(resolved).toLowerCase();
  if (Object.hasOwn(RASTER_IMAGE_MIME, ext)) {
    return { kind: "image", path: resolved, name, size: st.size, mtimeMs: st.mtimeMs, mimeType: RASTER_IMAGE_MIME[ext]! };
  }

  const toRead = Math.min(st.size, MAX_FILE_PREVIEW_BYTES);
  let bytes = new Uint8Array(0);
  if (toRead > 0) {
    let handle;
    try {
      handle = await fsOpen(resolved, "r");
      const buf = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, offset);
    } catch (error) {
      throw mapFsError(error, "Could not read file.");
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  if (isProbablyBinary(bytes)) {
    return { kind: "binary", path: resolved, name, size: st.size, mtimeMs: st.mtimeMs, mimeType: detectMime(resolved, true) };
  }

  const truncated = st.size > bytes.byteLength;
  const cleanBytes = truncated ? trimIncompleteTrailingUtf8(bytes) : bytes;
  const content = new TextDecoder("utf-8", { fatal: false }).decode(cleanBytes);
  const lineCount = content.length === 0 ? 0 : content.split("\n").length;

  if (ext === ".svg") {
    return {
      kind: "svg",
      path: resolved,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mimeType: "image/svg+xml",
      content,
      truncated,
      lineCount,
      maxBytes: MAX_FILE_PREVIEW_BYTES,
    };
  }

  return {
    kind: "text",
    path: resolved,
    name,
    size: st.size,
    mtimeMs: st.mtimeMs,
    content,
    truncated,
    lineCount,
    maxBytes: MAX_FILE_PREVIEW_BYTES,
  };
}

export async function openRawFileResponse(
  rawPath: string,
  baseDir: string | undefined,
  download: boolean,
  baseHeaders: Record<string, string>,
): Promise<Response> {
  const resolved = resolveUserFilePath(rawPath, baseDir);
  await assertNotCredentialFile(resolved);
  let st;
  try { st = await stat(resolved); }
  catch (error) { throw mapFsError(error, "Could not open file."); }
  if (!st.isFile()) throw new FileRequestError("Only regular files can be served.", 400);

  const ext = extname(resolved).toLowerCase();
  const isPreviewableImage = Object.hasOwn(RASTER_IMAGE_MIME, ext) || ext === ".svg";
  const mimeType = isPreviewableImage
    ? (ext === ".svg" ? "image/svg+xml" : RASTER_IMAGE_MIME[ext]!)
    : detectMime(resolved, true);

  const headers: Record<string, string> = {
    ...baseHeaders,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": mimeType,
  };

  if (download || !isPreviewableImage) {
    const safeName = sanitizeDownloadName(basename(resolved));
    headers["Content-Disposition"] = `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(basename(resolved) || "file")}`;
  }

  return new Response(Bun.file(resolved), { headers });
}

const MAX_WATCHED_DIRS = 64;
const MAX_GLOBAL_WATCHED_DIRS = 256;
const WATCH_DEBOUNCE_MS = 120;

interface WatchedDirBucket {
  treeDirs: Set<string>;
  filesByBase: Map<string, Set<string>>;
}

interface DirSubscriber {
  bucket: WatchedDirBucket;
  notify: (bucket: WatchedDirBucket, eventType: string, filename: string | null) => void;
}

interface SharedDirWatcher {
  watcher: FSWatcher;
  subscribers: Set<DirSubscriber>;
}

const globalWatchers = new Map<string, SharedDirWatcher>();

export function getActiveWatchedDirCount(): number {
  return globalWatchers.size;
}

function tryRealpath(p: string): string {
  try { return realpathSync(p); }
  catch { return p; }
}

/**
 * Watches a bounded set of non-recursive directories and specific files (via their parent directories)
 * using OS filesystem notifications. Physical directory watchers are deduplicated across all
 * concurrent subscribers and capped process-wide.
 */
export function subscribeFileWatch(
  rawDirs: readonly string[],
  rawFiles: readonly string[],
  emit: (event: FileWatchEvent) => void,
): () => void {
  const buckets = new Map<string, WatchedDirBucket>();

  const getBucket = (physicalDir: string): WatchedDirBucket | undefined => {
    let bucket = buckets.get(physicalDir);
    if (!bucket) {
      if (buckets.size >= MAX_WATCHED_DIRS) return undefined;
      bucket = { treeDirs: new Set(), filesByBase: new Map() };
      buckets.set(physicalDir, bucket);
    }
    return bucket;
  };

  const registerFileInDir = (physicalDir: string, fileName: string, logicalFile: string) => {
    const bucket = getBucket(physicalDir);
    if (!bucket) return;
    let set = bucket.filesByBase.get(fileName);
    if (!set) bucket.filesByBase.set(fileName, set = new Set());
    set.add(logicalFile);
  };

  for (const raw of rawDirs) {
    let resolved: string;
    try { resolved = resolveUserFilePath(raw); }
    catch { continue; }
    const bucket = getBucket(tryRealpath(resolved));
    bucket?.treeDirs.add(raw);
  }

  for (const raw of rawFiles) {
    let resolved: string;
    try { resolved = resolveUserFilePath(raw); }
    catch { continue; }
    const parent = dirname(resolved);
    const name = basename(resolved);
    if (!name) continue;
    registerFileInDir(tryRealpath(parent), name, raw);
    const realTarget = tryRealpath(resolved);
    if (realTarget !== resolved) {
      const realParent = dirname(realTarget);
      const realName = basename(realTarget);
      if (realName) registerFileInDir(tryRealpath(realParent), realName, raw);
    }
  }

  let closed = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const dirtyDirs = new Set<string>();
  const dirtyFiles = new Set<string>();
  const subscriptions: Array<[string, DirSubscriber]> = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    dirtyDirs.clear();
    dirtyFiles.clear();
    for (const [physicalDir, sub] of subscriptions) {
      const entry = globalWatchers.get(physicalDir);
      if (!entry) continue;
      entry.subscribers.delete(sub);
      if (entry.subscribers.size === 0) {
        globalWatchers.delete(physicalDir);
        try { entry.watcher.close(); } catch { /* ignore */ }
      }
    }
    subscriptions.length = 0;
  };

  const flush = () => {
    flushTimer = undefined;
    if (closed || (dirtyDirs.size === 0 && dirtyFiles.size === 0)) return;
    const payload: FileWatchEvent = {
      ...(dirtyDirs.size > 0 ? { dirs: [...dirtyDirs] } : {}),
      ...(dirtyFiles.size > 0 ? { files: [...dirtyFiles] } : {}),
    };
    dirtyDirs.clear();
    dirtyFiles.clear();
    try {
      emit(payload);
    } catch {
      cleanup();
    }
  };

  const scheduleFlush = () => {
    if (closed || flushTimer !== undefined) return;
    flushTimer = setTimeout(flush, WATCH_DEBOUNCE_MS);
  };

  const notify = (bucket: WatchedDirBucket, eventType: string, filename: string | null) => {
    if (closed) return;
    let changed = false;
    if (bucket.treeDirs.size > 0 && eventType === "rename") {
      for (const dir of bucket.treeDirs) dirtyDirs.add(dir);
      changed = true;
    }
    if (bucket.filesByBase.size > 0) {
      if (filename && filename.length > 0) {
        const matched = bucket.filesByBase.get(filename);
        if (matched) {
          for (const f of matched) dirtyFiles.add(f);
          changed = true;
        }
      } else {
        for (const set of bucket.filesByBase.values()) {
          for (const f of set) dirtyFiles.add(f);
        }
        changed = true;
      }
    }
    if (changed) scheduleFlush();
  };

  for (const [physicalDir, bucket] of buckets) {
    let entry = globalWatchers.get(physicalDir);
    if (!entry) {
      if (globalWatchers.size >= MAX_GLOBAL_WATCHED_DIRS) continue;
      try {
        const watcher = fsWatch(physicalDir, { persistent: false }, (eventType, filename) => {
          const current = globalWatchers.get(physicalDir);
          if (!current) return;
          const name = typeof filename === "string" && filename.length > 0 ? filename : null;
          for (const s of [...current.subscribers]) {
            s.notify(s.bucket, eventType, name);
          }
        });
        entry = { watcher, subscribers: new Set() };
        const createdEntry = entry;
        watcher.on("error", () => {
          const current = globalWatchers.get(physicalDir);
          if (current === createdEntry) {
            globalWatchers.delete(physicalDir);
          }
          try { watcher.close(); } catch { /* ignore */ }
        });
        globalWatchers.set(physicalDir, entry);
      } catch {
        /* Ignore unreadable or vanished directory. */
        continue;
      }
    }
    const sub: DirSubscriber = { bucket, notify };
    entry.subscribers.add(sub);
    subscriptions.push([physicalDir, sub]);
  }

  return cleanup;
}
