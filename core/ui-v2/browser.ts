import { mountFileWorkspace } from "../../ui/file-workspace";
import { mountChat } from "../../ui/index";
import type {
  ImageContent,
  ServerEvent,
  SessionAction,
  SessionLifecycle,
  SessionUiMessage,
  SubagentItem,
  SubagentViewMeta,
} from "../../shared/protocol";
import {
  isSessionId,
  sessionDisplayTitle,
  sessionScopeDisplay,
  webApi,
  type SessionSummary,
  type WebBootstrapData,
} from "../../shared/client";
import {
  mountProjects,
  type AppRoute,
  type NavigateFn,
  type NavigateOptions,
  type ProjectsController,
} from "./projects";
import { browserDialogs } from "./dialogs";
import { initPushNotifications } from "./push-client";
import {
  openResilientEventSource,
  type EventSourceLike,
  type ResilientEventSource,
} from "./sse";
import {
  adaptActionToV2,
  adaptSnapshotToEvents,
  adaptSummary,
  V2EventTranslator,
} from "./v2-adapter";
import type {
  V2ActionAck,
  V2ContentBlock,
  V2CreateSessionRequest,
  V2FileWatchEvent,
  V2SessionEvent,
  V2SessionResponse,
  V2SessionSnapshot,
  V2SessionsResponse,
  V2SessionSummary,
} from "./v2-types";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

const isSessionUiMessage = (event: ServerEvent): event is SessionUiMessage =>
  event.type !== "session_meta" && event.type !== "ui_dialog"
  && event.type !== "ui_dialog_closed" && event.type !== "ui_notice";

const isWarmableSession = (summary: SessionSummary | undefined): boolean =>
  Boolean(summary && summary.lifecycle !== "archived" && (summary.status === "idle" || summary.status === "running"));

function moveNode(parent: HTMLElement, child: HTMLElement): void {
  const withMoveBefore = parent as HTMLElement & { moveBefore?: (node: Node, ref: Node | null) => void };
  if (child.parentNode && typeof withMoveBefore.moveBefore === "function") {
    try { withMoveBefore.moveBefore(child, null); return; } catch { /* Fall back to append. */ }
  }
  parent.append(child);
}

function safeSameOriginPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\") || (trimmed.startsWith("/") && trimmed.includes("\\"))) return undefined;
  try {
    const target = new URL(trimmed, location.origin);
    return target.origin === location.origin ? target.pathname + target.search + target.hash : undefined;
  } catch { return undefined; }
}

/**
 * Normalizes both v1 (/sessions/{id}, /sessions/{parent}/subagents/{sub})
 * and v2 (/s/{id}) URLs into canonical v2 /s/{id} SPA routes supported by door-server.
 */
function normalizeV2NavPath(path: string): string {
  const url = new URL(path, location.origin);
  const parts = url.pathname.split("/");
  const isPrefix = parts[1] === "sessions" || parts[1] === "s";
  if (isPrefix && (parts.length === 5 || (parts.length === 6 && parts[5] === "")) && parts[3] === "subagents") {
    const subagentId = parts[4];
    if (isSessionId(subagentId)) {
      return `/s/${encodeURIComponent(subagentId)}${url.search}${url.hash}`;
    }
  }
  if (parts[1] === "sessions" && (parts.length === 3 || (parts.length === 4 && parts[3] === ""))) {
    const sid = parts[2];
    if (isSessionId(sid)) {
      return `/s/${encodeURIComponent(sid)}${url.search}${url.hash}`;
    }
  }
  return path;
}

interface V2Route extends AppRoute {
  /** Session ID to open directly on /api/sessions/{targetSessionId}. */
  targetSessionId?: string;
}

function parseRoute(input: string | URL | Location): V2Route {
  const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.href, location.origin);
  const parts = url.pathname.split("/");
  const isSessionPrefix = parts[1] === "s" || parts[1] === "sessions";

  if (isSessionPrefix && (parts.length === 5 || (parts.length === 6 && parts[5] === "")) && parts[3] === "subagents") {
    const parentId = parts[2];
    const subagentId = parts[4];
    if (isSessionId(parentId) && isSessionId(subagentId)) {
      return { sessionId: parentId, subagentId, targetSessionId: subagentId, newDraft: false };
    }
  }

  const routeId = isSessionPrefix && (parts.length === 3 || (parts.length === 4 && parts[3] === ""))
    ? parts[2]
    : undefined;
  if (isSessionId(routeId)) {
    return { sessionId: routeId, targetSessionId: routeId, newDraft: false };
  }

  const folder = url.searchParams.get("folder")?.trim() || undefined;
  return { sessionId: undefined, targetSessionId: undefined, newDraft: url.searchParams.get("new") === "1" || Boolean(folder), folder };
}

/**
 * Wraps browser EventSource so openResilientEventSource receives named SSE events
 * (such as "catalog", "snapshot", "session") and recomputes dynamic URLs (e.g. fromSeq)
 * on every reconnect.
 */
function createNamedEventSource(getUrl: () => string, eventNames: readonly string[]): EventSourceLike {
  const raw = new EventSource(getUrl());
  let onmessageHandler: ((event: MessageEvent) => unknown) | null = null;
  const forward = (event: Event) => {
    onmessageHandler?.(event as MessageEvent);
  };
  for (const name of eventNames) {
    raw.addEventListener(name, forward);
  }
  return {
    get readyState() { return raw.readyState; },
    get onopen() { return raw.onopen; },
    set onopen(fn) { raw.onopen = fn; },
    get onmessage() { return onmessageHandler; },
    set onmessage(fn) {
      onmessageHandler = fn;
      raw.onmessage = fn;
    },
    get onerror() { return raw.onerror; },
    set onerror(fn) { raw.onerror = fn; },
    addEventListener(type, listener) { raw.addEventListener(type, listener); },
    close() { raw.close(); },
  };
}

// Tracks raw v2 session summaries (including subagent entries and parent titles) from catalog/list calls.
const v2CatalogIndex = new Map<string, V2SessionSummary>();

function updateV2CatalogIndex(list: readonly V2SessionSummary[]): void {
  v2CatalogIndex.clear();
  for (const item of list) {
    v2CatalogIndex.set(item.id, item);
  }
}

function findParentContextForSubagent(sessionId: string, parentSessionId?: string): {
  parentId?: string;
  parentTitle?: string;
  subagentSummary?: SubagentItem;
} {
  if (parentSessionId) {
    const parent = v2CatalogIndex.get(parentSessionId);
    const matched = parent?.subagents?.find((s) => s.id === sessionId);
    return {
      parentId: parentSessionId,
      parentTitle: parent?.title,
      subagentSummary: matched ? adaptSummary({ ...parent!, subagents: [matched] }).subagents?.[0] : undefined,
    };
  }
  const own = v2CatalogIndex.get(sessionId);
  if (own?.parentSessionId) {
    return findParentContextForSubagent(sessionId, own.parentSessionId);
  }
  for (const item of v2CatalogIndex.values()) {
    const matched = item.subagents?.find((s) => s.id === sessionId);
    if (matched) {
      return {
        parentId: item.id,
        parentTitle: item.title,
        subagentSummary: adaptSummary({ ...item, subagents: [matched] }).subagents?.[0],
      };
    }
  }
  return {};
}

function jsonResponse(data: unknown, source: Response): Response {
  const headers = new Headers(source.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.delete("Content-Length");
  return new Response(JSON.stringify(data), {
    status: source.status,
    statusText: source.statusText,
    headers,
  });
}

function translateV1CreateSessionBody(raw: Record<string, unknown>): V2CreateSessionRequest {
  const req: V2CreateSessionRequest = {
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
  };
  if (typeof raw.title === "string") req.title = raw.title;
  if (typeof raw.provider === "string") req.provider = raw.provider;
  if (typeof raw.modelId === "string") req.modelId = raw.modelId;
  if (raw.model && typeof raw.model === "object" && !Array.isArray(raw.model)) {
    const model = raw.model as Record<string, unknown>;
    if (!req.provider && typeof model.provider === "string") req.provider = model.provider;
    if (!req.modelId && typeof model.modelId === "string") req.modelId = model.modelId;
  }
  if (typeof raw.thinkingLevel === "string") req.thinkingLevel = raw.thinkingLevel;
  if (typeof raw.initialMessage === "string") req.initialMessage = raw.initialMessage;
  else if (typeof raw.prompt === "string") req.initialMessage = raw.prompt;

  if (Array.isArray(raw.initialImages)) {
    req.initialImages = raw.initialImages as V2ContentBlock[];
  } else if (Array.isArray(raw.images)) {
    req.initialImages = (raw.images as ImageContent[]).map((img) => ({
      type: "image",
      data: img.data,
      mimeType: img.mimeType,
      ...(img.url ? { url: img.url } : {}),
    }));
  }
  return req;
}

/**
 * Installs a narrow v2 API compatibility bridge so unmodified web/projects.ts,
 * web/folder-picker.ts, ui/file-workspace.tsx, and ui/file-explorer.tsx work
 * seamlessly against door-server v2 routes and named SSE events.
 */
function installV2CompatibilityBridge(): void {
  const NativeEventSource = window.EventSource;
  if (typeof NativeEventSource === "function") {
    class V2CompatEventSource extends NativeEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        try {
          const parsed = new URL(String(url), location.origin);
          if (parsed.origin === location.origin && parsed.pathname === "/api/sessions/events") {
            this.addEventListener("catalog", (ev) => {
              const msg = ev as MessageEvent;
              try {
                const payload = JSON.parse(String(msg.data)) as V2SessionsResponse;
                if (Array.isArray(payload?.sessions)) {
                  updateV2CatalogIndex(payload.sessions);
                }
              } catch { /* Ignore malformed catalog payload. */ }
              this.onmessage?.(msg);
            });
          }
        } catch { /* Ignore non-standard EventSource URLs. */ }
      }
    }
    window.EventSource = V2CompatEventSource as typeof EventSource;
  }

  const nativeFetch = window.fetch.bind(window);
  const compatFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    let url: URL;
    try {
      url = new URL(rawUrl, location.origin);
    } catch {
      return nativeFetch(input, init);
    }
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) {
      return nativeFetch(input, init);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    // GET /api/sessions -> adapt V2SessionSummary[] (attention: "none" -> undefined, hide child rows)
    if (url.pathname === "/api/sessions" && method === "GET") {
      const res = await nativeFetch(input, init);
      if (!res.ok) return res;
      const body = await res.json() as V2SessionsResponse;
      const rawList = Array.isArray(body?.sessions) ? body.sessions : [];
      updateV2CatalogIndex(rawList);
      const adapted = rawList
        .filter((item) => !item.parentSessionId)
        .map(adaptSummary);
      return jsonResponse({ sessions: adapted }, res);
    }

    // POST /api/sessions -> map v1 CreateSession body to V2CreateSessionRequest and unwrap { session }
    if (url.pathname === "/api/sessions" && method === "POST") {
      let nextInit = init;
      if (typeof init?.body === "string") {
        try {
          const parsed: unknown = JSON.parse(init.body);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const v2Req = translateV1CreateSessionBody(parsed as Record<string, unknown>);
            nextInit = { ...init, body: JSON.stringify(v2Req) };
          }
        } catch { /* Forward body as-is if not JSON. */ }
      }
      const res = await nativeFetch(url.toString(), nextInit);
      if (!res.ok) return res;
      const body = await res.json() as V2SessionResponse | V2SessionSummary;
      const v2Summary = "session" in body && body.session ? body.session : body as V2SessionSummary;
      v2CatalogIndex.set(v2Summary.id, v2Summary);
      return jsonResponse(adaptSummary(v2Summary), res);
    }

    // Query parameter translations for v1 UI callers against door-server v2 query structs.
    let rewritten = false;
    if (url.pathname === "/api/folders" && url.searchParams.has("search") && !url.searchParams.has("query")) {
      url.searchParams.set("query", url.searchParams.get("search") ?? "");
      url.searchParams.delete("search");
      rewritten = true;
    } else if (url.pathname === "/api/files/tree" && url.searchParams.has("path") && !url.searchParams.has("dir")) {
      url.searchParams.set("dir", url.searchParams.get("path") ?? "");
      url.searchParams.delete("path");
      rewritten = true;
    } else if (url.pathname === "/api/git/status" && url.searchParams.has("path") && !url.searchParams.has("dir")) {
      url.searchParams.set("dir", url.searchParams.get("path") ?? "");
      url.searchParams.delete("path");
      rewritten = true;
    } else if (url.pathname === "/api/git/diff" && url.searchParams.has("root") && !url.searchParams.has("dir")) {
      url.searchParams.set("dir", url.searchParams.get("root") ?? "");
      url.searchParams.delete("root");
      rewritten = true;
    } else if (url.pathname === "/api/files/content" && url.searchParams.has("base") && !url.searchParams.has("baseDir")) {
      url.searchParams.set("baseDir", url.searchParams.get("base") ?? "");
      url.searchParams.delete("base");
      rewritten = true;
    }

    if (rewritten) {
      return nativeFetch(url.pathname + url.search, init);
    }
    return nativeFetch(input, init);
  };
  window.fetch = Object.assign(compatFetch, window.fetch) as typeof fetch;
}

function adaptV2WatchPayload(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Partial<V2FileWatchEvent> & { dirs?: string[]; files?: string[] };
    if (Array.isArray(parsed.dirs) || Array.isArray(parsed.files)) return raw;
    if (typeof parsed.dir === "string" && parsed.dir) {
      const dir = parsed.dir;
      const files = typeof parsed.filename === "string" && parsed.filename
        ? [`${dir.replace(/\/+$/, "")}/${parsed.filename.replace(/^\/+/, "")}`]
        : [];
      return JSON.stringify({ dirs: [dir], files });
    }
  } catch { /* Forward raw payload if not JSON. */ }
  return raw;
}

type SessionMetaSummary = Pick<SessionSummary, "title" | "cwd" | "scopeLabel" | "scopeRoot"> & {
  parentSessionId?: string;
  subagent?: SubagentViewMeta;
};

interface OpenChatOptions {
  summary?: SessionSummary;
  onNavigate: NavigateFn;
  onRefreshSessions: () => Promise<void>;
  onClosed: (view: SessionView) => void;
  onOpenFile: (href: string, cwd?: string) => void;
  onCwdChange: (id: string, cwd?: string) => void;
  onParentResolved?: (sessionId: string, parentSessionId: string) => void;
  onAgentActivity?: () => void;
}

interface SessionView {
  readonly key: string;
  readonly id: string;
  readonly cwd: string | undefined;
  readonly parentSessionId: string | undefined;
  readonly container: HTMLDivElement;
  readonly disposed: boolean;
  canKeepWarm(summary: SessionSummary | undefined): boolean;
  canPreserveDraft(): boolean;
  activate(summary?: SessionSummary): void;
  deactivate(): void;
  reconnect(): void;
  dispose(): void;
}

const appRoot = element("app");
const cacheRoot = element("chat-cache");
const conversation = element("conversation");
const connection = element("connection");
const titleEl = element("session-title");
const scopeEl = document.getElementById("session-scope");
const mobileQuery = window.matchMedia("(max-width: 900px)");

function createSessionView(id: string, options: OpenChatOptions): SessionView {
  const base = `/api/sessions/${encodeURIComponent(id)}`;
  const container = document.createElement("div");
  container.className = "chat-view";

  const translator = new V2EventTranslator();
  let parentSessionId: string | undefined = findParentContextForSubagent(id).parentId;
  let cachedMeta: SessionMetaSummary | undefined = options.summary;
  let lastLifecycle: SessionLifecycle | undefined = options.summary?.lifecycle;
  let hasLoadedData = false;
  let active = true;
  let disposed = false;
  let notFound = false;
  let openingFromCache = false;
  let receivedLiveEvent = false;
  let savedScrollTop: number | undefined;
  let events: ResilientEventSource | undefined;
  let snapshotController: AbortController | undefined;
  let unseenInTab = false;
  let seenInFlight = false;
  let seenQueued = false;

  const listeners = new Set<(message: SessionUiMessage) => void>();
  const respond = (message: SessionUiMessage) => {
    if (!disposed) for (const listener of listeners) listener(message);
  };
  const abortSnapshot = () => { snapshotController?.abort(); snapshotController = undefined; };

  const isSubagentView = () => Boolean(parentSessionId || cachedMeta?.subagent);

  const renderHeaderMeta = (meta: SessionMetaSummary | undefined) => {
    if (disposed || !active) return;
    const isSub = isSubagentView();
    const title = meta
      ? sessionDisplayTitle(meta.title, isSub ? "Subagent" : "New session")
      : (isSub ? "Subagent" : "Session");
    const cwd = meta ? meta.cwd : "";
    const scope = isSub
      ? (meta?.subagent?.parentTitle?.trim() || meta?.scopeLabel || (meta?.subagent ? `Subagent · ${meta.subagent.ref}` : ""))
      : (meta ? sessionScopeDisplay(meta) : "");
    const hidden = !scope;
    const docTitle = meta ? `${title} - Pi Door` : "Pi Door";
    if (titleEl.textContent !== title) titleEl.textContent = title;
    if (titleEl.title !== cwd) titleEl.title = cwd;
    if (scopeEl) {
      if (scopeEl.textContent !== scope) scopeEl.textContent = scope;
      if (scopeEl.title !== cwd) scopeEl.title = cwd;
      if (scopeEl.hidden !== hidden) scopeEl.hidden = hidden;
    }
    if (document.title !== docTitle) document.title = docTitle;
  };

  const applySessionMeta = (meta: SessionMetaSummary) => {
    cachedMeta = meta;
    if (meta.parentSessionId) {
      parentSessionId = meta.parentSessionId;
      options.onParentResolved?.(id, meta.parentSessionId);
    }
    renderHeaderMeta(meta);
    options.onCwdChange(id, meta.cwd);
  };

  const connectionStatus = () =>
    notFound ? (isSubagentView() ? "Subagent not found" : "Session not found")
      : !hasLoadedData ? "Connecting…"
        : !isSubagentView() && lastLifecycle === "archived" ? "Archived"
          : navigator.onLine === false ? "Offline" : "";

  const markSeen = () => {
    if (isSubagentView() || disposed || !active || lastLifecycle === "archived") return;
    if (document.visibilityState !== "visible") { unseenInTab = true; return; }
    unseenInTab = false;
    if (seenInFlight) { seenQueued = true; return; }
    seenInFlight = true;
    void webApi(`${base}/seen`, {})
      .catch(() => { unseenInTab = true; })
      .finally(() => {
        seenInFlight = false;
        if (seenQueued && !disposed && active && lastLifecycle !== "archived" && document.visibilityState === "visible") {
          seenQueued = false;
          markSeen();
        }
      });
  };

  const onVisible = () => { if (active && unseenInTab && document.visibilityState === "visible") markSeen(); };
  const setVisibleListeners = (on: boolean) => {
    const fn = on ? "addEventListener" : "removeEventListener";
    document[fn]("visibilitychange", onVisible);
    window[fn]("focus", onVisible);
  };

  moveNode(appRoot, container);
  conversation.hidden = false;
  renderHeaderMeta(cachedMeta);
  connection.textContent = connectionStatus();
  setVisibleListeners(true);

  const dialogs = browserDialogs((dialogId, response) => {
    if (disposed) return;
    const dialogKind = translator.getDialogKind(dialogId);
    const v2Action = adaptActionToV2({ type: "respond_dialog", id: dialogId, response }, dialogKind);
    return webApi<V2ActionAck>(`${base}/action`, v2Action).then(
      (ack) => {
        if (!disposed && !ack.ok) {
          respond({ type: "error", message: ack.error || "Dialog response failed." });
        }
      },
      (error) => {
        if (!disposed) respond({ type: "error", message: describe(error) });
        throw error;
      },
    );
  });

  const markNotFound = () => {
    if (notFound) return;
    notFound = true;
    events?.pause();
    dialogs.reset();
    const label = isSubagentView() ? "Subagent not found" : "Session not found";
    connection.textContent = label;
    respond({ type: "error", message: `${label}.` });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    abortSnapshot();
    setVisibleListeners(false);
    dialogs.reset();
    events?.close();
    events = undefined;
    listeners.clear();
    mountedApp.unmount();
    container.remove();
  };

  const closeSession = () => {
    if (disposed) return;
    const wasActive = active;
    dispose();
    options.onClosed(view);
    void options.onRefreshSessions();
    if (wasActive) options.onNavigate("/", { replace: true });
  };

  const dispatchServerEvents = (serverEvents: readonly ServerEvent[]) => {
    for (const message of serverEvents) {
      if (disposed) return;
      if (message.type === "session_meta") {
        applySessionMeta({
          ...message.session,
          ...(parentSessionId ? { parentSessionId } : {}),
        });
        continue;
      }
      if (message.type === "ui_dialog") {
        dialogs.open(message.dialog);
        continue;
      }
      if (message.type === "ui_dialog_closed") {
        dialogs.close(message.id);
        continue;
      }
      if (message.type === "ui_notice") {
        if (message.level === "info") connection.textContent = message.message;
        else if (message.level === "warning") respond(message);
        else respond({ type: "error", message: message.message });
        continue;
      }
      if (message.type === "init") {
        dialogs.reset();
        hasLoadedData = true;
        notFound = false;
        const wasOpeningFromCache = openingFromCache;
        openingFromCache = false;
        const nextLifecycle: SessionLifecycle = message.lifecycle ?? "active";
        if (lastLifecycle === "active" && nextLifecycle === "archived" && !wasOpeningFromCache) {
          closeSession();
          return;
        }
        lastLifecycle = nextLifecycle;
        connection.textContent = connectionStatus();
        if (nextLifecycle !== "archived") markSeen();
      } else if (message.type === "session_lifecycle") {
        dialogs.reset();
        openingFromCache = false;
        lastLifecycle = message.lifecycle;
        if (message.lifecycle === "archived") {
          closeSession();
          return;
        }
        connection.textContent = connectionStatus();
        markSeen();
      } else if (message.type === "rpc_event") {
        if (message.event.type === "agent_settled") {
          if (message.event.aborted !== true) markSeen();
          options.onAgentActivity?.();
        } else if (message.event.type === "tool_execution_end") {
          options.onAgentActivity?.();
        }
      }
      if (isSessionUiMessage(message)) {
        respond(message);
      }
    }
  };

  const applyV2Snapshot = (snapshot: V2SessionSnapshot) => {
    if (disposed || !active) return;
    if (snapshot.meta.parentSessionId) {
      parentSessionId = snapshot.meta.parentSessionId;
      options.onParentResolved?.(id, snapshot.meta.parentSessionId);
    }
    translator.syncFromSnapshot(snapshot);
    const parentCtx = findParentContextForSubagent(id, snapshot.meta.parentSessionId);
    const readOnlySubagent = Boolean(snapshot.meta.parentSessionId);
    const adaptedEvents = adaptSnapshotToEvents(snapshot, {
      parentTitle: parentCtx.parentTitle,
      subagentSummary: parentCtx.subagentSummary,
      readOnlySubagent,
    });
    dispatchServerEvents(adaptedEvents);
  };

  const requestSnapshot = () => {
    abortSnapshot();
    const controller = snapshotController = new AbortController();
    void fetch(`${base}/snapshot`, { signal: controller.signal, headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (disposed || !active || receivedLiveEvent) return;
        if (res.status === 404) { markNotFound(); return; }
        if (!res.ok) return;
        const snapshot = await res.json() as V2SessionSnapshot;
        if (disposed || !active || receivedLiveEvent) return;
        applyV2Snapshot(snapshot);
      })
      .catch(() => {});
  };

  const fetchColdSnapshot = (summary?: SessionSummary) => {
    if (hasLoadedData || disposed || !active || receivedLiveEvent) return;
    const isCold = isSubagentView() || !summary
      || (summary.lifecycle !== "archived" && (summary.status === "saved" || summary.status === "stopped"));
    if (!isCold) return;
    requestSnapshot();
  };

  const eventsUrl = () => {
    const seq = translator.getLastSeq();
    return seq > 0 ? `${base}/events?fromSeq=${encodeURIComponent(String(seq))}` : `${base}/events`;
  };

  const connect = (summary?: SessionSummary) => {
    if (events || disposed || !active) return;
    receivedLiveEvent = false;
    fetchColdSnapshot(summary);
    events = openResilientEventSource({
      url: eventsUrl(),
      createEventSource: () => createNamedEventSource(eventsUrl, ["snapshot", "session"]),
      onReconnect() {
        if (!disposed && active) connection.textContent = "Reconnecting…";
      },
      onError(source) {
        if (disposed || !active) return;
        dialogs.reset();
        if (notFound) { connection.textContent = connectionStatus(); return; }
        if (source.readyState === EventSource.CLOSED) {
          connection.textContent = "Session unavailable";
          if (!hasLoadedData) requestSnapshot();
        } else {
          connection.textContent = "Reconnecting…";
        }
      },
      onMessage(event) {
        if (disposed || !active) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        if (!receivedLiveEvent) {
          receivedLiveEvent = true;
          abortSnapshot();
        }

        if (event.type === "snapshot") {
          applyV2Snapshot(parsed as V2SessionSnapshot);
          return;
        }

        if (event.type === "session" || "payload" in (parsed as Record<string, unknown>)) {
          const v2Event = parsed as V2SessionEvent;
          const translated = translator.translate(v2Event);
          dispatchServerEvents(translated);
        }
      },
    });
  };

  async function sendAction(action: SessionAction): Promise<void> {
    if (disposed) return;
    const v2Action = adaptActionToV2(action);
    try {
      const ack = await webApi<V2ActionAck>(`${base}/action`, v2Action);
      if (disposed) return;
      if (action.type === "send") {
        respond({
          type: "send_result",
          clientId: ack.clientId ?? action.clientId,
          ok: ack.ok,
          ...(ack.error ? { error: ack.error } : {}),
        });
      } else if (action.type === "mcp_action") {
        respond({ type: "mcp_action_result", serverName: action.serverName });
        if (!ack.ok) respond({ type: "error", message: ack.error || "MCP action failed." });
      } else if (!ack.ok) {
        respond({ type: "error", message: ack.error || "Action failed." });
      }
    } catch (error) {
      if (disposed) return;
      if (action.type === "send") {
        respond({ type: "send_result", clientId: action.clientId, ok: false, error: describe(error) });
      } else {
        if (action.type === "mcp_action") {
          respond({ type: "mcp_action_result", serverName: action.serverName });
        }
        respond({ type: "error", message: describe(error) });
      }
    }
  }

  async function archive(opts?: { reason?: string; force?: boolean }): Promise<void> {
    if (disposed) return;
    try {
      await webApi(`${base}/archive`, {
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.force ? { force: true } : {}),
      });
      closeSession();
    } catch (error) {
      respond({ type: "error", message: describe(error) });
    }
  }

  async function reopen(): Promise<void> {
    if (disposed) return;
    try {
      await webApi(`${base}/reopen`, {});
    } catch (error) {
      respond({ type: "error", message: describe(error) });
    }
  }

  const mountedApp = mountChat(container, {
    sendAction: (action) => { void sendAction(action); },
    archive: (opts) => { void archive(opts); },
    reopen: () => { void reopen(); },
    openSubagent: (sid) => {
      if (!disposed) options.onNavigate(`/s/${encodeURIComponent(sid)}`);
    },
    openParent: () => {
      if (!disposed && parentSessionId) {
        options.onNavigate(`/s/${encodeURIComponent(parentSessionId)}`);
      }
    },
    openFile: (href) => {
      if (!disposed) options.onOpenFile(href, cachedMeta?.cwd);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  connect(options.summary);

  const view: SessionView = {
    key: id,
    id,
    container,
    get cwd() { return cachedMeta?.cwd; },
    get parentSessionId() { return parentSessionId; },
    get disposed() { return disposed; },
    canKeepWarm: (summary) =>
      !isSubagentView() && !disposed && lastLifecycle !== "archived" && isWarmableSession(summary),
    canPreserveDraft() {
      if (isSubagentView() || disposed || lastLifecycle === "archived") return false;
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea.prompt-input");
      if (textarea && textarea.value.trim().length > 0) return true;
      return container.querySelector(".attachments-strip") !== null;
    },
    activate(summary) {
      if (disposed) return;
      active = true;
      openingFromCache = true;
      if (summary) cachedMeta = summary;
      moveNode(appRoot, container);
      mountedApp.setActive(true);
      conversation.hidden = false;
      if (savedScrollTop !== undefined) {
        const list = container.querySelector<HTMLElement>(".messages");
        if (list) list.scrollTop = savedScrollTop;
      }
      renderHeaderMeta(cachedMeta);
      connection.textContent = connectionStatus();
      setVisibleListeners(true);
      connect(summary);
    },
    deactivate() {
      if (disposed || !active) return;
      savedScrollTop = container.querySelector<HTMLElement>(".messages")?.scrollTop;
      for (const openDialog of container.querySelectorAll<HTMLDialogElement>("dialog[open]")) openDialog.close();
      try {
        for (const openPopover of container.querySelectorAll<HTMLElement>(":popover-open")) {
          try { openPopover.hidePopover(); } catch { /* ignore */ }
        }
      } catch { /* Ignore engines without :popover-open selector support. */ }
      active = false;
      openingFromCache = false;
      mountedApp.setActive(false);
      abortSnapshot();
      setVisibleListeners(false);
      dialogs.reset();
      events?.close();
      events = undefined;
      receivedLiveEvent = false;
      moveNode(cacheRoot, container);
    },
    reconnect() {
      if (disposed || !active) return;
      if (events) events.reconnect();
      else connect();
    },
    dispose,
  };
  return view;
}

installV2CompatibilityBridge();

const viewport = window.visualViewport;
if (viewport) {
  const resize = () => document.documentElement.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
  viewport.addEventListener("resize", resize);
  resize();
}
if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) {
  document.addEventListener("gesturestart", (event) => event.preventDefault(), { passive: false });
}

const MAX_CHAT_CACHE_SIZE = 6;
const chatCache = new Map<string, SessionView>();
let activeChat: SessionView | undefined;
let projects: ProjectsController | undefined;

const fileWorkspace = mountFileWorkspace({
  workspace: element("workspace"),
  conversationBody: element("conversation-body"),
  explorerPanel: element("explorer-panel"),
  explorerResizer: element("explorer-resizer"),
  viewerPanel: element("file-viewer-panel"),
  paneResizer: element("pane-resizer"),
  toggleExplorerBtn: element<HTMLButtonElement>("toggle-explorer"),
  gitBtn: document.getElementById("session-git") as HTMLButtonElement | null ?? undefined,
  gitBranchEl: document.getElementById("session-git-branch") ?? undefined,
  gitCountEl: document.getElementById("session-git-count") ?? undefined,
  openWatch: (url, handlers) => openResilientEventSource({
    url,
    onMessage: (ev) => handlers.onMessage(adaptV2WatchPayload(String(ev.data))),
    onReconnect: () => handlers.onReconnect(),
  }),
});

function dropCached(id: string): void {
  const cached = chatCache.get(id);
  if (!cached) return;
  cached.dispose();
  chatCache.delete(id);
}

function touchChatCache(id: string, view: SessionView): void {
  chatCache.delete(id);
  chatCache.set(id, view);
  for (const [cachedId, cachedView] of chatCache) {
    if (chatCache.size <= MAX_CHAT_CACHE_SIZE) break;
    if (cachedView === activeChat || cachedView === view) continue;
    cachedView.dispose();
    chatCache.delete(cachedId);
  }
}

function evictCachedChat(id: string): void {
  const wasActive = activeChat?.id === id;
  const activeRef = wasActive ? activeChat : undefined;
  if (wasActive) {
    activeChat = undefined;
    fileWorkspace.setSession(undefined, undefined);
  }
  const cached = chatCache.get(id);
  if (cached) {
    chatCache.delete(id);
    cached.dispose();
  }
  if (activeRef && activeRef !== cached) activeRef.dispose();
  fileWorkspace.dropSession(id);
}

element<HTMLButtonElement>("reconnect-session").addEventListener("click", () => activeChat?.reconnect());

function releaseActiveChat(): void {
  const current = activeChat;
  if (!current) return;
  activeChat = undefined;
  const summary = projects?.getSession(current.id);
  if (current.canKeepWarm(summary) || (!summary && current.canPreserveDraft())) current.deactivate();
  else {
    current.dispose();
    if (chatCache.get(current.id) === current) chatCache.delete(current.id);
  }
}

function syncChatCache(sessions: readonly SessionSummary[]): void {
  const byId = new Map(sessions.map((item) => [item.id, item]));
  const liveIds = new Set<string>();
  for (const item of sessions) if (isWarmableSession(item)) liveIds.add(item.id);
  for (const [id, chat] of chatCache) {
    const summary = byId.get(id);
    if (!summary && !chat.disposed && (chat === activeChat || chat.canPreserveDraft())) {
      liveIds.add(id);
      continue;
    }
    if (chat !== activeChat && !chat.canKeepWarm(summary)) dropCached(id);
  }
  fileWorkspace.pruneSessions(liveIds);
}

function toProjectsRoute(route: V2Route, resolvedParentId?: string): AppRoute {
  if (!route.targetSessionId) return route;
  const parentId = resolvedParentId ?? (route.subagentId ? route.sessionId : findParentContextForSubagent(route.targetSessionId).parentId);
  if (parentId && parentId !== route.targetSessionId) {
    return { sessionId: parentId, subagentId: route.targetSessionId, newDraft: false };
  }
  return { sessionId: route.targetSessionId, newDraft: false };
}

function applyRoute(route: V2Route, options?: { isInitial?: boolean }): void {
  projects?.closeOverlays();
  fileWorkspace.closeMobileOverlays();
  if (!options?.isInitial) projects?.setRoute(toProjectsRoute(route));

  const targetId = route.targetSessionId;
  if (targetId) {
    const summary = projects?.getSession(targetId);
    const parentCtx = findParentContextForSubagent(targetId);
    if (activeChat?.id !== targetId) {
      releaseActiveChat();
      const cached = chatCache.get(targetId);
      if (cached && !cached.disposed && summary?.lifecycle !== "archived") {
        activeChat = cached;
        touchChatCache(targetId, cached);
        cached.activate(summary);
      } else {
        if (cached) dropCached(targetId);
        const next = createSessionView(targetId, {
          summary,
          onNavigate: navigate,
          onRefreshSessions: () => projects?.refresh() ?? Promise.resolve(),
          onClosed: (closed) => {
            if (chatCache.get(closed.id) === closed) chatCache.delete(closed.id);
            if (activeChat === closed) {
              activeChat = undefined;
              fileWorkspace.setSession(undefined, undefined);
            }
            fileWorkspace.dropSession(closed.id);
          },
          onOpenFile: (href, cwd) => fileWorkspace.openReference(href, cwd),
          onCwdChange: (sid, cwd) => fileWorkspace.updateCwd(sid, cwd),
          onParentResolved: (sid, parentId) => {
            if (activeChat?.id === sid) {
              projects?.setRoute({ sessionId: parentId, subagentId: sid, newDraft: false });
            }
          },
          onAgentActivity: () => fileWorkspace.scheduleGitRefresh(),
        });
        activeChat = next;
        if (!parentCtx.parentId) touchChatCache(targetId, next);
      }
    }
    const effectiveCwd = activeChat?.cwd ?? parentCtx.subagentSummary?.cwd ?? summary?.cwd;
    fileWorkspace.setSession(targetId, effectiveCwd);
    if (!parentCtx.parentId && !activeChat?.parentSessionId && !options?.isInitial && !mobileQuery.matches) {
      activeChat?.container.querySelector<HTMLTextAreaElement>("textarea.prompt-input")?.focus({ preventScroll: true });
    }
  } else {
    releaseActiveChat();
    fileWorkspace.setSession(undefined, undefined);
    connection.textContent = "";
    conversation.hidden = true;
    if (!options?.isInitial) projects?.focusInitial();
  }
}

function navigate(to: string, options?: NavigateOptions): void {
  const safePath = safeSameOriginPath(to);
  if (!safePath) return;
  const nextUrl = normalizeV2NavPath(safePath);
  const currentUrl = location.pathname + location.search + location.hash;
  if (nextUrl !== currentUrl) history[options?.replace ? "replaceState" : "pushState"](options?.state ?? null, "", nextUrl);
  else if (options?.replace && options.state !== undefined) history.replaceState(options.state, "", nextUrl);
  applyRoute(parseRoute(nextUrl));
}

window.addEventListener("popstate", () => applyRoute(parseRoute(location)));
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    if (data?.type === "navigate" && typeof data.url === "string") navigate(data.url);
  });
}

function readBootstrap(): WebBootstrapData | undefined {
  const text = document.getElementById("pi-bootstrap")?.textContent;
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as WebBootstrapData : undefined;
  } catch { return undefined; }
}

const bootstrap = readBootstrap();
const initialRoute = parseRoute(location);
try {
  projects = mountProjects(toProjectsRoute(initialRoute), bootstrap, navigate, syncChatCache, evictCachedChat);
  initPushNotifications();
  if (initialRoute.targetSessionId) applyRoute(initialRoute, { isInitial: true });
} finally {
  delete document.documentElement.dataset.booting;
}
projects?.focusInitial();
