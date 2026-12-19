import type { PiModel, ServerEvent, SessionLifecycle } from "./protocol";

export interface SessionRecord {
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt?: number;
  sessionFile?: string;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export type SessionAttention = "dialog" | "error" | "done";

export interface SessionSummary extends SessionRecord {
  title: string;
  updatedAt: number;
  status: "saved" | "idle" | "running" | "stopped";
  lifecycle?: SessionLifecycle;
  archiveReason?: string;
  attention?: SessionAttention;
  attentionAt?: number;
  activeWork?: boolean;
  scopeLabel?: string;
  scopeRoot?: string;
}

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

export function pathBasename(pathValue: string): string {
  const trimmed = pathValue.length > 1 ? pathValue.replace(/[\\/]+$/, "") || "/" : pathValue;
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) ? /[\\/]/ : "/";
  return trimmed.split(separator).filter(Boolean).at(-1) || trimmed;
}

export function sessionAttentionRank(item: SessionSummary): number {
  if (item.lifecycle === "archived") return 10;
  if (item.attention === "dialog") return 0;
  if (item.attention === "error") return 1;
  if (item.attention === "done") return 2;
  if (item.status === "running" || item.activeWork) return 3;
  return 4;
}

export function sortInboxSessions(items: readonly SessionSummary[]): SessionSummary[] {
  return items.toSorted((a, b) => {
    const rankDiff = sessionAttentionRank(a) - sessionAttentionRank(b);
    if (rankDiff !== 0) return rankDiff;
    const aTime = (a.attention && a.attentionAt) ? Math.max(a.updatedAt, a.attentionAt) : a.updatedAt;
    const bTime = (b.attention && b.attentionAt) ? Math.max(b.updatedAt, b.attentionAt) : b.updatedAt;
    if (bTime !== aTime) return bTime - aTime;
    return a.id.localeCompare(b.id);
  });
}

export function normalizeComparePath(value: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}/`;
  return value.length > 1 ? value.replace(/[\\/]+$/, "") || "/" : value;
}

export function shortenPath(fullPath: string, homeDir?: string): string {
  if (!homeDir) return fullPath;
  const home = normalizeComparePath(homeDir);
  if (home === "/" || /^[A-Za-z]:\/$/.test(home)) return fullPath;
  const trimmedPath = fullPath.length > 1 ? fullPath.replace(/[\\/]+$/, "") || "/" : fullPath;
  if (trimmedPath === home || normalizeComparePath(fullPath) === home) return "~";
  if (fullPath.startsWith(home) && (fullPath[home.length] === "/" || fullPath[home.length] === "\\")) {
    return `~${fullPath.slice(home.length)}`;
  }
  return fullPath;
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function isAllowedExternalUrl(raw: string): boolean {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw.trim());
    return ALLOWED_EXTERNAL_PROTOCOLS.has(url.protocol);
  } catch {
    return false;
  }
}

export function sessionScopeDisplay(item: Pick<SessionSummary, "cwd" | "scopeLabel" | "scopeRoot">): string {
  const folder = pathBasename(item.cwd);
  const label = item.scopeLabel?.trim();
  if (!label) return folder;
  if (!item.scopeRoot) return label;
  if (normalizeComparePath(item.scopeRoot) === normalizeComparePath(item.cwd)) return label;
  return `${label} / ${folder}`;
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
  sessionEvents?: ServerEvent[];
}

const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function clampThinkingLevel(levels: readonly string[], requested: string | undefined): string {
  if (levels.length === 0) return "off";
  if (requested && levels.includes(requested)) return requested;
  const reqIdx = requested ? THINKING_LEVEL_ORDER.indexOf(requested as typeof THINKING_LEVEL_ORDER[number]) : -1;
  if (reqIdx === -1) return levels[0]!;
  for (let i = reqIdx; i < THINKING_LEVEL_ORDER.length; i++) {
    const candidate = THINKING_LEVEL_ORDER[i]!;
    if (levels.includes(candidate)) return candidate;
  }
  for (let i = reqIdx - 1; i >= 0; i--) {
    const candidate = THINKING_LEVEL_ORDER[i]!;
    if (levels.includes(candidate)) return candidate;
  }
  return levels[0]!;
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

export function isAbsoluteFolderInput(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || trimmed.startsWith("/")
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith("\\\\");
}

function isWordBoundaryChar(ch: string): boolean {
  return ch === "-" || ch === "_" || ch === "/" || ch === "\\" || ch === "." || ch === " ";
}

function wordBoundaryMatchIndex(text: string, needle: string): number {
  let from = 0;
  while (from <= text.length - needle.length) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) return -1;
    if (idx === 0 || isWordBoundaryChar(text[idx - 1]!)) return idx;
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

export function scoreScopeMatch(
  query: string,
  label: string,
  fullPath: string,
  shortenedPath?: string,
): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;

  const labelLower = label.toLowerCase();
  const shortLower = (shortenedPath ?? fullPath).toLowerCase();
  const fullLower = fullPath.toLowerCase();

  if (labelLower === needle) return 0;
  if (labelLower.startsWith(needle)) {
    return 10 + (labelLower.length - needle.length) * 0.001;
  }
  const boundaryIdx = wordBoundaryMatchIndex(labelLower, needle);
  if (boundaryIdx >= 0) {
    return 20 + boundaryIdx * 0.01 + labelLower.length * 0.001;
  }
  const labelSubIdx = labelLower.indexOf(needle);
  if (labelSubIdx >= 0) {
    return 30 + labelSubIdx * 0.01 + labelLower.length * 0.001;
  }

  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((t) => labelLower.includes(t) || shortLower.includes(t) || fullLower.includes(t))) {
    let labelHits = 0;
    for (const t of tokens) {
      if (labelLower.includes(t)) labelHits++;
    }
    return 40 + (tokens.length - labelHits) * 2 + shortLower.length * 0.001;
  }

  if (tokens.length === 1 && needle.length >= 2 && !needle.includes("/") && !needle.includes("\\")) {
    const span = subsequenceSpan(labelLower, needle);
    if (span !== null && span <= needle.length * 2 + 2) {
      return 60 + span * 0.1 + labelLower.length * 0.001;
    }
  }

  return null;
}

export class WebApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data?: Record<string, unknown>,
  ) {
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
    throw new Error("Could not reach the Pi Door service. Check your connection and try again.");
  }
  const text = await response.text();
  let data: Record<string, unknown> | undefined;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to HTTP status messaging for non-JSON responses (e.g. 413).
    }
  }
  if (!response.ok) {
    const message = typeof data?.error === "string" && data.error ? data.error : undefined;
    const textMessage = response.status === 413
      ? (message || "Message is too large to send.")
      : (message || `Request failed (${response.status}).`);
    throw new WebApiError(textMessage, response.status, data);
  }
  if (data === undefined) throw new Error("Unexpected response from the Pi Door service.");
  return data as T;
}

export async function* readWebEvents<T = ServerEvent>(response: Response): AsyncGenerator<T> {
  if (!response.ok || !response.body) throw new Error(`Unable to connect to the session (${response.status}).`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (event.startsWith("data: ")) yield JSON.parse(event.slice(6)) as T;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
