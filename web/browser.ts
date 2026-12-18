import { mountChat } from "../ui/index";
import type { HostToWebviewMessage, ServerEvent, SessionAction, SessionLifecycle, WebviewToHostMessage } from "../shared/protocol";
import { isSessionId, webApi } from "../shared/client";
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
    await navigator.clipboard.writeText(text);
    return;
  }

  const previous = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.style.position = "fixed";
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

function openChat(id: string): void {
  const base = `/api/sessions/${id}`;
  const connection = element("connection");
  const reconnectButton = element<HTMLButtonElement>("reconnect-session");
  const title = element("session-title");
  let events: ResilientEventSource | undefined;
  let lastLifecycle: SessionLifecycle | undefined;
  let sessionCwd: string | undefined;
  let closing = false;
  const listeners = new Set<(message: HostToWebviewMessage) => void>();
  const respond = (message: HostToWebviewMessage) => {
    for (const listener of listeners) listener(message);
  };
  element("conversation").hidden = false;
  connection.textContent = "Connecting…";

  const dialogs = browserDialogs((dialogId, response) => void sendAction({ type: "respond_dialog", id: dialogId, response }));
  const closeSession = () => {
    if (closing) return;
    closing = true;
    dialogs.reset();
    events?.close();
    const back = document.getElementById("back-to-sessions") as HTMLAnchorElement | null;
    const href = back?.getAttribute("href");
    if (href && href !== "/") {
      location.replace(href);
      return;
    }
    const folder = new URLSearchParams(location.search).get("folder")?.trim() || sessionCwd;
    location.replace(folder ? `/?${new URLSearchParams({ folder })}` : "/");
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
          sessionCwd = message.session.cwd;
          title.textContent = message.session.title;
          title.title = message.session.cwd;
          document.title = `${message.session.title} - Pi Door`;
          return;
        }
        if (message.type === "session_notification") return;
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
        } else if (message.type === "session_lifecycle") {
          dialogs.reset();
          lastLifecycle = message.lifecycle;
          if (message.lifecycle === "archived") {
            closeSession();
            return;
          }
          connection.textContent = "";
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
        const href = URL.createObjectURL(new Blob([message.text], { type: "text/markdown" }));
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.download = "pi-answer.md";
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(href), 1_000);
        return;
      }
      case "open_file":
        respond({ type: "error", message: `This link refers to a file on the Pi host: ${message.href}` });
        return;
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
  });
}

const viewport = window.visualViewport;
if (viewport) {
  const resize = () => document.documentElement.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
  viewport.addEventListener("resize", resize);
  resize();
}

const routeId = location.pathname.split("/")[2];
const sessionId = isSessionId(routeId) ? routeId : undefined;
mountProjects(sessionId);
initPushNotifications();
if (sessionId) openChat(sessionId);
