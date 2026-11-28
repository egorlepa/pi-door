import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export interface SessionInfo {
  id: string;
  filePath: string;
  title: string;
  mtimeMs: number;
  timestamp?: string;
}

export function getAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".pi", "agent");
}

export function getSessionDirForCwd(cwd: string): string {
  const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (override) {
    const expanded = override === "~" || override.startsWith("~/")
      ? path.join(os.homedir(), override.slice(1))
      : override;
    return path.resolve(cwd, expanded);
  }
  const resolved = path.resolve(cwd);
  const safePath = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(getAgentDir(), "sessions", safePath);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const text = (item as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join(" ");
}

function shortenTitle(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 60) return singleLine;
  return `${singleLine.slice(0, 57)}...`;
}

interface SessionMetadata {
  cwd: string;
  info: SessionInfo;
}

const metadataCache = new Map<string, {
  mtimeMs: number;
  size: number;
  result: Promise<SessionMetadata | null>;
}>();

function parseEntry(line: string): Record<string, unknown> | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      return entry as Record<string, unknown>;
    }
  } catch {
    // A partial append or invalid entry can be skipped after the header.
  }
  return undefined;
}

async function realpathOrResolved(filePath: string): Promise<string> {
  return fs.realpath(filePath).catch(() => path.resolve(filePath));
}

async function readSessionMeta(filePath: string, mtimeMs: number): Promise<SessionMetadata | null> {
  const file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: string;
  try {
    if (!(await file.stat()).isFile()) return null;
    raw = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  const lines = raw.trimStart().split("\n");
  const header = parseEntry(lines[0]);
  if (header?.type !== "session" || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) {
    return null;
  }

  let sessionName: string | undefined;
  let firstUserText: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const entry = parseEntry(lines[i]);
    if (entry?.type === "session_info") {
      if (typeof entry.name === "string" && entry.name.trim()) sessionName = entry.name.trim();
    } else if (!firstUserText && entry?.type === "message") {
      const msg = entry.message as Record<string, unknown> | undefined;
      if (msg?.role === "user") firstUserText = extractText(msg.content).trim();
    }
  }

  return {
    cwd: await realpathOrResolved(header.cwd),
    info: {
      id: typeof header.id === "string" && header.id ? header.id : path.basename(filePath, ".jsonl"),
      filePath,
      title: shortenTitle(sessionName || firstUserText || "Untitled session"),
      mtimeMs,
      timestamp: typeof header.timestamp === "string" ? header.timestamp : undefined,
    },
  };
}

async function getSessionMetadata(filePath: string): Promise<SessionMetadata | null> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile()) return null;
  const cached = metadataCache.get(filePath);
  if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;

  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, result: readSessionMeta(filePath, stat.mtimeMs) };
  metadataCache.set(filePath, entry);
  try {
    return await entry.result;
  } catch (err) {
    if (metadataCache.get(filePath) === entry) metadataCache.delete(filePath);
    throw err;
  }
}

export async function listSessionsForCwd(cwd: string): Promise<SessionInfo[]> {
  let dir: string;
  let entries: string[];
  try {
    dir = await fs.realpath(getSessionDirForCwd(cwd));
    entries = (await fs.readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }

  const canonicalCwd = await realpathOrResolved(cwd);
  const sessions = new Map<string, SessionInfo>();
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(async (name) => {
      try {
        const filePath = await fs.realpath(path.join(dir, name));
        const relative = path.relative(dir, filePath);
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          return null;
        }
        return await getSessionMetadata(filePath);
      } catch {
        return null;
      }
    }));
    for (const metadata of batch) {
      if (metadata?.cwd === canonicalCwd) sessions.set(metadata.info.filePath, metadata.info);
    }
  }
  return [...sessions.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export async function readEnabledModelPatterns(): Promise<string[] | null> {
  const settingsPath = path.join(getAgentDir(), "settings.json");
  try {
    const raw = await fs.readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as { enabledModels?: unknown };
    if (Array.isArray(parsed.enabledModels)) {
      const patterns = parsed.enabledModels.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
      return patterns.length > 0 ? patterns : null;
    }
  } catch {
    // ignore missing or invalid settings.json
  }
  return null;
}

export function filterModelsByPatterns<T extends { provider: string; id: string }>(
  models: T[],
  patterns: string[] | null,
  current?: { provider: string; id: string },
): T[] {
  if (!patterns || patterns.length === 0) return models;
  const regexes = patterns.map(globToRegex);
  const filtered = models.filter((m) => {
    const full = `${m.provider}/${m.id}`;
    return regexes.some((re) => re.test(full) || re.test(m.id));
  });
  if (
    current &&
    !filtered.some((m) => m.provider === current.provider && m.id === current.id)
  ) {
    const found = models.find((m) => m.provider === current.provider && m.id === current.id);
    if (found) filtered.unshift(found);
  }
  return filtered.length > 0 ? filtered : models;
}
