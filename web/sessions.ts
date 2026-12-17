import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, CompactionPointAgentMessage, ModelChangeAgentMessage, PiModel } from "../shared/protocol";
import { isVisibleTranscriptMessage, normalizeModelChangeMessages, type ModelRef } from "../shared/session-state";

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

export interface SessionMetadata {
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
    const line = lines[i];
    if (!line.trim()) continue;
    if (firstUserText && !line.includes("\"session_info\"")) continue;
    const entry = parseEntry(line);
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

export async function getSessionMetadata(filePath: string): Promise<SessionMetadata | null> {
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

async function listSessionDirectory(directory: string): Promise<SessionMetadata[]> {
  const dir = await fs.realpath(directory).catch(() => undefined);
  if (!dir) return [];
  const files = (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"));
  const sessions: SessionMetadata[] = [];
  for (let i = 0; i < files.length; i += 8) {
    const batch = await Promise.all(files.slice(i, i + 8).map((file) =>
      getSessionMetadata(path.join(dir, file.name)).catch(() => null)));
    for (const metadata of batch) if (metadata) sessions.push(metadata);
  }
  return sessions;
}

export async function listNativeSessions(): Promise<SessionMetadata[]> {
  const root = path.join(getAgentDir(), "sessions");
  const dirs = (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("--") && entry.name.endsWith("--"))
    .map((entry) => path.join(root, entry.name));
  const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (override && (path.isAbsolute(override) || /^~(\/|$)/.test(override))) dirs.push(getSessionDirForCwd(process.cwd()));
  const sessions: SessionMetadata[] = [];
  for (const dir of new Set(dirs)) sessions.push(...await listSessionDirectory(dir));
  return sessions;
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

function entryTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function modelFromEntries(entries: readonly Record<string, unknown>[]): ModelRef | undefined {
  let model: ModelRef | undefined;
  for (const entry of entries) {
    if (entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId) {
      model = {
        provider: typeof entry.provider === "string" && entry.provider ? entry.provider : undefined,
        modelId: entry.modelId,
      };
    } else if (entry.type === "message") {
      const msg = entry.message as { role?: unknown; provider?: unknown; model?: unknown } | undefined;
      if (msg?.role === "assistant" && typeof msg.model === "string" && msg.model) {
        model = {
          provider: typeof msg.provider === "string" && msg.provider ? msg.provider : undefined,
          modelId: msg.model,
        };
      }
    }
  }
  return model;
}

export async function enrichSessionMessages(
  sessionFile: string | undefined,
  messages: AgentMessage[],
  options: { models: readonly PiModel[]; currentModel?: PiModel },
): Promise<AgentMessage[]> {
  if (messages.length === 0) return messages;
  if (!sessionFile) return normalizeModelChangeMessages(messages, options);

  let raw: string;
  try {
    raw = await fs.readFile(sessionFile, "utf8");
  } catch {
    return normalizeModelChangeMessages(messages, options);
  }

  const entries: Record<string, unknown>[] = [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseEntry(line);
    if (!entry || entry.type === "session" || typeof entry.id !== "string" || !entry.id) continue;
    entries.push(entry);
    byId.set(entry.id, entry);
  }
  if (entries.length === 0) return normalizeModelChangeMessages(messages, options);

  const pathEntries: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let current: Record<string, unknown> | undefined = entries[entries.length - 1];
  while (current) {
    const id = current.id as string;
    if (visited.has(id)) break;
    visited.add(id);
    pathEntries.push(current);
    const parentId: string | undefined = typeof current.parentId === "string" ? current.parentId : undefined;
    current = parentId ? byId.get(parentId) : undefined;
  }
  pathEntries.reverse();

  let compactionIdx = -1;
  for (let i = 0; i < pathEntries.length; i++) {
    if (pathEntries[i].type === "compaction") compactionIdx = i;
  }

  let omittedPrefix: Record<string, unknown>[];
  let contextEntries: Record<string, unknown>[];
  let compactionBoundaryInContext = -1;
  let compactionPoint: CompactionPointAgentMessage | undefined;
  if (compactionIdx < 0) {
    omittedPrefix = [];
    contextEntries = pathEntries;
  } else {
    const compaction = pathEntries[compactionIdx];
    const firstKeptId = typeof compaction.firstKeptEntryId === "string" ? compaction.firstKeptEntryId : undefined;
    const firstKeptIdx = firstKeptId
      ? pathEntries.findIndex((entry, idx) => idx < compactionIdx && entry.id === firstKeptId)
      : -1;
    omittedPrefix = firstKeptIdx >= 0 ? pathEntries.slice(0, firstKeptIdx) : pathEntries.slice(0, compactionIdx);
    contextEntries = [compaction];
    if (firstKeptIdx >= 0) {
      for (let i = firstKeptIdx; i < compactionIdx; i++) {
        const entry = pathEntries[i];
        const msg = entry.type === "message" ? (entry.message as { role?: unknown } | undefined) : undefined;
        if (msg?.role === "system") continue;
        contextEntries.push(entry);
      }
    }
    compactionBoundaryInContext = contextEntries.length;
    compactionPoint = {
      role: "compactionPoint",
      tokensBefore: typeof compaction.tokensBefore === "number" ? compaction.tokensBefore : 0,
      timestamp: entryTimestampMs(compaction.timestamp),
    };
    for (let i = compactionIdx + 1; i < pathEntries.length; i++) {
      contextEntries.push(pathEntries[i]);
    }
  }

  const edits = new Map<string, Record<string, unknown>>();
  for (const entry of pathEntries) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      edits.set(entry.targetId, entry);
    }
  }

  const slots: Array<{ role: string; timestamp: number }> = [];
  const markersBeforeSlot = new Map<number, (ModelChangeAgentMessage | CompactionPointAgentMessage)[]>();
  let compactionPointSlot = -1;
  const pushMarker = (slotIndex: number, marker: ModelChangeAgentMessage | CompactionPointAgentMessage) => {
    const list = markersBeforeSlot.get(slotIndex) ?? [];
    list.push(marker);
    markersBeforeSlot.set(slotIndex, list);
  };

  for (let i = 0; i < contextEntries.length; i++) {
    if (i === compactionBoundaryInContext && compactionPoint) {
      compactionPointSlot = slots.length;
      pushMarker(compactionPointSlot, compactionPoint);
    }
    const entry = contextEntries[i];
    if (entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId) {
      pushMarker(slots.length, {
        role: "modelChange",
        ...(typeof entry.provider === "string" && entry.provider ? { provider: entry.provider } : {}),
        modelId: entry.modelId,
        timestamp: entryTimestampMs(entry.timestamp),
      });
      continue;
    }

    const edit = edits.get(entry.id as string);
    if (edit && edit.replacement === null) continue;

    if (entry.type === "message") {
      const msg = entry.message as { role?: unknown; timestamp?: unknown } | undefined;
      if (typeof msg?.role === "string" && msg.role !== "system") {
        slots.push({ role: msg.role, timestamp: entryTimestampMs(msg.timestamp) });
      }
    } else if (entry.type === "custom_message") {
      slots.push({ role: "custom", timestamp: entryTimestampMs(entry.timestamp) });
    } else if (entry.type === "branch_summary" && entry.summary) {
      slots.push({ role: "branchSummary", timestamp: entryTimestampMs(entry.timestamp) });
    } else if (entry.type === "compaction" && i === 0) {
      slots.push({ role: "compactionSummary", timestamp: entryTimestampMs(entry.timestamp) });
    }
  }
  if (compactionBoundaryInContext === contextEntries.length && compactionPoint) {
    compactionPointSlot = slots.length;
    pushMarker(compactionPointSlot, compactionPoint);
  }

  const aligned = slots.length === messages.length && slots.every(
    (slot, index) => slot.role === messages[index].role && slot.timestamp === messages[index].timestamp,
  );
  if (!aligned) {
    return normalizeModelChangeMessages(messages, options);
  }

  const includeCompactionPoint = compactionPointSlot > 1
    && messages.slice(1, compactionPointSlot).some(isVisibleTranscriptMessage);

  const combined: AgentMessage[] = [];
  const appendMarkers = (slotIndex: number) => {
    const markers = markersBeforeSlot.get(slotIndex);
    if (!markers) return;
    for (const marker of markers) {
      if (marker.role === "compactionPoint" && !includeCompactionPoint) continue;
      combined.push(marker);
    }
  };
  for (let i = 0; i < messages.length; i++) {
    appendMarkers(i);
    combined.push(messages[i]);
  }
  appendMarkers(messages.length);

  return normalizeModelChangeMessages(combined, {
    ...options,
    initialModel: modelFromEntries(omittedPrefix),
  });
}
