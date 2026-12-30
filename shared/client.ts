import type { ComposerAction, NodeInfo, PiModel, SessionAttention, SessionLifecycle, SessionStatus, SubagentItem } from "./protocol";
export type { NodeInfo };

export const isSessionId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export interface SessionSummary {
  id: string;
  nodeId?: string;
  parentSessionId?: string;
  parentNodeId?: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  sessionFile?: string;
  title: string;
  status: SessionStatus;
  lifecycle?: SessionLifecycle;
  archiveReason?: string;
  attention?: SessionAttention;
  attentionAt?: number;
  activeWork?: boolean;
  pausedForRestart?: boolean;
  scopeLabel?: string;
  scopeRoot?: string;
  model?: PiModel;
  thinkingLevel?: string;
  lastSeq?: number;
  lastSeenSeq?: number;
  subagents?: SubagentItem[];
  nodeOffline?: boolean;
}

export interface NodesResponse {
  localNodeId: string;
  defaultNodeId?: string;
  nodes: NodeInfo[];
}

export const hasRunningSubagents = (item: Pick<SessionSummary, "subagents">): boolean =>
  Boolean(item.subagents?.some((s) => s.status === "starting" || s.status === "running"));

export const sessionAttention = (
  item: Pick<SessionSummary, "attention" | "subagents">,
): Exclude<SessionAttention, "none"> | undefined => {
  if (!item.attention || item.attention === "none") return undefined;
  if (item.attention === "done" && hasRunningSubagents(item)) return undefined;
  return item.attention;
};

export interface ScopePreset {
  id: string;
  path: string;
  label: string;
  isGeneral?: boolean;
}

export interface ScopesResponse {
  home: string;
  presets: ScopePreset[];
  scopes: ScopePreset[];
}

export interface DraftModelOption extends PiModel {
  thinkingLevels: string[];
  defaultThinkingLevel?: string;
}

export interface DraftModelsResponse {
  models: DraftModelOption[];
  defaultModel?: { provider: string; id: string };
  defaultThinkingLevel: string;
}

export interface WebBootstrapData {
  sessions: SessionSummary[];
  scopes: ScopesResponse;
  sessionsRevision?: number;
  models?: DraftModelsResponse;
  queryFolder?: string;
  composerActions?: ComposerAction[];
}

export interface FolderEntry {
  name: string;
  path: string;
  isGit?: boolean;
  scopeLabel?: string;
}

export interface FolderListing {
  path: string;
  ancestors: FolderEntry[];
  directories: FolderEntry[];
  truncated: boolean;
}

export interface FolderSearchResponse {
  query: string;
  directories: FolderEntry[];
  truncated: boolean;
}

export const stripTrailingSep = (value: string): string =>
  value.length > 1 ? value.replace(/[\\/]+$/, "") || "/" : value;

export function pathBasename(pathValue: string): string {
  const trimmed = stripTrailingSep(pathValue);
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) ? /[\\/]/ : "/";
  return trimmed.split(separator).filter(Boolean).at(-1) || trimmed;
}

const WORKING_RANK = 3;

function sessionAttentionRank(item: SessionSummary): number {
  if (item.lifecycle === "archived") return 10;
  const attention = sessionAttention(item);
  if (attention === "dialog") return 0;
  if (attention === "error") return 1;
  if (attention === "done") return 2;
  return item.status === "running" || item.activeWork || item.pausedForRestart ? WORKING_RANK : 4;
}

/** Rows keep their places while sessions work: every entry and title moves `updatedAt`, so sessions at work go by the
    time they were created and waiting ones by the time they called. */
function sessionSortTime(item: SessionSummary): number {
  if (sessionAttention(item)) return item.attentionAt ?? item.updatedAt;
  return sessionAttentionRank(item) === WORKING_RANK ? item.createdAt : item.updatedAt;
}

/** Lists can be older than what the server already answered to this page: a hub sends its copy of the other nodes.
    `answered` holds those answers. The newer side decides whether a session is archived, so an old list cannot undo an
    archive and a reopened session is back at once. A created session stays until the first list that has it. */
export function mergeAnswered(items: readonly SessionSummary[], answered: Map<string, SessionSummary>, created: Set<string>): SessionSummary[] {
  const merged = items.map((item) => {
    created.delete(item.id);
    const answer = answered.get(item.id);
    if (!answer || item.updatedAt >= answer.updatedAt || item.lifecycle === answer.lifecycle) return item;
    return withLifecycle(item, answer);
  });
  const missing = [...created].flatMap((id) => answered.get(id) ?? []);
  return [...missing, ...merged];
}

export function withLifecycle(item: SessionSummary, { lifecycle, archiveReason, status, updatedAt }: SessionSummary): SessionSummary {
  return { ...item, lifecycle, archiveReason, status, updatedAt, attention: undefined, activeWork: false };
}

/** Close an open active view only when it was already loaded and archived live (or while disconnected),
    not when the user just opened an archived session from a stale catalog row or warm cache. */
export function shouldCloseOnArchiveTransition(opts: {
  prevLifecycle: SessionLifecycle | undefined;
  nextLifecycle: SessionLifecycle;
  fromInit: boolean;
  hadLoadedData: boolean;
  wasOpeningFromCache: boolean;
}): boolean {
  return opts.prevLifecycle === "active"
    && opts.nextLifecycle === "archived"
    && (!opts.fromInit || (opts.hadLoadedData && !opts.wasOpeningFromCache));
}

export function sortInboxSessions(items: readonly SessionSummary[]): SessionSummary[] {
  return items.toSorted((a, b) =>
    sessionAttentionRank(a) - sessionAttentionRank(b)
    || sessionSortTime(b) - sessionSortTime(a)
    || a.id.localeCompare(b.id));
}

const isLiveSubagent = (status: SubagentItem["status"]): boolean => status !== "stopped";

/** Live (starting/running/idle) first in launch order so rows never jump on status flips; stopped newest first. */
export function sortSubagents<T extends Pick<SubagentItem, "status" | "startedAt" | "ref">>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => {
    const aLive = isLiveSubagent(a.status);
    if (aLive !== isLiveSubagent(b.status)) return aLive ? -1 : 1;
    return (aLive ? a.startedAt - b.startedAt : b.startedAt - a.startedAt) || a.ref.localeCompare(b.ref);
  });
}

/** Newest stopped subagents kept visible when a session has no live ones. */
const SUBAGENT_STOPPED_PREVIEW = 5;

export interface SubagentFold {
  /** "stopped": tail behind live subagents; "older": stopped beyond the newest preview. */
  kind: "stopped" | "older";
  count: number;
  open: boolean;
}

interface SubagentTreeView<T> {
  visible: T[];
  /** Absent when nothing is folded or a selected subagent forces the tail open. */
  fold?: SubagentFold;
}

/**
 * Decides which subagents of an expanded session are rendered. Expects `sortSubagents` order.
 * Live present: live only, stopped folded. Only stopped: newest preview, older folded.
 * A fold never replaces a single row, and a selected subagent in the tail keeps it open.
 */
export function subagentTreeView<T extends Pick<SubagentItem, "status"> & { id?: string }>(
  sorted: readonly T[],
  options: { showAll?: boolean; selectedId?: string } = {},
): SubagentTreeView<T> {
  const live = sorted.filter((s) => isLiveSubagent(s.status));
  const stopped = sorted.filter((s) => !isLiveSubagent(s.status));
  const kind = live.length > 0 ? "stopped" : "older";
  const keep = kind === "stopped" ? 0 : SUBAGENT_STOPPED_PREVIEW;
  const count = stopped.length - keep;
  if (count < 2) return { visible: [...sorted] };
  const forced = Boolean(options.selectedId) && stopped.findIndex((s) => s.id === options.selectedId) >= keep;
  if (forced) return { visible: [...live, ...stopped] };
  const open = Boolean(options.showAll);
  return {
    visible: open ? [...live, ...stopped] : [...live, ...stopped.slice(0, keep)],
    fold: { kind, count, open },
  };
}

export const normalizeComparePath = (value: string): string =>
  /^[A-Za-z]:[\\/]+$/.test(value) ? `${value.slice(0, 2)}/` : stripTrailingSep(value);

export function shortenPath(fullPath: string, homeDir?: string): string {
  if (!homeDir) return fullPath;
  const home = normalizeComparePath(homeDir);
  if (home === "/" || /^[A-Za-z]:\/$/.test(home)) return fullPath;
  if (stripTrailingSep(fullPath) === home || normalizeComparePath(fullPath) === home) return "~";
  if (fullPath.startsWith(home) && (fullPath[home.length] === "/" || fullPath[home.length] === "\\")) {
    return `~${fullPath.slice(home.length)}`;
  }
  return fullPath;
}

const monthFormatter = new Intl.DateTimeFormat("en", { month: "long", year: "numeric" });

/** Archive section heading for a timestamp, in local calendar days. */
export function dateGroup(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp)) return "Earlier";
  const today = new Date(now);
  const startOfDay = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset).getTime();
  if (timestamp >= startOfDay(0)) return "Today";
  if (timestamp >= startOfDay(-1)) return "Yesterday";
  if (timestamp >= startOfDay(-6)) return "This week";
  if (timestamp >= new Date(today.getFullYear(), today.getMonth(), 1).getTime()) return "This month";
  return monthFormatter.format(timestamp);
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function parseAllowedExternalUrl(raw: string): URL | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw.trim());
    return ALLOWED_EXTERNAL_PROTOCOLS.has(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

export const isAllowedExternalUrl = (raw: string): boolean => parseAllowedExternalUrl(raw) !== undefined;

export function sessionDisplayTitle(title: string | undefined, fallback = "New session"): string {
  const trimmed = title?.trim();
  return trimmed || fallback;
}

export function sessionScopeDisplay(item: Pick<SessionSummary, "cwd" | "scopeLabel" | "scopeRoot">): string {
  const folder = pathBasename(item.cwd);
  const label = item.scopeLabel?.trim();
  if (!label) return folder;
  if (!item.scopeRoot || normalizeComparePath(item.scopeRoot) === normalizeComparePath(item.cwd)) return label;
  return `${label} / ${folder}`;
}

const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function clampThinkingLevel(levels: readonly string[], requested: string | undefined): string {
  if (levels.length === 0) return "off";
  if (requested && levels.includes(requested)) return requested;
  const reqIdx = requested ? THINKING_LEVEL_ORDER.indexOf(requested as typeof THINKING_LEVEL_ORDER[number]) : -1;
  if (reqIdx === -1) return levels[0]!;
  for (let i = reqIdx; i < THINKING_LEVEL_ORDER.length; i++) {
    if (levels.includes(THINKING_LEVEL_ORDER[i]!)) return THINKING_LEVEL_ORDER[i]!;
  }
  for (let i = reqIdx - 1; i >= 0; i--) {
    if (levels.includes(THINKING_LEVEL_ORDER[i]!)) return THINKING_LEVEL_ORDER[i]!;
  }
  return levels[0]!;
}

export function isAbsoluteFolderInput(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "~" || /^~[\\/]/.test(trimmed) || trimmed.startsWith("/")
    || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
}

function wordBoundaryMatchIndex(text: string, needle: string): number {
  for (let from = 0; from <= text.length - needle.length; ) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) return -1;
    if (idx === 0 || "-_/\\. ".includes(text[idx - 1]!)) return idx;
    from = idx + 1;
  }
  return -1;
}

function subsequenceSpan(text: string, needle: string): number | null {
  let first = -1;
  let pos = 0;
  for (let i = 0; i < needle.length; i++) {
    const idx = text.indexOf(needle[i]!, pos);
    if (idx === -1) return null;
    if (first === -1) first = idx;
    pos = idx + 1;
  }
  return first === -1 ? 0 : (pos - 1) - first;
}

export function scoreScopeMatch(query: string, label: string, fullPath: string, shortenedPath?: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const labelLower = label.toLowerCase();
  const shortLower = (shortenedPath ?? fullPath).toLowerCase();
  const fullLower = fullPath.toLowerCase();

  if (labelLower === needle) return 0;
  if (labelLower.startsWith(needle)) return 10 + (labelLower.length - needle.length) * 0.001;
  const boundaryIdx = wordBoundaryMatchIndex(labelLower, needle);
  if (boundaryIdx >= 0) return 20 + boundaryIdx * 0.01 + labelLower.length * 0.001;
  const labelSubIdx = labelLower.indexOf(needle);
  if (labelSubIdx >= 0) return 30 + labelSubIdx * 0.01 + labelLower.length * 0.001;

  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((t) => labelLower.includes(t) || shortLower.includes(t) || fullLower.includes(t))) {
    const labelHits = tokens.filter((t) => labelLower.includes(t)).length;
    return 40 + (tokens.length - labelHits) * 2 + shortLower.length * 0.001;
  }
  if (tokens.length === 1 && needle.length >= 2 && !needle.includes("/") && !needle.includes("\\")) {
    const span = subsequenceSpan(labelLower, needle);
    if (span !== null && span <= needle.length * 2 + 2) return 60 + span * 0.1 + labelLower.length * 0.001;
  }
  return null;
}

export class WebApiError extends Error {
  constructor(message: string, readonly status: number, readonly data?: Record<string, unknown>) {
    super(message);
  }
}

export async function webApi<T>(url: URL | string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      ...(body === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new Error("Could not reach the Door service. Check your connection and try again.");
  }
  const text = await response.text();
  let data: Record<string, unknown> | undefined;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      // Fall back to HTTP status messaging for non-JSON responses (e.g. 413).
    }
  }
  if (!response.ok) {
    const message = typeof data?.error === "string" && data.error ? data.error : undefined;
    throw new WebApiError(
      message || (response.status === 413 ? "Message is too large to send." : `Request failed (${response.status}).`),
      response.status,
      data,
    );
  }
  if (data === undefined) throw new Error("Unexpected response from the Door service.");
  return data as T;
}
