import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage, CompactionPointAgentMessage, ModelChangeAgentMessage, PiModel, RpcSessionState, SessionLifecycle, SubagentItem } from "../shared/protocol";
import { isSessionId } from "../shared/client";
import { parseUserMessage } from "../shared/attached-files";
import { isVisibleTranscriptMessage, normalizeModelChangeMessages, type ModelRef } from "../shared/session-state";
import { expandHome, getAgentDir, lruSet, mapWithConcurrency } from "./fs-utils";

export { getAgentDir, readEnabledModelPatterns } from "./fs-utils";

export const LIFECYCLE_ENTRY_TYPE = "pi-door:lifecycle";
export const SUBAGENT_REGISTRY_ENTRY_TYPE = "subagent-registry";

const SESSION_INFO_BUF = Buffer.from("\"session_info\"");
const LIFECYCLE_BUF = Buffer.from(LIFECYCLE_ENTRY_TYPE);
const SUBAGENT_REGISTRY_BUF = Buffer.from("\"subagent-registry\"");
const MAX_INBOX_SUBAGENTS = 20;
const MESSAGE_BUF = Buffer.from("\"message\"");
const USER_ROLE_BUF = Buffer.from("\"user\"");
const LINE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_JSONL_LINE_BYTES = 32 * 1024 * 1024;
const METADATA_CACHE_MAX = 1024;
const FAST_PARSE_LIMIT_BYTES = 8192;
const READ_FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface SubagentRegistryRecord {
  id: string;
  ref: string;
  name: string;
  type?: string;
  cwd: string;
  model?: string;
  thinking?: string;
  sessionFile: string;
  turns: number;
  tokens: number;
  startedAt: number;
  activeMs: number;
}

export interface SessionInfo {
  id: string;
  filePath: string;
  title: string;
  mtimeMs: number;
  timestamp?: string;
  lifecycle: SessionLifecycle;
  archiveReason?: string;
  subagents?: SubagentItem[];
}

export interface SessionMetadata {
  cwd: string;
  info: SessionInfo;
}

export interface ArchivedSessionSnapshot {
  state: RpcSessionState;
  messages: AgentMessage[];
  title: string;
  lifecycle: SessionLifecycle;
  archiveReason?: string;
}

type JsonEntry = Record<string, unknown>;
type TranscriptMarker = ModelChangeAgentMessage | CompactionPointAgentMessage;
interface SessionMetaFields {
  sessionName?: string;
  firstUserText?: string;
  lifecycle?: SessionLifecycle;
  archiveReason?: string;
  subagents?: Map<string, SubagentRegistryRecord>;
}
interface ContextWindow {
  omittedPrefix: JsonEntry[];
  contextEntries: JsonEntry[];
  compactionBoundaryInContext: number;
  compactionPoint?: CompactionPointAgentMessage;
}

const metadataCache = new Map<string, { ino: number; mtimeMs: number; size: number; result: Promise<SessionMetadata | null> }>();

export function getSubagentsDirForSessionFile(parentSessionFile: string): string {
  return path.resolve(path.dirname(parentSessionFile), `${path.basename(parentSessionFile, ".jsonl")}.subagents`);
}

function parseSubagentRegistryEntry(entry: JsonEntry, subagentsDir: string): SubagentRegistryRecord | undefined {
  if (entry.type !== "custom" || entry.customType !== SUBAGENT_REGISTRY_ENTRY_TYPE) return undefined;
  const data = entry.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") return undefined;
  const { id, ref, name, type, cwd, model, thinking, sessionFile, turns, tokens, startedAt, activeMs } = data;
  if (!isSessionId(id) || typeof ref !== "string" || !ref || typeof name !== "string" || !name) return undefined;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return undefined;
  if (typeof sessionFile !== "string" || path.basename(sessionFile) !== `${id}.jsonl`) return undefined;
  if (path.basename(path.dirname(sessionFile)) !== path.basename(subagentsDir)) return undefined;
  if (typeof turns !== "number" || !Number.isFinite(turns) || typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || typeof activeMs !== "number" || !Number.isFinite(activeMs)) return undefined;
  return {
    id,
    ref,
    name,
    ...(typeof type === "string" && type ? { type } : {}),
    cwd,
    ...(typeof model === "string" && model ? { model } : {}),
    ...(typeof thinking === "string" && thinking ? { thinking } : {}),
    sessionFile: path.join(subagentsDir, `${id}.jsonl`),
    turns,
    tokens,
    startedAt,
    activeMs,
  };
}

export async function readSubagentRegistry(parentSessionFile: string): Promise<Map<string, SubagentRegistryRecord>> {
  const subagentsDir = getSubagentsDirForSessionFile(parentSessionFile);
  const registry = new Map<string, SubagentRegistryRecord>();
  await forEachJsonlLine(parentSessionFile, (lineBuf) => {
    if (lineBuf.length === 0 || !lineBuf.includes(SUBAGENT_REGISTRY_BUF)) return;
    const entry = parseEntry(lineBuf.toString("utf8"));
    if (!entry) return;
    const record = parseSubagentRegistryEntry(entry, subagentsDir);
    if (record) registry.set(record.id, record);
  }).catch(() => {});
  return registry;
}

export function getSessionDirForCwd(cwd: string): string {
  const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (override) return path.resolve(cwd, expandHome(override));
  const safePath = `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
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

const shortenTitle = (raw: string): string => {
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length <= 60 ? s : `${s.slice(0, 57)}...`;
};

function parseEntry(line: string): JsonEntry | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry as JsonEntry;
  } catch { /* skip partial append or malformed entry */ }
  return undefined;
}

function parseLifecycleUpdate(entry: JsonEntry): { state: SessionLifecycle; reason?: string } | undefined {
  if (entry.type !== "custom" || entry.customType !== LIFECYCLE_ENTRY_TYPE) return undefined;
  const data = entry.data as { state?: unknown; reason?: unknown } | undefined;
  if (data?.state !== "active" && data?.state !== "archived") return undefined;
  const reason = data.state === "archived" && typeof data.reason === "string" && data.reason.trim() ? data.reason.trim() : undefined;
  return { state: data.state, reason };
}

async function readRegularFileUtf8(filePath: string): Promise<string | undefined> {
  const file = await fs.open(filePath, READ_FILE_FLAGS);
  try { return (await file.stat()).isFile() ? await file.readFile("utf8") : undefined; }
  finally { await file.close(); }
}

async function forEachJsonlLine(
  filePath: string,
  onLine: (line: Buffer) => boolean | void,
): Promise<{ exists: boolean; hasBytes: boolean; endsWithNewline: boolean }> {
  const file = await fs.open(filePath, READ_FILE_FLAGS);
  try {
    if (!(await file.stat()).isFile()) return { exists: false, hasBytes: false, endsWithNewline: true };
    const buf = Buffer.allocUnsafe(LINE_READ_CHUNK_BYTES);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skippingLine = false;
    let hasBytes = false;
    let lastByte = 0x0a;
    while (true) {
      const { bytesRead } = await file.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hasBytes = true;
      lastByte = buf[bytesRead - 1]!;
      let start = 0;
      while (start < bytesRead) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1 || nl >= bytesRead) {
          if (!skippingLine) {
            const chunkLen = bytesRead - start;
            if (pendingBytes + chunkLen > MAX_JSONL_LINE_BYTES) {
              pending = [];
              pendingBytes = 0;
              skippingLine = true;
            } else {
              pending.push(Buffer.from(buf.subarray(start, bytesRead)));
              pendingBytes += chunkLen;
            }
          }
          break;
        }
        if (skippingLine) {
          skippingLine = false;
          start = nl + 1;
          continue;
        }
        const slice = buf.subarray(start, nl);
        if (pendingBytes + slice.length > MAX_JSONL_LINE_BYTES) {
          pending = [];
          pendingBytes = 0;
          start = nl + 1;
          continue;
        }
        const line = pending.length === 0 ? slice : Buffer.concat([...pending, slice], pendingBytes + slice.length);
        pending = [];
        pendingBytes = 0;
        if (onLine(line) === false) return { exists: true, hasBytes, endsWithNewline: lastByte === 0x0a };
        start = nl + 1;
      }
    }
    if (!skippingLine && pendingBytes > 0) onLine(Buffer.concat(pending, pendingBytes));
    return { exists: true, hasBytes, endsWithNewline: lastByte === 0x0a };
  } finally {
    await file.close();
  }
}

async function realpathOrResolved(filePath: string, memo?: Map<string, string>): Promise<string> {
  const cached = memo?.get(filePath);
  if (cached !== undefined) return cached;
  const resolved = await fs.realpath(filePath).catch(() => path.resolve(filePath));
  memo?.set(filePath, resolved);
  return resolved;
}

function applyMetaEntry(entry: JsonEntry, meta: SessionMetaFields, subagentsDir?: string): void {
  if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
    meta.sessionName = entry.name.trim();
  } else if (entry.type === "custom" && entry.customType === LIFECYCLE_ENTRY_TYPE) {
    const update = parseLifecycleUpdate(entry);
    if (update) { meta.lifecycle = update.state; meta.archiveReason = update.reason; }
  } else if (subagentsDir && entry.type === "custom" && entry.customType === SUBAGENT_REGISTRY_ENTRY_TYPE) {
    const record = parseSubagentRegistryEntry(entry, subagentsDir);
    if (record) (meta.subagents ??= new Map()).set(record.id, record);
  } else if (!meta.firstUserText && entry.type === "message") {
    const msg = entry.message as JsonEntry | undefined;
    if (msg?.role === "user") {
      const parsed = parseUserMessage(extractText(msg.content).trim());
      const label = [parsed.skill ? `/${parsed.skill.name}` : "", parsed.text].filter(Boolean).join(" ")
        || parsed.files.map((f) => f.name).join(", ");
      meta.firstUserText = label.replace(/\s+/g, " ").trim();
    }
  }
}

async function readSessionMeta(filePath: string, mtimeMs: number, cwdMemo?: Map<string, string>): Promise<SessionMetadata | null> {
  let header: JsonEntry | undefined;
  let sawHeader = false;
  const meta: SessionMetaFields = {};
  const subagentsDir = getSubagentsDirForSessionFile(filePath);
  const { exists } = await forEachJsonlLine(filePath, (lineBuf) => {
    if (lineBuf.length === 0) return;
    if (!sawHeader) {
      const text = lineBuf.toString("utf8").trimStart();
      if (!text) return;
      sawHeader = true;
      header = parseEntry(text);
      if (header?.type !== "session" || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) {
        header = undefined;
        return false;
      }
      return;
    }
    if (
      !lineBuf.includes(SESSION_INFO_BUF)
      && !lineBuf.includes(LIFECYCLE_BUF)
      && !lineBuf.includes(SUBAGENT_REGISTRY_BUF)
      && !(!meta.firstUserText && lineBuf.includes(MESSAGE_BUF) && lineBuf.includes(USER_ROLE_BUF))
    ) return;
    const entry = parseEntry(lineBuf.toString("utf8"));
    if (entry) applyMetaEntry(entry, meta, subagentsDir);
  });
  if (!exists || !header) return null;
  let subagents: SubagentItem[] | undefined;
  if (meta.subagents && meta.subagents.size > 0) {
    const candidates = [...meta.subagents.values()].sort((a, b) => b.startedAt - a.startedAt);
    const verified = await mapWithConcurrency(candidates, 8, async (record) => {
      const st = await fs.lstat(record.sessionFile).catch(() => undefined);
      return st?.isFile() ? record : undefined;
    });
    const list = verified
      .filter((r): r is SubagentRegistryRecord => r !== undefined)
      .slice(0, MAX_INBOX_SUBAGENTS)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((r): SubagentItem => ({
        id: r.id,
        ref: r.ref,
        name: r.name,
        ...(r.type ? { type: r.type } : {}),
        cwd: r.cwd,
        ...(r.model ? { model: r.model } : {}),
        ...(r.thinking ? { thinking: r.thinking } : {}),
        status: "stopped",
        turns: r.turns,
        tokens: r.tokens,
        startedAt: r.startedAt,
        activeMs: r.activeMs,
      }));
    if (list.length > 0) subagents = list;
  }
  return {
    cwd: await realpathOrResolved(header.cwd as string, cwdMemo),
    info: {
      id: typeof header.id === "string" && header.id ? header.id : path.basename(filePath, ".jsonl"),
      filePath,
      title: shortenTitle(meta.sessionName || meta.firstUserText || "Untitled session"),
      mtimeMs,
      timestamp: typeof header.timestamp === "string" ? header.timestamp : undefined,
      lifecycle: meta.lifecycle ?? "archived",
      ...(meta.archiveReason ? { archiveReason: meta.archiveReason } : {}),
      ...(subagents ? { subagents } : {}),
    },
  };
}

export async function getSessionMetadata(filePath: string, cwdMemo?: Map<string, string>): Promise<SessionMetadata | null> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile()) return null;
  const cached = metadataCache.get(filePath);
  if (cached?.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;
  const entry = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, result: readSessionMeta(filePath, stat.mtimeMs, cwdMemo) };
  lruSet(metadataCache, filePath, entry, METADATA_CACHE_MAX);
  try { return await entry.result; }
  catch (err) {
    if (metadataCache.get(filePath) === entry) metadataCache.delete(filePath);
    throw err;
  }
}

async function listSessionDirectory(
  directory: string,
  cwdMemo: Map<string, string>,
  seenFiles: Set<string>,
  scannedDirs: Set<string>,
): Promise<SessionMetadata[]> {
  const dir = await fs.realpath(directory).catch(() => undefined);
  if (!dir) return [];
  scannedDirs.add(dir);
  const files = (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"));
  const batch = await mapWithConcurrency(files, 8, (file) => {
    const fullPath = path.join(dir, file.name);
    seenFiles.add(fullPath);
    return getSessionMetadata(fullPath, cwdMemo).catch(() => null);
  });
  return batch.filter((m): m is SessionMetadata => m !== null);
}

export async function listNativeSessions(): Promise<SessionMetadata[]> {
  const root = path.join(getAgentDir(), "sessions");
  const dirs = (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("--") && entry.name.endsWith("--"))
    .map((entry) => path.join(root, entry.name));
  const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (override && (path.isAbsolute(override) || /^~(\/|$)/.test(override))) dirs.push(getSessionDirForCwd(process.cwd()));
  const cwdMemo = new Map<string, string>();
  const seenFiles = new Set<string>();
  const scannedDirs = new Set<string>();
  const groups = await mapWithConcurrency([...new Set(dirs)], 4, (dir) => listSessionDirectory(dir, cwdMemo, seenFiles, scannedDirs));
  for (const cachedPath of metadataCache.keys()) {
    if (scannedDirs.has(path.dirname(cachedPath)) && !seenFiles.has(cachedPath)) metadataCache.delete(cachedPath);
  }
  return groups.flat();
}

export function filterModelsByPatterns<T extends { provider: string; id: string }>(
  models: T[],
  patterns: string[] | null,
  current?: { provider: string; id: string },
): T[] {
  if (!patterns?.length) return models;
  const regexes = patterns.map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`));
  const filtered = models.filter((m) => regexes.some((re) => re.test(`${m.provider}/${m.id}`) || re.test(m.id)));
  if (current && !filtered.some((m) => m.provider === current.provider && m.id === current.id)) {
    const found = models.find((m) => m.provider === current.provider && m.id === current.id);
    if (found) filtered.unshift(found);
  }
  return filtered.length > 0 ? filtered : models;
}

function entryTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function modelFromEntries(entries: readonly JsonEntry[]): ModelRef | undefined {
  let model: ModelRef | undefined;
  for (const entry of entries) {
    let provider: unknown;
    let modelId: unknown;
    if (entry.type === "model_change") ({ provider, modelId } = entry);
    else if (entry.type === "message") {
      const msg = entry.message as { role?: unknown; provider?: unknown; model?: unknown } | undefined;
      if (msg?.role !== "assistant") continue;
      ({ provider, model: modelId } = msg);
    }
    if (typeof modelId === "string" && modelId) {
      model = { provider: typeof provider === "string" && provider ? provider : undefined, modelId };
    }
  }
  return model;
}

function parseSessionEntries(raw: string): SessionMetaFields & { entries: JsonEntry[]; byId: Map<string, JsonEntry> } {
  const entries: JsonEntry[] = [];
  const byId = new Map<string, JsonEntry>();
  const meta: SessionMetaFields = {};
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseEntry(line);
    if (!entry || entry.type === "session") continue;
    applyMetaEntry(entry, meta);
    if (typeof entry.id === "string" && entry.id) {
      entries.push(entry);
      byId.set(entry.id, entry);
    }
  }
  return { entries, byId, ...meta };
}

function resolveEntryPath(entries: JsonEntry[], byId: Map<string, JsonEntry>): JsonEntry[] {
  const pathEntries: JsonEntry[] = [];
  const visited = new Set<string>();
  let current: JsonEntry | undefined = entries[entries.length - 1];
  while (current) {
    const id = current.id as string;
    if (visited.has(id)) break;
    visited.add(id);
    pathEntries.push(current);
    current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
  }
  return pathEntries.reverse();
}

function partitionCompactionContext(pathEntries: JsonEntry[]): ContextWindow {
  let compactionIdx = -1;
  for (let i = 0; i < pathEntries.length; i++) if (pathEntries[i]!.type === "compaction") compactionIdx = i;
  if (compactionIdx < 0) return { omittedPrefix: [], contextEntries: pathEntries, compactionBoundaryInContext: -1 };
  const compaction = pathEntries[compactionIdx]!;
  const firstKeptId = typeof compaction.firstKeptEntryId === "string" ? compaction.firstKeptEntryId : undefined;
  const firstKeptIdx = firstKeptId ? pathEntries.findIndex((e, idx) => idx < compactionIdx && e.id === firstKeptId) : -1;
  const contextEntries: JsonEntry[] = [compaction];
  if (firstKeptIdx >= 0) {
    for (let i = firstKeptIdx; i < compactionIdx; i++) {
      const e = pathEntries[i]!;
      if (e.type !== "message" || (e.message as { role?: unknown } | undefined)?.role !== "system") contextEntries.push(e);
    }
  }
  const compactionBoundaryInContext = contextEntries.length;
  for (let i = compactionIdx + 1; i < pathEntries.length; i++) contextEntries.push(pathEntries[i]!);
  return {
    omittedPrefix: pathEntries.slice(0, firstKeptIdx >= 0 ? firstKeptIdx : compactionIdx),
    contextEntries,
    compactionBoundaryInContext,
    compactionPoint: {
      role: "compactionPoint",
      tokensBefore: typeof compaction.tokensBefore === "number" ? compaction.tokensBefore : 0,
      timestamp: entryTimestampMs(compaction.timestamp),
    },
  };
}

function collectContextMarkers<T>(
  pathEntries: JsonEntry[],
  onEntry: (entry: JsonEntry, contextIndex: number, replacement?: JsonEntry) => T | undefined,
) {
  const window = partitionCompactionContext(pathEntries);
  const edits = new Map<string, JsonEntry>();
  for (const e of pathEntries) if (e.type === "context_edit" && typeof e.targetId === "string") edits.set(e.targetId, e);
  const items: T[] = [];
  const markersBeforeSlot = new Map<number, TranscriptMarker[]>();
  let compactionPointSlot = -1;
  const pushMarker = (slot: number, marker: TranscriptMarker) => {
    const list = markersBeforeSlot.get(slot);
    if (list) list.push(marker);
    else markersBeforeSlot.set(slot, [marker]);
  };
  for (let i = 0; i < window.contextEntries.length; i++) {
    if (i === window.compactionBoundaryInContext && window.compactionPoint) {
      pushMarker(compactionPointSlot = items.length, window.compactionPoint);
    }
    const entry = window.contextEntries[i]!;
    if (entry.type === "model_change" && typeof entry.modelId === "string" && entry.modelId) {
      pushMarker(items.length, {
        role: "modelChange",
        ...(typeof entry.provider === "string" && entry.provider ? { provider: entry.provider } : {}),
        modelId: entry.modelId,
        timestamp: entryTimestampMs(entry.timestamp),
      });
      continue;
    }
    const edit = edits.get(entry.id as string);
    if (edit && edit.replacement === null) continue;
    const replacement = edit?.replacement && typeof edit.replacement === "object" ? edit.replacement as JsonEntry : undefined;
    const item = onEntry(entry, i, replacement);
    if (item !== undefined) items.push(item);
  }
  if (window.compactionBoundaryInContext === window.contextEntries.length && window.compactionPoint) {
    pushMarker(compactionPointSlot = items.length, window.compactionPoint);
  }
  return { window, items, markersBeforeSlot, compactionPointSlot };
}

function insertTranscriptMarkers(
  messages: AgentMessage[],
  markersBeforeSlot: Map<number, TranscriptMarker[]>,
  compactionPointSlot: number,
): AgentMessage[] {
  const includeCompaction = compactionPointSlot > 1 && messages.slice(1, compactionPointSlot).some(isVisibleTranscriptMessage);
  const combined: AgentMessage[] = [];
  const appendMarkers = (slot: number) => {
    const markers = markersBeforeSlot.get(slot);
    if (!markers) return;
    for (const marker of markers) if (marker.role !== "compactionPoint" || includeCompaction) combined.push(marker);
  };
  for (let i = 0; i < messages.length; i++) {
    appendMarkers(i);
    combined.push(messages[i]!);
  }
  appendMarkers(messages.length);
  return combined;
}

export async function enrichSessionMessages(
  sessionFile: string | undefined,
  messages: AgentMessage[],
  options: { models: readonly PiModel[]; currentModel?: PiModel },
): Promise<AgentMessage[]> {
  if (messages.length === 0) return messages;
  const raw = sessionFile ? await readRegularFileUtf8(sessionFile).catch(() => undefined) : undefined;
  const parsed = raw ? parseSessionEntries(raw) : undefined;
  if (!parsed || parsed.entries.length === 0) return normalizeModelChangeMessages(messages, options);
  const { window, items: slots, markersBeforeSlot, compactionPointSlot } = collectContextMarkers<{ role: string; timestamp: number }>(
    resolveEntryPath(parsed.entries, parsed.byId),
    (entry, i) => {
      if (entry.type === "message") {
        const msg = entry.message as { role?: unknown; timestamp?: unknown } | undefined;
        if (typeof msg?.role === "string" && msg.role !== "system") return { role: msg.role, timestamp: entryTimestampMs(msg.timestamp) };
      } else if (entry.type === "custom_message") return { role: "custom", timestamp: entryTimestampMs(entry.timestamp) };
      else if (entry.type === "branch_summary" && entry.summary) return { role: "branchSummary", timestamp: entryTimestampMs(entry.timestamp) };
      else if (entry.type === "compaction" && i === 0) return { role: "compactionSummary", timestamp: entryTimestampMs(entry.timestamp) };
      return undefined;
    },
  );
  const aligned = slots.length === messages.length && slots.every((s, idx) => s.role === messages[idx]!.role && s.timestamp === messages[idx]!.timestamp);
  if (!aligned) return normalizeModelChangeMessages(messages, options);
  return normalizeModelChangeMessages(insertTranscriptMarkers(messages, markersBeforeSlot, compactionPointSlot), {
    ...options,
    initialModel: modelFromEntries(window.omittedPrefix),
  });
}

const emptySnapshot = (
  sessionFile: string | undefined,
  id: string,
  title: string,
  lifecycle: SessionLifecycle,
  archiveReason?: string,
): ArchivedSessionSnapshot => ({
  state: { thinkingLevel: "", isStreaming: false, isCompacting: false, sessionFile, sessionId: id, sessionName: title, messageCount: 0, pendingMessageCount: 0 },
  messages: [],
  title,
  lifecycle,
  ...(archiveReason ? { archiveReason } : {}),
});

export async function readArchivedSessionSnapshot(
  sessionFile: string | undefined,
  fallback: { id: string; title: string; archiveReason?: string; lifecycle?: SessionLifecycle },
): Promise<ArchivedSessionSnapshot> {
  const fallbackLifecycle: SessionLifecycle = fallback.lifecycle ?? "archived";
  const raw = sessionFile ? await readRegularFileUtf8(sessionFile).catch(() => undefined) : undefined;
  if (raw === undefined) return emptySnapshot(sessionFile, fallback.id, fallback.title, fallbackLifecycle, fallback.archiveReason);
  const loaded = parseSessionEntries(raw);
  const lifecycle: SessionLifecycle = loaded.lifecycle ?? fallbackLifecycle;
  const archiveReason = loaded.lifecycle ? loaded.archiveReason : fallback.archiveReason;
  const title = shortenTitle(loaded.sessionName || loaded.firstUserText || fallback.title || "Untitled session");
  if (loaded.entries.length === 0) return emptySnapshot(sessionFile, fallback.id, title, lifecycle, archiveReason);

  const pathEntries = resolveEntryPath(loaded.entries, loaded.byId);
  let thinkingLevel = "";
  for (const entry of pathEntries) {
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
  }
  const { window, items: rawMessages, markersBeforeSlot, compactionPointSlot } = collectContextMarkers<AgentMessage>(
    pathEntries,
    (entry, i, replacement) => {
      if (entry.type === "message") {
        const msg = entry.message as JsonEntry | undefined;
        if (typeof msg?.role !== "string" || msg.role === "system") return undefined;
        const merged = replacement ? { ...msg, ...replacement } : msg;
        const content = merged.role === "assistant" && Array.isArray(merged.content)
          ? merged.content.map((b) => {
              if (b && typeof b === "object" && (b as { type?: unknown }).type === "thinking" && "thinkingSignature" in b) {
                const { thinkingSignature: _, ...rest } = b as JsonEntry;
                return rest;
              }
              return b;
            })
          : merged.content;
        return { ...merged, content, timestamp: entryTimestampMs(merged.timestamp ?? entry.timestamp) } as unknown as AgentMessage;
      }
      if (entry.type === "custom_message") {
        const content = replacement && "content" in replacement ? replacement.content : entry.content;
        return {
          role: "custom",
          customType: typeof entry.customType === "string" ? entry.customType : "custom",
          content: (typeof content === "string" || Array.isArray(content) ? content : "") as AgentMessage extends { role: "custom"; content: infer C } ? C : never,
          ...(entry.details && typeof entry.details === "object" ? { details: entry.details as JsonEntry } : {}),
          ...(typeof entry.display === "boolean" ? { display: entry.display } : {}),
          timestamp: entryTimestampMs(entry.timestamp),
        };
      }
      if (entry.type === "branch_summary" && typeof entry.summary === "string" && entry.summary) {
        return { role: "branchSummary", summary: entry.summary, timestamp: entryTimestampMs(entry.timestamp) };
      }
      if (entry.type === "compaction" && i === 0) {
        return {
          role: "compactionSummary",
          summary: typeof entry.summary === "string" ? entry.summary : "",
          tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
          timestamp: entryTimestampMs(entry.timestamp),
        };
      }
      return undefined;
    },
  );
  const lastModelRef = modelFromEntries(pathEntries);
  const currentModel: PiModel | undefined = lastModelRef ? { provider: lastModelRef.provider ?? "", id: lastModelRef.modelId } : undefined;
  return {
    state: {
      model: currentModel, thinkingLevel, isStreaming: false, isCompacting: false,
      sessionFile, sessionId: fallback.id, sessionName: title, messageCount: rawMessages.length, pendingMessageCount: 0,
    },
    messages: normalizeModelChangeMessages(insertTranscriptMarkers(rawMessages, markersBeforeSlot, compactionPointSlot), {
      models: [], currentModel, initialModel: modelFromEntries(window.omittedPrefix),
    }),
    title,
    lifecycle,
    ...(archiveReason ? { archiveReason } : {}),
  };
}

const isJsonWs = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
const isEntryIdByte = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b === 0x2d;

function extractEntryIdFast(lineBuf: Buffer): string | undefined {
  const len = lineBuf.length;
  let i = 0;
  while (i < len && isJsonWs(lineBuf[i]!)) i++;
  if (i >= len || lineBuf[i] !== 0x7b) return undefined;
  let end = len;
  while (end > i && isJsonWs(lineBuf[end - 1]!)) end--;
  if (end <= i || lineBuf[end - 1] !== 0x7d) return undefined;

  const closers: number[] = [0x7d];
  let expectKey = true;
  let inString = false;
  let escaped = false;
  let id: string | undefined;

  for (i = i + 1; i < end; i++) {
    const b = lineBuf[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (b === 0x5c) escaped = true;
      else if (b === 0x22) inString = false;
      continue;
    }
    if (isJsonWs(b)) continue;
    if (closers.length === 0) return undefined;
    if (b === 0x22) {
      if (closers.length === 1 && expectKey) {
        const keyStart = i + 1;
        let j = keyStart;
        while (j < end && lineBuf[j] !== 0x22) {
          if (lineBuf[j] === 0x5c) return undefined;
          j++;
        }
        if (j >= end) return undefined;
        const keyLen = j - keyStart;
        const isIdKey = keyLen === 2 && lineBuf[keyStart] === 0x69 && lineBuf[keyStart + 1] === 0x64;
        const isTypeKey = keyLen === 4
          && lineBuf[keyStart] === 0x74 && lineBuf[keyStart + 1] === 0x79
          && lineBuf[keyStart + 2] === 0x70 && lineBuf[keyStart + 3] === 0x65;
        let k = j + 1;
        while (k < end && isJsonWs(lineBuf[k]!)) k++;
        if (k >= end || lineBuf[k] !== 0x3a) return undefined;
        expectKey = false;
        if (isIdKey || isTypeKey) {
          k++;
          while (k < end && isJsonWs(lineBuf[k]!)) k++;
          if (k >= end || lineBuf[k] !== 0x22) return undefined;
          const valStart = k + 1;
          let v = valStart;
          while (v < end && lineBuf[v] !== 0x22) {
            const vb = lineBuf[v]!;
            if (vb === 0x5c) return undefined;
            if (isIdKey && !isEntryIdByte(vb)) return undefined;
            v++;
          }
          if (v >= end) return undefined;
          if (isIdKey) {
            const valLen = v - valStart;
            if (valLen === 0 || valLen > 64) return undefined;
            id = lineBuf.subarray(valStart, v).toString("ascii");
          } else if (
            v - valStart === 7
            && lineBuf.subarray(valStart, v).toString("ascii") === "session"
          ) {
            return undefined;
          }
          i = v;
        } else {
          i = k;
        }
        continue;
      }
      inString = true;
      continue;
    }
    if (b === 0x7b) {
      closers.push(0x7d);
      expectKey = true;
    } else if (b === 0x5b) {
      closers.push(0x5d);
      expectKey = false;
    } else if (b === 0x7d || b === 0x5d) {
      if (closers.pop() !== b) return undefined;
      expectKey = false;
    } else if (b === 0x2c) {
      expectKey = closers.length === 1 && closers[0] === 0x7d;
    } else if (closers.length === 1 && expectKey) {
      return undefined;
    }
  }
  return !inString && !escaped && closers.length === 0 ? id : undefined;
}

export async function appendSessionLifecycle(
  sessionFile: string,
  input: { state: SessionLifecycle; by: "user" | "agent" | "system"; reason?: string; at?: number },
): Promise<boolean> {
  const ids = new Set<string>();
  let lastId: string | null = null;
  let latestState: SessionLifecycle | undefined;
  let latestReason: string | undefined;
  let sawHeader = false;
  const { hasBytes, endsWithNewline } = await forEachJsonlLine(sessionFile, (lineBuf) => {
    if (lineBuf.length === 0) return;
    const hasLifecycle = lineBuf.includes(LIFECYCLE_BUF);
    let entry: JsonEntry | undefined;
    if (!sawHeader) {
      const text = lineBuf.toString("utf8").trimStart();
      if (!text) return;
      sawHeader = true;
      entry = parseEntry(text);
    } else if (!hasLifecycle && lineBuf.length > FAST_PARSE_LIMIT_BYTES) {
      const fastId = extractEntryIdFast(lineBuf);
      if (fastId) { ids.add(fastId); lastId = fastId; return; }
      entry = parseEntry(lineBuf.toString("utf8"));
    } else {
      entry = parseEntry(lineBuf.toString("utf8"));
    }
    if (!entry || entry.type === "session") return;
    if (typeof entry.id === "string" && entry.id) { ids.add(entry.id); lastId = entry.id; }
    if (hasLifecycle) {
      const update = parseLifecycleUpdate(entry);
      if (update) { latestState = update.state; latestReason = update.reason; }
    }
  });
  const normalizedReason = input.state === "archived" && input.reason?.trim()
    ? input.reason.replace(/\s+/g, " ").trim().slice(0, 240)
    : undefined;
  if (latestState === input.state && (input.state === "active" || !normalizedReason || latestReason === normalizedReason)) {
    return false;
  }
  let id = randomBytes(4).toString("hex");
  while (ids.has(id)) id = randomBytes(4).toString("hex");
  const at = input.at ?? Date.now();
  const entry = {
    type: "custom",
    customType: LIFECYCLE_ENTRY_TYPE,
    data: { state: input.state, by: input.by, ...(normalizedReason ? { reason: normalizedReason } : {}), at },
    id, parentId: lastId, timestamp: new Date(at).toISOString(),
  };
  await fs.appendFile(sessionFile, `${hasBytes && !endsWithNewline ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf8");
  metadataCache.delete(sessionFile);
  return true;
}
