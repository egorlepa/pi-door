import { createHash, randomUUID } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip, gzipSync, constants as zlibConstants } from "node:zlib";
import { MAX_IMAGES_PER_MESSAGE, MAX_MESSAGE_CHARS, MAX_REQUEST_BYTES, type ImageContent, type ServerEvent, type SessionAction, type SubagentItem, type SubagentViewMeta } from "../shared/protocol";
import { listSavedSessions } from "./catalog";
import { appendSessionLifecycle, getSubagentsDirForSessionFile, readArchivedSessionSnapshot, readSubagentRegistry, type ArchivedSessionSnapshot } from "./sessions";
import {
  clampThinkingLevel, isSessionId, scoreScopeMatch, shortenPath,
  type DraftModelsResponse, type FolderEntry, type FolderListing, type FolderSearchResponse,
  type ScopesResponse, type SessionAttention, type SessionRecord, type SessionSummary, type WebBootstrapData,
} from "../shared/client";
import { FileRequestError, listFileTree, openRawFileResponse, readFilePreview, searchWorkspaceFiles, subscribeFileWatch } from "./files";
import { getGitDiff, getGitStatus } from "./git";
import { expandHome, isFsRoot, lruSet, mapWithConcurrency } from "./fs-utils";
import { loadDraftModels, supportedThinkingLevels } from "./models";
import { loadScopesCatalog, resolveSessionScope } from "./scopes";
import { PushService, PushStorageError, type PushSender } from "./push";
import { WebSession, type SessionNotification } from "./session";

interface Options {
  stateDir?: string; port?: number; piPath?: string; lanHost?: string; allowedHosts?: string[];
  idleTimeoutMs?: number; emptyIdleTimeoutMs?: number; scavengeIntervalMs?: number; heartbeatIntervalMs?: number;
  tlsCert?: string; tlsKey?: string; pushFile?: string; pushSender?: PushSender;
  buildAssets?: () => Promise<SharedWebAssets>;
}
interface StartingWorker { ready: Promise<WebSession>; stop?: () => Promise<void>; }
type ByteBody = Uint8Array<ArrayBuffer>;
export interface PreparedAsset { body: ByteBody; gzip?: ByteBody; hash?: string; immutable?: boolean; headers: Record<string, string>; }
export interface SharedWebAssets { javascriptAsset: PreparedAsset; staticAssets: Map<string, PreparedAsset>; templateParts: string[]; }
class RequestError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

const MAX_RETAINED_CHUNKS = 64;
const STATIC_ASSET_SPECS: ReadonlyArray<[string, string, Record<string, string>?]> = [
  ["/manifest.json", "application/manifest+json; charset=utf-8"],
  ["/sw.js", "text/javascript; charset=utf-8", { "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" }],
  ["/icons/icon.svg", "image/svg+xml"],
  ["/icons/icon-192.png", "image/png"],
  ["/icons/icon-512.png", "image/png"],
  ["/icons/icon-maskable-512.png", "image/png"],
  ["/icons/badge-96.png", "image/png"],
];
const MAX_BOOTSTRAP_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_BOOTSTRAP_JSON_BYTES = 1024 * 1024;
const MAX_ARCHIVED_SNAPSHOT_FILE_BYTES = 32 * 1024 * 1024;
const SSE_HIGH_WATER_MARK_BYTES = 4 * 1024 * 1024;
const SSE_INIT_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const SSE_INIT_MIN_DESIRED_SIZE = SSE_HIGH_WATER_MARK_BYTES - SSE_INIT_MAX_BUFFERED_BYTES;
const COMPRESSIBLE_ASSET_PATHS = new Set(["/manifest.json", "/sw.js", "/icons/icon.svg"]);
const SESSION_PAGE_RE = /^\/sessions\/([A-Za-z0-9_-]{1,128})(?:\/subagents\/([A-Za-z0-9_-]{1,128}))?$/;
const SESSION_API_RE = /^\/api\/sessions\/([^/]+)\/(?:(events|action|archive|reopen|seen|snapshot)|images\/([0-9a-f]{32}))$/;
const SUBAGENT_API_RE = /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/(events|snapshot)$/;
const FOLDER_IO_CONCURRENCY = 12;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_EMPTY_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_SCAVENGE_INTERVAL_MS = 60_000;
const LAN_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16_000, 32_000];
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const TEMPLATE_MARKERS = [
  "<title>Pi Door</title>", `<script type="module" blocking="render"`,
  `<div id="workspace">`, `<main id="conversation" hidden>`, `<main id="draft-stage" aria-label="New session">`,
] as const;

const gzipBytes = (input: ByteBody | Buffer): ByteBody => gzipSync(input) as unknown as ByteBody;
const contentHash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 12);
const errMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const serializeBootstrapJson = (data: WebBootstrapData): string =>
  JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

function exceedsJsonSizeEstimate(value: unknown, limit: number): boolean {
  let bytes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) bytes += 4;
    else if (typeof current === "string") bytes += current.length + 2;
    else if (typeof current === "number" || typeof current === "boolean") bytes += 8;
    else if (Array.isArray(current)) {
      bytes += current.length + 2;
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
    } else if (typeof current === "object") {
      bytes += 2;
      for (const key in current as Record<string, unknown>) {
        bytes += key.length + 4;
        stack.push((current as Record<string, unknown>)[key]);
        if (bytes > limit) return true;
      }
    }
    if (bytes > limit) return true;
  }
  return false;
}
const makeAsset = (body: ByteBody, contentType: string, immutable = false): PreparedAsset => ({
  body, gzip: gzipBytes(body), ...(immutable ? { immutable: true } : { hash: contentHash(body) }),
  headers: { ...HEADERS, "Content-Type": contentType },
});

function splitTemplate(source: string): string[] {
  const parts: string[] = [];
  let rest = source;
  for (const marker of TEMPLATE_MARKERS) {
    const index = rest.indexOf(marker);
    if (index < 0) throw new Error(`Missing workspace.html marker: ${marker}`);
    parts.push(rest.slice(0, index));
    rest = rest.slice(index + marker.length);
  }
  return [...parts, rest];
}

async function buildWebAssets(): Promise<SharedWebAssets> {
  const [jsBundle, cssBundle, rawHtml, staticEntries] = await Promise.all([
    Bun.build({
      entrypoints: [fileURLToPath(new URL("./browser.ts", import.meta.url))],
      target: "browser", minify: true, splitting: true, publicPath: "/assets/",
      naming: { entry: "browser.[ext]", chunk: "chunk-[hash].[ext]" },
    }),
    Bun.build({ entrypoints: [fileURLToPath(new URL("./app.css", import.meta.url))], minify: true }),
    Bun.file(new URL("./workspace.html", import.meta.url)).text(),
    Promise.all(STATIC_ASSET_SPECS.map(async ([assetPath, contentType, extra]) => {
      const file = Bun.file(new URL(`.${assetPath}`, import.meta.url));
      const body = new Uint8Array(await file.arrayBuffer());
      return [assetPath, {
        body,
        ...(COMPRESSIBLE_ASSET_PATHS.has(assetPath) ? { gzip: gzipBytes(body) } : {}),
        hash: contentHash(body),
        headers: { ...HEADERS, "Content-Type": contentType, ...extra },
      }] as const;
    })),
  ]);
  if (!jsBundle.success || jsBundle.outputs.length === 0) throw new Error(jsBundle.logs.map(String).join("\n") || "Browser build failed.");
  if (!cssBundle.success || !cssBundle.outputs[0]) throw new Error(cssBundle.logs.map(String).join("\n") || "CSS build failed.");
  const staticAssets = new Map<string, PreparedAsset>(staticEntries);
  const cssAsset = makeAsset(new Uint8Array(await cssBundle.outputs[0].arrayBuffer()), "text/css; charset=utf-8");
  staticAssets.set("/app.css", cssAsset);
  let javascriptAsset: PreparedAsset | undefined;
  for (const output of jsBundle.outputs) {
    const name = basename(output.path);
    const bytes = new Uint8Array(await output.arrayBuffer());
    if (output.kind === "entry-point" || name === "browser.js") javascriptAsset = makeAsset(bytes, "text/javascript; charset=utf-8");
    else staticAssets.set(`/assets/${name}`, makeAsset(bytes, name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", true));
  }
  if (!javascriptAsset) throw new Error("Browser build did not emit an entry point.");
  const versionedHtml = rawHtml.replace(`href="/app.css"`, `href="/app.css?v=${cssAsset.hash}"`).replace(`src="/browser.js"`, `src="/browser.js?v=${javascriptAsset.hash}"`);
  return { javascriptAsset, staticAssets, templateParts: splitTemplate(versionedHtml) };
}

function mergeRetainedChunks(previous: SharedWebAssets, next: SharedWebAssets): SharedWebAssets {
  const staticAssets = new Map<string, PreparedAsset>();
  const retained: Array<[string, PreparedAsset]> = [];
  for (const [assetPath, asset] of previous.staticAssets) {
    if (asset.immutable && !next.staticAssets.has(assetPath)) retained.push([assetPath, asset]);
  }
  for (const [assetPath, asset] of retained.slice(-MAX_RETAINED_CHUNKS)) staticAssets.set(assetPath, asset);
  for (const [assetPath, asset] of next.staticAssets) staticAssets.set(assetPath, asset);
  return { javascriptAsset: next.javascriptAsset, staticAssets, templateParts: next.templateParts };
}

let sharedAssetsPromise: Promise<SharedWebAssets> | undefined;
function getSharedWebAssets(): Promise<SharedWebAssets> {
  return sharedAssetsPromise ??= buildWebAssets().catch((err) => { sharedAssetsPromise = undefined; throw err; });
}

function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding");
  if (!header) return false;
  for (const part of header.split(",")) {
    const [encoding, ...params] = part.trim().toLowerCase().split(";");
    if (encoding?.trim() !== "gzip") continue;
    const qParam = params.find((p) => p.trim().startsWith("q="));
    if (!qParam) return true;
    const q = Number(qParam.trim().slice(2));
    if (Number.isFinite(q) && q > 0) return true;
  }
  return false;
}

function absoluteFolderPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new RequestError("Enter a folder path.");
  const path = expandHome(value);
  if (!isAbsolute(path)) throw new RequestError("Enter an absolute path or a path starting with ~/.");
  return path;
}

async function canonicalDirectory(value: unknown): Promise<string> {
  const canonical = await realpath(absoluteFolderPath(value)).catch(() => undefined);
  if (!canonical || !(await stat(canonical).catch(() => undefined))?.isDirectory()) {
    throw new RequestError("That folder does not exist or is inaccessible.");
  }
  return canonical;
}

const isDirPath = async (p: string): Promise<boolean> => Boolean((await stat(p).catch(() => undefined))?.isDirectory());

async function inspectDirChild(parent: string, name: string, isSymlink: boolean, scopesByPath: Map<string, string>) {
  const childPath = join(parent, name);
  const [gitStat, realChild] = await Promise.all([
    stat(join(childPath, ".git")).catch(() => undefined),
    isSymlink ? realpath(childPath).catch(() => childPath) : childPath,
  ]);
  const scopeLabel = scopesByPath.get(realChild);
  return {
    realChild,
    entry: { name, path: childPath, ...(gitStat ? { isGit: true } : {}), ...(scopeLabel ? { scopeLabel } : {}) } as FolderEntry,
  };
}

async function listFolders(input: string, complete: boolean): Promise<FolderListing> {
  const typed = absoluteFolderPath(input);
  const partial = complete && input !== "~" && !input.endsWith(sep) && !input.endsWith("/") && dirname(typed) !== typed;
  const prefix = partial ? basename(typed).toLowerCase() : "";
  const path = await canonicalDirectory(partial ? dirname(typed) : typed);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => { throw new RequestError("Could not list that folder."); });
  const candidates = entries
    .filter(({ name }) => name.toLowerCase().startsWith(prefix) && (!name.startsWith(".") || prefix.startsWith(".")))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const dirSymlinks = new Set(
    (await mapWithConcurrency(candidates.filter((e) => e.isSymbolicLink()), FOLDER_IO_CONCURRENCY, async (e) =>
      (await isDirPath(join(path, e.name))) ? e.name : undefined)).filter((n): n is string => Boolean(n)),
  );
  const matchedDirs: Array<{ name: string; isSymlink: boolean }> = [];
  for (const entry of candidates) {
    const isSymlink = entry.isSymbolicLink();
    if (entry.isDirectory() || (isSymlink && dirSymlinks.has(entry.name))) {
      matchedDirs.push({ name: entry.name, isSymlink });
      if (matchedDirs.length > 100) break;
    }
  }
  const scopesByPath = new Map(loadScopesCatalog().scopes.map((s) => [s.path, s.label]));
  const directories = await mapWithConcurrency(matchedDirs.slice(0, 100), FOLDER_IO_CONCURRENCY, async (item) =>
    (await inspectDirChild(path, item.name, item.isSymlink, scopesByPath)).entry);
  const ancestors: FolderEntry[] = [];
  for (let current = path;; current = dirname(current)) {
    ancestors.unshift({ name: basename(current) || current, path: current });
    if (dirname(current) === current) break;
  }
  return { path, ancestors, directories, truncated: matchedDirs.length > 100 };
}

const FOLDER_SEARCH_MAX_QUERY_LENGTH = 200;
const FOLDER_SEARCH_MAX_VISITED = 500;
const FOLDER_SEARCH_MAX_CHILDREN_PER_DIR = 500;
const FOLDER_SEARCH_MAX_INSPECTED = 2000;
const FOLDER_SEARCH_MAX_RESULTS = 25;
const FOLDER_SEARCH_SKIP_DIRS = new Set([
  "node_modules", ".git", "target", "dist", "build", "vendor",
  "__pycache__", ".venv", "venv", ".next", ".nuxt", "coverage",
]);

async function searchFolders(query: string, extraRoots: readonly string[], signal?: AbortSignal): Promise<FolderSearchResponse> {
  if (query.length > FOLDER_SEARCH_MAX_QUERY_LENGTH) throw new RequestError("Search query is too long.");
  const trimmed = query.trim();
  if (!trimmed) return { query: "", directories: [], truncated: false };
  const includeHidden = trimmed.split(/\s+/).some((t) => t.startsWith(".") || t.includes("/.") || t.includes("\\."));
  const catalog = loadScopesCatalog();
  const scopesByPath = new Map(catalog.scopes.map((s) => [s.path, s.label]));
  const home = catalog.home;
  const empty = (): FolderSearchResponse => ({ query: trimmed, directories: [], truncated: false });

  type Task = { dir: string; depth: number; maxDepth: number };
  const priorityQueue: Task[] = [];
  const rootMaxDepth = new Map<string, number>();
  const enqueuePriority = (dir: string, maxDepth: number) => {
    if (!dir || isFsRoot(dir)) return;
    const existing = rootMaxDepth.get(dir);
    if (existing !== undefined) {
      if (maxDepth > existing) {
        rootMaxDepth.set(dir, maxDepth);
        const item = priorityQueue.find((e) => e.dir === dir && e.depth === 0);
        if (item) item.maxDepth = maxDepth;
      }
      return;
    }
    rootMaxDepth.set(dir, maxDepth);
    priorityQueue.push({ dir, depth: 0, maxDepth });
  };
  for (const scope of catalog.scopes) if (scope.path !== home && !isFsRoot(scope.path)) enqueuePriority(scope.path, 5);
  for (const scope of catalog.scopes) {
    if (scope.path === home || isFsRoot(scope.path)) continue;
    const parent = dirname(scope.path);
    if (parent !== home && !isFsRoot(parent)) enqueuePriority(parent, 4);
  }
  for (const rawRoot of extraRoots.slice(0, 8)) {
    if (signal?.aborted) return empty();
    const canonical = await canonicalDirectory(rawRoot).catch(() => undefined);
    if (canonical && canonical !== home && !isFsRoot(canonical)) enqueuePriority(canonical, 3);
  }
  const homeQueue: Task[] = home && !isFsRoot(home) && !rootMaxDepth.has(home) ? [{ dir: home, depth: 0, maxDepth: 3 }] : [];

  const scanned = new Set<string>();
  const seenCandidates = new Set<string>();
  const matches: Array<{ entry: FolderEntry; score: number; depth: number }> = [];
  let inspectedCount = 0;
  let truncated = false;

  const scanDirectory = async (task: Task) => {
    const realDir = task.depth === 0 ? await realpath(task.dir).catch(() => task.dir) : task.dir;
    if (scanned.has(realDir)) return [];
    scanned.add(realDir);
    if (task.depth === 0 && await stat(join(realDir, ".git")).catch(() => undefined)) return [];
    const entries = await readdir(realDir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return [];
    const filtered = entries.filter((e) => (includeHidden || !e.name.startsWith(".")) && !FOLDER_SEARCH_SKIP_DIRS.has(e.name));
    const remainingBudget = FOLDER_SEARCH_MAX_INSPECTED - inspectedCount;
    if (remainingBudget <= 0) { truncated = true; return []; }
    const childLimit = Math.min(FOLDER_SEARCH_MAX_CHILDREN_PER_DIR, remainingBudget);
    const batch = filtered.length > childLimit ? filtered.slice(0, childLimit) : filtered;
    if (filtered.length > childLimit) truncated = true;
    inspectedCount += batch.length;
    const inspected = await mapWithConcurrency(batch, FOLDER_IO_CONCURRENCY, async (entry) => {
      const isSymlink = entry.isSymbolicLink();
      if (!entry.isDirectory() && !(isSymlink && await isDirPath(join(realDir, entry.name)))) return undefined;
      const { realChild, entry: dirEntry } = await inspectDirChild(realDir, entry.name, isSymlink, scopesByPath);
      return { realChild, entry: dirEntry, depth: task.depth, maxDepth: task.maxDepth };
    });
    return inspected.filter((item): item is NonNullable<typeof item> => item !== undefined);
  };

  const drainQueue = async (queue: Task[]): Promise<boolean> => {
    for (let head = 0; head < queue.length;) {
      if (signal?.aborted) return false;
      const remaining = FOLDER_SEARCH_MAX_VISITED - scanned.size;
      if (remaining <= 0 || inspectedCount >= FOLDER_SEARCH_MAX_INSPECTED) { truncated = true; return true; }
      const wave = queue.slice(head, head + Math.min(FOLDER_IO_CONCURRENCY, remaining));
      head += wave.length;
      for (const inspected of await mapWithConcurrency(wave, FOLDER_IO_CONCURRENCY, scanDirectory)) {
        for (const item of inspected) {
          if (seenCandidates.has(item.realChild)) continue;
          seenCandidates.add(item.realChild);
          const { entry } = item;
          const shortPath = shortenPath(entry.path, home);
          const nameScore = scoreScopeMatch(trimmed, entry.name, entry.path, shortPath);
          const labelScore = entry.scopeLabel ? scoreScopeMatch(trimmed, entry.scopeLabel, entry.path, shortPath) : null;
          const score = nameScore === null ? labelScore : labelScore === null ? nameScore : Math.min(nameScore, labelScore);
          if (score !== null) matches.push({ entry, score, depth: item.depth + 1 });
          if (item.depth + 1 < item.maxDepth && !entry.isGit && !scanned.has(item.realChild)) {
            queue.push({ dir: item.realChild, depth: item.depth + 1, maxDepth: item.maxDepth });
          }
        }
      }
    }
    return true;
  };

  if (!(await drainQueue(priorityQueue)) || (!truncated && !(await drainQueue(homeQueue)))) return empty();
  matches.sort((a, b) =>
    (Math.floor(a.score / 10) - Math.floor(b.score / 10))
    || ((a.entry.isGit ? 0 : 1) - (b.entry.isGit ? 0 : 1))
    || (a.score - b.score)
    || (a.depth - b.depth)
    || (a.entry.path.length - b.entry.path.length)
    || a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true }));
  if (matches.length > FOLDER_SEARCH_MAX_RESULTS) truncated = true;
  return { query: trimmed, directories: matches.slice(0, FOLDER_SEARCH_MAX_RESULTS).map((m) => m.entry), truncated };
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  let body: unknown;
  try { body = JSON.parse(await request.text()); } catch { throw new RequestError("Invalid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("Expected a JSON object.");
  return body as Record<string, unknown>;
}

function validateAction(body: Record<string, unknown>): SessionAction {
  const str = (key: string, max = 1024): string => {
    const value = body[key];
    if (typeof value !== "string" || value.length > max) throw new RequestError(`Invalid ${key}.`);
    return value;
  };
  switch (body.type) {
    case "send": {
      let images: ImageContent[] | undefined;
      if (body.images !== undefined) {
        if (!Array.isArray(body.images) || body.images.length > MAX_IMAGES_PER_MESSAGE) throw new RequestError("Invalid image attachments.");
        images = body.images.map((image) => {
          if (!image || image.type !== "image" || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
            || typeof image.mimeType !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)) {
            throw new RequestError("Invalid image attachment.");
          }
          return { type: "image", data: image.data, mimeType: image.mimeType };
        });
      }
      return { type: "send", clientId: str("clientId", 100), message: str("message", MAX_MESSAGE_CHARS), images };
    }
    case "set_model": return { type: "set_model", provider: str("provider"), modelId: str("modelId") };
    case "set_thinking_level": return { type: "set_thinking_level", level: str("level", 100) };
    case "cancel_steer": return { type: "cancel_steer", id: str("id", 100) };
    case "mcp_action":
      if (body.action !== "login" && body.action !== "reconnect") throw new RequestError("Unknown MCP action.");
      return { type: "mcp_action", action: body.action, serverName: str("serverName", 100) };
    case "respond_dialog": {
      const id = str("id", 200);
      const r = body.response as Record<string, unknown> | undefined;
      if (r?.cancelled === true) return { type: "respond_dialog", id, response: { cancelled: true } };
      if (typeof r?.confirmed === "boolean") return { type: "respond_dialog", id, response: { confirmed: r.confirmed } };
      if (typeof r?.value === "string" && r.value.length <= 512_000) return { type: "respond_dialog", id, response: { value: r.value } };
      throw new RequestError("Invalid dialog response.");
    }
    case "abort": case "compact": case "refresh_mcp": case "send_steer_now": return { type: body.type };
    default: throw new RequestError("Unknown chat action.");
  }
}

export async function startWeb(options: Options) {
  const port = options.port ?? 3737;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PI_DOOR_WEB_PORT.");
  const lanHost = options.lanHost?.trim();
  if (lanHost && (!isIPv4(lanHost) || lanHost === "0.0.0.0" || lanHost.startsWith("127."))) {
    throw new Error("PI_DOOR_WEB_LAN_HOST must be a specific non-loopback IPv4 address.");
  }
  const allowedHosts = (options.allowedHosts ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const entry of allowedHosts) {
    if (!isIPv4(entry) && !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(entry)) {
      throw new Error("PI_DOOR_WEB_ALLOWED_HOSTS entries must be IPv4 addresses or hostnames.");
    }
  }
  const prototypeDirectory = options.stateDir ? resolve(options.stateDir) : undefined;
  const tlsCertPath = options.tlsCert?.trim();
  const tlsKeyPath = options.tlsKey?.trim();
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) throw new Error("Both PI_DOOR_WEB_TLS_CERT and PI_DOOR_WEB_TLS_KEY must be set together.");
  if (tlsCertPath && !lanHost) throw new Error("PI_DOOR_WEB_TLS_CERT and PI_DOOR_WEB_TLS_KEY require PI_DOOR_WEB_LAN_HOST.");
  const lanTls = tlsCertPath && tlsKeyPath ? { cert: await Bun.file(tlsCertPath).text(), key: await Bun.file(tlsKeyPath).text() } : undefined;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const emptyIdleTimeoutMs = options.emptyIdleTimeoutMs ?? DEFAULT_EMPTY_IDLE_TIMEOUT_MS;
  const scavengeIntervalMs = options.scavengeIntervalMs ?? DEFAULT_SCAVENGE_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) throw new Error("Invalid idleTimeoutMs.");
  if (!Number.isFinite(emptyIdleTimeoutMs) || emptyIdleTimeoutMs < 0) throw new Error("Invalid emptyIdleTimeoutMs.");
  if (!Number.isFinite(scavengeIntervalMs) || scavengeIntervalMs <= 0) throw new Error("Invalid scavengeIntervalMs.");
  if (!Number.isFinite(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) throw new Error("Invalid heartbeatIntervalMs.");

  const pushService = new PushService({ filePath: options.pushFile, sender: options.pushSender });
  await pushService.ready;
  const rememberedAttention = new Map<string, { attention: Exclude<SessionAttention, "dialog">; attentionAt: number }>();
  const setRememberedAttention = (id: string, attention: Exclude<SessionAttention, "dialog">, attentionAt = Date.now()) => {
    lruSet(rememberedAttention, id, { attention, attentionAt }, 500);
  };
  const sessions = new Map<string, WebSession>();
  const starting = new Map<string, StartingWorker>();
  const evicting = new Map<string, Promise<void>>();
  const evictingActive = new Set<string>();
  const emptyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionSubscribers = new Map<string, Set<(message: ServerEvent) => void>>();
  const reloadRequests = new Map<string, Promise<ServerEvent>>();
  const listeners = new Set<() => void>();
  const streams = new Set<() => void>();
  const subagentWatchers = new Map<string, { watcher: FSWatcher; listeners: Map<string, Set<() => void>> }>();

  const watchSubagentFile = (filePath: string, onChange: () => void): (() => void) => {
    const dir = dirname(filePath);
    const file = basename(filePath);
    let entry = subagentWatchers.get(dir);
    if (!entry) {
      const fileListeners = new Map<string, Set<() => void>>();
      let watcher: FSWatcher;
      try {
        watcher = fsWatch(dir, { persistent: false }, (_eventType, filename) => {
          if (!filename) {
            for (const set of fileListeners.values()) for (const cb of set) cb();
            return;
          }
          const set = fileListeners.get(String(filename));
          if (set) for (const cb of set) cb();
        });
      } catch {
        return () => {};
      }
      entry = { watcher, listeners: fileListeners };
      subagentWatchers.set(dir, entry);
      watcher.on("error", () => {
        if (subagentWatchers.get(dir) === entry) subagentWatchers.delete(dir);
        try { watcher.close(); } catch { /* ignore */ }
      });
    }
    let set = entry.listeners.get(file);
    if (!set) { set = new Set(); entry.listeners.set(file, set); }
    set.add(onChange);
    return () => {
      const current = subagentWatchers.get(dir);
      if (!current) return;
      const fileSet = current.listeners.get(file);
      if (fileSet) {
        fileSet.delete(onChange);
        if (fileSet.size === 0) current.listeners.delete(file);
      }
      if (current.listeners.size === 0) {
        subagentWatchers.delete(dir);
        try { current.watcher.close(); } catch { /* ignore */ }
      }
    };
  };
  const encoder = new TextEncoder();
  let catalogRevision = 0;
  let closing: Promise<void> | undefined;
  let listing: { revision: number; promise: Promise<SessionSummary[]> } | undefined;
  let evictSession: (id: string, session: WebSession) => void;

  const catalogChanged = () => { catalogRevision++; listing = undefined; for (const listen of listeners) listen(); };
  const ensureOpen = () => { if (closing) throw new RequestError("The service is shutting down.", 503); };
  const awaitEvicting = async (id: string) => { const pending = evicting.get(id); if (pending) await pending; };
  const isLiveSession = (id: string) => { const live = sessions.get(id); return Boolean(starting.has(id) || (live && !live.stopped)); };
  const isRegularFile = async (filePath?: string) => Boolean(filePath && (await stat(filePath).catch(() => undefined))?.isFile());

  const notifySession = (event: SessionNotification) => {
    void pushService.notify({
      title: event.title, body: event.body, url: `/sessions/${event.sessionId}`,
      tag: `pi-door:${event.sessionId}`, sessionId: event.sessionId, kind: event.kind,
    });
  };

  let assets = await (options.buildAssets ? options.buildAssets() : getSharedWebAssets());
  let assetReload: Promise<void> | undefined;
  let assetReloadQueued = false;

  const reloadAssets = (): Promise<void> => {
    if (closing) return Promise.resolve();
    if (assetReload) {
      assetReloadQueued = true;
      return assetReload;
    }
    const build = options.buildAssets ?? buildWebAssets;
    assetReload = (async () => {
      let lastError: unknown;
      let hadError = false;
      do {
        assetReloadQueued = false;
        if (closing) return;
        try {
          const rebuilt = await build();
          if (closing) return;
          assets = mergeRetainedChunks(assets, rebuilt);
          if (!options.buildAssets) sharedAssetsPromise = Promise.resolve(assets);
          hadError = false;
        } catch (error) {
          lastError = error;
          hadError = true;
        }
      } while (assetReloadQueued && !closing);
      if (hadError) throw lastError;
    })().finally(() => { assetReload = undefined; });
    return assetReload;
  };

  const servePreparedAsset = (request: Request, url: URL, asset: PreparedAsset): Response => {
    const immutable = asset.immutable || Boolean(asset.hash && url.searchParams.get("v") === asset.hash);
    const headers: Record<string, string> = {
      ...asset.headers,
      ...(immutable ? { "Cache-Control": "private, max-age=31536000, immutable" } : {}),
    };
    if (asset.gzip && acceptsGzip(request)) return new Response(asset.gzip, { headers: { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" } });
    return new Response(asset.body, { headers: asset.gzip ? { ...headers, Vary: "Accept-Encoding" } : headers });
  };

  const clearEmptyTimer = (id: string) => {
    const timer = emptyTimers.get(id);
    if (timer) { clearTimeout(timer); emptyTimers.delete(id); }
  };
  const scheduleEmptyTimer = (id: string, session: WebSession, delayMs: number) => {
    clearEmptyTimer(id);
    if (closing || emptyIdleTimeoutMs <= 0 || !session.isEmpty || !session.canEvict) return;
    emptyTimers.set(id, setTimeout(() => {
      emptyTimers.delete(id);
      if (closing || starting.has(id) || evicting.has(id) || sessions.get(id) !== session || !session.isEmpty || !session.canEvict) return;
      const remaining = emptyIdleTimeoutMs - session.idleDurationMs();
      if (remaining > 0) scheduleEmptyTimer(id, session, remaining);
      else evictSession(id, session);
    }, Math.max(1, delayMs)));
  };
  const syncEmptyTimer = (session: WebSession, idle: boolean) => {
    const id = session.record.id;
    if (!idle || !session.isEmpty) { clearEmptyTimer(id); return; }
    if (sessions.get(id) === session) scheduleEmptyTimer(id, session, Math.max(0, emptyIdleTimeoutMs - session.idleDurationMs()));
  };

  const spawnWorker = (record: SessionRecord, previous?: WebSession, onReady?: (session: WebSession) => void): Promise<WebSession> => {
    record = previous?.summary() ?? record;
    const worker: StartingWorker = {
      ready: Promise.resolve().then(async () => {
        try {
          await awaitEvicting(record.id);
          if (previous) {
            clearEmptyTimer(record.id);
            previous.detachSubscribers();
            if (sessions.get(record.id) === previous) sessions.delete(record.id);
            await previous.close();
          }
          const cwd = await canonicalDirectory(record.cwd);
          const sessionFile = record.sessionFile;
          const canResume = await isRegularFile(sessionFile);
          ensureOpen();
          const session = new WebSession(
            {
              id: record.id,
              cwd,
              createdAt: record.createdAt,
              ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
              ...(canResume ? { sessionFile } : {}),
            },
            canResume ? ["--session", sessionFile!] : ["--session-id", record.id],
            options.piPath,
            catalogChanged,
            notifySession,
            (archivedSession) => {
              const id = archivedSession.record.id;
              clearEmptyTimer(id);
              rememberedAttention.delete(id);
              if (sessions.get(id) === archivedSession) { archivedSession.detachSubscribers(); sessions.delete(id); }
              catalogChanged();
            },
            syncEmptyTimer,
          );
          let stopped: Promise<void> | undefined;
          worker.stop = () => stopped ??= session.close();
          await session.ready;
          ensureOpen();
          const remembered = !previous ? rememberedAttention.get(record.id) : undefined;
          if (remembered) {
            rememberedAttention.delete(record.id);
            session.restoreAttention(remembered.attention, remembered.attentionAt);
          }
          sessions.set(record.id, session);
          onReady?.(session);
          syncEmptyTimer(session, session.canEvict);
          return session;
        } catch (error) {
          await worker.stop?.();
          throw error;
        } finally {
          starting.delete(record.id);
          if (sessions.get(record.id)?.isEmpty !== true) catalogChanged();
        }
      }),
    };
    starting.set(record.id, worker);
    return worker.ready;
  };

  const open = async (record: SessionRecord, resumeStopped = false): Promise<WebSession> => {
    ensureOpen();
    const pending = starting.get(record.id);
    if (pending) return pending.ready;
    const previous = sessions.get(record.id);
    if (previous && (!resumeStopped || !previous.stopped)) return previous;
    return spawnWorker(record, previous);
  };

  const trackSubscriber = (id: string, send: (message: ServerEvent) => void, onCleanup: () => void): () => void => {
    let subs = sessionSubscribers.get(id);
    if (!subs) sessionSubscribers.set(id, subs = new Set());
    subs.add(send);
    return () => { subs.delete(send); if (subs.size === 0) sessionSubscribers.delete(id); onCleanup(); };
  };
  const subscribeClient = (id: string, session: WebSession, send: (message: ServerEvent) => void): () => void => {
    const active = sessions.get(id) ?? session;
    const unsub = trackSubscriber(id, send, () => {
      const current = sessions.get(id);
      current?.unsubscribe(send);
      if (current !== active) active.unsubscribe(send);
    });
    active.subscribe(send);
    return unsub;
  };
  const subscribeArchivedClient = (id: string, send: (message: ServerEvent) => void, initialEvents: ServerEvent[]): () => void => {
    const unsub = trackSubscriber(id, send, () => { sessions.get(id)?.unsubscribe(send); });
    for (const event of initialEvents) send(event);
    return unsub;
  };

  const finalizeArchive = async (id: string, sessionFile: string | undefined, reason?: string): Promise<boolean> => {
    const hasFile = await isRegularFile(sessionFile);
    if (hasFile && sessionFile) await appendSessionLifecycle(sessionFile, { state: "archived", by: "user", reason });
    const event: ServerEvent = { type: "session_lifecycle", lifecycle: "archived", ...(reason ? { reason } : {}) };
    const subs = sessionSubscribers.get(id);
    if (subs) for (const send of subs) send(event);
    catalogChanged();
    return !hasFile;
  };

  const archiveSession = async (
    record: SessionSummary,
    reason?: string,
    force = false,
  ): Promise<{ ok: true; discarded: boolean } | { conflict: true; error: string }> => {
    ensureOpen();
    const id = record.id;
    rememberedAttention.delete(id);
    const normalizedReason = typeof reason === "string" && reason.trim() ? reason.replace(/\s+/g, " ").trim().slice(0, 240) : undefined;
    await starting.get(id)?.ready.catch(() => undefined);
    const live = sessions.get(id);
    if (live && !live.stopped) {
      if (live.hasActiveWork && !force) return { conflict: true, error: "Session has active work running." };
      const summary = live.summary();
      clearEmptyTimer(id);
      live.markArchivedByServer(normalizedReason);
      live.detachSubscribers();
      sessions.delete(id);
      let discarded = false;
      const cleanup = (async () => {
        await live.close().catch(() => {});
        discarded = await finalizeArchive(id, summary.sessionFile, normalizedReason);
      })().finally(() => { if (evicting.get(id) === cleanup) evicting.delete(id); });
      evicting.set(id, cleanup);
      await cleanup;
      return { ok: true, discarded };
    }
    await awaitEvicting(id);
    return { ok: true, discarded: await finalizeArchive(id, record.sessionFile, normalizedReason) };
  };

  const reopenSession = async (record: SessionSummary): Promise<SessionSummary> => {
    ensureOpen();
    const id = record.id;
    rememberedAttention.delete(id);
    await awaitEvicting(id);
    const existing = sessions.get(id);
    if (existing && !existing.stopped && existing.currentLifecycle === "active") return existing.summary();
    if (await isRegularFile(record.sessionFile)) await appendSessionLifecycle(record.sessionFile!, { state: "active", by: "user" });
    const session = await open(record, true);
    const subs = sessionSubscribers.get(id);
    if (subs) for (const send of subs) if (!session.hasSubscriber(send)) session.subscribe(send);
    catalogChanged();
    return session.summary();
  };

  const reload = (record: SessionRecord, clientId: string): Promise<ServerEvent> => {
    const key = `${record.id}:${clientId}`;
    const existing = reloadRequests.get(key);
    if (existing) return existing;
    if (reloadRequests.size >= 256) reloadRequests.delete(reloadRequests.keys().next().value!);
    ensureOpen();
    const fail = (error: string): Promise<ServerEvent> => {
      const p = Promise.resolve<ServerEvent>({ type: "send_result", clientId, ok: false, error });
      reloadRequests.set(key, p);
      return p;
    };
    if (starting.has(record.id)) return fail("Session is already starting or reloading.");
    const previous = sessions.get(record.id);
    if (previous && !previous.canReload) return fail("Cannot reload while the session is busy.");
    const request = spawnWorker(record, previous, (session) => {
      const live = sessionSubscribers.get(record.id);
      if (!live) return;
      for (const send of live) { session.subscribe(send); send({ type: "ui_notice", level: "info", message: "Session reloaded." }); }
    }).then(
      (): ServerEvent => ({ type: "send_result", clientId, ok: true }),
      (error): ServerEvent => {
        const message = errMessage(error);
        const live = sessionSubscribers.get(record.id);
        if (live) for (const send of live) send({ type: "error", message: `Reload failed: ${message}` });
        return { type: "send_result", clientId, ok: false, error: message };
      },
    );
    reloadRequests.set(key, request);
    return request;
  };

  const listSessions = (scopesCatalog?: ScopesResponse): Promise<SessionSummary[]> => {
    const rev = catalogRevision;
    if (listing && listing.revision === rev) return listing.promise;
    const promise = (async () => {
      const saved = await listSavedSessions(prototypeDirectory);
      const resolvedScopes = scopesCatalog ?? loadScopesCatalog();
      for (const [id, session] of sessions) {
        const existing = saved.get(id);
        if (!session.isEmpty || existing) {
          const summary = session.summary();
          saved.set(id, summary.subagents || !existing?.subagents ? summary : { ...summary, subagents: existing.subagents });
        }
      }
      const enriched: SessionSummary[] = [];
      for (const item of saved.values()) {
        const live = sessions.has(item.id);
        const lifecycle = !live && evictingActive.has(item.id) ? "active" : item.lifecycle;
        const remembered = !live && lifecycle !== "archived" ? rememberedAttention.get(item.id) : undefined;
        enriched.push({ ...item, lifecycle, ...resolveSessionScope(item.cwd, resolvedScopes), ...(remembered && !item.attention ? remembered : {}) });
      }
      return enriched.sort((a, b) => b.updatedAt - a.updatedAt);
    })().finally(() => { if (listing?.promise === promise) listing = undefined; });
    listing = { revision: rev, promise };
    return promise;
  };

  const findSessionRecord = async (id: string, includeStarting = false): Promise<SessionSummary | undefined> => {
    const live = (includeStarting ? await starting.get(id)?.ready.catch(() => undefined) : undefined) ?? sessions.get(id);
    return live?.summary() ?? (await listSessions()).find((s) => s.id === id);
  };

  const create = async (request: Request) => {
    const body = await readBody(request);
    const cwd = await canonicalDirectory(body.cwd === undefined ? "~" : body.cwd);
    let modelAction: SessionAction | undefined;
    if (body.model !== undefined) {
      if (!body.model || typeof body.model !== "object" || Array.isArray(body.model)) throw new RequestError("Invalid model selection.");
      const m = body.model as Record<string, unknown>;
      modelAction = validateAction({ type: "set_model", provider: m.provider, modelId: m.modelId });
    }
    const thinkingAction = body.thinkingLevel !== undefined ? validateAction({ type: "set_thinking_level", level: body.thinkingLevel }) : undefined;
    if (body.prompt !== undefined && typeof body.prompt !== "string") throw new RequestError("Invalid prompt.");
    let sendAction: SessionAction | undefined;
    if (body.prompt !== undefined || body.images !== undefined) {
      const rawPrompt = body.prompt ?? "";
      const hasImages = Array.isArray(body.images) && body.images.length > 0;
      if (typeof rawPrompt !== "string" || (!rawPrompt.trim() && !hasImages)) throw new RequestError("Enter a message or attach an image.", 400);
      sendAction = validateAction({
        type: "send", message: rawPrompt, ...(body.images !== undefined ? { images: body.images } : {}),
        clientId: typeof body.clientId === "string" && body.clientId.trim() ? body.clientId.trim() : randomUUID(),
      });
    }
    const id = randomUUID();
    const session = await open({ id, cwd, createdAt: Date.now() });
    try {
      const runInit = async (action: SessionAction) => {
        try { await session.action(action); }
        catch (error) { throw error instanceof RequestError ? error : new RequestError(errMessage(error), 400); }
      };
      if (
        modelAction?.type === "set_model"
        && (session.currentModel?.provider !== modelAction.provider || session.currentModel?.id !== modelAction.modelId)
      ) await runInit(modelAction);
      if (thinkingAction?.type === "set_thinking_level" && session.currentThinkingLevel !== thinkingAction.level) await runInit(thinkingAction);
      if (sendAction) {
        const result = await session.action(sendAction);
        if (result && result.type === "send_result" && !result.ok) throw new RequestError(result.error || "Could not send initial prompt.", 400);
      }
    } catch (error) {
      clearEmptyTimer(id);
      const wasNonEmpty = !session.isEmpty;
      session.detachSubscribers();
      if (sessions.get(id) === session) sessions.delete(id);
      const cleanup = session.close().catch(() => {}).finally(() => { if (evicting.get(id) === cleanup) evicting.delete(id); });
      evicting.set(id, cleanup);
      await cleanup;
      if (wasNonEmpty) catalogChanged();
      throw error;
    }
    const summary = session.summary();
    return { ...summary, ...resolveSessionScope(summary.cwd, loadScopesCatalog()) };
  };

  function events(request: Request, subscribe: (push: (data: unknown) => void) => () => void, allowGzip = true): Response {
    ensureOpen();
    const useGzip = allowGzip && acceptsGzip(request);
    let cleanup: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let controllerClosed = false;
        let initializing = true;
        let unsubscribe: (() => void) | undefined;
        const gzip = useGzip ? createGzip({ flush: zlibConstants.Z_SYNC_FLUSH, memLevel: 4, windowBits: 13 }) : undefined;
        const closeController = () => {
          if (controllerClosed) return;
          controllerClosed = true;
          try { controller.close(); } catch { /* already closed */ }
        };
        const disconnect = (close: boolean, abrupt: boolean) => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe?.();
          streams.delete(finish);
          request.signal.removeEventListener("abort", abortDisconnect);
          if (gzip) {
            if (close && !abrupt && !request.signal.aborted) { gzip.end(); return; }
            gzip.destroy();
          }
          if (close) closeController();
        };
        const finish = () => disconnect(true, false);
        const abortDisconnect = () => disconnect(true, true);
        cleanup = () => disconnect(false, true);
        const hasCapacity = (byteLength = 0): boolean => {
          const desired = controller.desiredSize;
          if (desired === null) return false;
          return initializing ? desired - byteLength >= SSE_INIT_MIN_DESIRED_SIZE : desired > 0;
        };
        const enqueueChunk = (chunk: Uint8Array) => {
          if (controllerClosed) return;
          if (!hasCapacity(chunk.byteLength)) {
            if (closed) closeController();
            else disconnect(true, true);
            return;
          }
          try {
            controller.enqueue(chunk);
          } catch {
            if (closed) closeController();
            else disconnect(true, true);
          }
        };
        if (gzip) {
          gzip.on("data", (chunk: Buffer) => enqueueChunk(chunk));
          gzip.on("end", closeController);
          gzip.on("error", () => disconnect(true, true));
        }
        const push = (data: string) => {
          if (closed) return;
          if (gzip) {
            if (!hasCapacity(0)) { disconnect(true, true); return; }
            gzip.write(data);
          } else {
            enqueueChunk(encoder.encode(data));
          }
        };
        const heartbeat = setInterval(() => push("event: ping\ndata: \n\n"), heartbeatIntervalMs);
        request.signal.addEventListener("abort", abortDisconnect, { once: true });
        streams.add(finish);
        if (request.signal.aborted) { abortDisconnect(); return; }
        push(": connected\n\n");
        unsubscribe = subscribe((message) => push(`data: ${JSON.stringify(message)}\n\n`));
        if (closed) unsubscribe();
        else if (gzip) gzip.flush(zlibConstants.Z_SYNC_FLUSH, () => { initializing = false; });
        else initializing = false;
      },
      cancel() { cleanup(); },
    }, { highWaterMark: SSE_HIGH_WATER_MARK_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
    return new Response(stream, {
      headers: {
        ...HEADERS, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "Vary": "Accept-Encoding",
        ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      },
    });
  }

  const loadDraftModelsWithFallback = (): DraftModelsResponse => {
    const catalog = loadDraftModels();
    if (catalog.models.length > 0) return catalog;
    for (const live of sessions.values()) {
      if (live.visibleModels.length === 0) continue;
      const cur = live.currentModel;
      const models = live.visibleModels.map((m) => ({
        ...m,
        thinkingLevels: cur && cur.provider === m.provider && cur.id === m.id && live.visibleThinkingLevels.length > 0
          ? [...live.visibleThinkingLevels]
          : (live.getModelThinkingLevels(m.provider, m.id) ?? supportedThinkingLevels(m as unknown as Record<string, unknown>)),
      }));
      const match = (ref?: { provider: string; id: string }) => ref ? models.find((m) => m.provider === ref.provider && m.id === ref.id) : undefined;
      const defaultOption = match(catalog.defaultModel) ?? match(cur);
      const defaultThinkingLevel = defaultOption
        ? clampThinkingLevel(defaultOption.thinkingLevels, catalog.defaultThinkingLevel)
        : catalog.defaultThinkingLevel;
      return { ...catalog, models, defaultThinkingLevel };
    }
    return catalog;
  };

  const buildSessionEnvelope = (
    record: Pick<SessionSummary, "id" | "cwd" | "sessionFile">,
    snapshot: ArchivedSessionSnapshot,
    scopesCatalog: ScopesResponse,
    opts: { lifecycle: "active" | "archived"; state: ArchivedSessionSnapshot["state"]; models: Extract<ServerEvent, { type: "init" }>["models"]; thinkingLevels: string[] },
  ): ServerEvent[] => {
    const archiveField = opts.lifecycle === "archived" && snapshot.archiveReason ? { archiveReason: snapshot.archiveReason } : {};
    return [
      {
        type: "init", state: opts.state, messages: snapshot.messages, models: opts.models, thinkingLevels: opts.thinkingLevels,
        statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], lifecycle: opts.lifecycle, ...archiveField,
      },
      {
        type: "session_meta",
        session: {
          id: record.id, cwd: record.cwd, title: snapshot.title, sessionFile: record.sessionFile,
          lifecycle: opts.lifecycle, ...archiveField, ...resolveSessionScope(record.cwd, scopesCatalog),
        },
      },
    ];
  };

  const archivedEnvelope = (record: Pick<SessionSummary, "id" | "cwd" | "sessionFile">, snapshot: ArchivedSessionSnapshot, scopes: ScopesResponse) =>
    buildSessionEnvelope(record, snapshot, scopes, { lifecycle: "archived", state: snapshot.state, models: [], thinkingLevels: [] });

  const buildArchivedSessionEvents = async (record: Pick<SessionSummary, "id" | "cwd" | "title" | "sessionFile" | "archiveReason">, scopes: ScopesResponse): Promise<ServerEvent[]> => {
    const info = record.sessionFile ? await stat(record.sessionFile).catch(() => undefined) : undefined;
    if (info && info.size > MAX_ARCHIVED_SNAPSHOT_FILE_BYTES) {
      const title = record.title || "Untitled session";
      const notice = `Archived session file is too large to load (${Math.ceil(info.size / (1024 * 1024))} MiB, limit ${MAX_ARCHIVED_SNAPSHOT_FILE_BYTES / (1024 * 1024)} MiB).`;
      const fallback: ArchivedSessionSnapshot = {
        state: {
          thinkingLevel: "", isStreaming: false, isCompacting: false,
          sessionFile: record.sessionFile, sessionId: record.id, sessionName: title, messageCount: 0, pendingMessageCount: 0,
        },
        messages: [],
        title,
        lifecycle: "archived",
        ...(record.archiveReason ? { archiveReason: record.archiveReason } : {}),
      };
      return [...archivedEnvelope(record, fallback, scopes), { type: "error", message: notice }];
    }
    return archivedEnvelope(record, await readArchivedSessionSnapshot(record.sessionFile, { id: record.id, title: record.title, archiveReason: record.archiveReason, lifecycle: "archived" }), scopes);
  };

  const buildBootstrapSessionEvents = async (
    sessionId: string,
    record: SessionSummary | undefined,
    scopes: ScopesResponse,
    forBootstrap = false,
  ): Promise<ServerEvent[] | undefined> => {
    const live = sessions.get(sessionId);
    if (live && !live.stopped) {
      const liveEvents = live.initialEvents().filter((e) => e.type !== "ui_dialog");
      if (forBootstrap && exceedsJsonSizeEstimate(liveEvents, MAX_BOOTSTRAP_JSON_BYTES)) return undefined;
      return liveEvents;
    }
    if (!record) return undefined;
    if (!record.sessionFile) return record.lifecycle === "archived" ? buildArchivedSessionEvents(record, scopes) : undefined;
    const info = await stat(record.sessionFile).catch(() => undefined);
    if (info && info.size > MAX_BOOTSTRAP_SNAPSHOT_FILE_BYTES) return undefined;
    const snapshot = await readArchivedSessionSnapshot(record.sessionFile, { id: record.id, title: record.title, archiveReason: record.archiveReason, lifecycle: record.lifecycle });
    if (snapshot.lifecycle === "archived") return archivedEnvelope(record, snapshot, scopes);
    const draftCatalog = loadDraftModelsWithFallback();
    const savedModel = snapshot.state.model;
    const matchedModel = savedModel ? draftCatalog.models.find((m) => (!savedModel.provider || m.provider === savedModel.provider) && m.id === savedModel.id) : undefined;
    const thinkingLevels = matchedModel?.thinkingLevels ?? (snapshot.state.thinkingLevel ? [snapshot.state.thinkingLevel] : []);
    const thinkingLevel = thinkingLevels.length > 0
      ? clampThinkingLevel(thinkingLevels, snapshot.state.thinkingLevel || matchedModel?.defaultThinkingLevel || draftCatalog.defaultThinkingLevel)
      : snapshot.state.thinkingLevel;
    return buildSessionEnvelope(record, snapshot, scopes, {
      lifecycle: "active",
      state: { ...snapshot.state, model: matchedModel ?? savedModel, thinkingLevel },
      models: draftCatalog.models,
      thinkingLevels,
    });
  };

  interface ResolvedSubagent {
    parentId: string;
    parentTitle: string;
    parentCwd: string;
    parentLive?: WebSession;
    subagentId: string;
    subagentFile: string;
    meta: SubagentViewMeta;
  }

  const toSubagentViewMeta = (
    parentId: string,
    parentTitle: string,
    parentCwd: string,
    subagentId: string,
    item: Pick<SubagentItem, "ref" | "name" | "type" | "cwd" | "model" | "thinking" | "status" | "currentTool" | "turns" | "tokens" | "startedAt" | "activeMs" | "runStartedAt">,
  ): SubagentViewMeta => ({
    parentId,
    parentTitle,
    id: subagentId,
    ref: item.ref,
    name: item.name,
    ...(item.type ? { type: item.type } : {}),
    cwd: item.cwd || parentCwd,
    ...(item.model ? { model: item.model } : {}),
    ...(item.thinking ? { thinking: item.thinking } : {}),
    status: item.status,
    ...(item.currentTool ? { currentTool: item.currentTool } : {}),
    turns: item.turns,
    tokens: item.tokens,
    startedAt: item.startedAt,
    activeMs: item.activeMs,
    ...(item.runStartedAt !== undefined ? { runStartedAt: item.runStartedAt } : {}),
  });

  const resolveSubagentTarget = async (
    parentId: string,
    subagentId: string,
    prefetchedParent?: SessionSummary,
  ): Promise<ResolvedSubagent | undefined> => {
    if (!isSessionId(parentId) || !isSessionId(subagentId)) return undefined;
    const parentLive = sessions.get(parentId);
    const parentSummary = parentLive?.summary() ?? prefetchedParent ?? await findSessionRecord(parentId);
    if (!parentSummary?.sessionFile) return undefined;
    const liveItem = parentLive?.currentSubagents.find((a) => a.id === subagentId);
    let regItem: Awaited<ReturnType<typeof readSubagentRegistry>> extends Map<string, infer V> ? V | undefined : never;
    if (!liveItem) {
      const registry = await readSubagentRegistry(parentSummary.sessionFile);
      regItem = registry.get(subagentId);
    }
    const source = liveItem ?? (regItem ? { ...regItem, status: "stopped" as const } : undefined);
    if (!source) return undefined;
    const subagentsDir = getSubagentsDirForSessionFile(parentSummary.sessionFile);
    const subagentFile = join(subagentsDir, `${subagentId}.jsonl`);
    const fileStat = await lstat(subagentFile).catch(() => undefined);
    if (!fileStat?.isFile()) return undefined;
    return {
      parentId,
      parentTitle: parentSummary.title,
      parentCwd: parentSummary.cwd,
      parentLive: parentLive && !parentLive.stopped ? parentLive : undefined,
      subagentId,
      subagentFile,
      meta: toSubagentViewMeta(parentId, parentSummary.title, parentSummary.cwd, subagentId, source),
    };
  };

  const buildSubagentSessionEvents = async (
    target: ResolvedSubagent,
    scopes: ScopesResponse,
    forBootstrap = false,
  ): Promise<ServerEvent[] | undefined> => {
    const info = await lstat(target.subagentFile).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    if (forBootstrap && info.size > MAX_BOOTSTRAP_SNAPSHOT_FILE_BYTES) return undefined;
    const cwd = target.meta.cwd || target.parentCwd;
    const isRunning = target.meta.status === "starting" || target.meta.status === "running";
    if (info.size > MAX_ARCHIVED_SNAPSHOT_FILE_BYTES) {
      const notice = `Subagent session file is too large to load (${Math.ceil(info.size / (1024 * 1024))} MiB, limit ${MAX_ARCHIVED_SNAPSHOT_FILE_BYTES / (1024 * 1024)} MiB).`;
      return [
        {
          type: "init",
          state: {
            thinkingLevel: target.meta.thinking ?? "", isStreaming: isRunning, isCompacting: false,
            sessionFile: target.subagentFile, sessionId: target.subagentId, sessionName: target.meta.name,
            messageCount: 0, pendingMessageCount: 0,
          },
          messages: [], models: [], thinkingLevels: [], statuses: [], widgets: [], subagents: [],
          backgroundTasks: [], skills: [], lifecycle: "active", subagent: target.meta,
        },
        {
          type: "session_meta",
          session: {
            id: target.subagentId, cwd, title: target.meta.name, sessionFile: target.subagentFile,
            lifecycle: "active", ...resolveSessionScope(cwd, scopes), subagent: target.meta,
          },
        },
        { type: "error", message: notice },
      ];
    }
    const snapshot = await readArchivedSessionSnapshot(target.subagentFile, {
      id: target.subagentId, title: target.meta.name, lifecycle: "active",
    });
    const fallbackModel = snapshot.state.model
      ? (snapshot.state.model.provider ? `${snapshot.state.model.provider}/${snapshot.state.model.id}` : snapshot.state.model.id)
      : undefined;
    const meta: SubagentViewMeta = {
      ...target.meta,
      ...(!target.meta.model && fallbackModel ? { model: fallbackModel } : {}),
      ...(!target.meta.thinking && snapshot.state.thinkingLevel ? { thinking: snapshot.state.thinkingLevel } : {}),
    };
    const result: ServerEvent[] = [
      {
        type: "init",
        state: { ...snapshot.state, isStreaming: isRunning, isCompacting: false, sessionName: meta.name },
        messages: snapshot.messages, models: [], thinkingLevels: [], statuses: [], widgets: [],
        subagents: [], backgroundTasks: [], skills: [], lifecycle: "active", subagent: meta,
      },
      {
        type: "session_meta",
        session: {
          id: target.subagentId, cwd, title: meta.name, sessionFile: target.subagentFile,
          lifecycle: "active", ...resolveSessionScope(cwd, scopes), subagent: meta,
        },
      },
    ];
    if (forBootstrap && exceedsJsonSizeEstimate(result, MAX_BOOTSTRAP_JSON_BYTES)) return undefined;
    return result;
  };

  const renderPage = async (request: Request, url: URL, pageSessionId?: string, pageSubagentId?: string): Promise<Response> => {
    if (pageSessionId) await awaitEvicting(pageSessionId);
    const scopes = loadScopesCatalog();
    const sessionsRevision = catalogRevision;
    const allSessions = await listSessions(scopes);
    const bootstrap: WebBootstrapData = { sessions: allSessions, scopes, sessionsRevision };
    let workspaceClass = "";
    let showConversation = false;
    let pageTitle = "Pi Door";
    let status = 200;
    if (pageSessionId && pageSubagentId) {
      workspaceClass = "workspace-chat";
      showConversation = true;
      const parentRecord = sessions.get(pageSessionId)?.summary() ?? allSessions.find((item) => item.id === pageSessionId);
      const target = await resolveSubagentTarget(pageSessionId, pageSubagentId, parentRecord);
      if (target) {
        pageTitle = `${target.meta.name} - Pi Door`;
        const sessionEvents = await buildSubagentSessionEvents(target, scopes, true);
        if (sessionEvents?.length) bootstrap.sessionEvents = sessionEvents;
      } else status = 404;
    } else if (pageSessionId) {
      workspaceClass = "workspace-chat";
      showConversation = true;
      const record = sessions.get(pageSessionId)?.summary() ?? allSessions.find((item) => item.id === pageSessionId);
      if (record) {
        pageTitle = `${record.title} - Pi Door`;
        const sessionEvents = await buildBootstrapSessionEvents(pageSessionId, record, scopes, true);
        if (sessionEvents?.length) bootstrap.sessionEvents = sessionEvents;
      } else status = 404;
    } else {
      bootstrap.models = loadDraftModelsWithFallback();
      const queryFolder = url.searchParams.get("folder")?.trim();
      const resolvedFolder = queryFolder ? await canonicalDirectory(queryFolder).catch(() => undefined) : undefined;
      if (resolvedFolder) bootstrap.queryFolder = resolvedFolder;
      if (url.searchParams.get("new") === "1" || resolvedFolder) workspaceClass = "workspace-draft";
      const attentionCount = allSessions.filter((item) => item.lifecycle !== "archived" && Boolean(item.attention)).length;
      if (attentionCount > 0) pageTitle = `(${attentionCount}) Pi Door`;
    }
    let serialized = serializeBootstrapJson(bootstrap);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BOOTSTRAP_JSON_BYTES && bootstrap.sessionEvents) {
      delete bootstrap.sessionEvents;
      serialized = serializeBootstrapJson(bootstrap);
    }
    const { templateParts } = assets;
    const pageHtml = templateParts[0]! + `<title>${escapeHtml(pageTitle)}</title>` + templateParts[1]!
      + `<script id="pi-bootstrap" type="application/json">${serialized}</script>\n  <script type="module" blocking="render"`
      + templateParts[2]! + (workspaceClass ? `<div id="workspace" class="${workspaceClass}">` : `<div id="workspace">`)
      + templateParts[3]! + (showConversation ? `<main id="conversation">` : `<main id="conversation" hidden>`)
      + templateParts[4]! + (showConversation ? `<main id="draft-stage" aria-label="New session" hidden>` : `<main id="draft-stage" aria-label="New session">`)
      + templateParts[5]!;
    const headers: Record<string, string> = { ...HEADERS, "Content-Type": "text/html; charset=utf-8", Vary: "Accept-Encoding" };
    return acceptsGzip(request)
      ? new Response(gzipBytes(Buffer.from(pageHtml, "utf8")), { status, headers: { ...headers, "Content-Encoding": "gzip" } })
      : new Response(pageHtml, { status, headers });
  };

  const fetch = async (request: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const protocol = server.url.protocol;
    const host = request.headers.get("host")?.toLowerCase() ?? "";
    const accepted = server.hostname === "127.0.0.1" ? ["127.0.0.1", "localhost"] : [server.hostname, ...allowedHosts];
    const matched = accepted.find((name) => {
      const candidate = new URL(`${protocol}//${name}:${server.port}`);
      return host === candidate.host || host === `${candidate.hostname}:${server.port}`;
    });
    if (!matched) return Response.json({ error: "This service only accepts its configured addresses." }, { status: 403, headers: HEADERS });
    const address = new URL(`${protocol}//${matched}:${server.port}`);
    const url = new URL(request.url);
    const path = url.pathname;
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    const pageMatch = path === "/" ? undefined : SESSION_PAGE_RE.exec(path);
    const isPageRoute = path === "/" || Boolean(pageMatch);
    const isNav = request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document" && isPageRoute;
    if ((origin && origin !== address.origin) || (!isNav && (site === "cross-site" || site === "same-site"))) {
      return Response.json({ error: "Cross-origin requests are unavailable." }, { status: 403, headers: HEADERS });
    }
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });
    const notFound = () => json({ error: "Session or route not found." }, 404);
    const runPush = async <T>(fn: () => T | Promise<T>, status = 400): Promise<T> => {
      try { return await fn(); }
      catch (error) { throw new RequestError(errMessage(error), error instanceof PushStorageError ? 503 : status); }
    };
    try {
      const { method } = request;
      if (method === "GET") {
        if (isPageRoute) return await renderPage(request, url, pageMatch?.[1], pageMatch?.[2]);
        if (path === "/browser.js") return servePreparedAsset(request, url, assets.javascriptAsset);
        const asset = assets.staticAssets.get(path);
        if (asset) return servePreparedAsset(request, url, asset);
        if (path === "/api/push/vapid-key") return json({ publicKey: await runPush(() => pushService.publicKey, 500) });
        if (path === "/api/sessions") return json({ sessions: await listSessions() });
        if (path === "/api/scopes") return json(loadScopesCatalog());
        if (path === "/api/models") return json(loadDraftModelsWithFallback());
        if (path === "/api/folders") {
          const search = url.searchParams.get("search");
          if (search !== null) return json(await searchFolders(search, url.searchParams.getAll("root").slice(0, 8), request.signal));
          const folder = url.searchParams.get("path") ?? "~";
          return url.searchParams.get("select") === "1"
            ? json({ path: await canonicalDirectory(folder) })
            : json(await listFolders(folder, url.searchParams.get("complete") === "1"));
        }
        if (path === "/api/files/tree") {
          const dir = url.searchParams.get("path") ?? "";
          return json(await listFileTree(dir, url.searchParams.get("hidden") === "1"));
        }
        if (path === "/api/files/search") {
          const root = url.searchParams.get("root") ?? "";
          const q = url.searchParams.get("q") ?? "";
          return json(await searchWorkspaceFiles(root, q, url.searchParams.get("hidden") === "1", request.signal));
        }
        if (path === "/api/files/content") {
          const filePath = url.searchParams.get("path") ?? "";
          const base = url.searchParams.get("base") ?? undefined;
          return json(await readFilePreview(filePath, base));
        }
        if (path === "/api/files/raw") {
          const filePath = url.searchParams.get("path") ?? "";
          const base = url.searchParams.get("base") ?? undefined;
          return await openRawFileResponse(filePath, base, url.searchParams.get("download") === "1", HEADERS);
        }
        if (path === "/api/files/watch") {
          server.timeout(request, 0);
          const dirs = url.searchParams.getAll("dir").slice(0, 64);
          const files = url.searchParams.getAll("file").slice(0, 24);
          return events(request, (push) => subscribeFileWatch(dirs, files, push), false);
        }
        if (path === "/api/git/status") {
          const dir = url.searchParams.get("path") ?? "";
          return json(await getGitStatus(dir, request.signal));
        }
        if (path === "/api/git/diff") {
          const root = url.searchParams.get("root") ?? "";
          const filePath = url.searchParams.get("path") ?? "";
          const oldPath = url.searchParams.get("oldPath") ?? undefined;
          return json(await getGitDiff(root, filePath, { oldPath, signal: request.signal }));
        }
        if (path === "/api/sessions/events") {
          server.timeout(request, 0);
          return events(request, (push) => {
            const listen = () => push({ changed: true, revision: catalogRevision });
            listeners.add(listen);
            listen();
            return () => { listeners.delete(listen); };
          }, false);
        }
      } else if (method === "POST") {
        if (path === "/api/push/subscribe") {
          const body = await readBody(request);
          await runPush(() => pushService.subscribe(body));
          return json({ ok: true });
        }
        if (path === "/api/push/unsubscribe") {
          const body = await readBody(request);
          await runPush(() => pushService.unsubscribe(body.endpoint));
          return json({ ok: true });
        }
        if (path === "/api/sessions") { server.timeout(request, 0); return json(await create(request), 201); }
      }
      const subagentMatch = SUBAGENT_API_RE.exec(path);
      if (subagentMatch) {
        if (method !== "GET") return json({ error: "Subagent views are read-only." }, 405);
        const parentId = subagentMatch[1]!;
        const subagentId = subagentMatch[2]!;
        const action = subagentMatch[3]!;
        if (!isSessionId(parentId) || !isSessionId(subagentId)) return notFound();
        await awaitEvicting(parentId);
        const target = await resolveSubagentTarget(parentId, subagentId);
        if (!target) return notFound();
        const scopes = loadScopesCatalog();
        if (action === "snapshot") {
          const initialEvents = await buildSubagentSessionEvents(target, scopes, false);
          return initialEvents ? json({ events: initialEvents }) : notFound();
        }
        server.timeout(request, 0);
        const initialStat = await lstat(target.subagentFile).catch(() => undefined);
        const initialEvents = await buildSubagentSessionEvents(target, scopes, false);
        if (!initialEvents) return notFound();
        let lastSig = initialStat?.isFile() ? `${initialStat.size}:${initialStat.mtimeMs}` : "";
        return events(request, (send) => {
          for (const event of initialEvents) send(event);
          let closed = false;
          let syncTimer: ReturnType<typeof setTimeout> | undefined;
          let syncInFlight = false;
          let syncQueued = false;
          let currentMeta = target.meta;
          let unwatchFile: (() => void) | undefined;
          let unsubParent: (() => void) | undefined;

          const runSync = async () => {
            if (closed) return;
            if (syncInFlight) { syncQueued = true; return; }
            syncInFlight = true;
            try {
              do {
                syncQueued = false;
                const st = await lstat(target.subagentFile).catch(() => undefined);
                if (closed || !st?.isFile() || st.size > MAX_ARCHIVED_SNAPSHOT_FILE_BYTES) continue;
                const sig = `${st.size}:${st.mtimeMs}`;
                if (sig === lastSig) continue;
                lastSig = sig;
                const snapshot = await readArchivedSessionSnapshot(target.subagentFile, {
                  id: target.subagentId, title: currentMeta.name, lifecycle: "active",
                });
                if (!closed) send({ type: "messages_replaced", messages: snapshot.messages });
              } while (syncQueued && !closed);
            } catch {
            } finally {
              syncInFlight = false;
            }
          };

          const scheduleSync = (delayMs = 120) => {
            if (closed) return;
            if (syncTimer) clearTimeout(syncTimer);
            syncTimer = setTimeout(() => { syncTimer = undefined; void runSync(); }, delayMs);
            syncTimer.unref?.();
          };

          const parentLive = target.parentLive;
          if (parentLive && !parentLive.stopped) {
            unwatchFile = watchSubagentFile(target.subagentFile, () => scheduleSync(120));
            unsubParent = parentLive.subscribeSubagents(() => {
              if (closed) return;
              const parentSummary = parentLive.summary();
              const item = parentLive.currentSubagents.find((a) => a.id === target.subagentId);
              const nextMeta: SubagentViewMeta = item
                ? {
                    ...toSubagentViewMeta(parentId, parentSummary.title, parentSummary.cwd, target.subagentId, item),
                    ...(!item.model && currentMeta.model ? { model: currentMeta.model } : {}),
                    ...(!item.thinking && currentMeta.thinking ? { thinking: currentMeta.thinking } : {}),
                  }
                : { ...currentMeta, parentTitle: parentSummary.title, status: "stopped", currentTool: undefined, runStartedAt: undefined };
              const changed = nextMeta.status !== currentMeta.status
                || nextMeta.currentTool !== currentMeta.currentTool
                || nextMeta.turns !== currentMeta.turns
                || nextMeta.tokens !== currentMeta.tokens
                || nextMeta.activeMs !== currentMeta.activeMs
                || nextMeta.runStartedAt !== currentMeta.runStartedAt
                || nextMeta.name !== currentMeta.name
                || nextMeta.model !== currentMeta.model
                || nextMeta.thinking !== currentMeta.thinking
                || nextMeta.parentTitle !== currentMeta.parentTitle;
              const needsTranscriptSync = nextMeta.status !== currentMeta.status || nextMeta.turns !== currentMeta.turns;
              currentMeta = nextMeta;
              if (changed) send({ type: "subagent_view_update", subagent: nextMeta });
              if (needsTranscriptSync || parentLive.stopped) scheduleSync(60);
              if (parentLive.stopped) {
                unwatchFile?.();
                unwatchFile = undefined;
              }
            });
          }

          return () => {
            closed = true;
            if (syncTimer) clearTimeout(syncTimer);
            unwatchFile?.();
            unsubParent?.();
          };
        });
      }
      const match = SESSION_API_RE.exec(path);
      const id = match?.[1];
      if (!match || !isSessionId(id)) return notFound();
      await awaitEvicting(id);
      const sub = match[2];
      if (method === "GET" && sub === "snapshot") {
        const snapshotRecord = await findSessionRecord(id);
        return snapshotRecord ? json({ events: (await buildBootstrapSessionEvents(id, snapshotRecord, loadScopesCatalog())) ?? [] }) : notFound();
      }
      if (method === "POST" && sub === "seen") {
        const hadRemembered = rememberedAttention.delete(id);
        const live = sessions.get(id);
        if (live) { live.markSeen(); return json({ ok: true }); }
        if (hadRemembered) { catalogChanged(); return json({ ok: true }); }
        return (starting.has(id) || (await listSessions()).some((s) => s.id === id)) ? json({ ok: true }) : notFound();
      }
      const record = await findSessionRecord(id, true);
      if (!record) return notFound();
      if (method === "GET" && match[3]) {
        const image = (await open(record, true)).getImage(match[3]);
        return image
          ? new Response(image.bytes as unknown as ByteBody, { headers: { ...HEADERS, "Content-Type": image.mimeType, "Cache-Control": "private, max-age=31536000, immutable" } })
          : json({ error: "Image not found." }, 404);
      }
      if (method === "GET" && sub === "events") {
        server.timeout(request, 0);
        if (!isLiveSession(record.id) && record.lifecycle === "archived") {
          const initialEvents = await buildArchivedSessionEvents(record, loadScopesCatalog());
          return events(request, (send) => subscribeArchivedClient(record.id, send, initialEvents));
        }
        const session = await open(record, true);
        return events(request, (send) => subscribeClient(record.id, session, send));
      }
      if (method === "POST" && sub === "archive") {
        const body = await readBody(request);
        if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) throw new RequestError("Invalid reason.");
        if (body.force !== undefined && typeof body.force !== "boolean") throw new RequestError("Invalid force flag.");
        server.timeout(request, 0);
        const result = await archiveSession(record, body.reason as string | undefined, body.force === true);
        return "conflict" in result ? json({ error: result.error, activeWork: true }, 409) : json(result);
      }
      if (method === "POST" && sub === "reopen") { server.timeout(request, 0); return json({ session: await reopenSession(record) }); }
      if (method === "POST" && sub === "action") {
        if (!isLiveSession(record.id) && record.lifecycle === "archived") {
          return json({ error: "Session is archived. Reopen it before sending actions." }, 409);
        }
        const action = validateAction(await readBody(request));
        if (action.type === "send" && action.message.trim() === "/reload") {
          if (!action.clientId) throw new RequestError("A prompt request ID is required.");
          if (action.images?.length) {
            return json({ message: { type: "send_result", clientId: action.clientId, ok: false, error: "/reload does not accept image attachments." } });
          }
          server.timeout(request, 0);
          return json({ message: await reload(record, action.clientId) });
        }
        if (action.type === "mcp_action" || action.type === "compact") server.timeout(request, 0);
        const previousAttention = action.type === "send" ? rememberedAttention.get(record.id) : undefined;
        const message = await (await open(record)).action(action);
        if (action.type === "send" && (!message || message.type !== "send_result" || message.ok)
          && previousAttention && rememberedAttention.get(record.id) === previousAttention) {
          rememberedAttention.delete(record.id);
        }
        return json({ message });
      }
      return json({ error: "Method not allowed." }, 405);
    } catch (error) {
      return json({ error: errMessage(error) }, error instanceof RequestError || error instanceof FileRequestError ? error.status : 502);
    }
  };

  const settings = { idleTimeout: 120, maxRequestBodySize: MAX_REQUEST_BYTES, fetch };
  const server = Bun.serve({ ...settings, hostname: "127.0.0.1", port });
  let lan: Bun.Server<undefined> | undefined;
  let lanRetry: ReturnType<typeof setTimeout> | undefined;
  function bindLan(hostname: string, attempt = 0): void {
    try {
      lan = Bun.serve({ ...settings, hostname, port: server.port, ...(lanTls ? { tls: lanTls } : {}) });
      if (attempt) console.log(`Pi Door Web is also listening at ${lan.url}`);
    } catch (error) {
      const delay = LAN_RETRY_DELAYS_MS[attempt];
      const retry = (error as NodeJS.ErrnoException).code === "EADDRNOTAVAIL" && delay !== undefined;
      if (attempt === 0 || !retry) console.warn(`Could not listen on ${hostname}:${server.port}: ${error}${retry ? " Retrying." : ""}`);
      if (retry) lanRetry = setTimeout(() => { lanRetry = undefined; if (!closing) bindLan(hostname, attempt + 1); }, delay);
    }
  }
  evictSession = (id: string, session: WebSession): void => {
    if (closing || starting.has(id) || sessions.get(id) !== session) return;
    clearEmptyTimer(id);
    const summary = session.summary();
    const wasActive = session.currentLifecycle === "active";
    const wasEmpty = session.isEmpty;
    if (wasActive && (summary.attention === "done" || summary.attention === "error")) setRememberedAttention(id, summary.attention, summary.attentionAt);
    else rememberedAttention.delete(id);
    sessions.delete(id);
    if (wasActive) evictingActive.add(id);
    const cleanup = session.close().catch(() => {}).then(async () => {
      if (wasActive && await isRegularFile(summary.sessionFile)) {
        await appendSessionLifecycle(summary.sessionFile!, { state: "active", by: "system" }).catch(() => {});
      }
    }).finally(() => {
      evictingActive.delete(id);
      if (evicting.get(id) === cleanup) evicting.delete(id);
      if (!wasEmpty) catalogChanged();
    });
    evicting.set(id, cleanup);
  };
  const scavenge = () => {
    if (closing || idleTimeoutMs <= 0) return;
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!starting.has(id) && !evicting.has(id) && session.idleDurationMs(now) >= idleTimeoutMs) evictSession(id, session);
    }
  };
  const scavenger = idleTimeoutMs > 0 ? setInterval(scavenge, scavengeIntervalMs) : undefined;
  if (lanHost) bindLan(lanHost);
  return {
    url: server.url,
    get lanUrl() { return lan?.url; },
    reloadAssets,
    close() {
      return closing ??= Promise.resolve().then(async () => {
        clearTimeout(lanRetry);
        clearInterval(scavenger);
        for (const timer of emptyTimers.values()) clearTimeout(timer);
        emptyTimers.clear();
        for (const dispose of streams) dispose();
        for (const entry of subagentWatchers.values()) { try { entry.watcher.close(); } catch { /* ignore */ } }
        subagentWatchers.clear();
        await Promise.all([
          server.stop(true), lan?.stop(true),
          Promise.allSettled([
            ...[...sessions].filter(([id]) => !starting.has(id)).map(([, session]) => session.close()),
            ...evicting.values(),
            ...[...starting.values()].map(async (worker) => { try { await worker.stop?.(); } finally { await worker.ready; } }),
          ]),
        ]);
      });
    },
  };
}

if (import.meta.main) {
  const stateDir = process.env.PI_DOOR_WEB_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-door-web");
  const parseIntEnv = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
    return value;
  };
  const service = await startWeb({
    stateDir,
    port: parseIntEnv("PI_DOOR_WEB_PORT", 3737, 1, 65535),
    piPath: process.env.PI_DOOR_WEB_PI,
    lanHost: process.env.PI_DOOR_WEB_LAN_HOST,
    allowedHosts: process.env.PI_DOOR_WEB_ALLOWED_HOSTS?.split(",").map((e) => e.trim()).filter(Boolean),
    idleTimeoutMs: parseIntEnv("PI_DOOR_WEB_IDLE_MINUTES", DEFAULT_IDLE_TIMEOUT_MS / 60_000, 0) * 60_000,
    tlsCert: process.env.PI_DOOR_WEB_TLS_CERT,
    tlsKey: process.env.PI_DOOR_WEB_TLS_KEY,
    pushFile: join(stateDir, "push.json"),
  });
  console.log(`Pi Door Web is listening at ${service.url}`);
  if (service.lanUrl) console.log(`Pi Door Web is also listening at ${service.lanUrl}`);
  const reload = () => {
    void service.reloadAssets().then(
      () => console.log("Pi Door Web reloaded static assets."),
      (error) => console.error(`Pi Door Web asset reload failed; keeping previous assets: ${errMessage(error)}`),
    );
  };
  const stop = async () => {
    process.off("SIGHUP", reload);
    await service.close();
  };
  process.on("SIGHUP", reload);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
