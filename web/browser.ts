import { mountChat } from "../vscode/src/webview/index";
import type { HostToWebviewMessage, WebviewToHostMessage } from "../vscode/src/protocol";
import { isSessionId, webApi } from "./client";
import { mountProjects } from "./projects";
import { browserDialogs } from "./dialogs";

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

function openChat(id: string, refreshProjects: () => Promise<void>): void {
  const base = `/api/sessions/${id}`;
  const connection = element("connection");
  let events: EventSource | undefined;
  const listeners = new Set<(message: HostToWebviewMessage) => void>();
  const respond = (message: HostToWebviewMessage) => {
    for (const listener of listeners) listener(message);
  };
  element("conversation").hidden = false;
  connection.textContent = "Connecting…";

  const dialogs = browserDialogs((dialogId, response) => void send({ type: "respond_dialog", id: dialogId, response }));
  const connect = () => {
    if (events) return;
    const source = events = new EventSource(`${base}/events`);
    source.onerror = () => {
      connection.textContent = source.readyState === EventSource.CLOSED ? "Session unavailable" : "Reconnecting…";
    };
    source.onmessage = (event) => {
      const message = JSON.parse(event.data) as HostToWebviewMessage;
      if (message.type === "ui_dialog") { dialogs.open(message.dialog); return; }
      if (message.type === "ui_dialog_closed") { dialogs.close(message.id); return; }
      if (message.type === "ui_notice") {
        if (message.level === "info") connection.textContent = message.message;
        else respond({ type: "error", message: message.message });
        return;
      }
      if (message.type === "init") {
        dialogs.reset();
        connection.textContent = "";
        void refreshProjects();
      } else if (message.type === "process_exit") {
        dialogs.reset();
        connection.textContent = "Pi stopped";
        source.close();
      } else if (message.type === "rpc_event" && message.event.type === "agent_settled") {
        void refreshProjects();
      }
      respond(message);
    };
  };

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
    }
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
const refreshProjects = mountProjects(sessionId);
if (sessionId) openChat(sessionId, refreshProjects);
