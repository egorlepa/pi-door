import { mountChat } from "../ui/index";
import type { HostToWebviewMessage, ServerEvent, SessionAction, SessionLifecycle, WebviewToHostMessage } from "../shared/protocol";
import { isSessionId, sessionScopeDisplay, webApi, type WebBootstrapData } from "../shared/client";
import { mountProjects } from "./projects";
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

function openChat(id: string, bootstrap?: WebBootstrapData): void {
  const base = `/api/sessions/${id}`;
  const connection = element("connection");
  const reconnectButton = element<HTMLButtonElement>("reconnect-session");
  const title = element("session-title");
  const scopeEl = document.getElementById("session-scope");
  let events: ResilientEventSource | undefined;
  let lastLifecycle: SessionLifecycle | undefined;
  let closing = false;
  let unseenInTab = false;
  let seenInFlight = false;
  let seenQueued = false;
  const listeners = new Set<(message: HostToWebviewMessage) => void>();
  const respond = (message: HostToWebviewMessage) => {
    for (const listener of listeners) listener(message);
  };
  const initialEvents = bootstrap?.sessionEvents;
  const initialMessages: HostToWebviewMessage[] = [];
  if (initialEvents?.length) {
    for (const event of initialEvents) {
      if (event.type === "session_meta") {
        title.textContent = event.session.title;
        title.title = event.session.cwd;
        if (scopeEl) {
          scopeEl.textContent = sessionScopeDisplay(event.session);
          scopeEl.title = event.session.cwd;
          scopeEl.hidden = false;
        }
        document.title = `${event.session.title} - Pi Door`;
      } else if (isHostMessage(event)) {
        if (event.type === "init") {
          lastLifecycle = event.lifecycle ?? "active";
        }
        initialMessages.push(event);
      }
    }
  }
  element("conversation").hidden = false;
  connection.textContent = initialMessages.length > 0
    ? (lastLifecycle === "archived" ? "Archived" : "")
    : "Connecting…";

  const markSeen = () => {
    if (closing || lastLifecycle === "archived") return;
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
        if (seenQueued && !closing && lastLifecycle !== "archived" && document.visibilityState === "visible") {
          seenQueued = false;
          markSeen();
        }
      });
  };

  const onVisible = () => {
    if (unseenInTab && document.visibilityState === "visible") markSeen();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  const dialogs = browserDialogs((dialogId, response) => void sendAction({ type: "respond_dialog", id: dialogId, response }));
  const closeSession = () => {
    if (closing) return;
    closing = true;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
    dialogs.reset();
    events?.close();
    location.replace("/");
  };
  const connect = () => {
    if (events) return;
    events = openResilientEventSource({
      url: `${base}/events`,
      onReconnect() {
        connection.textContent = "Reconnecting…";
      },
      onError(source) {
        dialogs.reset();
        connection.textContent = source.readyState === EventSource.CLOSED ? "Session unavailable" : "Reconnecting…";
      },
      onMessage(event) {
        const message = JSON.parse(event.data) as ServerEvent;
        if (message.type === "session_meta") {
          title.textContent = message.session.title;
          title.title = message.session.cwd;
          if (scopeEl) {
            scopeEl.textContent = sessionScopeDisplay(message.session);
            scopeEl.title = message.session.cwd;
            scopeEl.hidden = false;
          }
          document.title = `${message.session.title} - Pi Door`;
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
          const nextLifecycle: SessionLifecycle = message.lifecycle ?? "active";
          if (lastLifecycle === "active" && nextLifecycle === "archived") {
            closeSession();
            return;
          }
          lastLifecycle = nextLifecycle;
          connection.textContent = nextLifecycle === "archived" ? "Archived" : "";
          if (nextLifecycle !== "archived") markSeen();
        } else if (message.type === "session_lifecycle") {
          dialogs.reset();
          lastLifecycle = message.lifecycle;
          if (message.lifecycle === "archived") {
            closeSession();
            return;
          }
          connection.textContent = "";
          markSeen();
        } else if (message.type === "process_exit") {
          dialogs.reset();
          connection.textContent = "Pi stopped";
          events?.pause();
        }
        respond(message);
      },
    });
  };
  reconnectButton.addEventListener("click", () => {
    if (events) events.reconnect();
    else connect();
  });

  async function sendAction(message: SessionAction): Promise<void> {
    try {
      const answer = await webApi<{ message?: HostToWebviewMessage }>(`${base}/action`, message);
      if (answer.message) respond(answer.message);
    } catch (error) {
      if (message.type === "send" && message.clientId) {
        respond({ type: "send_result", clientId: message.clientId, ok: false, error: describe(error) });
      } else {
        respond({ type: "error", message: describe(error) });
      }
    }
  }

  async function send(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        connect();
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
        let url: URL;
        try {
          url = new URL(message.href.trim());
        } catch {
          return;
        }
        if (url.protocol === "mailto:") {
          location.assign(url.href);
        } else if (url.protocol === "http:" || url.protocol === "https:") {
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

  mountChat(element("app"), {
    send: (message) => { void send(message); },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }, initialMessages.length > 0 ? initialMessages : undefined);
}

const viewport = window.visualViewport;
if (viewport) {
  const resize = () => document.documentElement.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
  viewport.addEventListener("resize", resize);
  resize();
}

const bootstrap = readBootstrap();
const routeId = location.pathname.split("/")[2];
const sessionId = isSessionId(routeId) ? routeId : undefined;
let projects: { focusInitial: () => void } | undefined;
try {
  projects = mountProjects(sessionId, bootstrap);
  initPushNotifications();
  if (sessionId) openChat(sessionId, bootstrap);
} finally {
  delete document.documentElement.dataset.booting;
}
projects?.focusInitial();
