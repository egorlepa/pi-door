import { mountChat } from "../ui/index";
import type { HostToWebviewMessage, ServerEvent, SessionAction, SessionLifecycle, WebviewToHostMessage } from "../shared/protocol";
import {
  isAllowedExternalUrl,
  isSessionId,
  sessionScopeDisplay,
  webApi,
  type SessionSummary,
  type WebBootstrapData,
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

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      /* fall through to legacy copy */
    }
  }

  const previous = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.style.position = "fixed";
  field.style.insetBlockStart = "0";
  field.style.opacity = "0";
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand("copy")) throw new Error("Could not copy text to the clipboard.");
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

function readBootstrap(): WebBootstrapData | undefined {
  const node = document.getElementById("pi-bootstrap");
  if (!node?.textContent) return undefined;
  try {
    const parsed: unknown = JSON.parse(node.textContent);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as WebBootstrapData;
    }
  } catch {
    // Fall back to async API fetches if bootstrap payload is malformed.
  }
  return undefined;
}

function isHostMessage(event: ServerEvent): event is Extract<ServerEvent, HostToWebviewMessage> {
  return event.type !== "session_meta"
    && event.type !== "session_notification"
    && event.type !== "ui_dialog"
    && event.type !== "ui_dialog_closed"
    && event.type !== "ui_notice";
}

function isWarmableSession(summary: SessionSummary | undefined): boolean {
  if (!summary) return false;
  if (summary.lifecycle === "archived") return false;
  return summary.status === "idle" || summary.status === "running";
}

function moveNode(parent: HTMLElement, child: HTMLElement): void {
  const withMoveBefore = parent as HTMLElement & { moveBefore?: (node: Node, ref: Node | null) => void };
  if (child.parentNode && typeof withMoveBefore.moveBefore === "function") {
    try {
      withMoveBefore.moveBefore(child, null);
      return;
    } catch {
      // Fall back to append if moveBefore cannot move this node.
    }
  }
  parent.append(child);
}

function parseRoute(input: string | URL | Location): AppRoute {
  const url = input instanceof URL
    ? input
    : typeof input === "string"
      ? new URL(input, location.origin)
      : new URL(input.href);
  const parts = url.pathname.split("/");
  const routeId = parts.length === 3 && parts[1] === "sessions" ? parts[2] : undefined;
  if (isSessionId(routeId)) {
    return { sessionId: routeId, newDraft: false };
  }
  const folder = url.searchParams.get("folder")?.trim() || undefined;
  return {
    sessionId: undefined,
    newDraft: url.searchParams.get("new") === "1" || Boolean(folder),
    folder,
  };
}

type SessionMetaSummary = Pick<SessionSummary, "title" | "cwd" | "scopeLabel" | "scopeRoot">;

interface OpenChatOptions {
  initialEvents?: ServerEvent[];
  summary?: SessionSummary;
  onNavigate: NavigateFn;
  onRefreshSessions: () => Promise<void>;
  onClosed: (view: SessionView) => void;
}

interface SessionView {
  readonly id: string;
  readonly container: HTMLDivElement;
  readonly disposed: boolean;
  canKeepWarm(summary: SessionSummary | undefined): boolean;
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

function createSessionView(id: string, options: OpenChatOptions): SessionView {
  const base = `/api/sessions/${encodeURIComponent(id)}`;
  const container = document.createElement("div");
  container.className = "chat-view";
  container.dataset.sessionId = id;

  let events: ResilientEventSource | undefined;
  let mountedApp: { unmount(): void; setActive(active: boolean): void } | undefined;
  let lastLifecycle: SessionLifecycle | undefined;
  let openingFromCache = false;
  let active = true;
  let disposed = false;
  let stopped = false;
  let notFound = false;
  let receivedLiveEvent = false;
  let snapshotController: AbortController | undefined;
  let cachedMeta: SessionMetaSummary | undefined = options.summary;
  let savedScrollTop: number | undefined;
  let unseenInTab = false;
  let seenInFlight = false;
  let seenQueued = false;

  const listeners = new Set<(message: HostToWebviewMessage) => void>();
  const respond = (message: HostToWebviewMessage) => {
    if (disposed) return;
    for (const listener of listeners) listener(message);
  };

  const renderHeaderMeta = (meta: SessionMetaSummary | undefined) => {
    if (disposed || !active) return;
    if (meta) {
      titleEl.textContent = meta.title;
      titleEl.title = meta.cwd;
      if (scopeEl) {
        scopeEl.textContent = sessionScopeDisplay(meta);
        scopeEl.title = meta.cwd;
        scopeEl.hidden = false;
      }
      document.title = `${meta.title} - Pi Door`;
    } else {
      titleEl.textContent = "Session";
      titleEl.title = "";
      if (scopeEl) {
        scopeEl.textContent = "";
        scopeEl.title = "";
        scopeEl.hidden = true;
      }
      document.title = "Pi Door";
    }
  };

  const applySessionMeta = (meta: SessionMetaSummary) => {
    cachedMeta = meta;
    renderHeaderMeta(meta);
  };

  const initialMessages: HostToWebviewMessage[] = [];
  if (options.initialEvents?.length) {
    for (const event of options.initialEvents) {
      if (event.type === "session_meta") {
        cachedMeta = event.session;
      } else if (isHostMessage(event)) {
        if (event.type === "init") {
          lastLifecycle = event.lifecycle ?? "active";
        }
        initialMessages.push(event);
      }
    }
  }
  let hasLoadedData = initialMessages.length > 0;
  const connectionStatus = () => {
    if (notFound) return "Session not found";
    if (!hasLoadedData) return "Connecting…";
    if (lastLifecycle === "archived") return "Archived";
    if (navigator.onLine === false) return "Offline";
    return "";
  };

  moveNode(appRoot, container);
  conversation.hidden = false;
  renderHeaderMeta(cachedMeta);
  connection.textContent = connectionStatus();

  const markSeen = () => {
    if (disposed || !active || lastLifecycle === "archived") return;
    if (document.visibilityState !== "visible") {
      unseenInTab = true;
      return;
    }
    unseenInTab = false;
    if (seenInFlight) {
      seenQueued = true;
      return;
    }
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

  const onVisible = () => {
    if (active && unseenInTab && document.visibilityState === "visible") markSeen();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  if (hasLoadedData && lastLifecycle !== "archived" && (options.summary?.attention === "done" || options.summary?.attention === "error")) {
    markSeen();
  }

  const dialogs = browserDialogs((dialogId, response) => {
    if (disposed) return;
    return webApi<{ message?: HostToWebviewMessage }>(`${base}/action`, {
      type: "respond_dialog",
      id: dialogId,
      response,
    }).then(
      (answer) => {
        if (!disposed && answer.message) respond(answer.message);
      },
      (error) => {
        if (!disposed) respond({ type: "error", message: describe(error) });
        throw error;
      },
    );
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    snapshotController?.abort();
    snapshotController = undefined;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
    dialogs.reset();
    events?.close();
    events = undefined;
    listeners.clear();
    mountedApp?.unmount();
    mountedApp = undefined;
    container.remove();
  };

  const closeSession = () => {
    if (disposed) return;
    const wasActive = active;
    dispose();
    options.onClosed(view);
    void options.onRefreshSessions();
    if (wasActive) {
      options.onNavigate("/", { replace: true });
    }
  };

  const fetchSnapshot = (summary?: SessionSummary) => {
    if (hasLoadedData || disposed || !active || receivedLiveEvent) return;
    const isCold = !summary || (summary.lifecycle !== "archived" && (summary.status === "saved" || summary.status === "stopped"));
    if (!isCold) return;
    snapshotController?.abort();
    snapshotController = new AbortController();
    const signal = snapshotController.signal;
    void fetch(`${base}/snapshot`, { signal, headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (disposed || !active || receivedLiveEvent) return;
        if (res.status === 404) {
          notFound = true;
          events?.pause();
          dialogs.reset();
          connection.textContent = "Session not found";
          return;
        }
        if (!res.ok) return;
        const body = await res.json() as { events?: ServerEvent[] };
        if (disposed || !active || receivedLiveEvent || !body.events?.length) return;
        for (const ev of body.events) {
          if (ev.type === "session_meta") {
            applySessionMeta(ev.session);
          } else if (isHostMessage(ev)) {
            if (ev.type === "init") {
              hasLoadedData = true;
              lastLifecycle = ev.lifecycle ?? "active";
              connection.textContent = connectionStatus();
              if (lastLifecycle !== "archived") markSeen();
            }
            respond(ev);
          }
        }
      })
      .catch(() => {});
  };

  const connect = (summary?: SessionSummary) => {
    if (events || disposed || !active) return;
    receivedLiveEvent = false;
    fetchSnapshot(summary);
    events = openResilientEventSource({
      url: `${base}/events`,
      onReconnect() {
        if (!disposed && active) connection.textContent = "Reconnecting…";
      },
      onError(source) {
        if (disposed || !active) return;
        dialogs.reset();
        if (notFound) {
          connection.textContent = "Session not found";
          return;
        }
        if (source.readyState === EventSource.CLOSED) {
          connection.textContent = "Session unavailable";
          if (!hasLoadedData) {
            snapshotController?.abort();
            snapshotController = new AbortController();
            const signal = snapshotController.signal;
            void fetch(`${base}/snapshot`, { signal, headers: { Accept: "application/json" } })
              .then((res) => {
                if (disposed || !active || receivedLiveEvent) return;
                if (res.status === 404) {
                  notFound = true;
                  events?.pause();
                  connection.textContent = "Session not found";
                }
              })
              .catch(() => {});
          }
        } else {
          connection.textContent = "Reconnecting…";
        }
      },
      onMessage(event) {
        if (disposed || !active) return;
        if (!receivedLiveEvent) {
          receivedLiveEvent = true;
          snapshotController?.abort();
          snapshotController = undefined;
        }
        const message = JSON.parse(event.data) as ServerEvent;
        if (message.type === "session_meta") {
          applySessionMeta(message.session);
          return;
        }
        if (message.type === "session_notification") {
          if (message.notification.kind === "done" || message.notification.kind === "error") {
            markSeen();
          }
          return;
        }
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
          if (message.lifecycle === "archived") {
            closeSession();
            return;
          }
          connection.textContent = connectionStatus();
          markSeen();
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
      const answer = await webApi<{ message?: HostToWebviewMessage }>(`${base}/action`, message);
      if (!disposed && answer.message) respond(answer.message);
    } catch (error) {
      if (disposed) return;
      if (message.type === "send" && message.clientId) {
        respond({ type: "send_result", clientId: message.clientId, ok: false, error: describe(error) });
      } else {
        respond({ type: "error", message: describe(error) });
      }
    }
  }

  async function send(message: WebviewToHostMessage): Promise<void> {
    if (disposed) return;
    switch (message.type) {
      case "ready":
        connect(options.summary);
        return;
      case "copy_text": {
        let ok = false;
        try {
          await copyText(message.text);
          ok = true;
        } catch (error) {
          if (!message.requestId) respond({ type: "error", message: describe(error) });
        }
        if (message.requestId) respond({ type: "copy_result", requestId: message.requestId, ok });
        return;
      }
      case "save_markdown": {
        const href = URL.createObjectURL(new Blob([message.text], { type: "text/markdown;charset=utf-8" }));
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.download = "pi-answer.md";
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(href), 10_000);
        return;
      }
      case "open_file":
        respond({ type: "error", message: `This link refers to a file on the Pi host: ${message.href}` });
        return;
      case "open_external": {
        const trimmed = message.href.trim();
        if (!isAllowedExternalUrl(trimmed)) return;
        let url: URL;
        try {
          url = new URL(trimmed);
        } catch {
          return;
        }
        if (url.protocol === "mailto:") {
          location.assign(url.href);
        } else {
          window.open(url.href, "_blank", "noopener,noreferrer");
        }
        return;
      }
      case "archive":
        try {
          await webApi(`${base}/archive`, {
            ...(message.reason ? { reason: message.reason } : {}),
            ...(message.force ? { force: true } : {}),
          });
          closeSession();
        } catch (error) {
          respond({ type: "error", message: describe(error) });
        }
        return;
      case "reopen":
        try {
          await webApi(`${base}/reopen`, {});
        } catch (error) {
          respond({ type: "error", message: describe(error) });
        }
        return;
    }
    await sendAction(message);
  }

  mountedApp = mountChat(container, {
    send: (message) => { void send(message); },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }, initialMessages.length > 0 ? initialMessages : undefined, id);

  const view: SessionView = {
    id,
    container,
    get disposed() { return disposed; },
    canKeepWarm(summary: SessionSummary | undefined) {
      return !disposed && !stopped && lastLifecycle !== "archived" && isWarmableSession(summary);
    },
    activate(summary?: SessionSummary) {
      if (disposed) return;
      active = true;
      openingFromCache = true;
      if (summary) cachedMeta = summary;
      moveNode(appRoot, container);
      mountedApp?.setActive(true);
      conversation.hidden = false;
      if (savedScrollTop !== undefined) {
        const list = container.querySelector<HTMLElement>(".messages");
        if (list) list.scrollTop = savedScrollTop;
      }
      renderHeaderMeta(cachedMeta);
      connection.textContent = connectionStatus();
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("focus", onVisible);
      connect(summary);
    },
    deactivate() {
      if (disposed || !active) return;
      const list = container.querySelector<HTMLElement>(".messages");
      savedScrollTop = list ? list.scrollTop : undefined;
      for (const openDialog of container.querySelectorAll<HTMLDialogElement>("dialog[open]")) {
        openDialog.close();
      }
      try {
        for (const openPopover of container.querySelectorAll<HTMLElement>(":popover-open")) {
          try { openPopover.hidePopover(); } catch { /* ignore */ }
        }
      } catch {
        // Ignore engines without :popover-open selector support.
      }
      active = false;
      openingFromCache = false;
      mountedApp?.setActive(false);
      snapshotController?.abort();
      snapshotController = undefined;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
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

const MAX_CHAT_CACHE_SIZE = 6;
const chatCache = new Map<string, SessionView>();
let activeChat: SessionView | undefined;
let projects: ProjectsController | undefined;

function touchChatCache(id: string, view: SessionView): void {
  chatCache.delete(id);
  chatCache.set(id, view);
  if (chatCache.size <= MAX_CHAT_CACHE_SIZE) return;
  for (const [cachedId, cachedView] of chatCache) {
    if (chatCache.size <= MAX_CHAT_CACHE_SIZE) break;
    if (cachedView === activeChat || cachedView === view) continue;
    cachedView.dispose();
    chatCache.delete(cachedId);
  }
}

function evictCachedChat(id: string): void {
  const cached = chatCache.get(id);
  if (cached) {
    cached.dispose();
    chatCache.delete(id);
  }
  if (activeChat?.id === id) {
    activeChat.dispose();
    activeChat = undefined;
  }
}

element<HTMLButtonElement>("reconnect-session").addEventListener("click", () => {
  activeChat?.reconnect();
});

function releaseActiveChat(): void {
  const current = activeChat;
  if (!current) return;
  activeChat = undefined;
  if (current.canKeepWarm(projects?.getSession(current.id))) {
    current.deactivate();
  } else {
    current.dispose();
    chatCache.delete(current.id);
  }
}

function syncChatCache(sessions: readonly SessionSummary[]): void {
  const byId = new Map(sessions.map((item) => [item.id, item]));
  for (const [id, chat] of chatCache) {
    if (chat === activeChat) continue;
    if (!chat.canKeepWarm(byId.get(id))) {
      chat.dispose();
      chatCache.delete(id);
    }
  }
}

function applyRoute(route: AppRoute, options?: { initialBootstrap?: WebBootstrapData; isInitial?: boolean }): void {
  projects?.closeOverlays();
  if (!options?.isInitial) {
    projects?.setRoute(route);
  }
  if (route.sessionId) {
    const summary = projects?.getSession(route.sessionId);
    if (activeChat?.id !== route.sessionId) {
      releaseActiveChat();
      const cached = chatCache.get(route.sessionId);
      if (cached && !cached.disposed && summary?.lifecycle !== "archived") {
        activeChat = cached;
        touchChatCache(route.sessionId, cached);
        cached.activate(summary);
      } else {
        if (cached) {
          cached.dispose();
          chatCache.delete(route.sessionId);
        }
        const next = createSessionView(route.sessionId, {
          initialEvents: options?.initialBootstrap?.sessionEvents,
          summary,
          onNavigate: navigate,
          onRefreshSessions: () => projects?.refresh() ?? Promise.resolve(),
          onClosed: (closed) => {
            if (chatCache.get(closed.id) === closed) chatCache.delete(closed.id);
            if (activeChat === closed) activeChat = undefined;
          },
        });
        activeChat = next;
        touchChatCache(route.sessionId, next);
      }
    }
    if (!options?.isInitial && !window.matchMedia("(max-width: 900px)").matches) {
      activeChat?.container.querySelector<HTMLTextAreaElement>("textarea.prompt-input")?.focus({ preventScroll: true });
    }
  } else {
    releaseActiveChat();
    connection.textContent = "";
    conversation.hidden = true;
    if (!options?.isInitial) {
      projects?.focusInitial();
    }
  }
}

function navigate(to: string, options?: NavigateOptions): void {
  let target: URL;
  try {
    target = new URL(to, location.origin);
  } catch {
    return;
  }
  if (target.origin !== location.origin) return;
  const nextUrl = target.pathname + target.search + target.hash;
  const currentUrl = location.pathname + location.search + location.hash;
  if (nextUrl !== currentUrl) {
    if (options?.replace) history.replaceState(options.state ?? null, "", nextUrl);
    else history.pushState(options?.state ?? null, "", nextUrl);
  } else if (options?.replace && options.state !== undefined) {
    history.replaceState(options.state, "", nextUrl);
  }
  applyRoute(parseRoute(target));
}

window.addEventListener("popstate", () => {
  applyRoute(parseRoute(location));
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: unknown; url?: unknown } | null;
    if (data?.type !== "navigate" || typeof data.url !== "string") return;
    const raw = data.url.trim();
    if (!raw || raw.startsWith("//") || raw.startsWith("/\\") || (raw.startsWith("/") && raw.includes("\\"))) return;
    let target: URL;
    try {
      target = new URL(raw, window.location.origin);
    } catch {
      return;
    }
    if (target.origin !== window.location.origin) return;
    navigate(target.pathname + target.search + target.hash);
  });
}

const bootstrap = readBootstrap();
const initialRoute = parseRoute(location);
try {
  projects = mountProjects(initialRoute, bootstrap, navigate, syncChatCache, evictCachedChat);
  initPushNotifications();
  if (initialRoute.sessionId) {
    applyRoute(initialRoute, { initialBootstrap: bootstrap, isInitial: true });
  }
} finally {
  delete document.documentElement.dataset.booting;
}
projects?.focusInitial();
