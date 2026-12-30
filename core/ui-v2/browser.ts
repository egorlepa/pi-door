import { mountFileWorkspace } from "../../ui/file-workspace";
import { applyExternalUrlSchemeFromLocation } from "../../ui/browser-actions";
import { mountChat } from "../../ui/index";
import type {
  ActionAck,
  ComposerAction,
  SessionAction,
  SessionEvent,
  SessionLifecycle,
  SessionMeta,
  SessionSnapshot,
  SessionUiMessage,
  SubagentItem,
  SubagentViewMeta,
  UiConfigResponse,
} from "../../shared/protocol";
import {
  isSessionId,
  sessionDisplayTitle,
  sessionScopeDisplay,
  shouldCloseOnArchiveTransition,
  webApi,
  type SessionSummary,
  type WebBootstrapData,
} from "../../shared/client";
import { adaptQueuedPrompt, draftFromQueue, normalizeSendAction, synthesizeSubagentViewMeta } from "../../shared/session-state";
import { byId, errMsg, setScopeText } from "./dom";
import {
  mountProjects,
  type AppRoute,
  type NavigateFn,
  type NavigateOptions,
  type ProjectsController,
} from "./projects";
import { browserDialogs } from "./dialogs";
import { mountDoorScene } from "./door-scene";
import { initPushNotifications } from "./push-client";
import { openResilientEventSource, type ResilientEventSource } from "./sse";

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

interface V2Route extends AppRoute {
  targetSessionId?: string;
  canonicalPath: string;
}

function parseRoute(input: string | URL | Location): V2Route {
  const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.href, location.origin);
  const parts = url.pathname.split("/");
  const isSessionPrefix = parts[1] === "s" || parts[1] === "sessions";
  const tail = `${url.search}${url.hash}`;

  if (isSessionPrefix && (parts.length === 5 || (parts.length === 6 && parts[5] === "")) && parts[3] === "subagents") {
    const parentId = parts[2];
    const subagentId = parts[4];
    if (isSessionId(parentId) && isSessionId(subagentId)) {
      return {
        sessionId: parentId,
        subagentId,
        targetSessionId: subagentId,
        newDraft: false,
        canonicalPath: `/s/${encodeURIComponent(subagentId)}${tail}`,
      };
    }
  }

  const routeId = isSessionPrefix && (parts.length === 3 || (parts.length === 4 && parts[3] === ""))
    ? parts[2]
    : undefined;
  if (isSessionId(routeId)) {
    return {
      sessionId: routeId,
      targetSessionId: routeId,
      newDraft: false,
      canonicalPath: `/s/${encodeURIComponent(routeId)}${tail}`,
    };
  }

  const folder = url.searchParams.get("folder")?.trim() || undefined;
  return {
    sessionId: undefined,
    targetSessionId: undefined,
    newDraft: url.searchParams.get("new") === "1" || Boolean(folder),
    folder,
    canonicalPath: url.pathname + tail,
  };
}

// Tracks raw session summaries (including subagents and parent titles) from catalog calls/SSE.
const catalogIndex = new Map<string, SessionSummary>();

function updateCatalogIndex(list: readonly SessionSummary[]): void {
  catalogIndex.clear();
  for (const item of list) catalogIndex.set(item.id, item);
}

function findParentContextForSubagent(sessionId: string, parentSessionId?: string): {
  parentId?: string;
  parentTitle?: string;
  subagentSummary?: SubagentItem;
} {
  if (parentSessionId) {
    const parent = catalogIndex.get(parentSessionId);
    const matched = parent?.subagents?.find((s) => s.id === sessionId);
    return { parentId: parentSessionId, parentTitle: parent?.title, subagentSummary: matched };
  }
  const own = catalogIndex.get(sessionId);
  if (own?.parentSessionId) return findParentContextForSubagent(sessionId, own.parentSessionId);
  for (const item of catalogIndex.values()) {
    const matched = item.subagents?.find((s) => s.id === sessionId);
    if (matched) return { parentId: item.id, parentTitle: item.title, subagentSummary: matched };
  }
  return {};
}

type SessionMetaSummary = Pick<SessionSummary, "title" | "cwd" | "scopeLabel" | "scopeRoot" | "nodeId" | "nodeOffline"> & {
  parentSessionId?: string;
  subagent?: SubagentViewMeta;
};

interface OpenChatOptions {
  summary?: SessionSummary;
  onNavigate: NavigateFn;
  onRefreshSessions: () => Promise<void>;
  onClosed: (view: SessionView) => void;
  onOpenFile: (href: string, cwd?: string) => void;
  onCwdChange: (id: string, cwd?: string, nodeId?: string) => void;
  onParentResolved?: (sessionId: string, parentSessionId: string) => void;
  onAgentActivity?: () => void;
}

interface SessionView {
  key: string;
  id: string;
  container: HTMLDivElement;
  readonly cwd: string | undefined;
  readonly nodeId: string | undefined;
  readonly parentSessionId: string | undefined;
  readonly disposed: boolean;
  canKeepWarm(summary: SessionSummary | undefined): boolean;
  canPreserveDraft(): boolean;
  activate(summary?: SessionSummary): void;
  syncCatalogSummary(summary?: SessionSummary): void;
  deactivate(): void;
  reconnect(): void;
  regenerateTitle(): Promise<void>;
  setComposerActions(actions: readonly ComposerAction[]): void;
  dispose(): void;
}

const appRoot = byId("app");
const cacheRoot = byId("chat-cache");
const conversation = byId("conversation");
const titleEl = byId("session-title");
const regenerateTitleBtn = byId<HTMLButtonElement>("regenerate-title");
const nodeEl = document.getElementById("session-node");
const scopeEl = document.getElementById("session-scope");
const connection = byId("connection");
const mobileQuery = window.matchMedia("(max-width: 900px)");

function createSessionView(id: string, options: OpenChatOptions): SessionView {
  const base = `/api/sessions/${encodeURIComponent(id)}`;
  const container = document.createElement("div");
  container.className = "chat-view";

  let parentSessionId: string | undefined = findParentContextForSubagent(id).parentId;
  let cachedMeta: SessionMetaSummary | undefined = options.summary;
  let lastLifecycle: SessionLifecycle | undefined = options.summary?.lifecycle;
  let lastSeq = 0;
  let hasLoadedData = false;
  let active = true;
  let disposed = false;
  let notFound = false;
  let openingFromCache = false;
  let receivedLiveEvent = false;
  let sseState: "connecting" | "open" | "reconnecting" | "unavailable" = "connecting";
  let savedScrollTop: number | undefined;
  let events: ResilientEventSource | undefined;
  let snapshotController: AbortController | undefined;
  let unseenInTab = false;
  let seenInFlight = false;
  let seenQueued = false;
  let regeneratingTitle = false;

  const listeners = new Set<(message: SessionUiMessage) => void>();
  const respond = (message: SessionUiMessage) => {
    if (!disposed) for (const listener of listeners) listener(message);
  };
  const abortSnapshot = () => { snapshotController?.abort(); snapshotController = undefined; };
  const isSubagentView = () => Boolean(parentSessionId || cachedMeta?.subagent);

  const syncRegenerateTitleBtn = () => {
    if (disposed || !active) return;
    regenerateTitleBtn.hidden = isSubagentView() || notFound;
    regenerateTitleBtn.disabled = regeneratingTitle;
    regenerateTitleBtn.classList.toggle("is-busy", regeneratingTitle);
  };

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
    const docTitle = meta ? `${title} - Door` : "Door";
    if (titleEl.textContent !== title) titleEl.textContent = title;
    if (titleEl.title !== cwd) titleEl.title = cwd;
    syncRegenerateTitleBtn();
    if (nodeEl) {
      const nodeId = meta?.nodeId;
      const multi = (projects?.getNodes().length ?? 0) > 1;
      const showNode = Boolean(multi && nodeId);
      nodeEl.hidden = !showNode;
      if (showNode && nodeId) {
        const label = projects?.getNodeLabel(nodeId) ?? nodeId;
        if (nodeEl.textContent !== label) nodeEl.textContent = label;
        nodeEl.title = `Node: ${nodeId}`;
      }
    }
    if (scopeEl) {
      if (!isSub) setScopeText(scopeEl, scope);
      else if (scopeEl.textContent !== scope) scopeEl.textContent = scope;
      if (scopeEl.title !== cwd) scopeEl.title = cwd;
      if (scopeEl.hidden !== hidden) scopeEl.hidden = hidden;
    }
    if (document.title !== docTitle) document.title = docTitle;
  };

  const applySessionMeta = (meta: SessionMeta, subagent?: SubagentViewMeta) => {
    cachedMeta = {
      title: meta.title,
      cwd: meta.cwd,
      scopeLabel: meta.scopeLabel,
      scopeRoot: meta.scopeRoot,
      nodeId: meta.nodeId ?? cachedMeta?.nodeId,
      nodeOffline: false,
      parentSessionId: meta.parentSessionId ?? parentSessionId,
      subagent: subagent ?? cachedMeta?.subagent,
    };
    if (meta.parentSessionId) {
      parentSessionId = meta.parentSessionId;
      options.onParentResolved?.(id, meta.parentSessionId);
    }
    renderHeaderMeta(cachedMeta);
    options.onCwdChange(id, meta.cwd, cachedMeta.nodeId);
  };

  const connectionStatus = () => {
    if (cachedMeta?.nodeOffline) {
      const label = cachedMeta.nodeId ? (projects?.getNodeLabel(cachedMeta.nodeId) ?? cachedMeta.nodeId) : "Node";
      return `${label} offline`;
    }
    if (notFound) return isSubagentView() ? "Subagent not found" : "Session not found";
    if (navigator.onLine === false) return "Offline";
    if (!hasLoadedData) return sseState === "unavailable" ? "Session unavailable" : "Connecting…";
    if (!isSubagentView() && lastLifecycle === "archived") return "Archived";
    if (sseState === "reconnecting" || sseState === "unavailable") return "Reconnecting…";
    return "";
  };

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
    return webApi<ActionAck>(`${base}/action`, { type: "respond_dialog", id: dialogId, response }).then(
      (ack) => {
        if (!disposed && !ack.ok) respond({ type: "error", message: ack.error || "Dialog response failed." });
      },
      (error) => {
        if (!disposed) respond({ type: "error", message: errMsg(error) });
        throw error;
      },
    );
  });

  const markNotFound = () => {
    if (notFound) return;
    notFound = true;
    syncRegenerateTitleBtn();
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

  const handleLifecycleChange = (nextLifecycle: SessionLifecycle, fromInit: boolean): boolean => {
    const wasOpeningFromCache = openingFromCache;
    openingFromCache = false;
    const hadLoadedData = hasLoadedData;
    const prevLifecycle = lastLifecycle;
    if (fromInit) {
      hasLoadedData = true;
      notFound = false;
    }
    if (shouldCloseOnArchiveTransition({ prevLifecycle, nextLifecycle, fromInit, hadLoadedData, wasOpeningFromCache })) {
      lastLifecycle = nextLifecycle;
      closeSession();
      return false;
    }
    lastLifecycle = nextLifecycle;
    connection.textContent = connectionStatus();
    if (nextLifecycle !== "archived") markSeen();
    if (fromInit && prevLifecycle !== undefined && prevLifecycle !== nextLifecycle) {
      void options.onRefreshSessions();
    }
    return true;
  };

  const applySnapshot = (snapshot: SessionSnapshot) => {
    if (disposed || !active) return;
    lastSeq = snapshot.lastSeq;
    const parentCtx = findParentContextForSubagent(id, snapshot.meta.parentSessionId);
    const readOnlySubagent = Boolean(snapshot.meta.parentSessionId);
    const subagent = readOnlySubagent
      ? synthesizeSubagentViewMeta(snapshot, { parentTitle: parentCtx.parentTitle, summary: parentCtx.subagentSummary })
      : undefined;
    dialogs.reset();
    applySessionMeta(snapshot.meta, subagent);
    if (!handleLifecycleChange(snapshot.meta.lifecycle, true)) return;
    respond({
      type: "wire_snapshot",
      snapshot,
      options: {
        parentTitle: parentCtx.parentTitle,
        subagentSummary: parentCtx.subagentSummary,
        readOnlySubagent,
      },
    });
    if (snapshot.activeDialog) dialogs.open(snapshot.activeDialog);
  };

  const handleWireEvent = (ev: SessionEvent) => {
    if (disposed) return;
    const p = ev.payload;
    if (p.type === "entry_appended") {
      const persistedSeq = typeof p.entry.seq === "number" ? p.entry.seq : ev.seq;
      if (persistedSeq <= lastSeq) return;
      lastSeq = Math.max(lastSeq, persistedSeq, typeof ev.seq === "number" ? ev.seq : 0);
    } else if (p.type === "entries_replaced") {
      lastSeq = p.entries.length > 0
        ? p.entries.reduce((max, entry) => (typeof entry.seq === "number" && entry.seq > max ? entry.seq : max), 0)
        : (typeof ev.seq === "number" ? ev.seq : lastSeq);
    }

    if (p.type === "dialog_requested") {
      dialogs.open(p.dialog);
      return;
    }
    if (p.type === "dialog_closed") {
      dialogs.close(p.id);
      return;
    }
    if (p.type === "notice") {
      const raw = p.level.toLowerCase();
      if (raw === "info" && !p.message.includes("\n") && p.message.length <= 120) {
        connection.textContent = p.message;
      } else {
        respond({ type: "ui_notice", level: raw === "error" ? "error" : "warning", message: p.message });
      }
      return;
    }
    if (p.type === "session_meta_updated") {
      const prevLifecycle = lastLifecycle;
      applySessionMeta(p.meta);
      if (p.meta.lifecycle !== prevLifecycle) {
        dialogs.reset();
        if (!handleLifecycleChange(p.meta.lifecycle, false)) return;
      }
    } else if (p.type === "turn_ended" && p.stopReason !== "tool_use") {
      if (p.stopReason !== "aborted") markSeen();
      options.onAgentActivity?.();
    } else if (p.type === "tool_finished") {
      options.onAgentActivity?.();
    }
    respond({ type: "wire_event", event: ev });
  };

  const requestSnapshot = () => {
    abortSnapshot();
    const controller = snapshotController = new AbortController();
    void fetch(`${base}/snapshot`, { signal: controller.signal, headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (disposed || !active || receivedLiveEvent) return;
        if (res.status === 404) { markNotFound(); return; }
        if (!res.ok) return;
        const snapshot = await res.json() as SessionSnapshot;
        if (disposed || !active || receivedLiveEvent) return;
        applySnapshot(snapshot);
      })
      .catch(() => {});
  };

  const fetchColdSnapshot = (summary?: SessionSummary) => {
    if (hasLoadedData || disposed || !active || receivedLiveEvent) return;
    const isCold = isSubagentView() || !summary
      || (summary.lifecycle !== "archived" && (summary.status === "saved" || summary.status === "stopped"));
    if (isCold) requestSnapshot();
  };

  const eventsUrl = () => (lastSeq > 0 ? `${base}/events?fromSeq=${encodeURIComponent(String(lastSeq))}` : `${base}/events`);

  const connect = (summary?: SessionSummary) => {
    if (events || disposed || !active) return;
    receivedLiveEvent = false;
    sseState = "connecting";
    fetchColdSnapshot(summary);
    events = openResilientEventSource({
      url: eventsUrl,
      eventNames: ["snapshot", "session"],
      onOpen() {
        if (disposed || !active) return;
        sseState = "open";
        connection.textContent = connectionStatus();
      },
      onReconnect() {
        if (disposed || !active) return;
        sseState = "reconnecting";
        connection.textContent = connectionStatus();
      },
      onError(source) {
        if (disposed || !active) return;
        dialogs.reset();
        if (notFound) { connection.textContent = connectionStatus(); return; }
        if (source.readyState === EventSource.CLOSED) {
          sseState = "unavailable";
          connection.textContent = connectionStatus();
          if (!hasLoadedData) requestSnapshot();
        } else {
          sseState = "reconnecting";
          connection.textContent = connectionStatus();
        }
      },
      onMessage(event) {
        if (disposed || !active) return;
        let parsed: unknown;
        try { parsed = JSON.parse(String(event.data)); } catch { return; }
        if (!parsed || typeof parsed !== "object") return;
        if (sseState !== "open") {
          sseState = "open";
          connection.textContent = connectionStatus();
        }
        if (!receivedLiveEvent) {
          receivedLiveEvent = true;
          abortSnapshot();
        }
        if (event.type === "snapshot") applySnapshot(parsed as SessionSnapshot);
        else if (event.type === "session" || "payload" in (parsed as Record<string, unknown>)) {
          handleWireEvent(parsed as SessionEvent);
        }
      },
    });
  };

  const ensureLiveStream = (summary?: SessionSummary, force = false) => {
    if (disposed || !active || notFound) return;
    if (!events) {
      connect(summary);
      return;
    }
    if (force || events.isDisconnected() || events.idleMs() > 25_000) {
      events.reconnect();
    }
  };

  /** Puts the messages a stop took out of the queue back into the composer. */
  async function restoreQueued(items: NonNullable<ActionAck["returned"]>): Promise<void> {
    const { text, files, images } = draftFromQueue(items.map(adaptQueuedPrompt));
    respond({ type: "restore_draft", text, files });
    if (!images.length) return;
    // The queue refers to stored blobs, a draft carries the bytes it is going to send.
    const loaded = await Promise.allSettled(images.map(async (image) => {
      if (image.data || !image.url) return image;
      const response = await fetch(image.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      return { type: "image" as const, mimeType: image.mimeType, data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
    }));
    if (disposed) return;
    const ready = loaded.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (ready.length) respond({ type: "restore_draft", text: "", images: ready });
    if (ready.length < images.length) respond({ type: "error", message: "Some queued images could not be restored." });
  }

  async function sendAction(action: SessionAction): Promise<void> {
    if (disposed) return;
    const wireAction = normalizeSendAction(action);
    try {
      const ack = await webApi<ActionAck>(`${base}/action`, wireAction);
      if (disposed) return;
      if (ack.ok && active && !notFound) {
        if (cachedMeta?.nodeOffline) {
          cachedMeta = { ...cachedMeta, nodeOffline: false };
          connection.textContent = connectionStatus();
        }
        ensureLiveStream();
      }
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
      } else if (ack.returned?.length) {
        await restoreQueued(ack.returned);
      }
    } catch (error) {
      if (disposed) return;
      if (action.type === "send") {
        respond({ type: "send_result", clientId: action.clientId, ok: false, error: errMsg(error) });
      } else {
        if (action.type === "mcp_action") respond({ type: "mcp_action_result", serverName: action.serverName });
        respond({ type: "error", message: errMsg(error) });
      }
    }
  }

  async function archive(opts?: { reason?: string; force?: boolean }): Promise<void> {
    if (disposed) return;
    try {
      const { session } = await webApi<{ session: SessionSummary }>(`${base}/archive`, {
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(opts?.force ? { force: true } : {}),
      });
      projects?.lifecycleChanged(session);
      closeSession();
    } catch (error) {
      respond({ type: "error", message: errMsg(error) });
    }
  }

  async function reopen(): Promise<void> {
    if (disposed) return;
    try {
      const { session } = await webApi<{ session: SessionSummary }>(`${base}/reopen`, {});
      projects?.lifecycleChanged(session);
    }
    catch (error) { respond({ type: "error", message: errMsg(error) }); }
  }

  async function regenerateTitle(): Promise<void> {
    if (disposed || isSubagentView() || notFound || regeneratingTitle) return;
    regeneratingTitle = true;
    syncRegenerateTitleBtn();
    try {
      const ack = await webApi<ActionAck>(`${base}/action`, { type: "regenerate_title" });
      if (disposed) return;
      if (!ack.ok) {
        respond({ type: "error", message: ack.error || "Failed to regenerate title." });
      } else if (lastLifecycle === "archived") {
        connect();
      }
    } catch (error) {
      if (!disposed) respond({ type: "error", message: errMsg(error) });
    } finally {
      regeneratingTitle = false;
      syncRegenerateTitleBtn();
    }
  }

  const mountedApp = mountChat(container, {
    sendAction: (action) => { void sendAction(action); },
    archive: (opts) => { void archive(opts); },
    reopen: () => { void reopen(); },
    openSubagent: (sid) => { if (!disposed) options.onNavigate(`/s/${encodeURIComponent(sid)}`); },
    openParent: () => { if (!disposed && parentSessionId) options.onNavigate(`/s/${encodeURIComponent(parentSessionId)}`); },
    openFile: (href) => { if (!disposed) options.onOpenFile(href, cachedMeta?.cwd); },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }, undefined, composerActions);
  connect(options.summary);

  const view: SessionView = {
    key: id,
    id,
    container,
    get cwd() { return cachedMeta?.cwd; },
    get nodeId() { return cachedMeta?.nodeId; },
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
    syncCatalogSummary(summary?: SessionSummary) {
      if (disposed) return;
      const prevNodeOffline = Boolean(cachedMeta?.nodeOffline);
      if (summary) {
        cachedMeta = {
          title: cachedMeta?.title ?? summary.title,
          cwd: cachedMeta?.cwd ?? summary.cwd,
          scopeLabel: cachedMeta?.scopeLabel ?? summary.scopeLabel,
          scopeRoot: cachedMeta?.scopeRoot ?? summary.scopeRoot,
          nodeId: cachedMeta?.nodeId ?? summary.nodeId,
          nodeOffline: summary.nodeOffline,
          parentSessionId: cachedMeta?.parentSessionId ?? summary.parentSessionId,
          subagent: cachedMeta?.subagent,
        };
      }
      const nextNodeOffline = Boolean(cachedMeta?.nodeOffline);
      if (active && !notFound && summary && !nextNodeOffline) {
        const cameBackOnline = prevNodeOffline && !nextNodeOffline;
        const catalogAhead = typeof summary.lastSeq === "number" && summary.lastSeq > lastSeq && sseState !== "open";
        if (cameBackOnline || catalogAhead || !events || events.isDisconnected()) {
          ensureLiveStream(summary, cameBackOnline || catalogAhead);
        }
      }
      if (active) {
        renderHeaderMeta(cachedMeta);
        connection.textContent = connectionStatus();
      }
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
    regenerateTitle,
    setComposerActions(actions) { if (!disposed) mountedApp.setComposerActions(actions); },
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
let composerActions: ComposerAction[] = [];

function applyComposerActions(next: ComposerAction[]): void {
  composerActions = next;
  activeChat?.setComposerActions(composerActions);
  for (const view of chatCache.values()) view.setComposerActions(composerActions);
}

async function loadUiConfig(): Promise<void> {
  try {
    const res = await webApi<UiConfigResponse>("/api/ui/config");
    if (Array.isArray(res.composerActions)) applyComposerActions(res.composerActions);
  } catch { /* Composer actions are optional. */ }
}

const fileWorkspace = mountFileWorkspace({
  workspace: byId("workspace"),
  conversationBody: byId("conversation-body"),
  explorerPanel: byId("explorer-panel"),
  explorerResizer: byId("explorer-resizer"),
  viewerPanel: byId("file-viewer-panel"),
  paneResizer: byId("pane-resizer"),
  toggleExplorerBtn: byId<HTMLButtonElement>("toggle-explorer"),
  gitBtn: document.getElementById("session-git") as HTMLButtonElement | null ?? undefined,
  gitBranchEl: document.getElementById("session-git-branch") ?? undefined,
  gitCountEl: document.getElementById("session-git-count") ?? undefined,
  openWatch: (url, handlers) => {
    let needsRefreshOnOpen = false;
    return openResilientEventSource({
      url,
      onOpen: () => {
        if (!needsRefreshOnOpen) return;
        needsRefreshOnOpen = false;
        handlers.onReconnect();
      },
      onMessage: (ev) => handlers.onMessage(String(ev.data)),
      onReconnect: () => { needsRefreshOnOpen = true; },
      onError: () => { needsRefreshOnOpen = true; },
    });
  },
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

byId<HTMLButtonElement>("reconnect-session").addEventListener("click", () => activeChat?.reconnect());
regenerateTitleBtn.addEventListener("click", () => { void activeChat?.regenerateTitle(); });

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

function syncChatCache(sessions: readonly SessionSummary[], raw?: readonly SessionSummary[]): void {
  if (raw) updateCatalogIndex(raw);
  const map = new Map(sessions.map((item) => [item.id, item]));
  if (activeChat) {
    activeChat.syncCatalogSummary(map.get(activeChat.id) ?? catalogIndex.get(activeChat.id));
  }
  const liveIds = new Set<string>();
  for (const item of sessions) if (isWarmableSession(item)) liveIds.add(item.id);
  for (const [id, chat] of chatCache) {
    const summary = map.get(id);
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
          onCwdChange: (sid, cwd, nodeId) => fileWorkspace.updateCwd(sid, cwd, nodeId && nodeId !== projects?.getLocalNodeId() ? nodeId : undefined),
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
    const rawNodeId = activeChat?.nodeId ?? parentCtx.subagentSummary?.nodeId ?? summary?.nodeId;
    const effectiveNodeId = rawNodeId && rawNodeId !== projects?.getLocalNodeId() ? rawNodeId : undefined;
    fileWorkspace.setSession(targetId, effectiveCwd, effectiveNodeId);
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
  const route = parseRoute(safePath);
  const currentUrl = location.pathname + location.search + location.hash;
  if (route.canonicalPath !== currentUrl) {
    history[options?.replace ? "replaceState" : "pushState"](options?.state ?? null, "", route.canonicalPath);
  } else if (options?.replace && options.state !== undefined) {
    history.replaceState(options.state, "", route.canonicalPath);
  }
  applyRoute(route);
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

applyExternalUrlSchemeFromLocation();
const bootstrap = readBootstrap();
if (Array.isArray(bootstrap?.composerActions)) composerActions = bootstrap.composerActions;
const initialRoute = parseRoute(location);
try {
  projects = mountProjects(toProjectsRoute(initialRoute), bootstrap, navigate, syncChatCache, evictCachedChat);
  initPushNotifications();
  if (initialRoute.targetSessionId) applyRoute(initialRoute, { isInitial: true });
} finally {
  delete document.documentElement.dataset.booting;
}
projects?.focusInitial();
mountDoorScene(byId("draft-stage"));
void loadUiConfig();
