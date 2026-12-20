import { mountFileWorkspace } from "../ui/file-workspace";
import { mountChat } from "../ui/index";
import type { ServerEvent, SessionAction, SessionLifecycle, SessionUiMessage, SubagentViewMeta } from "../shared/protocol";
import {
  isSessionId, sessionScopeDisplay, webApi,
  type SessionSummary, type WebBootstrapData,
} from "../shared/client";
import { mountProjects, type AppRoute, type NavigateFn, type NavigateOptions, type ProjectsController } from "./projects";
import { browserDialogs } from "./dialogs";
import { initPushNotifications } from "./push-client";
import { openResilientEventSource, type ResilientEventSource } from "./sse";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

function readBootstrap(): WebBootstrapData | undefined {
  const text = document.getElementById("pi-bootstrap")?.textContent;
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as WebBootstrapData : undefined;
  } catch { return undefined; }
}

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

function parseRoute(input: string | URL | Location): AppRoute {
  const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.href, location.origin);
  const parts = url.pathname.split("/");
  if (parts[1] === "sessions" && (parts.length === 5 || (parts.length === 6 && parts[5] === "")) && parts[3] === "subagents") {
    const parentId = parts[2];
    const subagentId = parts[4];
    if (isSessionId(parentId) && isSessionId(subagentId)) return { sessionId: parentId, subagentId, newDraft: false };
  }
  const routeId = parts[1] === "sessions" && (parts.length === 3 || (parts.length === 4 && parts[3] === ""))
    ? parts[2]
    : undefined;
  if (isSessionId(routeId)) return { sessionId: routeId, newDraft: false };
  const folder = url.searchParams.get("folder")?.trim() || undefined;
  return { sessionId: undefined, newDraft: url.searchParams.get("new") === "1" || Boolean(folder), folder };
}

type SessionMetaSummary = Pick<SessionSummary, "title" | "cwd" | "scopeLabel" | "scopeRoot"> & { subagent?: SubagentViewMeta };

interface OpenChatOptions {
  subagentId?: string;
  initialEvents?: ServerEvent[];
  summary?: SessionSummary;
  onNavigate: NavigateFn;
  onRefreshSessions: () => Promise<void>;
  onClosed: (view: SessionView) => void;
  onOpenFile: (href: string, cwd?: string) => void;
  onCwdChange: (id: string, cwd?: string) => void;
  onAgentActivity?: () => void;
}

interface SessionView {
  readonly key: string;
  readonly id: string;
  readonly subagentId?: string;
  readonly cwd: string | undefined;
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
  const subagentId = options.subagentId;
  const isSubagent = Boolean(subagentId);
  const viewKey = subagentId ? `${id}/subagents/${subagentId}` : id;
  const base = subagentId
    ? `/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(subagentId)}`
    : `/api/sessions/${encodeURIComponent(id)}`;
  const container = Object.assign(document.createElement("div"), { className: "chat-view" });
  container.dataset.sessionId = id;
  if (subagentId) container.dataset.subagentId = subagentId;

  let events: ResilientEventSource | undefined;
  let lastLifecycle: SessionLifecycle | undefined;
  let openingFromCache = false;
  let active = true;
  let disposed = false;
  let stopped = false;
  let notFound = false;
  let receivedLiveEvent = false;
  let snapshotController: AbortController | undefined;
  const initialSubagentItem = subagentId ? options.summary?.subagents?.find((s) => s.id === subagentId) : undefined;
  let cachedMeta: SessionMetaSummary | undefined = isSubagent
    ? (initialSubagentItem ? {
        title: initialSubagentItem.name,
        cwd: initialSubagentItem.cwd ?? options.summary?.cwd ?? "",
        scopeLabel: options.summary?.title,
      } : undefined)
    : options.summary;
  let savedScrollTop: number | undefined;
  let unseenInTab = false;
  let seenInFlight = false;
  let seenQueued = false;

  const listeners = new Set<(message: SessionUiMessage) => void>();
  const respond = (message: SessionUiMessage) => {
    if (!disposed) for (const listener of listeners) listener(message);
  };
  const abortSnapshot = () => { snapshotController?.abort(); snapshotController = undefined; };

  const renderHeaderMeta = (meta: SessionMetaSummary | undefined) => {
    if (disposed || !active) return;
    const title = meta ? meta.title : (isSubagent ? "Subagent" : "Session");
    const cwd = meta ? meta.cwd : "";
    const scope = isSubagent
      ? (meta?.subagent?.parentTitle || meta?.scopeLabel || (meta?.subagent ? `Subagent · ${meta.subagent.ref}` : ""))
      : (meta ? sessionScopeDisplay(meta) : "");
    const hidden = !scope;
    const docTitle = meta ? `${meta.title} - Pi Door` : "Pi Door";
    if (titleEl.textContent !== title) titleEl.textContent = title;
    if (titleEl.title !== cwd) titleEl.title = cwd;
    if (scopeEl) {
      if (scopeEl.textContent !== scope) scopeEl.textContent = scope;
      if (scopeEl.title !== cwd) scopeEl.title = cwd;
      if (scopeEl.hidden !== hidden) scopeEl.hidden = hidden;
    }
    if (document.title !== docTitle) document.title = docTitle;
  };
  const applySessionMeta = (meta: SessionMetaSummary) => { cachedMeta = meta; renderHeaderMeta(meta); options.onCwdChange(id, meta.cwd); };

  const initialMessages: SessionUiMessage[] = [];
  for (const event of options.initialEvents ?? []) {
    if (event.type === "session_meta") cachedMeta = event.session;
    else if (isSessionUiMessage(event)) {
      if (event.type === "init") lastLifecycle = event.lifecycle ?? "active";
      initialMessages.push(event);
    }
  }
  let hasLoadedData = initialMessages.length > 0;
  const connectionStatus = () =>
    notFound ? (isSubagent ? "Subagent not found" : "Session not found")
      : !hasLoadedData ? "Connecting…"
        : !isSubagent && lastLifecycle === "archived" ? "Archived"
          : navigator.onLine === false ? "Offline" : "";

  const markSeen = () => {
    if (isSubagent || disposed || !active || lastLifecycle === "archived") return;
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
  if (hasLoadedData && lastLifecycle !== "archived" && (options.summary?.attention === "done" || options.summary?.attention === "error")) {
    markSeen();
  }

  const dialogs = browserDialogs((dialogId, response) => {
    if (disposed) return;
    return webApi<{ message?: SessionUiMessage }>(`${base}/action`, { type: "respond_dialog", id: dialogId, response }).then(
      (answer) => { if (!disposed && answer.message) respond(answer.message); },
      (error) => { if (!disposed) respond({ type: "error", message: describe(error) }); throw error; },
    );
  });

  const markNotFound = () => {
    if (notFound) return;
    notFound = true;
    events?.pause();
    dialogs.reset();
    const label = isSubagent ? "Subagent not found" : "Session not found";
    connection.textContent = label;
    respond({ type: "error", message: `${label}.` });
  };

  const requestSnapshot = (onOk?: (res: Response) => void | Promise<void>) => {
    abortSnapshot();
    const controller = snapshotController = new AbortController();
    void fetch(`${base}/snapshot`, { signal: controller.signal, headers: { Accept: "application/json" } })
      .then((res) => {
        if (disposed || !active || receivedLiveEvent) return;
        if (res.status === 404) { markNotFound(); return; }
        if (res.ok && onOk) return onOk(res);
      })
      .catch(() => {});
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

  const applySnapshotResponse = async (res: Response) => {
    const body = await res.json() as { events?: ServerEvent[] };
    if (disposed || !active || receivedLiveEvent || !body.events?.length) return;
    for (const ev of body.events) {
      if (ev.type === "session_meta") applySessionMeta(ev.session);
      else if (isSessionUiMessage(ev)) {
        if (ev.type === "init") {
          hasLoadedData = true;
          lastLifecycle = ev.lifecycle ?? "active";
          connection.textContent = connectionStatus();
          if (lastLifecycle !== "archived") markSeen();
        }
        respond(ev);
      }
    }
  };

  const fetchSnapshot = (summary?: SessionSummary) => {
    if (hasLoadedData || disposed || !active || receivedLiveEvent) return;
    const isCold = isSubagent || !summary || (summary.lifecycle !== "archived" && (summary.status === "saved" || summary.status === "stopped"));
    if (!isCold) return;
    requestSnapshot(applySnapshotResponse);
  };

  const connect = (summary?: SessionSummary) => {
    if (events || disposed || !active) return;
    receivedLiveEvent = false;
    fetchSnapshot(summary);
    events = openResilientEventSource({
      url: `${base}/events`,
      onReconnect() { if (!disposed && active) connection.textContent = "Reconnecting…"; },
      onError(source) {
        if (disposed || !active) return;
        dialogs.reset();
        if (notFound) { connection.textContent = "Session not found"; return; }
        if (source.readyState === EventSource.CLOSED) {
          connection.textContent = "Session unavailable";
          if (!hasLoadedData) requestSnapshot(applySnapshotResponse);
        } else {
          connection.textContent = "Reconnecting…";
        }
      },
      onMessage(event) {
        if (disposed || !active) return;
        let message: ServerEvent;
        try {
          message = JSON.parse(event.data) as ServerEvent;
        } catch {
          return;
        }
        if (!message || typeof message !== "object" || typeof message.type !== "string") return;
        if (!receivedLiveEvent) { receivedLiveEvent = true; abortSnapshot(); }
        if (message.type === "session_meta") { applySessionMeta(message.session); return; }
        if (message.type === "ui_dialog") { dialogs.open(message.dialog); return; }
        if (message.type === "ui_dialog_closed") { dialogs.close(message.id); return; }
        if (message.type === "ui_notice") {
          if (message.level === "info") connection.textContent = message.message;
          else respond({ type: "error", message: message.message });
          return;
        }
        if (message.type === "init") {
          dialogs.reset();
          hasLoadedData = true;
          stopped = false;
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
          if (message.lifecycle === "archived") { closeSession(); return; }
          connection.textContent = connectionStatus();
          markSeen();
        } else if (message.type === "rpc_event") {
          if (message.event.type === "agent_settled") {
            if (message.event.aborted !== true) markSeen();
            options.onAgentActivity?.();
          } else if (message.event.type === "tool_execution_end") {
            options.onAgentActivity?.();
          }
        } else if (message.type === "subagent_view_update") {
          if (cachedMeta) {
            cachedMeta = {
              ...cachedMeta,
              title: message.subagent.name,
              cwd: message.subagent.cwd ?? cachedMeta.cwd,
              subagent: message.subagent,
            };
            renderHeaderMeta(cachedMeta);
          }
        } else if (message.type === "process_exit") {
          dialogs.reset();
          stopped = true;
          connection.textContent = "Pi stopped";
          events?.pause();
        }
        respond(message);
      },
    });
  };

  async function sendAction(message: SessionAction): Promise<void> {
    if (disposed) return;
    try {
      const answer = await webApi<{ message?: SessionUiMessage }>(`${base}/action`, message);
      if (!disposed && answer.message) respond(answer.message);
    } catch (error) {
      if (disposed) return;
      respond(message.type === "send"
        ? { type: "send_result", clientId: message.clientId, ok: false, error: describe(error) }
        : { type: "error", message: describe(error) });
    }
  }

  async function archive(opts?: { reason?: string; force?: boolean }): Promise<void> {
    if (disposed) return;
    try {
      await webApi(`${base}/archive`, { ...(opts?.reason ? { reason: opts.reason } : {}), ...(opts?.force ? { force: true } : {}) });
      closeSession();
    } catch (error) { respond({ type: "error", message: describe(error) }); }
  }

  async function reopen(): Promise<void> {
    if (disposed) return;
    try { await webApi(`${base}/reopen`, {}); }
    catch (error) { respond({ type: "error", message: describe(error) }); }
  }

  const mountedApp = mountChat(container, isSubagent ? {
    sendAction: () => {},
    openParent: () => { if (!disposed) options.onNavigate(`/sessions/${encodeURIComponent(id)}`); },
    openFile: (href) => { if (!disposed) options.onOpenFile(href, cachedMeta?.cwd); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  } : {
    sendAction: (action) => { void sendAction(action); },
    archive: (opts) => { void archive(opts); },
    reopen: () => { void reopen(); },
    openSubagent: (sid) => { if (!disposed) options.onNavigate(`/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(sid)}`); },
    openFile: (href) => { if (!disposed) options.onOpenFile(href, cachedMeta?.cwd); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  }, initialMessages.length > 0 ? initialMessages : undefined);
  connect(options.summary);

  const view: SessionView = {
    key: viewKey, id, subagentId, container,
    get cwd() { return cachedMeta?.cwd; },
    get disposed() { return disposed; },
    canKeepWarm: (summary) => !isSubagent && !disposed && !stopped && lastLifecycle !== "archived" && isWarmableSession(summary),
    canPreserveDraft() {
      if (isSubagent || disposed || stopped || lastLifecycle === "archived") return false;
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
    onMessage: (ev) => handlers.onMessage(ev.data),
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
  else { current.dispose(); if (chatCache.get(current.id) === current) chatCache.delete(current.id); }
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

function applyRoute(route: AppRoute, options?: { initialBootstrap?: WebBootstrapData; isInitial?: boolean }): void {
  projects?.closeOverlays();
  fileWorkspace.closeMobileOverlays();
  if (!options?.isInitial) projects?.setRoute(route);
  if (route.sessionId) {
    const summary = projects?.getSession(route.sessionId);
    const subagentSummary = route.subagentId ? summary?.subagents?.find((s) => s.id === route.subagentId) : undefined;
    const viewKey = route.subagentId ? `${route.sessionId}/subagents/${route.subagentId}` : route.sessionId;
    if (activeChat?.key !== viewKey) {
      releaseActiveChat();
      if (route.subagentId) {
        activeChat = createSessionView(route.sessionId, {
          subagentId: route.subagentId,
          initialEvents: options?.initialBootstrap?.sessionEvents,
          summary,
          onNavigate: navigate,
          onRefreshSessions: () => projects?.refresh() ?? Promise.resolve(),
          onClosed: (closed) => {
            if (activeChat === closed) {
              activeChat = undefined;
              fileWorkspace.setSession(undefined, undefined);
            }
          },
          onOpenFile: (href, cwd) => fileWorkspace.openReference(href, cwd),
          onCwdChange: (sid, cwd) => fileWorkspace.updateCwd(sid, cwd),
          onAgentActivity: () => fileWorkspace.scheduleGitRefresh(),
        });
      } else {
        const cached = chatCache.get(route.sessionId);
        if (cached && !cached.disposed && summary?.lifecycle !== "archived") {
          activeChat = cached;
          touchChatCache(route.sessionId, cached);
          cached.activate(summary);
        } else {
          if (cached) dropCached(route.sessionId);
          const next = createSessionView(route.sessionId, {
            initialEvents: options?.initialBootstrap?.sessionEvents,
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
            onAgentActivity: () => fileWorkspace.scheduleGitRefresh(),
          });
          activeChat = next;
          touchChatCache(route.sessionId, next);
        }
      }
    }
    fileWorkspace.setSession(route.sessionId, activeChat?.cwd ?? subagentSummary?.cwd ?? summary?.cwd);
    if (!route.subagentId && !options?.isInitial && !mobileQuery.matches) {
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
  const nextUrl = safeSameOriginPath(to);
  if (!nextUrl) return;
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

const bootstrap = readBootstrap();
const initialRoute = parseRoute(location);
try {
  projects = mountProjects(initialRoute, bootstrap, navigate, syncChatCache, evictCachedChat);
  initPushNotifications();
  if (initialRoute.sessionId) applyRoute(initialRoute, { initialBootstrap: bootstrap, isInitial: true });
} finally {
  delete document.documentElement.dataset.booting;
}
projects?.focusInitial();
