import { createHash, randomUUID } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip, gzipSync, constants as zlibConstants } from "node:zlib";
import { MAX_IMAGES_PER_MESSAGE, MAX_MESSAGE_CHARS, MAX_REQUEST_BYTES, type ImageContent, type ServerEvent, type SessionAction, type SessionNotification } from "../shared/protocol";
import { listSavedSessions } from "./catalog";
import { appendSessionLifecycle, readArchivedSessionSnapshot, type ArchivedSessionSnapshot } from "./sessions";
import {
  clampThinkingLevel,
  isSessionId,
  type DraftModelsResponse,
  scoreScopeMatch,
  shortenPath,
  type FolderEntry,
  type FolderListing,
  type FolderSearchResponse,
  type ScopesResponse,
  type SessionAttention,
  type SessionRecord,
  type SessionSummary,
  type WebBootstrapData,
} from "../shared/client";
import { loadDraftModels, supportedThinkingLevels } from "./models";
import { loadScopesCatalog, resolveSessionScope } from "./scopes";
import { PushService, PushStorageError, type PushSender } from "./push";
import { WebSession, type SubscribeOptions } from "./session";

interface Options {
  stateDir?: string;
  port?: number;
  piPath?: string;
  lanHost?: string;
  allowedHosts?: string[];
  idleTimeoutMs?: number;
  emptyIdleTimeoutMs?: number;
  scavengeIntervalMs?: number;
  heartbeatIntervalMs?: number;
  tlsCert?: string;
  tlsKey?: string;
  pushFile?: string;
  pushSender?: PushSender;
  notificationSound?: string;
}

interface StartingWorker {
  ready: Promise<WebSession>;
  stop?: () => Promise<void>;
}

class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const HTML = Bun.file(new URL("./workspace.html", import.meta.url));
const STATIC_ASSETS = new Map<string, { file: ReturnType<typeof Bun.file>; headers?: Record<string, string> }>([
  ["/theme.css", { file: Bun.file(new URL("./theme.css", import.meta.url)) }],
  ["/session-list.css", { file: Bun.file(new URL("../ui/session-list.css", import.meta.url)) }],
  ["/chat.css", { file: Bun.file(new URL("../ui/styles.css", import.meta.url)) }],
  ["/manifest.json", { file: Bun.file(new URL("./manifest.json", import.meta.url)), headers: { "Content-Type": "application/manifest+json; charset=utf-8" } }],
  ["/sw.js", { file: Bun.file(new URL("./sw.js", import.meta.url)), headers: { "Cache-Control": "no-cache", "Content-Type": "text/javascript; charset=utf-8", "Service-Worker-Allowed": "/" } }],
  ["/icons/icon.svg", { file: Bun.file(new URL("./icons/icon.svg", import.meta.url)), headers: { "Content-Type": "image/svg+xml" } }],
  ["/icons/icon-192.png", { file: Bun.file(new URL("./icons/icon-192.png", import.meta.url)), headers: { "Content-Type": "image/png" } }],
  ["/icons/icon-512.png", { file: Bun.file(new URL("./icons/icon-512.png", import.meta.url)), headers: { "Content-Type": "image/png" } }],
  ["/icons/icon-maskable-512.png", { file: Bun.file(new URL("./icons/icon-maskable-512.png", import.meta.url)), headers: { "Content-Type": "image/png" } }],
  ["/icons/badge-96.png", { file: Bun.file(new URL("./icons/badge-96.png", import.meta.url)), headers: { "Content-Type": "image/png" } }],
]);
const MAX_BOOTSTRAP_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_BOOTSTRAP_JSON_BYTES = 1024 * 1024;
const COMPRESSIBLE_ASSET_PATHS = new Set(["/theme.css", "/session-list.css", "/chat.css", "/manifest.json", "/sw.js", "/icons/icon.svg"]);

interface PreparedAsset {
  body: Uint8Array;
  gzip?: Uint8Array;
  hash?: string;
  headers: Record<string, string>;
}

function contentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function serializeBootstrapJson(data: WebBootstrapData): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_EMPTY_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_SCAVENGE_INTERVAL_MS = 60_000;
const MAX_NOTIFICATION_SOUND_BYTES = 1024 * 1024;
const NOTIFICATION_SOUND_MIME: Record<string, string> = {
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
};
const LAN_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16_000, 32_000];
function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding");
  if (!header) return false;
  for (const part of header.split(",")) {
    const [encoding, ...params] = part.trim().toLowerCase().split(";");
    if (encoding?.trim() !== "gzip") continue;
    const qParam = params.find((param) => param.trim().startsWith("q="));
    if (!qParam) return true;
    const q = Number(qParam.trim().slice(2));
    if (Number.isFinite(q) && q > 0) return true;
  }
  return false;
}

const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function absoluteFolderPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new RequestError("Enter a folder path.");
  const path = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path)) throw new RequestError("Enter an absolute path or a path starting with ~/.");
  return path;
}

async function loadNotificationSoundAsset(
  configuredPath: string | undefined,
): Promise<{ body: ArrayBuffer; headers: Record<string, string> } | undefined> {
  const trimmed = configuredPath?.trim();
  if (!trimmed || /^(?:off|none)$/i.test(trimmed)) return undefined;
  const candidate = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : resolve(trimmed);
  const mime = NOTIFICATION_SOUND_MIME[extname(candidate).toLowerCase()];
  if (!mime) throw new Error("Unsupported PI_DOOR_WEB_NOTIFICATION_SOUND audio format.");
  const info = await stat(candidate).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`PI_DOOR_WEB_NOTIFICATION_SOUND does not exist: ${candidate}`);
  if (info.size === 0 || info.size > MAX_NOTIFICATION_SOUND_BYTES) {
    throw new Error("PI_DOOR_WEB_NOTIFICATION_SOUND must be non-empty and at most 1 MiB.");
  }
  const body = await Bun.file(candidate).arrayBuffer();
  return {
    body,
    headers: {
      ...HEADERS,
      "Content-Type": mime,
    },
  };
}

async function canonicalDirectory(value: unknown): Promise<string> {
  const canonical = await realpath(absoluteFolderPath(value)).catch(() => undefined);
  if (!canonical || !(await stat(canonical).catch(() => undefined))?.isDirectory()) {
    throw new RequestError("That folder does not exist or is inaccessible.");
  }
  return canonical;
}

async function listFolders(input: string, complete: boolean): Promise<FolderListing> {
  const typed = absoluteFolderPath(input);
  const partial = complete && input !== "~" && !input.endsWith(sep) && !input.endsWith("/") && dirname(typed) !== typed;
  const prefix = partial ? basename(typed).toLowerCase() : "";
  const path = await canonicalDirectory(partial ? dirname(typed) : typed);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new RequestError("Could not list that folder.");
  });
  const candidates = entries.filter(({ name }) =>
    name.toLowerCase().startsWith(prefix) && (!name.startsWith(".") || prefix.startsWith(".")))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const matchedDirs: Array<{ name: string; path: string }> = [];
  for (const entry of candidates) {
    const child = join(path, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(child).catch(() => undefined))?.isDirectory())) {
      matchedDirs.push({ name: entry.name, path: child });
      if (matchedDirs.length > 100) break;
    }
  }
  const truncated = matchedDirs.length > 100;
  const visibleDirs = matchedDirs.slice(0, 100);
  const scopesByPath = new Map(loadScopesCatalog().scopes.map((scope) => [scope.path, scope.label]));
  const directories: FolderEntry[] = await Promise.all(
    visibleDirs.map(async (item) => {
      const [gitStat, realChild] = await Promise.all([
        stat(join(item.path, ".git")).catch(() => undefined),
        realpath(item.path).catch(() => item.path),
      ]);
      const scopeLabel = scopesByPath.get(realChild);
      return {
        name: item.name,
        path: item.path,
        ...(gitStat ? { isGit: true } : {}),
        ...(scopeLabel ? { scopeLabel } : {}),
      };
    }),
  );
  const ancestors: FolderEntry[] = [];
  for (let current = path;; current = dirname(current)) {
    ancestors.unshift({ name: basename(current) || current, path: current });
    if (dirname(current) === current) break;
  }
  return { path, ancestors, directories, truncated };
}

const FOLDER_SEARCH_MAX_QUERY_LENGTH = 200;
const FOLDER_SEARCH_MAX_VISITED = 500;
const FOLDER_SEARCH_MAX_RESULTS = 25;
const FOLDER_SEARCH_SKIP_DIRS = new Set([
  "node_modules", ".git", "target", "dist", "build", "vendor",
  "__pycache__", ".venv", "venv", ".next", ".nuxt", "coverage",
]);

function isFsRoot(dir: string): boolean {
  return dirname(dir) === dir;
}

async function searchFolders(
  query: string,
  extraRoots: readonly string[],
  signal?: AbortSignal,
): Promise<FolderSearchResponse> {
  if (query.length > FOLDER_SEARCH_MAX_QUERY_LENGTH) {
    throw new RequestError("Search query is too long.");
  }
  const trimmed = query.trim();
  if (!trimmed) return { query: "", directories: [], truncated: false };

  const includeHidden = trimmed
    .split(/\s+/)
    .some((token) => token.startsWith(".") || token.includes("/.") || token.includes("\\."));

  const catalog = loadScopesCatalog();
  const scopesByPath = new Map(catalog.scopes.map((scope) => [scope.path, scope.label]));
  const home = catalog.home;

  const priorityQueue: Array<{ dir: string; depth: number; maxDepth: number }> = [];
  const rootMaxDepth = new Map<string, number>();
  const enqueuePriority = (dir: string, maxDepth: number) => {
    if (!dir || isFsRoot(dir)) return;
    const existing = rootMaxDepth.get(dir);
    if (existing !== undefined) {
      if (maxDepth > existing) {
        rootMaxDepth.set(dir, maxDepth);
        const item = priorityQueue.find((entry) => entry.dir === dir && entry.depth === 0);
        if (item) item.maxDepth = maxDepth;
      }
      return;
    }
    rootMaxDepth.set(dir, maxDepth);
    priorityQueue.push({ dir, depth: 0, maxDepth });
  };

  for (const scope of catalog.scopes) {
    if (scope.path === home || isFsRoot(scope.path)) continue;
    enqueuePriority(scope.path, 5);
  }
  for (const scope of catalog.scopes) {
    if (scope.path === home || isFsRoot(scope.path)) continue;
    const parent = dirname(scope.path);
    if (parent !== home && !isFsRoot(parent)) enqueuePriority(parent, 4);
  }
  for (const rawRoot of extraRoots.slice(0, 8)) {
    if (signal?.aborted) return { query: trimmed, directories: [], truncated: false };
    const canonical = await canonicalDirectory(rawRoot).catch(() => undefined);
    if (canonical && canonical !== home && !isFsRoot(canonical)) {
      enqueuePriority(canonical, 3);
    }
  }

  const homeQueue: Array<{ dir: string; depth: number; maxDepth: number }> = [];
  if (home && !isFsRoot(home) && !rootMaxDepth.has(home)) {
    homeQueue.push({ dir: home, depth: 0, maxDepth: 3 });
  }

  const scanned = new Set<string>();
  const seenCandidates = new Set<string>();
  const matches: Array<{ entry: FolderEntry; score: number; depth: number }> = [];
  let truncated = false;

  const drainQueue = async (queue: Array<{ dir: string; depth: number; maxDepth: number }>): Promise<boolean> => {
    for (let head = 0; head < queue.length; head++) {
      if (signal?.aborted) return false;
      if (scanned.size >= FOLDER_SEARCH_MAX_VISITED) {
        truncated = true;
        return true;
      }
      const { dir, depth, maxDepth } = queue[head]!;
      const realDir = await realpath(dir).catch(() => dir);
      if (scanned.has(realDir)) continue;
      scanned.add(realDir);

      // Do not descend into subdirectories of a git repository root.
      if (depth === 0 && await stat(join(realDir, ".git")).catch(() => undefined)) {
        continue;
      }

      const entries = await readdir(realDir, { withFileTypes: true }).catch(() => undefined);
      if (!entries) continue;

      const childDirs: Array<{ name: string; path: string }> = [];
      for (const entry of entries) {
        const name = entry.name;
        if (!includeHidden && name.startsWith(".")) continue;
        if (FOLDER_SEARCH_SKIP_DIRS.has(name)) continue;
        const childPath = join(realDir, name);
        if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(childPath).catch(() => undefined))?.isDirectory())) {
          childDirs.push({ name, path: childPath });
        }
      }

      const inspected = await Promise.all(
        childDirs.map(async (item) => {
          const [gitStat, realChild] = await Promise.all([
            stat(join(item.path, ".git")).catch(() => undefined),
            realpath(item.path).catch(() => item.path),
          ]);
          return { ...item, isGit: Boolean(gitStat), realChild };
        }),
      );

      for (const item of inspected) {
        if (seenCandidates.has(item.realChild)) continue;
        seenCandidates.add(item.realChild);

        const scopeLabel = scopesByPath.get(item.realChild);
        const shortPath = shortenPath(item.path, home);
        const nameScore = scoreScopeMatch(trimmed, item.name, item.path, shortPath);
        const labelScore = scopeLabel ? scoreScopeMatch(trimmed, scopeLabel, item.path, shortPath) : null;
        const score = nameScore === null
          ? labelScore
          : labelScore === null
            ? nameScore
            : Math.min(nameScore, labelScore);

        if (score !== null) {
          matches.push({
            entry: {
              name: item.name,
              path: item.path,
              ...(item.isGit ? { isGit: true } : {}),
              ...(scopeLabel ? { scopeLabel } : {}),
            },
            score,
            depth: depth + 1,
          });
        }

        if (depth + 1 < maxDepth && !item.isGit && !scanned.has(item.realChild)) {
          queue.push({ dir: item.realChild, depth: depth + 1, maxDepth });
        }
      }
    }
    return true;
  };

  if (!(await drainQueue(priorityQueue))) {
    return { query: trimmed, directories: [], truncated: false };
  }
  if (!truncated && !(await drainQueue(homeQueue))) {
    return { query: trimmed, directories: [], truncated: false };
  }

  matches.sort((a, b) => {
    const tierDiff = Math.floor(a.score / 10) - Math.floor(b.score / 10);
    if (tierDiff !== 0) return tierDiff;
    const gitDiff = (a.entry.isGit ? 0 : 1) - (b.entry.isGit ? 0 : 1);
    if (gitDiff !== 0) return gitDiff;
    if (a.score !== b.score) return a.score - b.score;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.entry.path.length !== b.entry.path.length) return a.entry.path.length - b.entry.path.length;
    return a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true });
  });

  if (matches.length > FOLDER_SEARCH_MAX_RESULTS) truncated = true;
  return {
    query: trimmed,
    directories: matches.slice(0, FOLDER_SEARCH_MAX_RESULTS).map((m) => m.entry),
    truncated,
  };
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  const text = await request.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new RequestError("Invalid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("Expected a JSON object.");
  return body as Record<string, unknown>;
}

function validateAction(body: Record<string, unknown>): SessionAction {
  const string = (key: string, max = 1024): string => {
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
          if (!image || image.type !== "image" || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
              typeof image.mimeType !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)) {
            throw new RequestError("Invalid image attachment.");
          }
          return { type: "image", data: image.data, mimeType: image.mimeType };
        });
      }
      return { type: body.type, clientId: string("clientId", 100), message: string("message", MAX_MESSAGE_CHARS), images };
    }
    case "set_model": return { type: body.type, provider: string("provider"), modelId: string("modelId") };
    case "set_thinking_level": return { type: body.type, level: string("level", 100) };
    case "cancel_steer": return { type: body.type, id: string("id", 100) };
    case "mcp_action": {
      if (body.action !== "login" && body.action !== "reconnect") throw new RequestError("Unknown MCP action.");
      return { type: body.type, action: body.action, serverName: string("serverName", 100) };
    }
    case "respond_dialog": {
      const id = string("id", 200);
      const response = body.response as Record<string, unknown> | undefined;
      if (response?.cancelled === true) return { type: body.type, id, response: { cancelled: true } };
      if (typeof response?.confirmed === "boolean") return { type: body.type, id, response: { confirmed: response.confirmed } };
      if (typeof response?.value === "string" && response.value.length <= 512_000) return { type: body.type, id, response: { value: response.value } };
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
  const allowedHosts = (options.allowedHosts ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  for (const entry of allowedHosts) {
    if (!isIPv4(entry) && !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(entry)) {
      throw new Error("PI_DOOR_WEB_ALLOWED_HOSTS entries must be IPv4 addresses or hostnames.");
    }
  }
  const prototypeDirectory = options.stateDir ? resolve(options.stateDir) : undefined;
  const tlsCertPath = options.tlsCert?.trim();
  const tlsKeyPath = options.tlsKey?.trim();
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) {
    throw new Error("Both PI_DOOR_WEB_TLS_CERT and PI_DOOR_WEB_TLS_KEY must be set together.");
  }
  if (tlsCertPath && !lanHost) {
    throw new Error("PI_DOOR_WEB_TLS_CERT and PI_DOOR_WEB_TLS_KEY require PI_DOOR_WEB_LAN_HOST.");
  }
  const lanTls = tlsCertPath && tlsKeyPath
    ? { cert: await Bun.file(tlsCertPath).text(), key: await Bun.file(tlsKeyPath).text() }
    : undefined;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const emptyIdleTimeoutMs = options.emptyIdleTimeoutMs ?? DEFAULT_EMPTY_IDLE_TIMEOUT_MS;
  const scavengeIntervalMs = options.scavengeIntervalMs ?? DEFAULT_SCAVENGE_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) throw new Error("Invalid idleTimeoutMs.");
  if (!Number.isFinite(emptyIdleTimeoutMs) || emptyIdleTimeoutMs < 0) throw new Error("Invalid emptyIdleTimeoutMs.");
  if (!Number.isFinite(scavengeIntervalMs) || scavengeIntervalMs <= 0) throw new Error("Invalid scavengeIntervalMs.");
  if (!Number.isFinite(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) throw new Error("Invalid heartbeatIntervalMs.");
  const pushService = new PushService({
    filePath: options.pushFile,
    sender: options.pushSender,
  });
  await pushService.ready;
  const rememberedAttention = new Map<string, { attention: Exclude<SessionAttention, "dialog">; attentionAt: number }>();
  const setRememberedAttention = (id: string, attention: Exclude<SessionAttention, "dialog">, attentionAt = Date.now()) => {
    rememberedAttention.delete(id);
    if (rememberedAttention.size >= 500) {
      const oldest = rememberedAttention.keys().next().value;
      if (oldest) rememberedAttention.delete(oldest);
    }
    rememberedAttention.set(id, { attention, attentionAt });
  };
  const sessions = new Map<string, WebSession>();
  const notifySession = (event: SessionNotification) => {
    if (event.kind === "done" || event.kind === "error") {
      const live = sessions.get(event.sessionId);
      if (live && live.currentLifecycle !== "archived") {
        setRememberedAttention(event.sessionId, event.kind);
      }
    }
    void pushService.notify({
      title: event.title,
      body: event.body,
      url: `/sessions/${event.sessionId}`,
      tag: `pi-door:${event.sessionId}`,
      sessionId: event.sessionId,
      kind: event.kind,
    });
  };
  const starting = new Map<string, StartingWorker>();
  const evicting = new Map<string, Promise<void>>();
  const evictingActive = new Set<string>();
  const emptyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionSubscribers = new Map<string, Map<(message: ServerEvent) => void, SubscribeOptions>>();
  const reloadRequests = new Map<string, Promise<ServerEvent>>();
  const listeners = new Set<() => void>();
  let catalogRevision = 0;
  const catalogChanged = () => {
    catalogRevision++;
    for (const listen of listeners) listen();
  };
  let closing: Promise<void> | undefined;
  const ensureOpen = () => {
    if (closing) throw new RequestError("The service is shutting down.", 503);
  };

  const bundle = await Bun.build({
    entrypoints: [fileURLToPath(new URL("./browser.ts", import.meta.url))],
    target: "browser",
    minify: true,
  });
  if (!bundle.success || !bundle.outputs[0]) throw new Error(bundle.logs.map(String).join("\n") || "Browser build failed.");
  const javascriptBytes = new Uint8Array(await bundle.outputs[0].arrayBuffer());
  const javascriptAsset: PreparedAsset = {
    body: javascriptBytes,
    gzip: new Uint8Array(gzipSync(javascriptBytes)),
    hash: contentHash(javascriptBytes),
    headers: { ...HEADERS, "Content-Type": "text/javascript; charset=utf-8" },
  };
  const staticAssets = new Map<string, PreparedAsset>(
    await Promise.all(
      Array.from(STATIC_ASSETS, async ([assetPath, asset]) => {
        const body = new Uint8Array(await asset.file.arrayBuffer());
        const compressible = COMPRESSIBLE_ASSET_PATHS.has(assetPath);
        return [
          assetPath,
          {
            body,
            ...(compressible ? { gzip: new Uint8Array(gzipSync(body)) } : {}),
            hash: contentHash(body),
            headers: {
              ...HEADERS,
              ...(asset.file.type ? { "Content-Type": asset.file.type } : {}),
              ...asset.headers,
            },
          },
        ] as const;
      }),
    ),
  );
  const notificationSound = await loadNotificationSoundAsset(options.notificationSound);
  if (notificationSound) {
    staticAssets.set("/notification-sound", {
      body: new Uint8Array(notificationSound.body),
      headers: notificationSound.headers,
    });
  }
  const versionedAssetUrl = (assetPath: string, asset: PreparedAsset | undefined): string =>
    asset?.hash ? `${assetPath}?v=${asset.hash}` : assetPath;
  const htmlTemplate = (await HTML.text())
    .replace(`href="/chat.css"`, `href="${versionedAssetUrl("/chat.css", staticAssets.get("/chat.css"))}"`)
    .replace(`href="/session-list.css"`, `href="${versionedAssetUrl("/session-list.css", staticAssets.get("/session-list.css"))}"`)
    .replace(`href="/theme.css"`, `href="${versionedAssetUrl("/theme.css", staticAssets.get("/theme.css"))}"`)
    .replace(`src="/browser.js"`, `src="${versionedAssetUrl("/browser.js", javascriptAsset)}"`);

  const servePreparedAsset = (request: Request, url: URL, asset: PreparedAsset): Response => {
    const versioned = Boolean(asset.hash && url.searchParams.get("v") === asset.hash);
    const headers: Record<string, string> = {
      ...asset.headers,
      ...(versioned ? { "Cache-Control": "private, max-age=31536000, immutable" } : {}),
    };
    if (asset.gzip && acceptsGzip(request)) {
      headers["Content-Encoding"] = "gzip";
      headers["Vary"] = "Accept-Encoding";
      return new Response(new Uint8Array(asset.gzip), { headers });
    }
    if (asset.gzip) headers["Vary"] = "Accept-Encoding";
    return new Response(new Uint8Array(asset.body), { headers });
  };

  const clearEmptyTimer = (id: string) => {
    const timer = emptyTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      emptyTimers.delete(id);
    }
  };
  let evictSession: (id: string, session: WebSession) => void;
  const scheduleEmptyTimer = (id: string, session: WebSession, delayMs: number) => {
    clearEmptyTimer(id);
    if (closing || emptyIdleTimeoutMs <= 0 || !session.isEmpty || !session.isIdleEvictable) return;
    const timer = setTimeout(() => {
      emptyTimers.delete(id);
      if (closing || starting.has(id) || evicting.has(id) || sessions.get(id) !== session) return;
      if (!session.isEmpty || !session.isIdleEvictable) return;
      const remaining = emptyIdleTimeoutMs - session.idleDurationMs();
      if (remaining > 0) {
        scheduleEmptyTimer(id, session, remaining);
        return;
      }
      evictSession(id, session);
    }, Math.max(1, delayMs));
    emptyTimers.set(id, timer);
  };
  const syncEmptyTimer = (session: WebSession, idle: boolean) => {
    const id = session.record.id;
    if (!idle || !session.isEmpty) {
      clearEmptyTimer(id);
      return;
    }
    if (sessions.get(id) !== session) return;
    scheduleEmptyTimer(id, session, Math.max(0, emptyIdleTimeoutMs - session.idleDurationMs()));
  };

  const spawnWorker = (
    record: SessionRecord,
    previous?: WebSession,
    onReady?: (session: WebSession) => void,
  ): Promise<WebSession> => {
    record = previous?.summary() ?? record;
    const worker: StartingWorker = {
      ready: Promise.resolve().then(async () => {
        try {
          const closingPrevious = evicting.get(record.id);
          if (closingPrevious) await closingPrevious;
          if (previous) {
            clearEmptyTimer(record.id);
            previous.detachSubscribers();
            if (sessions.get(record.id) === previous) sessions.delete(record.id);
            await previous.close();
          }
          const cwd = await canonicalDirectory(record.cwd);
          const sessionFile = record.sessionFile;
          const canResume = Boolean(sessionFile && (await stat(sessionFile).catch(() => undefined))?.isFile());
          const sessionArgs = canResume ? ["--session", sessionFile!] : ["--session-id", record.id];
          ensureOpen();
          const onSessionArchived = (archivedSession: WebSession) => {
            clearEmptyTimer(archivedSession.record.id);
            rememberedAttention.delete(archivedSession.record.id);
            if (sessions.get(archivedSession.record.id) === archivedSession) {
              archivedSession.detachSubscribers();
              sessions.delete(archivedSession.record.id);
            }
            catalogChanged();
          };
          const session = new WebSession(
            { ...record, cwd, sessionFile: canResume ? sessionFile : undefined },
            sessionArgs,
            options.piPath,
            catalogChanged,
            notifySession,
            onSessionArchived,
            syncEmptyTimer,
          );
          let stopped: Promise<void> | undefined;
          worker.stop = () => stopped ??= session.close();
          await session.ready;
          ensureOpen();
          sessions.set(record.id, session);
          onReady?.(session);
          syncEmptyTimer(session, session.isIdleEvictable);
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

  const subscribeClient = (
    id: string,
    session: WebSession,
    send: (message: ServerEvent) => void,
    options: SubscribeOptions = {},
  ): () => void => {
    let map = sessionSubscribers.get(id);
    if (!map) sessionSubscribers.set(id, map = new Map());
    map.set(send, options);
    const active = sessions.get(id) ?? session;
    active.subscribe(send, options);
    return () => {
      map.delete(send);
      if (map.size === 0) sessionSubscribers.delete(id);
      const current = sessions.get(id);
      current?.unsubscribe(send);
      if (current !== active) active.unsubscribe(send);
    };
  };

  const subscribeArchivedClient = (
    id: string,
    send: (message: ServerEvent) => void,
    options: SubscribeOptions,
    initialEvents: ServerEvent[],
  ): () => void => {
    let map = sessionSubscribers.get(id);
    if (!map) sessionSubscribers.set(id, map = new Map());
    map.set(send, options);
    for (const event of initialEvents) send(event);
    return () => {
      map.delete(send);
      if (map.size === 0) sessionSubscribers.delete(id);
      sessions.get(id)?.unsubscribe(send);
    };
  };

  const archiveSession = async (
    record: SessionSummary,
    reason?: string,
    force = false,
  ): Promise<{ ok: true; discarded: boolean } | { conflict: true; error: string }> => {
    ensureOpen();
    const id = record.id;
    rememberedAttention.delete(id);
    const normalizedReason = typeof reason === "string" && reason.trim()
      ? reason.replace(/\s+/g, " ").trim().slice(0, 240)
      : undefined;
    const pendingStart = starting.get(id);
    if (pendingStart) await pendingStart.ready.catch(() => undefined);
    const live = sessions.get(id);
    if (live && !live.stopped) {
      if (live.hasActiveWork && !force) {
        return { conflict: true, error: "Session has active work running." };
      }
      const summary = live.summary();
      clearEmptyTimer(id);
      live.markArchivedByServer(normalizedReason);
      live.detachSubscribers();
      sessions.delete(id);
      let hasFile = false;
      const cleanup = (async () => {
        await live.close().catch(() => {});
        const sessionFile = summary.sessionFile;
        hasFile = Boolean(sessionFile && (await stat(sessionFile).catch(() => undefined))?.isFile());
        if (hasFile && sessionFile) {
          await appendSessionLifecycle(sessionFile, { state: "archived", by: "user", reason: normalizedReason });
        }
        const event: ServerEvent = {
          type: "session_lifecycle",
          lifecycle: "archived",
          ...(normalizedReason ? { reason: normalizedReason } : {}),
        };
        const subscribers = sessionSubscribers.get(id);
        if (subscribers) {
          for (const send of subscribers.keys()) send(event);
        }
        catalogChanged();
      })().finally(() => {
        if (evicting.get(id) === cleanup) evicting.delete(id);
      });
      evicting.set(id, cleanup);
      await cleanup;
      return { ok: true, discarded: !hasFile };
    }
    const closingPrevious = evicting.get(id);
    if (closingPrevious) await closingPrevious;
    const sessionFile = record.sessionFile;
    const hasFile = Boolean(sessionFile && (await stat(sessionFile).catch(() => undefined))?.isFile());
    if (hasFile && sessionFile) {
      await appendSessionLifecycle(sessionFile, { state: "archived", by: "user", reason: normalizedReason });
    }
    const event: ServerEvent = {
      type: "session_lifecycle",
      lifecycle: "archived",
      ...(normalizedReason ? { reason: normalizedReason } : {}),
    };
    const subscribers = sessionSubscribers.get(id);
    if (subscribers) {
      for (const send of subscribers.keys()) send(event);
    }
    catalogChanged();
    return { ok: true, discarded: !hasFile };
  };

  const reopenSession = async (record: SessionSummary): Promise<SessionSummary> => {
    ensureOpen();
    const id = record.id;
    rememberedAttention.delete(id);
    const closingPrevious = evicting.get(id);
    if (closingPrevious) await closingPrevious;
    const existing = sessions.get(id);
    if (existing && !existing.stopped && existing.currentLifecycle === "active") {
      return existing.summary();
    }
    const sessionFile = record.sessionFile;
    if (sessionFile && (await stat(sessionFile).catch(() => undefined))?.isFile()) {
      await appendSessionLifecycle(sessionFile, { state: "active", by: "user" });
    }
    const session = await open({ ...record, sessionFile }, true);
    const subscribers = sessionSubscribers.get(id);
    if (subscribers) {
      for (const [send, subOptions] of subscribers) {
        if (!session.hasSubscriber(send)) session.subscribe(send, subOptions);
      }
    }
    catalogChanged();
    return session.summary();
  };

  const reload = (record: SessionRecord, clientId: string): Promise<ServerEvent> => {
    const key = `${record.id}:${clientId}`;
    const existing = reloadRequests.get(key);
    if (existing) return existing;
    if (reloadRequests.size >= 256) reloadRequests.delete(reloadRequests.keys().next().value!);
    ensureOpen();
    if (starting.has(record.id)) {
      const busy: Promise<ServerEvent> = Promise.resolve({
        type: "send_result", clientId, ok: false, error: "Session is already starting or reloading.",
      });
      reloadRequests.set(key, busy);
      return busy;
    }
    const previous = sessions.get(record.id);
    if (previous && !previous.canReload) {
      const busy: Promise<ServerEvent> = Promise.resolve({
        type: "send_result", clientId, ok: false, error: "Cannot reload while the session is busy.",
      });
      reloadRequests.set(key, busy);
      return busy;
    }
    const ready = spawnWorker(record, previous, (session) => {
      const live = sessionSubscribers.get(record.id);
      if (!live) return;
      for (const [send, options] of live) {
        session.subscribe(send, options);
        send({ type: "ui_notice", level: "info", message: "Session reloaded." });
      }
    });
    const request = ready.then(
      (): ServerEvent => ({ type: "send_result", clientId, ok: true }),
      (error): ServerEvent => {
        const message = error instanceof Error ? error.message : String(error);
        const live = sessionSubscribers.get(record.id);
        if (live) {
          for (const send of live.keys()) send({ type: "error", message: `Reload failed: ${message}` });
        }
        return { type: "send_result", clientId, ok: false, error: message };
      },
    );
    reloadRequests.set(key, request);
    return request;
  };

  let listing: Promise<SessionSummary[]> | undefined;
  const listSessions = (): Promise<SessionSummary[]> => listing ??= (async () => {
    const saved = await listSavedSessions(prototypeDirectory);
    const scopesCatalog = loadScopesCatalog();
    for (const [id, session] of sessions) {
      if (session.isEmpty && !saved.has(id)) continue;
      saved.set(id, session.summary());
    }
    const enriched: SessionSummary[] = [];
    for (const item of saved.values()) {
      const scope = resolveSessionScope(item.cwd, scopesCatalog);
      const live = sessions.has(item.id);
      const lifecycle = !live && evictingActive.has(item.id) ? "active" : item.lifecycle;
      const remembered = !live && lifecycle !== "archived" ? rememberedAttention.get(item.id) : undefined;
      enriched.push({
        ...item,
        lifecycle,
        ...scope,
        ...(remembered && !item.attention ? remembered : {}),
      });
    }
    return enriched.sort((a, b) => b.updatedAt - a.updatedAt);
  })().finally(() => { listing = undefined; });

  const create = async (request: Request) => {
    const body = await readBody(request);
    const cwd = await canonicalDirectory(body.cwd === undefined ? "~" : body.cwd);
    let modelAction: SessionAction | undefined;
    if (body.model !== undefined) {
      if (!body.model || typeof body.model !== "object" || Array.isArray(body.model)) {
        throw new RequestError("Invalid model selection.");
      }
      const m = body.model as Record<string, unknown>;
      modelAction = validateAction({ type: "set_model", provider: m.provider, modelId: m.modelId });
    }
    let thinkingAction: SessionAction | undefined;
    if (body.thinkingLevel !== undefined) {
      thinkingAction = validateAction({ type: "set_thinking_level", level: body.thinkingLevel });
    }
    if (body.prompt !== undefined && typeof body.prompt !== "string") {
      throw new RequestError("Invalid prompt.");
    }
    let sendAction: SessionAction | undefined;
    if (body.prompt !== undefined || body.images !== undefined) {
      const rawPrompt = body.prompt ?? "";
      const hasImages = Array.isArray(body.images) && body.images.length > 0;
      if (typeof rawPrompt !== "string" || (!rawPrompt.trim() && !hasImages)) {
        throw new RequestError("Enter a message or attach an image.", 400);
      }
      sendAction = validateAction({
        type: "send",
        message: rawPrompt,
        ...(body.images !== undefined ? { images: body.images } : {}),
        clientId: typeof body.clientId === "string" && body.clientId.trim() ? body.clientId.trim() : randomUUID(),
      });
    }
    const id = randomUUID();
    const session = await open({ id, cwd, createdAt: Date.now() });
    try {
      if (
        modelAction
        && modelAction.type === "set_model"
        && (session.currentModel?.provider !== modelAction.provider || session.currentModel?.id !== modelAction.modelId)
      ) {
        try {
          await session.action(modelAction);
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError(error instanceof Error ? error.message : String(error), 400);
        }
      }
      if (
        thinkingAction
        && thinkingAction.type === "set_thinking_level"
        && session.currentThinkingLevel !== thinkingAction.level
      ) {
        try {
          await session.action(thinkingAction);
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError(error instanceof Error ? error.message : String(error), 400);
        }
      }
      if (sendAction) {
        const result = await session.action(sendAction);
        if (result && result.type === "send_result" && !result.ok) {
          throw new RequestError(result.error || "Could not send initial prompt.", 400);
        }
      }
    } catch (error) {
      clearEmptyTimer(id);
      const wasNonEmpty = !session.isEmpty;
      session.detachSubscribers();
      if (sessions.get(id) === session) sessions.delete(id);
      const cleanup = session.close().catch(() => {}).finally(() => {
        if (evicting.get(id) === cleanup) evicting.delete(id);
      });
      evicting.set(id, cleanup);
      await cleanup;
      if (wasNonEmpty) catalogChanged();
      throw error;
    }
    const summary = session.summary();
    return { ...summary, ...resolveSessionScope(summary.cwd, loadScopesCatalog()) };
  };

  const streams = new Set<() => void>();
  const encoder = new TextEncoder();
  function events(request: Request, subscribe: (push: (data: unknown) => void) => () => void): Response {
    ensureOpen();
    const useGzip = acceptsGzip(request);
    let cleanup: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let controllerClosed = false;
        let unsubscribe: (() => void) | undefined;
        const gzip = useGzip ? createGzip({ flush: zlibConstants.Z_SYNC_FLUSH }) : undefined;
        const closeController = () => {
          if (controllerClosed) return;
          controllerClosed = true;
          try { controller.close(); } catch { /* stream already closed */ }
        };
        const finish = () => disconnect(true, false);
        const abortDisconnect = () => disconnect(true, true);
        const disconnect = (close: boolean, abrupt: boolean) => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe?.();
          streams.delete(finish);
          request.signal.removeEventListener("abort", abortDisconnect);
          if (gzip) {
            if (close && !abrupt && !request.signal.aborted) {
              gzip.end();
              return;
            }
            gzip.destroy();
          }
          if (close) closeController();
        };
        cleanup = () => disconnect(false, true);
        const enqueueChunk = (chunk: Uint8Array) => {
          if (controllerClosed) return;
          if ((controller.desiredSize ?? 0) <= 0) {
            disconnect(true, true);
            return;
          }
          controller.enqueue(chunk);
        };
        if (gzip) {
          gzip.on("data", (chunk: Buffer) => enqueueChunk(new Uint8Array(chunk)));
          gzip.on("end", closeController);
          gzip.on("error", () => disconnect(true, true));
        }
        const push = (data: string) => {
          if (closed) return;
          if ((controller.desiredSize ?? 0) <= 0) {
            disconnect(true, true);
            return;
          }
          if (gzip) gzip.write(data);
          else enqueueChunk(encoder.encode(data));
        };
        const heartbeat = setInterval(() => push("event: ping\ndata: \n\n"), heartbeatIntervalMs);
        request.signal.addEventListener("abort", abortDisconnect, { once: true });
        streams.add(finish);
        if (request.signal.aborted) { abortDisconnect(); return; }
        push(": connected\n\n");
        unsubscribe = subscribe((message) => push(`data: ${JSON.stringify(message)}\n\n`));
        if (closed) unsubscribe();
      },
      cancel() { cleanup(); },
    }, { highWaterMark: 64 * 1024 * 1024, size: (chunk) => chunk?.byteLength ?? 0 });
    return new Response(stream, {
      headers: {
        ...HEADERS,
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
        "Vary": "Accept-Encoding",
        ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      },
    });
  }

  const loadDraftModelsWithFallback = (): DraftModelsResponse => {
    const catalog = loadDraftModels();
    if (catalog.models.length > 0) return catalog;
    for (const live of sessions.values()) {
      if (live.visibleModels.length > 0) {
        const models = live.visibleModels.map((m) => {
          const isCurrent = Boolean(
            live.currentModel
            && live.currentModel.provider === m.provider
            && live.currentModel.id === m.id,
          );
          const thinkingLevels = isCurrent && live.visibleThinkingLevels.length > 0
            ? [...live.visibleThinkingLevels]
            : supportedThinkingLevels(m as unknown as Record<string, unknown>);
          return { ...m, thinkingLevels };
        });
        const defaultOption = (catalog.defaultModel
          ? models.find((m) => m.provider === catalog.defaultModel!.provider && m.id === catalog.defaultModel!.id)
          : undefined)
          ?? (live.currentModel
            ? models.find((m) => m.provider === live.currentModel!.provider && m.id === live.currentModel!.id)
            : undefined);
        const defaultThinkingLevel = defaultOption
          ? clampThinkingLevel(defaultOption.thinkingLevels, catalog.defaultThinkingLevel)
          : catalog.defaultThinkingLevel;
        return { ...catalog, models, defaultThinkingLevel };
      }
    }
    return catalog;
  };

  const archivedEventsFromSnapshot = (
    record: Pick<SessionSummary, "id" | "cwd" | "sessionFile">,
    snapshot: ArchivedSessionSnapshot,
    scopesCatalog: ScopesResponse,
  ): ServerEvent[] => [
    {
      type: "init",
      state: snapshot.state,
      messages: snapshot.messages,
      models: [],
      thinkingLevels: [],
      statuses: [],
      widgets: [],
      subagents: [],
      backgroundTasks: [],
      skills: [],
      lifecycle: "archived",
      ...(snapshot.archiveReason ? { archiveReason: snapshot.archiveReason } : {}),
    },
    {
      type: "session_meta",
      session: {
        id: record.id,
        cwd: record.cwd,
        title: snapshot.title,
        sessionFile: record.sessionFile,
        lifecycle: "archived",
        ...(snapshot.archiveReason ? { archiveReason: snapshot.archiveReason } : {}),
        ...resolveSessionScope(record.cwd, scopesCatalog),
      },
    },
  ];

  const buildArchivedSessionEvents = async (
    record: Pick<SessionSummary, "id" | "cwd" | "title" | "sessionFile" | "archiveReason">,
    scopesCatalog: ScopesResponse,
  ): Promise<ServerEvent[]> => {
    const snapshot = await readArchivedSessionSnapshot(record.sessionFile, {
      id: record.id,
      title: record.title,
      archiveReason: record.archiveReason,
      lifecycle: "archived",
    });
    return archivedEventsFromSnapshot(record, snapshot, scopesCatalog);
  };

  const buildBootstrapSessionEvents = async (
    sessionId: string,
    record: SessionSummary | undefined,
    scopesCatalog: ScopesResponse,
  ): Promise<ServerEvent[] | undefined> => {
    const live = sessions.get(sessionId);
    if (live && !live.stopped) {
      return live.initialEvents().filter((event) => event.type !== "ui_dialog");
    }
    if (!record) return undefined;
    if (record.sessionFile) {
      const info = await stat(record.sessionFile).catch(() => undefined);
      if (info && info.size > MAX_BOOTSTRAP_SNAPSHOT_FILE_BYTES) return undefined;
    }
    if (!record.sessionFile) {
      return record.lifecycle === "archived"
        ? buildArchivedSessionEvents(record, scopesCatalog)
        : undefined;
    }
    const snapshot = await readArchivedSessionSnapshot(record.sessionFile, {
      id: record.id,
      title: record.title,
      archiveReason: record.archiveReason,
      lifecycle: record.lifecycle,
    });
    if (snapshot.lifecycle === "archived") {
      return archivedEventsFromSnapshot(record, snapshot, scopesCatalog);
    }
    const draftCatalog = loadDraftModelsWithFallback();
    const savedModel = snapshot.state.model;
    const matchedModel = savedModel
      ? draftCatalog.models.find((m) =>
        (savedModel.provider ? m.provider === savedModel.provider : true) && m.id === savedModel.id,
      )
      : undefined;
    const thinkingLevels = matchedModel?.thinkingLevels ?? (snapshot.state.thinkingLevel ? [snapshot.state.thinkingLevel] : []);
    const thinkingLevel = thinkingLevels.length > 0
      ? clampThinkingLevel(thinkingLevels, snapshot.state.thinkingLevel || matchedModel?.defaultThinkingLevel || draftCatalog.defaultThinkingLevel)
      : snapshot.state.thinkingLevel;
    return [
      {
        type: "init",
        state: {
          ...snapshot.state,
          model: matchedModel ?? savedModel,
          thinkingLevel,
        },
        messages: snapshot.messages,
        models: draftCatalog.models,
        thinkingLevels,
        statuses: [],
        widgets: [],
        subagents: [],
        backgroundTasks: [],
        skills: [],
        lifecycle: "active",
      },
      {
        type: "session_meta",
        session: {
          id: record.id,
          cwd: record.cwd,
          title: snapshot.title,
          sessionFile: record.sessionFile,
          lifecycle: "active",
          ...resolveSessionScope(record.cwd, scopesCatalog),
        },
      },
    ];
  };

  const fetch = async (request: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const protocol = server.url.protocol;
    const host = request.headers.get("host")?.toLowerCase() ?? "";
    const accepted = server.hostname === "127.0.0.1" ? ["127.0.0.1", "localhost"] : [server.hostname, ...allowedHosts];
    const matched = accepted.find((name) => {
      const candidate = new URL(`${protocol}//${name}:${server.port}`);
      return host === candidate.host || host === `${candidate.hostname}:${server.port}`;
    });
    if (!matched) {
      return Response.json({ error: "This service only accepts its configured addresses." }, { status: 403, headers: HEADERS });
    }
    const address = new URL(`${protocol}//${matched}:${server.port}`);
    const url = new URL(request.url);
    const path = url.pathname;
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    const isDocumentNavigation = request.method === "GET"
      && request.headers.get("sec-fetch-mode") === "navigate"
      && request.headers.get("sec-fetch-dest") === "document"
      && (path === "/" || /^\/sessions\/[A-Za-z0-9_-]{1,128}$/.test(path));
    if ((origin && origin !== address.origin) || (!isDocumentNavigation && (site === "cross-site" || site === "same-site"))) {
      return Response.json({ error: "Cross-origin requests are unavailable." }, { status: 403, headers: HEADERS });
    }
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });
    try {
      if (request.method === "GET") {
        if (path === "/" || /^\/sessions\/[A-Za-z0-9_-]{1,128}$/.test(path)) {
          const pageSessionId = path.startsWith("/sessions/") ? path.slice("/sessions/".length) : undefined;
          if (pageSessionId) {
            const pendingEvict = evicting.get(pageSessionId);
            if (pendingEvict) await pendingEvict;
          }
          const scopes = loadScopesCatalog();
          const sessionsRevision = catalogRevision;
          const allSessions = await listSessions();
          const bootstrap: WebBootstrapData = { sessions: allSessions, scopes, sessionsRevision };
          let workspaceClass = "";
          let showConversation = false;
          let pageTitle = "Pi Door";
          let status = 200;
          if (pageSessionId) {
            workspaceClass = "workspace-chat";
            showConversation = true;
            const live = sessions.get(pageSessionId);
            const record = live?.summary() ?? allSessions.find((item) => item.id === pageSessionId);
            if (record) {
              pageTitle = `${record.title} - Pi Door`;
              const sessionEvents = await buildBootstrapSessionEvents(pageSessionId, record, scopes);
              if (sessionEvents?.length) bootstrap.sessionEvents = sessionEvents;
            } else {
              status = 404;
            }
          } else {
            bootstrap.models = loadDraftModelsWithFallback();
            const queryFolder = url.searchParams.get("folder")?.trim();
            if (queryFolder) {
              const resolvedFolder = await canonicalDirectory(queryFolder).catch(() => undefined);
              if (resolvedFolder) bootstrap.queryFolder = resolvedFolder;
            }
            if (url.searchParams.get("new") === "1" || Boolean(bootstrap.queryFolder)) {
              workspaceClass = "workspace-draft";
            }
            const attentionCount = allSessions.filter((item) => item.lifecycle !== "archived" && Boolean(item.attention)).length;
            if (attentionCount > 0) pageTitle = `(${attentionCount}) Pi Door`;
          }
          let serialized = serializeBootstrapJson(bootstrap);
          if (Buffer.byteLength(serialized, "utf8") > MAX_BOOTSTRAP_JSON_BYTES && bootstrap.sessionEvents) {
            delete bootstrap.sessionEvents;
            serialized = serializeBootstrapJson(bootstrap);
          }
          let pageHtml = htmlTemplate
            .replace("<title>Pi Door</title>", () => `<title>${escapeHtml(pageTitle)}</title>`)
            .replace(
              "<script type=\"module\" blocking=\"render\"",
              () => `<script id="pi-bootstrap" type="application/json">${serialized}</script>\n  <script type="module" blocking="render"`,
            );
          if (workspaceClass) {
            pageHtml = pageHtml.replace(`<div id="workspace">`, `<div id="workspace" class="${workspaceClass}">`);
          }
          if (showConversation) {
            pageHtml = pageHtml
              .replace(`<main id="conversation" hidden>`, `<main id="conversation">`)
              .replace(`<main id="draft-stage" aria-label="New session">`, `<main id="draft-stage" aria-label="New session" hidden>`);
          }
          const htmlHeaders: Record<string, string> = {
            ...HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Vary": "Accept-Encoding",
          };
          if (acceptsGzip(request)) {
            htmlHeaders["Content-Encoding"] = "gzip";
            return new Response(new Uint8Array(gzipSync(Buffer.from(pageHtml, "utf8"))), { status, headers: htmlHeaders });
          }
          return new Response(pageHtml, { status, headers: htmlHeaders });
        }
        if (path === "/browser.js") return servePreparedAsset(request, url, javascriptAsset);
        const asset = staticAssets.get(path);
        if (asset) return servePreparedAsset(request, url, asset);
        if (path === "/notification-sound") return json({ error: "Notification sound is not configured." }, 404);
        if (path === "/api/push/vapid-key") {
          try { return json({ publicKey: pushService.publicKey }); }
          catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), error instanceof PushStorageError ? 503 : 500); }
        }
        if (path === "/api/sessions") return json({ sessions: await listSessions() });
        if (path === "/api/scopes") return json(loadScopesCatalog());
        if (path === "/api/models") return json(loadDraftModelsWithFallback());
        if (path === "/api/folders") {
          const search = url.searchParams.get("search");
          if (search !== null) {
            return json(await searchFolders(search, url.searchParams.getAll("root").slice(0, 8), request.signal));
          }
          const folder = url.searchParams.get("path") ?? "~";
          if (url.searchParams.get("select") === "1") return json({ path: await canonicalDirectory(folder) });
          return json(await listFolders(folder, url.searchParams.get("complete") === "1"));
        }
      }
      if (request.method === "POST" && path === "/api/push/subscribe") {
        const body = await readBody(request);
        try { await pushService.subscribe(body); }
        catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), error instanceof PushStorageError ? 503 : 400); }
        return json({ ok: true });
      }
      if (request.method === "POST" && path === "/api/push/unsubscribe") {
        const body = await readBody(request);
        try { await pushService.unsubscribe(body.endpoint); }
        catch (error) { throw new RequestError(error instanceof Error ? error.message : String(error), error instanceof PushStorageError ? 503 : 400); }
        return json({ ok: true });
      }
      if (request.method === "POST" && path === "/api/sessions") {
        server.timeout(request, 0);
        return json(await create(request), 201);
      }
      if (request.method === "GET" && path === "/api/sessions/events") {
        server.timeout(request, 0);
        return events(request, (push) => {
          const listen = () => push({ changed: true, revision: catalogRevision });
          listeners.add(listen);
          listen();
          return () => { listeners.delete(listen); };
        });
      }
      const match = /^\/api\/sessions\/([^/]+)\/(?:(events|action|archive|reopen|seen|snapshot)|images\/([0-9a-f]{32}))$/.exec(path);
      const id = match?.[1];
      if (!match || !isSessionId(id)) return json({ error: "Session or route not found." }, 404);
      const pendingEvict = evicting.get(id);
      if (pendingEvict) await pendingEvict;
      if (request.method === "GET" && match[2] === "snapshot") {
        const snapshotRecord = sessions.get(id)?.summary()
          ?? (await listSessions()).find((session) => session.id === id);
        if (!snapshotRecord) return json({ error: "Session or route not found." }, 404);
        const sessionEvents = await buildBootstrapSessionEvents(id, snapshotRecord, loadScopesCatalog());
        return json({ events: sessionEvents ?? [] });
      }
      if (request.method === "POST" && match[2] === "seen") {
        const hadRemembered = rememberedAttention.delete(id);
        const live = sessions.get(id);
        if (live) {
          live.markSeen();
          return json({ ok: true });
        }
        if (hadRemembered) {
          catalogChanged();
          return json({ ok: true });
        }
        if (starting.has(id) || (await listSessions()).some((session) => session.id === id)) {
          return json({ ok: true });
        }
        return json({ error: "Session or route not found." }, 404);
      }
      const record = ((await starting.get(id)?.ready.catch(() => undefined)) ?? sessions.get(id))?.summary()
        ?? (await listSessions()).find((session) => session.id === id);
      if (!record) return json({ error: "Session or route not found." }, 404);
      if (request.method === "GET" && match[3]) {
        const session = await open(record, true);
        const image = session.getImage(match[3]);
        if (!image) return json({ error: "Image not found." }, 404);
        return new Response(new Uint8Array(image.bytes), {
          headers: {
            ...HEADERS,
            "Content-Type": image.mimeType,
            "Cache-Control": "private, max-age=31536000, immutable",
          },
        });
      }
      if (request.method === "GET" && match[2] === "events") {
        server.timeout(request, 0);
        const inlineImages = url.searchParams.get("inlineImages") === "1";
        const live = sessions.get(record.id);
        const isLive = Boolean(starting.has(record.id) || (live && !live.stopped));
        if (!isLive && record.lifecycle === "archived") {
          const initialEvents = await buildArchivedSessionEvents(record, loadScopesCatalog());
          return events(request, (send) => subscribeArchivedClient(record.id, send, { inlineImages }, initialEvents));
        }
        const session = await open(record, true);
        return events(request, (send) => subscribeClient(record.id, session, send, { inlineImages }));
      }
      if (request.method === "POST" && match[2] === "archive") {
        const body = await readBody(request);
        if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) {
          throw new RequestError("Invalid reason.");
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new RequestError("Invalid force flag.");
        }
        server.timeout(request, 0);
        const result = await archiveSession(record, body.reason as string | undefined, body.force === true);
        if ("conflict" in result) return json({ error: result.error, activeWork: true }, 409);
        return json(result);
      }
      if (request.method === "POST" && match[2] === "reopen") {
        server.timeout(request, 0);
        return json({ session: await reopenSession(record) });
      }
      if (request.method === "POST" && match[2] === "action") {
        const live = sessions.get(record.id);
        const isLive = Boolean(starting.has(record.id) || (live && !live.stopped));
        if (!isLive && record.lifecycle === "archived") {
          return json({ error: "Session is archived. Reopen it before sending actions." }, 409);
        }
        const action = validateAction(await readBody(request));
        if (action.type === "send" && action.message.trim() === "/reload") {
          const clientId = action.clientId;
          if (!clientId) throw new RequestError("A prompt request ID is required.");
          if (action.images?.length) {
            return json({ message: { type: "send_result", clientId, ok: false, error: "/reload does not accept image attachments." } });
          }
          server.timeout(request, 0);
          return json({ message: await reload(record, clientId) });
        }
        if (action.type === "mcp_action" || action.type === "compact") server.timeout(request, 0);
        const previousAttention = action.type === "send" ? rememberedAttention.get(record.id) : undefined;
        const message = await (await open(record)).action(action);
        if (action.type === "send" && (!message || message.type !== "send_result" || message.ok)) {
          if (previousAttention && rememberedAttention.get(record.id) === previousAttention) {
            rememberedAttention.delete(record.id);
          }
        }
        return json({ message });
      }
      return json({ error: "Method not allowed." }, 405);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof RequestError ? error.status : 502);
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
      if (attempt === 0 || !retry) {
        console.warn(`Could not listen on ${hostname}:${server.port}: ${error}${retry ? " Retrying." : ""}`);
      }
      if (retry) {
        lanRetry = setTimeout(() => {
          lanRetry = undefined;
          if (!closing) bindLan(hostname, attempt + 1);
        }, delay);
      }
    }
  }
  evictSession = (id: string, session: WebSession): void => {
    if (closing || starting.has(id) || sessions.get(id) !== session) return;
    clearEmptyTimer(id);
    const summary = session.summary();
    const wasActive = session.currentLifecycle === "active";
    const wasEmpty = session.isEmpty;
    if (wasActive && (summary.attention === "done" || summary.attention === "error")) {
      setRememberedAttention(id, summary.attention, summary.attentionAt);
    } else {
      rememberedAttention.delete(id);
    }
    sessions.delete(id);
    if (wasActive) evictingActive.add(id);
    const cleanup = session.close().catch(() => {}).then(async () => {
      if (wasActive && summary.sessionFile && (await stat(summary.sessionFile).catch(() => undefined))?.isFile()) {
        await appendSessionLifecycle(summary.sessionFile, { state: "active", by: "system" }).catch(() => {});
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
      if (starting.has(id) || evicting.has(id)) continue;
      if (session.idleDurationMs(now) >= idleTimeoutMs) evictSession(id, session);
    }
  };
  const scavenger = idleTimeoutMs > 0 ? setInterval(scavenge, scavengeIntervalMs) : undefined;
  if (lanHost) bindLan(lanHost);
  return {
    url: server.url,
    get lanUrl() { return lan?.url; },
    close() {
      return closing ??= Promise.resolve().then(async () => {
        clearTimeout(lanRetry);
        clearInterval(scavenger);
        for (const timer of emptyTimers.values()) clearTimeout(timer);
        emptyTimers.clear();
        for (const dispose of streams) dispose();
        await Promise.all([
          server.stop(true),
          lan?.stop(true),
          Promise.allSettled([
            ...[...sessions].filter(([id]) => !starting.has(id)).map(([, session]) => session.close()),
            ...evicting.values(),
            ...[...starting.values()].map(async (worker) => {
              try { await worker.stop?.(); }
              finally { await worker.ready; }
            }),
          ]),
        ]);
      });
    },
  };
}

if (import.meta.main) {
  const stateDir = process.env.PI_DOOR_WEB_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-door-web");
  const rawPort = process.env.PI_DOOR_WEB_PORT?.trim();
  let port = 3737;
  if (rawPort) {
    if (!/^\d+$/.test(rawPort)) throw new Error("Invalid PI_DOOR_WEB_PORT.");
    port = Number(rawPort);
    if (port < 1 || port > 65535) throw new Error("Invalid PI_DOOR_WEB_PORT.");
  }
  const rawIdleMinutes = process.env.PI_DOOR_WEB_IDLE_MINUTES?.trim();
  let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
  if (rawIdleMinutes) {
    if (!/^\d+$/.test(rawIdleMinutes)) throw new Error("Invalid PI_DOOR_WEB_IDLE_MINUTES.");
    idleTimeoutMs = Number(rawIdleMinutes) * 60_000;
  }
  const allowedHosts = process.env.PI_DOOR_WEB_ALLOWED_HOSTS?.split(",").map((entry) => entry.trim()).filter(Boolean);
  const service = await startWeb({
    stateDir,
    port,
    piPath: process.env.PI_DOOR_WEB_PI,
    lanHost: process.env.PI_DOOR_WEB_LAN_HOST,
    allowedHosts,
    idleTimeoutMs,
    tlsCert: process.env.PI_DOOR_WEB_TLS_CERT,
    tlsKey: process.env.PI_DOOR_WEB_TLS_KEY,
    pushFile: join(stateDir, "push.json"),
    notificationSound: process.env.PI_DOOR_WEB_NOTIFICATION_SOUND,
  });
  console.log(`Pi Door Web is listening at ${service.url}`);
  if (service.lanUrl) console.log(`Pi Door Web is also listening at ${service.lanUrl}`);
  const stop = async () => { await service.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
